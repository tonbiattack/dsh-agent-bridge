import { timingSafeEqual } from 'node:crypto'
import { BridgeError } from './errors.ts'
import type { RuntimeToken, Scope } from './types.ts'
import { sha256Hex } from './util.ts'

export interface AuthContext {
  tokenName: string
  scopes: Scope[]
}

const DUMMY_HASH = '0'.repeat(64)

export function authenticate(
  authorization: string | undefined,
  tokens: RuntimeToken[],
  devNoAuth: boolean,
): AuthContext {
  if (authorization === undefined || authorization.trim() === '') {
    if (devNoAuth) return { tokenName: 'dev-no-auth', scopes: ['read', 'execute', 'cancel'] }
    throw new BridgeError('unauthorized', 'a Bearer token is required')
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
  if (match === null || match[1] === undefined || match[1].length === 0) {
    throw new BridgeError('unauthorized', 'Authorization must use the Bearer scheme')
  }
  const presented = sha256Hex(match[1])
  let matched: RuntimeToken | null = null
  for (const token of tokens) {
    if (safeEqual(presented, token.hash)) matched = token
    else safeEqual(presented, DUMMY_HASH)
  }
  if (matched === null) throw new BridgeError('unauthorized', 'the Bearer token is not valid')
  return { tokenName: matched.name, scopes: [...matched.scopes] }
}

export function requireScope(context: AuthContext, scope: Scope): void {
  if (!context.scopes.includes(scope)) {
    throw new BridgeError('forbidden', `the token does not have the "${scope}" scope`, {
      details: { required_scope: scope },
    })
  }
}

function safeEqual(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, 'hex')
  const right = Buffer.from(rightHex, 'hex')
  return left.length === right.length && timingSafeEqual(left, right)
}

export class RateLimiter {
  private readonly limit: number
  private readonly windows = new Map<string, { count: number; resetAt: number }>()

  constructor(requestsPerMinute: number) {
    this.limit = requestsPerMinute
  }

  allow(key: string, now = Date.now()): boolean {
    const window = this.windows.get(key)
    if (window === undefined || window.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + 60_000 })
      if (this.windows.size > 10_000) this.prune(now)
      return true
    }
    if (window.count >= this.limit) return false
    window.count += 1
    return true
  }

  private prune(now: number): void {
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) this.windows.delete(key)
    }
  }
}
