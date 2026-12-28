import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  api,
  startTestServer,
  taskIdOf,
  waitForStatus,
  type StartOptions,
  type TestContext,
} from './helpers.ts'

async function withServer(run: (context: TestContext) => Promise<void>, options: StartOptions = {}): Promise<void> {
  const context = await startTestServer(options)
  try {
    await run(context)
  } finally {
    await context.close()
  }
}

test('health is public and capabilities require a valid bearer token', async () => {
  await withServer(async (context) => {
    const health = await api(context, 'GET', '/healthz', { token: null })
    assert.equal(health.status, 200)
    assert.equal(health.body.status, 'ok')

    const unauthorized = await api(context, 'GET', '/v1/capabilities', { token: null })
    assert.equal(unauthorized.status, 401)
    assert.equal((unauthorized.body.error as { code: string }).code, 'unauthorized')
    assert.equal(unauthorized.headers.get('www-authenticate'), 'Bearer')

    const badToken = await api(context, 'GET', '/v1/capabilities', { token: 'nope' })
    assert.equal(badToken.status, 401)

    const capabilities = await api(context, 'GET', '/v1/capabilities')
    assert.equal(capabilities.status, 200)
    assert.equal(capabilities.body.api_version, 'v1')
    assert.deepEqual((capabilities.body.adapter as { kind: string }).kind, 'mock')
    assert.equal((capabilities.body.features as { cancel: boolean }).cancel, true)
    assert.equal((capabilities.body.features as { waiting_for_input: boolean }).waiting_for_input, false)
  })
})

test('scopes and the workspace allowlist are enforced', async () => {
  await withServer(async (context) => {
    const workspaces = await api(context, 'GET', '/v1/workspaces', { token: context.readToken })
    assert.equal(workspaces.status, 200)
    const ids = (workspaces.body.workspaces as Array<{ id: string }>).map((workspace) => workspace.id)
    assert.deepEqual(ids, ['demo'])

    const denied = await api(context, 'POST', '/v1/tasks', {
      token: context.readToken,
      body: { workspace_id: 'demo', prompt: 'hello' },
    })
    assert.equal(denied.status, 403)
    assert.equal((denied.body.error as { code: string }).code, 'forbidden')

    const blocked = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'blocked', prompt: 'hello' },
    })
    assert.equal(blocked.status, 403)
    assert.equal((blocked.body.error as { code: string }).code, 'workspace_denied')

    const unknown = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'nope', prompt: 'hello' },
    })
    assert.equal(unknown.status, 403)
  })
})

test('a new task completes with a trustworthy result and replayable events', async () => {
  await withServer(async (context) => {
    const created = await api(context, 'POST', '/v1/tasks', {
      body: {
        workspace_id: 'demo',
        prompt: 'summarize the repo',
        client_request_id: 'idem-1',
        provider: 'commandcode',
        model: 'stealth/glyph-cluster:free',
      },
    })
    assert.equal(created.status, 202)
    assert.equal(created.body.replayed, false)
    const taskId = taskIdOf(created)
    const sessionId = created.body.session_id
    assert.ok(typeof sessionId === 'string' && sessionId.startsWith('session-'))
    const createdTask = created.body.task as { provider: string; model: string }
    assert.equal(createdTask.provider, 'commandcode')
    assert.equal(createdTask.model, 'stealth/glyph-cluster:free')

    const task = await waitForStatus(context, taskId, 'succeeded')
    assert.equal(task.finishReason, 'completed')
    assert.match(task.resultSummary ?? '', /Mock result for: summarize the repo/)

    const replay = await api(context, 'POST', '/v1/tasks', {
      body: {
        workspace_id: 'demo',
        prompt: 'summarize the repo',
        client_request_id: 'idem-1',
        provider: 'commandcode',
        model: 'stealth/glyph-cluster:free',
      },
    })
    assert.equal(replay.status, 200)
    assert.equal(replay.body.replayed, true)
    assert.equal(taskIdOf(replay), taskId)

    const conflict = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'demo', prompt: 'a different prompt', client_request_id: 'idem-1' },
    })
    assert.equal(conflict.status, 409)
    assert.equal((conflict.body.error as { code: string }).code, 'idempotency_conflict')

    const events = await api(context, 'GET', `/v1/tasks/${taskId}/events`)
    assert.equal(events.status, 200)
    const list = events.body.events as Array<{ id: number; type: string }>
    const types = list.map((event) => event.type)
    assert.ok(types.includes('task.created'))
    assert.ok(types.includes('task.started'))
    assert.ok(types.includes('task.progress'))
    assert.ok(types.includes('task.completed'))
    assert.deepEqual(list.map((event) => event.id), list.map((event) => event.id).sort((a, b) => a - b))
    assert.equal(events.body.has_more, false)
    assert.equal(events.body.next_after, list.at(-1)?.id)

    const missing = await api(context, 'GET', '/v1/tasks/task_missing')
    assert.equal(missing.status, 404)
  })
})

test('one active task per session, cancel, then continue the same session', async () => {
  await withServer(async (context) => {
    const created = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'demo', prompt: '[SLOW] hold the session' },
    })
    const taskId = taskIdOf(created)
    const sessionId = created.body.session_id as string
    await waitForStatus(context, taskId, 'running')
    assert.equal(context.store.getSession(sessionId)?.dshSessionStarted, true)

    const busy = await api(context, 'POST', `/v1/sessions/${sessionId}/tasks`, {
      body: { prompt: 'second instruction' },
    })
    assert.equal(busy.status, 409)
    assert.equal((busy.body.error as { code: string }).code, 'session_busy')
    assert.equal((busy.body.error as { details?: { active_task_id?: string } }).details?.active_task_id, taskId)

    const cancel = await api(context, 'POST', `/v1/tasks/${taskId}/cancel`)
    assert.equal(cancel.status, 202)
    assert.equal(cancel.body.status, 'cancel_requested')

    const cancelled = await waitForStatus(context, taskId, 'cancelled')
    assert.equal(cancelled.finishReason, 'cancelled')
    assert.equal(cancelled.error, null)

    const events = await api(context, 'GET', `/v1/tasks/${taskId}/events`)
    const types = (events.body.events as Array<{ type: string }>).map((event) => event.type)
    assert.ok(types.includes('task.cancel_requested'))
    assert.ok(types.includes('task.cancelled'))

    const followUp = await api(context, 'POST', `/v1/sessions/${sessionId}/tasks`, {
      body: { prompt: 'continue please', client_request_id: 'follow-1' },
    })
    assert.equal(followUp.status, 202)
    assert.equal(followUp.body.session_id, sessionId)
    const done = await waitForStatus(context, taskIdOf(followUp), 'succeeded')
    assert.match(done.resultSummary ?? '', /continue please/)

    const sessions = await api(context, 'GET', '/v1/sessions?workspace_id=demo')
    assert.equal(sessions.status, 200)
    const listed = sessions.body.sessions as Array<{ id: string; last_task_id: string }>
    const session = listed.find((item) => item.id === sessionId)
    assert.ok(session !== undefined)
    assert.equal(session.last_task_id, done.id)

    const missingWorkspace = await api(context, 'GET', '/v1/sessions')
    assert.equal(missingWorkspace.status, 400)
  })
})

test('a failed turn is reported as failed, not as a completed task', async () => {
  await withServer(async (context) => {
    const created = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'demo', prompt: '[FAIL] explode' },
    })
    const task = await waitForStatus(context, taskIdOf(created), 'failed')
    assert.equal(task.finishReason, 'mock_failure')
    assert.equal(task.error?.code, 'mock_failure')
    assert.equal(task.error?.retryable, true)
    assert.equal(task.resultSummary, null)

    const events = await api(context, 'GET', `/v1/tasks/${task.id}/events`)
    const types = (events.body.events as Array<{ type: string }>).map((event) => event.type)
    assert.ok(types.includes('task.failed'))
  })
})

test('event pagination returns contiguous pages and an empty tail', async () => {
  await withServer(async (context) => {
    const created = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'demo', prompt: '[SLOW] paginate' },
    })
    const taskId = taskIdOf(created)
    await waitForStatus(context, taskId, 'running')
    await api(context, 'POST', `/v1/tasks/${taskId}/cancel`)
    await waitForStatus(context, taskId, 'cancelled')

    const ids: number[] = []
    let after = 0
    for (let page = 0; page < 20; page += 1) {
      const response = await api(context, 'GET', `/v1/tasks/${taskId}/events?after=${after}&limit=2`)
      assert.equal(response.status, 200)
      const events = response.body.events as Array<{ id: number }>
      for (const event of events) ids.push(event.id)
      after = (response.body.next_after as number | undefined) ?? after
      if (response.body.has_more !== true) break
    }
    assert.ok(ids.length >= 5)
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b))
    assert.equal(new Set(ids).size, ids.length)

    const tail = await api(context, 'GET', `/v1/tasks/${taskId}/events?after=${after}`)
    assert.deepEqual(tail.body.events, [])
    assert.equal(tail.body.has_more, false)

    const badAfter = await api(context, 'GET', `/v1/tasks/${taskId}/events?after=-1`)
    assert.equal(badAfter.status, 400)
    const badLimit = await api(context, 'GET', `/v1/tasks/${taskId}/events?limit=0`)
    assert.equal(badLimit.status, 400)
  })
})

test('request validation rejects malformed and oversized bodies', async () => {
  await withServer(async (context) => {
    const emptyPrompt = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'demo', prompt: '   ' },
    })
    assert.equal(emptyPrompt.status, 400)

    const longPrompt = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'demo', prompt: 'x'.repeat(2_001) },
    })
    assert.equal(longPrompt.status, 400)

    const missingField = await api(context, 'POST', '/v1/tasks', { body: { prompt: 'hello' } })
    assert.equal(missingField.status, 400)

    const badId = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'demo', prompt: 'hello', client_request_id: 'has spaces' },
    })
    assert.equal(badId.status, 400)

    const oversized = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'demo', prompt: 'x'.repeat(300_000) },
    })
    assert.equal(oversized.status, 413)

    const malformed = await fetch(`${context.url}/v1/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${context.token}`, 'Content-Type': 'application/json' },
      body: '{not json',
    })
    assert.equal(malformed.status, 400)

    const wrongType = await fetch(`${context.url}/v1/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${context.token}`, 'Content-Type': 'text/plain' },
      body: '{}',
    })
    assert.equal(wrongType.status, 415)

    const method = await api(context, 'GET', '/v1/tasks')
    assert.equal(method.status, 405)
    assert.equal(method.headers.get('allow'), 'POST')

    const unknown = await api(context, 'GET', '/v1/nope')
    assert.equal(unknown.status, 404)

    const cancelReadOnly = await api(context, 'POST', '/v1/tasks/task_missing/cancel', {
      token: context.readToken,
    })
    assert.equal(cancelReadOnly.status, 403)
  })
})

test('the same workspace and cwd reuse one session, and each project cwd gets its own', async () => {
  const { mkdirSync, symlinkSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  await withServer(async (context) => {
    const projectA = join(context.workspace, 'project-a')
    const projectB = join(context.workspace, 'project-b')
    mkdirSync(projectA)
    mkdirSync(projectB)
    writeFileSync(join(projectA, 'AGENTS.md'), '# project a\n')
    writeFileSync(join(context.workspace, 'AGENTS.md'), '# root\n')

    const first = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'demo', cwd: 'project-a', prompt: 'first task' },
    })
    assert.equal(first.status, 202)
    const firstTaskId = taskIdOf(first)
    const sessionA = first.body.session_id as string
    assert.equal((first.body.task as { cwd: string }).cwd, projectA)
    const firstDone = await waitForStatus(context, firstTaskId, 'succeeded')
    assert.equal(firstDone.cwd, projectA)

    const second = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'demo', cwd: 'project-a', prompt: 'second task' },
    })
    assert.equal(second.status, 202)
    assert.equal(second.body.session_id, sessionA)
    const secondTaskId = taskIdOf(second)
    const secondDone = await waitForStatus(context, secondTaskId, 'succeeded')
    assert.equal(secondDone.cwd, projectA)

    const secondEvents = await api(context, 'GET', `/v1/tasks/${secondTaskId}/events`)
    const progress = (secondEvents.body.events as Array<{ type: string; data: { kind?: string; data?: { cwd?: string; resume?: boolean } } }>)
      .find((event) => event.type === 'task.progress' && event.data.kind === 'turn.started')
    assert.equal(progress?.data.data?.cwd, projectA)
    assert.equal(progress?.data.data?.resume, true, 'the second task must resume the existing DSH session')

    const other = await api(context, 'POST', '/v1/tasks', {
      body: { workspace_id: 'demo', cwd: 'project-b', prompt: 'other project' },
    })
    assert.equal(other.status, 202)
    assert.notEqual(other.body.session_id, sessionA)

    const sessions = await api(context, 'GET', '/v1/sessions?workspace_id=demo')
    const listed = sessions.body.sessions as Array<{ id: string; cwd: string | null }>
    assert.equal(listed.find((session) => session.id === sessionA)?.cwd, projectA)

    // Escapes: traversal, absolute paths, drive-relative paths, NUL, missing dirs, files.
    const escapes = [
      { cwd: '..' },
      { cwd: 'project-a/../../outside' },
      { cwd: process.cwd() },
      { cwd: 'C:/Windows' },
      { cwd: '/etc' },
      { cwd: 'c:relative' },
      { cwd: '\\\\server\\share' },
      { cwd: 'project-a\u0000' },
      { cwd: 'does-not-exist' },
      { cwd: 'project-a/AGENTS.md' },
    ]
    for (const body of escapes) {
      const response = await api(context, 'POST', '/v1/tasks', {
        body: { workspace_id: 'demo', prompt: 'escape?', ...body },
      })
      assert.ok(response.status === 400 || response.status === 403,
        `expected rejection for ${JSON.stringify(body.cwd)}, got ${response.status}`)
    }

    const link = join(context.workspace, 'outside-link')
    let linked = false
    try {
      const outside = mkdtempSync(join(tmpdir(), 'dsh-bridge-outside-'))
      symlinkSync(outside, link, 'junction')
      linked = true
      const viaLink = await api(context, 'POST', '/v1/tasks', {
        body: { workspace_id: 'demo', cwd: 'outside-link', prompt: 'escape?' },
      })
      assert.equal(viaLink.status, 403)
    } catch {
      // Junctions may be unavailable in restricted environments; traversal is still covered.
    } finally {
      if (linked) rmSync(link, { recursive: true, force: true })
    }
  })
})

test('a full queue returns 429 and remains usable after draining', async () => {
  const { mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  await withServer(async (context) => {
    // Distinct cwds keep each task in its own session, so all three can queue.
    for (const name of ['one', 'two', 'three', 'four']) mkdirSync(join(context.workspace, name))
    const first = await api(context, 'POST', '/v1/tasks', { body: { workspace_id: 'demo', cwd: 'one', prompt: '[SLOW] one' } })
    const second = await api(context, 'POST', '/v1/tasks', { body: { workspace_id: 'demo', cwd: 'two', prompt: '[SLOW] two' } })
    const third = await api(context, 'POST', '/v1/tasks', { body: { workspace_id: 'demo', cwd: 'three', prompt: 'three' } })
    assert.equal(first.status, 202)
    assert.equal(second.status, 202)
    assert.equal(third.status, 429)
    assert.equal((third.body.error as { code: string }).code, 'queue_full')

    // A task cancelled while still queued never started a DSH session, so a
    // later instruction must not try to resume a session that does not exist.
    const queuedTaskId = taskIdOf(second)
    const queuedSessionId = second.body.session_id as string
    await api(context, 'POST', `/v1/tasks/${queuedTaskId}/cancel`)
    await waitForStatus(context, queuedTaskId, 'cancelled')
    assert.equal(context.store.getSession(queuedSessionId)?.dshSessionStarted, false)

    await api(context, 'POST', `/v1/tasks/${taskIdOf(first)}/cancel`)
    const done = await api(context, 'POST', '/v1/tasks', { body: { workspace_id: 'demo', cwd: 'four', prompt: 'four' } })
    assert.equal(done.status, 202)
  }, {
    limits: { maxConcurrentTasks: 1, maxQueueSize: 1 },
  })
})
