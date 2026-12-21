// grok-claude hook handler — Claude Code native Hooks bridge.
//
// Registered by install-hooks.mjs for the Stop, Notification, and
// SubagentStop events in ~/.claude/settings.json. Claude Code pipes a
// JSON object on stdin ({ session_id, cwd, hook_event_name, message /
// transcript_path / stop_hook_active, ... }); this handler maps:
//
//   Stop         -> completed          (summary from the transcript's
//                                       last assistant message, safely)
//   Notification -> permission_required (permission / idle prompts)
//   SubagentStop -> ignored            (subagent turns are not the
//                                       dispatched task finishing)
//
// Hard rule: this process must NEVER disturb Claude Code. Every path
// is wrapped — invalid stdin, a missing webhook secret, an unreadable
// transcript, or an unreachable webhook all resolve silently and the
// process always exits 0 with no stdout output.
//
// Dedupe: an atomic cross-process claim (src/core/dedupe.mjs) keyed by
// backend + session + mapped event (+ message for permission prompts)
// suppresses exact redeliveries within the window.
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { VERSION, loadConfig } from "../../src/core/config.mjs";
import { claimDedupe } from "../../src/core/dedupe.mjs";
import {
  buildNormalizedPayload,
  sendWebhook,
  truncate,
} from "../../src/core/webhook.mjs";

export const BACKEND = "claude-code";
export const DEDUPE_WINDOW_MS = 60_000;
export const IGNORED_NOTIFICATION_TYPES = [
  "auth_success",
  "elicitation_dialog",
  "elicitation_complete",
  "elicitation_response",
];

export function readStdinText() {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () =>
      resolvePromise(Buffer.concat(chunks).toString("utf8")),
    );
    process.stdin.on("error", rejectPromise);
  });
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block) =>
        block &&
        typeof block === "object" &&
        (block.type === "text" || block.type === "input_text") &&
        typeof block.text === "string",
    )
    .map((block) => block.text)
    .join(" ");
}

function entryText(entry) {
  if (!entry || typeof entry !== "object") return "";
  const candidates = [
    entry.message?.content,
    entry.message?.text,
    entry.content,
    entry.text,
    entry.summary,
  ];
  for (const candidate of candidates) {
    const text = textFromContent(candidate);
    if (text.trim()) return text;
  }
  return "";
}

function isAssistantEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  const role =
    entry.role ?? entry.type ?? entry.message?.role ?? entry.message?.type;
  return role === "assistant";
}

/**
 * Extract a concise summary from a Claude Code transcript (JSONL).
 * Best-effort: any missing/unreadable/unparseable file yields "".
 */
export function extractTranscriptSummary(transcriptPath, max = 300) {
  try {
    if (!transcriptPath || !existsSync(transcriptPath)) return "";
    const raw = readFileSync(transcriptPath, "utf8");
    if (!raw.trim()) return "";
    const lines = raw.replace(/\r\n/g, "\n").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isAssistantEntry(entry)) continue;
      const summary = truncate(entryText(entry), max);
      if (summary) return summary;
    }
    // Fallback: a single JSON document with messages[] / text-ish fields.
    try {
      const doc = JSON.parse(raw);
      const messages = Array.isArray(doc)
        ? doc
        : Array.isArray(doc?.messages)
          ? doc.messages
          : null;
      if (messages) {
        for (let i = messages.length - 1; i >= 0; i--) {
          if (!isAssistantEntry(messages[i])) continue;
          const summary = truncate(entryText(messages[i]), max);
          if (summary) return summary;
        }
      }
      const direct = truncate(
        doc?.summary ?? textFromContent(doc?.content) ?? doc?.text ?? "",
        max,
      );
      if (direct) return direct;
    } catch {
      // Not a single JSON document either; fall through to "".
    }
    return "";
  } catch {
    return "";
  }
}

export function extractSummary(input = {}) {
  const hookEvent = input.hook_event_name || input.hookEventName || "";
  if (typeof input.summary === "string" && input.summary.trim()) {
    return truncate(input.summary, 300);
  }
  if (hookEvent === "Notification") {
    const message = truncate(input.message ?? "", 300);
    return message || "Claude Code needs attention (permission or input required)";
  }
  // Stop (and anything else): last assistant transcript text, else generic.
  const fromTranscript = extractTranscriptSummary(
    input.transcript_path || input.transcriptPath || "",
  );
  if (fromTranscript) return fromTranscript;
  return "Claude Code session completed";
}

/**
 * Map one Claude Code hook stdin payload to a normalized webhook
 * description, or null when the event should not notify.
 */
export function isTruthyEnv(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function shouldNotifySession(env = process.env) {
  const effectiveEnv = env || process.env;
  return (
    isTruthyEnv(effectiveEnv.GROKBOT_DISPATCHED) ||
    isTruthyEnv(effectiveEnv.GROKBOT_CLAUDE_HOOK_ALL)
  );
}

export function mapHookEvent(input, env = process.env) {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return null;
    }
    const hookEventName = String(
      input.hook_event_name || input.hookEventName || input.event || "",
    );
    const sessionId = String(
      input.session_id || input.sessionId || input.sessionID || "",
    );
    const projectDir = String(
      input.cwd || input.projectDir || input.project_dir || "",
    );
    const title = String(
      input.title ||
        input.sessionTitle ||
        input.session_title ||
        (env && env.GROKBOT_DISPATCH_TITLE) ||
        (projectDir ? basename(projectDir.replace(/\/+$/, "")) : "") ||
        "Claude Code session",
    );
    const base = {
      backend: BACKEND,
      sessionId,
      projectDir,
      title,
      hookEventName,
    };

    if (hookEventName === "Stop") {
      return {
        ...base,
        event: "completed",
        summary: extractSummary(input),
      };
    }

    if (hookEventName === "Notification") {
      const notificationType = String(
        input.notification_type || input.notificationType || "",
      );
      if (
        notificationType &&
        notificationType !== "permission_prompt" &&
        notificationType !== "idle_prompt"
      ) {
        return null;
      }
      const message = truncate(input.message ?? "", 500);
      return {
        ...base,
        event: "permission_required",
        summary:
          truncate(input.message ?? "", 300) ||
          "Claude Code needs attention (permission or input required)",
        permission: {
          id: sessionId,
          action: notificationType || "permission",
          resources: [],
          message,
        },
      };
    }

    // SubagentStop and everything else: not a task-completion signal.
    return null;
  } catch {
    return null;
  }
}

export const mapClaudeHookEvent = mapHookEvent;

/**
 * Handle one hook payload: map -> dedupe -> normalized webhook POST.
 * Never throws; resolves a result object describing what happened.
 */
export async function handleHook(input, options = {}) {
  try {
    const effectiveEnv = options.env || process.env;
    if (!shouldNotifySession(effectiveEnv)) {
      return { ok: false, skipped: true, reason: "non-dispatched session" };
    }
    const mapped = mapHookEvent(input, effectiveEnv);
    if (!mapped) {
      return { ok: false, skipped: true, reason: "ignored hook event" };
    }

    const dedupeKey =
      mapped.event === "permission_required"
        ? `claude-code:${mapped.sessionId || mapped.projectDir}:permission_required:${mapped.summary}`
        : `claude-code:${
            mapped.sessionId || mapped.projectDir
          }:${mapped.event}`;
    const claimed = claimDedupe(dedupeKey, {
      windowMs: options.windowMs ?? DEDUPE_WINDOW_MS,
      env: options.env || process.env,
      dedupeDir: options.dedupeDir,
    });
    if (!claimed) {
      return {
        ok: false,
        skipped: true,
        reason: "duplicate",
        event: mapped.event,
        backend: BACKEND,
        sessionId: mapped.sessionId,
      };
    }

    const payload = buildNormalizedPayload({
      ...mapped,
      version: VERSION,
    });

    const config =
      options.config ||
      loadConfig(options.configPath ?? options.configFilePath, {
        env: options.env || process.env,
        pluginOptions: options.pluginOptions,
      });

    const result = await sendWebhook(payload, {
      url: config.url,
      secret: config.secret,
      timeoutMs: options.timeoutMs ?? 5_000,
      attempts: 1,
      fetchImpl: options.fetchImpl,
    });
    return {
      ...result,
      event: mapped.event,
      backend: BACKEND,
      sessionId: mapped.sessionId,
      payload,
    };
  } catch (err) {
    // Silent by contract: hooks must never surface an error.
    return {
      ok: false,
      skipped: true,
      error: err?.message ?? String(err),
    };
  }
}

export const handleClaudeHook = handleHook;
export const handleHookEvent = handleHook;

export async function main() {
  try {
    const raw = await readStdinText();
    if (!raw.trim()) return 0;
    let input;
    try {
      input = JSON.parse(raw);
    } catch {
      return 0;
    }
    await handleHook(input);
  } catch {
    // Silent by contract: never exit non-zero, never throw.
  }
  return 0;
}

function isMainModule() {
  try {
    if (!process.argv[1]) return false;
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // Exit code stays 0 no matter what happened above.
  await main().catch(() => 0);
}
