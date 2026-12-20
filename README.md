<p align="center">
  <img src="./assets/logo.svg" width="72" height="72" alt="Grokbot Agents logo" />
</p>

<h1 align="center">Grokbot Agents</h1>

<p align="center">
  <strong>Dispatch coding tasks from Grok Bot to your local machine. Get woken up via webhook when done — zero polling.</strong>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/version-0.3.0-orange.svg" alt="v0.3.0" />
  <img src="https://img.shields.io/badge/platform-macOS-lightgrey.svg" alt="macOS" />
  <img src="https://img.shields.io/badge/agent-OpenCode%20(live)-brightgreen.svg" alt="OpenCode live" />
</p>

---

**Grokbot Agents** connects a **Grok Bot** routine to local coding agents running on your machine (starting with **OpenCode**, with **Claude Code** and **Codex** on the roadmap).

Instead of keeping a chat turn blocked or polling a terminal, Grok Bot dispatches a detached coding task via `grok-opencode dispatch` and moves on. An in-process OpenCode plugin listens for session completion, failure, or permission prompts and POSTs a signed webhook back to Grok Bot to wake your routine automatically.

- **Zero polling** — event-driven webhook callbacks on `completed`, `error`, and `permission_required`.
- **No extra daemon** — the bridge plugin runs inside `opencode serve --service`; dispatch spawns a detached `opencode run`.
- **Multi-workspace safe** — 3-layer deduplication (`session.get` directory lookup + workspace filter + cross-instance atomic claim) prevents duplicate webhooks when OpenCode loads multiple projects.
- **2-minute setup** — interactive `grok-opencode init` configures your webhook, locks permissions to `0600`, and verifies connectivity end-to-end.

## Architecture

<p align="center">
  <img src="./assets/architecture.svg" alt="Grokbot Agents Async Bridge Loop" width="100%" />
</p>

## 30-Second Demo

<p align="center">
  <img src="./assets/demo.gif" alt="Grokbot Agents v0.3.0 30-second demo: grok-opencode init, async dispatch, and webhook wake-up" width="100%" />
</p>

## Prerequisites

- **macOS** with **OpenCode** installed and background service enabled:
  ```sh
  opencode --version
  opencode service status   # should print the local service URL, e.g. http://127.0.0.1:<port>
  ```
- **Node.js ≥ 18** or **Bun** (auto-detected by `bin/grok-opencode`).
- A **Grok Bot** routine with a **Webhook trigger** (copy its Webhook URL and Secret from the routine panel).

## Quick Start

### 1. Install the plugin and CLI

```sh
git clone https://github.com/RopeHuo/grokbot-agents.git
cd grokbot-agents
./install.sh
```

`install.sh` is idempotent:
1. Installs the bridge plugin into `~/.config/opencode/plugins/grokbot-opencode-bridge/` (auto-discovered by OpenCode — no edits to `opencode.json` required).
2. Links the CLI to `~/.local/bin/grok-opencode`.
3. Creates `~/.config/grokbot-opencode-bridge/config.json` (`0600`) only if it does not exist yet (never overwrites existing credentials).

### 2. Initialize and verify your webhook

```sh
grok-opencode init
```

The interactive wizard runs 3 steps:
1. Checks your local `opencode` binary and background service status.
2. Prompts for your **Webhook URL** (rejects placeholders) and **Webhook Secret** (masked input, saved to `~/.config/grokbot-opencode-bridge/config.json` with `0600` permissions).
3. Runs `test-webhook` automatically and reports the HTTP status.

For scripts or agent automation (no secret left in shell history):

```sh
printf '%s' "$GROKBOT_WEBHOOK_SECRET" | \
  grok-opencode init \
    --webhook-url "https://api2.cursor.sh/automations/webhook/<your-webhook-id>" \
    --webhook-secret-stdin \
    --json
```

### 3. Reload OpenCode

```sh
opencode reload
# If the plugin does not appear immediately:
opencode service restart
```

You are ready to dispatch tasks from Grok Bot.

## CLI Reference

Every subcommand prints a single JSON object to `stdout` (including errors, with a non-zero exit code), making it easy for Grok Bot routines and scripts to parse. Run `grok-opencode --help` for full usage.

### `init` — Guided setup & connectivity check

```sh
grok-opencode init
grok-opencode init --webhook-url <url> --webhook-secret-stdin [--config <path>] [--no-test] [--json]
```

### `dispatch` — Launch a detached coding task

```sh
grok-opencode dispatch \
  --dir <project-path> \
  --title <short-title> \
  --prompt <text | @path/to/prompt.md> \
  [--model provider/model] [--agent build] [--auto] [--log-dir <path>] [--dry-run]
```

- Spawns a detached `opencode run` against the shared background service (never `--standalone`) and returns immediately:
  ```json
  {
    "ok": true,
    "pid": 12345,
    "dir": "/abs/path/to/project",
    "title": "Fix auth redirect",
    "logFile": "~/.local/state/grokbot-opencode-bridge/logs/2026-12-20T12-00-00Z-fix-auth-redirect.log",
    "startedAt": "2026-12-20T12:00:00.000Z"
  }
  ```
- Logs are written to `~/.local/state/grokbot-opencode-bridge/logs/` (`0600`). Headers record directory, title, and prompt byte length — never the full prompt text.
- Use `--prompt @task.md` for longer task briefs and `--dry-run` to inspect the command before launching.

### `status` — Inspect OpenCode service, sessions, and config

```sh
grok-opencode status [--dir <path>] [--limit <n>]
```

Reports service health, URL/version/PID, recent sessions for `--dir`, and whether a webhook secret is configured (`secretConfigured: true|false` — the secret itself is never printed).

### `test-webhook` — Verify callback delivery

```sh
grok-opencode test-webhook [--dir <path>] [--config <path>]
```

Sends a signed `event: "test"` POST directly to your configured webhook URL and prints the HTTP status and response snippet.

## Event Mapping & Webhook Payload

The in-process plugin subscribes to OpenCode v2 events via `ctx.event.subscribe()` and dispatches callbacks asynchronously (with 1 automatic retry after 1.5s on network errors). If no secret is configured, it stays silent and never sends unauthenticated requests.

| OpenCode Event | Webhook `event` | Notes |
| --- | --- | --- |
| `session.execution.succeeded` | `completed` | Session finished cleanly |
| `session.execution.failed` | `error` | Includes structured `error` details |
| `session.execution.interrupted` | `error` | Includes interruption reason (`user`, `shutdown`, etc.) |
| `session.idle` | `completed` | Fallback only if no terminal event fired in the last 120s |
| `permission.asked` | `permission_required` | Includes `permission: { id, action, resources, message }`, deduped by request ID |

Example payload:

```json
{
  "event": "completed",
  "projectDir": "~/path/to/project",
  "sessionId": "ses_xxx",
  "sessionTitle": "Fix auth redirect",
  "timestamp": "2026-12-20T12:00:00.000Z",
  "summary": "Updated callback handler and added unit tests (last assistant message, truncated to 300 chars).",
  "source": "grokbot-opencode-bridge",
  "pluginVersion": "0.3.0"
}
```

Payloads never include the full prompt or raw tool arguments.

## Configuration Precedence & Environment Variables

| Setting | Precedence (highest → lowest) |
| --- | --- |
| `webhookUrl` | `GROKBOT_WEBHOOK_URL` → plugin options (`opencode.json`) → `config.json` → placeholder (must be replaced) |
| `webhookSecret` | `GROKBOT_WEBHOOK_SECRET` → plugin options → `config.json` |

Optional environment overrides:
- `GROKBOT_CONFIG` — custom config path (default `~/.config/grokbot-opencode-bridge/config.json`)
- `GROKBOT_OPENCODE_BIN` — custom `opencode` binary path (default `/opt/homebrew/bin/opencode`, falling back to `PATH`)
- `GROKBOT_LOG_DIR` — custom dispatch log directory
- `GROKBOT_DEDUPE_DIR` — custom dedupe state directory (default `~/.local/state/grokbot-opencode-bridge/dedupe/`)

## Security

- Secrets live only in `~/.config/grokbot-opencode-bridge/config.json` (`0600`) or environment variables — never in the repository.
- Neither the CLI nor the plugin prints secrets or full prompts to stdout, stderr, logs, or webhook payloads.
- Deduplication state files store only hashed keys and timestamps.

## Testing

```sh
npm test
# or
node test/run-tests.mjs
```

Runs against a local loopback webhook server and a fake `opencode` binary — no network access, no real model calls, and includes multi-instance deduplication tests.

## Roadmap & Vote for v0.4

| Agent | Status |
| --- | --- |
| **OpenCode** | Live (`v0.3.0`) |
| **Claude Code** | Planned (`v0.4`) |
| **Codex** | Planned (`v0.4`) |

**Which local coding agent should we ship next in v0.4 — Claude Code or Codex?**
Open an issue or drop a thumbs-up on the pinned [v0.4 Roadmap Poll](https://github.com/RopeHuo/grokbot-agents/issues) so we prioritize what you actually use.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `test-webhook` says secret is missing | Run `grok-opencode init` or set `GROKBOT_WEBHOOK_SECRET`. |
| `test-webhook` returns `401` / `403` | Re-copy the secret from your Grok Bot routine panel and re-run `grok-opencode init`. |
| Task finishes but no webhook arrives | Run `grok-opencode status`, check `~/.local/share/opencode/log/opencode.log` for `grokbot-opencode-bridge`, and inspect the `logFile` returned by `dispatch`. |
| Plugin not loaded | Verify `~/.config/opencode/plugins/grokbot-opencode-bridge/{package.json,index.js}` exists, then run `opencode reload` (or `opencode service restart`). Do not double-register the plugin in `opencode.json`. |
| `status` says service is not running | Run `opencode service status` to inspect; running any `opencode` command typically starts the background service. |

## Uninstall

```sh
rm -rf ~/.config/opencode/plugins/grokbot-opencode-bridge
rm -f  ~/.local/bin/grok-opencode
rm -rf ~/.config/grokbot-opencode-bridge   # optional: also deletes your saved webhook secret
```

## License

[MIT](./LICENSE)
