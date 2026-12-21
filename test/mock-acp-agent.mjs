#!/usr/bin/env node
// Minimal ACP (Agent Client Protocol, JSON-RPC 2.0 over stdio) mock agent for tests.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextServerReqId = 1000;
const pendingServerReqs = new Map();
const loadedSessions = new Set();

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendRequestToClient(method, params) {
  const id = nextServerReqId++;
  return new Promise((resolve) => {
    pendingServerReqs.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response from client to our server request (e.g. session/request_permission)
  if (Object.prototype.hasOwnProperty.call(msg, "id") && !msg.method) {
    const resolve = pendingServerReqs.get(msg.id);
    if (resolve) {
      pendingServerReqs.delete(msg.id);
      resolve(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "mock-acp-agent", version: "1.0.0" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sessionId = "ses_acp_new_001";
    loadedSessions.add(sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }

  if (msg.method === "session/load") {
    const sessionId = msg.params?.sessionId || "ses_acp_loaded";
    loadedSessions.add(sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }

  if (msg.method === "session/prompt") {
    const sessionId = msg.params?.sessionId || "ses_acp_unknown";
    const text = (msg.params?.prompt || []).map((p) => p.text || "").join(" ");

    if (text.includes("TRIGGER_PERMISSION")) {
      const permRes = await sendRequestToClient("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId: "tc_rm_1",
          title: "Run shell command: rm -rf dist",
          kind: "execute",
        },
        options: [
          { optionId: "opt_allow", name: "Allow once", kind: "allow_once" },
          { optionId: "opt_reject", name: "Reject once", kind: "reject_once" },
        ],
      });
      const outcomeLabel =
        permRes?.outcome?.outcome === "selected"
          ? `selected:${permRes.outcome.optionId}`
          : permRes?.outcome?.outcome || "cancelled";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `Permission outcome: ${outcomeLabel}` },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `ACP handled (${sessionId}): ${text}` },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }

  send({
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: `Unknown method: ${msg.method}` },
  });
});
