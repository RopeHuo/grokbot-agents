<p align="center">
  <img src="./assets/logo.svg" width="72" height="72" alt="Grokbot Agents logo" />
</p>

<h1 align="center">Grokbot Agents</h1>

<p align="center">
  <strong>Dispatch coding tasks from Grok Bot to your local machine. Get woken up via webhook when done — zero polling.</strong>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/version-0.4.0-orange.svg" alt="v0.4.0" />
  <img src="https://img.shields.io/badge/platform-macOS-lightgrey.svg" alt="macOS" />
  <img src="https://img.shields.io/badge/agents-OpenCode%20%2B%20Claude%20Code%20(live)-brightgreen.svg" alt="OpenCode and Claude Code live" />
</p>

---

**Grokbot Agents** connects a **Grok Bot** routine to local coding agents running on your machine — **OpenCode** (live since v0.3) and **Claude Code** (live since v0.4.0), with **Codex** on the roadmap behind the same multi-agent architecture.

Instead of keeping a chat turn blocked or polling a terminal, Grok Bot dispatches a detached coding task via `grok-opencode dispatch` or `grok-claude dispatch` and moves on. An in-process OpenCode plugin — or Claude Code's native `Stop` / `Notification` hooks — listens for session completion or permission prompts and POSTs a signed webhook back to Grok Bot to wake your routine automatically.

- **Zero polling** — event-driven webhook callbacks on `completed`, `error`, and `permission_required`.
- **No extra daemon** — the OpenCode bridge plugin runs inside `opencode serve --service` and dispatch spawns a detached `opencode run`; Claude Code uses its built-in hooks plus a detached `claude -p` dispatch. One shared config and one normalized webhook schema (`source: "grokbot-agents"`, `backend: "opencode" | "claude-code"`) serve both.
- **Multi-workspace safe** — 3-layer deduplication (`session.get` directory lookup + workspace filter + cross-instance atomic claim) prevents duplicate webhooks when OpenCode loads multiple projects; Claude hooks dedupe through the same atomic claim helper.
- **2-minute setup** — interactive `grok-agents init` configures your shared webhook once (mode `0600`), locks permissions, and verifies connectivity end-to-end for both OpenCode and Claude Code.

## Architecture

<p align="center">
  <img src="./assets/architecture.svg" alt="Grokbot Agents Async Bridge Loop" width="100%" />
</p>

## 30-Second Demo

<p align="center">
  <img src="./assets/demo.gif" alt="Grokbot Agents 30-second demo: grok-opencode init, async dispatch, and webhook wake-up" width="100%" />
</p>

## Prerequisites

- **macOS** with **OpenCode** installed and background service enabled:
  ```sh
  opencode --version
  opencode service status   # should print the local service URL, e.g. http://127.0.0.1:<port>
  ```
- And/or **Claude Code** installed and authenticated (for `grok-claude`):
  ```sh
  claude --version
  claude        # interactive once, so the CLI is logged in
  ```
- **Node.js ≥ 18** or **Bun** (auto-detected by `bin/grok-opencode`, `bin/grok-claude`, and `bin/grok-agents`).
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
2. Links the CLIs to `~/.local/bin/`: `grok-opencode`, `grok-claude`, and the unified `grok-agents`.
3. Creates `~/.config/grokbot-agents/config.json` (`0600`) only if neither it nor the legacy `~/.config/grokbot-opencode-bridge/config.json` exists yet (never overwrites existing credentials; a legacy config keeps working as-is via fallback resolution — see [Configuration](#configuration-precedence--environment-variables)).

### 2. Initialize and verify your webhook

```sh
grok-agents init   # or: grok-opencode init / grok-claude init
```

The interactive wizard runs 3 steps:
1. Checks your local **OpenCode** and **Claude Code** availability (neither is required to use the other).
2. Prompts for your **Webhook URL** (rejects placeholders) and **Webhook Secret** (masked input, saved to `~/.config/grokbot-agents/config.json` with `0600` permissions; existing legacy `~/.config/grokbot-opencode-bridge/config.json` installs are preserved and honored automatically).
3. Runs `test-webhook` automatically and reports the HTTP status.

This config is shared across both backends, so configuring it once covers OpenCode and Claude Code.

For scripts or agent automation (no secret left in shell history):

```sh
printf '%s' "$GROKBOT_WEBHOOK_SECRET" | \
  grok-agents init \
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

### 4. Claude Code: install the hooks (optional, once)

```sh
grok-claude install-hooks
```

This merges three command hooks — `Stop`, `Notification`, `SubagentStop` — pointing at `adapters/claude-code/hook.mjs` into `~/.claude/settings.json`. It is safe and idempotent: your existing settings and hooks are preserved, `--dry-run` previews the change, and `--uninstall` removes only the grokbot entries. No secret is written into `settings.json` — the hook resolves the shared config at runtime and stays completely silent (exit 0) if the secret is missing or the webhook is unreachable, so it can never disrupt Claude Code.

You are ready to dispatch tasks from Grok Bot — via `grok-opencode`, `grok-claude`, or the unified `grok-agents`.

## CLI Reference

Every subcommand prints a single JSON object to `stdout` (including errors, with a non-zero exit code), making it easy for Grok Bot routines and scripts to parse. Run `grok-opencode --help` for full usage.

### `init` — Guided setup & connectivity check

```sh
grok-agents init   # also works as: grok-opencode init / grok-claude init
grok-agents init --webhook-url <url> --webhook-secret-stdin [--config <path>] [--no-test] [--json]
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

### `grok-claude` — Claude Code dispatch, hooks, status

Mirrors the `grok-opencode` UX (single JSON object on stdout, non-zero exit on errors). Run `grok-claude --help` for full usage.

#### `dispatch` — Launch a detached Claude Code task

```sh
grok-claude dispatch \
  --dir <project-path> \
  --title <short-title> \
  --prompt <text | @path/to/prompt.md> \
  [--model <model>] [--permission-mode <mode>] [--max-turns <n>] [--log-dir <path>] [--dry-run]
```

- Spawns a detached `claude -p <prompt> --output-format stream-json --verbose` (plus any `--model` / `--permission-mode` / `--max-turns` you pass), streams stdout/stderr to a log file, and returns immediately:

  ```json
  {
    "ok": true,
    "backend": "claude-code",
    "pid": 12345,
    "dir": "/abs/path/to/project",
    "title": "Fix auth redirect",
    "logFile": "~/.local/state/grokbot-agents/claude-code/logs/2026-12-21T12-00-00Z-fix-auth-redirect-claude.log",
    "startedAt": "2026-12-21T12:00:00.000Z",
    "claudeBin": "/opt/homebrew/bin/claude",
    "promptSource": "inline"
  }
  ```

- `dispatch` injects `GROKBOT_DISPATCHED=1` and `GROKBOT_DISPATCH_TITLE` into the child process. By default, `hook.mjs` only fires webhooks for dispatched sessions so manual interactive `claude` sessions do not trigger routine wakes (set `GROKBOT_CLAUDE_HOOK_ALL=1` to opt into callbacks for all sessions).
- Completion is reported later by the installed `Stop` hook; a permission/idle prompt is reported by the `Notification` hook. Logs redact the prompt in their header (size only), and `--dry-run` prints the planned command without spawning (prompt redacted).
- Override the binary with `GROKBOT_CLAUDE_BIN` if `claude` is installed somewhere unusual.

#### `install-hooks` — Manage Claude Code native hooks

```sh
grok-claude install-hooks [--settings <path>] [--dry-run] [--uninstall]
```

Merges the grokbot `Stop` / `Notification` / `SubagentStop` command hooks into `~/.claude/settings.json` (or `--settings <path>`) without clobbering existing settings or hooks. Idempotent; `--uninstall` removes only the grokbot entries.

#### `status` — Inspect Claude binary, hooks, and shared config

```sh
grok-claude status [--dir <path>] [--settings <path>]
```

Reports whether the `claude` binary was found and its `--version`, whether the grokbot hooks are installed in the settings file (`hooksInstalled`), and whether a webhook secret is configured (`secretConfigured` — the secret itself is never printed). Exits non-zero when the binary is not found or `--dir` is invalid (JSON still printed).

#### `test-webhook` — Verify callback delivery (Claude payload shape)

```sh
grok-claude test-webhook [--dir <path>] [--config <path>]
```

Sends a normalized `event: "test"`, `backend: "claude-code"` POST to the same shared webhook URL, so you can verify end-to-end delivery before dispatching.

### `grok-agents` — Unified multi-agent entrypoint

```sh
grok-agents <opencode|claude> <command> [args...]
grok-agents --backend <opencode|claude-code> <command> [args...]
grok-agents claude dispatch --dir ~/proj --title "Fix bug" --prompt @task.md
grok-agents --backend opencode status
grok-agents --help        # grok-agents --version works too
```

`grok-agents` forwards to `grok-opencode` or `grok-claude` unchanged (stdio and exit code pass through), so Grok Bot routines can target either backend through one stable command. `opencode`, `claude`, and `claude-code` are accepted as backend names; unknown backends exit with code 2 and usage.

## Event Mapping & Webhook Payload

The in-process plugin subscribes to OpenCode v2 events via `ctx.event.subscribe()` and dispatches callbacks asynchronously (with 1 automatic retry after 1.5s on network errors). If no secret is configured, it stays silent and never sends unauthenticated requests.

| OpenCode Event | Webhook `event` | Notes |
| --- | --- | --- |
| `session.execution.succeeded` | `completed` | Session finished cleanly |
| `session.execution.failed` | `error` | Includes structured `error` details |
| `session.execution.interrupted` | `error` | Includes interruption reason (`user`, `shutdown`, etc.) |
| `session.idle` | `completed` | Fallback only if no terminal event fired in the last 120s |
| `permission.asked` | `permission_required` | Includes `permission: { id, action, resources, message }`, deduped by request ID |

Claude Code hooks (`adapters/claude-code/hook.mjs`, installed by `grok-claude install-hooks`) map onto the same normalized `event` vocabulary:

| Claude Hook | Webhook `event` | Notes |
| --- | --- | --- |
| `Stop` | `completed` | Summary is the transcript's last assistant message (truncated to 300 chars), extracted best-effort from `transcript_path` |
| `Notification` (`permission_prompt` / `idle_prompt`) | `permission_required` | Summary is the hook's `message`; includes `permission: { id, action, resources, message }` |
| `SubagentStop` | — (ignored) | Subagent turns are not the dispatched task finishing, so this never POSTs |

The hook never throws and always exits 0: invalid stdin, a missing secret, or an unreachable webhook stay completely silent so Claude Code is never disrupted. Exact redeliveries are suppressed by the cross-process dedupe claim (60s window).

Example OpenCode payload (legacy fields retained for backward compatibility):

```json
{
  "event": "completed",
  "projectDir": "~/path/to/project",
  "sessionId": "ses_xxx",
  "sessionTitle": "Fix auth redirect",
  "timestamp": "2026-12-20T12:00:00.000Z",
  "summary": "Updated callback handler and added unit tests (last assistant message, truncated to 300 chars).",
  "source": "grokbot-opencode-bridge",
  "pluginVersion": "0.4.0"
}
```

Claude Code payloads use the normalized shared schema (`src/core/webhook.mjs`), with legacy alias fields (`sessionTitle`, `pluginVersion`) included alongside `title` / `version`:

```json
{
  "source": "grokbot-agents",
  "backend": "claude-code",
  "event": "completed",
  "sessionId": "claude-session-id",
  "projectDir": "~/path/to/project",
  "title": "project",
  "sessionTitle": "project",
  "summary": "Updated callback handler and added unit tests (last assistant message, truncated to 300 chars).",
  "timestamp": "2026-12-21T12:00:00.000Z",
  "version": "0.4.0",
  "pluginVersion": "0.4.0",
  "hookEventName": "Stop"
}
```

Payloads never include the full prompt or raw tool arguments.

## Configuration Precedence & Environment Variables

| Setting | Precedence (highest → lowest) |
| --- | --- |
| `webhookUrl` | `GROKBOT_WEBHOOK_URL` → plugin options (`opencode.json`) → `config.json` → placeholder (must be replaced) |
| `webhookSecret` | `GROKBOT_WEBHOOK_SECRET` → plugin options → `config.json` |

Config file resolution (shared core, smallest surprise for existing installs):

`GROKBOT_CONFIG` → `~/.config/grokbot-agents/config.json` (if it exists) → **`~/.config/grokbot-opencode-bridge/config.json` legacy fallback (if it exists)** → `~/.config/grokbot-agents/config.json` as the default-to-create path. Existing OpenCode installs therefore keep working with zero migration.

Optional environment overrides:
- `GROKBOT_CONFIG` — custom config path (default resolution above)
- `GROKBOT_OPENCODE_BIN` — custom `opencode` binary path (default `/opt/homebrew/bin/opencode`, falling back to `PATH`)
- `GROKBOT_CLAUDE_BIN` — custom `claude` binary path (default `/opt/homebrew/bin/claude`, then `~/.local/bin/claude`, then `PATH`)
- `GROKBOT_LOG_DIR` — custom dispatch log directory (otherwise `~/.local/state/grokbot-agents/claude-code/logs` for Claude, legacy `~/.local/state/grokbot-opencode-bridge/logs` for OpenCode)
- `GROKBOT_DEDUPE_DIR` — custom dedupe state directory (defaults differ per backend: legacy bridge dir for the OpenCode plugin, `~/.local/state/grokbot-agents/dedupe` for the shared core / Claude hooks)

## Security

- Secrets live only in the config file (`0600`; legacy `~/.config/grokbot-opencode-bridge/config.json` or new `~/.config/grokbot-agents/config.json`) or environment variables — never in the repository, and never in `~/.claude/settings.json` (the Claude hook resolves the shared config at runtime).
- Neither the CLIs, the plugin, nor the Claude hook prints secrets or full prompts to stdout, stderr, logs, or webhook payloads. Dispatch log headers record only the prompt's source and character count; the Claude child streams its own output to the log file.
- Deduplication state files store only hashed keys and timestamps.

## Testing

```sh
npm test
# or
node test/run-tests.mjs
```

Runs against a local loopback webhook server and fake `opencode` / `claude` binaries — no network access, no real model calls. Covers the OpenCode plugin (including multi-instance deduplication), the Claude dispatch launcher (dry-run + detached execution against a mock `claude`), real-shaped `Stop` / `Notification` hook payloads piped through `hook.mjs` (auth header, normalized fields, cross-process dedupe, silent failure with no secret or a down server), safe/idempotent `install-hooks` merge and `--uninstall`, shared-core config fallback (legacy → new path), unified `grok-agents` routing, and a sandbox `install.sh` run.

## Roadmap

| Agent | Status |
| --- | --- |
| **OpenCode** | Live (`v0.3.0`, plugin updated in `v0.4.0`) |
| **Claude Code** | Live (`v0.4.0`) |
| **Codex** | Planned — next adapter on the shared core (`src/core/` + `adapters/`) |

Claude Code shipped in v0.4.0 with its own adapter and the unified `grok-agents` entrypoint; a Codex adapter can now reuse the shared config, webhook sender, and dedupe helpers instead of starting from scratch. Want Codex next? Open an issue on the repo so we prioritize what you actually use.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `test-webhook` says secret is missing | Run `grok-agents init` (or `grok-opencode init` / `grok-claude init`) or set `GROKBOT_WEBHOOK_SECRET`. |
| `test-webhook` returns `401` / `403` | Re-copy the secret from your Grok Bot routine panel and re-run `grok-agents init`. |
| Task finishes but no webhook arrives | Run `grok-opencode status`, check `~/.local/share/opencode/log/opencode.log` for `grokbot-opencode-bridge`, and inspect the `logFile` returned by `dispatch`. |
| Plugin not loaded | Verify `~/.config/opencode/plugins/grokbot-opencode-bridge/{package.json,index.js}` exists, then run `opencode reload` (or `opencode service restart`). Do not double-register the plugin in `opencode.json`. |
| `status` says service is not running | Run `opencode service status` to inspect; running any `opencode` command typically starts the background service. |
| Claude task finishes but no webhook arrives | Run `grok-claude status` (check `hooksInstalled` and `secretConfigured`), preview with `grok-claude install-hooks --dry-run`, and reinstall hooks if needed. Remember hooks run with no output and exit 0 even when the secret is missing, so a missing secret looks like silence — configure it with `grok-agents init` (or `grok-claude init`) and verify with `grok-claude test-webhook`. |
| `grok-claude status` says claude binary not found | Install Claude Code or point `GROKBOT_CLAUDE_BIN` at your `claude` binary. |
| Claude hooks seem missing from settings | Run `grok-claude install-hooks --settings <path>`; Claude Code reads `~/.claude/settings.json` at startup, so restart Claude Code after (un)installing hooks. Use `--uninstall` to remove only the grokbot entries. |
| `grok-agents` says unknown backend | Use `opencode`, `claude`, or `claude-code` (positional or `--backend <name>`); see `grok-agents --help`. |

## Uninstall

```sh
grok-claude install-hooks --uninstall      # remove Claude Code hooks first
rm -rf ~/.config/opencode/plugins/grokbot-opencode-bridge
rm -f  ~/.local/bin/grok-opencode ~/.local/bin/grok-claude ~/.local/bin/grok-agents
rm -rf ~/.config/grokbot-agents            # optional: also deletes your saved webhook secret
rm -rf ~/.config/grokbot-opencode-bridge   # optional: legacy config dir, if present
```

## License

[MIT](./LICENSE)
