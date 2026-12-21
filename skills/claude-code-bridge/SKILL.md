---
name: claude-code-bridge
description: Dispatch async coding tasks from Grok Bot to local Claude Code via grok-claude / grok-agents and handle webhook callbacks when Stop or Notification hooks fire. Use when the user asks to hand a coding task to local Claude Code, check whether Claude Code and its hooks are installed and healthy, configure the shared grokbot-agents webhook, or process a completed/permission_required webhook payload from Claude Code.
---

# Claude Code Bridge

Bridge between a Grok Bot webhook routine and local **Claude Code** (`claude -p`):

```
grok-claude dispatch ──detached──▶ claude -p --output-format stream-json --verbose
Claude Code Hook (Stop / Notification) ──webhook POST──▶ this routine wakes up
```

Dispatch is non-blocking and Claude Code's native hooks — not polling — report completion or permission prompts.

## 1. Check the local installation first

Run these before dispatching anything:

```sh
claude --version
command -v claude grok-claude grok-agents node
grok-claude status         # claude binary/version? hooksInstalled? secretConfigured?
grok-claude test-webhook   # expect ok:true, 2xx
```

- `status` prints a single JSON object. `claude.found: false` means Claude Code is not installed or not on PATH (override with `GROKBOT_CLAUDE_BIN`).
- `hooksInstalled: false` means Claude Code hooks are not registered yet — run `grok-claude install-hooks`.
- `config.secretConfigured` must be `true` before hooks will POST. Never print the secret itself.

## 2. Set up the shared webhook and Claude Code hooks

1. In Grok Bot, create or confirm a **Webhook Routine** and copy its Webhook URL and Secret (never commit or paste them into chat/repo files).
2. Install the repo CLIs (idempotent; preserves any existing config):

   ```sh
   cd <path-to>/grokbot-agents
   ./install.sh
   ```

3. Configure the shared webhook URL & secret once (used by both Claude Code and OpenCode):

   ```sh
   grok-agents init   # or: grok-claude init
   ```

   Scripted alternative (no secret in shell history):

   ```sh
   printf '%s\n' "$GROKBOT_WEBHOOK_SECRET" | \
     grok-agents init --webhook-url "$URL" --webhook-secret-stdin --json
   ```

4. Register Claude Code's native hooks (`Stop`, `Notification`, `SubagentStop`) in `~/.claude/settings.json`:

   ```sh
   grok-claude install-hooks
   ```

   This safely merges only grokbot entries using Node's absolute `process.execPath` without clobbering existing user hooks. Use `--dry-run` to preview and `--uninstall` to cleanly remove.

## 3. Dispatch a task (non-blocking)

```sh
grok-claude dispatch --dir <project-dir> --title "<short title>" \
  --prompt <text | @file> [--model <model>] [--permission-mode <mode>] [--max-turns <n>] [--dry-run]
```

Or via the unified CLI:

```sh
grok-agents claude dispatch --dir <project-dir> --title "<short title>" --prompt @/tmp/task.md
```

- `--dry-run` prints the planned command as JSON (prompt redacted) without spawning.
- Returns immediately with `{ok, backend: "claude-code", pid, dir, title, logFile, startedAt, claudeBin, promptSource}`. Do **not** poll the PID.
- `dispatch` sets `GROKBOT_DISPATCHED=1` and `GROKBOT_DISPATCH_TITLE=<title>` in the child environment. By default, `hook.mjs` only sends webhooks for dispatched sessions so manual interactive `claude` sessions do not spam your routine. Set `GROKBOT_CLAUDE_HOOK_ALL=1` only if the user explicitly wants webhooks for manual sessions too.

## 4. Handle webhook callbacks

Normalized payload fields: `source: "grokbot-agents"`, `backend: "claude-code"`, `event`, `sessionId`, `projectDir`, `title`, `summary`, `timestamp`, `version`, plus `permission` on `permission_required`.

| `event` | Meaning | Routine behaviour |
| --- | --- | --- |
| `completed` | `Stop` hook fired | Inspect `summary` (extracted from transcript's last assistant message) and verify per routine policy (e.g., `logFile` or git diff), then report to the user. |
| `permission_required` | `Notification` hook fired (`permission_prompt` / `idle_prompt`) | Surface `permission.message` to the user and wait for their decision. |
| `test` | Connectivity ping | Acknowledge silently. |

## 5. Security & troubleshooting

- Config lives in `~/.config/grokbot-agents/config.json` (mode `0600`, legacy `~/.config/grokbot-opencode-bridge/config.json` also honored) or `GROKBOT_WEBHOOK_URL` / `GROKBOT_WEBHOOK_SECRET`. Never print or log the secret.
- `hook.mjs` always exits `0` with no stdout so it can never disrupt Claude Code. If callbacks are silent, check `grok-claude status` (`hooksInstalled`, `secretConfigured`), run `grok-claude test-webhook`, and inspect `logFile`.
