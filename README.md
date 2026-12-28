<div align="center">

# DSH Agent Bridge

**Let cloud AI delegate real work to DeepSeek Harness on your own machine.**

A Windows-resident REST bridge between an external AI (Muse, etc.) and
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) —
natural-language tasks in, durable sessions and results out.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6?logo=windows&logoColor=white)](#requirements)
[![Tests](https://img.shields.io/badge/Tests-passing-brightgreen)](#development)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#contributing)

**English** · [日本語](README.ja.md)

[Quick start](#quick-start) · [API](#api) · [Configuration](#configuration) · [Security](#security) · [Docs](#documentation)

</div>

---

## Why

Cloud AI is good at planning and conversation, but it cannot touch your files.
DSH is good at executing work locally, but it is not reachable from the cloud.

DSH Agent Bridge connects the two with a **small, auditable HTTP surface**:

```mermaid
flowchart LR
    A["Cloud AI<br/>(Muse)"] -->|"HTTPS + Bearer<br/>(tailnet only)"| B["DSH Agent Bridge<br/>127.0.0.1:8787"]
    B -->|"stdio JSON-RPC"| C["DSH SDK runtime<br/>dsh --profile sdk"]
    C --> D["Workspace<br/>(allowlisted)"]
    C --> E["Model route<br/>commandcode (default) / OpenCode Go"]
```

- The bridge never calls a model API itself — DSH does, through its configured provider routes.
- It is **not** a shell API and **not** a generic file API. It only starts and continues
  DSH sessions inside allowlisted workspaces.
- Results are finalized from DSH's own terminal event (`turn/end`), never from silence.

## Features

- **Task API** — create a task in a new session, or continue an existing session.
- **Trustworthy completion** — success requires `turn/end` with `completed` / `max-tokens`.
- **Durable state** — SQLite-backed tasks, sessions, and cursored events.
- **Idempotency** — retries with the same `client_request_id` never run twice.
- **Cancel** — queued tasks stop immediately; running tasks stop their DSH runtime
  and the persisted session can be resumed later.
- **Provider routing** — use `commandcode` by default, or override `provider` / `model`
  per task (`opencode-go`, etc.). Legacy model names are mapped through configurable
  route aliases, and the default route is a config-only change.
- **Project-scoped work** — pass a relative `cwd` to run inside a repo beneath the
  workspace root; escapes (`..`, absolute paths, junctions) are rejected.
- **Session reuse** — tasks for the same workspace and `cwd` reuse the most recent
  bridge session, so follow-up work continues the same DSH conversation and prompt cache.
- **Defense in depth** — loopback bind, Bearer scopes, workspace allowlist, `realpath`
  normalization, secret redaction, and DSH approvals auto-rejected (no bypass).
- **Zero runtime dependencies** — Node.js type stripping + `node:sqlite`; no build step.

## Requirements

| | |
| --- | --- |
| OS | Windows 10 / 11 |
| Node.js | **24+** (native TypeScript stripping and `node:sqlite`) |
| DSH | `dsh` resolvable, with a working `sdk` profile |
| Credentials | provider keys in DSH's credential store (`%USERPROFILE%\.dsh\.credentials.yaml`) |
| Network | Tailscale (Serve for HTTPS; **Funnel stays off**) |

Install the provider route for the default `commandcode` backend into the `sdk` profile
once (add the OpenCode Go plugin only if you use that route):

```powershell
dsh plugin --profile sdk add "@mars-sea/dsh-commandcode-provider@0.21.5"  # commandcode (default)
# optional: dsh plugin --profile sdk add "@sagmans/dsh-provider-extra@0.8.1"  # opencode-go
dsh --profile sdk --dump-config   # expect llm-commandcode / dsh-provider-extra
```

> `llm-pi-ai` configuration alone does **not** register a route; without the plugins
> DSH answers `no adapter registered for provider "..."`.

## Quick start

```powershell
git clone https://github.com/tonbiattack/dsh-agent-bridge.git
cd dsh-agent-bridge
npm install

Copy-Item config.example.json config.json
# edit workspaces[].path to an existing directory

npm run token                     # prints a token; keep it secret
$env:DSH_BRIDGE_TOKEN = "<token>"

npm run doctor                    # config, workspaces, DSH launch, route
npm start                         # http://127.0.0.1:8787
```

Verify:

```powershell
curl.exe http://127.0.0.1:8787/healthz
curl.exe -H "Authorization: Bearer $env:DSH_BRIDGE_TOKEN" `
  http://127.0.0.1:8787/v1/capabilities
```

`config.json` is git-ignored. Prefer `tokenEnv` over inline tokens.

## Usage

### From Muse (or any HTTP client)

| Step | Request |
| --- | --- |
| 1. Discover | `GET /v1/workspaces` |
| 2. Start | `POST /v1/tasks` |
| 3. Poll | `GET /v1/tasks/{id}` (or `/events`) |
| 4. Continue | `POST /v1/sessions/{id}/tasks` |
| 5. Cancel | `POST /v1/tasks/{id}/cancel` |

```bash
curl -s https://<host>.<tailnet>.ts.net:8443/v1/tasks \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "workspace_id": "demo",
    "cwd": "dsh-agent-bridge",
    "prompt": "Summarize the open TODOs in this repository.",
    "client_request_id": "muse-20261207-001"
  }'
```

```json
{
  "task_id": "task_...",
  "session_id": "session-...",
  "status": "queued",
  "replayed": false
}
```

`202 Accepted`. Poll until `status` is terminal:

```json
{
  "status": "succeeded",
  "finish_reason": "completed",
  "result_summary": "Three TODOs remain: ...",
  "error": null
}
```

Continue the same session (one task at a time — otherwise `409 session_busy`):

```bash
curl -s https://<host>.<tailnet>.ts.net:8443/v1/sessions/$SESSION_ID/tasks \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"prompt": "Now add tests for the first one."}'
```

Per-task model override:

```json
{
  "workspace_id": "demo",
  "prompt": "Refactor the parser.",
  "provider": "commandcode",
  "model": "stealth/glyph-cluster:free"
}
```

Omitted fields fall back to `adapter.provider` / `adapter.model`. `cwd` is optional and
must be a relative directory inside the workspace root; tasks for the same workspace and
`cwd` reuse the most recent bridge session (and resume it), so each project gets its own
conversation. Keep `provider` / `model` / `cwd` identical when replaying the same
`client_request_id`, otherwise the bridge returns `409 idempotency_conflict`.

### Task states

```text
queued ──▶ running ──▶ succeeded
   │           ├─────▶ failed
   │           ├─────▶ cancelled      (cancel_requested while running)
   │           └─────▶ interrupted    (bridge restart)
   └──────────────▶ cancelled         (cancelled while queued)
```

`waiting_for_input` is reserved; v0.1 rejects DSH approval requests instead.

## API

| Method | Path | Scope | Description |
| --- | --- | --- | --- |
| `GET` | `/healthz` | — | liveness (public) |
| `GET` | `/v1/capabilities` | read | features, limits, security model |
| `GET` | `/v1/workspaces` | read | allowed workspaces |
| `GET` | `/v1/sessions?workspace_id=` | read | sessions (bridge + discovered) |
| `POST` | `/v1/tasks` | execute | new session + task |
| `POST` | `/v1/sessions/{id}/tasks` | execute | follow-up instruction |
| `GET` | `/v1/tasks/{id}` | read | status, result, error |
| `GET` | `/v1/tasks/{id}/events?after=&limit=` | read | cursor-based events |
| `POST` | `/v1/tasks/{id}/cancel` | cancel | cancel request |

Errors use one envelope:

```json
{ "error": { "code": "session_busy", "message": "...", "retryable": true, "details": {} } }
```

Common codes: `unauthorized`, `forbidden`, `workspace_denied`, `not_found`,
`session_busy`, `idempotency_conflict`, `queue_full`, `rate_limited`,
`turn_timeout`, `dsh_exited`.

Full contract: [`openapi/openapi.yaml`](openapi/openapi.yaml).

## Configuration

See [`config.example.json`](config.example.json).

| Key | Description |
| --- | --- |
| `server.host` / `server.port` | bind address (default `127.0.0.1:8787`) |
| `server.maxBodyBytes` | request body limit (default 256 KiB) |
| `auth.tokens[]` | one of `tokenEnv` / `tokenSha256` / `token`, plus `scopes` |
| `auth.requestsPerMinute` | per-token request rate |
| `workspaces[]` | `id`, `path`, `allowed` — `id` is the API value |
| `adapter.kind` | `real` (DSH SDK) or `mock` (tests) |
| `adapter.provider` / `model` | default DSH route (`commandcode` / `deepseek/deepseek-v4.1-flash`) |
| `adapter.routes` | per-provider `defaultModel` and `aliases` (short model names to canonical ids) |
| `adapter.dsh.command` | override if `dsh` is not resolvable |
| `adapter.dsh.patch` | extra DSH profile patch (e.g. enabling the credential store) |
| `limits.*` | concurrency, queue size, prompt length, event retention |
| `store.path` | SQLite file (default `./data/bridge.sqlite`) |

## Security

This bridge grants an external service the ability to run work on your machine.
Treat it accordingly.

- Bind to loopback. Expose it **only** through Tailscale Serve (`Funnel` off).
- High-entropy Bearer tokens; split `read` / `execute` / `cancel` scopes.
- Workspace allowlist only; paths are `realpath`-normalized to block junction/symlink escapes.
- DSH sandbox and approval policy are **never bypassed**. Approval requests are
  auto-rejected, and the bridge never turns an approval into a success.
- Bearer tokens and API-key-like strings are redacted from logs and API responses.
- Tasks left running across a bridge restart become `interrupted` and are **not**
  re-sent automatically.

### Expose it to your tailnet

```powershell
# dedicated port, so an existing :443 proxy keeps working
tailscale serve --bg --https=8443 http://127.0.0.1:8787
tailscale serve status
tailscale funnel status     # must be off
```

The bridge is then reachable at `https://<host>.<tailnet>.ts.net:8443`,
restricted by your tailnet ACLs.

## Development

```powershell
npm run check      # tsc --noEmit + unit/API tests (mock adapter)
npm run test:real  # real DSH E2E (set DSH_BRIDGE_REAL_E2E=1)
```

```powershell
$env:DSH_BRIDGE_REAL_E2E = "1"
$env:DSH_BRIDGE_REAL_PROVIDER = "commandcode"
$env:DSH_BRIDGE_REAL_MODEL = "deepseek/deepseek-v4.1-flash"
npm run test:real
```

The real E2E checks `initialize → prompt → turn/end` and asserts a completed turn.
Missing plugins or credentials must surface as a **failure**, never as success.

Project layout:

```text
src/
  adapters/     mock + DSH SDK (stdio JSON-RPC) adapters
  app.ts        HTTP routing
  task-manager.ts  queue, transitions, recovery
  store.ts      SQLite persistence
  config.ts     config loading and validation
openapi/        OpenAPI 3.1 contract
docs/           SPEC, RESEARCH, OPERATIONS, DECISIONS
test/           node:test unit, API, and real E2E suites
```

## Known limitations

- Running turns are cancelled by terminating the DSH SDK process (the SDK has no
  per-turn cancel); sessions are resumed on the next instruction.
- Session reuse applies to sessions created by the bridge. Pre-existing DSH sessions
  are not discovered or resumed (`session_discovery` is false), so their history and
  provider-side cache cannot be inherited; a project's first bridge task starts fresh.
  Provider cache usage can be checked in the provider's usage dashboard (e.g. cached
  prompt tokens on Command Code) after the second task in the same project.
- Approval-requiring actions cannot run, because approvals are auto-rejected.
- Tasks active during a bridge restart become `interrupted`; no automatic retry.
- No token streaming — poll the events endpoint.
- Multi-user, billing relays, MCP, and multi-PC are out of scope (see
  [`docs/DECISIONS.md`](docs/DECISIONS.md)).

## Documentation

| Document | Contents |
| --- | --- |
| [`docs/SPEC.md`](docs/SPEC.md) | product and API requirements |
| [`docs/RESEARCH.md`](docs/RESEARCH.md) | DSH SDK protocol evidence and route notes |
| [`docs/OPERATIONS.md`](docs/OPERATIONS.md) | autostart, backup, recovery, uninstall |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | design decisions and trade-offs |
| [`openapi/openapi.yaml`](openapi/openapi.yaml) | API contract |

## Contributing

1. Open an issue describing the change.
2. Create a branch, keep changes focused.
3. Run `npm run check` (and `npm run test:real` when touching the adapter).
4. Open a pull request.

Please do not include tokens, workspace contents, or personal paths in issues or logs.

## License

[MIT](LICENSE) © 2026 tonbiattack

---

<div align="center">

Built for a home lab where the cloud plans and the PC does the work.

</div>
