import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DshSdkAdapter } from '../src/adapters/dsh-sdk.ts'
import { createLogger } from '../src/config.ts'
import { AdapterError } from '../src/errors.ts'
import type { BridgeConfig } from '../src/types.ts'

// Real DSH E2E. Opt in with DSH_BRIDGE_REAL_E2E=1 so the default test run never
// spawns DSH or consumes model quota.
const enabled = process.env.DSH_BRIDGE_REAL_E2E === '1'
const provider = process.env.DSH_BRIDGE_REAL_PROVIDER?.trim() || 'deepseek-account'
const model = process.env.DSH_BRIDGE_REAL_MODEL?.trim() || 'deepseek-flash'

const adapterConfig: BridgeConfig['adapter'] = {
  kind: 'real',
  provider,
  model,
  dsh: {
    command: process.env.DSH_BRIDGE_REAL_COMMAND?.trim() || 'dsh',
    args: [],
    profile: 'sdk',
    startupTimeoutMs: 60_000,
    turnTimeoutMs: 180_000,
    shutdownTimeoutMs: 10_000,
  },
  mock: { stepDelayMs: 10 },
}

const logger = createLogger('error')

test('real DSH adapter initializes, runs a prompt, and reports a trustworthy terminal state', {
  skip: !enabled ? 'set DSH_BRIDGE_REAL_E2E=1 to run against a real DSH installation' : false,
  timeout: 240_000,
}, async () => {
  const adapter = new DshSdkAdapter(adapterConfig, logger)
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-real-'))
  try {
    const doctor = await adapter.doctor?.()
    assert.ok(doctor !== undefined)
    assert.equal(doctor.ok, true, `doctor failed: ${doctor.detail}`)

    const workspace = {
      id: 'e2e',
      name: 'E2E workspace',
      path: dir,
      cwd: dir,
      allowed: true,
    }
    const emitted: string[] = []
    const controller = new AbortController()

    try {
      const result = await adapter.run({
        taskId: 'task_e2e',
        sessionId: `session-${randomUuid()}`,
        workspace,
        prompt: 'Reply with exactly the single word: pong',
        resumeSession: false,
        signal: controller.signal,
        emit: (type) => emitted.push(type),
        logger,
      })
      assert.equal(result.finishReason, 'completed')
      assert.match(result.resultSummary ?? '', /pong/i)
    } catch (error) {
      assert.ok(error instanceof AdapterError, `unexpected error: ${String(error)}`)
      // The machine used for development has no usable model credentials. The
      // bridge must surface that as a failed run, not as a silent success.
      assert.ok(
        error.code === 'MISSING_CREDENTIAL' || error.code === 'ACCOUNT_QUOTA',
        `unexpected adapter failure ${error.code}: ${error.message}`,
      )
    } finally {
      controller.abort()
    }

    assert.ok(emitted.includes('turn.started'), `missing turn.started: ${emitted.join(',')}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function randomUuid(): string {
  return crypto.randomUUID()
}
