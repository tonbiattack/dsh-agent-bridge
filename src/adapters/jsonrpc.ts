import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { AdapterError } from '../errors.ts'
import { StringTail } from '../util.ts'

export interface SpawnJsonRpcOptions {
  command: string
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface JsonRpcExit {
  code: number | null
  signal: NodeJS.Signals | null
}

type NotificationHandler = (params: unknown) => void
type ServerRequestHandler = (params: unknown) => unknown | Promise<unknown>

const MAX_LINE_BYTES = 32 * 1024 * 1024

export class JsonRpcConnection {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, PendingRequest>()
  private readonly notificationHandlers = new Map<string, Set<NotificationHandler>>()
  private readonly serverRequestHandlers = new Map<string, ServerRequestHandler>()
  private readonly exitListeners = new Set<(exit: JsonRpcExit) => void>()
  private readonly stderrTail = new StringTail(16_384)
  private readonly stdoutTail = new StringTail(4_096)
  private nextId = 1
  private buffer = ''
  private closed = false
  readonly exit: Promise<JsonRpcExit>

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child
    this.exit = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        this.closed = true
        this.rejectAll(new AdapterError('dsh_exited', `DSH runtime exited (code=${String(code)}, signal=${String(signal)})`))
        resolve({ code, signal })
        for (const listener of this.exitListeners) listener({ code, signal })
      })
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail.append(chunk)
    })
    child.on('error', (error) => {
      this.closed = true
      this.rejectAll(new AdapterError('dsh_exited', `failed to run DSH runtime: ${error.message}`))
    })
    child.stdin.on('error', () => {
      // EPIPE after the child exits is reported through the exit event.
    })
  }

  static spawn(options: SpawnJsonRpcOptions): JsonRpcConnection {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    return new JsonRpcConnection(child)
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  get stderr(): string {
    return this.stderrTail.toString()
  }

  get stdoutRemainder(): string {
    return this.stdoutTail.toString()
  }

  get isClosed(): boolean {
    return this.closed
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new AdapterError('dsh_exited', 'DSH runtime is not running'))
    }
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new AdapterError('dsh_timeout', `DSH runtime did not answer ${method} within ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params })
  }

  onNotification(method: string, handler: NotificationHandler): () => void {
    let handlers = this.notificationHandlers.get(method)
    if (handlers === undefined) {
      handlers = new Set()
      this.notificationHandlers.set(method, handlers)
    }
    handlers.add(handler)
    return () => {
      handlers?.delete(handler)
    }
  }

  onServerRequest(method: string, handler: ServerRequestHandler): () => void {
    this.serverRequestHandlers.set(method, handler)
    return () => {
      if (this.serverRequestHandlers.get(method) === handler) this.serverRequestHandlers.delete(method)
    }
  }

  onExit(listener: (exit: JsonRpcExit) => void): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  async shutdown(graceMs: number): Promise<void> {
    if (this.closed) return
    try {
      await this.request('shutdown', {}, graceMs)
    } catch {
      // Fall through to a hard kill.
    }
    const exited = await Promise.race([
      this.exit.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), Math.min(graceMs, 5_000))),
    ])
    if (!exited) this.kill()
  }

  kill(): void {
    if (this.closed) return
    try {
      this.child.kill()
    } catch {
      // The process may already be gone.
    }
    const timer = setTimeout(() => {
      if (!this.closed) {
        try {
          this.child.kill('SIGKILL')
        } catch {
          // Ignore.
        }
      }
    }, 2_000)
    timer.unref()
  }

  private write(message: unknown): void {
    if (this.closed) return
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`)
    } catch (error) {
      this.rejectAll(new AdapterError('dsh_exited', `cannot write to DSH runtime: ${String(error)}`))
    }
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk
    this.stdoutTail.append(chunk)
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.buffer = ''
      this.rejectAll(new AdapterError('dsh_protocol', 'DSH runtime sent an oversized protocol line'))
      this.kill()
      return
    }
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line.length > 0) this.dispatch(line)
      index = this.buffer.indexOf('\n')
    }
  }

  private dispatch(line: string): void {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (typeof message !== 'object' || message === null) return
    const record = message as Record<string, unknown>

    if (record.method !== undefined && record.id !== undefined) {
      void this.handleServerMessage(record)
      return
    }
    if (record.method !== undefined) {
      const handlers = this.notificationHandlers.get(String(record.method))
      if (handlers !== undefined) {
        for (const handler of handlers) {
          try {
            handler(record.params)
          } catch {
            // A notification handler must not crash the transport.
          }
        }
      }
      return
    }
    if (record.id === undefined) return

    const pending = this.pending.get(Number(record.id))
    if (pending === undefined) return
    this.pending.delete(Number(record.id))
    clearTimeout(pending.timer)
    if (record.error !== undefined) {
      const error = record.error as { code?: unknown; message?: unknown; data?: unknown }
      pending.reject(new AdapterError(
        `dsh_error_${String(error.code ?? 'unknown')}`,
        typeof error.message === 'string' ? error.message : 'DSH runtime returned an error',
        { details: error.data },
      ))
      return
    }
    pending.resolve(record.result)
  }

  private async handleServerMessage(record: Record<string, unknown>): Promise<void> {
    const id = record.id
    const method = String(record.method)
    const handler = this.serverRequestHandlers.get(method)
    if (handler === undefined) {
      this.write({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `bridge does not handle ${method}` },
      })
      return
    }
    try {
      const result = await handler(record.params)
      this.write({ jsonrpc: '2.0', id, result: result ?? null })
    } catch (error) {
      this.write({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      })
    }
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.pending.delete(id)
    }
  }
}
