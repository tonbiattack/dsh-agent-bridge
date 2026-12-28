import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { TaskStore } from '../src/store.ts'
import type { CreateTaskInput } from '../src/store.ts'

function input(overrides: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    id: 'task_1',
    status: 'queued',
    workspaceId: 'demo',
    sessionId: 'session-1',
    cwd: 'C:/work/demo',
    clientRequestId: null,
    requestFingerprint: 'fp-1',
    prompt: 'hello',
    now: '2026-01-01T00:00:00.000Z',
    initialEvent: { type: 'task.created', data: { status: 'queued' } },
    ...overrides,
  }
}

test('createTask replays an identical client_request_id and rejects a different one', () => {
  const store = new TaskStore(':memory:')
  try {
    const first = store.createTask(input({ clientRequestId: 'req-1' }), false)
    assert.equal(first.outcome, 'created')
    const replay = store.createTask(input({ id: 'task_2', clientRequestId: 'req-1' }), false)
    assert.equal(replay.outcome, 'replayed')
    if (replay.outcome !== 'replayed') return
    assert.equal(replay.task.id, 'task_1')

    const conflict = store.createTask(input({
      id: 'task_3',
      clientRequestId: 'req-1',
      requestFingerprint: 'different',
    }), false)
    assert.equal(conflict.outcome, 'conflict')
    assert.equal(store.countQueuedTasks(), 1)
  } finally {
    store.close()
  }
})

test('createTask enforces one active task per session', () => {
  const store = new TaskStore(':memory:')
  try {
    store.createTask(input({ status: 'running' }), false)
    const busy = store.createTask(input({ id: 'task_2' }), true)
    assert.equal(busy.outcome, 'session_busy')
    assert.equal(store.countActiveTasks(), 1)
  } finally {
    store.close()
  }
})

test('interruptActiveTasks preserves queued work and marks in-flight work interrupted', () => {
  const store = new TaskStore(':memory:')
  try {
    store.createTask(input({ id: 'task_running', status: 'running' }), false)
    store.createTask(input({ id: 'task_waiting', status: 'waiting_for_input', sessionId: 'session-2' }), false)
    store.createTask(input({ id: 'task_queued', status: 'queued', sessionId: 'session-3' }), false)

    const interrupted = store.interruptActiveTasks('2026-01-01T01:00:00.000Z')
    assert.deepEqual(interrupted.map((task) => task.id).sort(), ['task_running', 'task_waiting'])
    assert.equal(store.getTask('task_running')?.status, 'interrupted')
    assert.equal(store.getTask('task_running')?.error?.code, 'interrupted')
    assert.equal(store.getTask('task_queued')?.status, 'queued')
    assert.equal(store.countActiveTasks(), 1)
    assert.equal(store.nextQueuedTask()?.id, 'task_queued')
  } finally {
    store.close()
  }
})

test('events are ordered, pageable and trimmed from the front', () => {
  const store = new TaskStore(':memory:')
  try {
    store.createTask(input(), false)
    store.appendEvent('task_1', 'task.progress', { kind: 'one' }, '2026-01-01T00:00:01.000Z')
    store.appendEvent('task_1', 'task.progress', { kind: 'two' }, '2026-01-01T00:00:02.000Z')
    store.appendEvent('task_1', 'task.progress', { kind: 'three' }, '2026-01-01T00:00:03.000Z')

    const page = store.listEvents('task_1', 1, 2)
    assert.deepEqual(page.map((event) => event.id), [2, 3])
    assert.equal(store.getTask('task_1')?.lastEventId, 4)

    store.trimEvents('task_1', 2)
    const remaining = store.listAllEvents('task_1')
    assert.deepEqual(remaining.map((event) => event.id), [3, 4])
    assert.equal(store.getTask('task_1')?.lastEventId, 4)
  } finally {
    store.close()
  }
})

test('task state survives a store reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-store-'))
  try {
    const path = join(dir, 'bridge.sqlite')
    const first = new TaskStore(path)
    first.createTask(input({ clientRequestId: 'persisted' }), false)
    first.applyTaskChange('task_1', { status: 'succeeded', resultSummary: 'done' })
    first.close()

    const second = new TaskStore(path)
    try {
      const task = second.getTask('task_1')
      assert.equal(task?.status, 'succeeded')
      assert.equal(task?.resultSummary, 'done')
      assert.equal(second.findTaskByClientRequestId('persisted')?.id, 'task_1')
    } finally {
      second.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
