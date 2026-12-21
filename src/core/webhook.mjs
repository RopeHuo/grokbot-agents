// Normalized Grok Bot webhook sender shared by all backends.
//
// Normalized payload schema (v0.4.0+):
//   {
//     source: "grokbot-agents",
//     backend: "opencode" | "claude-code",
//     event, sessionId, projectDir, title, summary, version,
//     timestamp, sessionTitle (legacy alias of title),
//     pluginVersion (legacy alias of version)
//   }
//
// Sends `Authorization: Bearer <secret>` and NEVER throws: a missing
// secret, an unreachable server, or any fetch failure resolves to
// `{ ok: false, ... }` instead of rejecting. When no secret is
// configured nothing is sent at all (never POST without auth).
import { VERSION, loadConfig } from "./config.mjs";

export const WEBHOOK_SOURCE = "grokbot-agents";
export const SOURCE = WEBHOOK_SOURCE;
export const DEFAULT_TIMEOUT_MS = 10_000;

export function truncate(text, max = 300) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

export function timeoutSignal(ms) {
  if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof timer.unref === "function") timer.unref();
  return controller.signal;
}

export function buildNormalizedPayload(input = {}) {
  const title = truncate(
    input.title ?? input.sessionTitle ?? input.session_title ?? "",
    300,
  );
  const version = String(input.version ?? input.pluginVersion ?? VERSION);
  const payload = {
    source: WEBHOOK_SOURCE,
    backend: String(input.backend ?? "opencode"),
    event: String(input.event ?? ""),
    sessionId: String(
      input.sessionId ?? input.sessionID ?? input.session_id ?? "",
    ),
    projectDir: String(input.projectDir ?? input.cwd ?? ""),
    title,
    sessionTitle: title,
    summary: truncate(input.summary ?? input.message ?? "", 300),
    timestamp: input.timestamp ?? new Date().toISOString(),
    version,
    pluginVersion: version,
  };
  if (input.error) payload.error = truncate(input.error, 500);
  if (input.permission && typeof input.permission === "object") {
    payload.permission = input.permission;
  }
  if (input.protocol) payload.protocol = String(input.protocol);
  if (input.agent) payload.agent = String(input.agent);
  const hookEventName =
    input.hookEventName ?? input.hook_event_name ?? input.hookEvent;
  if (hookEventName) payload.hookEventName = String(hookEventName);
  return payload;
}

export const buildPayload = buildNormalizedPayload;
export const normalizePayload = buildNormalizedPayload;
export const buildWebhookPayload = buildNormalizedPayload;

function resolveSenderConfig(input, config) {
  const merged = {
    ...(config && typeof config === "object" ? config : {}),
  };
  if (merged.url === undefined && input && typeof input === "object") {
    if (input.webhookUrl) merged.url = input.webhookUrl;
    else if (input.url) merged.url = input.url;
  }
  if (merged.secret === undefined && input && typeof input === "object") {
    if (input.webhookSecret) merged.secret = input.webhookSecret;
    else if (input.secret) merged.secret = input.secret;
  }
  if (merged.url === undefined || merged.secret === undefined) {
    const loaded = loadConfig({
      config: merged.config ?? merged.configPath ?? merged.path,
      env: merged.env,
      pluginOptions: merged.pluginOptions,
    });
    if (merged.url === undefined) merged.url = loaded.url;
    if (merged.secret === undefined) merged.secret = loaded.secret;
  }
  return merged;
}

/**
 * POST a normalized payload. `input` may be a full normalized payload
 * (see buildNormalizedPayload) or a partial payload; it is normalized
 * here unless it already carries `source: "grokbot-agents"`.
 * `config` may carry { url, secret, timeoutMs, attempts, fetchImpl, env }.
 * Never throws.
 */
export async function sendWebhook(input = {}, config = {}) {
  try {
    const cfg = resolveSenderConfig(input, config);
    const secret = String(cfg.secret ?? "");
    const url = String(cfg.url ?? "");
    if (!secret) {
      return {
        ok: false,
        skipped: true,
        status: null,
        error: "webhook secret is not configured; skipping webhook POST",
        response: "",
      };
    }
    if (!url) {
      return {
        ok: false,
        skipped: true,
        status: null,
        error: "webhook URL is not configured; skipping webhook POST",
        response: "",
      };
    }

    const alreadyNormalized = input && input.source === WEBHOOK_SOURCE;
    const payload = alreadyNormalized
      ? input
      : buildNormalizedPayload(input && typeof input === "object" ? input : {});
    const body = JSON.stringify(payload);

    const fetchImpl =
      cfg.fetchImpl || cfg.fetch || globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      return {
        ok: false,
        status: null,
        error: "no fetch implementation available (Node >= 18 required)",
        response: "",
      };
    }

    const timeoutMs =
      Number(cfg.timeoutMs ?? cfg.timeout) > 0
        ? Number(cfg.timeoutMs ?? cfg.timeout)
        : DEFAULT_TIMEOUT_MS;
    let attempts = Number(cfg.attempts ?? input?.attempts ?? 1);
    if (!Number.isFinite(attempts) || attempts < 1) attempts = 1;
    attempts = Math.min(Math.floor(attempts), 3);

    let lastError = "";
    let lastStatus = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${secret}`,
          },
          body,
          signal: timeoutSignal(timeoutMs),
        });
        let responseText = "";
        try {
          responseText = await res.text();
        } catch {
          responseText = "";
        }
        if (res.ok) {
          return {
            ok: true,
            status: res.status,
            error: null,
            response: responseText.slice(0, 500),
          };
        }
        lastStatus = res.status;
        lastError = `webhook returned HTTP ${res.status}`;
        // 4xx (except 429) will not heal on a quick retry.
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          break;
        }
      } catch (err) {
        lastStatus = null;
        lastError = `webhook request failed: ${err?.message ?? String(err)}`;
      }
      if (attempt < attempts) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
      }
    }
    return {
      ok: false,
      status: lastStatus,
      error: lastError || "webhook request failed",
      response: "",
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      error: `webhook request failed: ${err?.message ?? String(err)}`,
      response: "",
    };
  }
}

export const postWebhook = sendWebhook;
export const sendNormalizedWebhook = sendWebhook;

export async function sendTestWebhook(input = {}, config = {}) {
  const payload = buildNormalizedPayload({
    backend: input.backend ?? "claude-code",
    event: "test",
    sessionId: input.sessionId ?? "test",
    projectDir: input.projectDir ?? input.cwd ?? "",
    title: input.title ?? "grok-agents test-webhook",
    summary: input.summary ?? "test ping from grok-agents test-webhook",
    version: input.version ?? VERSION,
  });
  return sendWebhook(payload, config);
}
