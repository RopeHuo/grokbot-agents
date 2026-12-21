<p align="center">
  <img src="https://raw.githubusercontent.com/RopeHuo/grokbot-agents/main/assets/logo.svg" width="72" height="72" alt="Grokbot Agents logo" />
</p>

<h1 align="center">Grokbot Agents</h1>

<p align="center">
  <strong>Connect any local AI agent to Grok Bot. Dispatch tasks asynchronously and get woken up via webhook — zero polling, no tunnel, no daemon.</strong>
</p>

<p align="center">
  <a href="https://github.com/RopeHuo/grokbot-agents/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <a href="https://www.npmjs.com/package/grokbot-agents"><img src="https://img.shields.io/npm/v/grokbot-agents?color=ff7a1a&label=npm" alt="npm version" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg" alt="Node >= 18" />
  <img src="https://img.shields.io/badge/dependencies-0-blue.svg" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/protocol-ACP%20%2B%20Webhook-ff7a1a.svg" alt="ACP and Webhook" />
</p>

---

**Grokbot Agents** is a lightweight, zero-dependency bridge that connects **any local AI agent** to **Grok Bot**.

Instead of blocking a chat turn, polling a terminal, or exposing your machine through a reverse tunnel, Grok Bot dispatches work to your computer and moves on. When your agent finishes, hits an error, or asks for permission mid-task, `grokbot-agents` POSTs a signed HTTPS webhook back to Grok Bot and wakes your routine automatically.

- **Any local agent, three ways to connect** — native **ACP (Agent Client Protocol)** adapter over `stdio` (with multi-turn `reply` and live permission interception), built-in **OpenCode** plugin and **Claude Code** hooks, plus a one-line `grok-agents notify` CLI for custom scripts.
- **Zero polling, zero tunnels, zero always-on daemon** — built directly on Grok Bot's native HTTPS Webhook Routine.
- **Zero external dependencies** — pure Node.js (`>= 18`), ~56 kB tarball, shared `0600` config and atomic cross-process deduplication.
- **2-minute pairing** — run `grok-agents setup-prompt` to have Grok Bot create the webhook routine for you, then run `grok-agents init` to verify the round trip.

## Architecture

<p align="center">
  <img src="https://raw.githubusercontent.com/RopeHuo/grokbot-agents/main/assets/architecture.svg" alt="Grokbot Agents Async Bridge Architecture" width="100%" />
</p>

## 30-Second Demo

<p align="center">
  <img src="https://raw.githubusercontent.com/RopeHuo/grokbot-agents/main/assets/demo.gif" alt="Grokbot Agents 30-second demo: init, async dispatch, and webhook wake-up" width="100%" />
</p>

## Prerequisites

- **Node.js ≥ 18** (or Bun) on your local machine.
- A **Grok Bot** account (you will create one Webhook Routine in Step 2).
- Whichever local agent(s) you want to bridge:
  - Any **ACP-compatible** agent (e.g. `opencode acp`, or your own JSON-RPC `stdio` agent),
  - **OpenCode** (`opencode --version`),
  - **Claude Code** (`claude --version`), or
  - Any shell script / custom workflow (via `grok-agents notify`).

## Quick Start

### 1. Install

Install globally via npm (or run directly with `npx`):

```sh
npm install -g grokbot-agents
```

Or install from source (also auto-installs the OpenCode global plugin and links all CLIs into `~/.local/bin`):

```sh
git clone https://github.com/RopeHuo/grokbot-agents.git
cd grokbot-agents
./install.sh
```

### 2. Pair with Grok Bot

Print a ready-to-paste setup prompt and send it to Grok Bot:

```sh
grok-agents setup-prompt
```

Grok Bot will create a **Webhook Routine** (`Local Agent Callback`) and give you its **Webhook URL** and **Webhook Secret**. Then run the interactive setup wizard once:

```sh
grok-agents init
```

`grok-agents init` writes `~/.config/grokbot-agents/config.json` with mode `0600` and sends a live `test` webhook to verify connectivity end-to-end.

### 3. Connect Your Agent

Pick whichever path fits your workflow — all of them share the same config and wake the same Grok Bot routine.

#### Path A: Any ACP Agent (Universal + Multi-Turn)

Register any ACP (`JSON-RPC 2.0` over `stdio`) agent once by name:

```sh
grok-agents agents add my-agent --cmd "opencode acp"
grok-agents agents list
```

Dispatch an async task (detached by default; add `--wait` to stay in foreground):

```sh
grok-agents my-agent dispatch \
  --dir ~/projects/my-app \
  --title "Fix auth tests" \
  --prompt "Investigate the failing auth tests and fix them."
```

Continue the same ACP session with `reply` (uses ACP `session/load`):

```sh
grok-agents my-agent reply \
  --session-id ses_123 \
  --dir ~/projects/my-app \
  --prompt "Also add a regression test for expired tokens."
```

You can also run ad-hoc without registering first:

```sh
grok-acp dispatch --cmd "opencode acp" --dir ~/projects/my-app --prompt "Summarize open TODOs"
```

**Mid-task permission handling:** When an ACP agent emits `session/request_permission`, `grok-acp` immediately sends a `permission_required` webhook to wake Grok Bot, then responds according to `--permission-mode`:
- `cancel` *(default, safest)* — cancels the risky action and waits for you to follow up with `reply`.
- `allow-once` — grants that single request automatically.
- `reject-once` — denies that single request and lets the agent continue.

#### Path B: Built-in OpenCode & Claude Code

**OpenCode** (uses the in-process OpenCode plugin installed by `./install.sh`):

```sh
opencode reload   # once after ./install.sh
grok-opencode dispatch \
  --dir ~/projects/my-app \
  --title "Fix login bug" \
  --prompt @/tmp/task.md
```

**Claude Code** (uses Claude Code's native `Stop` and `Notification` hooks):

```sh
grok-claude install-hooks
grok-claude dispatch \
  --dir ~/projects/my-app \
  --title "Refactor API client" \
  --prompt "Migrate fetch wrapper to typed errors."
```

By default, Claude Code hooks only fire webhooks for tasks dispatched by `grok-claude` (detected via `GROKBOT_DISPATCHED=1`), so your manual interactive Claude sessions stay quiet. Set `GROKBOT_CLAUDE_HOOK_ALL=1` if you want all sessions to notify Grok Bot.

#### Path C: Any Script or Custom Agent (`notify`)

Wake Grok Bot from any shell script, CI job, or custom agent with a single command:

```sh
grok-agents notify \
  --agent nightly-etl \
  --event completed \
  --title "Nightly ETL finished" \
  --summary "Loaded 14,200 rows in 38s"
```

Or pipe output from `stdin`:

```sh
echo "Build #42 passed (56/56 tests)" | grok-agents notify --agent ci --title "Release build"
```

Supported `--event` values: `completed` *(default)*, `permission_required`, `error`, `info`, `test`.

## CLI Reference

| Command | Purpose |
| --- | --- |
| `grok-agents setup-prompt` | Print the copy-paste prompt so Grok Bot creates your Webhook Routine |
| `grok-agents init` | Interactive wizard to save shared webhook URL/secret (`0600`) and run a live test |
| `grok-agents agents <add\|list\|remove>` | Manage registered ACP agents in `config.json` |
| `grok-agents <name> dispatch\|reply` | Shortcut to dispatch or continue a registered ACP agent |
| `grok-acp dispatch\|reply\|status\|test-webhook` | Direct ACP (`JSON-RPC 2.0` over `stdio`) adapter CLI |
| `grok-agents notify [options]` | Send a normalized, deduplicated webhook from any custom agent or script |
| `grok-opencode dispatch\|status\|test-webhook` | Built-in OpenCode backend CLI |
| `grok-claude install-hooks\|dispatch\|status\|test-webhook` | Built-in Claude Code backend CLI |

Run `<command> --help` on any command for full flags, `--json` output, `--dry-run`, and non-interactive secret options (`--webhook-secret-stdin`).

## Webhook Payload Schema

Every backend (`acp`, `opencode`, `claude-code`, and `notify`) sends the same normalized JSON payload with `Authorization: Bearer <webhookSecret>`:

```json
{
  "source": "grokbot-agents",
  "backend": "acp",
  "agent": "my-agent",
  "protocol": "acp",
  "event": "completed",
  "sessionId": "ses_01J...",
  "projectDir": "/Users/you/projects/my-app",
  "title": "Fix auth tests",
  "summary": "Fixed token expiry check and added 3 regression tests.",
  "timestamp": "2026-12-21T10:15:00.000Z",
  "version": "0.5.2"
}
```

- On `error`, includes `"error": "..."`.
- On `permission_required`, includes `"permission": { ... }` with the requested action details so Grok Bot can surface it to you.
- Also includes legacy aliases `sessionTitle` and `pluginVersion` for backwards compatibility with `v0.3` routines.

## Configuration & Security

- **Config file**: `~/.config/grokbot-agents/config.json` (mode `0600`; falls back to legacy `~/.config/grokbot-opencode-bridge/config.json` if present).
- **Environment overrides**: `GROKBOT_WEBHOOK_URL` and `GROKBOT_WEBHOOK_SECRET` (or `GROKBOT_CONFIG` for a custom config path).
- **Fail-closed auth**: If `webhookSecret` is missing, nothing is ever POSTed without authentication.
- **Cross-process deduplication**: Atomic lock files under `~/.local/state/grokbot-agents/dedupe/` store only hashed keys and timestamps (no prompts or secrets) to prevent duplicate wakes across multiple workspaces.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `test-webhook` returns HTTP 401/403 | Re-run `grok-agents init` and verify you pasted the exact Bearer secret from your Grok Bot Webhook Routine. |
| ACP agent fails to start | Run with `--wait` or `--dry-run` to inspect stderr and verify the `--cmd` binary is in `PATH`. |
| `grok-agents notify` skipped a repeated alert | Identical events within the dedupe window are suppressed automatically; pass `--no-dedupe` to force delivery. |
| OpenCode plugin not firing callbacks | Check `~/.config/opencode/plugins/grokbot-opencode-bridge/{package.json,index.js}` exists, then run `opencode reload` (or `opencode service restart`). Do not duplicate-register it in `opencode.json`. |
| Claude Code finishes with no webhook | Run `grok-claude status` to verify `hooksInstalled` and `secretConfigured`, then restart Claude Code after running `grok-claude install-hooks`. |

## Uninstall

```sh
grok-claude install-hooks --uninstall                     # remove Claude Code hooks if installed
npm uninstall -g grokbot-agents                           # if installed via npm
rm -rf ~/.config/opencode/plugins/grokbot-opencode-bridge # if installed via ./install.sh
rm -f  ~/.local/bin/grok-opencode ~/.local/bin/grok-claude ~/.local/bin/grok-acp ~/.local/bin/grok-agents
rm -rf ~/.config/grokbot-agents ~/.config/grokbot-opencode-bridge  # optional: remove saved config & secret
```

## License

[MIT](./LICENSE)
