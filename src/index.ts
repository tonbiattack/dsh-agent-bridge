#!/usr/bin/env node
import { randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'
import { DshSdkAdapter } from './adapters/dsh-sdk.ts'
import { MockAdapter } from './adapters/mock.ts'
import { BridgeApp, BRIDGE_VERSION } from './app.ts'
import { ConfigError, createLogger, describeConfig, loadConfig } from './config.ts'
import { errorMessage } from './errors.ts'
import { BridgeServer } from './server.ts'
import { TaskStore } from './store.ts'
import { TaskManager } from './task-manager.ts'
import type { BridgeConfig, DshAdapter, Logger } from './types.ts'
import { sha256Hex } from './util.ts'

const USAGE = `dsh-agent-bridge ${BRIDGE_VERSION}

Usage:
  dsh-agent-bridge serve [--config <path>] [--port <port>]
  dsh-agent-bridge doctor [--config <path>]
  dsh-agent-bridge token [--bytes <n>] [--json]
  dsh-agent-bridge help

Environment:
  DSH_BRIDGE_CONFIG   default config file path
  DSH_BRIDGE_HOST     override server.host
  DSH_BRIDGE_PORT     override server.port
  DSH_BRIDGE_STORE    override store.path
`

interface CliOptions {
  config?: string
  port?: string
  host?: string
  bytes?: string
  json: boolean
  help: boolean
}

function parseCli(): { command: string; options: CliOptions } {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      bytes: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  return {
    command: positionals[0] ?? 'help',
    options: {
      config: values.config,
      port: values.port,
      host: values.host,
      bytes: values.bytes,
      json: values.json ?? false,
      help: values.help ?? false,
    },
  }
}

function applyOverrides(config: BridgeConfig, options: CliOptions): void {
  if (options.port !== undefined) {
    const port = Number(options.port)
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new ConfigError('--port must be between 0 and 65535')
    config.server.port = port
  }
  if (options.host !== undefined && options.host.trim() !== '') config.server.host = options.host.trim()
}

function createAdapter(config: BridgeConfig, logger: Logger): DshAdapter {
  if (config.adapter.kind === 'mock') return new MockAdapter(config.adapter.mock)
  return new DshSdkAdapter(config.adapter, logger)
}

async function serve(options: CliOptions): Promise<void> {
  const config = loadConfig({ configPath: options.config })
  applyOverrides(config, options)
  const logger = createLogger(config.logging.level)
  const adapter = createAdapter(config, logger)
  const store = new TaskStore(config.store.path)
  const manager = new TaskManager({ store, adapter, config, logger })
  const app = new BridgeApp({ config, manager, adapter, logger })
  const server = new BridgeServer({ app, config, logger })

  let stopping = false
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return
    stopping = true
    console.log(`\n${signal}: stopping dsh-agent-bridge...`)
    try {
      await server.close(config.server.shutdownGraceMs)
      await manager.shutdown()
      await adapter.close?.()
    } catch (error) {
      logger.error('shutdown error', { error: errorMessage(error) })
    } finally {
      store.close()
      process.exit(0)
    }
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) {
    process.on(signal, () => {
      void shutdown(signal)
    })
  }

  const listening = await server.listen()
  console.log(`dsh-agent-bridge ${BRIDGE_VERSION} listening on ${listening.url}`)
  console.log(describeConfig(config))
  if (config.auth.devNoAuth) {
    console.log('WARNING: auth.devNoAuth is enabled; every request is treated as fully scoped.')
  }
  const interrupted = manager.recover()
  if (interrupted > 0) {
    console.log(`recovery: ${interrupted} in-flight task(s) marked interrupted; queued tasks will run in order`)
  }
  logger.info('bridge listening', { url: listening.url, adapter: adapter.kind })
}

async function doctor(options: CliOptions): Promise<number> {
  const config = loadConfig({ configPath: options.config })
  applyOverrides(config, options)
  console.log(describeConfig(config))
  console.log(`workspaces: ${config.workspaces.map((workspace) => `${workspace.id}${workspace.allowed ? '' : ' (denied)'}`).join(', ')}`)
  for (const workspace of config.workspaces) console.log(`  ${workspace.id}: ${workspace.cwd}`)

  let ok = true
  const store = new TaskStore(config.store.path)
  console.log(`store:   ok (${store.path})`)
  console.log(`queue:   ${store.countQueuedTasks()} queued, ${store.countActiveTasks()} active`)
  store.close()

  const logger = createLogger('error')
  const adapter = createAdapter(config, logger)
  if (adapter.doctor !== undefined) {
    const result = await adapter.doctor()
    console.log(`adapter: ${result.ok ? 'ok' : 'FAILED'} - ${result.detail}`)
    if (!result.ok) ok = false
  } else {
    console.log(`adapter: ${adapter.kind} (no external check)`)
  }
  await adapter.close?.()
  return ok ? 0 : 1
}

function printToken(options: CliOptions): number {
  const bytes = options.bytes === undefined ? 32 : Number(options.bytes)
  if (!Number.isSafeInteger(bytes) || bytes < 24 || bytes > 128) {
    console.error('--bytes must be between 24 and 128')
    return 2
  }
  const token = randomBytes(bytes).toString('base64url')
  const hash = sha256Hex(token)
  if (options.json) {
    console.log(JSON.stringify({ token, tokenSha256: hash }, null, 2))
  } else {
    console.log(`token:  ${token}`)
    console.log(`sha256: ${hash}`)
    console.log('\nconfig snippet (recommended; the plain token is never stored):')
    console.log(JSON.stringify({ name: 'muse', scopes: ['read', 'execute', 'cancel'], tokenSha256: hash }, null, 2))
    console.log('\nAlternative: put the token in an environment variable and use "tokenEnv".')
  }
  return 0
}

async function main(): Promise<number> {
  const { command, options } = parseCli()
  if (options.help || command === 'help') {
    console.log(USAGE)
    return 0
  }
  if (command === 'serve') {
    await serve(options)
    return 0
  }
  if (command === 'doctor') return doctor(options)
  if (command === 'token') return printToken(options)
  console.error(`unknown command: ${command}\n`)
  console.error(USAGE)
  return 2
}

main().then((code) => {
  if (code !== 0) process.exitCode = code
}, (error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(`config error: ${error.message}`)
  } else {
    console.error(`error: ${errorMessage(error)}`)
    if (process.env.DSH_BRIDGE_DEBUG === '1' && error instanceof Error && error.stack !== undefined) {
      console.error(error.stack)
    }
  }
  process.exitCode = 1
})
