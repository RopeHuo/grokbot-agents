// Dispatch or resume a task against any local ACP-compatible agent.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listRegisteredAgents, normalizeCommandSpec } from "../../src/core/config.mjs";
import { defaultLogDir, makeLogFilePath } from "../../src/core/log-dir.mjs";
import { runAcpJob } from "./runner.mjs";

const VALID_PERMISSION_MODES = new Set(["cancel", "allow-once", "reject-once"]);

export function resolvePromptInput(rawPrompt) {
  if (!rawPrompt || typeof rawPrompt !== "string") return "";
  if (rawPrompt === "-") {
    return readFileSync(0, "utf8").trim();
  }
  if (rawPrompt.startsWith("@")) {
    const filePath = resolve(rawPrompt.slice(1));
    if (!existsSync(filePath)) {
      throw new Error(`prompt file does not exist: ${filePath}`);
    }
    return readFileSync(filePath, "utf8").trim();
  }
  return rawPrompt.trim();
}

export function resolveAcpTarget(opts = {}) {
  const { agents } = listRegisteredAgents({ config: opts.config, env: opts.env });
  const explicitCmd = normalizeCommandSpec(opts.cmd || opts.command);
  const agentName = String(opts.agent || "").trim();

  if (explicitCmd.length > 0) {
    return {
      agentName: agentName || explicitCmd[0].split("/").pop() || "acp",
      command: explicitCmd,
      permissionMode: opts["permission-mode"] || opts.permissionMode || "cancel",
    };
  }
  if (agentName) {
    const reg = agents[agentName];
    if (!reg) {
      throw new Error(
        `unknown registered agent "${agentName}" (register it with "grok-agents agents add ${agentName} --cmd <command>" or pass --cmd)`,
      );
    }
    return {
      agentName,
      command: reg.command,
      permissionMode:
        opts["permission-mode"] || opts.permissionMode || reg.permissionMode || "cancel",
    };
  }
  throw new Error(
    'ACP dispatch requires --agent <registered-name> or --cmd "<command>" (e.g. --cmd "opencode acp")',
  );
}

export async function dispatchAcpTask(opts = {}) {
  const target = resolveAcpTarget(opts);
  const dir = resolve(String(opts.dir || process.cwd()));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`--dir must be an existing directory: ${dir}`);
  }
  const prompt = resolvePromptInput(opts.prompt);
  if (!prompt) {
    throw new Error("--prompt is required (string, @file, or - for stdin)");
  }
  const permissionMode = String(target.permissionMode || "cancel").toLowerCase();
  if (!VALID_PERMISSION_MODES.has(permissionMode)) {
    throw new Error(
      `invalid --permission-mode "${permissionMode}" (expected cancel, allow-once, or reject-once)`,
    );
  }
  const sessionId = String(opts["session-id"] || opts.sessionId || "").trim();
  const title = String(opts.title || "").trim();

  if (opts["dry-run"] || opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      protocol: "acp",
      agent: target.agentName,
      command: target.command,
      dir,
      sessionId: sessionId || null,
      title: title || null,
      permissionMode,
      promptLength: prompt.length,
    };
  }

  const logDir = defaultLogDir("acp", opts.env || process.env);
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const logFile = makeLogFilePath(logDir, target.agentName, "acp");
  const job = {
    agentName: target.agentName,
    command: target.command,
    dir,
    prompt,
    title,
    sessionId,
    permissionMode,
    configPath: opts.config,
    logFile,
    requestTimeoutMs: Number(opts["request-timeout-ms"]) || 30_000,
    promptTimeoutMs: Number(opts["prompt-timeout-ms"]) || 0,
  };

  if (opts.wait) {
    const res = await runAcpJob(job);
    return { ...res, logFile };
  }

  const jobFile = join(
    logDir,
    `.job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`,
  );
  writeFileSync(jobFile, JSON.stringify(job), { encoding: "utf8", mode: 0o600 });

  const runnerPath = join(dirname(fileURLToPath(import.meta.url)), "runner.mjs");
  const child = spawn(process.execPath, [runnerPath, jobFile], {
    cwd: dir,
    env: opts.env || process.env,
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  return {
    ok: true,
    dispatched: true,
    protocol: "acp",
    agent: target.agentName,
    command: target.command,
    pid: child.pid,
    dir,
    sessionId: sessionId || null,
    title: title || null,
    permissionMode,
    logFile,
  };
}
