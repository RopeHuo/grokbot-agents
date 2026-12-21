// Copy-pasteable Grok Bot bootstrap prompt so users can set up the
// Webhook Routine in 30 seconds without manual form clicking.
export function buildSetupPrompt() {
  return [
    "Create a Webhook Routine for grokbot-agents so my local agents (OpenCode, Claude Code, ACP agents, or custom scripts) can wake you up when they finish, hit an error, or need permission:",
    "",
    "- Name: Local Agent Callback",
    "- Trigger: Webhook (Bearer token authentication)",
    "- Instructions: When a webhook arrives from source `grokbot-agents`, summarize the `backend`/`agent`, `event` (`completed`, `permission_required`, `error`), `projectDir`, `title`, and `summary` concisely for me. If `event` is `permission_required`, highlight the requested action and `sessionId` so I can decide how to continue.",
    "",
    "Once created, give me the Webhook URL and tell me where to copy the Webhook Secret so I can run `grok-agents init` on my computer.",
  ].join("\n");
}
