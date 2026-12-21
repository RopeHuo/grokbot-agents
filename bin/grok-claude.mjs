#!/usr/bin/env node
// grok-claude — Grok Bot <-> Claude Code dispatch helper.
//
// Subcommands (mirrors grok-opencode UX; JSON on stdout):
//   dispatch --dir <path> --title <title> --prompt <text | @file>
//            [--model <model>] [--permission-mode <mode>] [--max-turns <n>]
//            [--log-dir <path>] [--dry-run]
//     Launch `claude -p ... --output-format stream-json --verbose`
//     detached, stream output to a log file, print dispatch JSON.
//   status [--dir <path>] [--settings <path>]
//     Report claude binary/version, hook installation state, and
//     shared webhook config state (secret itself is never printed).
//   install-hooks [--settings <path>] [--dry-run] [--uninstall]
//     Merge/remove grokbot-agents hooks in ~/.claude/settings.json.
//   test-webhook [--dir <path>] [--config <path>]
//     POST a normalized test ping to the configured Grok Bot webhook.
//
// Config is the shared grokbot-agents config (see src/core/config.mjs):
// $GROKBOT_CONFIG > ~/.config/grokbot-agents/config.json >
// ~/.config/grokbot-opencode-bridge/config.json (legacy fallback).
// Run `grok-agents init` (or `grok-claude init`) once to configure URL + secret.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { dispatchClaude, resolveClaudeBin } from "../adapters/claude-code/dispatch.mjs";
import {
  defaultSettingsPath,
  installHooks,
} from "../adapters/claude-code/install-hooks.mjs";
import {
  VERSION,
  loadConfig,
  maskUrl,
  validateWebhookUrl,
} from "../src/core/config.mjs";
import { resolveLogDir } from "../src/core/log-dir.mjs";
import { runInit } from "../src/core/init.mjs";
import { sendTestWebhook } from "../src/core/webhook.mjs";

const USAGE = `grok-claude ${VERSION} — Grok Bot <-> Claude Code bridge CLI

Usage:
  grok-claude init [--webhook-url <url>] [--webhook-secret-stdin] [--config <path>] [--no-test] [--json]
  grok-claude dispatch --dir <path> --title <title> --prompt <text | @file> [options]
  grok-claude status [--dir <path>] [--settings <path>]
  grok-claude install-hooks [--settings <path>] [--dry-run] [--uninstall]
  grok-claude test-webhook [--dir <path>] [--config <path>]

Dispatch options:
  --dir <path>             Project directory to run Claude Code in (required)
  --title <title>          Short title used in logs
  --prompt <text>          Prompt text, or "@<file>" to read it from a file (required)
  --model <model>          Claude model (passed to claude --model)
  --permission-mode <mode> Permission mode (passed to claude --permission-mode)
  --max-turns <n>          Max agentic turns (passed to claude --max-turns)
  --log-dir <path>         Log directory (default: ~/.local/state/grokbot-agents/claude-code/logs)
  --dry-run                Print the planned launch as JSON without spawning

Status / hooks / test options:
  --settings <path>        Claude settings.json path (default ~/.claude/settings.json)
  --uninstall              install-hooks: remove grokbot-agents hook entries
  --config <path>          Shared config.json path
  --dir <path>             Project directory for status / test-webhook payload

Environment:
  GROKBOT_CONFIG           Path to config.json (default ~/.config/grokbot-agents/config.json, legacy fallback ~/.config/grokbot-opencode-bridge/config.json)
  GROKBOT_WEBHOOK_URL      Override webhook URL
  GROKBOT_WEBHOOK_SECRET   Webhook secret (never stored in this repo)
  GROKBOT_CLAUDE_BIN       claude binary path (default /opt/homebrew/bin/claude, ~/.local/bin/claude, else PATH)
  GROKBOT_LOG_DIR          Default log directory for dispatch
  GROKBOT_DEDUPE_DIR       Cross-process dedupe state directory
`;

const BOOLEAN_FLAGS = new Set([
  "--dry-run",
  "--uninstall",
  "--help",
  "--json",
  "--no-test",
  "--webhook-secret-stdin",
]);

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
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

function resolveDir(rawDir) {
  const dir = resolve(rawDir || process.cwd());
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    return { dir, error: `directory does not exist: ${dir}` };
  }
  if (!stat.isDirectory()) return { dir, error: `not a directory: ${dir}` };
  return { dir };
}

async function cmdInit(opts) {
  const bin = resolveClaudeBin();
  const claude = probeClaude(bin);
  const settingsPath =
    typeof opts.settings === "string" && opts.settings
      ? resolve(opts.settings)
      : defaultSettingsPath();
  return runInit(opts, {
    cliName: "grok-claude",
    backend: "claude-code",
    claude: { ...claude, hooksInstalled: hooksInstalledIn(settingsPath) },
  });
}

async function cmdDispatch(opts) {
  const result = await dispatchClaude(opts);
  printJson(result);
  return result.ok ? 0 : 1;
}

function probeClaude(bin) {
  let version = null;
  let found = false;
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
  return { bin, found, version, path: bin, claudeBin: bin };
}

function hooksInstalledIn(settingsPath) {
  try {
    if (!existsSync(settingsPath)) return false;
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
    return JSON.stringify(parsed ?? {}).replace(/\\/g, "/").includes(
      "claude-code/hook.mjs",
    );
  } catch {
    return false;
  }
}

function cmdStatus(opts) {
  const bin = resolveClaudeBin();
  const claude = probeClaude(bin);
  const { dir, error: dirError } = resolveDir(opts.dir);
  const config = loadConfig(opts.config);
  const settingsPath =
    typeof opts.settings === "string" && opts.settings
      ? resolve(opts.settings)
      : defaultSettingsPath();
  const result = {
    ok: claude.found && !dirError,
    backend: "claude-code",
    claude,
    claudeBin: bin,
    dir,
    dirError: dirError ?? null,
    config: {
      path: config.path,
      fileExists: config.fileExists,
      webhookUrl: maskUrl(config.url),
      secretConfigured: Boolean(config.secret),
    },
    settingsPath,
    hooksInstalled: hooksInstalledIn(settingsPath),
    logDir: resolveLogDir(opts["log-dir"], "claude-code"),
  };
  printJson(result);
  return result.ok ? 0 : 1;
}

function cmdInstallHooks(opts) {
  const result = installHooks({
    settings: typeof opts.settings === "string" ? opts.settings : undefined,
    dryRun: Boolean(opts["dry-run"]),
    uninstall: Boolean(opts.uninstall),
  });
  const { settings: _settings, ...printable } = result;
  printJson({ backend: "claude-code", ...printable });
  return result.ok ? 0 : 1;
}

async function cmdTestWebhook(opts) {
  const config = loadConfig(opts.config);
  if (config.error) {
    printJson({ ok: false, backend: "claude-code", error: config.error, configPath: config.path });
    return 1;
  }
  if (!config.secret) {
    printJson({
      ok: false,
      backend: "claude-code",
      error:
        "webhook secret is not configured: run \"grok-agents init\" (or \"grok-claude init\"), set GROKBOT_WEBHOOK_SECRET, or paste it into config.json as \"webhookSecret\"",
      configPath: config.path,
      hint: "Run `grok-agents init` (or `grok-claude init`) once to configure the shared grokbot-agents webhook (URL + secret), or paste the Webhook Secret from your Grok Bot routine panel into ~/.config/grokbot-agents/config.json (legacy ~/.config/grokbot-opencode-bridge/config.json is also honored).",
    });
    return 1;
  }
  const urlCheck = validateWebhookUrl(config.url);
  if (!urlCheck.ok) {
    printJson({ ok: false, backend: "claude-code", error: urlCheck.error, configPath: config.path });
    return 1;
  }
  const { dir } = resolveDir(opts.dir);
  const res = await sendTestWebhook(
    {
      backend: "claude-code",
      projectDir: dir,
      title: "grok-claude test-webhook",
      summary: "test ping from grok-claude test-webhook",
    },
    { url: urlCheck.url, secret: config.secret },
  );
  if (res.status === null || res.skipped) {
    printJson({
      ok: false,
      backend: "claude-code",
      error: res.error,
      url: maskUrl(urlCheck.url),
      configPath: config.path,
    });
    return 1;
  }
  printJson({
    ok: res.ok,
    backend: "claude-code",
    status: res.status,
    url: maskUrl(urlCheck.url),
    configPath: config.path,
    secretConfigured: true,
    response: res.response,
  });
  return res.ok ? 0 : 1;
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const opts = parseArgs(argv.slice(1));

  if (
    !command ||
    command === "--help" ||
    command === "-h" ||
    command === "help" ||
    opts.help ||
    argv.includes("-h")
  ) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (command === "--version" || command === "-v" || command === "version") {
    process.stdout.write(`grok-claude ${VERSION}\n`);
    return 0;
  }

  switch (command) {
    case "init":
      return cmdInit(opts);
    case "dispatch":
      return cmdDispatch(opts);
    case "status":
      return cmdStatus(opts);
    case "install-hooks":
      return cmdInstallHooks(opts);
    case "test-webhook":
      return cmdTestWebhook(opts);
    default:
      process.stderr.write(
        `grok-claude: unknown command "${command}"\n\n${USAGE}`,
      );
      return 2;
  }
}

main()
  .then((code) => {
    process.exit(typeof code === "number" ? code : 0);
  })
  .catch((err) => {
    printJson({ ok: false, backend: "claude-code", error: err?.message ?? String(err) });
    process.exit(1);
  });
