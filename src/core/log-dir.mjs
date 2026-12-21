// Log directory + dispatch log filename helpers shared by backends.
//
// Defaults (under $XDG_STATE_HOME or ~/.local/state):
//   claude-code -> grokbot-agents/claude-code/logs/
//   opencode    -> grokbot-opencode-bridge/logs/   (legacy, unchanged)
//   (default)   -> grokbot-agents/logs/
// $GROKBOT_LOG_DIR overrides every backend default; an explicit
// --log-dir argument overrides $GROKBOT_LOG_DIR.
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function stateHome(env = process.env) {
  return env.XDG_STATE_HOME || join(homedir(), ".local", "state");
}

export function defaultLogDir(backendOrOptions, maybeEnv) {
  let backend;
  let env = maybeEnv || process.env;
  if (backendOrOptions && typeof backendOrOptions === "object") {
    backend = backendOrOptions.backend;
    env = backendOrOptions.env || env;
  } else {
    backend = backendOrOptions;
  }
  if (env.GROKBOT_LOG_DIR) return env.GROKBOT_LOG_DIR;
  const base = stateHome(env);
  if (backend === "claude-code" || backend === "claude") {
    return join(base, "grokbot-agents", "claude-code", "logs");
  }
  if (backend === "opencode") {
    return join(base, "grokbot-opencode-bridge", "logs");
  }
  return join(base, "grokbot-agents", "logs");
}

export const logDirForBackend = defaultLogDir;
export const getLogDir = defaultLogDir;

export function resolveLogDir(explicit, backend, env = process.env) {
  if (explicit) return resolve(String(explicit));
  return defaultLogDir(backend, env);
}

export const resolveDispatchLogDir = resolveLogDir;

export function slugify(text, max = 48) {
  const slug = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max);
  return slug || "dispatch";
}

export function timestampForFile(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

export function makeLogFileName(title, backend, date = new Date()) {
  const suffix =
    backend === "claude-code" || backend === "claude" ? "-claude" : "";
  return `${timestampForFile(date)}-${slugify(title)}${suffix}.log`;
}

export function makeLogFilePath(logDir, title, backend, date = new Date()) {
  return join(logDir, makeLogFileName(title, backend, date));
}

export const logFilePathFor = makeLogFilePath;
