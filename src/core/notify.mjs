// Universal `grok-agents notify` command for any local agent or script.
//
// Lets any custom agent, shell script, or workflow wake Grok Bot with a
// single command, reusing shared config, Bearer auth, normalized payload,
// and optional atomic cross-process deduplication.
import { readFileSync } from "node:fs";
import { loadConfig, maskUrl } from "./config.mjs";
import { claimDedupe } from "./dedupe.mjs";
import { buildNormalizedPayload, sendWebhook } from "./webhook.mjs";

export const NOTIFY_USAGE = `grok-agents notify — Wake Grok Bot from any local agent or script

Usage:
  grok-agents notify [options]

Options:
  --event <type>        Event type: completed (default), permission_required, error, info, test
  --agent <name>        Agent or script identifier (default: custom)
  --backend <name>      Alias for --agent
  --session-id <id>     Session or job identifier (default: generated)
  --dir <path>          Project directory (default: current working directory)
  --title <text>        Task or notification title
  --summary <text>      Short summary (pass "-" or pipe stdin to read from stdin)
  --error <text>        Error details (for --event error)
  --permission <text>   Permission prompt details (for --event permission_required)
  --config <path>       Custom config.json path
  --no-dedupe           Send even if an identical event was sent within the dedupe window
  --json                Output machine-readable JSON
  -h, --help            Show this help

Examples:
  grok-agents notify --agent my-bot --title "Nightly ETL" --summary "Loaded 14k rows"
  echo "Build passed" | grok-agents notify --agent ci --event completed --title "Release"
  grok-agents notify --agent my-bot --event permission_required --permission "Run rm -rf dist?"
`;

function readStdinIfPiped() {
  if (process.stdin.isTTY) return "";
  try {
    return readFileSync(0, "utf8").trim();
  } catch {
    return "";
  }
}

export async function runNotify(opts = {}, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const env = io.env || process.env;
  const asJson = Boolean(opts.json);

  const event = String(opts.event || "completed").trim();
  const agent = String(opts.agent || opts.backend || "custom").trim() || "custom";
  const sessionId =
    String(opts["session-id"] || opts.sessionId || "").trim() ||
    `notify_${Date.now().toString(36)}`;
  const projectDir = String(opts.dir || opts.cwd || process.cwd());
  const title = String(opts.title || "").trim();

  let summary = opts.summary;
  if (summary === "-" || summary === true) {
    summary = readStdinIfPiped();
  } else if (summary === undefined || summary === null) {
    summary = readStdinIfPiped();
  }
  summary = String(summary ?? "").trim();

  const errorText = opts.error ? String(opts.error).trim() : "";
  const permissionText = opts.permission ? String(opts.permission).trim() : "";

  const cfg = loadConfig({ config: opts.config, env });
  if (!cfg.secret) {
    const out = {
      ok: false,
      error: `webhookSecret is not configured in ${cfg.path} (run "grok-agents init" first)`,
    };
    if (asJson) stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    else stderr.write(`grok-agents notify: ${out.error}\n`);
    return 1;
  }

  const dedupeKey = `notify:${agent}:${event}:${sessionId}:${permissionText || summary.slice(0, 80)}`;
  if (!opts["no-dedupe"] && !opts.noDedupe) {
    const claim = claimDedupe(dedupeKey, {
      windowMs: Number(env.GROKBOT_DEDUPE_WINDOW_MS) || 30_000,
      env,
    });
    if (!claim) {
      const out = {
        ok: true,
        deduped: true,
        agent,
        event,
        sessionId,
      };
      if (asJson) stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      else stdout.write(`notify skipped (deduped within window): ${agent} ${event}\n`);
      return 0;
    }
  }

  const payload = buildNormalizedPayload({
    backend: agent,
    agent,
    protocol: "notify",
    event,
    sessionId,
    projectDir,
    title: title || `${agent}: ${event}`,
    summary: summary || permissionText || errorText || `${agent} emitted ${event}`,
    error: errorText || undefined,
    permission: permissionText ? { message: permissionText } : undefined,
  });

  const res = await sendWebhook(payload, {
    url: cfg.url,
    secret: cfg.secret,
    attempts: 2,
    fetchImpl: io.fetchImpl,
  });

  const out = {
    ok: res.ok,
    status: res.status,
    webhookUrl: maskUrl(cfg.url),
    agent,
    event,
    sessionId,
    error: res.error || undefined,
  };
  if (asJson) {
    stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else if (res.ok) {
    stdout.write(`notify delivered (HTTP ${res.status}) -> ${out.webhookUrl}\n`);
  } else {
    stderr.write(`grok-agents notify: failed (${res.error})\n`);
  }
  return res.ok ? 0 : 1;
}
