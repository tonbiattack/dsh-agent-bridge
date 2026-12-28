import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { MockAdapter } from '../src/adapters/mock.ts'
import { BridgeApp } from '../src/app.ts'
import { createLogger, loadConfig } from '../src/config.ts'
import { BridgeServer } from '../src/server.ts'
import { TaskStore } from '../src/store.ts'
import { TaskManager } from '../src/task-manager.ts'
import type { BridgeConfig, TaskRecord, TaskStatus } from '../src/types.ts'

export interface TestContext {
  dir: string
  workspace: string
  config: BridgeConfig
  token: string
  readToken: string
  url: string
  store: TaskStore
  manager: TaskManager
  server: BridgeServer
  adapter: MockAdapter
  close(): Promise<void>
}

export interface StartOptions {
  mutate?: (raw: Record<string, unknown>) => void
  stepDelayMs?: number
  limits?: Partial<BridgeConfig['limits']>
}

export async function startTestServer(options: StartOptions = {}): Promise<TestContext> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-test-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const token = randomBytes(32).toString('base64url')
  const readToken = randomBytes(32).toString('base64url')

  const raw: Record<string, unknown> = {
    server: { host: '127.0.0.1', port: 0 },
    auth: {
      tokens: [
        { name: 'muse', scopes: ['read', 'execute', 'cancel'], tokenEnv: 'DSH_BRIDGE_TEST_TOKEN' },
        { name: 'reader', scopes: ['read'], tokenEnv: 'DSH_BRIDGE_TEST_READ_TOKEN' },
      ],
      requestsPerMinute: 10_000,
    },
    workspaces: [
      { id: 'demo', name: 'Demo', path: 'workspace', description: 'test workspace' },
      { id: 'blocked', name: 'Blocked', path: 'workspace', allowed: false },
    ],
    adapter: { kind: 'mock', mock: { stepDelayMs: options.stepDelayMs ?? 5 } },
    limits: {
      maxConcurrentTasks: 2,
      maxQueueSize: 10,
      maxPromptChars: 2_000,
      maxEventsPerTask: 500,
      ...options.limits,
    },
    store: { path: 'data/bridge.sqlite' },
    logging: { level: 'error' },
  }
  options.mutate?.(raw)
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify(raw, null, 2))

  const env = {
    ...process.env,
    DSH_BRIDGE_TEST_TOKEN: token,
    DSH_BRIDGE_TEST_READ_TOKEN: readToken,
  } as NodeJS.ProcessEnv
  const config = loadConfig({ configPath, env })
  // Port 0 is reserved for tests so the OS assigns a free port.
  config.server.port = 0

  const logger = createLogger('error')
  const adapter = new MockAdapter({ stepDelayMs: options.stepDelayMs ?? 5 })
  const store = new TaskStore(join(dir, 'data', 'bridge.sqlite'))
  const manager = new TaskManager({ store, adapter, config, logger })
  const app = new BridgeApp({ config, manager, adapter, logger })
  const server = new BridgeServer({ app, config, logger })
  const listening = await server.listen()

  return {
    dir,
    workspace,
    config,
    token,
    readToken,
    url: listening.url,
    store,
    manager,
    server,
    adapter,
    async close() {
      await server.close(1_000)
      await manager.shutdown()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export interface ApiResult {
  status: number
  body: Record<string, unknown>
  headers: Headers
}

export async function api(
  context: TestContext,
  method: string,
  path: string,
  options: { token?: string | null; body?: unknown } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = {}
  if (options.token !== null) headers.Authorization = `Bearer ${options.token ?? context.token}`
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  const response = await fetch(`${context.url}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await response.text()
  return {
    status: response.status,
    body: text === '' ? {} : JSON.parse(text) as Record<string, unknown>,
    headers: response.headers,
  }
}

export async function waitForTask(
  context: TestContext,
  taskId: string,
  predicate: (task: TaskRecord) => boolean,
  timeoutMs = 5_000,
): Promise<TaskRecord> {
  const deadline = Date.now() + timeoutMs
  let last: TaskRecord | null = null
  while (Date.now() < deadline) {
    const response = await api(context, 'GET', `/v1/tasks/${taskId}`)
    if (response.status === 200) {
      const task = toTaskRecord(response.body.task as Record<string, unknown>)
      last = task
      if (predicate(task)) return task
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`task ${taskId} did not reach the expected state; last=${JSON.stringify(last)}`)
}

function toTaskRecord(view: Record<string, unknown>): TaskRecord {
  return {
    id: view.id as string,
    status: view.status as TaskStatus,
    workspaceId: view.workspace_id as string,
    sessionId: view.session_id as string,
    cwd: (view.cwd as string | null | undefined) ?? null,
    clientRequestId: (view.client_request_id as string | null | undefined) ?? null,
    requestFingerprint: '',
    prompt: '',
    provider: (view.provider as string | null | undefined) ?? null,
    model: (view.model as string | null | undefined) ?? null,
    createdAt: view.created_at as string,
    updatedAt: view.updated_at as string,
    startedAt: (view.started_at as string | null | undefined) ?? null,
    finishedAt: (view.finished_at as string | null | undefined) ?? null,
    resultSummary: (view.result_summary as string | null | undefined) ?? null,
    error: (view.error as TaskRecord['error']) ?? null,
    finishReason: (view.finish_reason as string | null | undefined) ?? null,
    lastEventId: view.last_event_id as number,
    cancelRequestedAt: null,
  }
}

export async function waitForStatus(
  context: TestContext,
  taskId: string,
  status: TaskStatus,
  timeoutMs = 5_000,
): Promise<TaskRecord> {
  return waitForTask(context, taskId, (task) => task.status === status, timeoutMs)
}

export function taskIdOf(response: ApiResult): string {
  const id = response.body.task_id
  if (typeof id !== 'string') throw new Error(`response has no task_id: ${JSON.stringify(response.body)}`)
  return id
}
