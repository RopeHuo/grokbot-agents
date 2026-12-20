#!/usr/bin/env node
// grok-opencode — Grok Bot <-> OpenCode v2.6.5 dispatch helper (macOS).
//
// Subcommands:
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
import { dirname, join, resolve } from "node:path";

const VERSION = "0.2.0";
const DEFAULT_WEBHOOK_URL =
  "https://api2.cursor.sh/automations/webhook/<your-webhook-id>";

const USAGE = `grok-opencode ${VERSION} — Grok Bot <-> OpenCode v2.6.5 bridge CLI

Usage:
  grok-opencode dispatch --dir <path> --title <title> --prompt <text | @file> [options]
  grok-opencode status [--dir <path>] [--limit <n>]
  grok-opencode test-webhook [--dir <path>] [--config <path>]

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
  GROKBOT_CONFIG           Path to config.json (default ~/.config/grokbot-opencode-bridge/config.json)
  GROKBOT_OPENCODE_BIN     opencode binary path (default /opt/homebrew/bin/opencode, else PATH)
  GROKBOT_LOG_DIR          Default log directory for dispatch
`;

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
      } else if (arg === "--dry-run" || arg === "--auto" || arg === "--help") {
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

function configFilePath(explicit) {
  if (explicit) return resolve(String(explicit));
  if (process.env.GROKBOT_CONFIG) return process.env.GROKBOT_CONFIG;
  const configHome =
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(configHome, "grokbot-opencode-bridge", "config.json");
}

function loadConfig(explicitPath) {
  const path = configFilePath(explicitPath);
  let file = {};
  let fileExists = false;
  try {
    fileExists = existsSync(path);
    if (fileExists) {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      if (parsed && typeof parsed === "object") file = parsed;
    }
  } catch (err) {
    return {
      path,
      fileExists,
      url: process.env.GROKBOT_WEBHOOK_URL || DEFAULT_WEBHOOK_URL,
      secret: process.env.GROKBOT_WEBHOOK_SECRET || "",
      error: `failed to read config ${path}: ${err.message}`,
    };
  }
  return {
    path,
    fileExists,
    url: process.env.GROKBOT_WEBHOOK_URL || file.webhookUrl || DEFAULT_WEBHOOK_URL,
    secret: String(
      process.env.GROKBOT_WEBHOOK_SECRET || file.webhookSecret || "",
    ),
  };
}

function maskUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "(invalid webhookUrl)";
  }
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

function runOpencode(bin, args, options = {}) {
  return spawnSync(bin, args, {
    encoding: "utf8",
    timeout: options.timeout ?? 15_000,
    cwd: options.cwd,
    env: process.env,
  });
}

function cmdStatus(opts) {
  const bin = resolveOpenCodeBin();
  const { dir, error: dirError } = resolveDir(opts.dir);
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0
    ? Math.floor(Number(opts.limit))
    : 5;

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
    ok: running && !dirError,
    service: {
      running,
      url: urlMatch ? urlMatch[0] : null,
      version,
      pid,
      opencodeBin: bin,
    },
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
  process.exit(running && !dirError ? 0 : 1);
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
        "webhook secret is not configured: set GROKBOT_WEBHOOK_SECRET or paste it into config.json as \"webhookSecret\"",
      configPath: config.path,
      hint: "从 Grok Bot routine 面板复制 Webhook Secret，填入 ~/.config/grokbot-opencode-bridge/config.json 后重试",
    });
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(config.url);
    if (!["http:", "https:"].includes(parsedUrl.protocol)) throw new Error("unsupported protocol");
  } catch {
    failJson({ ok: false, error: `invalid webhookUrl: ${config.url}`, configPath: config.path });
  }

  const { dir } = resolveDir(opts.dir);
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
    res = await fetch(config.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.secret}`,
      },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err) {
    failJson({
      ok: false,
      error: `webhook request failed: ${err.message}`,
      url: maskUrl(config.url),
      configPath: config.path,
    });
    return;
  }

  let responseText = "";
  try {
    responseText = await res.text();
  } catch {
    responseText = "";
  }
  const result = {
    ok: res.ok,
    status: res.status,
    url: maskUrl(config.url),
    configPath: config.path,
    secretConfigured: true,
    response: responseText.slice(0, 500),
  };
  printJson(result);
  process.exit(res.ok ? 0 : 1);
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const opts = parseArgs(argv.slice(1));

  if (!command || command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (command === "--version" || command === "-v" || command === "version") {
    process.stdout.write(`grok-opencode ${VERSION}\n`);
    return;
  }

  switch (command) {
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
