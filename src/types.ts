export type Scope = 'read' | 'execute' | 'cancel'

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_for_input'
  | 'cancel_requested'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
])

export const ACTIVE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'queued',
  'running',
  'waiting_for_input',
  'cancel_requested',
])

export interface TaskError {
  code: string
  message: string
  retryable: boolean
  details?: unknown
}

export interface TaskRecord {
  id: string
  status: TaskStatus
  workspaceId: string
  sessionId: string
  /** Absolute directory (inside the workspace root) this task runs in. */
  cwd: string | null
  clientRequestId: string | null
  requestFingerprint: string
  prompt: string
  /** Provider override requested for this task, or null to use the bridge default. */
  provider: string | null
  /** Model override requested for this task, or null to use the bridge default. */
  model: string | null
  createdAt: string
  updatedAt: string
  startedAt: string | null
  finishedAt: string | null
  resultSummary: string | null
  error: TaskError | null
  finishReason: string | null
  lastEventId: number
  cancelRequestedAt: string | null
}

export interface TaskEventRecord {
  id: number
  taskId: string
  type: string
  at: string
  data: unknown
}

export interface SessionRecord {
  id: string
  workspaceId: string
  /** Absolute directory this session is bound to; null for legacy/discovered rows. */
  cwd: string | null
  title: string | null
  source: 'bridge' | 'dsh'
  createdAt: string
  updatedAt: string
  lastTaskId: string | null
  /** True once DSH reported a started turn, so session/resume is meaningful. */
  dshSessionStarted: boolean
}

export interface Workspace {
  id: string
  name: string
  path: string
  cwd: string
  description?: string
  allowed: boolean
}

export interface TokenConfig {
  name: string
  scopes: Scope[]
  tokenEnv?: string
  tokenSha256?: string
  token?: string
}

export interface RuntimeToken {
  name: string
  scopes: Scope[]
  hash: string
}

export interface ServerConfig {
  host: string
  port: number
  publicUrl?: string
  requestTimeoutMs: number
  maxBodyBytes: number
  shutdownGraceMs: number
  allowNonLoopback: boolean
}

export interface AuthConfig {
  tokens: RuntimeToken[]
  requestsPerMinute: number
  devNoAuth: boolean
}

export interface DshLaunchConfig {
  command?: string
  args?: string[]
  profile: string
  patch?: string
  startupTimeoutMs: number
  turnTimeoutMs: number
  shutdownTimeoutMs: number
}

export interface MockAdapterConfig {
  stepDelayMs: number
}

export interface ProviderRouteConfig {
  /** Model used when a task names this provider without an explicit model. */
  defaultModel?: string
  /** Legacy or short model names mapped to the provider's canonical model id. */
  aliases?: Record<string, string>
}

export interface AdapterConfig {
  kind: 'real' | 'mock'
  provider: string
  model: string
  routes: Record<string, ProviderRouteConfig>
  reasoningEffort?: string
  maxTokens?: number
  dsh: DshLaunchConfig
  mock: MockAdapterConfig
}

export interface LimitsConfig {
  maxConcurrentTasks: number
  maxQueueSize: number
  maxPromptChars: number
  maxEventsPerTask: number
}

export interface BridgeConfig {
  configPath: string
  baseDir: string
  server: ServerConfig
  auth: AuthConfig
  workspaces: Workspace[]
  adapter: AdapterConfig
  limits: LimitsConfig
  store: { path: string }
  logging: { level: 'debug' | 'info' | 'warn' | 'error' }
}

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
}

export type AdapterEmit = (type: string, data?: unknown) => void

export interface AdapterRunContext {
  taskId: string
  sessionId: string
  workspace: Workspace
  /** Resolved working directory: a validated subdirectory of the workspace root. */
  cwd: string
  prompt: string
  /** Effective provider, already resolved through the configured route table. */
  provider: string
  /** Effective model id, already resolved through the configured route table. */
  model: string
  /** False when this task creates the DSH session, true when it continues one. */
  resumeSession: boolean
  signal: AbortSignal
  emit: AdapterEmit
  logger: Logger
}

export interface AdapterResult {
  finishReason: 'completed' | 'max-tokens' | 'cancelled'
  resultSummary: string | null
  warnings: string[]
}

export interface DiscoveredSession {
  id: string
  updatedAt: string
  title: string | null
}

export interface AdapterDoctor {
  ok: boolean
  detail: string
}

export interface DshAdapter {
  readonly kind: string
  readonly version: string
  readonly supportsCancel: boolean
  readonly supportsResume: boolean
  run(context: AdapterRunContext): Promise<AdapterResult>
  listSessions?(workspace: Workspace): Promise<DiscoveredSession[]>
  doctor?(): Promise<AdapterDoctor>
  close?(): Promise<void>
}
