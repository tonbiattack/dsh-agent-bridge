import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { resolveAdapterRoute } from './config.ts'
import { AdapterError, BridgeError, errorMessage } from './errors.ts'
import type { TaskStore } from './store.ts'
import type {
  AdapterResult,
  BridgeConfig,
  DshAdapter,
  Logger,
  SessionRecord,
  TaskError,
  TaskEventRecord,
  TaskRecord,
  Workspace,
} from './types.ts'
import { newDshSessionId, newId, nowIso, redactSecrets, sha256Hex, truncate } from './util.ts'

export interface SubmitNewRequest {
  workspaceId: string
  /** Optional relative directory inside the workspace root; defaults to the root. */
  cwd?: string | null
  prompt: string
  clientRequestId: string | null
  provider?: string | null
  model?: string | null
}

export interface SubmitFollowUpRequest {
  prompt: string
  /** Optional relative directory inside the workspace root; defaults to the session cwd. */
  cwd?: string | null
  clientRequestId: string | null
  provider?: string | null
  model?: string | null
}

export interface SubmitResult {
  task: TaskRecord
  replayed: boolean
}

export interface TaskManagerOptions {
  store: TaskStore
  adapter: DshAdapter
  config: BridgeConfig
  logger: Logger
}

const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const FORCE_CANCEL_GRACE_MS = 20_000

export class TaskManager {
  private readonly store: TaskStore
  private readonly adapter: DshAdapter
  private readonly config: BridgeConfig
  private readonly logger: Logger
  private readonly workspaces: Map<string, Workspace>
  private readonly controllers = new Map<string, AbortController>()
  private readonly settlePromises = new Map<string, Promise<void>>()
  private readonly cancelTimers = new Map<string, NodeJS.Timeout>()
  private shuttingDown = false

  constructor(options: TaskManagerOptions) {
    this.store = options.store
    this.adapter = options.adapter
    this.config = options.config
    this.logger = options.logger
    this.workspaces = new Map(options.config.workspaces.map((workspace) => [workspace.id, workspace]))
  }

  get workspaceList(): Workspace[] {
    return [...this.workspaces.values()].filter((workspace) => workspace.allowed)
  }

  get runningCount(): number {
    return this.settlePromises.size
  }

  recover(): number {
    const interrupted = this.store.interruptActiveTasks(nowIso())
    for (const task of interrupted) this.logger.warn('task interrupted by bridge restart', { taskId: task.id })
    this.pump()
    return interrupted.length
  }

  getTask(taskId: string): TaskRecord {
    const task = this.store.getTask(taskId)
    if (task === null) throw new BridgeError('not_found', `task not found: ${taskId}`)
    return task
  }

  getEvents(taskId: string, after: number, limit: number): TaskEventRecord[] {
    this.getTask(taskId)
    return this.store.listEvents(taskId, after, limit)
  }

  submitNew(request: SubmitNewRequest): SubmitResult {
    const workspace = this.requireAllowedWorkspace(request.workspaceId)
    const cwd = this.resolveCwd(workspace, request.cwd ?? null)
    const prompt = this.validatePrompt(request.prompt)
    const clientRequestId = this.validateClientRequestId(request.clientRequestId)
    const route = this.resolveRoute(request.provider, request.model)
    const fingerprint = this.fingerprint('new', workspace.id, cwd, null, prompt, route.provider, route.model)

    if (clientRequestId !== null) {
      const replay = this.replayOrConflict(clientRequestId, fingerprint)
      if (replay !== null) return replay
    }
    this.assertQueueCapacity()

    // Reuse the most recent bridge session bound to this workspace and directory so
    // successive tasks in one project continue the same DSH conversation.
    const existing = this.store.findSessionForCwd(workspace.id, cwd)
    const sessionId = existing?.id ?? newDshSessionId()
    const now = nowIso()
    if (existing === null) {
      this.store.upsertSession({
        id: sessionId,
        workspaceId: workspace.id,
        cwd,
        title: firstLine(prompt),
        source: 'bridge',
        now,
      })
    } else {
      this.store.touchSession(sessionId, now)
    }
    const created = this.store.createTask({
      id: newId('task'),
      status: 'queued',
      workspaceId: workspace.id,
      sessionId,
      cwd,
      clientRequestId,
      requestFingerprint: fingerprint,
      prompt,
      provider: route.provider,
      model: route.model,
      now,
      initialEvent: {
        type: 'task.created',
        data: { status: 'queued', workspace_id: workspace.id, session_id: sessionId },
      },
    }, existing !== null)

    if (created.outcome === 'replayed') return { task: created.task, replayed: true }
    if (created.outcome === 'conflict') throw idempotencyConflict(created.task)
    if (created.outcome === 'session_busy') throw sessionBusy(created.task)
    this.logger.info('task queued', { taskId: created.task.id, sessionId, workspaceId: workspace.id, cwd })
    this.pump()
    return { task: this.store.getTaskOrThrow(created.task.id), replayed: false }
  }

  submitFollowUp(sessionId: string, request: SubmitFollowUpRequest): SubmitResult {
    const session = this.store.getSession(sessionId)
    if (session === null) throw new BridgeError('session_not_found', `session not found: ${sessionId}`)
    const workspace = this.requireAllowedWorkspace(session.workspaceId)
    const prompt = this.validatePrompt(request.prompt)
    const clientRequestId = this.validateClientRequestId(request.clientRequestId)
    const route = this.resolveRoute(request.provider, request.model)
    const cwd = request.cwd === undefined || request.cwd === null
      ? (session.cwd ?? workspace.cwd)
      : this.resolveCwd(workspace, request.cwd)
    const fingerprint = this.fingerprint('followup', workspace.id, cwd, sessionId, prompt, route.provider, route.model)

    if (clientRequestId !== null) {
      const replay = this.replayOrConflict(clientRequestId, fingerprint)
      if (replay !== null) return replay
    }
    this.assertQueueCapacity()

    const now = nowIso()
    const created = this.store.createTask({
      id: newId('task'),
      status: 'queued',
      workspaceId: workspace.id,
      sessionId,
      cwd,
      clientRequestId,
      requestFingerprint: fingerprint,
      prompt,
      provider: route.provider,
      model: route.model,
      now,
      initialEvent: {
        type: 'task.created',
        data: { status: 'queued', workspace_id: workspace.id, session_id: sessionId },
      },
    }, true)

    if (created.outcome === 'replayed') return { task: created.task, replayed: true }
    if (created.outcome === 'conflict') throw idempotencyConflict(created.task)
    if (created.outcome === 'session_busy') throw sessionBusy(created.task)
    this.store.touchSession(sessionId, now, created.task.id)
    this.logger.info('follow-up task queued', { taskId: created.task.id, sessionId, workspaceId: workspace.id })
    this.pump()
    return { task: this.store.getTaskOrThrow(created.task.id), replayed: false }
  }

  cancel(taskId: string): TaskRecord {
    const task = this.getTask(taskId)
    if (task.status === 'cancelled') return task
    if (['succeeded', 'failed', 'interrupted'].includes(task.status)) {
      throw new BridgeError('task_finished', `task is already finished (${task.status})`)
    }

    const now = nowIso()
    if (task.status === 'queued') {
      const result = this.store.applyTaskChange(taskId, {
        status: 'cancelled',
        finishedAt: now,
        finishReason: 'cancelled',
        cancelRequestedAt: now,
        error: null,
      }, { type: 'task.cancelled', data: { reason: 'cancelled_before_start' }, at: now })
      this.logger.info('task cancelled before start', { taskId })
      this.pump()
      return result.task
    }

    if (task.status === 'cancel_requested') return task

    const result = this.store.applyTaskChange(taskId, {
      status: 'cancel_requested',
      cancelRequestedAt: now,
    }, { type: 'task.cancel_requested', data: { status: 'cancel_requested' }, at: now })
    this.controllers.get(taskId)?.abort(new AdapterError('cancelled', 'cancelled by client'))
    this.armForceCancel(taskId)
    this.logger.info('task cancel requested', { taskId })
    return result.task
  }

  async listSessions(workspaceId: string): Promise<SessionRecord[]> {
    const workspace = this.requireAllowedWorkspace(workspaceId)
    const merged = new Map<string, SessionRecord>()
    for (const session of this.store.listSessions(workspace.id)) merged.set(session.id, session)

    if (this.adapter.listSessions !== undefined) {
      try {
        const discovered = await this.adapter.listSessions(workspace)
        for (const item of discovered) {
          const existing = merged.get(item.id)
          if (existing !== undefined) {
            if (existing.source === 'dsh') {
              existing.updatedAt = item.updatedAt
              existing.title = item.title ?? existing.title
            }
            continue
          }
          merged.set(item.id, {
            id: item.id,
            workspaceId: workspace.id,
            cwd: workspace.cwd,
            title: item.title,
            source: 'dsh',
            createdAt: item.updatedAt,
            updatedAt: item.updatedAt,
            lastTaskId: null,
            dshSessionStarted: true,
          })
        }
      } catch (error) {
        this.logger.warn('session discovery failed', { error: redactSecrets(errorMessage(error)) })
      }
    }

    return [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    for (const timer of this.cancelTimers.values()) clearTimeout(timer)
    this.cancelTimers.clear()
    for (const controller of this.controllers.values()) {
      controller.abort(new AdapterError('cancelled', 'bridge is shutting down'))
    }
    const pending = [...this.settlePromises.values()]
    if (pending.length > 0) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => setTimeout(resolve, this.config.server.shutdownGraceMs)),
      ])
    }
  }

  private pump(): void {
    if (this.shuttingDown) return
    while (this.settlePromises.size < this.config.limits.maxConcurrentTasks) {
      const next = this.store.nextQueuedTask()
      if (next === null) return
      const controller = new AbortController()
      this.controllers.set(next.id, controller)
      const promise = this.startTask(next.id, controller).finally(() => {
        this.settlePromises.delete(next.id)
        this.controllers.delete(next.id)
        const timer = this.cancelTimers.get(next.id)
        if (timer !== undefined) {
          clearTimeout(timer)
          this.cancelTimers.delete(next.id)
        }
        this.pump()
      })
      this.settlePromises.set(next.id, promise)
    }
  }

  private async startTask(taskId: string, controller: AbortController): Promise<void> {
    const task = this.store.getTask(taskId)
    if (task === null || task.status !== 'queued') return
    if (task.cancelRequestedAt !== null) {
      const now = nowIso()
      this.store.applyTaskChange(taskId, {
        status: 'cancelled',
        finishedAt: now,
        finishReason: 'cancelled',
        error: null,
      }, { type: 'task.cancelled', data: { reason: 'cancelled_before_start' }, at: now })
      return
    }

    const workspace = this.workspaces.get(task.workspaceId)
    if (workspace === undefined || !workspace.allowed) {
      const now = nowIso()
      this.store.applyTaskChange(taskId, {
        status: 'failed',
        finishedAt: now,
        finishReason: 'workspace_denied',
        error: { code: 'workspace_denied', message: `workspace ${task.workspaceId} is not allowed`, retryable: false },
      }, { type: 'task.failed', data: { code: 'workspace_denied' }, at: now })
      return
    }

    const startedAt = nowIso()
    this.store.applyTaskChange(taskId, {
      status: 'running',
      startedAt,
      error: null,
    }, { type: 'task.started', data: { status: 'running' }, at: startedAt })
    this.logger.info('task started', { taskId, sessionId: task.sessionId })

    try {
      const route = this.resolveRoute(task.provider, task.model)
      const cwd = this.resolveStoredCwd(workspace, task.cwd)
      const result = await this.adapter.run({
        taskId,
        sessionId: task.sessionId,
        workspace,
        cwd,
        prompt: task.prompt,
        provider: route.provider,
        model: route.model,
        resumeSession: this.store.getSession(task.sessionId)?.dshSessionStarted ?? false,
        signal: controller.signal,
        emit: (type, data) => {
          if (type === 'turn.started') this.store.markSessionStarted(task.sessionId)
          this.recordProgress(taskId, type, data)
        },
        logger: this.logger,
      })
      this.finishSuccess(taskId, result, controller.signal.aborted)
    } catch (error) {
      this.finishFailure(taskId, error, controller.signal.aborted)
    }
  }

  private recordProgress(taskId: string, type: string, data: unknown): void {
    const current = this.store.getTask(taskId)
    if (current === null || ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(current.status)) return
    try {
      const sanitized = sanitizeEventData(data)
      this.store.appendEvent(taskId, 'task.progress', { kind: type, data: sanitized }, nowIso())
    } catch (error) {
      this.logger.warn('failed to record progress event', { taskId, error: errorMessage(error) })
    }
  }

  private finishSuccess(taskId: string, result: AdapterResult, aborted: boolean): void {
    const current = this.store.getTask(taskId)
    if (current === null || isTerminal(current.status)) return
    const now = nowIso()
    if (aborted || current.status === 'cancel_requested' || result.finishReason === 'cancelled') {
      this.finishCancelled(taskId, now)
      return
    }

    const summary = result.resultSummary === null ? null : truncate(result.resultSummary, 200_000)
    const finished = this.store.applyTaskChange(taskId, {
      status: 'succeeded',
      finishedAt: now,
      finishReason: result.finishReason,
      resultSummary: summary,
      error: null,
    }, {
      type: 'task.completed',
      data: { status: 'succeeded', finish_reason: result.finishReason, has_result: summary !== null },
      at: now,
    })
    this.store.trimEvents(taskId, this.config.limits.maxEventsPerTask)
    this.store.touchSession(current.sessionId, now, taskId)
    this.logger.info('task succeeded', { taskId, finishReason: result.finishReason })
    void finished
  }

  private finishFailure(taskId: string, error: unknown, aborted: boolean): void {
    const current = this.store.getTask(taskId)
    if (current === null || isTerminal(current.status)) return
    const now = nowIso()
    if (aborted || current.status === 'cancel_requested') {
      this.finishCancelled(taskId, now)
      return
    }
    if (this.shuttingDown) {
      this.finishInterrupted(taskId, now, 'bridge_shutdown')
      return
    }

    const adapterError = error instanceof AdapterError ? error : null
    const taskError: TaskError = {
      code: adapterError?.code ?? 'adapter_failed',
      message: redactSecrets(adapterError?.message ?? errorMessage(error)),
      retryable: adapterError?.retryable ?? false,
      ...(adapterError?.details === undefined ? {} : { details: sanitizeEventData(adapterError.details) }),
    }
    this.store.applyTaskChange(taskId, {
      status: 'failed',
      finishedAt: now,
      finishReason: taskError.code,
      error: taskError,
    }, {
      type: 'task.failed',
      data: { status: 'failed', code: taskError.code, retryable: taskError.retryable },
      at: now,
    })
    this.store.trimEvents(taskId, this.config.limits.maxEventsPerTask)
    this.store.touchSession(current.sessionId, now, taskId)
    this.logger.warn('task failed', { taskId, code: taskError.code, error: taskError.message })
  }

  private finishCancelled(taskId: string, now: string): void {
    const current = this.store.getTask(taskId)
    if (current === null || isTerminal(current.status)) return
    this.store.applyTaskChange(taskId, {
      status: 'cancelled',
      finishedAt: now,
      finishReason: 'cancelled',
      error: null,
    }, { type: 'task.cancelled', data: { reason: 'cancel_requested' }, at: now })
    this.store.trimEvents(taskId, this.config.limits.maxEventsPerTask)
    this.store.touchSession(current.sessionId, now, taskId)
    this.logger.info('task cancelled', { taskId })
  }

  private finishInterrupted(taskId: string, now: string, reason: string): void {
    const current = this.store.getTask(taskId)
    if (current === null || isTerminal(current.status)) return
    this.store.applyTaskChange(taskId, {
      status: 'interrupted',
      finishedAt: now,
      finishReason: reason,
      error: {
        code: 'interrupted',
        message: 'The bridge stopped while this task was in progress. The task was not re-sent.',
        retryable: false,
      },
    }, { type: 'task.interrupted', data: { reason }, at: now })
    this.store.touchSession(current.sessionId, now, taskId)
    this.logger.warn('task interrupted', { taskId, reason })
  }

  private armForceCancel(taskId: string): void {
    if (this.cancelTimers.has(taskId)) return
    const timer = setTimeout(() => {
      this.cancelTimers.delete(taskId)
      const current = this.store.getTask(taskId)
      if (current === null || isTerminal(current.status)) return
      this.logger.warn('force-cancelling task after grace period', { taskId })
      this.controllers.get(taskId)?.abort(new AdapterError('cancelled', 'forced cancel'))
      this.finishCancelled(taskId, nowIso())
    }, FORCE_CANCEL_GRACE_MS)
    timer.unref()
    this.cancelTimers.set(taskId, timer)
  }

  private replayOrConflict(clientRequestId: string, fingerprint: string): SubmitResult | null {
    const existing = this.store.findTaskByClientRequestId(clientRequestId)
    if (existing === null) return null
    if (existing.requestFingerprint !== fingerprint) throw idempotencyConflict(existing)
    return { task: existing, replayed: true }
  }

  private assertQueueCapacity(): void {
    if (this.store.countQueuedTasks() >= this.config.limits.maxQueueSize) {
      throw new BridgeError('queue_full', 'task queue is full; retry later', { retryable: true })
    }
  }

  private validatePrompt(prompt: string): string {
    const trimmed = prompt.trim()
    if (trimmed.length === 0) throw new BridgeError('invalid_request', 'prompt must not be empty')
    if (trimmed.includes('\u0000')) throw new BridgeError('invalid_request', 'prompt must not contain NUL bytes')
    if (trimmed.length > this.config.limits.maxPromptChars) {
      throw new BridgeError('invalid_request', `prompt exceeds ${this.config.limits.maxPromptChars} characters`)
    }
    return trimmed
  }

  private validateClientRequestId(value: string | null): string | null {
    if (value === null) return null
    if (!CLIENT_REQUEST_ID_PATTERN.test(value)) {
      throw new BridgeError('invalid_request', 'client_request_id must match /^[A-Za-z0-9._:-]{1,128}$/')
    }
    return value
  }

  private requireAllowedWorkspace(workspaceId: string): Workspace {
    const workspace = this.workspaces.get(workspaceId)
    if (workspace === undefined) throw new BridgeError('workspace_denied', `unknown workspace: ${workspaceId}`)
    if (!workspace.allowed) throw new BridgeError('workspace_denied', `workspace is not allowed: ${workspaceId}`)
    return workspace
  }

  /** Re-validate a cwd persisted at submission time before spawning DSH. */
  private resolveStoredCwd(workspace: Workspace, stored: string | null): string {
    if (stored === null) return workspace.cwd
    const rel = relative(workspace.cwd, stored)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new BridgeError('workspace_denied', 'stored cwd escapes the workspace root')
    }
    if (!existsSync(stored)) throw new BridgeError('workspace_denied', 'stored cwd no longer exists')
    let real: string
    try {
      real = realpathSync.native(stored)
    } catch (error) {
      throw new BridgeError('workspace_denied', `cannot resolve stored cwd: ${errorMessage(error)}`)
    }
    const realRel = relative(workspace.cwd, real)
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new BridgeError('workspace_denied', 'stored cwd resolves outside the workspace root')
    }
    if (!statSync(real).isDirectory()) throw new BridgeError('workspace_denied', 'stored cwd is not a directory')
    return real
  }

  /**
   * Resolve an optional relative directory inside the workspace root. Absolute
   * paths, drive-relative paths, `..` escapes and junctions/symlinks pointing
   * outside the root are rejected so a task cannot escape the allowlist.
   */
  private resolveCwd(workspace: Workspace, requested: string | null): string {
    if (requested === null) return workspace.cwd
    const trimmed = requested.trim()
    if (trimmed === '' || trimmed === '.' || trimmed === './') return workspace.cwd
    if (trimmed.includes('\u0000')) throw new BridgeError('invalid_request', 'cwd must not contain NUL bytes')
    if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
      throw new BridgeError('workspace_denied', 'cwd must be a relative path inside the workspace')
    }
    const candidate = resolve(workspace.cwd, trimmed)
    const rel = relative(workspace.cwd, candidate)
    if (rel === '' ) return workspace.cwd
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new BridgeError('workspace_denied', 'cwd escapes the workspace root')
    }
    if (!existsSync(candidate)) throw new BridgeError('invalid_request', 'cwd does not exist')
    let real: string
    try {
      real = realpathSync.native(candidate)
    } catch (error) {
      throw new BridgeError('invalid_request', `cannot resolve cwd: ${errorMessage(error)}`)
    }
    const realRel = relative(workspace.cwd, real)
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new BridgeError('workspace_denied', 'cwd resolves outside the workspace root')
    }
    if (!statSync(real).isDirectory()) throw new BridgeError('invalid_request', 'cwd is not a directory')
    return real
  }

  private resolveRoute(providerOverride: string | null | undefined, modelOverride: string | null | undefined): {
    provider: string
    model: string
  } {
    const provider = this.validateRouteName(providerOverride, 'provider')
    const model = this.validateRouteName(modelOverride, 'model')
    return resolveAdapterRoute(this.config.adapter, provider, model)
  }

  private fingerprint(
    kind: 'new' | 'followup',
    workspaceId: string,
    cwd: string,
    sessionId: string | null,
    prompt: string,
    provider: string,
    model: string,
  ): string {
    return sha256Hex(JSON.stringify({ kind, workspaceId, cwd, sessionId, prompt, provider, model }))
  }

  private validateRouteName(value: string | null | undefined, field: string): string | null {
    if (value === undefined || value === null) return null
    const trimmed = value.trim()
    if (trimmed === '') return null
    if (trimmed.length > 200) {
      throw new BridgeError('invalid_request', `${field} must be 200 characters or fewer`)
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(trimmed)) {
      throw new BridgeError('invalid_request', `${field} contains unsupported characters`)
    }
    return trimmed
  }
}

function idempotencyConflict(task: TaskRecord): BridgeError {
  return new BridgeError('idempotency_conflict',
    `client_request_id was already used for a different request (task ${task.id})`)
}

function sessionBusy(active: TaskRecord | null): BridgeError {
  return new BridgeError('session_busy',
    active === null ? 'session already has an active task' : `session already has an active task (${active.id})`,
    { details: active === null ? undefined : { active_task_id: active.id } })
}

function isTerminal(status: TaskRecord['status']): boolean {
  return ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(status)
}

function firstLine(prompt: string): string {
  const line = prompt.trim().split(/\r?\n/, 1)[0] ?? ''
  return truncate(line, 120)
}

function sanitizeEventData(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return truncate(redactSecrets(value), 4_000)
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (depth >= 6) return '[depth limit]'
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitizeEventData(item, depth + 1))
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      output[truncate(redactSecrets(key), 128)] = sanitizeEventData(item, depth + 1)
    }
    if (JSON.stringify(output).length > 16_384) return '[payload too large]'
    return output
  }
  return String(value)
}
