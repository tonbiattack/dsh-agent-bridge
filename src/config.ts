import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import {
  asBoolean,
  asOptionalString,
  asPositiveInt,
  asString,
  isLoopbackHost,
  isRecord,
  sha256Hex,
} from './util.ts'
import type {
  AdapterConfig,
  BridgeConfig,
  Logger,
  ProviderRouteConfig,
  Scope,
  ServerConfig,
  TokenConfig,
  Workspace,
} from './types.ts'
import { BridgeError } from './errors.ts'

export const DEFAULT_PROVIDER = 'commandcode'
export const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash'

const ROUTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/
const ROUTE_NAME_MAX = 200

/**
 * Built-in provider routes. A provider name here only supplies a default model
 * and aliases; the DSH profile must still register that provider's plugin.
 * Retiring a route is a config-only change (adapter.provider / adapter.model).
 */
const BUILTIN_ROUTES: Readonly<Record<string, ProviderRouteConfig>> = {
  commandcode: {
    defaultModel: DEFAULT_MODEL,
    aliases: {
      'deepseek-v4.1-flash': 'deepseek/deepseek-v4.1-flash',
      'deepseek-v4.1-flash-fast': 'deepseek/deepseek-v4.1-flash-fast',
      'deepseek-v4.1-flash-ultrafast': 'deepseek/deepseek-v4.1-flash-ultrafast',
      'deepseek-v4-pro': 'deepseek/deepseek-v4-pro',
      'deepseek-v4-flash': 'deepseek/deepseek-v4-flash',
      'deepseek-v4-flash-fast': 'deepseek/deepseek-v4-flash-fast',
    },
  },
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

const VALID_SCOPES: ReadonlySet<string> = new Set(['read', 'execute', 'cancel'])
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const TOKEN_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

function fail(path: string, message: string): never {
  throw new ConfigError(`${path}: ${message}`)
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail(path, 'must be an object')
  return value
}

function optionalRecord(value: unknown, path: string): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined
  return requireRecord(value, path)
}

function optionalArray(value: unknown, path: string): unknown[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) fail(path, 'must be an array')
  return value
}

function resolveLocalPath(baseDir: string, value: string): string {
  return isAbsolute(value) ? value : resolve(baseDir, value)
}

function resolveWorkspaces(raw: unknown, baseDir: string): Workspace[] {
  const list = optionalArray(raw, 'workspaces')
  const seen = new Set<string>()
  return list.map((entry, index) => {
    const path = `workspaces[${index}]`
    const record = requireRecord(entry, path)
    const id = asString(record.id, `${path}.id`).trim()
    if (!WORKSPACE_ID_PATTERN.test(id)) fail(`${path}.id`, 'must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/')
    if (seen.has(id)) fail(`${path}.id`, `duplicate workspace id "${id}"`)
    seen.add(id)

    const name = asOptionalString(record.name, `${path}.name`)?.trim() || id
    const configuredPath = asString(record.path, `${path}.path`).trim()
    if (configuredPath.length === 0) fail(`${path}.path`, 'must not be empty')
    const absolutePath = resolveLocalPath(baseDir, configuredPath)

    if (!existsSync(absolutePath)) fail(`${path}.path`, `does not exist: ${absolutePath}`)
    let cwd: string
    try {
      cwd = realpathSync.native(absolutePath)
    } catch (error) {
      fail(`${path}.path`, `cannot resolve real path: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!statSync(cwd).isDirectory()) fail(`${path}.path`, `is not a directory: ${cwd}`)

    return {
      id,
      name,
      path: absolutePath,
      cwd,
      description: asOptionalString(record.description, `${path}.description`),
      allowed: asBoolean(record.allowed, `${path}.allowed`, true),
    }
  })
}

function resolveTokens(raw: unknown, env: NodeJS.ProcessEnv, devNoAuth: boolean): BridgeConfig['auth']['tokens'] {
  const configured = optionalArray(raw, 'auth.tokens').map((entry, index) => {
    const path = `auth.tokens[${index}]`
    const record = requireRecord(entry, path)
    const name = asString(record.name, `${path}.name`).trim()
    if (name.length === 0) fail(`${path}.name`, 'must not be empty')

    const scopesRaw = record.scopes
    if (!Array.isArray(scopesRaw) || scopesRaw.length === 0) fail(`${path}.scopes`, 'must be a non-empty array')
    const scopes: Scope[] = []
    for (const scope of scopesRaw) {
      if (typeof scope !== 'string' || !VALID_SCOPES.has(scope)) {
        fail(`${path}.scopes`, `unknown scope "${String(scope)}" (expected read, execute or cancel)`)
      }
      if (!scopes.includes(scope as Scope)) scopes.push(scope as Scope)
    }

    const tokenEnv = asOptionalString(record.tokenEnv, `${path}.tokenEnv`)
    const tokenSha256 = asOptionalString(record.tokenSha256, `${path}.tokenSha256`)
    const tokenPlain = asOptionalString(record.token, `${path}.token`)
    const sources = [tokenEnv, tokenSha256, tokenPlain].filter((value) => value !== undefined)
    if (sources.length !== 1) fail(path, 'set exactly one of tokenEnv, tokenSha256 or token')

    let hash: string
    if (tokenEnv !== undefined) {
      if (!TOKEN_ENV_PATTERN.test(tokenEnv)) fail(`${path}.tokenEnv`, 'must be an environment variable name')
      const value = env[tokenEnv]
      if (value === undefined || value.trim().length === 0) {
        fail(`${path}.tokenEnv`, `environment variable ${tokenEnv} is not set`)
      }
      if (value.length < 32) fail(`${path}.tokenEnv`, `${tokenEnv} must contain at least 32 characters`)
      hash = sha256Hex(value)
    } else if (tokenSha256 !== undefined) {
      if (!/^[0-9a-f]{64}$/i.test(tokenSha256)) fail(`${path}.tokenSha256`, 'must be 64 hex characters')
      hash = tokenSha256.toLowerCase()
    } else {
      if (tokenPlain === undefined || tokenPlain.length < 32) {
        fail(`${path}.token`, 'plain tokens must contain at least 32 characters; prefer tokenEnv')
      }
      hash = sha256Hex(tokenPlain)
    }

    return { name, scopes, hash }
  })

  if (configured.length === 0 && !devNoAuth) {
    fail('auth.tokens', 'at least one token is required (or set auth.devNoAuth for local development)')
  }
  return configured
}

function resolveServer(raw: Record<string, unknown> | undefined): ServerConfig {
  const record = raw ?? {}
  const host = asOptionalString(record.host, 'server.host')?.trim() || '127.0.0.1'
  const rawPort = typeof record.port === 'number' ? record.port : 8787
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65_535) {
    fail('server.port', 'must be an integer between 0 and 65535 (0 selects an ephemeral port)')
  }
  const port = rawPort
  const allowNonLoopback = asBoolean(record.allowNonLoopback, 'server.allowNonLoopback', false)
  if (!isLoopbackHost(host) && !allowNonLoopback) {
    fail('server.host', 'refusing a non-loopback bind; set server.allowNonLoopback: true only with TLS in front')
  }
  const publicUrl = asOptionalString(record.publicUrl, 'server.publicUrl')
  return {
    host,
    port,
    publicUrl,
    allowNonLoopback,
    requestTimeoutMs: asPositiveInt(record.requestTimeoutMs, 'server.requestTimeoutMs', 30_000),
    maxBodyBytes: asPositiveInt(record.maxBodyBytes, 'server.maxBodyBytes', 262_144),
    shutdownGraceMs: asPositiveInt(record.shutdownGraceMs, 'server.shutdownGraceMs', 10_000),
  }
}

function requireRouteName(value: unknown, path: string): string {
  const name = asString(value, path).trim()
  if (name.length === 0) fail(path, 'must not be empty')
  if (name.length > ROUTE_NAME_MAX) fail(path, `must be ${ROUTE_NAME_MAX} characters or fewer`)
  if (!ROUTE_NAME_PATTERN.test(name)) fail(path, 'contains unsupported characters')
  return name
}

function resolveRoutes(raw: unknown): Record<string, ProviderRouteConfig> {
  const routes: Record<string, ProviderRouteConfig> = {}
  for (const [provider, route] of Object.entries(BUILTIN_ROUTES)) {
    routes[provider] = {
      defaultModel: route.defaultModel,
      aliases: route.aliases === undefined ? undefined : { ...route.aliases },
    }
  }
  if (raw === undefined || raw === null) return routes
  const record = requireRecord(raw, 'adapter.routes')
  for (const [provider, value] of Object.entries(record)) {
    const path = `adapter.routes.${provider}`
    requireRouteName(provider, path)
    const entry = requireRecord(value, path)
    const existing = routes[provider]
    const defaultModelRaw = asOptionalString(entry.defaultModel, `${path}.defaultModel`)?.trim()
    const defaultModel = defaultModelRaw === undefined || defaultModelRaw === ''
      ? existing?.defaultModel
      : requireRouteName(defaultModelRaw, `${path}.defaultModel`)
    const aliases: Record<string, string> = { ...(existing?.aliases ?? {}) }
    if (entry.aliases !== undefined && entry.aliases !== null) {
      const aliasRecord = requireRecord(entry.aliases, `${path}.aliases`)
      for (const [alias, target] of Object.entries(aliasRecord)) {
        aliases[requireRouteName(alias, `${path}.aliases key`)] = requireRouteName(target, `${path}.aliases.${alias}`)
      }
    }
    routes[provider] = { defaultModel, aliases }
  }
  return routes
}

/**
 * Resolve the effective route for a task. An omitted provider uses the configured
 * default; an omitted model uses the route's default model (or the configured model
 * for the default provider). Explicit model names are mapped through the route's
 * aliases so legacy short names (for example `deepseek-v4.1-flash` on commandcode)
 * become the provider's canonical model id instead of failing with a 400.
 */
export function resolveAdapterRoute(
  adapter: AdapterConfig,
  providerOverride: string | null,
  modelOverride: string | null,
): { provider: string; model: string } {
  const provider = providerOverride ?? adapter.provider
  const route = adapter.routes[provider]
  let model: string
  if (modelOverride === null) {
    if (route?.defaultModel !== undefined) {
      model = route.defaultModel
    } else if (provider === adapter.provider) {
      model = adapter.model
    } else {
      throw new BridgeError('invalid_request', `model is required for provider "${provider}"`)
    }
  } else {
    model = route?.aliases?.[modelOverride] ?? modelOverride
  }
  return { provider, model }
}

function resolveAdapter(raw: Record<string, unknown> | undefined, baseDir: string): AdapterConfig {
  const record = raw ?? {}
  const kind = asOptionalString(record.kind, 'adapter.kind')?.trim() || 'real'
  if (kind !== 'real' && kind !== 'mock') fail('adapter.kind', 'must be "real" or "mock"')

  const dshRecord = optionalRecord(record.dsh, 'adapter.dsh') ?? {}
  const mockRecord = optionalRecord(record.mock, 'adapter.mock') ?? {}
  const patch = asOptionalString(dshRecord.patch, 'adapter.dsh.patch')
  const args = optionalArray(dshRecord.args, 'adapter.dsh.args').map((value, index) => asString(value, `adapter.dsh.args[${index}]`))

  const provider = asOptionalString(record.provider, 'adapter.provider')?.trim() || DEFAULT_PROVIDER
  if (kind === 'real' && provider.length === 0) fail('adapter.provider', 'must not be empty for the real adapter')
  if (provider.length > ROUTE_NAME_MAX || !ROUTE_NAME_PATTERN.test(provider)) {
    fail('adapter.provider', 'contains unsupported characters')
  }
  const routes = resolveRoutes(record.routes)
  const configuredModel = asOptionalString(record.model, 'adapter.model')?.trim()
  let model: string
  if (configuredModel === undefined || configuredModel === '') {
    const routeDefault = routes[provider]?.defaultModel
    if (routeDefault === undefined) {
      fail('adapter.model', `model is required when adapter.provider is "${provider}"`)
    }
    model = routeDefault
  } else {
    model = routes[provider]?.aliases?.[configuredModel] ?? configuredModel
  }

  if (patch !== undefined) {
    const resolvedPatch = resolveLocalPath(baseDir, patch)
    if (!existsSync(resolvedPatch)) fail('adapter.dsh.patch', `does not exist: ${resolvedPatch}`)
  }

  return {
    kind,
    provider,
    model,
    routes,
    reasoningEffort: asOptionalString(record.reasoningEffort, 'adapter.reasoningEffort'),
    maxTokens: record.maxTokens === undefined ? undefined : asPositiveInt(record.maxTokens, 'adapter.maxTokens', 1),
    dsh: {
      command: asOptionalString(dshRecord.command, 'adapter.dsh.command')?.trim() || 'dsh',
      args,
      profile: asOptionalString(dshRecord.profile, 'adapter.dsh.profile')?.trim() || 'sdk',
      patch: patch === undefined ? undefined : resolveLocalPath(baseDir, patch),
      startupTimeoutMs: asPositiveInt(dshRecord.startupTimeoutMs, 'adapter.dsh.startupTimeoutMs', 30_000),
      turnTimeoutMs: asPositiveInt(dshRecord.turnTimeoutMs, 'adapter.dsh.turnTimeoutMs', 300_000),
      shutdownTimeoutMs: asPositiveInt(dshRecord.shutdownTimeoutMs, 'adapter.dsh.shutdownTimeoutMs', 5_000),
    },
    mock: {
      stepDelayMs: asPositiveInt(mockRecord.stepDelayMs, 'adapter.mock.stepDelayMs', 40),
    },
  }
}

function resolveLimits(raw: Record<string, unknown> | undefined): BridgeConfig['limits'] {
  const record = raw ?? {}
  return {
    maxConcurrentTasks: asPositiveInt(record.maxConcurrentTasks, 'limits.maxConcurrentTasks', 2),
    maxQueueSize: asPositiveInt(record.maxQueueSize, 'limits.maxQueueSize', 20),
    maxPromptChars: asPositiveInt(record.maxPromptChars, 'limits.maxPromptChars', 20_000),
    maxEventsPerTask: asPositiveInt(record.maxEventsPerTask, 'limits.maxEventsPerTask', 5_000),
  }
}

export interface LoadConfigOptions {
  configPath?: string
  env?: NodeJS.ProcessEnv
  cwd?: string
}

export function loadConfig(options: LoadConfigOptions = {}): BridgeConfig {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const explicitPath = options.configPath ?? env.DSH_BRIDGE_CONFIG
  const configPath = explicitPath === undefined || explicitPath.trim() === ''
    ? ''
    : resolve(cwd, explicitPath)

  let raw: unknown = {}
  if (configPath !== '') {
    if (!existsSync(configPath)) throw new ConfigError(`config file not found: ${configPath}`)
    let text: string
    try {
      text = readFileSync(configPath, 'utf8')
    } catch (error) {
      throw new ConfigError(`cannot read config file: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch (error) {
      throw new ConfigError(`invalid JSON in ${configPath}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const root = requireRecord(raw, configPath === '' ? 'config' : configPath)
  const baseDir = configPath === '' ? cwd : dirname(configPath)
  const serverRecord = optionalRecord(root.server, 'server')
  const server = resolveServer(serverRecord)
  if (env.DSH_BRIDGE_HOST !== undefined && env.DSH_BRIDGE_HOST.trim() !== '') {
    server.host = env.DSH_BRIDGE_HOST.trim()
    if (!isLoopbackHost(server.host) && !server.allowNonLoopback) {
      fail('DSH_BRIDGE_HOST', 'refusing a non-loopback bind; set server.allowNonLoopback: true')
    }
  }
  if (env.DSH_BRIDGE_PORT !== undefined && env.DSH_BRIDGE_PORT.trim() !== '') {
    const parsed = Number(env.DSH_BRIDGE_PORT)
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 65535) {
      fail('DSH_BRIDGE_PORT', 'must be an integer between 1 and 65535')
    }
    server.port = parsed
  }

  const authRecord = optionalRecord(root.auth, 'auth') ?? {}
  const devNoAuth = asBoolean(authRecord.devNoAuth, 'auth.devNoAuth', false)
  if (devNoAuth && !isLoopbackHost(server.host)) fail('auth.devNoAuth', 'is only allowed on a loopback bind')
  const auth = {
    tokens: resolveTokens(authRecord.tokens, env, devNoAuth),
    devNoAuth,
    requestsPerMinute: asPositiveInt(authRecord.requestsPerMinute, 'auth.requestsPerMinute', 60),
  }

  const workspaces = resolveWorkspaces(root.workspaces, baseDir)
  if (workspaces.length === 0) fail('workspaces', 'at least one workspace is required')

  const adapter = resolveAdapter(optionalRecord(root.adapter, 'adapter'), baseDir)
  const limits = resolveLimits(optionalRecord(root.limits, 'limits'))
  const storeRecord = optionalRecord(root.store, 'store') ?? {}
  const storePath = asOptionalString(storeRecord.path, 'store.path')?.trim() || './data/bridge.sqlite'
  const loggingRecord = optionalRecord(root.logging, 'logging') ?? {}
  const level = asOptionalString(loggingRecord.level, 'logging.level')?.trim() || 'info'
  if (!['debug', 'info', 'warn', 'error'].includes(level)) {
    fail('logging.level', 'must be debug, info, warn or error')
  }

  return {
    configPath,
    baseDir,
    server,
    auth,
    workspaces,
    adapter,
    limits,
    store: { path: resolveLocalPath(baseDir, env.DSH_BRIDGE_STORE ?? storePath) },
    logging: { level: level as BridgeConfig['logging']['level'] },
  }
}

export function describeConfig(config: BridgeConfig): string {
  const tokens = config.auth.devNoAuth
    ? 'disabled (devNoAuth)'
    : config.auth.tokens.map((token) => `${token.name}[${token.scopes.join(',')}]`).join(', ')
  return [
    `config:  ${config.configPath === '' ? '(defaults)' : config.configPath}`,
    `listen:  http://${config.server.host}:${config.server.port}`,
    `adapter: ${config.adapter.kind} (${config.adapter.provider}/${config.adapter.model})`,
    `routes:  ${Object.keys(config.adapter.routes).join(', ') || '(none)'}`,
    `store:   ${config.store.path}`,
    `tokens:  ${tokens}`,
  ].join('\n')
}

export function createLogger(level: BridgeConfig['logging']['level']): Logger {
  const order: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 }
  const threshold = order[level] ?? 20
  const write = (name: keyof typeof order, message: string, fields?: Record<string, unknown>): void => {
    if ((order[name] ?? 0) < threshold) return
    const line = JSON.stringify({ time: new Date().toISOString(), level: name, message, ...fields })
    if (name === 'error' || name === 'warn') process.stderr.write(`${line}\n`)
    else process.stdout.write(`${line}\n`)
  }
  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
  }
}
