export type ErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'idempotency_conflict'
  | 'session_busy'
  | 'task_finished'
  | 'queue_full'
  | 'workspace_denied'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'rate_limited'
  | 'internal'
  | 'adapter_unavailable'
  | 'adapter_failed'
  | 'session_resume_failed'
  | 'session_not_found'
  | 'turn_timeout'
  | 'output_limit'
  | 'dsh_exited'
  | 'cancelled'

const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  idempotency_conflict: 409,
  session_busy: 409,
  task_finished: 409,
  queue_full: 429,
  workspace_denied: 403,
  payload_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  internal: 500,
  adapter_unavailable: 503,
  adapter_failed: 502,
  session_resume_failed: 409,
  session_not_found: 404,
  turn_timeout: 504,
  output_limit: 502,
  dsh_exited: 502,
  cancelled: 409,
}

export class BridgeError extends Error {
  readonly status: number
  readonly code: string
  readonly retryable: boolean
  readonly details: unknown

  constructor(code: ErrorCode | string, message: string, options: {
    status?: number
    retryable?: boolean
    details?: unknown
  } = {}) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    this.status = options.status ?? STATUS_BY_CODE[code] ?? 500
    this.retryable = options.retryable ?? false
    this.details = options.details
  }
}

export class AdapterError extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly details: unknown

  constructor(code: string, message: string, options: {
    retryable?: boolean
    details?: unknown
  } = {}) {
    super(message)
    this.name = 'AdapterError'
    this.code = code
    this.retryable = options.retryable ?? false
    this.details = options.details
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

export function toBridgeError(error: unknown): BridgeError {
  if (error instanceof BridgeError) return error
  if (error instanceof AdapterError) {
    return new BridgeError(error.code, error.message, {
      status: error.code === 'cancelled' ? 409 : 502,
      retryable: error.retryable,
      details: error.details,
    })
  }
  return new BridgeError('internal', errorMessage(error))
}
