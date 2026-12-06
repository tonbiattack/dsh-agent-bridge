import { existsSync } from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { AdapterError, errorMessage } from '../errors.ts'
import type {
  AdapterDoctor,
  AdapterResult,
  AdapterRunContext,
  BridgeConfig,
  DshAdapter,
  Logger,
} from '../types.ts'
import { redactSecrets, truncate } from '../util.ts'
import { JsonRpcConnection } from './jsonrpc.ts'

interface LaunchCommand {
  command: string
  args: string[]
}

interface TurnEndReason {
  kind?: string
  error?: { code?: string; message?: string; status?: number }
  message?: string
}

const DSH_ENTRY_RELATIVE = join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')

/**
 * Real DSH adapter over the official stdio JSON-RPC SDK.
 *
 * The SDK has no per-session cancel or close, so the bridge owns exactly one
 * runtime process per active task. Cancelling kills that process; the persisted
 * DSH session can be resumed by a later task.
 */
export class DshSdkAdapter implements DshAdapter {
  readonly kind = 'real'
  readonly version = 'dsh-sdk-jsonrpc'
  readonly supportsCancel = true
  readonly supportsResume = true

  private readonly config: BridgeConfig['adapter']
  private readonly logger: Logger

  constructor(config: BridgeConfig['adapter'], logger: Logger) {
    this.config = config
    this.logger = logger
  }

  async run(context: AdapterRunContext): Promise<AdapterResult> {
    const launch = resolveLaunchCommand(this.config)
    const args = [...launch.args, '--profile', this.config.dsh.profile]
    if (this.config.dsh.patch !== undefined) args.push('--patch', this.config.dsh.patch)

    const connection = JsonRpcConnection.spawn({
      command: launch.command,
      args,
      cwd: context.workspace.cwd,
      env: { ...process.env, NO_COLOR: '1' },
    })

    const assistantText: string[] = []
    let settled = false
    let resolveTurn: (reason: TurnEndReason) => void = () => {}
    let rejectTurn: (error: Error) => void = () => {}
    const turnEnded = new Promise<TurnEndReason>((resolvePromise, rejectPromise) => {
      resolveTurn = resolvePromise
      rejectTurn = rejectPromise
    })
    const settleResolve = (reason: TurnEndReason): void => {
      if (settled) return
      settled = true
      resolveTurn(reason)
    }
    const settleReject = (error: Error): void => {
      if (settled) return
      settled = true
      rejectTurn(error)
    }

    const cleanup = (): void => {
      clearTimeout(turnTimer)
      clearTimeout(startupTimer)
      context.signal.removeEventListener('abort', onAbort)
      unsubscribeEvents()
      unsubscribeStatus()
      unsubscribeApproval()
      unsubscribeExit()
    }

    const onAbort = (): void => {
      settleReject(new AdapterError('cancelled', 'cancelled by client'))
      connection.kill()
    }
    if (context.signal.aborted) {
      connection.kill()
      throw new AdapterError('cancelled', 'cancelled by client')
    }
    context.signal.addEventListener('abort', onAbort, { once: true })

    const turnTimer = setTimeout(() => {
      settleReject(new AdapterError('turn_timeout',
        `no terminal DSH event within ${this.config.dsh.turnTimeoutMs}ms`, { retryable: true }))
      connection.kill()
    }, this.config.dsh.turnTimeoutMs)
    turnTimer.unref()
    const startupTimer = setTimeout(() => {
      settleReject(new AdapterError('turn_timeout',
        `DSH did not report a terminal event within ${this.config.dsh.startupTimeoutMs}ms`, { retryable: true }))
      connection.kill()
    }, this.config.dsh.startupTimeoutMs)
    startupTimer.unref()

    const unsubscribeEvents = connection.onNotification('session.event', (params) => {
      const record = params as { sessionId?: unknown; event?: unknown }
      if (record.sessionId !== context.sessionId) return
      const event = record.event as { type?: unknown; data?: unknown } | undefined
      if (event === undefined || typeof event.type !== 'string') return
      const data = (event.data ?? {}) as Record<string, unknown>
      switch (event.type) {
        case 'turn/start': {
          startupTimer.unref()
          clearTimeout(startupTimer)
          context.emit('turn.started', { turn: data.turn })
          break
        }
        case 'assistant/message': {
          const text = extractAssistantText(data)
          if (text.length > 0) {
            assistantText.push(text)
            context.emit('assistant.message', { text: truncate(text, 8_000) })
          }
          break
        }
        case 'turn/end': {
          const reason = (data.reason ?? {}) as TurnEndReason
          context.emit('turn.ended', { reason: reason.kind ?? 'unknown' })
          settleResolve(reason)
          break
        }
        case 'approval/request': {
          context.emit('approval.requested', { kind: data.kind ?? 'unknown' })
          break
        }
        default:
          break
      }
    })

    const unsubscribeStatus = connection.onNotification('session.status', (params) => {
      const record = params as { sessionId?: unknown; status?: unknown }
      if (record.sessionId !== context.sessionId) return
      context.emit('session.status', { status: record.status })
    })

    const unsubscribeApproval = connection.onServerRequest('approval/request', (params) => {
      const record = (params ?? {}) as Record<string, unknown>
      context.emit('approval.rejected', { kind: record.kind ?? 'unknown' })
      this.logger.info('rejected a DSH approval request', { taskId: context.taskId })
      return { outcome: 'rejected' }
    })

    const unsubscribeExit = connection.onExit((exit) => {
      if (settled) return
      const stderr = redactSecrets(connection.stderr).trim()
      settleReject(new AdapterError('dsh_exited',
        `DSH runtime exited before the turn completed (code=${String(exit.code)})${stderr === '' ? '' : `: ${truncate(stderr, 2_000)}`}`))
    })

    try {
      await connection.request('initialize', {
        cwd: context.workspace.cwd,
        provider: context.provider ?? this.config.provider,
        model: context.model ?? this.config.model,
        approvalRequests: true,
        capabilities: { userQuestions: false },
        ...(this.config.reasoningEffort === undefined ? {} : { reasoningEffort: this.config.reasoningEffort }),
        ...(this.config.maxTokens === undefined ? {} : { maxTokens: this.config.maxTokens }),
      }, this.config.dsh.startupTimeoutMs)

      if (context.resumeSession) {
        try {
          await connection.request('session/resume', { sessionId: context.sessionId }, this.config.dsh.startupTimeoutMs)
        } catch (error) {
          throw new AdapterError('session_resume_failed',
            `could not resume DSH session ${context.sessionId}: ${errorMessage(error)}`)
        }
      }

      await connection.request('session/prompt', {
        sessionId: context.sessionId,
        contentBlocks: [{ type: 'text', text: context.prompt }],
      }, this.config.dsh.startupTimeoutMs)

      const reason = await turnEnded
      const kind = reason.kind ?? 'unknown'
      if (kind === 'completed' || kind === 'max-tokens') {
        return {
          finishReason: kind === 'completed' ? 'completed' : 'max-tokens',
          resultSummary: assistantText.length === 0 ? null : assistantText.join('\n\n'),
          warnings: [],
        }
      }
      if (kind === 'aborted' || context.signal.aborted) {
        throw new AdapterError('cancelled', 'the DSH turn was aborted')
      }
      const detail = reason.error
      throw new AdapterError(detail?.code ?? `turn_${kind}`,
        detail?.message ?? reason.message ?? `the DSH turn ended with reason "${kind}"`,
        { retryable: false, details: detail === undefined ? { reason: kind } : detail })
    } finally {
      cleanup()
      await connection.shutdown(this.config.dsh.shutdownTimeoutMs)
    }
  }

  async doctor(): Promise<AdapterDoctor> {
    let launch: LaunchCommand
    try {
      launch = resolveLaunchCommand(this.config)
    } catch (error) {
      return { ok: false, detail: errorMessage(error) }
    }
    const args = [...launch.args, '--profile', this.config.dsh.profile]
    if (this.config.dsh.patch !== undefined) args.push('--patch', this.config.dsh.patch)
    const connection = JsonRpcConnection.spawn({ command: launch.command, args, env: { ...process.env, NO_COLOR: '1' } })
    try {
      const result = await connection.request('initialize', {
        cwd: process.cwd(),
        provider: this.config.provider,
        model: this.config.model,
        approvalRequests: true,
        capabilities: { userQuestions: false },
      }, this.config.dsh.startupTimeoutMs) as { serverInfo?: { name?: string; version?: string } }
      return {
        ok: true,
        detail: `connected to ${result.serverInfo?.name ?? 'DSH'} ${result.serverInfo?.version ?? ''}`.trim(),
      }
    } catch (error) {
      return { ok: false, detail: redactSecrets(errorMessage(error)) }
    } finally {
      await connection.shutdown(this.config.dsh.shutdownTimeoutMs)
    }
  }

}

function extractAssistantText(data: Record<string, unknown>): string {
  const message = data.message as { content?: unknown } | undefined
  const content = message?.content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as Record<string, unknown>
    if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
  }
  return parts.join('')
}

export function resolveLaunchCommand(config: BridgeConfig['adapter']): LaunchCommand {
  const command = config.dsh.command ?? 'dsh'
  const extraArgs = config.dsh.args ?? []

  if (/\.(?:js|mjs|cjs)$/i.test(command)) {
    return { command: process.execPath, args: [resolve(command), ...extraArgs] }
  }

  const name = basename(command).toLowerCase()
  if (name === 'dsh' || name === 'dsh.cmd' || name === 'dsh.ps1' || name === 'dsh.exe') {
    const entry = findDshEntry(command)
    if (entry === null) {
      throw new AdapterError('dsh_not_found',
        'could not find the DSH SDK entrypoint. Set adapter.dsh.command to node and adapter.dsh.args to [\'<path>\\\\node_modules\\\\@deepseek-ai\\\\dsh\\\\lib\\\\bin.js\'].')
    }
    return { command: process.execPath, args: [entry, ...extraArgs] }
  }

  return { command, args: extraArgs }
}

function findDshEntry(command: string): string | null {
  const directories: string[] = []
  const addDirectory = (value: string | undefined): void => {
    if (value === undefined || value.trim() === '') return
    const resolved = resolve(value)
    if (!directories.includes(resolved)) directories.push(resolved)
  }

  addDirectory(dirname(resolve(command)))
  addDirectory(dirname(process.execPath))
  addDirectory(process.env.APPDATA === undefined ? undefined : join(process.env.APPDATA, 'npm'))
  addDirectory(process.env.ProgramFiles === undefined ? undefined : join(process.env.ProgramFiles, 'nodejs'))
  for (const directory of (process.env.PATH ?? '').split(delimiter)) addDirectory(directory)

  for (const directory of directories) {
    const candidate = join(directory, DSH_ENTRY_RELATIVE)
    if (existsSync(candidate)) return candidate
  }
  return null
}
