#!/usr/bin/env node
// grok-acp — universal ACP (Agent Client Protocol) CLI for grokbot-agents.
import { dispatchAcpTask } from "../adapters/acp/dispatch.mjs";
import { VERSION, listRegisteredAgents, loadConfig, maskUrl } from "../src/core/config.mjs";
import { runInit } from "../src/core/init.mjs";
import { sendTestWebhook } from "../src/core/webhook.mjs";

const USAGE = `grok-acp ${VERSION} — Grok Bot <-> any local ACP (Agent Client Protocol) agent

Usage:
  grok-acp dispatch (--agent <name> | --cmd "<command>") --dir <path> --prompt <text|@file|-> [options]
  grok-acp reply    (--agent <name> | --cmd "<command>") --session-id <id> --dir <path> --prompt <text|@file|-> [options]
  grok-acp status   [--config <path>] [--json]
  grok-acp init     [--webhook-url <url>] [--webhook-secret-stdin] [--config <path>] [--no-test] [--json]
  grok-acp test-webhook [--config <path>] [--json]

Options (dispatch / reply):
  --agent <name>             Registered agent name from config.json (see "grok-agents agents list")
  --cmd "<command>"          Ad-hoc ACP command to spawn over stdio (e.g. "opencode acp")
  --dir <path>               Project working directory (default: cwd)
  --prompt <text|@file|->    Task prompt string, @path/to/file, or - for stdin
  --session-id <id>          Existing ACP session ID (required for reply)
  --title <text>             Human-readable task title for webhook callbacks
  --permission-mode <mode>   Auto-response after firing permission_required webhook:
                             cancel (default, safest), allow-once, reject-once
  --wait                     Run in foreground and return final summary JSON
  --dry-run                  Validate inputs and print planned command without spawning
  --config <path>            Custom config.json path
  --json                     Output machine-readable JSON
`;

const BOOLEAN_FLAGS = new Set([
  "--help",
  "--json",
  "--dry-run",
  "--wait",
  "--no-test",
  "--webhook-secret-stdin",
]);

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        opts[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (BOOLEAN_FLAGS.has(arg)) {
        opts[arg.slice(2)] = true;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          opts[arg.slice(2)] = true;
        } else {
          opts[arg.slice(2)] = next;
          i++;
        }
      }
    } else {
      opts._.push(arg);
    }
  }
  return opts;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") {
    process.stdout.write(`grok-acp ${VERSION}\n`);
    return 0;
  }

  const cmd = argv[0];
  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(USAGE);
    return 0;
  }
  const opts = parseArgs(rest);

  if (cmd === "init") {
    return runInit(opts, { cliName: "grok-acp", backend: "acp" });
  }

  if (cmd === "status") {
    const cfg = loadConfig({ config: opts.config });
    const { agents } = listRegisteredAgents({ config: opts.config });
    const status = {
      ok: true,
      version: VERSION,
      protocol: "acp",
      configPath: cfg.path,
      configExists: cfg.fileExists,
      webhookUrl: maskUrl(cfg.url),
      secretConfigured: Boolean(cfg.secret),
      registeredAgents: agents,
    };
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return 0;
  }

  if (cmd === "test-webhook") {
    const cfg = loadConfig({ config: opts.config });
    if (!cfg.secret) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: `webhookSecret is not configured in ${cfg.path}` }, null, 2)}\n`,
      );
      return 1;
    }
    const res = await sendTestWebhook(
      { backend: "acp", title: "grok-acp test-webhook" },
      { url: cfg.url, secret: cfg.secret },
    );
    process.stdout.write(
      `${JSON.stringify({ ...res, webhookUrl: maskUrl(cfg.url) }, null, 2)}\n`,
    );
    return res.ok ? 0 : 1;
  }

  if (cmd === "dispatch" || cmd === "reply") {
    if (cmd === "reply" && !opts["session-id"] && !opts.sessionId) {
      process.stderr.write("grok-acp reply: --session-id is required\n");
      return 2;
    }
    try {
      const result = await dispatchAcpTask(opts);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.ok ? 0 : 1;
    } catch (err) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: err?.message ?? String(err) }, null, 2)}\n`,
      );
      return 1;
    }
  }

  process.stderr.write(`grok-acp: unknown command "${cmd}"\n\n${USAGE}`);
  return 2;
}

main()
  .then((code) => process.exit(typeof code === "number" ? code : 0))
  .catch((err) => {
    process.stderr.write(`grok-acp: ${err?.message ?? String(err)}\n`);
    process.exit(1);
  });
