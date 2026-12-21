#!/usr/bin/env node
// Detached ACP task runner spawned by `grok-acp dispatch` / `grok-acp reply`.
//
// Reads its job specification from a temporary JSON file (which is unlinked
// immediately after reading so prompts do not linger on disk), runs the ACP
// JSON-RPC session over stdio, streams logs to JSONL, and sends normalized
// webhooks on `permission_required`, `completed`, and `error`.
import { appendFileSync, readFileSync, unlinkSync } from "node:fs";
import { loadConfig } from "../../src/core/config.mjs";
import { claimDedupe } from "../../src/core/dedupe.mjs";
import { buildNormalizedPayload, sendWebhook, truncate } from "../../src/core/webhook.mjs";
import { AcpClient, extractTextFromUpdate, selectPermissionOutcome } from "./client.mjs";

function writeLog(logFile, entry) {
  if (!logFile) return;
  try {
    appendFileSync(
      logFile,
      `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`,
      "utf8",
    );
  } catch {
    // best-effort logging
  }
}

export async function runAcpJob(job) {
  const {
    agentName = "acp",
    command,
    dir,
    prompt,
    title = "",
    sessionId: requestedSessionId = "",
    permissionMode = "cancel",
    configPath,
    logFile,
    requestTimeoutMs = 30_000,
    promptTimeoutMs = 0,
  } = job;

  const cfg = loadConfig({ config: configPath, env: process.env });
  const textChunks = [];
  let activeSessionId = requestedSessionId || "";
  let permissionCount = 0;

  const client = new AcpClient({
    command,
    cwd: dir,
    env: {
      ...process.env,
      GROKBOT_DISPATCHED: "1",
      GROKBOT_PROTOCOL: "acp",
      ...(title ? { GROKBOT_DISPATCH_TITLE: title } : {}),
    },
    requestTimeoutMs,
    promptTimeoutMs,
    permissionMode,
    onLog: (entry) => writeLog(logFile, { kind: "rpc", ...entry }),
    onStderr: (chunk) => writeLog(logFile, { kind: "stderr", text: chunk }),
    onUpdate: (params) => {
      const piece = extractTextFromUpdate(params);
      if (piece) textChunks.push(piece);
    },
    onPermissionRequest: async (params) => {
      permissionCount += 1;
      const toolTitle =
        params?.toolCall?.title ||
        params?.toolCall?.kind ||
        params?.title ||
        "Agent requested permission";
      const optionNames = Array.isArray(params?.options)
        ? params.options.map((o) => o?.name || o?.optionId).filter(Boolean)
        : [];
      const sid = params?.sessionId || activeSessionId || "acp";
      const dedupeKey = `acp:permission:${agentName}:${sid}:${permissionCount}:${toolTitle}`;
      const claim = claimDedupe(dedupeKey, { env: process.env });
      if (claim && cfg.secret) {
        const summary = optionNames.length
          ? `${toolTitle} (options: ${optionNames.join(", ")}; auto-response: ${permissionMode})`
          : `${toolTitle} (auto-response: ${permissionMode})`;
        const payload = buildNormalizedPayload({
          backend: agentName,
          agent: agentName,
          protocol: "acp",
          event: "permission_required",
          sessionId: sid,
          projectDir: dir,
          title: title || `${agentName} permission required`,
          summary,
          permission: {
            title: String(toolTitle),
            toolCallId: params?.toolCall?.toolCallId || undefined,
            options: optionNames,
            autoResponse: permissionMode,
          },
        });
        await sendWebhook(payload, { url: cfg.url, secret: cfg.secret, attempts: 2 });
      }
      return selectPermissionOutcome(params, permissionMode);
    },
  });

  try {
    const initRes = await client.initialize();
    writeLog(logFile, { kind: "initialized", agentInfo: initRes?.agentInfo || null });

    if (requestedSessionId) {
      await client.loadSession(requestedSessionId, dir, []);
      activeSessionId = requestedSessionId;
    } else {
      const sessionRes = await client.newSession(dir, []);
      activeSessionId = String(sessionRes?.sessionId || `acp_${Date.now().toString(36)}`);
    }

    const promptRes = await client.prompt(activeSessionId, prompt);
    const stopReason = promptRes?.stopReason || "end_turn";
    const summaryText = truncate(textChunks.join("").trim(), 300) || `Completed (${stopReason})`;

    writeLog(logFile, {
      kind: "completed",
      sessionId: activeSessionId,
      stopReason,
      summary: summaryText,
    });

    if (cfg.secret) {
      const payload = buildNormalizedPayload({
        backend: agentName,
        agent: agentName,
        protocol: "acp",
        event: "completed",
        sessionId: activeSessionId,
        projectDir: dir,
        title: title || `${agentName} task`,
        summary: summaryText,
      });
      await sendWebhook(payload, { url: cfg.url, secret: cfg.secret, attempts: 2 });
    }

    await client.close();
    return {
      ok: true,
      agent: agentName,
      protocol: "acp",
      sessionId: activeSessionId,
      stopReason,
      summary: summaryText,
      permissionCount,
    };
  } catch (err) {
    const message = err?.message ?? String(err);
    writeLog(logFile, { kind: "error", sessionId: activeSessionId, error: message });
    if (cfg.secret) {
      const payload = buildNormalizedPayload({
        backend: agentName,
        agent: agentName,
        protocol: "acp",
        event: "error",
        sessionId: activeSessionId || "acp",
        projectDir: dir,
        title: title || `${agentName} task`,
        summary: `ACP task failed: ${message}`,
        error: message,
      });
      await sendWebhook(payload, { url: cfg.url, secret: cfg.secret, attempts: 2 });
    }
    await client.close().catch(() => {});
    return {
      ok: false,
      agent: agentName,
      protocol: "acp",
      sessionId: activeSessionId,
      error: message,
    };
  }
}

async function main() {
  const jobFile = process.argv[2];
  if (!jobFile) {
    process.stderr.write("runner.mjs: missing job file path\n");
    process.exit(2);
  }
  const raw = readFileSync(jobFile, "utf8");
  try {
    unlinkSync(jobFile);
  } catch {
    // ignore cleanup error
  }
  const job = JSON.parse(raw);
  const result = await runAcpJob(job);
  process.exit(result.ok ? 0 : 1);
}

const isEntrypoint =
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`runner.mjs: ${err?.message ?? String(err)}\n`);
    process.exit(1);
  });
}
