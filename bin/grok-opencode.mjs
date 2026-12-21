#!/usr/bin/env node
// grok-opencode — Grok Bot <-> OpenCode dispatch helper.
//
// Subcommands:
//   init [--webhook-url <url>] [--webhook-secret <secret> | --webhook-secret-stdin]
//        [--config <path>] [--no-test] [--json]
//     Interactive (or scripted) setup: check local OpenCode service, write
//     webhookUrl & webhookSecret to config.json (mode 0600), and verify
//     connectivity with a test webhook ping.
//
//   dispatch --dir <path> --title <title> --prompt <text | @file>
//            [--model <provider/model>] [--agent <name>] [--auto]
//            [--log-dir <path>] [--dry-run]
//     Launch `opencode run` detached against the running background
//     service (opencode serve --service), stream output to a log file,
//     and immediately print JSON { ok, pid, dir, title, logFile, ... }.
//
//   status [--dir <path>] [--limit <n>]
//     Report whether the background service is running, its version/pid,
//     recent sessions in --dir (default: cwd), and webhook config state.
//     Exit code 1 when the service is not running (JSON still printed).
//
//   test-webhook [--dir <path>] [--config <path>]
//     POST a test ping to the configured Grok Bot webhook URL.
//
// Config resolution (webhookUrl / webhookSecret), first match wins:
//   url:    GROKBOT_WEBHOOK_URL > config file > embedded default endpoint
//   secret: GROKBOT_WEBHOOK_SECRET > config file
// Config file: $GROKBOT_CONFIG or
//   ~/.config/grokbot-opencode-bridge/config.json (mode 600, see install.sh)
// The secret is never printed.
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  VERSION,
  loadConfig,
  maskUrl,
  validateWebhookUrl,
} from "../src/core/config.mjs";
import { runInit } from "../src/core/init.mjs";

const USAGE = `grok-opencode ${VERSION} — Grok Bot <-> OpenCode bridge CLI

Usage:
  grok-opencode init [options]
  grok-opencode dispatch --dir <path> --title <title> --prompt <text | @file> [options]
  grok-opencode status [--dir <path>] [--limit <n>]
  grok-opencode test-webhook [--dir <path>] [--config <path>]

Init options:
  --webhook-url <url>     Grok Bot routine Webhook URL
  --webhook-secret <sec>  Webhook Secret (prefer --webhook-secret-stdin or interactive prompt)
  --webhook-secret-stdin  Read Webhook Secret from stdin (avoids shell history)
  --config <path>         Target config.json path
  --no-test               Skip the live test-webhook connectivity check
  --json                  Output machine-readable JSON

Dispatch options:
  --dir <path>       Project directory to run OpenCode in (required)
  --title <title>    Session title (default: grokbot dispatch <dir> <time>)
  --prompt <text>    Prompt text, or "@<file>" to read the prompt from a file (required)
  --model <model>    Model in provider/model#variant format
  --agent <agent>    Agent name
  --auto             Auto-approve permissions that are not explicitly denied
  --log-dir <path>   Log directory (default: ~/.local/state/grokbot-opencode-bridge/logs)
  --dry-run          Print the planned launch as JSON without spawning

Environment:
  GROKBOT_WEBHOOK_URL      Override webhook URL
  GROKBOT_WEBHOOK_SECRET   Webhook secret (never stored in this repo)
  GROKBOT_CONFIG           Path to config.json (default ~/.config/grokbot-agents/config.json, legacy fallback ~/.config/grokbot-opencode-bridge/config.json)
  GROKBOT_OPENCODE_BIN     opencode binary path (default /opt/homebrew/bin/opencode, else PATH)
  GROKBOT_LOG_DIR          Default log directory for dispatch
`;

const BOOLEAN_FLAGS = new Set([
  "--dry-run",
  "--auto",
  "--help",
  "--no-test",
  "--json",
  "--webhook-secret-stdin",
]);

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function failJson(value, exitCode = 1) {
  printJson(value);
  process.exit(exitCode);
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

function defaultLogDir() {
  if (process.env.GROKBOT_LOG_DIR) return process.env.GROKBOT_LOG_DIR;
  const stateHome =
    process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "grokbot-opencode-bridge", "logs");
}

function slugify(text, max = 48) {
  const slug = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max);
  return slug || "dispatch";
}

function timestampForFile(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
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

function runOpencode(bin, args, options = {}) {
  return spawnSync(bin, args, {
    encoding: "utf8",
    timeout: options.timeout ?? 15_000,
    cwd: options.cwd,
    env: process.env,
  });
}

function probeService(bin) {
  const serviceResult = runOpencode(bin, ["service", "status"]);
  const serviceOutput = `${serviceResult.stdout ?? ""}${serviceResult.stderr ?? ""}`;
  const urlMatch = serviceOutput.match(/https?:\/\/[^\s]+/);
  const running = serviceResult.status === 0 && Boolean(urlMatch);

  let version = null;
  let pid = null;
  if (running) {
    const infoResult = runOpencode(bin, ["api", "get", "/api/info"]);
    try {
      const info = JSON.parse(infoResult.stdout ?? "{}");
      version = info.version ?? null;
      pid = info.pid ?? null;
    } catch {
      // info is best-effort
    }
  }
  return {
    running,
    url: urlMatch ? urlMatch[0] : null,
    version,
    pid,
    opencodeBin: bin,
  };
}

async function sendTestWebhook(url, secret, dir) {
  const payload = {
    event: "test",
    projectDir: dir,
    sessionId: "test",
    sessionTitle: "grok-opencode test-webhook",
    timestamp: new Date().toISOString(),
    summary: "test ping from grok-opencode test-webhook",
    source: "grokbot-opencode-bridge",
    pluginVersion: VERSION,
  };

  let res;
  try {
    const signal =
      typeof AbortSignal !== "undefined" && AbortSignal.timeout
        ? AbortSignal.timeout(15_000)
        : undefined;
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err) {
    return {
      ok: false,
      status: null,
      error: `webhook request failed: ${err.message}`,
      response: "",
    };
  }

  let responseText = "";
  try {
    responseText = await res.text();
  } catch {
    responseText = "";
  }
  return {
    ok: res.ok,
    status: res.status,
    error: res.ok ? null : `webhook returned HTTP ${res.status}`,
    response: responseText.slice(0, 500),
  };
}

async function cmdInit(opts) {
  const bin = resolveOpenCodeBin();
  const service = probeService(bin);
  const code = await runInit(opts, {
    cliName: "grok-opencode",
    backend: "opencode",
    service,
  });
  process.exit(code);
}

async function cmdDispatch(opts) {
  const { dir, error: dirError } = resolveDir(opts.dir);
  if (dirError) failJson({ ok: false, error: dirError });

  if (typeof opts.prompt !== "string" || opts.prompt === "") {
    failJson({
      ok: false,
      error: "--prompt is required (text or @file)",
      usage: "grok-opencode dispatch --dir <path> --title <title> --prompt <text | @file>",
    });
  }

  let promptText = opts.prompt;
  let promptSource = "inline";
  if (promptText.startsWith("@")) {
    const promptPath = resolve(promptText.slice(1));
    promptSource = promptPath;
    try {
      promptText = readFileSync(promptPath, "utf8");
    } catch (err) {
      failJson({
        ok: false,
        error: `cannot read prompt file ${promptPath}: ${err.message}`,
      });
    }
    if (!promptText.trim()) {
      failJson({ ok: false, error: `prompt file is empty: ${promptPath}` });
    }
  }

  const title =
    typeof opts.title === "string" && opts.title
      ? opts.title
      : `grokbot dispatch ${dirname(dir) === "/" ? dir : dir.split("/").pop()} ${new Date().toISOString()}`;

  const bin = resolveOpenCodeBin();
  const runArgs = ["run", "--title", title];
  if (opts.model) runArgs.push("--model", String(opts.model));
  if (opts.agent) runArgs.push("--agent", String(opts.agent));
  if (opts.auto) runArgs.push("--auto");
  if (promptText.startsWith("-")) runArgs.push("--");
  runArgs.push(promptText);

  const startedAt = new Date().toISOString();

  if (opts["dry-run"]) {
    printJson({
      ok: true,
      dryRun: true,
      dir,
      title,
      startedAt,
      opencodeBin: bin,
      promptSource,
      // The prompt itself is redacted; only its size/shape is reported.
      command: [...runArgs.slice(0, -1), `<prompt: ${promptText.length} chars from ${promptSource}>`],
      logFile: null,
      pid: null,
    });
    return;
  }

  const logDir = opts["log-dir"] ? resolve(String(opts["log-dir"])) : defaultLogDir();
  try {
    mkdirSync(logDir, { recursive: true });
  } catch (err) {
    failJson({ ok: false, error: `cannot create log directory ${logDir}: ${err.message}` });
  }
  const logFile = join(
    logDir,
    `${timestampForFile()}-${slugify(title)}.log`,
  );

  let fd;
  try {
    fd = openSync(logFile, "w", 0o600);
  } catch (err) {
    failJson({ ok: false, error: `cannot open log file ${logFile}: ${err.message}` });
  }

  const header = [
    `# grok-opencode dispatch`,
    `# startedAt: ${startedAt}`,
    `# dir: ${dir}`,
    `# title: ${title}`,
    `# opencodeBin: ${bin}`,
    `# promptSource: ${promptSource}`,
    `# command: ${bin} ${runArgs.slice(0, -1).join(" ")} <prompt: ${promptText.length} chars>`,
    ``,
  ].join("\n");
  try {
    writeSync(fd, header);
  } catch {
    // Header is best-effort; child output still goes to the same file.
  }

  let child;
  try {
    child = spawn(bin, runArgs, {
      cwd: dir,
      detached: true,
      stdio: ["ignore", fd, fd],
      env: process.env,
    });
  } catch (err) {
    try { closeSync(fd); } catch { /* ignore */ }
    failJson({ ok: false, error: `failed to launch opencode: ${err.message}`, logFile });
    return;
  }
  try { closeSync(fd); } catch { /* ignore */ }

  if (!child.pid) {
    failJson({
      ok: false,
      error: `failed to launch opencode (binary: ${bin})`,
      logFile,
    });
    return;
  }

  child.on("error", (err) => {
    try {
      const errFd = openSync(logFile, "a");
      writeSync(errFd, `\n# grok-opencode: child process error: ${err.message}\n`);
      closeSync(errFd);
    } catch {
      // ignore
    }
  });
  child.unref();

  try {
    const metaFd = openSync(logFile, "a");
    writeSync(metaFd, `# pid: ${child.pid}\n`);
    closeSync(metaFd);
  } catch {
    // ignore
  }

  printJson({
    ok: true,
    pid: child.pid,
    dir,
    title,
    logFile,
    startedAt,
    opencodeBin: bin,
    promptSource,
  });
}

function cmdStatus(opts) {
  const bin = resolveOpenCodeBin();
  const { dir, error: dirError } = resolveDir(opts.dir);
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0
    ? Math.floor(Number(opts.limit))
    : 5;

  const service = probeService(bin);

  let sessions = [];
  let sessionsError = null;
  if (!dirError) {
    const listResult = runOpencode(bin, ["session", "list"], { cwd: dir });
    if (listResult.status === 0 && listResult.stdout) {
      sessions = listResult.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [id, ...rest] = line.split("\t");
          const parts = rest.join("\t").split("\t");
          const updatedRaw = parts.length > 1 ? parts[parts.length - 1] : "";
          const title = parts.length > 1 ? parts.slice(0, -1).join("\t") : parts[0] ?? "";
          return { id: id ?? "", title, updatedRaw };
        })
        .slice(0, limit);
    } else if (listResult.stderr) {
      sessionsError = String(listResult.stderr).trim().slice(0, 300);
    }
  }

  const config = loadConfig(opts.config);
  const result = {
    ok: service.running && !dirError,
    service,
    dir,
    dirError: dirError ?? null,
    sessions,
    sessionsError,
    config: {
      path: config.path,
      fileExists: config.fileExists,
      webhookUrl: maskUrl(config.url),
      secretConfigured: Boolean(config.secret),
    },
  };
  printJson(result);
  process.exit(service.running && !dirError ? 0 : 1);
}

async function cmdTestWebhook(opts) {
  const config = loadConfig(opts.config);
  if (config.error) {
    failJson({ ok: false, error: config.error, configPath: config.path });
  }
  if (!config.secret) {
    failJson({
      ok: false,
      error:
        "webhook secret is not configured: run \"grok-opencode init\", set GROKBOT_WEBHOOK_SECRET, or paste it into config.json as \"webhookSecret\"",
      configPath: config.path,
      hint: "Run `grok-opencode init` or paste the Webhook Secret from your Grok Bot routine panel into ~/.config/grokbot-opencode-bridge/config.json.",
    });
  }
  const urlCheck = validateWebhookUrl(config.url);
  if (!urlCheck.ok) {
    failJson({ ok: false, error: urlCheck.error, configPath: config.path });
  }

  const { dir } = resolveDir(opts.dir);
  const res = await sendTestWebhook(urlCheck.url, config.secret, dir);
  if (res.status === null) {
    failJson({
      ok: false,
      error: res.error,
      url: maskUrl(urlCheck.url),
      configPath: config.path,
    });
    return;
  }

  const result = {
    ok: res.ok,
    status: res.status,
    url: maskUrl(urlCheck.url),
    configPath: config.path,
    secretConfigured: true,
    response: res.response,
  };
  printJson(result);
  process.exit(res.ok ? 0 : 1);
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const opts = parseArgs(argv.slice(1));

  if (!command || command === "--help" || command === "-h" || command === "help" || opts.help || argv.includes("-h")) {
    process.stdout.write(USAGE);
    return;
  }
  if (command === "--version" || command === "-v" || command === "version") {
    process.stdout.write(`grok-opencode ${VERSION}\n`);
    return;
  }

  switch (command) {
    case "init":
      await cmdInit(opts);
      return;
    case "dispatch":
      await cmdDispatch(opts);
      return;
    case "status":
      cmdStatus(opts);
      return;
    case "test-webhook":
      await cmdTestWebhook(opts);
      return;
    default:
      process.stderr.write(`grok-opencode: unknown command \"${command}\"\n\n${USAGE}`);
      process.exit(2);
  }
}

main().catch((err) => {
  printJson({ ok: false, error: err?.message ?? String(err) });
  process.exit(1);
});
