import type { IncomingMessage, ServerResponse } from 'node:http'
import { authenticate, RateLimiter, requireScope, type AuthContext } from './auth.ts'
import { BridgeError } from './errors.ts'
import {
  MAX_EVENT_PAGE,
  eventView,
  methodNotAllowed,
  parseIntParam,
  readJsonBody,
  sendError,
  sendJson,
  taskView,
} from './http.ts'
import type { TaskManager } from './task-manager.ts'
import type { BridgeConfig, DshAdapter, Logger, SessionRecord, Workspace } from './types.ts'
import { newId } from './util.ts'

export const BRIDGE_VERSION = '0.1.0'

export class BridgeApp {
  private readonly config: BridgeConfig
  private readonly manager: TaskManager
  private readonly adapter: DshAdapter
  private readonly logger: Logger
  private readonly rateLimiter: RateLimiter
  private readonly startedAt = Date.now()

  constructor(options: { config: BridgeConfig; manager: TaskManager; adapter: DshAdapter; logger: Logger }) {
    this.config = options.config
    this.manager = options.manager
    this.adapter = options.adapter
    this.logger = options.logger
    this.rateLimiter = new RateLimiter(options.config.auth.requestsPerMinute)
  }

  capabilities(): Record<string, unknown> {
    return {
      object: 'bridge.capabilities',
      bridge_version: BRIDGE_VERSION,
      api_version: 'v1',
      adapter: {
        kind: this.adapter.kind,
        version: this.adapter.version,
        provider: this.config.adapter.provider,
        model: this.config.adapter.model,
        routes: Object.fromEntries(
          Object.entries(this.config.adapter.routes).map(([provider, route]) => [provider, {
            default_model: route.defaultModel ?? null,
            aliases: route.aliases ?? {},
          }]),
        ),
        supports_cancel: this.adapter.supportsCancel,
        supports_resume: this.adapter.supportsResume,
        supports_model_override: true,
      },
      features: {
        workspaces: true,
        sessions: true,
        session_follow_up: true,
        session_reuse: true,
        project_cwd: true,
        session_discovery: false,
        task_events: true,
        idempotency: true,
        provider_override: true,
        cancel: this.adapter.supportsCancel,
        waiting_for_input: false,
        result_after_restart: false,
      },
      limits: {
        max_concurrent_tasks: this.config.limits.maxConcurrentTasks,
        max_queue_size: this.config.limits.maxQueueSize,
        max_prompt_chars: this.config.limits.maxPromptChars,
        max_events_per_task: this.config.limits.maxEventsPerTask,
        max_event_page: MAX_EVENT_PAGE,
        max_body_bytes: this.config.server.maxBodyBytes,
      },
      security: {
        authentication: this.config.auth.devNoAuth ? 'none (devNoAuth)' : 'bearer',
        scopes: ['read', 'execute', 'cancel'],
        approvals: 'auto-reject',
      },
      notes: [
        'A task succeeds only after a trustworthy DSH turn/end event with kind "completed" or "max-tokens".',
        'Cancelling a running task stops its DSH runtime process; the persisted session can be resumed later.',
        'Tasks in the same workspace and cwd reuse the most recent bridge session; use POST /v1/sessions/{id}/tasks to continue a specific session.',
        'cwd is a relative directory inside the workspace root; absolute paths and escapes are rejected.',
        'waiting_for_input is not produced in v0.1 because DSH approval requests are rejected.',
      ],
    }
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const requestId = newId('req')
    const started = performance.now()
    response.setHeader('X-Request-Id', requestId)
    let path = request.url ?? '/'
    try {
      const url = new URL(request.url ?? '/', 'http://localhost')
      path = url.pathname
      await this.route(request, response, url, requestId)
    } catch (error) {
      sendError(response, error, this.logger, requestId)
      if (error instanceof BridgeError && error.code === 'payload_too_large') {
        response.once('finish', () => request.destroy())
      }
    } finally {
      this.logger.info('http request', {
        requestId,
        method: request.method ?? 'GET',
        path,
        status: response.statusCode,
        durationMs: Math.round(performance.now() - started),
      })
    }
  }

  private async route(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    requestId: string,
  ): Promise<void> {
    const segments = url.pathname.split('/').filter((segment) => segment.length > 0).map((segment) => {
      try {
        return decodeURIComponent(segment)
      } catch {
        throw new BridgeError('invalid_request', 'malformed URL path')
      }
    })
    const method = request.method ?? 'GET'

    if (segments.length === 1 && segments[0] === 'healthz') {
      if (method !== 'GET') return methodNotAllowed(response, ['GET'])
      sendJson(response, 200, {
        status: 'ok',
        version: BRIDGE_VERSION,
        adapter: this.adapter.kind,
        uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
        active_tasks: this.manager.runningCount,
      })
      return
    }

    if (segments.length < 1 || segments[0] !== 'v1') {
      throw new BridgeError('not_found', 'endpoint not found')
    }
    if (segments.length === 1) {
      throw new BridgeError('invalid_request', 'missing API version segment, use /v1/...')
    }

    const auth = this.authenticateRequest(request)
    if (!this.rateLimiter.allow(auth.tokenName)) {
      throw new BridgeError('rate_limited', 'too many requests; retry later', { retryable: true })
    }

    const [, resource, ...rest] = segments

    if (resource === 'capabilities' && rest.length === 0) {
      if (method !== 'GET') return methodNotAllowed(response, ['GET'])
      requireScope(auth, 'read')
      sendJson(response, 200, this.capabilities())
      return
    }

    if (resource === 'workspaces' && rest.length === 0) {
      if (method !== 'GET') return methodNotAllowed(response, ['GET'])
      requireScope(auth, 'read')
      sendJson(response, 200, { workspaces: this.manager.workspaceList.map(workspaceView) })
      return
    }

    if (resource === 'sessions' && rest.length === 0) {
      if (method !== 'GET') return methodNotAllowed(response, ['GET'])
      requireScope(auth, 'read')
      const workspaceId = url.searchParams.get('workspace_id')
      if (workspaceId === null || workspaceId.trim() === '') {
        throw new BridgeError('invalid_request', 'workspace_id query parameter is required')
      }
      const sessions = await this.manager.listSessions(workspaceId)
      sendJson(response, 200, { sessions: sessions.map(sessionView) })
      return
    }

    if (resource === 'tasks' && rest.length === 0) {
      if (method !== 'POST') return methodNotAllowed(response, ['POST'])
      requireScope(auth, 'execute')
      const body = await readJsonBody(request, this.config.server.maxBodyBytes)
      const workspaceId = requireString(body.workspace_id, 'workspace_id')
      const prompt = requireString(body.prompt, 'prompt')
      const cwd = optionalString(body.cwd, 'cwd')
      const clientRequestId = optionalString(body.client_request_id, 'client_request_id')
      const provider = optionalString(body.provider, 'provider')
      const model = optionalString(body.model, 'model')
      const result = this.manager.submitNew({ workspaceId, cwd, prompt, clientRequestId, provider, model })
      this.sendTaskAccepted(response, result, requestId)
      return
    }

    if (resource === 'tasks' && rest.length >= 1) {
      const taskId = rest[0] as string
      if (rest.length === 1) {
        if (method !== 'GET') return methodNotAllowed(response, ['GET'])
        requireScope(auth, 'read')
        sendJson(response, 200, { task: taskView(this.manager.getTask(taskId)) })
        return
      }
      if (rest.length === 2 && rest[1] === 'events') {
        if (method !== 'GET') return methodNotAllowed(response, ['GET'])
        requireScope(auth, 'read')
        const after = parseIntParam(url.searchParams.get('after') ?? undefined, 'after', 0, Number.MAX_SAFE_INTEGER, 0)
        const limit = parseIntParam(url.searchParams.get('limit') ?? undefined, 'limit', 1, MAX_EVENT_PAGE, 100)
        const events = this.manager.getEvents(taskId, after, limit + 1)
        const hasMore = events.length > limit
        const page = hasMore ? events.slice(0, limit) : events
        const last = page.at(-1)
        sendJson(response, 200, {
          task_id: taskId,
          events: page.map(eventView),
          has_more: hasMore,
          next_after: last?.id ?? after,
        })
        return
      }
      if (rest.length === 2 && rest[1] === 'cancel') {
        if (method !== 'POST') return methodNotAllowed(response, ['POST'])
        requireScope(auth, 'cancel')
        const task = this.manager.cancel(taskId)
        sendJson(response, 202, {
          task_id: task.id,
          status: task.status,
          task: taskView(task),
        })
        return
      }
      throw new BridgeError('not_found', 'endpoint not found')
    }

    if (resource === 'sessions' && rest.length === 2 && rest[1] === 'tasks') {
      if (method !== 'POST') return methodNotAllowed(response, ['POST'])
      requireScope(auth, 'execute')
      const body = await readJsonBody(request, this.config.server.maxBodyBytes)
      const prompt = requireString(body.prompt, 'prompt')
      const cwd = optionalString(body.cwd, 'cwd')
      const clientRequestId = optionalString(body.client_request_id, 'client_request_id')
      const provider = optionalString(body.provider, 'provider')
      const model = optionalString(body.model, 'model')
      const result = this.manager.submitFollowUp(rest[0] as string, { prompt, cwd, clientRequestId, provider, model })
      this.sendTaskAccepted(response, result, requestId)
      return
    }

    throw new BridgeError('not_found', 'endpoint not found')
  }

  private sendTaskAccepted(
    response: ServerResponse,
    result: { task: import('./types.ts').TaskRecord; replayed: boolean },
    requestId: string,
  ): void {
    response.setHeader('X-Request-Id', requestId)
    sendJson(response, result.replayed ? 200 : 202, {
      task_id: result.task.id,
      session_id: result.task.sessionId,
      status: result.task.status,
      replayed: result.replayed,
      task: taskView(result.task),
    })
  }

  private authenticateRequest(request: IncomingMessage): AuthContext {
    const header = request.headers.authorization
    return authenticate(Array.isArray(header) ? header[0] : header, this.config.auth.tokens, this.config.auth.devNoAuth)
  }
}

function workspaceView(workspace: Workspace): Record<string, unknown> {
  return {
    id: workspace.id,
    name: workspace.name,
    description: workspace.description ?? null,
    allowed: workspace.allowed,
  }
}

function sessionView(session: SessionRecord): Record<string, unknown> {
  return {
    id: session.id,
    workspace_id: session.workspaceId,
    cwd: session.cwd,
    title: session.title,
    source: session.source,
    created_at: session.createdAt,
    updated_at: session.updatedAt,
    last_task_id: session.lastTaskId,
  }
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new BridgeError('invalid_request', `${name} must be a string`)
  return value
}

function optionalString(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new BridgeError('invalid_request', `${name} must be a string`)
  return value
}
