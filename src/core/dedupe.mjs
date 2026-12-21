// Atomic cross-process deduplication helper.
//
// The claim is an `wx`-created file named by a SHA-256 hash of the key:
// exactly one process wins creation, others see EEXIST and check the
// stored timestamp against the window. Fail-open: any storage error
// other than a fresh existing claim returns true (claimed), because
// losing a notification due to broken dedupe storage is worse than a
// rare duplicate. Claim files contain only `{ ts, windowMs }`.
import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_DEDUPE_WINDOW_MS = 60_000;

export function dedupeDir(explicitOrOptions, maybeEnv) {
  let explicit;
  let env = maybeEnv || process.env;
  if (typeof explicitOrOptions === "string") {
    explicit = explicitOrOptions;
  } else if (explicitOrOptions && typeof explicitOrOptions === "object") {
    explicit =
      explicitOrOptions.dedupeDir ||
      explicitOrOptions.dir ||
      explicitOrOptions.path;
    env = explicitOrOptions.env || env;
  }
  if (explicit) return explicit;
  if (env.GROKBOT_DEDUPE_DIR) return env.GROKBOT_DEDUPE_DIR;
  const stateHome =
    env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "grokbot-agents", "dedupe");
}

export const dedupeStateDir = dedupeDir;
export const getDedupeDir = dedupeDir;

export function hashDedupeKey(key) {
  return createHash("sha256").update(String(key)).digest("hex").slice(0, 32);
}

export const dedupeHash = hashDedupeKey;

export function dedupeFilePath(key, dirOrOptions) {
  const dir =
    typeof dirOrOptions === "string"
      ? dirOrOptions
      : dedupeDir(dirOrOptions || {});
  return join(dir, `${hashDedupeKey(key)}.json`);
}

function normalizeOptions(options) {
  if (typeof options === "number") return { windowMs: options };
  if (options && typeof options === "object") return options;
  return {};
}

/**
 * Claim `key` for `windowMs`. Returns true when this caller claimed it
 * (first sighting, expired claim, or fail-open storage error) and false
 * only when a fresh claim already exists (a duplicate).
 */
export function claimDedupe(key, options = {}) {
  const opts = normalizeOptions(options);
  const windowMs =
    Number(opts.windowMs ?? opts.ttlMs ?? opts.window) > 0
      ? Number(opts.windowMs ?? opts.ttlMs ?? opts.window)
      : DEFAULT_DEDUPE_WINDOW_MS;
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const dir = dedupeDir(opts);
  const path = join(dir, `${hashDedupeKey(key)}.json`);

  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return true; // fail open
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (err) {
      if (err?.code !== "EEXIST") return true; // fail open
      let ts = 0;
      try {
        ts = Number(JSON.parse(readFileSync(path, "utf8"))?.ts) || 0;
      } catch {
        try {
          ts = statSync(path).mtimeMs;
        } catch {
          ts = 0;
        }
      }
      if (ts && now - ts < windowMs) return false;
      try {
        unlinkSync(path);
      } catch {
        return true;
      }
      continue;
    }
    try {
      writeSync(fd, JSON.stringify({ ts: now, windowMs }));
    } catch {
      // Existence of the claim file is the lock; content is best-effort.
    }
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    return true;
  }
  return true;
}

export const claimDedupeKey = claimDedupe;
export const tryClaimDedupe = claimDedupe;
export const claimNotification = claimDedupe;

/**
 * Claim one or more keys (string, or { key, windowMs } entries).
 * Returns false if any key was already freshly claimed.
 */
export function tryClaimNotification(keys, options = {}) {
  const list = Array.isArray(keys) ? keys : keys ? [keys] : [];
  if (list.length === 0) return true;
  const opts = normalizeOptions(options);
  for (const entry of list) {
    const key = typeof entry === "string" ? entry : entry?.key;
    if (!key) continue;
    const windowMs =
      entry && typeof entry === "object"
        ? entry.windowMs ?? opts.windowMs
        : opts.windowMs;
    if (!claimDedupe(key, { ...opts, windowMs })) return false;
  }
  return true;
}

export function createDedupe(options = {}) {
  const base = normalizeOptions(options);
  return {
    claim(key, opts = {}) {
      return claimDedupe(key, { ...base, ...normalizeOptions(opts) });
    },
    tryClaim(keys, opts = {}) {
      return tryClaimNotification(keys, { ...base, ...normalizeOptions(opts) });
    },
    dir: dedupeDir(base),
  };
}

export const createDedupeGuard = createDedupe;
