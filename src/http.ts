import type { IncomingMessage, ServerResponse } from 'node:http'
import { BridgeError, toBridgeError } from './errors.ts'
import type { Logger, TaskEventRecord, TaskRecord } from './types.ts'

export const MAX_EVENT_PAGE = 500

export function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (response.writableEnded) return
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload).toString(),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  })
  response.end(payload)
}

export function sendError(
  response: ServerResponse,
  error: unknown,
  logger: Logger,
  requestId: string,
): void {
  const bridgeError = toBridgeError(error)
  if (!(error instanceof BridgeError)) {
    logger.error('unhandled request error', { requestId, error: bridgeError.message })
  }
  const headers: Record<string, string> = {}
  if (bridgeError.status === 401) headers['WWW-Authenticate'] = 'Bearer'
  if (bridgeError.status === 429) headers['Retry-After'] = '60'
  sendJson(response, bridgeError.status, {
    error: {
      code: bridgeError.code,
      message: bridgeError.message,
      retryable: bridgeError.retryable,
      ...(bridgeError.details === undefined ? {} : { details: bridgeError.details }),
      request_id: requestId,
    },
  }, headers)
}

export function methodNotAllowed(response: ServerResponse, allowed: string[]): void {
  sendJson(response, 405, {
    error: {
      code: 'method_not_allowed',
      message: `allowed methods: ${allowed.join(', ')}`,
      retryable: false,
    },
  }, { Allow: allowed.join(', ') })
}

async function drain(request: IncomingMessage, maxBytes: number): Promise<void> {
  let drained = 0
  try {
    for await (const chunk of request) {
      drained += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk as string)
      if (drained > maxBytes) {
        request.destroy()
        return
      }
    }
  } catch {
    // The client may abort mid-upload; the 413 is still the useful answer.
  }
}

export async function readJsonBody(request: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const declared = request.headers['content-length']
  if (declared !== undefined && Number(declared) > limit) {
    // Drain the upload before answering so the client can read the 413 instead
    // of seeing a connection reset. Abusive bodies are cut off.
    await drain(request, Math.max(limit * 8, 1_048_576))
    throw new BridgeError('payload_too_large', `request body exceeds ${limit} bytes`, { status: 413 })
  }
  const contentType = request.headers['content-type']
  if (contentType !== undefined && !/^application\/(?:[a-z0-9.+-]*\+)?json\b/i.test(contentType)) {
    throw new BridgeError('unsupported_media_type', 'Content-Type must be application/json')
  }

  const chunks: Buffer[] = []
  let size = 0
  let tooLarge = false
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buffer.length
    if (size > limit) {
      tooLarge = true
      chunks.length = 0
      if (size > limit * 8 + 1_048_576) {
        request.destroy()
        break
      }
      continue
    }
    chunks.push(buffer)
  }
  if (tooLarge) throw new BridgeError('payload_too_large', `request body exceeds ${limit} bytes`, { status: 413 })
  if (size === 0) throw new BridgeError('invalid_request', 'request body must not be empty')
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new BridgeError('invalid_request', 'request body must be valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new BridgeError('invalid_request', 'request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

export function taskView(task: TaskRecord): Record<string, unknown> {
  return {
    id: task.id,
    status: task.status,
    workspace_id: task.workspaceId,
    session_id: task.sessionId,
    cwd: task.cwd,
    client_request_id: task.clientRequestId,
    provider: task.provider,
    model: task.model,
    result_summary: task.resultSummary,
    error: task.error,
    finish_reason: task.finishReason,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    started_at: task.startedAt,
    finished_at: task.finishedAt,
    last_event_id: task.lastEventId,
  }
}

export function eventView(event: TaskEventRecord): Record<string, unknown> {
  return { id: event.id, type: event.type, at: event.at, data: event.data }
}

export function parseIntParam(raw: string | undefined, name: string, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw)) throw new BridgeError('invalid_request', `${name} must be a non-negative integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new BridgeError('invalid_request', `${name} must be between ${min} and ${max}`)
  }
  return value
}
