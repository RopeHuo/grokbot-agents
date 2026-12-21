#!/usr/bin/env node
// grok-agents — unified multi-agent entrypoint (v0.5.0+).
//
// Top-level commands:
//   grok-agents init [options]                      -> shared webhook setup
//   grok-agents setup-prompt                        -> copy-paste bootstrap prompt for Grok Bot
//   grok-agents notify [options]                    -> wake Grok Bot from any script or custom agent
//   grok-agents agents <list|add|remove> [args...]  -> manage registered custom ACP agents
//
// Backends:
//   grok-agents opencode <command> [args...]        -> bin/grok-opencode.mjs
//   grok-agents claude <command> [args...]          -> bin/grok-claude.mjs
//   grok-agents claude-code <command> [args...]     -> bin/grok-claude.mjs
//   grok-agents acp <command> [args...]             -> bin/grok-acp.mjs
//   grok-agents --backend <opencode|claude-code|acp> <command> ...
//   grok-agents <registered-agent> <dispatch|reply> ... -> bin/grok-acp.mjs --agent <name>
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveClaudeBin } from "../adapters/claude-code/dispatch.mjs";
import { defaultSettingsPath } from "../adapters/claude-code/install-hooks.mjs";
import {
  VERSION,
  listRegisteredAgents,
  registerAgent,
  removeRegisteredAgent,
} from "../src/core/config.mjs";
import { runInit } from "../src/core/init.mjs";
import { NOTIFY_USAGE, runNotify } from "../src/core/notify.mjs";
import { buildSetupPrompt } from "../src/core/setup-prompt.mjs";

const USAGE = `grok-agents ${VERSION} — Connect any local agent to Grok Bot (ACP + OpenCode + Claude Code)

Usage:
  grok-agents init         [--webhook-url <url>] [--webhook-secret-stdin] [--config <path>] [--no-test] [--json]
  grok-agents setup-prompt
  grok-agents notify       [--event <type>] [--agent <name>] [--title <text>] [--summary <text>] [--json]
  grok-agents agents       <list|add|remove> [args...]
  grok-agents <opencode|claude|acp> <command> [args...]
  grok-agents --backend <opencode|claude-code|acp> <command> [args...]

Top-level commands:
  init          Configure shared webhook URL & secret and verify connectivity
  setup-prompt  Print a copy-paste prompt so Grok Bot sets up your Webhook Routine
  notify        Send a normalized webhook from any custom agent or shell script
  agents        Register, list, or remove custom ACP agents in config.json

Backends:
  opencode      OpenCode (grok-opencode): init, dispatch, status, test-webhook
  claude        Claude Code (grok-claude): init, dispatch, status, install-hooks, test-webhook
  claude-code   Alias for claude
  acp           Any ACP (JSON-RPC stdio) agent (grok-acp): dispatch, reply, status, test-webhook

Examples:
  grok-agents setup-prompt
  grok-agents init
  grok-agents agents add my-agent --cmd "opencode acp"
  grok-agents my-agent dispatch --dir ~/proj --title "Fix bug" --prompt "Fix failing tests"
  grok-agents acp reply --agent my-agent --session-id ses_123 --dir ~/proj --prompt "Also add tests"
  grok-agents notify --agent nightly-etl --title "ETL done" --summary "Loaded 14k rows"

Run "grok-agents <backend|command> --help" for specific options.
`;

const INIT_USAGE = `grok-agents init ${VERSION} — Shared webhook setup (OpenCode + Claude Code + ACP)

Usage:
  grok-agents init [options]

Options:
  --webhook-url <url>     Grok Bot routine Webhook URL
  --webhook-secret <sec>  Webhook Secret (prefer --webhook-secret-stdin or interactive prompt)
  --webhook-secret-stdin  Read Webhook Secret from stdin (avoids shell history)
  --config <path>         Target config.json path (default ~/.config/grokbot-agents/config.json)
  --no-test               Skip the live test-webhook connectivity check
  --json                  Output machine-readable JSON
`;

const AGENTS_USAGE = `grok-agents agents ${VERSION} — Manage registered custom ACP agents

Usage:
  grok-agents agents list [--config <path>] [--json]
  grok-agents agents add <name> --cmd "<command>" [--permission-mode <cancel|allow-once|reject-once>] [--description <text>] [--config <path>] [--json]
  grok-agents agents remove <name> [--config <path>] [--json]

Examples:
  grok-agents agents add opencode-acp --cmd "opencode acp"
  grok-agents agents add gemini --cmd "gemini --experimental-acp"
  grok-agents agents list
  grok-agents agents remove gemini
`;

const BACKEND_ALIASES = new Map([
  ["opencode", "opencode"],
  ["claude", "claude-code"],
  ["claude-code", "claude-code"],
  ["acp", "acp"],
]);

const BOOLEAN_FLAGS = new Set([
  "--help",
  "--json",
  "--no-test",
  "--no-dedupe",
  "--webhook-secret-stdin",
]);

function normalizeBackend(raw) {
  return BACKEND_ALIASES.get(String(raw ?? "").trim().toLowerCase()) || null;
}

function backendScript(backend) {
  const dir = dirname(fileURLToPath(import.meta.url));
  if (backend === "opencode") return join(dir, "grok-opencode.mjs");
  if (backend === "claude-code") return join(dir, "grok-claude.mjs");
  return join(dir, "grok-acp.mjs");
}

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

function resolveOpenCodeBin() {
  if (process.env.GROKBOT_OPENCODE_BIN) return process.env.GROKBOT_OPENCODE_BIN;
  for (const candidate of ["/opt/homebrew/bin/opencode", "/usr/local/bin/opencode"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "opencode";
}

function probeOpenCode() {
  const bin = resolveOpenCodeBin();
  const serviceResult = spawnSync(bin, ["service", "status"], {
    encoding: "utf8",
    timeout: 5_000,
    env: process.env,
  });
  const output = `${serviceResult.stdout ?? ""}${serviceResult.stderr ?? ""}`;
  const urlMatch = output.match(/https?:\/\/[^\s]+/);
  const running = !serviceResult.error && serviceResult.status === 0 && Boolean(urlMatch);
  let version = null;
  let pid = null;
  if (running) {
    const infoResult = spawnSync(bin, ["api", "get", "/api/info"], {
      encoding: "utf8",
      timeout: 5_000,
      env: process.env,
    });
    try {
      const info = JSON.parse(infoResult.stdout ?? "{}");
      version = info.version ?? null;
      pid = info.pid ?? null;
    } catch {
      // best-effort
    }
  }
  return { running, url: urlMatch ? urlMatch[0] : null, version, pid, opencodeBin: bin };
}

function probeClaude(settingsPath) {
  const bin = resolveClaudeBin();
  let found = false;
  let version = null;
  try {
    const result = spawnSync(bin, ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      env: process.env,
    });
    found = !result.error && typeof result.status === "number";
    const text = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    version = text ? text.split("\n")[0].trim().slice(0, 200) : null;
  } catch {
    found = false;
  }
  let hooksInstalled = false;
  try {
    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
      hooksInstalled = JSON.stringify(parsed ?? {})
        .replace(/\\/g, "/")
        .includes("claude-code/hook.mjs");
    }
  } catch {
    hooksInstalled = false;
  }
  return { bin, found, version, hooksInstalled };
}

function handleAgentsCommand(rest) {
  if (rest.length === 0 || rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(AGENTS_USAGE);
    return 0;
  }
  const sub = rest[0];
  const opts = parseArgs(rest.slice(1));
  const asJson = Boolean(opts.json);

  if (sub === "list") {
    const { path, agents } = listRegisteredAgents({ config: opts.config });
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ ok: true, configPath: path, agents }, null, 2)}\n`);
      return 0;
    }
    const entries = Object.entries(agents);
    if (entries.length === 0) {
      process.stdout.write(
        `No custom agents registered in ${path}.\nAdd one with: grok-agents agents add <name> --cmd "<command>"\n`,
      );
      return 0;
    }
    for (const [name, spec] of entries) {
      process.stdout.write(`${name} (${spec.protocol}): ${spec.command.join(" ")}\n`);
    }
    return 0;
  }

  if (sub === "add") {
    const name = opts._[0];
    try {
      const res = registerAgent(
        name,
        {
          protocol: opts.protocol || "acp",
          command: opts.cmd || opts.command,
          permissionMode: opts["permission-mode"],
          description: opts.description,
        },
        { config: opts.config },
      );
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ ok: true, ...res }, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Registered agent "${res.name}" (${res.entry.protocol}: ${res.entry.command.join(" ")}) in ${res.path}\n`,
        );
      }
      return 0;
    } catch (err) {
      const msg = err?.message ?? String(err);
      if (asJson) process.stdout.write(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
      else process.stderr.write(`grok-agents agents add: ${msg}\n`);
      return 1;
    }
  }

  if (sub === "remove" || sub === "rm" || sub === "delete") {
    const name = opts._[0];
    if (!name) {
      process.stderr.write("grok-agents agents remove: agent name is required\n");
      return 2;
    }
    const res = removeRegisteredAgent(name, { config: opts.config });
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ ok: true, ...res }, null, 2)}\n`);
    } else if (res.removed) {
      process.stdout.write(`Removed agent "${res.name}" from ${res.path}\n`);
    } else {
      process.stdout.write(`Agent "${res.name}" was not found in ${res.path}\n`);
    }
    return 0;
  }

  process.stderr.write(`grok-agents agents: unknown subcommand "${sub}"\n\n${AGENTS_USAGE}`);
  return 2;
}

async function main() {
  const argv = process.argv.slice(2);

  if (
    argv.length === 0 ||
    argv[0] === "--help" ||
    argv[0] === "-h" ||
    argv[0] === "help"
  ) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") {
    process.stdout.write(`grok-agents ${VERSION}\n`);
    return 0;
  }

  if (argv[0] === "setup-prompt") {
    process.stdout.write(`${buildSetupPrompt()}\n`);
    return 0;
  }

  if (argv[0] === "notify") {
    const rest = argv.slice(1);
    if (rest.includes("--help") || rest.includes("-h")) {
      process.stdout.write(NOTIFY_USAGE);
      return 0;
    }
    return runNotify(parseArgs(rest));
  }

  if (argv[0] === "agents") {
    return handleAgentsCommand(argv.slice(1));
  }

  if (argv[0] === "init") {
    const rest = argv.slice(1);
    if (rest.includes("--help") || rest.includes("-h")) {
      process.stdout.write(INIT_USAGE);
      return 0;
    }
    const opts = parseArgs(rest);
    const settingsPath =
      typeof opts.settings === "string" && opts.settings
        ? resolve(opts.settings)
        : defaultSettingsPath();
    return runInit(opts, {
      cliName: "grok-agents",
      backend: "all",
      service: probeOpenCode(),
      claude: probeClaude(settingsPath),
    });
  }

  let backend = null;
  let rawBackend = null;
  let rest = argv;

  if (argv[0] === "--backend" || argv[0].startsWith("--backend=")) {
    if (argv[0].startsWith("--backend=")) {
      rawBackend = argv[0].slice("--backend=".length);
      rest = argv.slice(1);
    } else {
      rawBackend = argv[1] ?? "";
      rest = argv.slice(2);
    }
    backend = normalizeBackend(rawBackend);
    if (!backend) {
      process.stderr.write(
        `grok-agents: unknown backend "${rawBackend}" (expected opencode, claude-code, or acp)\n\n${USAGE}`,
      );
      return 2;
    }
  } else if (BACKEND_ALIASES.has(String(argv[0]).toLowerCase())) {
    rawBackend = argv[0];
    backend = normalizeBackend(argv[0]);
    rest = argv.slice(1);
  } else {
    // Check if argv[0] matches a registered custom ACP agent in config.json
    const { agents } = listRegisteredAgents();
    if (Object.prototype.hasOwnProperty.call(agents, argv[0])) {
      const agentName = argv[0];
      const subCmd = argv[1] || "dispatch";
      backend = "acp";
      rest = [subCmd, "--agent", agentName, ...argv.slice(2)];
    } else {
      process.stderr.write(
        `grok-agents: unknown backend "${argv[0]}" (expected opencode, claude, acp, or a registered agent name)\n\n${USAGE}`,
      );
      return 2;
    }
  }

  if (rest[0] === "--") rest = rest.slice(1);

  const script = backendScript(backend);
  const result = spawnSync(process.execPath, [script, ...rest], {
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) {
    process.stderr.write(
      `grok-agents: failed to run ${backend} CLI (${script}): ${result.error.message}\n`,
    );
    return 1;
  }
  if (typeof result.status === "number") return result.status;
  return 1;
}

main()
  .then((code) => {
    process.exit(typeof code === "number" ? code : 0);
  })
  .catch((err) => {
    process.stderr.write(`grok-agents: ${err?.message ?? String(err)}\n`);
    process.exit(1);
  });
