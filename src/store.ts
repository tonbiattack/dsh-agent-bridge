import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  SessionRecord,
  TaskError,
  TaskEventRecord,
  TaskRecord,
  TaskStatus,
} from './types.ts'

interface TaskRow {
  id: string
  status: string
  workspace_id: string
  session_id: string
  cwd: string | null
  client_request_id: string | null
  request_fingerprint: string
  prompt: string
  provider: string | null
  model: string | null
  created_at: string
  updated_at: string
  started_at: string | null
  finished_at: string | null
  result_summary: string | null
  error_json: string | null
  finish_reason: string | null
  last_event_id: number
  cancel_requested_at: string | null
}

interface EventRow {
  task_id: string
  seq: number
  at: string
  type: string
  data_json: string | null
}

interface SessionRow {
  id: string
  workspace_id: string
  cwd: string | null
  title: string | null
  source: string
  created_at: string
  updated_at: string
  last_task_id: string | null
  dsh_session_started: number
}

export interface CreateTaskInput {
  id: string
  status: TaskStatus
  workspaceId: string
  sessionId: string
  cwd: string | null
  clientRequestId: string | null
  requestFingerprint: string
  prompt: string
  provider?: string | null
  model?: string | null
  now: string
  initialEvent: { type: string; data: unknown }
}

export type CreateTaskResult =
  | { outcome: 'created'; task: TaskRecord }
  | { outcome: 'replayed'; task: TaskRecord }
  | { outcome: 'conflict'; task: TaskRecord }
  | { outcome: 'session_busy'; task: TaskRecord | null }

export type TaskPatch = Partial<Pick<
  TaskRecord,
  | 'status'
  | 'sessionId'
  | 'startedAt'
  | 'finishedAt'
  | 'resultSummary'
  | 'error'
  | 'finishReason'
  | 'cancelRequestedAt'
  | 'lastEventId'
>>

const PATCH_COLUMNS: Readonly<Record<keyof TaskPatch, string>> = {
  status: 'status',
  sessionId: 'session_id',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  resultSummary: 'result_summary',
  error: 'error_json',
  finishReason: 'finish_reason',
  cancelRequestedAt: 'cancel_requested_at',
  lastEventId: 'last_event_id',
}

const ACTIVE_SQL = "('queued','running','waiting_for_input','cancel_requested')"

export class TaskStore {
  readonly path: string
  private readonly db: DatabaseSync
  private closed = false

  constructor(path: string) {
    this.path = path
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        cwd TEXT,
        title TEXT,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_task_id TEXT,
        dsh_session_started INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        cwd TEXT,
        client_request_id TEXT,
        request_fingerprint TEXT NOT NULL,
        prompt TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        result_summary TEXT,
        error_json TEXT,
        finish_reason TEXT,
        last_event_id INTEGER NOT NULL DEFAULT 0,
        cancel_requested_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_client_request
        ON tasks(client_request_id) WHERE client_request_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_tasks_session_status ON tasks(session_id, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, created_at);
      CREATE TABLE IF NOT EXISTS task_events (
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        at TEXT NOT NULL,
        type TEXT NOT NULL,
        data_json TEXT,
        PRIMARY KEY (task_id, seq)
      );
      PRAGMA user_version = 1;
    `)
    const sessionColumns = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
    if (!sessionColumns.some((column) => column.name === 'dsh_session_started')) {
      // Databases created by 0.1.0 before the column existed.
      this.db.exec('ALTER TABLE sessions ADD COLUMN dsh_session_started INTEGER NOT NULL DEFAULT 0')
    }
    if (!sessionColumns.some((column) => column.name === 'cwd')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN cwd TEXT')
    }
    const taskColumns = this.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>
    if (!taskColumns.some((column) => column.name === 'provider')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN provider TEXT')
    }
    if (!taskColumns.some((column) => column.name === 'model')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN model TEXT')
    }
    if (!taskColumns.some((column) => column.name === 'cwd')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN cwd TEXT')
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_workspace_cwd ON sessions(workspace_id, cwd, updated_at)')
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // The transaction may already be rolled back by SQLite.
      }
      throw error
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  createTask(input: CreateTaskInput, requireIdleSession: boolean): CreateTaskResult {
    return this.transaction(() => {
      if (input.clientRequestId !== null) {
        const existing = this.findTaskByClientRequestId(input.clientRequestId)
        if (existing !== null) {
          return existing.requestFingerprint === input.requestFingerprint
            ? { outcome: 'replayed', task: existing }
            : { outcome: 'conflict', task: existing }
        }
      }
      if (requireIdleSession) {
        const active = this.findActiveTaskForSession(input.sessionId)
        if (active !== null) return { outcome: 'session_busy', task: active }
      }

      this.db.prepare(`
        INSERT INTO tasks (
          id, status, workspace_id, session_id, cwd, client_request_id, request_fingerprint,
          prompt, provider, model, created_at, updated_at, last_event_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      `).run(
        input.id,
        input.status,
        input.workspaceId,
        input.sessionId,
        input.cwd,
        input.clientRequestId,
        input.requestFingerprint,
        input.prompt,
        input.provider ?? null,
        input.model ?? null,
        input.now,
        input.now,
      )
      this.insertEvent(input.id, input.initialEvent.type, input.initialEvent.data, input.now)
      return { outcome: 'created', task: this.getTaskOrThrow(input.id) }
    })
  }

  getTask(id: string): TaskRecord | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined
    return row === undefined ? null : mapTask(row)
  }

  getTaskOrThrow(id: string): TaskRecord {
    const task = this.getTask(id)
    if (task === null) throw new Error(`task ${id} disappeared`)
    return task
  }

  findTaskByClientRequestId(clientRequestId: string): TaskRecord | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE client_request_id = ?')
      .get(clientRequestId) as TaskRow | undefined
    return row === undefined ? null : mapTask(row)
  }

  findActiveTaskForSession(sessionId: string): TaskRecord | null {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE session_id = ? AND status IN ${ACTIVE_SQL} LIMIT 1`)
      .get(sessionId) as TaskRow | undefined
    return row === undefined ? null : mapTask(row)
  }

  countActiveTasks(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM tasks WHERE status IN ${ACTIVE_SQL}`)
      .get() as { count: number }
    return Number(row.count)
  }

  countTasksForSession(sessionId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE session_id = ?')
      .get(sessionId) as { count: number }
    return Number(row.count)
  }

  countQueuedTasks(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE status = 'queued'")
      .get() as { count: number }
    return Number(row.count)
  }

  nextQueuedTask(): TaskRecord | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1")
      .get() as TaskRow | undefined
    return row === undefined ? null : mapTask(row)
  }

  listActiveTasks(): TaskRecord[] {
    const rows = this.db.prepare(`SELECT * FROM tasks WHERE status IN ${ACTIVE_SQL} ORDER BY created_at`)
      .all() as unknown as TaskRow[]
    return rows.map(mapTask)
  }

  applyTaskChange(id: string, patch: TaskPatch, event?: { type: string; data: unknown; at: string }): {
    task: TaskRecord
    event: TaskEventRecord | null
  } {
    return this.transaction(() => {
      const sets: string[] = []
      const values: Array<string | number | null> = []
      for (const key of Object.keys(patch) as Array<keyof TaskPatch>) {
        if (!Object.hasOwn(patch, key)) continue
        const column = PATCH_COLUMNS[key]
        if (column === undefined) continue
        sets.push(`${column} = ?`)
        const value = patch[key]
        values.push(key === 'error' ? (value === null ? null : JSON.stringify(value)) : (value as string | number | null))
      }
      const at = event?.at ?? new Date().toISOString()
      sets.push('updated_at = ?')
      values.push(at)
      values.push(id)
      this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...values)
      const task = this.getTaskOrThrow(id)
      const appended = event === undefined ? null : this.insertEvent(id, event.type, event.data, at)
      const latest = appended === null ? task : this.getTaskOrThrow(id)
      return { task: latest, event: appended }
    })
  }

  updateTask(id: string, patch: TaskPatch): TaskRecord {
    return this.applyTaskChange(id, patch).task
  }

  appendEvent(taskId: string, type: string, data: unknown, at: string): TaskEventRecord {
    return this.transaction(() => this.insertEvent(taskId, type, data, at))
  }

  private insertEvent(taskId: string, type: string, data: unknown, at: string): TaskEventRecord {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM task_events WHERE task_id = ?')
      .get(taskId) as { seq: number }
    const seq = Number(row.seq) + 1
    this.db.prepare('INSERT INTO task_events (task_id, seq, at, type, data_json) VALUES (?, ?, ?, ?, ?)')
      .run(taskId, seq, at, type, data === undefined ? null : JSON.stringify(data))
    this.db.prepare('UPDATE tasks SET last_event_id = ?, updated_at = ? WHERE id = ?').run(seq, at, taskId)
    return { id: seq, taskId, type, at, data: data ?? null }
  }

  listEvents(taskId: string, after: number, limit: number): TaskEventRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM task_events WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
    ).all(taskId, after, limit) as unknown as EventRow[]
    return rows.map(mapEvent)
  }

  listAllEvents(taskId: string): TaskEventRecord[] {
    const rows = this.db.prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY seq ASC')
      .all(taskId) as unknown as EventRow[]
    return rows.map(mapEvent)
  }

  trimEvents(taskId: string, keep: number): number {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT COUNT(*) AS count FROM task_events WHERE task_id = ?')
        .get(taskId) as { count: number }
      const excess = Number(row.count) - keep
      if (excess <= 0) return 0
      this.db.prepare(`
        DELETE FROM task_events WHERE task_id = ? AND seq IN (
          SELECT seq FROM task_events WHERE task_id = ? ORDER BY seq ASC LIMIT ?
        )
      `).run(taskId, taskId, excess)
      return excess
    })
  }

  interruptActiveTasks(now: string): TaskRecord[] {
    const rows = this.db.prepare(
      `SELECT * FROM tasks WHERE status IN ('running','waiting_for_input','cancel_requested')`,
    ).all() as unknown as TaskRow[]
    const interrupted: TaskRecord[] = []
    for (const row of rows) {
      const error: TaskError = {
        code: 'interrupted',
        message: 'The bridge restarted while this task was in progress. The task was not re-sent.',
        retryable: false,
      }
      const result = this.applyTaskChange(row.id, {
        status: 'interrupted',
        finishedAt: now,
        finishReason: 'bridge_restart',
        error,
      }, { type: 'task.interrupted', data: { reason: 'bridge_restart' }, at: now })
      interrupted.push(result.task)
    }
    return interrupted
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined
    return row === undefined ? null : mapSession(row)
  }

  upsertSession(input: {
    id: string
    workspaceId: string
    cwd?: string | null
    title?: string | null
    source: 'bridge' | 'dsh'
    now: string
    lastTaskId?: string | null
  }): SessionRecord {
    const existing = this.getSession(input.id)
    if (existing === null) {
      this.db.prepare(`
        INSERT INTO sessions (id, workspace_id, cwd, title, source, created_at, updated_at, last_task_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.id,
        input.workspaceId,
        input.cwd ?? null,
        input.title ?? null,
        input.source,
        input.now,
        input.now,
        input.lastTaskId ?? null,
      )
    } else {
      this.db.prepare(`
        UPDATE sessions
        SET cwd = COALESCE(?, cwd), title = COALESCE(?, title), updated_at = ?, last_task_id = COALESCE(?, last_task_id)
        WHERE id = ?
      `).run(input.cwd ?? null, input.title ?? null, input.now, input.lastTaskId ?? null, input.id)
    }
    return this.getSessionOrThrow(input.id)
  }

  /** Most recently updated session bound to this workspace and working directory. */
  findSessionForCwd(workspaceId: string, cwd: string): SessionRecord | null {
    const row = this.db.prepare(
      'SELECT * FROM sessions WHERE workspace_id = ? AND cwd = ? AND source = \'bridge\' ORDER BY updated_at DESC LIMIT 1',
    ).get(workspaceId, cwd) as SessionRow | undefined
    return row === undefined ? null : mapSession(row)
  }

  getSessionOrThrow(id: string): SessionRecord {
    const session = this.getSession(id)
    if (session === null) throw new Error(`session ${id} disappeared`)
    return session
  }

  touchSession(id: string, now: string, lastTaskId?: string): void {
    this.db.prepare('UPDATE sessions SET updated_at = ?, last_task_id = COALESCE(?, last_task_id) WHERE id = ?')
      .run(now, lastTaskId ?? null, id)
  }

  /** Record that DSH actually created or resumed this session, so later tasks may resume it. */
  markSessionStarted(id: string): void {
    this.db.prepare('UPDATE sessions SET dsh_session_started = 1 WHERE id = ?').run(id)
  }

  listSessions(workspaceId: string): SessionRecord[] {
    const rows = this.db.prepare('SELECT * FROM sessions WHERE workspace_id = ? ORDER BY updated_at DESC')
      .all(workspaceId) as unknown as SessionRow[]
    return rows.map(mapSession)
  }
}

function mapTask(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    status: row.status as TaskStatus,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    cwd: row.cwd,
    clientRequestId: row.client_request_id,
    requestFingerprint: row.request_fingerprint,
    prompt: row.prompt,
    provider: row.provider,
    model: row.model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    resultSummary: row.result_summary,
    error: parseError(row.error_json),
    finishReason: row.finish_reason,
    lastEventId: Number(row.last_event_id),
    cancelRequestedAt: row.cancel_requested_at,
  }
}

function parseError(json: string | null): TaskError | null {
  if (json === null) return null
  try {
    return JSON.parse(json) as TaskError
  } catch {
    return { code: 'internal', message: json, retryable: false }
  }
}

function mapEvent(row: EventRow): TaskEventRecord {
  return {
    id: Number(row.seq),
    taskId: row.task_id,
    type: row.type,
    at: row.at,
    data: row.data_json === null ? null : JSON.parse(row.data_json) as unknown,
  }
}

function mapSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    cwd: row.cwd,
    title: row.title,
    source: row.source as 'bridge' | 'dsh',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastTaskId: row.last_task_id,
    dshSessionStarted: row.dsh_session_started === 1,
  }
}
