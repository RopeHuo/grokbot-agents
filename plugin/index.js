// grokbot-opencode-bridge — OpenCode v2 server plugin.
//
// Listens (non-blocking) for session terminal / permission events in the
// OpenCode background service and POSTs a JSON webhook to Grok Bot so the
// routine wakes up automatically when a dispatched task finishes, errors,
// or waits on a permission prompt.
//
// Event mapping (verified against the live OpenCode v2.6.5 OpenAPI schema
// and the installed @warp-dot-dev/opencode-warp 0.2.0 plugin):
//   session.execution.succeeded   -> completed
//   session.execution.failed      -> error
//   session.execution.interrupted -> error
//   session.idle                  -> completed (only when no terminal event
//                                    was seen recently for that session)
//   permission.asked              -> permission_required
// Legacy V1 names (session.error / permission.updated) are also handled
// when the plugin is loaded through the V1 `server()` entrypoint.
//
// Duplicate delivery (fixed in v0.2.0): OpenCode instantiates this global
// plugin once per loaded workspace directory, so one terminal event can be
// delivered to several instances in the same service process. Each sender
// (1) resolves the session's true directory from session metadata
// (`location.directory`, which already includes any `subpath`) instead of
// trusting the instance's own ctx directory, (2) drops the event when that
// authoritative directory is unrelated to its workspace, and (3) claims the
// notification through a cross-instance dedupe guard (shared globalThis Map
// plus atomic `wx` state files) so exactly one webhook is sent per event.
//
// Configuration (first match wins):
//   url:    GROKBOT_WEBHOOK_URL env > plugin options.webhookUrl
//           > ~/.config/grokbot-agents/config.json (or legacy grokbot-opencode-bridge) "webhookUrl"
//           > embedded placeholder — replace <your-webhook-id> with your own
//             Grok Bot routine URL; the placeholder never reaches a routine
//   secret: GROKBOT_WEBHOOK_SECRET env > plugin options.webhookSecret
//           > config file "webhookSecret"
// If no secret is configured the plugin stays silent (never POSTs without
// auth) and never throws: every failure path is swallowed after logging.
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PLUGIN_ID = "grokbot-opencode-bridge";
const PLUGIN_VERSION = "0.5.2";
const DEFAULT_WEBHOOK_URL =
  "https://api2.cursor.sh/automations/webhook/<your-webhook-id>";
const LOG_TAG = "[grokbot-opencode-bridge]";
const REQUEST_TIMEOUT_MS = 10_000;
const LOOKUP_TIMEOUT_MS = 3_000;
// execution.succeeded/failed and session.idle usually arrive together for
// the same turn; suppress the idle duplicate inside this window.
const DEDUPE_WINDOW_MS = 120_000;
// Cross-instance guard: same event id redelivered to sibling plugin
// instances is claimed for this long; the sessionId+mapped-event fallback
// (used when envelopes carry no event id) uses the shorter window below.
const SESSION_EVENT_DEDUPE_WINDOW_MS = 30_000;
const MAX_TRACKED_SESSIONS = 500;
const MAX_DEDUPE_ENTRIES = 5_000;

const EVENT_TYPES = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
  "session.error",
  "permission.asked",
  "permission.updated",
];

function logInfo(message) {
  try {
    console.log(`${LOG_TAG} ${message}`);
  } catch {
    // ignore
  }
}

function logWarn(message) {
  try {
    console.warn(`${LOG_TAG} ${message}`);
  } catch {
    // ignore
  }
}

function truncate(text, max) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

function errorMessage(err) {
  if (err instanceof Error) return err.message;
  return String(err ?? "unknown error");
}

function configFilePath() {
  if (process.env.GROKBOT_CONFIG) return process.env.GROKBOT_CONFIG;
  const configHome =
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const fresh = join(configHome, "grokbot-agents", "config.json");
  if (existsSync(fresh)) return fresh;
  const legacy = join(configHome, "grokbot-opencode-bridge", "config.json");
  if (existsSync(legacy)) return legacy;
  return fresh;
}

function loadFileConfig() {
  try {
    const parsed = JSON.parse(readFileSync(configFilePath(), "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // Missing/unreadable config is expected on first run: fall through.
  }
  return {};
}

function resolveConfig(options) {
  const opts =
    options && typeof options === "object" && !Array.isArray(options)
      ? options
      : {};
  const file = loadFileConfig();
  const url =
    process.env.GROKBOT_WEBHOOK_URL ||
    opts.webhookUrl ||
    file.webhookUrl ||
    DEFAULT_WEBHOOK_URL;
  const secret =
    process.env.GROKBOT_WEBHOOK_SECRET ||
    opts.webhookSecret ||
    file.webhookSecret ||
    "";
  return { url: String(url), secret: String(secret) };
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof timer.unref === "function") timer.unref();
  return controller.signal;
}

async function withTimeout(promise, ms, fallback) {
  if (!promise || typeof promise.then !== "function") return fallback;
  let timer;
  try {
    const guarded = Promise.resolve(promise).catch(() => fallback);
    return await Promise.race([
      guarded,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function postWebhook(payload, config) {
  if (!config.secret) return false; // never POST without auth configured
  const body = JSON.stringify(payload);
  let lastError = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(config.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.secret}`,
        },
        body,
        signal: timeoutSignal(REQUEST_TIMEOUT_MS),
      });
      if (res.ok) return true;
      lastError = `HTTP ${res.status}`;
      // 4xx (except 429) will not heal on retry; stop early.
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        break;
      }
    } catch (err) {
      lastError = errorMessage(err);
    }
    if (attempt === 1) {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
  }
  logWarn(
    `webhook POST failed for event=${payload.event} sessionId=${payload.sessionId}: ${truncate(lastError, 200)}`,
  );
  return false;
}

function notify(payload, options) {
  // Fire-and-forget: this promise must never reject into OpenCode.
  void (async () => {
    try {
      const config = resolveConfig(options);
      await postWebhook(payload, config);
    } catch (err) {
      logWarn(`webhook notify failed: ${truncate(errorMessage(err), 200)}`);
    }
  })().catch(() => {});
}

function remember(map, key, value) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_TRACKED_SESSIONS) {
    map.delete(map.keys().next().value);
  }
}

function createState() {
  return {
    terminalAt: new Map(), // sessionID -> timestamp of last terminal event
    idleNotifiedAt: new Map(), // sessionID -> timestamp of last idle notify
    permissionSeen: new Set(), // permission request IDs already notified
    titles: new Map(), // sessionID -> title cache
    sessionDirs: new Map(), // sessionID -> authoritative directory cache
  };
}

// --- directory resolution -------------------------------------------------
// The instance's own ctx directory is only a fallback: with several
// workspaces loaded, every instance receives every event, so ctx.directory
// is wrong for all but one of them (the earlier live bug). The session's own
// metadata is authoritative.

function normalizeDir(value) {
  const raw = String(value ?? "").replace(/\\/g, "/").trim();
  if (!raw) return "";
  let normalized = raw;
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function isSameOrWithin(child, parent) {
  const c = normalizeDir(child);
  const p = normalizeDir(parent);
  if (!c || !p) return false;
  if (c === p) return true;
  return c.startsWith(p === "/" ? "/" : `${p}/`);
}

function isUnrelatedDir(a, b) {
  return Boolean(
    normalizeDir(a) &&
      normalizeDir(b) &&
      !isSameOrWithin(a, b) &&
      !isSameOrWithin(b, a),
  );
}

function ctxDirectory(ctx) {
  return normalizeDir(
    ctx?.location?.directory || ctx?.directory || ctx?.cwd || "",
  );
}

function appendSubpath(base, subpath) {
  const b = normalizeDir(base);
  const s = normalizeDir(subpath).replace(/^\//, "");
  if (!b) return s;
  if (!s) return b;
  if (b === s || b.endsWith(`/${s}`)) return b;
  return `${b}/${s}`;
}

function firstStringDir(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return normalizeDir(candidate);
    }
  }
  return "";
}

// Session.Info shape (verified against live OpenCode v2.6.5):
//   { location: { directory }, subpath?, projectID, ... }
// `location.directory` already includes `subpath` (project root + subpath),
// so it is used as-is. The project-directory + subpath join is only a
// fallback for shapes that expose the project root instead.
function extractSessionDirectory(info) {
  if (!info || typeof info !== "object") return "";
  const locationDir = firstStringDir([
    info.location?.directory,
    typeof info.location === "string" ? info.location : undefined,
  ]);
  if (locationDir) return locationDir;
  const direct = firstStringDir([
    info.directory,
    info.projectDir,
    info.cwd,
    info.workingDirectory,
    info.workDir,
    info.workdir,
    info.session?.location?.directory,
    info.session?.directory,
  ]);
  if (direct) return direct;
  const projectDir = firstStringDir([
    info.location?.project?.directory,
    info.project?.directory,
    info.projectDirectory,
  ]);
  if (projectDir) return appendSubpath(projectDir, info.subpath || "");
  return "";
}

// Event-envelope directory: a hint, not an authority. In the live bug the
// subscribe delivery did not reliably carry the session location, so this
// is only a fallback when session metadata is unavailable.
function extractEventDirectory(event, data) {
  return firstStringDir([
    data?.location?.directory,
    typeof data?.location === "string" ? data.location : undefined,
    event?.location?.directory,
    data?.location?.project?.directory,
    event?.location?.project?.directory,
    data?.session?.location?.directory,
    data?.directory,
    data?.projectDir,
    data?.cwd,
    event?.directory,
    event?.projectDir,
  ]);
}

// --- cross-instance dedupe guard ------------------------------------------
// All plugin instances live in one service process (shared globalThis),
// but atomic state files also cover split-process setups. Claim files
// contain only a hashed key + timestamp — never payloads or secrets.

function dedupeDir() {
  if (process.env.GROKBOT_DEDUPE_DIR) return process.env.GROKBOT_DEDUPE_DIR;
  const stateHome =
    process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "grokbot-opencode-bridge", "dedupe");
}

function sharedDedupeMap() {
  const g = globalThis;
  if (!(g.__grokbotOpencodeBridgeDedupe instanceof Map)) {
    g.__grokbotOpencodeBridgeDedupe = new Map();
  }
  return g.__grokbotOpencodeBridgeDedupe;
}

function pruneSharedDedupe(map, now) {
  for (const [key, entry] of map) {
    if (now - entry.ts >= entry.windowMs) map.delete(key);
  }
  while (map.size > MAX_DEDUPE_ENTRIES) {
    map.delete(map.keys().next().value);
  }
}

function sweepDedupeDir(now) {
  try {
    const dir = dedupeDir();
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const path = join(dir, name);
      try {
        if (now - statSync(path).mtimeMs > DEDUPE_WINDOW_MS) unlinkSync(path);
      } catch {
        // Best-effort cleanup only.
      }
    }
  } catch {
    // Directory may not exist yet; creation happens lazily on claim.
  }
}

function claimDedupeFile(key, windowMs, now) {
  // Returns false only on a fresh existing claim; true when claimed here
  // or when storage is unavailable (fail open — the global Map still
  // guards the common single-process case, and losing a notification
  // because dedupe storage broke would be worse than a rare duplicate).
  try {
    const dir = dedupeDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
    const path = join(dir, `${hash}.json`);
    for (let attempt = 0; attempt < 2; attempt++) {
      let fd;
      try {
        fd = openSync(path, "wx", 0o600);
      } catch (err) {
        if (err?.code !== "EEXIST") return true;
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
        // Claim file existence is the lock; content is best-effort.
      }
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      return true;
    }
    return true;
  } catch {
    return true;
  }
}

function dedupeKeys({ eventId, sessionID, mappedEvent, permissionId }) {
  const keys = [];
  const seen = new Set();
  const add = (key, windowMs) => {
    if (key && !seen.has(key)) {
      seen.add(key);
      keys.push({ key, windowMs });
    }
  };
  if (eventId) add(`evt:${eventId}`, DEDUPE_WINDOW_MS);
  if (mappedEvent === "permission_required" && permissionId) {
    // Distinct permission asks for one session must not suppress each other.
    add(
      `${sessionID}|permission_required|${permissionId}`,
      DEDUPE_WINDOW_MS,
    );
  } else if (sessionID && mappedEvent) {
    add(`${sessionID}|${mappedEvent}`, SESSION_EVENT_DEDUPE_WINDOW_MS);
  }
  return keys;
}

function tryClaimNotification(keys) {
  if (!keys || keys.length === 0) return true;
  try {
    const now = Date.now();
    const map = sharedDedupeMap();
    pruneSharedDedupe(map, now);
    // Synchronous check-and-set: atomic within the single JS thread shared
    // by every plugin instance in the service process.
    for (const { key, windowMs } of keys) {
      const seen = map.get(key);
      if (seen && now - seen.ts < seen.windowMs) return false;
    }
    for (const { key, windowMs } of keys) {
      map.set(key, { ts: now, windowMs });
    }
    sweepDedupeDir(now);
    for (const { key, windowMs } of keys) {
      if (!claimDedupeFile(key, windowMs, now)) return false;
    }
    return true;
  } catch {
    return true; // fail open; see claimDedupeFile
  }
}

function shouldDropForWorkspace(authoritativeDir, ctx) {
  // Drop only on confident session metadata: an event whose true directory
  // is unrelated to this instance's workspace belongs to a sibling instance.
  // Nested workspaces (parent/child) both pass and are settled by the
  // cross-instance claim instead.
  const own = ctxDirectory(ctx);
  return Boolean(
    authoritativeDir && own && isUnrelatedDir(authoritativeDir, own),
  );
}

async function lookupSessionInfo(ctx, state, sessionID) {
  const empty = { title: "", directory: "" };
  if (!sessionID) return empty;
  const cachedTitle = state.titles.get(sessionID) || "";
  const cachedDir = state.sessionDirs.get(sessionID) || "";
  if (cachedTitle && cachedDir) return { title: cachedTitle, directory: cachedDir };
  let title = cachedTitle;
  let directory = cachedDir;
  try {
    const sessionApi = ctx?.session;
    if (sessionApi && typeof sessionApi.get === "function") {
      const result = await withTimeout(
        sessionApi.get({ sessionID }),
        LOOKUP_TIMEOUT_MS,
        undefined,
      );
      let info = result?.data ?? result;
      if (!info || typeof info !== "object") {
        // Alternate argument shape, only when the primary returned nothing.
        try {
          const retry = await withTimeout(
            sessionApi.get({ id: sessionID }),
            LOOKUP_TIMEOUT_MS,
            undefined,
          );
          info = retry?.data ?? retry;
        } catch {
          // Keep the empty result.
        }
      }
      if (info && typeof info === "object") {
        if (!title && typeof info.title === "string") title = info.title;
        if (!directory) directory = extractSessionDirectory(info);
      }
    }
  } catch {
    // Fall through with whatever was cached.
  }
  if (title) remember(state.titles, sessionID, title);
  if (directory) remember(state.sessionDirs, sessionID, directory);
  return { title, directory };
}

async function lookupTitle(ctx, state, sessionID) {
  return (await lookupSessionInfo(ctx, state, sessionID)).title;
}

async function lookupSummary(ctx, sessionID) {
  try {
    const sessionApi = ctx?.session;
    if (!sessionApi || typeof sessionApi.context !== "function") return "";
    const result = await withTimeout(
      sessionApi.context({ sessionID }),
      LOOKUP_TIMEOUT_MS,
      undefined,
    );
    const messages = Array.isArray(result)
      ? result
      : result?.messages ?? result?.data?.messages;
    if (!Array.isArray(messages)) return "";
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      const role = message?.role ?? message?.type;
      if (role !== "assistant") continue;
      const parts = message.parts ?? message.content;
      if (!Array.isArray(parts)) continue;
      const text = parts
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join(" ");
      const summary = truncate(text, 300);
      if (summary) return summary;
    }
  } catch {
    // Fall through to generic summary.
  }
  return "";
}

function basePayload(eventName, ctx, data, sessionID, projectDirOverride) {
  const projectDir =
    projectDirOverride ||
    extractEventDirectory(null, data) ||
    ctxDirectory(ctx) ||
    "";
  return {
    event: eventName,
    projectDir: String(projectDir),
    sessionId: sessionID ? String(sessionID) : "",
    sessionTitle: "",
    timestamp: new Date().toISOString(),
    source: PLUGIN_ID,
    pluginVersion: PLUGIN_VERSION,
  };
}

// Shared sender pipeline: resolve authoritative session directory -> drop
// if it is unrelated to this instance's workspace -> claim cross-instance
// dedupe -> build payload with the accurate projectDir -> notify.
async function resolveAndClaim(ctx, data, sessionID, mappedEvent, meta, permissionId) {
  const authoritativeDir = meta?.sessionDirectory || "";
  if (shouldDropForWorkspace(authoritativeDir, ctx)) return null;
  const eventDir = extractEventDirectory(meta?.event ?? null, data);
  const projectDir = authoritativeDir || eventDir || ctxDirectory(ctx);
  const claimed = tryClaimNotification(
    dedupeKeys({
      eventId: meta?.eventId || "",
      sessionID,
      mappedEvent,
      permissionId: permissionId || "",
    }),
  );
  if (!claimed) return null;
  return projectDir;
}

function sendCompleted(ctx, state, options, data, sessionID, fallbackSummary, meta = {}) {
  void (async () => {
    const [info, summary] = await Promise.all([
      lookupSessionInfo(ctx, state, sessionID),
      lookupSummary(ctx, sessionID),
    ]);
    const projectDir = await resolveAndClaim(
      ctx,
      data,
      sessionID,
      "completed",
      { ...meta, sessionDirectory: info.directory },
    );
    if (projectDir === null) return;
    const payload = basePayload("completed", ctx, data, sessionID, projectDir);
    payload.sessionTitle = info.title || "";
    payload.summary = truncate(summary || fallbackSummary, 300);
    notify(payload, options);
  })().catch(() => {});
}

function sendError(ctx, state, options, data, sessionID, errorText, titleHint, meta = {}) {
  void (async () => {
    const info = await lookupSessionInfo(ctx, state, sessionID);
    const projectDir = await resolveAndClaim(
      ctx,
      data,
      sessionID,
      "error",
      { ...meta, sessionDirectory: info.directory },
    );
    if (projectDir === null) return;
    const payload = basePayload("error", ctx, data, sessionID, projectDir);
    payload.sessionTitle = titleHint || info.title || "";
    payload.error = truncate(errorText, 500);
    payload.summary = truncate(errorText, 300);
    notify(payload, options);
  })().catch(() => {});
}

function sendPermission(ctx, state, options, data, sessionID, fields, meta = {}) {
  void (async () => {
    const info = await lookupSessionInfo(ctx, state, sessionID);
    const permissionId = fields.permission?.id || "";
    const projectDir = await resolveAndClaim(
      ctx,
      data,
      sessionID,
      "permission_required",
      { ...meta, sessionDirectory: info.directory },
      permissionId,
    );
    if (projectDir === null) return;
    const payload = basePayload(
      "permission_required",
      ctx,
      data,
      sessionID,
      projectDir,
    );
    payload.sessionTitle = info.title || "";
    payload.summary = truncate(fields.summary, 300);
    payload.permission = fields.permission;
    notify(payload, options);
  })().catch(() => {});
}

/**
 * Handle one public server event (V2 shape: { type, data, location }).
 * V1 events carry their payload under `properties` instead of `data`;
 * both are accepted. This function never throws and never blocks:
 * enrichment and HTTP run in detached promises.
 */
function handleEvent(ctx, state, options, event) {
  try {
    if (!event || typeof event.type !== "string") return;
    const data = event.data ?? event.properties ?? {};
    // V2 events carry location on the envelope; keep it reachable.
    const dataWithLocation = event.location
      ? { ...data, location: event.location }
      : data;
    const sessionID =
      data.sessionID ||
      data.sessionId ||
      data.session?.id ||
      data.session?.sessionID ||
      event.sessionID ||
      "";
    const meta = {
      eventId: typeof event.id === "string" ? event.id : "",
      event,
    };

    switch (event.type) {
      case "session.execution.succeeded": {
        remember(state.terminalAt, sessionID, Date.now());
        sendCompleted(ctx, state, options, dataWithLocation, sessionID, "session completed", meta);
        return;
      }
      case "session.execution.failed": {
        remember(state.terminalAt, sessionID, Date.now());
        const errText =
          data.error?.message ||
          data.error?.type ||
          "session execution failed";
        sendError(ctx, state, options, dataWithLocation, sessionID, errText, undefined, meta);
        return;
      }
      case "session.execution.interrupted": {
        remember(state.terminalAt, sessionID, Date.now());
        const reason = data.reason ? `interrupted: ${data.reason}` : "interrupted";
        sendError(ctx, state, options, dataWithLocation, sessionID, reason, undefined, meta);
        return;
      }
      case "session.idle": {
        const now = Date.now();
        const terminalAt = state.terminalAt.get(sessionID);
        if (terminalAt && now - terminalAt < DEDUPE_WINDOW_MS) return;
        const idleAt = state.idleNotifiedAt.get(sessionID);
        if (idleAt && now - idleAt < DEDUPE_WINDOW_MS) return;
        remember(state.idleNotifiedAt, sessionID, now);
        sendCompleted(ctx, state, options, dataWithLocation, sessionID, "session idle", meta);
        return;
      }
      case "session.error": {
        // Legacy V1 name.
        if (sessionID) remember(state.terminalAt, sessionID, Date.now());
        const errText =
          data.error?.message ||
          (typeof data.error === "string" ? data.error : "") ||
          "session error";
        sendError(ctx, state, options, dataWithLocation, sessionID, errText, undefined, meta);
        return;
      }
      case "permission.asked": {
        const requestID = data.id || "";
        if (requestID) {
          if (state.permissionSeen.has(requestID)) return;
          state.permissionSeen.add(requestID);
          if (state.permissionSeen.size > MAX_TRACKED_SESSIONS) {
            state.permissionSeen.delete(state.permissionSeen.values().next().value);
          }
        }
        const resources = Array.isArray(data.resources) ? data.resources : [];
        const summary = truncate(
          data.message ||
            `permission required: ${data.action ?? "unknown"}` +
              (resources.length ? ` (${resources.join(", ")})` : ""),
          300,
        );
        sendPermission(ctx, state, options, dataWithLocation, sessionID, {
          summary,
          permission: {
            id: requestID,
            action: data.action ?? "",
            resources,
            message: data.message ?? "",
          },
        }, meta);
        return;
      }
      case "permission.updated": {
        // Legacy V1 name; only notify while the request is pending.
        const status = data.status;
        if (status && status !== "pending") return;
        const requestID = data.id || "";
        if (requestID) {
          if (state.permissionSeen.has(requestID)) return;
          state.permissionSeen.add(requestID);
        }
        const action = data.permission || data.type || data.action || "unknown";
        const resources = Array.isArray(data.patterns)
          ? data.patterns
          : Array.isArray(data.resources)
            ? data.resources
            : [];
        sendPermission(ctx, state, options, dataWithLocation, sessionID, {
          summary: truncate(`permission required: ${action}`, 300),
          permission: {
            id: requestID,
            action: String(action),
            resources,
            message: "",
          },
        }, meta);
        return;
      }
      default:
        return;
    }
  } catch (err) {
    logWarn(`event handling failed: ${truncate(errorMessage(err), 200)}`);
  }
}

async function runSubscription(ctx, state, options, controller, useTypes) {
  const subscribeOptions = useTypes
    ? { types: EVENT_TYPES, signal: controller.signal }
    : { signal: controller.signal };
  const stream = ctx.event.subscribe(subscribeOptions);
  for await (const event of stream) {
    if (controller.signal.aborted) break;
    handleEvent(ctx, state, options, event);
  }
}

async function registerPushFallback(ctx, state, options) {
  // Used only when ctx.event.subscribe is unavailable: observe OpenCode's
  // own notifications (turn / permission / form) and mirror them.
  await ctx.experimental.push.hook("send", (event) => {
    try {
      const sessionID = event?.sessionID ?? "";
      const data = { location: { directory: event?.directory ?? "" } };
      if (event?.type === "turn") {
        const outcome = event.data?.outcome;
        const text = event.body || event.data?.text || "";
        if (outcome === "succeeded") {
          remember(state.terminalAt, sessionID, Date.now());
          if (!tryClaimNotification(dedupeKeys({ sessionID, mappedEvent: "completed" }))) return;
          const payload = basePayload("completed", ctx, data, sessionID);
          payload.sessionTitle = event.title || "";
          payload.summary = truncate(text || "session completed", 300);
          notify(payload, options);
        } else if (outcome === "failed") {
          remember(state.terminalAt, sessionID, Date.now());
          if (!tryClaimNotification(dedupeKeys({ sessionID, mappedEvent: "error" }))) return;
          const payload = basePayload("error", ctx, data, sessionID);
          payload.sessionTitle = event.title || "";
          payload.error = truncate(text || "session execution failed", 500);
          payload.summary = truncate(text || "session execution failed", 300);
          notify(payload, options);
        }
      } else if (event?.type === "permission" || event?.type === "form") {
        if (!tryClaimNotification(dedupeKeys({ sessionID, mappedEvent: "permission_required" }))) return;
        const payload = basePayload("permission_required", ctx, data, sessionID);
        payload.sessionTitle = event.title || "";
        payload.summary = truncate(event.body || "input required", 300);
        notify(payload, options);
      }
    } catch {
      // Observation only: never disturb OpenCode's notification flow.
    }
  });
}

function setup(ctx) {
  const state = createState();
  const options = ctx?.options;
  const controller = new AbortController();

  if (ctx?.event && typeof ctx.event.subscribe === "function") {
    void (async () => {
      try {
        await runSubscription(ctx, state, options, controller, true);
      } catch (err) {
        if (controller.signal.aborted) return;
        logWarn(
          `typed event subscription failed (${truncate(errorMessage(err), 160)}); retrying unfiltered`,
        );
        try {
          await runSubscription(ctx, state, options, controller, false);
        } catch (retryErr) {
          if (!controller.signal.aborted) {
            logWarn(
              `event subscription failed: ${truncate(errorMessage(retryErr), 200)}`,
            );
          }
        }
      }
    })().catch(() => {});
  } else if (ctx?.experimental?.push?.hook) {
    void registerPushFallback(ctx, state, options).catch((err) => {
      logWarn(
        `push hook registration failed: ${truncate(errorMessage(err), 200)}`,
      );
    });
  } else {
    logWarn("no event subscription API found on plugin context; plugin inactive");
  }

  logInfo(`loaded (id=${PLUGIN_ID}, version=${PLUGIN_VERSION})`);
  return () => {
    controller.abort();
  };
}

// Minimal V1-shaped context shim so the shared handler can be reused when
// OpenCode loads this package through the legacy `server()` entrypoint.
function v1ContextShim(input) {
  return {
    location: { directory: input?.directory ?? "" },
    directory: input?.directory ?? "",
    session: {
      get: async ({ sessionID }) => {
        try {
          const client = input?.client;
          if (client?.session?.get) {
            const result = await client.session.get({
              path: { id: sessionID },
            });
            return result?.data ?? result;
          }
        } catch {
          // ignore
        }
        return undefined;
      },
      context: async () => undefined,
    },
  };
}

const definition = {
  id: PLUGIN_ID,
  setup,
  // V1 compatibility: OpenCode 1.x calls server() and feeds raw events.
  async server(input, options) {
    const state = createState();
    const ctx = v1ContextShim(input);
    const opts = options ?? input?.options;
    return {
      event: async ({ event }) => {
        handleEvent(ctx, state, opts, event);
      },
    };
  },
};

export default definition;
export { definition as GrokbotOpenCodeBridgePlugin };
