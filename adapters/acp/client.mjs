// Zero-dependency ACP (Agent Client Protocol, JSON-RPC 2.0 over stdio) client.
//
// Speaks newline-delimited JSON-RPC 2.0 over a spawned local agent's stdin/stdout:
//   - initialize
//   - session/new  or  session/load (for multi-turn reply)
//   - session/prompt
//   - Handles incoming `session/update` notifications (streaming output & tool calls)
//   - Handles incoming `session/request_permission` server requests (real-time wake-up)
import { spawn } from "node:child_process";
import { VERSION } from "../../src/core/config.mjs";

export function extractTextFromUpdate(params = {}) {
  const update = params?.update && typeof params.update === "object" ? params.update : params;
  if (!update || typeof update !== "object") return "";
  const kind = update.sessionUpdate || update.type || "";
  if (kind === "agent_message_chunk" || kind === "message_chunk" || kind === "text") {
    const content = update.content;
    if (typeof content === "string") return content;
    if (content && typeof content === "object") {
      if (typeof content.text === "string") return content.text;
      if (Array.isArray(content)) {
        return content
          .map((item) => (typeof item?.text === "string" ? item.text : ""))
          .join("");
      }
    }
    if (typeof update.text === "string") return update.text;
  }
  return "";
}

export function selectPermissionOutcome(params = {}, permissionMode = "cancel") {
  const options = Array.isArray(params?.options) ? params.options : [];
  const mode = String(permissionMode || "cancel").trim().toLowerCase();
  if (mode === "allow-once" || mode === "allow_once") {
    const match =
      options.find((o) => o?.kind === "allow_once") ||
      options.find((o) => o?.kind === "allow_always");
    if (match?.optionId) {
      return { outcome: { outcome: "selected", optionId: match.optionId } };
    }
  } else if (mode === "reject-once" || mode === "reject_once") {
    const match =
      options.find((o) => o?.kind === "reject_once") ||
      options.find((o) => o?.kind === "reject_always");
    if (match?.optionId) {
      return { outcome: { outcome: "selected", optionId: match.optionId } };
    }
  }
  return { outcome: { outcome: "cancelled" } };
}

export class AcpClient {
  constructor(options = {}) {
    const command = Array.isArray(options.command) ? options.command : [];
    if (command.length === 0) {
      throw new Error("AcpClient requires a non-empty command array");
    }
    this.command = command;
    this.cwd = options.cwd || process.cwd();
    this.env = options.env || process.env;
    this.requestTimeoutMs = Number(options.requestTimeoutMs) || 30_000;
    this.promptTimeoutMs = Number(options.promptTimeoutMs) || 0; // 0 = no timeout on long agent runs
    this.permissionMode = options.permissionMode || "cancel";
    this.onUpdate = typeof options.onUpdate === "function" ? options.onUpdate : null;
    this.onPermissionRequest =
      typeof options.onPermissionRequest === "function" ? options.onPermissionRequest : null;
    this.onStderr = typeof options.onStderr === "function" ? options.onStderr : null;
    this.onLog = typeof options.onLog === "function" ? options.onLog : null;

    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.closed = false;
    this.stderrChunks = [];
  }

  start() {
    if (this.proc) return;
    const [bin, ...args] = this.command;
    this.proc = spawn(bin, args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => this._onStdoutData(chunk));

    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk) => {
      this.stderrChunks.push(chunk);
      if (this.stderrChunks.length > 50) this.stderrChunks.shift();
      if (this.onStderr) this.onStderr(chunk);
    });

    this.proc.on("error", (err) => {
      this._rejectAll(new Error(`failed to spawn ACP agent "${bin}": ${err.message}`));
    });

    this.proc.on("close", (code, signal) => {
      this.closed = true;
      const tail = this.stderrChunks.join("").trim().slice(-400);
      const suffix = tail ? ` (stderr: ${tail})` : "";
      this._rejectAll(
        new Error(
          `ACP agent exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "none"})${suffix}`,
        ),
      );
    });
  }

  _log(entry) {
    if (this.onLog) {
      try {
        this.onLog(entry);
      } catch {
        // never break JSON-RPC loop on logging errors
      }
    }
  }

  _writeMessage(msg) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error("ACP agent stdin is not writable");
    }
    this._log({ direction: "out", message: msg });
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  _onStdoutData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this._log({ direction: "in", raw: line, parseError: true });
        continue;
      }
      this._log({ direction: "in", message: msg });
      this._handleMessage(msg);
    }
  }

  async _handleMessage(msg) {
    // 1. Response to one of our outgoing requests
    if (
      msg &&
      typeof msg === "object" &&
      Object.prototype.hasOwnProperty.call(msg, "id") &&
      !msg.method
    ) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(
          msg.error.message || `JSON-RPC error ${msg.error.code ?? "unknown"}`,
        );
        err.code = msg.error.code;
        err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Incoming server request (has both method and id)
    if (
      msg &&
      typeof msg === "object" &&
      typeof msg.method === "string" &&
      Object.prototype.hasOwnProperty.call(msg, "id")
    ) {
      await this._handleServerRequest(msg);
      return;
    }

    // 3. Incoming server notification (has method, no id)
    if (msg && typeof msg === "object" && typeof msg.method === "string") {
      if (msg.method === "session/update" && this.onUpdate) {
        try {
          this.onUpdate(msg.params || {});
        } catch {
          // isolate listener errors
        }
      }
    }
  }

  async _handleServerRequest(msg) {
    try {
      if (msg.method === "session/request_permission") {
        let result;
        if (this.onPermissionRequest) {
          result = await this.onPermissionRequest(msg.params || {});
        }
        if (!result || typeof result !== "object") {
          result = selectPermissionOutcome(msg.params || {}, this.permissionMode);
        }
        this._writeMessage({ jsonrpc: "2.0", id: msg.id, result });
        return;
      }
      // Optional client capabilities (fs/*, terminal/*) are advertised false.
      this._writeMessage({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32601,
          message: `Client method not supported: ${msg.method}`,
        },
      });
    } catch (err) {
      this._writeMessage({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32000,
          message: err?.message ?? String(err),
        },
      });
    }
  }

  request(method, params = {}, timeoutMs = this.requestTimeoutMs) {
    this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _rejectAll(err) {
    for (const [id, pending] of this.pending.entries()) {
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  async initialize() {
    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: {
        name: "grokbot-agents",
        version: VERSION,
      },
    });
  }

  async newSession(cwd = this.cwd, mcpServers = []) {
    return this.request("session/new", { cwd, mcpServers });
  }

  async loadSession(sessionId, cwd = this.cwd, mcpServers = []) {
    return this.request("session/load", { sessionId, cwd, mcpServers });
  }

  async prompt(sessionId, text) {
    return this.request(
      "session/prompt",
      {
        sessionId,
        prompt: [{ type: "text", text: String(text) }],
      },
      this.promptTimeoutMs,
    );
  }

  async close() {
    if (!this.proc || this.closed) return;
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      if (this.closed) return resolve();
      const timer = setTimeout(() => {
        try {
          this.proc.kill("SIGTERM");
        } catch {
          // ignore
        }
        resolve();
      }, 1_000);
      if (typeof timer.unref === "function") timer.unref();
      this.proc.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
