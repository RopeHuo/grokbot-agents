---
name: opencode-bridge
description: Dispatch coding tasks from Grok Bot to the user's locally running OpenCode service and handle webhook callbacks when those sessions finish, fail, or wait for permission. Use when the user asks to hand a coding task to local OpenCode, check whether OpenCode/the bridge is installed and healthy, set up the Grok Bot webhook routine for OpenCode callbacks, or process a completed/error/permission_required webhook payload.
---

# OpenCode Bridge

Bridge between this Grok Bot routine and a local OpenCode v2.6.5 background
service (`opencode serve --service`) on the user's Mac:

```
grok-opencode dispatch ──detached──▶ opencode run ──▶ OpenCode session
OpenCode plugin ──webhook POST──▶ this routine wakes up (completed / error / permission_required)
```

Dispatch is non-blocking and the plugin — not polling — reports the outcome.

## 1. Check the local installation first

Run these before dispatching anything and report what you find:

```sh
opencode --version          # expected: v2.6.5 (warn on other versions)
command -v opencode grok-opencode node bun
grok-opencode status        # service running? version/pid? secretConfigured?
grok-opencode test-webhook  # only after setup (step 2); expect ok:true, 2xx
```

- `status` prints a single JSON object. `service.running: false` means the
  background service is down — ask the user to run any `opencode` command once
  (or `opencode service restart`) instead of working around it.
- `config.secretConfigured` must be `true` before webhooks will be sent.
  Never print the secret itself; the tools never echo it, so keep it that way.
- If `grok-opencode` is not found, the bridge is not installed yet: go to
  step 2 (install from the `grokbot-opencode-bridge` repo) and stop there —
  do not invent a substitute dispatcher.

## 2. Set up the webhook routine and local config

1. In the Grok Bot routine panel, create/confirm a **Webhook Routine** whose
   trigger accepts the bridge payload (fields in step 4). Copy its webhook
   URL and secret from the panel — these are per-user; never hardcode or
   commit them, and never paste them into chat, prompts, or repo files.
2. Install the bridge on the user's machine (idempotent; preserves an
   existing config):

   ```sh
   cd <path-to>/grokbot-opencode-bridge
   ./install.sh
   ```

   This creates `~/.config/grokbot-opencode-bridge/config.json` (mode 600)
   only if missing, installs the plugin to
   `~/.config/opencode/plugins/grokbot-opencode-bridge/` (auto-discovered;
   do not also register it in `opencode.json`), and links
   `~/.local/bin/grok-opencode`.
3. Fill the local config (replace the placeholder id; keep mode 600):

   ```json
   {
     "webhookUrl": "https://api2.cursor.sh/automations/webhook/<your-webhook-id>",
     "webhookSecret": "<paste-from-routine-panel>"
   }
   ```

4. Reload the plugin (`opencode reload`, else `opencode service restart`),
   then verify with `grok-opencode test-webhook`. The routine should receive
   one `event: "test"` callback.

## 3. Dispatch a task (non-blocking)

```sh
grok-opencode dispatch --dir <project-dir> --title "<short title>" \
  --prompt <text | @file> [--model provider/model] [--agent build] [--auto] [--dry-run]
```

- `--dry-run` first when unsure: it prints the planned launch as JSON
  (prompt redacted) without spawning anything.
- The command returns immediately with JSON `{ok, pid, dir, title, logFile}`.
  Do **not** poll the pid and do **not** add `--standalone` (that starts a
  private server without the plugin, so no callback arrives).
- Long prompts: write them to a file and pass `--prompt @<file>`.
- Running `opencode run` creates a **new** session in `--dir`; it does not
  touch the user's interactive sessions. Still, avoid dispatching two
  writing tasks into the same directory at once, and never dispatch into
  config/secret directories.
- `--auto` auto-approves permissions that are not explicitly denied. Only
  use it when the user/routine policy explicitly allows it for this task.
- Keep the returned `logFile` path: it is the manual fallback for debugging.

## 4. Handle webhook callbacks

Payload fields: `event`, `projectDir`, `sessionId`, `sessionTitle`,
`timestamp`, `summary`, and `error` (error events) or
`permission: {id, action, resources, message}` (permission events).
Payloads never contain the prompt or tool arguments.

| `event` | Meaning | Routine behaviour |
| --- | --- | --- |
| `completed` | Session turn succeeded | Verify per routine policy (e.g. check the log file / `grok-opencode status` / repo diff), then report the `summary` to the user. |
| `error` | Failed or interrupted | Report `error`/`summary`; inspect `logFile` from the dispatch receipt if more detail is needed. |
| `permission_required` | Waiting on a permission prompt | Surface `permission.action` + `resources` to the user and wait for their decision; do not approve on their behalf unless policy says so. |
| `test` | Connectivity ping | Acknowledge silently; no follow-up action. |

Dedupe defensively on the routine side by `sessionId` + `event` (plus
`permission.id` for permission events) even though the plugin already
dedupes cross-instance redelivery.

## 5. Security rules

- The webhook secret lives only in `~/.config/grokbot-opencode-bridge/config.json`
  (mode 600) or the `GROKBOT_WEBHOOK_SECRET` env var. Never print, log,
  commit, or include it in prompts/dispatch titles.
- Tool output is JSON on stdout; errors are JSON with a non-zero exit code.
  Parse it, do not scrape human text.
- Dispatch logs live under `~/.local/state/grokbot-opencode-bridge/logs/`
  (mode 600) and record prompt length only, not prompt text.

## 6. Troubleshooting pointers

- `test-webhook` says secret not configured → paste it into the local
  config (step 2) or set `GROKBOT_WEBHOOK_SECRET`.
- 401/403 → secret does not match the routine panel (or was rotated).
- Task ran but no callback → confirm `grok-opencode status` shows the
  service running, then check the OpenCode service log for
  `grokbot-opencode-bridge`, then the dispatch `logFile`.
- Plugin seems inactive → plugin dir must contain
  `~/.config/opencode/plugins/grokbot-opencode-bridge/{package.json,index.js}`;
  run `opencode reload` (restart only if needed).
- Event names look wrong after an OpenCode upgrade → re-check
  `opencode api get /openapi.json` (`V2Event`) against the plugin.
