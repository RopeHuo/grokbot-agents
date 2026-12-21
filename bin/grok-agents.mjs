#!/usr/bin/env node
// grok-agents — unified multi-agent entrypoint (v0.4.0+).
//
// Routing:
//   grok-agents opencode <command> [args...]        -> bin/grok-opencode.mjs
//   grok-agents claude <command> [args...]          -> bin/grok-claude.mjs
//   grok-agents claude-code <command> [args...]     -> bin/grok-claude.mjs
//   grok-agents --backend opencode <command> ...    -> bin/grok-opencode.mjs
//   grok-agents --backend claude-code <command> ... -> bin/grok-claude.mjs
//   grok-agents --backend=claude dispatch ...       -> bin/grok-claude.mjs
//
// The child CLI inherits stdio (its JSON/text output and exit code are
// passed through unchanged). `grok-agents --help` / `--version` are
// handled here; everything after a backend delegates.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../src/core/config.mjs";

const USAGE = `grok-agents ${VERSION} — Grok Bot <-> local coding agents (unified CLI)

Usage:
  grok-agents <opencode|claude> <command> [args...]
  grok-agents --backend <opencode|claude-code> <command> [args...]

Backends:
  opencode     OpenCode (grok-opencode): init, dispatch, status, test-webhook
  claude       Claude Code (grok-claude): dispatch, status, install-hooks, test-webhook
  claude-code  Alias for claude

Examples:
  grok-agents opencode dispatch --dir ~/proj --title "Fix bug" --prompt @task.md
  grok-agents claude dispatch --dir ~/proj --title "Fix bug" --prompt @task.md
  grok-agents --backend claude-code status
  grok-agents --backend opencode test-webhook

Run "grok-agents <backend> --help" for backend-specific options.
`;

const BACKEND_ALIASES = new Map([
  ["opencode", "opencode"],
  ["claude", "claude-code"],
  ["claude-code", "claude-code"],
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

function main() {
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

process.exit(main());
