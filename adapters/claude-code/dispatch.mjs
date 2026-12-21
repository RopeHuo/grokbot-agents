// grok-claude dispatch — async detached launcher for Claude Code.
//
// Spawns `claude -p <prompt> --output-format stream-json --verbose`
// (plus optional --model / --permission-mode / --max-turns) detached
// with stdout+stderr streamed to a log file, then immediately returns
// the dispatch JSON. The Stop/Notification hooks installed by
// install-hooks.mjs deliver the completion webhook later; this
// launcher itself never waits for Claude to finish and never blocks
// the Grok Bot turn.
//
// Usable as a script (`node dispatch.mjs dispatch --dir ...`) and as a
// library (`dispatchClaude(opts)`), which is how bin/grok-claude.mjs
// drives it. Validation failures resolve to { ok: false, error }
// instead of throwing so the CLI can print single-JSON output.
import { spawn } from "node:child_process";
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
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VERSION } from "../../src/core/config.mjs";
import { makeLogFilePath, resolveLogDir } from "../../src/core/log-dir.mjs";

export const BACKEND = "claude-code";
export { VERSION };

const USAGE = `grok-claude dispatch ${VERSION}

Usage:
  grok-claude dispatch --dir <path> --title <title> --prompt <text | @file> [options]

Options:
  --dir <path>             Project directory to run Claude Code in (required)
  --title <title>          Short title used in logs (default: grokbot dispatch <dir> <time>)
  --prompt <text>          Prompt text, or "@<file>" to read it from a file (required)
  --model <model>          Claude model (passed to claude --model)
  --permission-mode <mode> Permission mode (passed to claude --permission-mode)
  --max-turns <n>          Max agentic turns (passed to claude --max-turns)
  --log-dir <path>         Log directory (default: ~/.local/state/grokbot-agents/claude-code/logs)
  --dry-run                Print the planned launch as JSON without spawning

Environment:
  GROKBOT_CLAUDE_BIN       claude binary path (default: /opt/homebrew/bin/claude, ~/.local/bin/claude, /usr/local/bin/claude, else PATH)
  GROKBOT_LOG_DIR          Default log directory for dispatch
`;

function optValue(opts, ...keys) {
  for (const key of keys) {
    if (opts && opts[key] !== undefined) return opts[key];
  }
  return undefined;
}

export function resolveClaudeBin(env = process.env) {
  if (env.GROKBOT_CLAUDE_BIN) return env.GROKBOT_CLAUDE_BIN;
  const candidates = [
    "/opt/homebrew/bin/claude",
    join(homedir(), ".local", "bin", "claude"),
    "/usr/local/bin/claude",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "claude";
}

export const claudeBinPath = resolveClaudeBin;
export const getClaudeBin = resolveClaudeBin;

export function buildClaudeArgs(opts = {}) {
  const promptText = String(opts.promptText ?? opts.prompt ?? "");
  const args = ["-p", promptText, "--output-format", "stream-json", "--verbose"];
  const model = optValue(opts, "model");
  if (model) args.push("--model", String(model));
  const permissionMode = optValue(opts, "permissionMode", "permission-mode");
  if (permissionMode) args.push("--permission-mode", String(permissionMode));
  const maxTurns = optValue(opts, "maxTurns", "max-turns");
  if (maxTurns !== undefined && maxTurns !== null && maxTurns !== "") {
    args.push("--max-turns", String(maxTurns));
  }
  return args;
}

export function buildClaudeCommand(opts = {}) {
  const bin = optValue(opts, "claudeBin", "claude-bin", "bin") ||
    resolveClaudeBin(opts.env || process.env);
  return [bin, ...buildClaudeArgs(opts)];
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

export async function dispatchClaude(opts = {}) {
  const env = opts.env || process.env;
  const { dir, error: dirError } = resolveDir(optValue(opts, "dir"));
  if (dirError) return { ok: false, backend: BACKEND, error: dirError, dir };

  const rawPrompt = optValue(opts, "prompt");
  if (typeof rawPrompt !== "string" || rawPrompt === "") {
    return {
      ok: false,
      backend: BACKEND,
      error: "--prompt is required (text or @file)",
      usage:
        "grok-claude dispatch --dir <path> --title <title> --prompt <text | @file>",
      dir,
    };
  }

  let promptText = rawPrompt;
  let promptSource = "inline";
  if (promptText.startsWith("@")) {
    const promptPath = resolve(promptText.slice(1));
    promptSource = promptPath;
    try {
      promptText = readFileSync(promptPath, "utf8");
    } catch (err) {
      return {
        ok: false,
        backend: BACKEND,
        error: `cannot read prompt file ${promptPath}: ${err.message}`,
        dir,
      };
    }
    if (!promptText.trim()) {
      return {
        ok: false,
        backend: BACKEND,
        error: `prompt file is empty: ${promptPath}`,
        dir,
      };
    }
  }

  const rawMaxTurns = optValue(opts, "maxTurns", "max-turns");
  if (
    rawMaxTurns !== undefined &&
    rawMaxTurns !== null &&
    rawMaxTurns !== ""
  ) {
    const parsed = Number(rawMaxTurns);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return {
        ok: false,
        backend: BACKEND,
        error: "--max-turns must be a positive integer",
        dir,
      };
    }
  }

  const titleOpt = optValue(opts, "title");
  const title =
    typeof titleOpt === "string" && titleOpt
      ? titleOpt
      : `grokbot dispatch ${basename(dir)} ${new Date().toISOString()}`;

  const claudeBin =
    optValue(opts, "claudeBin", "claude-bin", "bin") ||
    resolveClaudeBin(env);

  const runArgs = buildClaudeArgs({
    promptText,
    model: optValue(opts, "model"),
    permissionMode: optValue(opts, "permissionMode", "permission-mode"),
    maxTurns: rawMaxTurns,
  });
  // The prompt itself is redacted wherever it would be echoed back;
  // only its size/shape is reported (mirrors grok-opencode dry-run).
  const redactedArgs = runArgs.map((arg) =>
    arg === promptText
      ? `<prompt: ${promptText.length} chars from ${promptSource}>`
      : arg,
  );

  const startedAt = new Date().toISOString();

  if (optValue(opts, "dryRun", "dry-run")) {
    return {
      ok: true,
      dryRun: true,
      backend: BACKEND,
      dir,
      title,
      startedAt,
      claudeBin,
      promptSource,
      command: [claudeBin, ...redactedArgs],
      logFile: null,
      pid: null,
    };
  }

  const logDir = resolveLogDir(
    optValue(opts, "logDir", "log-dir"),
    BACKEND,
    env,
  );
  try {
    mkdirSync(logDir, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      backend: BACKEND,
      error: `cannot create log directory ${logDir}: ${err.message}`,
      dir,
      title,
    };
  }
  const logFile = makeLogFilePath(logDir, title, BACKEND);

  let fd;
  try {
    fd = openSync(logFile, "w", 0o600);
  } catch (err) {
    return {
      ok: false,
      backend: BACKEND,
      error: `cannot open log file ${logFile}: ${err.message}`,
      dir,
      title,
      logFile,
    };
  }

  const header = [
    `# grok-claude dispatch`,
    `# backend: ${BACKEND}`,
    `# startedAt: ${startedAt}`,
    `# dir: ${dir}`,
    `# title: ${title}`,
    `# claudeBin: ${claudeBin}`,
    `# promptSource: ${promptSource}`,
    `# command: ${claudeBin} ${redactedArgs.join(" ")}`,
    ``,
  ].join("\n");
  try {
    writeSync(fd, header);
  } catch {
    // Header is best-effort; child output still goes to the same file.
  }

  const childEnv = {
    ...env,
    GROKBOT_DISPATCHED: "1",
    GROKBOT_DISPATCH_TITLE: title,
  };

  let child;
  try {
    child = spawn(claudeBin, runArgs, {
      cwd: dir,
      detached: true,
      stdio: ["ignore", fd, fd],
      env: childEnv,
    });
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    return {
      ok: false,
      backend: BACKEND,
      error: `failed to launch claude: ${err.message}`,
      dir,
      title,
      logFile,
    };
  }
  try {
    closeSync(fd);
  } catch {
    // ignore
  }

  if (!child.pid) {
    return {
      ok: false,
      backend: BACKEND,
      error: `failed to launch claude (binary: ${claudeBin})`,
      dir,
      title,
      logFile,
    };
  }

  child.on("error", (err) => {
    try {
      const errFd = openSync(logFile, "a");
      writeSync(errFd, `\n# grok-claude: child process error: ${err.message}\n`);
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

  return {
    ok: true,
    backend: BACKEND,
    pid: child.pid,
    dir,
    title,
    logFile,
    startedAt,
    claudeBin,
    promptSource,
  };
}

export const launchClaude = dispatchClaude;
export const runDispatch = dispatchClaude;
export const dispatch = dispatchClaude;
export default dispatchClaude;

const BOOLEAN_FLAGS = new Set(["--dry-run", "--help"]);

export function parseArgs(argv) {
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

export async function main(argv = process.argv.slice(2)) {
  const args = [...argv];
  if (args[0] === "dispatch") args.shift();
  if (
    args.length === 0 ||
    args[0] === "--help" ||
    args[0] === "-h" ||
    args[0] === "help" ||
    args.includes("--help") ||
    args.includes("-h")
  ) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args[0] === "--version" || args[0] === "-v" || args[0] === "version") {
    process.stdout.write(`grok-claude ${VERSION}\n`);
    return 0;
  }
  const result = await dispatchClaude(parseArgs(args));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.ok ? 0 : 1;
}

function isMainModule() {
  try {
    if (!process.argv[1]) return false;
    return (
      import.meta.url ===
      pathToFileURL(resolve(process.argv[1])).href
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main()
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      process.stdout.write(
        `${JSON.stringify({ ok: false, backend: BACKEND, error: err?.message ?? String(err) }, null, 2)}\n`,
      );
      process.exit(1);
    });
}
