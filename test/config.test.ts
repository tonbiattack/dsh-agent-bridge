import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../src/config.ts'

const TOKEN = 't'.repeat(48)

function withConfig(raw: unknown, run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-config-'))
  try {
    mkdirSync(join(dir, 'ws'), { recursive: true })
    writeFileSync(join(dir, 'config.json'), JSON.stringify(raw))
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function base(): Record<string, unknown> {
  return {
    server: { host: '127.0.0.1', port: 8787 },
    auth: { tokens: [{ name: 'muse', scopes: ['read', 'execute'], tokenEnv: 'TEST_TOKEN' }] },
    workspaces: [{ id: 'demo', path: 'ws' }],
    adapter: { kind: 'mock' },
  }
}

test('loads a valid config and resolves workspace real paths', () => {
  withConfig(base(), (dir) => {
    const config = loadConfig({
      configPath: join(dir, 'config.json'),
      env: { TEST_TOKEN: TOKEN },
    })
    assert.equal(config.workspaces[0]?.id, 'demo')
    assert.equal(config.workspaces[0]?.allowed, true)
    assert.match(config.workspaces[0]?.cwd ?? '', /ws$/)
    assert.equal(config.adapter.kind, 'mock')
    assert.equal(config.auth.tokens[0]?.name, 'muse')
  })
})

test('rejects a missing token environment variable', () => {
  withConfig(base(), (dir) => {
    assert.throws(() => loadConfig({ configPath: join(dir, 'config.json'), env: {} }), /TEST_TOKEN is not set/)
  })
})

test('rejects configs without tokens unless devNoAuth is set', () => {
  const raw = base()
  raw.auth = { tokens: [] }
  withConfig(raw, (dir) => {
    assert.throws(() => loadConfig({ configPath: join(dir, 'config.json'), env: {} }), /at least one token/)
  })
})

test('rejects non-loopback hosts without an explicit opt-in', () => {
  const raw = base()
  raw.server = { host: '0.0.0.0', port: 8787 }
  withConfig(raw, (dir) => {
    assert.throws(
      () => loadConfig({ configPath: join(dir, 'config.json'), env: { TEST_TOKEN: TOKEN } }),
      /non-loopback bind/,
    )
  })
})

test('rejects duplicate workspace ids and non-existent paths', () => {
  const duplicate = base()
  duplicate.workspaces = [{ id: 'demo', path: 'ws' }, { id: 'demo', path: 'ws' }]
  withConfig(duplicate, (dir) => {
    assert.throws(
      () => loadConfig({ configPath: join(dir, 'config.json'), env: { TEST_TOKEN: TOKEN } }),
      /duplicate workspace id/,
    )
  })

  const missing = base()
  missing.workspaces = [{ id: 'demo', path: 'does-not-exist' }]
  withConfig(missing, (dir) => {
    assert.throws(
      () => loadConfig({ configPath: join(dir, 'config.json'), env: { TEST_TOKEN: TOKEN } }),
      /does not exist/,
    )
  })
})

test('rejects short plain tokens and unknown scopes', () => {
  const short = base()
  short.auth = { tokens: [{ name: 'muse', scopes: ['read'], token: 'short' }] }
  withConfig(short, (dir) => {
    assert.throws(
      () => loadConfig({ configPath: join(dir, 'config.json'), env: {} }),
      /at least 32 characters/,
    )
  })

  const scope = base()
  scope.auth = { tokens: [{ name: 'muse', scopes: ['root'], tokenEnv: 'TEST_TOKEN' }] }
  withConfig(scope, (dir) => {
    assert.throws(
      () => loadConfig({ configPath: join(dir, 'config.json'), env: { TEST_TOKEN: TOKEN } }),
      /unknown scope/,
    )
  })
})
