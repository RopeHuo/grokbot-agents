#!/usr/bin/env node
// grok-agents — unified multi-agent entrypoint (v0.4.0+).
//
// Routing:
//   grok-agents init [options]                      -> shared webhook setup (OpenCode + Claude Code)
//   grok-agents opencode <command> [args...]        -> bin/grok-opencode.mjs
//   grok-agents claude <command> [args...]          -> bin/grok-claude.mjs
//   grok-agents claude-code <command> [args...]     -> bin/grok-claude.mjs
//   grok-agents --backend opencode <command> ...    -> bin/grok-opencode.mjs
//   grok-agents --backend claude-code <command> ... -> bin/grok-claude.mjs
//   grok-agents --backend=claude dispatch ...       -> bin/grok-claude.mjs
//
// The child CLI inherits stdio (its JSON/text output and exit code are
// passed through unchanged). `grok-agents init`, `--help`, and `--version`
// are handled here; everything after a backend delegates.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveClaudeBin } from "../adapters/claude-code/dispatch.mjs";
import { defaultSettingsPath } from "../adapters/claude-code/install-hooks.mjs";
import { VERSION } from "../src/core/config.mjs";
import { runInit } from "../src/core/init.mjs";

const USAGE = `grok-agents ${VERSION} — Grok Bot <-> local coding agents (unified CLI)

Usage:
  grok-agents init [--webhook-url <url>] [--webhook-secret-stdin] [--config <path>] [--no-test] [--json]
  grok-agents <opencode|claude> <command> [args...]
  grok-agents --backend <opencode|claude-code> <command> [args...]

Top-level commands:
  init         Configure shared webhook URL & secret (for OpenCode + Claude Code) and verify connectivity

Backends:
  opencode     OpenCode (grok-opencode): init, dispatch, status, test-webhook
  claude       Claude Code (grok-claude): init, dispatch, status, install-hooks, test-webhook
  claude-code  Alias for claude

Examples:
  grok-agents init
  grok-agents opencode dispatch --dir ~/proj --title "Fix bug" --prompt @task.md
  grok-agents claude dispatch --dir ~/proj --title "Fix bug" --prompt @task.md
  grok-agents --backend claude-code status
  grok-agents --backend opencode test-webhook

Run "grok-agents <backend> --help" for backend-specific options.
`;

const INIT_USAGE = `grok-agents init ${VERSION} — Shared webhook setup (OpenCode + Claude Code)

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

const BACKEND_ALIASES = new Map([
  ["opencode", "opencode"],
  ["claude", "claude-code"],
  ["claude-code", "claude-code"],
]);

const INIT_BOOLEAN_FLAGS = new Set([
  "--help",
  "--json",
  "--no-test",
  "--webhook-secret-stdin",
]);

function normalizeBackend(raw) {
  return BACKEND_ALIASES.get(String(raw ?? "").trim().toLowerCase()) || null;
}

function backendScript(backend) {
  const dir = dirname(fileURLToPath(import.meta.url));
  return join(
    dir,
    backend === "opencode" ? "grok-opencode.mjs" : "grok-claude.mjs",
  );
}

function parseInitArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        opts[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (INIT_BOOLEAN_FLAGS.has(arg)) {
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

  if (argv[0] === "init") {
    const rest = argv.slice(1);
    if (rest.includes("--help") || rest.includes("-h")) {
      process.stdout.write(INIT_USAGE);
      return 0;
    }
    const opts = parseInitArgs(rest);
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
        `grok-agents: unknown backend "${rawBackend}" (expected opencode or claude-code)\n\n${USAGE}`,
      );
      return 2;
    }
  } else if (BACKEND_ALIASES.has(String(argv[0]).toLowerCase())) {
    rawBackend = argv[0];
    backend = normalizeBackend(argv[0]);
    rest = argv.slice(1);
  } else {
    process.stderr.write(
      `grok-agents: unknown backend "${argv[0]}" (expected opencode or claude)\n\n${USAGE}`,
    );
    return 2;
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
