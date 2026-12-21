// Self-test for grokbot-opencode-bridge.
// - Plugin: fake V2 ctx drives events; a loopback HTTP server captures
//   webhook POSTs and asserts payloads / auth header / dedupe.
// - CLI: real grok-opencode.mjs driven against a fake `opencode` binary
//   and the same loopback server. No external network, no model calls.
// Run: node test/run-tests.mjs   (exit 0 = all pass)
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync, statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_MJS = join(ROOT, "bin", "grok-opencode.mjs");
const LAUNCHER = join(ROOT, "bin", "grok-opencode");
const PLUGIN_ENTRY = join(ROOT, "plugin", "index.js");
const CLAUDE_CLI_MJS = join(ROOT, "bin", "grok-claude.mjs");
const CLAUDE_LAUNCHER = join(ROOT, "bin", "grok-claude");
const AGENTS_CLI_MJS = join(ROOT, "bin", "grok-agents.mjs");
const AGENTS_LAUNCHER = join(ROOT, "bin", "grok-agents");
const CLAUDE_DISPATCH_MJS = join(ROOT, "adapters", "claude-code", "dispatch.mjs");
const CLAUDE_HOOK_MJS = join(ROOT, "adapters", "claude-code", "hook.mjs");
const CLAUDE_INSTALL_HOOKS_MJS = join(ROOT, "adapters", "claude-code", "install-hooks.mjs");

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed++;
    console.log(`[FAIL] ${name}: ${err.message}`);
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed++;
    console.log(`[FAIL] ${name}: ${err.message}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 6000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  return predicate();
}

// ---------- loopback webhook capture server ----------
const captured = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    let json = null;
    try { json = JSON.parse(body); } catch { /* keep raw */ }
    captured.push({ method: req.method, url: req.url, headers: req.headers, json, rawBody: body });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ received: true }));
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const PORT = server.address().port;
const HOOK_URL = `http://127.0.0.1:${PORT}/hook`;

const tmpRoot = mkdtempSync(join(tmpdir(), "grokbot-bridge-test-"));
// Isolate cross-instance dedupe state files per run (never touch the real
// ~/.local/state/grokbot-opencode-bridge/dedupe during tests).
process.env.GROKBOT_DEDUPE_DIR = join(tmpRoot, "dedupe");

try {
  // ---------- plugin tests ----------
  const pluginModule = await import(PLUGIN_ENTRY);
  const definition = pluginModule.default;
  check("plugin: default export has id + setup (+ v1 server)", () => {
    assert.equal(definition.id, "grokbot-opencode-bridge");
    assert.equal(typeof definition.setup, "function");
    assert.equal(typeof definition.server, "function");
  });

  function fakeCtx({ options, events, titles }) {
    const subscribeCalls = [];
    return {
      subscribeCalls,
      ctx: {
        options,
        location: { directory: "/tmp/proj-default" },
        app: { version: "2.6.5" },
        session: {
          get: async ({ sessionID }) => ({ title: titles[sessionID] ?? `Title ${sessionID}` }),
          context: async () => ({
            messages: [
              { role: "user", parts: [{ type: "text", text: "please fix it" }] },
              { role: "assistant", parts: [{ type: "text", text: "All done. Fixed the thing." }] },
            ],
          }),
        },
        event: {
          subscribe: async function* (subscribeOptions) {
            subscribeCalls.push(subscribeOptions);
            for (const event of events) yield event;
            // Park until aborted so the subscription stays open like real SSE.
            await new Promise((resolve) => {
              subscribeOptions?.signal?.addEventListener("abort", resolve, { once: true });
            });
          },
        },
      },
    };
  }

  const pluginEvents = [
    {
      type: "session.execution.succeeded",
      location: { directory: "/tmp/proj-a" },
      data: { sessionID: "ses_1" },
    },
    { type: "session.idle", data: { sessionID: "ses_1" } }, // must be deduped
    {
      type: "session.execution.failed",
      data: { sessionID: "ses_2", error: { type: "provider.error", message: "boom: upstream 500", status: 500 } },
    },
    {
      type: "permission.asked",
      data: { id: "perm_1", sessionID: "ses_3", action: "edit", resources: ["/x/y.txt"], message: "allow edit?" },
    },
    {
      type: "permission.asked", // duplicate request id: must be deduped
      data: { id: "perm_1", sessionID: "ses_3", action: "edit", resources: ["/x/y.txt"] },
    },
    { type: "session.idle", data: { sessionID: "ses_4" } }, // idle-only: must notify
    {
      type: "session.execution.interrupted",
      data: { sessionID: "ses_5", reason: "user" },
    },
  ];

  const beforePlugin = captured.length;
  const fake1 = fakeCtx({
    options: { webhookUrl: HOOK_URL, webhookSecret: "plugin-secret-123" },
    events: pluginEvents,
    titles: { ses_1: "修复登录页" },
  });
  const cleanup1 = definition.setup(fake1.ctx);
  check("plugin: setup returns cleanup and subscribes with typed filter", () => {
    assert.equal(typeof cleanup1, "function");
    assert.ok(fake1.subscribeCalls.length >= 1, "subscribe was called");
    const types = fake1.subscribeCalls[0]?.types ?? [];
    assert.ok(types.includes("session.execution.succeeded"), "typed subscription includes succeeded");
    assert.ok(types.includes("permission.asked"), "typed subscription includes permission.asked");
  });

  await checkAsync("plugin: webhook POSTs match expected sequence", async () => {
    const got = await waitFor(() => {
      const slice = captured.slice(beforePlugin);
      return slice.length >= 5 ? slice : null;
    });
    assert.ok(got, `expected >=5 webhook POSTs, got ${captured.length - beforePlugin}`);
    const slice = captured.slice(beforePlugin);
    const byEvent = (name, sessionId) =>
      slice.find((r) => r.json?.event === name && r.json?.sessionId === sessionId);

    const completed = byEvent("completed", "ses_1");
    assert.ok(completed, "completed for ses_1");
    assert.equal(completed.method, "POST");
    assert.equal(completed.headers.authorization, "Bearer plugin-secret-123");
    assert.equal(completed.json.projectDir, "/tmp/proj-a");
    assert.equal(completed.json.sessionTitle, "修复登录页");
    assert.match(completed.json.summary, /All done/);
    assert.ok(!Number.isNaN(Date.parse(completed.json.timestamp)), "timestamp parses");

    const idleOnly = byEvent("completed", "ses_4");
    assert.ok(idleOnly, "idle-only completed for ses_4");
    assert.equal(idleOnly.json.projectDir, "/tmp/proj-default");

    const errorReq = byEvent("error", "ses_2");
    assert.ok(errorReq, "error for ses_2");
    assert.match(errorReq.json.error, /boom: upstream 500/);

    const interrupted = byEvent("error", "ses_5");
    assert.ok(interrupted, "interrupted maps to error for ses_5");
    assert.match(interrupted.json.error, /interrupted: user/);

    const permission = byEvent("permission_required", "ses_3");
    assert.ok(permission, "permission_required for ses_3");
    assert.equal(permission.json.permission.action, "edit");
    assert.deepEqual(permission.json.permission.resources, ["/x/y.txt"]);

    // Dedupe: ses_1 idle after succeeded must not double-notify,
    // duplicate permission.asked must not double-notify.
    const ses1Completed = slice.filter((r) => r.json?.event === "completed" && r.json?.sessionId === "ses_1");
    assert.equal(ses1Completed.length, 1, "ses_1 completed exactly once");
    const ses3Perm = slice.filter((r) => r.json?.event === "permission_required" && r.json?.sessionId === "ses_3");
    assert.equal(ses3Perm.length, 1, "ses_3 permission exactly once");
  });
  cleanup1();

  await checkAsync("plugin: unconfigured secret stays silent and never throws", async () => {
    const saved = {
      url: process.env.GROKBOT_WEBHOOK_URL,
      secret: process.env.GROKBOT_WEBHOOK_SECRET,
      config: process.env.GROKBOT_CONFIG,
    };
    delete process.env.GROKBOT_WEBHOOK_URL;
    delete process.env.GROKBOT_WEBHOOK_SECRET;
    process.env.GROKBOT_CONFIG = join(tmpRoot, "does-not-exist.json");
    const before = captured.length;
    const fake2 = fakeCtx({
      options: { webhookUrl: HOOK_URL }, // url set, but NO secret anywhere
      events: [{ type: "session.execution.succeeded", data: { sessionID: "ses_silent" } }],
      titles: {},
    });
    const cleanup2 = definition.setup(fake2.ctx);
    try {
      await sleep(700);
      assert.equal(captured.length, before, "no POST without secret");
    
} finally {
      cleanup2();
      if (saved.url !== undefined) process.env.GROKBOT_WEBHOOK_URL = saved.url;
      if (saved.secret !== undefined) process.env.GROKBOT_WEBHOOK_SECRET = saved.secret;
      if (saved.config !== undefined) process.env.GROKBOT_CONFIG = saved.config;
      else delete process.env.GROKBOT_CONFIG;
    }
  });

  await checkAsync("plugin: unreachable webhook does not crash setup/events", async () => {
    const fake3 = fakeCtx({
      options: { webhookUrl: "http://127.0.0.1:1/hook", webhookSecret: "x" },
      events: [{ type: "session.execution.failed", data: { sessionID: "ses_dead", error: { message: "nope" } } }],
      titles: {},
    });
    const cleanup3 = definition.setup(fake3.ctx);
    await sleep(500);
    cleanup3(); // would throw here if failures leaked
  });

  await checkAsync("plugin: v1 server() entrypoint handles legacy events", async () => {
    const before = captured.length;
    const hooks = await definition.server(
      {
        directory: "/tmp/v1-proj",
        client: {
          session: {
            get: async () => ({ data: { title: "Legacy Title" } }),
          },
        },
      },
      { webhookUrl: HOOK_URL, webhookSecret: "plugin-secret-123" },
    );
    assert.equal(typeof hooks.event, "function");
    await hooks.event({
      event: {
        type: "session.error",
        properties: { sessionID: "ses_v1", error: { message: "legacy boom" } },
      },
    });
    const got = await waitFor(() =>
      captured.slice(before).find((r) => r.json?.event === "error" && r.json?.sessionId === "ses_v1"),
    );
    assert.ok(got, "v1 session.error produced webhook");
    assert.match(got.json.error, /legacy boom/);
    assert.equal(got.json.sessionTitle, "Legacy Title");
  });

  // ---------- multi-instance dedupe / projectDir tests (v0.2.0) ----------
  // Regression for the live bug: OpenCode loads the global plugin once per
  // workspace directory, so several instances receive the same terminal
  // event. Exactly one webhook must be sent, with the session's true dir.
  function fakeCtxCustom({ directory, sessionInfoById, events, options }) {
    const subscribeCalls = [];
    return {
      subscribeCalls,
      ctx: {
        options,
        location: { directory },
        directory,
        app: { version: "2.6.5" },
        session: {
          get: async ({ sessionID, id }) => {
            const key = sessionID || id;
            return sessionInfoById[key] ?? { title: `Title ${key}` };
          },
          context: async () => ({
            messages: [
              { role: "assistant", parts: [{ type: "text", text: "multi-instance summary" }] },
            ],
          }),
        },
        event: {
          subscribe: async function* (subscribeOptions) {
            subscribeCalls.push(subscribeOptions);
            for (const event of events) yield event;
            await new Promise((resolve) => {
              subscribeOptions?.signal?.addEventListener("abort", resolve, { once: true });
            });
          },
        },
      },
    };
  }

  const multiOpts = { webhookUrl: HOOK_URL, webhookSecret: "plugin-secret-123" };

  await checkAsync("plugin: multiple instances emit exactly 1 webhook with true session projectDir", async () => {
    const parentDir = join(tmpRoot, "rope");
    const projectDir = join(parentDir, "grokbot-opencode-bridge");
    const configDir = join(tmpRoot, "cfg", ".config", "opencode");
    const sessionInfoById = {
      ses_dup_a: { title: "Dup A", location: { directory: projectDir } },
    };
    // No envelope location: the live subscribe delivery shape behind the bug.
    const event = {
      id: "evt_dup_a",
      type: "session.execution.succeeded",
      data: { sessionID: "ses_dup_a" },
    };
    const before = captured.length;
    const cleanups = [configDir, parentDir, projectDir].map((directory) =>
      definition.setup(
        fakeCtxCustom({ directory, sessionInfoById, events: [event], options: multiOpts }).ctx,
      ),
    );
    try {
      const got = await waitFor(() =>
        captured.slice(before).filter((r) => r.json?.sessionId === "ses_dup_a"),
      );
      assert.ok(got, "at least one webhook arrived");
      await sleep(800);
      const mine = captured
        .slice(before)
        .filter((r) => r.json?.sessionId === "ses_dup_a" && r.json?.event === "completed");
      assert.equal(mine.length, 1, `expected exactly 1 webhook, got ${mine.length}`);
      assert.equal(mine[0].json.projectDir, projectDir);
      assert.equal(mine[0].json.sessionTitle, "Dup A");
      assert.ok(
        readdirSync(join(tmpRoot, "dedupe")).length > 0,
        "cross-instance dedupe state files were created",
      );
    } finally {
      cleanups.forEach((cleanup) => cleanup());
    }
  });

  await checkAsync("plugin: envelope-only location still dedupes to 1 with accurate projectDir", async () => {
    const projectDir = join(tmpRoot, "envelope-proj");
    const sessionInfoById = { ses_dup_b: { title: "Dup B" } }; // no location in session info
    const event = {
      id: "evt_dup_b",
      type: "session.execution.succeeded",
      location: { directory: projectDir },
      data: { sessionID: "ses_dup_b" },
    };
    const before = captured.length;
    const dirs = [join(tmpRoot, "b1"), join(tmpRoot, "b2"), join(tmpRoot, "b3")];
    const cleanups = dirs.map((directory) =>
      definition.setup(
        fakeCtxCustom({ directory, sessionInfoById, events: [event], options: multiOpts }).ctx,
      ),
    );
    try {
      const got = await waitFor(() =>
        captured.slice(before).filter((r) => r.json?.sessionId === "ses_dup_b"),
      );
      assert.ok(got, "at least one webhook arrived");
      await sleep(800);
      const mine = captured
        .slice(before)
        .filter((r) => r.json?.sessionId === "ses_dup_b" && r.json?.event === "completed");
      assert.equal(mine.length, 1, `expected exactly 1 webhook, got ${mine.length}`);
      assert.equal(mine[0].json.projectDir, projectDir);
    } finally {
      cleanups.forEach((cleanup) => cleanup());
    }
  });

  await checkAsync("plugin: project directory + subpath resolves to session projectDir", async () => {
    const parentProj = join(tmpRoot, "parent-proj");
    const sessionInfoById = {
      ses_dup_c: { title: "Dup C", project: { directory: parentProj }, subpath: "sub-proj" },
    };
    const event = {
      id: "evt_dup_c",
      type: "session.execution.succeeded",
      data: { sessionID: "ses_dup_c" },
    };
    const before = captured.length;
    const { ctx } = fakeCtxCustom({
      directory: parentProj,
      sessionInfoById,
      events: [event],
      options: multiOpts,
    });
    const cleanup = definition.setup(ctx);
    try {
      const got = await waitFor(() =>
        captured.slice(before).find((r) => r.json?.sessionId === "ses_dup_c"),
      );
      assert.ok(got, "webhook arrived");
      assert.equal(got.json.projectDir, join(parentProj, "sub-proj"));
    } finally {
      cleanup();
    }
  });

  await checkAsync("plugin: cross-instance dedupe keeps distinct permission asks", async () => {
    const sessionInfoById = { ses_dup_d: { title: "Dup D" } };
    const events = [
      {
        id: "evt_perm_d1",
        type: "permission.asked",
        data: { id: "perm_dup_1", sessionID: "ses_dup_d", action: "edit", resources: ["/x/a.txt"] },
      },
      {
        id: "evt_perm_d1",
        type: "permission.asked",
        data: { id: "perm_dup_1", sessionID: "ses_dup_d", action: "edit", resources: ["/x/a.txt"] },
      },
      {
        id: "evt_perm_d2",
        type: "permission.asked",
        data: { id: "perm_dup_2", sessionID: "ses_dup_d", action: "edit", resources: ["/x/b.txt"] },
      },
    ];
    const before = captured.length;
    const cleanups = [join(tmpRoot, "d1"), join(tmpRoot, "d2")].map((directory) =>
      definition.setup(
        fakeCtxCustom({ directory, sessionInfoById, events, options: multiOpts }).ctx,
      ),
    );
    try {
      await sleep(900);
      const mine = captured
        .slice(before)
        .filter((r) => r.json?.sessionId === "ses_dup_d" && r.json?.event === "permission_required");
      const ids = mine.map((r) => r.json.permission?.id).sort();
      assert.deepEqual(ids, ["perm_dup_1", "perm_dup_2"]);
    } finally {
      cleanups.forEach((cleanup) => cleanup());
    }
  });

  // ---------- CLI tests ----------
  const cliConfig = join(tmpRoot, "config.json");
  writeFileSync(cliConfig, JSON.stringify({ webhookUrl: HOOK_URL, webhookSecret: "cli-secret" }));
  const cliConfigEmpty = join(tmpRoot, "config-empty.json");
  writeFileSync(cliConfigEmpty, JSON.stringify({ webhookUrl: HOOK_URL, webhookSecret: "" }));

  function runCli(args, extraEnv = {}) {
    return spawnSync(process.execPath, [CLI_MJS, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GROKBOT_CONFIG: cliConfig,
        GROKBOT_WEBHOOK_URL: "",
        GROKBOT_WEBHOOK_SECRET: "",
        ...extraEnv,
      },
    });
  }

  // Async spawn for test-webhook: spawnSync would block this process's
  // event loop and deadlock against the in-process capture server.
  function runCliAsync(args, extraEnv = {}, stdinText = null) {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(process.execPath, [CLI_MJS, ...args], {
        env: {
          ...process.env,
          GROKBOT_CONFIG: cliConfig,
          GROKBOT_WEBHOOK_URL: "",
          GROKBOT_WEBHOOK_SECRET: "",
          ...extraEnv,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      if (stdinText !== null) { child.stdin.end(stdinText); } else { child.stdin.end(); }
      child.on("error", reject);
      child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
    });
  }

  await checkAsync("cli: test-webhook posts event=test with bearer auth", async () => {
    const before = captured.length;
    const result = await runCliAsync(["test-webhook"]);
    assert.equal(result.status, 0, `exit 0 expected, stderr=${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.status, 200);
    assert.ok(!result.stdout.includes("cli-secret"), "secret never printed");
    const got = await waitFor(() => captured.slice(before).find((r) => r.json?.event === "test"));
    assert.ok(got, "test webhook captured");
    assert.equal(got.headers.authorization, "Bearer cli-secret");
    assert.equal(got.json.sessionId, "test");
  });

  check("cli: test-webhook without secret fails with JSON error", () => {
    const result = runCli(["test-webhook"], { GROKBOT_CONFIG: cliConfigEmpty });
    assert.equal(result.status, 1);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, false);
    assert.match(out.error, /secret/);
  });

  // Fake opencode binary for dispatch/status.
  const fakeBin = join(tmpRoot, "fake-opencode");
  writeFileSync(
    fakeBin,
    `#!/bin/sh
case "$1" in
  service) echo "http://127.0.0.1:49374"; exit 0 ;;
  api) echo '{"version":"2.6.5","pid":4242}'; exit 0 ;;
  session)
    printf 'ses_a\\t我的任务\\t12/20/2026, 4:00:00 PM\\nses_b\\t第二任务\\t12/20/2026, 3:00:00 PM\\n'
    exit 0 ;;
  run) echo "FAKE-OPENCODE-ARGS: $@"; echo "fake stderr line" >&2; exit 0 ;;
  *) echo "unknown fake subcommand: $@" >&2; exit 99 ;;
esac
`,
  );
  chmodSync(fakeBin, 0o755);

  const projDir = join(tmpRoot, "proj");
  const promptFile = join(tmpRoot, "task.md");
  writeFileSync(promptFile, "请修复这个 bug\n第二行说明");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(projDir, { recursive: true });
  const logDir = join(tmpRoot, "logs");

  await checkAsync("cli: dispatch spawns detached opencode run and logs output", async () => {
    const result = runCli(
      ["dispatch", "--dir", projDir, "--title", "Fake Task", "--prompt", `@${promptFile}`, "--log-dir", logDir],
      { GROKBOT_OPENCODE_BIN: fakeBin },
    );
    assert.equal(result.status, 0, `exit 0 expected, stdout=${result.stdout} stderr=${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, true);
    assert.ok(Number.isInteger(out.pid) && out.pid > 0, "pid present");
    assert.equal(out.dir, projDir);
    assert.equal(out.title, "Fake Task");
    assert.ok(existsSync(out.logFile), "logFile exists");
    assert.ok(!result.stdout.includes("请修复这个 bug"), "prompt not echoed to stdout JSON");
    const logContent = await waitFor(() => {
      const text = readFileSync(out.logFile, "utf8");
      return text.includes("FAKE-OPENCODE-ARGS") ? text : null;
    });
    assert.ok(logContent, "log contains fake opencode output");
    assert.match(logContent, /Fake Task/);
    assert.match(logContent, /请修复这个 bug/);
    assert.match(logContent, /--title/);
  });

  check("cli: dispatch validates dir and prompt", () => {
    const missingDir = runCli(
      ["dispatch", "--dir", join(tmpRoot, "nope"), "--title", "t", "--prompt", "hi"],
      { GROKBOT_OPENCODE_BIN: fakeBin },
    );
    assert.equal(missingDir.status, 1);
    assert.equal(JSON.parse(missingDir.stdout).ok, false);

    const missingPrompt = runCli(
      ["dispatch", "--dir", projDir, "--title", "t"],
      { GROKBOT_OPENCODE_BIN: fakeBin },
    );
    assert.equal(missingPrompt.status, 1);
    assert.match(JSON.parse(missingPrompt.stdout).error, /--prompt/);

    const missingPromptFile = runCli(
      ["dispatch", "--dir", projDir, "--title", "t", "--prompt", `@${join(tmpRoot, "absent.md")}`],
      { GROKBOT_OPENCODE_BIN: fakeBin },
    );
    assert.equal(missingPromptFile.status, 1);
    assert.match(JSON.parse(missingPromptFile.stdout).error, /cannot read prompt file/);
  });

  check("cli: dispatch --dry-run does not spawn and redacts prompt", () => {
    const result = runCli(
      ["dispatch", "--dir", projDir, "--title", "Dry", "--prompt", `@${promptFile}`, "--dry-run"],
      { GROKBOT_OPENCODE_BIN: fakeBin },
    );
    assert.equal(result.status, 0);
    const out = JSON.parse(result.stdout);
    assert.equal(out.dryRun, true);
    assert.equal(out.pid, null);
    assert.ok(out.command.join(" ").includes("--title"));
    assert.ok(!result.stdout.includes("请修复这个 bug"), "dry-run redacts prompt body");
  });

  check("cli: status reports service, sessions, config without leaking secret", () => {
    const result = runCli(
      ["status", "--dir", projDir, "--limit", "1"],
      { GROKBOT_OPENCODE_BIN: fakeBin },
    );
    assert.equal(result.status, 0, `stdout=${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.equal(out.service.running, true);
    assert.equal(out.service.version, "2.6.5");
    assert.equal(out.service.pid, 4242);
    assert.equal(out.sessions.length, 1);
    assert.equal(out.sessions[0].id, "ses_a");
    assert.equal(out.sessions[0].title, "我的任务");
    assert.equal(out.config.secretConfigured, true);
    assert.ok(!result.stdout.includes("cli-secret"), "secret never printed");
  });

  check("cli: launcher script runs (--version)", () => {
    try { chmodSync(LAUNCHER, 0o755); } catch { /* best effort */ }
    const result = spawnSync(LAUNCHER, ["--version"], { encoding: "utf8" });
    assert.equal(result.status, 0, `stderr=${result.stderr}`);
    assert.match(result.stdout, /grok-opencode/);
  });


  await checkAsync("cli: init --webhook-url --webhook-secret-stdin --json writes 0600 config and verifies webhook", async () => {
    const initConfig = join(tmpRoot, "init-nested", "config.json");
    const before = captured.length;
    const result = await runCliAsync(
      ["init", "--webhook-url", HOOK_URL, "--webhook-secret-stdin", "--config", initConfig, "--json"],
      { GROKBOT_OPENCODE_BIN: fakeBin },
      "init-secret-123\n",
    );
    assert.equal(result.status, 0, `exit 0 expected, stdout=${result.stdout} stderr=${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.configPath, initConfig);
    assert.equal(out.secretConfigured, true);
    assert.equal(out.webhookTest.ok, true);
    assert.equal(out.webhookTest.status, 200);
    assert.ok(!result.stdout.includes("init-secret-123"), "secret never printed to stdout");
    assert.ok(!result.stderr.includes("init-secret-123"), "secret never printed to stderr");
    const saved = JSON.parse(readFileSync(initConfig, "utf8"));
    assert.equal(saved.webhookUrl, HOOK_URL);
    assert.equal(saved.webhookSecret, "init-secret-123");
    const mode = statSync(initConfig).mode & 0o777;
    assert.equal(mode, 0o600, `expected mode 0600, got ${mode.toString(8)}`);
    const got = await waitFor(() => captured.slice(before).find((r) => r.json?.event === "test"));
    assert.ok(got, "init test webhook captured");
    assert.equal(got.headers.authorization, "Bearer init-secret-123");
  });

  await checkAsync("cli: init rejects placeholder webhook URL", async () => {
    const badConfig = join(tmpRoot, "init-bad", "config.json");
    const result = await runCliAsync(
      [
        "init",
        "--webhook-url",
        "https://api2.cursor.sh/automations/webhook/<your-webhook-id>",
        "--webhook-secret-stdin",
        "--config",
        badConfig,
        "--no-test",
        "--json",
      ],
      { GROKBOT_OPENCODE_BIN: fakeBin },
      "some-secret\n",
    );
    assert.equal(result.status, 1);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, false);
    assert.match(out.error, /placeholder/);
    assert.ok(!existsSync(badConfig), "invalid config must not be written");
  });

  await checkAsync("cli: init --no-test writes config without hitting webhook", async () => {
    const noTestConfig = join(tmpRoot, "init-notest", "config.json");
    const before = captured.length;
    const result = await runCliAsync(
      ["init", "--webhook-url", HOOK_URL, "--webhook-secret-stdin", "--config", noTestConfig, "--no-test", "--json"],
      { GROKBOT_OPENCODE_BIN: fakeBin },
      "notest-secret\n",
    );
    assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.webhookTest.skipped, true);
    assert.equal(captured.length, before, "no webhook request should be sent with --no-test");
  });

  await checkAsync("cli: init interactive stdin flow writes config and verifies webhook", async () => {
    const interactiveConfig = join(tmpRoot, "init-interactive", "config.json");
    const before = captured.length;
    const result = await runCliAsync(
      ["init", "--config", interactiveConfig],
      { GROKBOT_OPENCODE_BIN: fakeBin },
      `${HOOK_URL}\ninteractive-secret-456\n`,
    );
    assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    assert.match(result.stdout, /Webhook verified/);
    assert.ok(!result.stdout.includes("interactive-secret-456"), "secret never printed");
    assert.ok(!result.stderr.includes("interactive-secret-456"), "secret never printed to stderr");
    const saved = JSON.parse(readFileSync(interactiveConfig, "utf8"));
    assert.equal(saved.webhookUrl, HOOK_URL);
    assert.equal(saved.webhookSecret, "interactive-secret-456");
    const got = await waitFor(() => captured.slice(before).find((r) => r.json?.event === "test"));
    assert.ok(got, "interactive init webhook captured");
    assert.equal(got.headers.authorization, "Bearer interactive-secret-456");
  });

  check("cli: --help lists subcommands (including subcommand --help/-h)", () => {
    for (const args of [["--help"], ["init", "--help"], ["init", "-h"], ["dispatch", "--help"]]) {
      const result = runCli(args);
      assert.equal(result.status, 0, `expected exit 0 for ${args.join(" ")}, stderr=${result.stderr}`);
      assert.match(result.stdout, /init/);
      assert.match(result.stdout, /dispatch/);
      assert.match(result.stdout, /test-webhook/);
    }
  });

  // ---------- shared core (src/core) tests ----------
  const coreConfig = await import(join(ROOT, "src", "core", "config.mjs"));
  const coreWebhook = await import(join(ROOT, "src", "core", "webhook.mjs"));
  const coreDedupe = await import(join(ROOT, "src", "core", "dedupe.mjs"));
  const coreLogDir = await import(join(ROOT, "src", "core", "log-dir.mjs"));

  await checkAsync("core: config resolution prefers GROKBOT_CONFIG, then grokbot-agents, then legacy fallback", async () => {
    const saved = {
      config: process.env.GROKBOT_CONFIG,
      xdg: process.env.XDG_CONFIG_HOME,
      url: process.env.GROKBOT_WEBHOOK_URL,
      secret: process.env.GROKBOT_WEBHOOK_SECRET,
    };
    try {
      const xdg = join(tmpRoot, "xdg-config");
      const legacyDir = join(xdg, "grokbot-opencode-bridge");
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(join(legacyDir, "config.json"), JSON.stringify({ webhookUrl: "http://legacy.example/hook", webhookSecret: "legacy-secret" }));
      process.env.XDG_CONFIG_HOME = xdg;
      delete process.env.GROKBOT_CONFIG;
      delete process.env.GROKBOT_WEBHOOK_URL;
      delete process.env.GROKBOT_WEBHOOK_SECRET;

      const legacyLoaded = coreConfig.loadConfig();
      assert.equal(legacyLoaded.path, join(legacyDir, "config.json"));
      assert.equal(legacyLoaded.secret, "legacy-secret");
      assert.equal(legacyLoaded.webhookUrl, "http://legacy.example/hook");

      const freshDir = join(xdg, "grokbot-agents");
      mkdirSync(freshDir, { recursive: true });
      writeFileSync(join(freshDir, "config.json"), JSON.stringify({ webhookUrl: "http://fresh.example/hook", webhookSecret: "fresh-secret" }));
      const freshLoaded = coreConfig.loadConfig();
      assert.equal(freshLoaded.path, join(freshDir, "config.json"));
      assert.equal(freshLoaded.secret, "fresh-secret");

      process.env.GROKBOT_CONFIG = cliConfig;
      const explicitLoaded = coreConfig.loadConfig();
      assert.equal(explicitLoaded.path, cliConfig);
      assert.equal(explicitLoaded.secret, "cli-secret");
    } finally {
      if (saved.config !== undefined) process.env.GROKBOT_CONFIG = saved.config; else delete process.env.GROKBOT_CONFIG;
      if (saved.xdg !== undefined) process.env.XDG_CONFIG_HOME = saved.xdg; else delete process.env.XDG_CONFIG_HOME;
      if (saved.url !== undefined) process.env.GROKBOT_WEBHOOK_URL = saved.url; else delete process.env.GROKBOT_WEBHOOK_URL;
      if (saved.secret !== undefined) process.env.GROKBOT_WEBHOOK_SECRET = saved.secret; else delete process.env.GROKBOT_WEBHOOK_SECRET;
    }
  });

  check("core: atomic dedupe claims once per window and expires", () => {
    const dir = join(tmpRoot, "core-dedupe");
    assert.equal(coreDedupe.claimDedupe("key-1", { dedupeDir: dir, windowMs: 1000, now: 100_000 }), true);
    assert.equal(coreDedupe.claimDedupe("key-1", { dedupeDir: dir, windowMs: 1000, now: 100_500 }), false);
    assert.equal(coreDedupe.claimDedupe("key-1", { dedupeDir: dir, windowMs: 1000, now: 101_001 }), true);
    assert.equal(coreDedupe.claimDedupe("key-2", { dedupeDir: dir, windowMs: 1000, now: 100_500 }), true);
    assert.ok(existsSync(coreDedupe.dedupeFilePath("key-1", dir)));
  });

  await checkAsync("core: normalized payload schema, missing-secret sender, and log-dir resolution", async () => {
    const payload = coreWebhook.buildNormalizedPayload({
      backend: "claude-code",
      event: "completed",
      sessionId: "ses_core",
      projectDir: "/tmp/proj",
      title: "Core Title",
      summary: "x".repeat(400),
    });
    assert.equal(payload.source, "grokbot-agents");
    assert.equal(payload.backend, "claude-code");
    assert.equal(payload.event, "completed");
    assert.equal(payload.sessionId, "ses_core");
    assert.equal(payload.projectDir, "/tmp/proj");
    assert.equal(payload.title, "Core Title");
    assert.equal(payload.version, "0.5.2");
    assert.ok(payload.summary.length <= 300, "summary truncated to 300");

    const before = captured.length;
    const skipped = await coreWebhook.sendWebhook(payload, { url: HOOK_URL, secret: "" });
    assert.equal(skipped.ok, false);
    assert.equal(skipped.skipped, true);
    assert.equal(captured.length, before, "no POST without secret");

    const stateHome = join(tmpRoot, "state");
    assert.equal(
      coreLogDir.resolveLogDir(undefined, "claude-code", { XDG_STATE_HOME: stateHome }),
      join(stateHome, "grokbot-agents", "claude-code", "logs"),
    );
    assert.equal(
      coreLogDir.resolveLogDir(join(tmpRoot, "explicit-logs"), "claude-code", { XDG_STATE_HOME: stateHome }),
      join(tmpRoot, "explicit-logs"),
    );
    assert.equal(
      coreLogDir.resolveLogDir(undefined, "claude-code", { XDG_STATE_HOME: stateHome, GROKBOT_LOG_DIR: join(tmpRoot, "env-logs") }),
      join(tmpRoot, "env-logs"),
    );
    assert.equal(
      coreLogDir.resolveLogDir(undefined, "opencode", { XDG_STATE_HOME: stateHome }),
      join(stateHome, "grokbot-opencode-bridge", "logs"),
    );
  });

  // ---------- Claude Code adapter + CLI tests ----------
  const claudeDedupeDir = join(tmpRoot, "claude-dedupe");
  const fakeClaude = join(tmpRoot, "fake-claude");
  writeFileSync(
    fakeClaude,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.0.0 (Claude Code)"; exit 0; fi
echo "FAKE-CLAUDE-ARGS: $@"
echo "FAKE-CLAUDE-ENV: DISPATCHED=$GROKBOT_DISPATCHED TITLE=$GROKBOT_DISPATCH_TITLE"
echo '{"type":"result","subtype":"success"}'
echo "fake claude stderr line" >&2
exit 0
`,
  );
  chmodSync(fakeClaude, 0o755);

  function runProcessAsync(argv, extraEnv = {}, stdinText = null) {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(argv[0], argv.slice(1), {
        env: { ...process.env, ...extraEnv },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      if (stdinText !== null) child.stdin.end(stdinText);
      else child.stdin.end();
      child.on("error", reject);
      child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
    });
  }

  function claudeEnv(extraEnv = {}) {
    return {
      GROKBOT_CONFIG: cliConfig,
      GROKBOT_WEBHOOK_URL: "",
      GROKBOT_WEBHOOK_SECRET: "",
      GROKBOT_DEDUPE_DIR: claudeDedupeDir,
      GROKBOT_CLAUDE_BIN: fakeClaude,
      ...extraEnv,
    };
  }

  function runClaudeCli(args, extraEnv = {}, stdinText = null) {
    return runProcessAsync([process.execPath, CLAUDE_CLI_MJS, ...args], claudeEnv(extraEnv), stdinText);
  }

  function runAgentsCli(args, extraEnv = {}, stdinText = null) {
    return runProcessAsync([process.execPath, AGENTS_CLI_MJS, ...args], claudeEnv(extraEnv), stdinText);
  }

  function runHook(input, extraEnv = {}) {
    const stdinText = typeof input === "string" ? input : JSON.stringify(input);
    return runProcessAsync(
      [process.execPath, CLAUDE_HOOK_MJS],
      claudeEnv({ GROKBOT_DISPATCHED: "1", ...extraEnv }),
      stdinText,
    );
  }

  check("claude dispatch unit: buildClaudeArgs + GROKBOT_CLAUDE_BIN override", async () => {
    const dispatchModule = await import(CLAUDE_DISPATCH_MJS);
    const args = dispatchModule.buildClaudeArgs({
      promptText: "hello claude",
      model: "test-model",
      permissionMode: "plan",
      maxTurns: 3,
    });
    assert.equal(args[0], "-p");
    assert.equal(args[1], "hello claude");
    assert.ok(args.includes("--output-format"));
    assert.ok(args.includes("stream-json"));
    assert.ok(args.includes("--verbose"));
    assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), ["--model", "test-model"]);
    assert.ok(args.includes("--permission-mode"));
    assert.ok(args.includes("plan"));
    assert.ok(args.includes("--max-turns"));
    assert.equal(dispatchModule.resolveClaudeBin({ GROKBOT_CLAUDE_BIN: "/x/custom-claude" }), "/x/custom-claude");
  });

  await checkAsync("cli(grok-claude): dispatch --dry-run redacts prompt and shows stream-json command", async () => {
    const result = await runClaudeCli([
      "dispatch", "--dry-run", "--dir", projDir, "--title", "Claude Dry",
      "--prompt", "dry-run-secret-prompt-text", "--model", "test-model",
      "--permission-mode", "plan", "--max-turns", "2",
    ]);
    assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.dryRun, true);
    assert.equal(out.backend, "claude-code");
    assert.equal(out.pid, null);
    assert.equal(out.claudeBin, fakeClaude);
    assert.ok(out.command.includes("-p"));
    assert.ok(out.command.includes("--output-format"));
    assert.ok(out.command.includes("stream-json"));
    assert.ok(out.command.includes("--verbose"));
    assert.ok(out.command.includes("--permission-mode"));
    assert.ok(!result.stdout.includes("dry-run-secret-prompt-text"), "dry-run redacts prompt body");
  });

  await checkAsync("cli(grok-claude): dispatch spawns detached claude -p and logs output", async () => {
    const claudeLogDir = join(tmpRoot, "claude-logs");
    const result = await runClaudeCli([
      "dispatch", "--dir", projDir, "--title", "Claude Real Task",
      "--prompt", `@${promptFile}`, "--log-dir", claudeLogDir,
      "--model", "test-model", "--permission-mode", "plan", "--max-turns", "3",
    ]);
    assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.backend, "claude-code");
    assert.ok(Number.isInteger(out.pid) && out.pid > 0, "pid present");
    assert.equal(out.dir, projDir);
    assert.equal(out.title, "Claude Real Task");
    assert.equal(out.claudeBin, fakeClaude);
    assert.equal(out.promptSource, promptFile);
    assert.ok(existsSync(out.logFile), "logFile exists");
    assert.ok(!result.stdout.includes("请修复这个 bug"), "prompt not echoed to stdout JSON");
    const logContent = await waitFor(() => {
      const text = readFileSync(out.logFile, "utf8");
      return text.includes("FAKE-CLAUDE-ARGS") ? text : null;
    });
    assert.ok(logContent, "log contains fake claude output");
    assert.match(logContent, /Claude Real Task/);
    assert.match(logContent, /--output-format stream-json --verbose/);
    assert.match(logContent, /--permission-mode plan/);
    assert.match(logContent, /--max-turns 3/);
    assert.match(logContent, /请修复这个 bug/);
    assert.match(logContent, /FAKE-CLAUDE-ENV: DISPATCHED=1 TITLE=Claude Real Task/);
  });

  await checkAsync("cli(grok-claude): dispatch validates dir, prompt, and max-turns", async () => {
    const missingDir = await runClaudeCli(["dispatch", "--dir", join(tmpRoot, "nope"), "--title", "t", "--prompt", "hi"]);
    assert.equal(missingDir.status, 1);
    assert.equal(JSON.parse(missingDir.stdout).ok, false);

    const missingPrompt = await runClaudeCli(["dispatch", "--dir", projDir, "--title", "t"]);
    assert.equal(missingPrompt.status, 1);
    assert.match(JSON.parse(missingPrompt.stdout).error, /--prompt/);

    const badTurns = await runClaudeCli(["dispatch", "--dir", projDir, "--title", "t", "--prompt", "hi", "--max-turns", "0"]);
    assert.equal(badTurns.status, 1);
    assert.match(JSON.parse(badTurns.stdout).error, /--max-turns/);

    const missingFile = await runClaudeCli(["dispatch", "--dir", projDir, "--title", "t", "--prompt", `@${join(tmpRoot, "absent.md")}`]);
    assert.equal(missingFile.status, 1);
    assert.match(JSON.parse(missingFile.stdout).error, /cannot read prompt file/);
  });

  await checkAsync("cli(grok-claude): status reports binary, config, hooks state without leaking secret", async () => {
    const settingsPath = join(tmpRoot, "claude-status-settings.json");
    const result = await runClaudeCli(["status", "--dir", projDir, "--settings", settingsPath]);
    assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.backend, "claude-code");
    assert.equal(out.claude.found, true);
    assert.match(out.claude.version, /2\.0\.0/);
    assert.equal(out.claudeBin, fakeClaude);
    assert.equal(out.config.secretConfigured, true);
    assert.equal(out.settingsPath, settingsPath);
    assert.equal(out.hooksInstalled, false);
    assert.ok(!result.stdout.includes("cli-secret"), "secret never printed");
  });

  await checkAsync("cli(grok-claude): test-webhook posts normalized payload with bearer auth", async () => {
    const before = captured.length;
    const result = await runClaudeCli(["test-webhook", "--dir", projDir]);
    assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.backend, "claude-code");
    assert.equal(out.status, 200);
    assert.ok(!result.stdout.includes("cli-secret"), "secret never printed");
    const got = await waitFor(() => captured.slice(before).find((r) => r.json?.event === "test" && r.json?.backend === "claude-code"));
    assert.ok(got, "claude test webhook captured");
    assert.equal(got.headers.authorization, "Bearer cli-secret");
    assert.equal(got.json.source, "grokbot-agents");
    assert.equal(got.json.sessionId, "test");
    assert.equal(got.json.projectDir, projDir);
    assert.equal(got.json.version, "0.5.2");
    assert.match(got.json.title, /grok-claude test-webhook/);
  });

  // Claude hook stdin fixtures (real-shaped Stop / Notification payloads).
  const transcriptPath = join(tmpRoot, "transcript.jsonl");
  writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ type: "user", message: { role: "user", content: "fix the bug" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Claude finished the task and added tests." }] } }),
    ].join("\n") + "\n",
  );
  const stopPayload = {
    session_id: "claude-ses_1",
    transcript_path: transcriptPath,
    cwd: projDir,
    permission_mode: "default",
    hook_event_name: "Stop",
    stop_hook_active: false,
  };

  await checkAsync("hook: Stop maps to completed with transcript summary, bearer auth, normalized fields", async () => {
    const before = captured.length;
    const result = await runHook(stopPayload);
    assert.equal(result.status, 0, `hook must exit 0, stderr=${result.stderr}`);
    assert.equal(result.stdout, "", "hook stays silent on stdout");
    const got = await waitFor(() => captured.slice(before).find((r) => r.json?.sessionId === "claude-ses_1"));
    assert.ok(got, "Stop webhook captured");
    assert.equal(got.headers.authorization, "Bearer cli-secret");
    assert.equal(got.json.event, "completed");
    assert.equal(got.json.backend, "claude-code");
    assert.equal(got.json.source, "grokbot-agents");
    assert.equal(got.json.version, "0.5.2");
    assert.equal(got.json.projectDir, projDir);
    assert.match(got.json.summary, /Claude finished the task/);
    assert.ok(got.json.title, "title present");
  });

  await checkAsync("hook: duplicate Stop delivery is deduped across processes", async () => {
    const before = captured.slice().filter((r) => r.json?.sessionId === "claude-ses_1" && r.json?.event === "completed").length;
    assert.equal(before, 1);
    const result = await runHook(stopPayload);
    assert.equal(result.status, 0);
    await sleep(500);
    const after = captured.filter((r) => r.json?.sessionId === "claude-ses_1" && r.json?.event === "completed").length;
    assert.equal(after, 1, "identical Stop redelivery must not POST again");
  });

  await checkAsync("hook: Notification (permission prompt) maps to permission_required", async () => {
    const before = captured.length;
    const result = await runHook({
      session_id: "claude-ses_2",
      cwd: projDir,
      hook_event_name: "Notification",
      message: "Claude Code needs your permission to edit this file",
      notification_type: "permission_prompt",
    });
    assert.equal(result.status, 0);
    const got = await waitFor(() => captured.slice(before).find((r) => r.json?.sessionId === "claude-ses_2"));
    assert.ok(got, "Notification webhook captured");
    assert.equal(got.headers.authorization, "Bearer cli-secret");
    assert.equal(got.json.event, "permission_required");
    assert.equal(got.json.backend, "claude-code");
    assert.equal(got.json.source, "grokbot-agents");
    assert.match(got.json.summary, /needs your permission/);
  });

  await checkAsync("hook: SubagentStop is ignored and invalid stdin stays silent exit 0", async () => {
    const before = captured.length;
    const sub = await runHook({
      session_id: "claude-ses_sub",
      cwd: projDir,
      hook_event_name: "SubagentStop",
      transcript_path: transcriptPath,
    });
    assert.equal(sub.status, 0);
    const invalid = await runHook("{not valid json");
    assert.equal(invalid.status, 0);
    const empty = await runHook("");
    assert.equal(empty.status, 0);
    await sleep(300);
    assert.equal(captured.length, before, "no webhook for SubagentStop / invalid stdin");
  });

  await checkAsync("hook: missing secret and unreachable webhook stay silent with exit 0", async () => {
    const before = captured.length;
    const noSecret = await runHook(
      { session_id: "claude-ses_nosecret", cwd: projDir, hook_event_name: "Stop", transcript_path: transcriptPath, stop_hook_active: false },
      { GROKBOT_CONFIG: cliConfigEmpty },
    );
    assert.equal(noSecret.status, 0, "missing secret must exit 0");

    const downConfig = join(tmpRoot, "config-down.json");
    writeFileSync(downConfig, JSON.stringify({ webhookUrl: "http://127.0.0.1:1/hook", webhookSecret: "down-secret" }));
    const down = await runHook(
      { session_id: "claude-ses_down", cwd: projDir, hook_event_name: "Stop", transcript_path: transcriptPath, stop_hook_active: false },
      { GROKBOT_CONFIG: downConfig },
    );
    assert.equal(down.status, 0, "unreachable webhook must exit 0");
    await sleep(300);
    assert.equal(captured.length, before, "silent failures send nothing");
  });

  // install-hooks: safe merge / dry-run / idempotency / uninstall.
  function runInstallHooksCli(args) {
    return spawnSync(process.execPath, [CLAUDE_CLI_MJS, "install-hooks", ...args], {
      encoding: "utf8",
      env: { ...process.env, ...claudeEnv() },
    });
  }

  const hookSettingsPath = join(tmpRoot, "claude-settings", "settings.json");
  mkdirSync(dirname(hookSettingsPath), { recursive: true });
  writeFileSync(hookSettingsPath, JSON.stringify({
    model: "opus",
    permissions: { allow: ["Bash(git status)"] },
    hooks: {
      PreToolUse: [{ hooks: [{ type: "command", command: "echo user-pretool" }] }],
      Stop: [{ hooks: [{ type: "command", command: "echo keep-me" }] }],
    },
  }, null, 2) + "\n");

  await checkAsync("install-hooks: merges into existing settings preserving user config, dry-run writes nothing", async () => {
    const beforeRaw = readFileSync(hookSettingsPath, "utf8");

    const dry = runInstallHooksCli(["--settings", hookSettingsPath, "--dry-run"]);
    assert.equal(dry.status, 0, `stdout=${dry.stdout} stderr=${dry.stderr}`);
    const dryOut = JSON.parse(dry.stdout);
    assert.equal(dryOut.dryRun, true);
    assert.equal(dryOut.changed, true);
    assert.equal(readFileSync(hookSettingsPath, "utf8"), beforeRaw, "dry-run must not write");

    const installed = runInstallHooksCli(["--settings", hookSettingsPath]);
    assert.equal(installed.status, 0, `stdout=${installed.stdout} stderr=${installed.stderr}`);
    const installedOut = JSON.parse(installed.stdout);
    assert.equal(installedOut.ok, true);
    assert.equal(installedOut.changed, true);

    const settings = JSON.parse(readFileSync(hookSettingsPath, "utf8"));
    assert.equal(settings.model, "opus", "unrelated setting preserved");
    assert.deepEqual(settings.permissions, { allow: ["Bash(git status)"] }, "permissions preserved");
    assert.match(JSON.stringify(settings.hooks.PreToolUse), /echo user-pretool/, "user PreToolUse hook preserved");
    assert.match(JSON.stringify(settings.hooks.Stop), /echo keep-me/, "user Stop hook preserved");
    for (const eventName of ["Stop", "Notification", "SubagentStop"]) {
      const joined = JSON.stringify(settings.hooks[eventName] ?? []);
      assert.match(joined, /adapters\/claude-code\/hook\.mjs/, `${eventName} grokbot hook installed`);
      assert.match(joined, /"type":"command"/, `${eventName} hook is a command hook`);
    }

    const statusAfter = await runClaudeCli(["status", "--dir", projDir, "--settings", hookSettingsPath]);
    assert.equal(JSON.parse(statusAfter.stdout).hooksInstalled, true);
  });

  await checkAsync("install-hooks: idempotent reinstall, then --uninstall removes only grokbot entries", async () => {
    const beforeRaw = readFileSync(hookSettingsPath, "utf8");
    const again = runInstallHooksCli(["--settings", hookSettingsPath]);
    assert.equal(again.status, 0);
    assert.equal(JSON.parse(again.stdout).changed, false, "second install is a no-op");
    assert.equal(readFileSync(hookSettingsPath, "utf8"), beforeRaw, "file byte-identical after reinstall");

    const dryUninstall = runInstallHooksCli(["--settings", hookSettingsPath, "--uninstall", "--dry-run"]);
    assert.equal(JSON.parse(dryUninstall.stdout).changed, true);
    assert.equal(readFileSync(hookSettingsPath, "utf8"), beforeRaw, "dry-run uninstall writes nothing");

    const uninstalled = runInstallHooksCli(["--settings", hookSettingsPath, "--uninstall"]);
    assert.equal(uninstalled.status, 0);
    assert.equal(JSON.parse(uninstalled.stdout).action, "uninstall");
    const settings = JSON.parse(readFileSync(hookSettingsPath, "utf8"));
    assert.equal(settings.model, "opus");
    assert.match(JSON.stringify(settings.hooks.Stop), /echo keep-me/, "user Stop hook survives uninstall");
    assert.ok(!JSON.stringify(settings.hooks ?? {}).includes("claude-code/hook.mjs"), "grokbot entries removed");
    assert.equal(settings.hooks.Notification, undefined, "emptied event removed");

    const againUninstall = runInstallHooksCli(["--settings", hookSettingsPath, "--uninstall"]);
    assert.equal(JSON.parse(againUninstall.stdout).changed, false, "second uninstall is a no-op");
  });

  check("install-hooks: creates a missing settings.json (and parents) from scratch", () => {
    const freshPath = join(tmpRoot, "brand-new", "nested", "settings.json");
    const result = spawnSync(process.execPath, [CLAUDE_INSTALL_HOOKS_MJS, "--settings", freshPath], {
      encoding: "utf8",
      env: { ...process.env, ...claudeEnv() },
    });
    assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    const settings = JSON.parse(readFileSync(freshPath, "utf8"));
    assert.match(JSON.stringify(settings.hooks.Stop), /hook\.mjs/);
    assert.match(JSON.stringify(settings.hooks.Notification), /hook\.mjs/);
    assert.match(JSON.stringify(settings.hooks.SubagentStop), /hook\.mjs/);
  });

  await checkAsync("grok-agents: routes positional backend and --backend flag to the right CLI", async () => {
    const positional = await runAgentsCli(["claude", "dispatch", "--dry-run", "--dir", projDir, "--title", "Unified", "--prompt", "hi"]);
    assert.equal(positional.status, 0, `stdout=${positional.stdout} stderr=${positional.stderr}`);
    const positionalOut = JSON.parse(positional.stdout);
    assert.equal(positionalOut.backend, "claude-code");
    assert.equal(positionalOut.dryRun, true);

    const flagged = await runAgentsCli(["--backend", "claude-code", "dispatch", "--dry-run", "--dir", projDir, "--title", "Unified2", "--prompt", "hi"]);
    assert.equal(flagged.status, 0, `stdout=${flagged.stdout} stderr=${flagged.stderr}`);
    assert.equal(JSON.parse(flagged.stdout).backend, "claude-code");

    const flaggedEquals = await runAgentsCli(["--backend=claude", "--version"]);
    assert.equal(flaggedEquals.status, 0);
    assert.match(flaggedEquals.stdout, /grok-claude 0\.5\.2/);

    const opencodeVersion = await runAgentsCli(["opencode", "--version"]);
    assert.equal(opencodeVersion.status, 0);
    assert.match(opencodeVersion.stdout, /grok-opencode 0\.5\.2/);
  });

  check("grok-agents: --help/--version handled locally, unknown backend exits 2", () => {
    const help = spawnSync(process.execPath, [AGENTS_CLI_MJS, "--help"], { encoding: "utf8", env: { ...process.env, ...claudeEnv() } });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--backend/);
    assert.match(help.stdout, /opencode/);
    assert.match(help.stdout, /claude/);

    const version = spawnSync(process.execPath, [AGENTS_CLI_MJS, "--version"], { encoding: "utf8", env: { ...process.env, ...claudeEnv() } });
    assert.equal(version.status, 0);
    assert.match(version.stdout, /grok-agents 0\.5\.2/);

    const unknown = spawnSync(process.execPath, [AGENTS_CLI_MJS, "codex", "--version"], { encoding: "utf8", env: { ...process.env, ...claudeEnv() } });
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /unknown backend/);
  });

  check("launchers + adapter scripts: grok-claude/grok-agents --version and dispatch.mjs --dry-run", () => {
    for (const [launcher, pattern] of [
      [CLAUDE_LAUNCHER, /grok-claude 0\.5\.2/],
      [AGENTS_LAUNCHER, /grok-agents 0\.5\.2/],
    ]) {
      try { chmodSync(launcher, 0o755); } catch { /* best effort */ }
      const result = spawnSync(launcher, ["--version"], { encoding: "utf8", env: { ...process.env, ...claudeEnv() } });
      assert.equal(result.status, 0, `${launcher} --version stderr=${result.stderr}`);
      assert.match(result.stdout, pattern);
    }

    const script = spawnSync(process.execPath, [CLAUDE_DISPATCH_MJS, "dispatch", "--dry-run", "--dir", projDir, "--title", "Script", "--prompt", "hi"], {
      encoding: "utf8",
      env: { ...process.env, ...claudeEnv() },
    });
    assert.equal(script.status, 0, `stdout=${script.stdout} stderr=${script.stderr}`);
    assert.equal(JSON.parse(script.stdout).backend, "claude-code");

    const claudeHelp = spawnSync(process.execPath, [CLAUDE_CLI_MJS, "--help"], { encoding: "utf8", env: { ...process.env, ...claudeEnv() } });
    assert.equal(claudeHelp.status, 0);
    for (const word of ["dispatch", "status", "install-hooks", "test-webhook"]) {
      assert.match(claudeHelp.stdout, new RegExp(word));
    }
  });

  check("install.sh: sandbox install links all three CLIs, preserves configs (fresh + legacy)", () => {
    const installSh = join(ROOT, "install.sh");

    // Fresh home: creates grokbot-agents config, links every CLI.
    const home1 = join(tmpRoot, "install-home-fresh");
    mkdirSync(home1, { recursive: true });
    const env1 = {
      ...process.env,
      HOME: home1,
      XDG_CONFIG_HOME: join(home1, ".config"),
      XDG_STATE_HOME: join(home1, ".local", "state"),
    };
    delete env1.GROKBOT_CONFIG;
    const run1 = spawnSync("bash", [installSh], { encoding: "utf8", env: env1, timeout: 30_000 });
    assert.equal(run1.status, 0, `stdout=${run1.stdout} stderr=${run1.stderr}`);
    for (const name of ["grok-opencode", "grok-claude", "grok-agents"]) {
      const link = join(home1, ".local", "bin", name);
      assert.ok(existsSync(link), `${name} linked`);
      assert.ok(readlinkSync(link).includes(join("bin", name)), `${name} points at repo bin`);
    }
    const freshConfig = join(home1, ".config", "grokbot-agents", "config.json");
    assert.ok(existsSync(freshConfig), "fresh grokbot-agents config created");
    assert.equal(statSync(freshConfig).mode & 0o777, 0o600);
    assert.ok(existsSync(join(home1, ".config", "opencode", "plugins", "grokbot-opencode-bridge", "index.js")), "opencode plugin installed");

    // Re-run preserves a sentinel secret in the fresh config.
    const sentinel = JSON.parse(readFileSync(freshConfig, "utf8"));
    sentinel.webhookSecret = "sentinel-not-a-real-secret";
    writeFileSync(freshConfig, JSON.stringify(sentinel));
    const run2 = spawnSync("bash", [installSh], { encoding: "utf8", env: env1, timeout: 30_000 });
    assert.equal(run2.status, 0, `stdout=${run2.stdout} stderr=${run2.stderr}`);
    assert.equal(JSON.parse(readFileSync(freshConfig, "utf8")).webhookSecret, "sentinel-not-a-real-secret", "existing config never overwritten");

    // Legacy-only home: legacy config preserved, no new config forced.
    const home2 = join(tmpRoot, "install-home-legacy");
    const legacyDir2 = join(home2, ".config", "grokbot-opencode-bridge");
    mkdirSync(legacyDir2, { recursive: true });
    writeFileSync(join(legacyDir2, "config.json"), JSON.stringify({ webhookUrl: HOOK_URL, webhookSecret: "legacy-sentinel" }));
    const env2 = { ...env1, HOME: home2, XDG_CONFIG_HOME: join(home2, ".config"), XDG_STATE_HOME: join(home2, ".local", "state") };
    const run3 = spawnSync("bash", [installSh], { encoding: "utf8", env: env2, timeout: 30_000 });
    assert.equal(run3.status, 0, `stdout=${run3.stdout} stderr=${run3.stderr}`);
    assert.equal(JSON.parse(readFileSync(join(legacyDir2, "config.json"), "utf8")).webhookSecret, "legacy-sentinel", "legacy config preserved");
    assert.ok(!existsSync(join(home2, ".config", "grokbot-agents", "config.json")), "no forced new config when legacy exists");
  });

  await checkAsync("hook: manual interactive session (no GROKBOT_DISPATCHED) is skipped silently, opt-in GROKBOT_CLAUDE_HOOK_ALL=1 notifies", async () => {
    const before = captured.length;
    const manualStop = await runHook(
      {
        session_id: "claude-ses_manual",
        cwd: projDir,
        hook_event_name: "Stop",
        transcript_path: transcriptPath,
        stop_hook_active: false,
      },
      { GROKBOT_DISPATCHED: "", GROKBOT_CLAUDE_HOOK_ALL: "" },
    );
    assert.equal(manualStop.status, 0, "manual session must exit 0");
    assert.equal(manualStop.stdout, "", "manual session stays silent");
    await sleep(300);
    assert.equal(captured.length, before, "manual interactive session must not fire webhook");

    const optIn = await runHook(
      {
        session_id: "claude-ses_optin",
        cwd: projDir,
        hook_event_name: "Stop",
        transcript_path: transcriptPath,
        stop_hook_active: false,
      },
      { GROKBOT_DISPATCHED: "", GROKBOT_CLAUDE_HOOK_ALL: "1" },
    );
    assert.equal(optIn.status, 0);
    const gotOptIn = await waitFor(() =>
      captured.slice(before).find((r) => r.json?.sessionId === "claude-ses_optin"),
    );
    assert.ok(gotOptIn, "GROKBOT_CLAUDE_HOOK_ALL=1 sends webhook");

    const withTitle = await runHook(
      {
        session_id: "claude-ses_title",
        cwd: projDir,
        hook_event_name: "Stop",
        transcript_path: transcriptPath,
        stop_hook_active: false,
      },
      { GROKBOT_DISPATCHED: "1", GROKBOT_DISPATCH_TITLE: "Custom Dispatch Title" },
    );
    assert.equal(withTitle.status, 0);
    const gotTitle = await waitFor(() =>
      captured.slice(before).find((r) => r.json?.sessionId === "claude-ses_title"),
    );
    assert.ok(gotTitle, "dispatched session with title captured");
    assert.equal(gotTitle.json.title, "Custom Dispatch Title");
  });

  check("install-hooks: command uses absolute process.execPath instead of bare node", () => {
    const absSettings = join(tmpRoot, "abs-node-settings.json");
    const result = spawnSync(process.execPath, [CLAUDE_INSTALL_HOOKS_MJS, "--settings", absSettings], {
      encoding: "utf8",
      env: { ...process.env, ...claudeEnv() },
    });
    assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    const out = JSON.parse(result.stdout);
    const expectedPrefix = `"${process.execPath.replace(/\\/g, "/")}" "`;
    assert.ok(out.command.startsWith(expectedPrefix), `expected absolute node path prefix ${expectedPrefix}, got ${out.command}`);
  });

  await checkAsync("unified init: grok-agents init and grok-claude init write 0600 shared config and verify webhook", async () => {
    const agentsInitCfg = join(tmpRoot, "agents-init", "config.json");
    const before = captured.length;
    const resAgents = await runAgentsCli(
      ["init", "--webhook-url", HOOK_URL, "--webhook-secret-stdin", "--config", agentsInitCfg, "--json"],
      { GROKBOT_OPENCODE_BIN: fakeBin },
      "agents-secret-789\n",
    );
    assert.equal(resAgents.status, 0, `stdout=${resAgents.stdout} stderr=${resAgents.stderr}`);
    const outAgents = JSON.parse(resAgents.stdout);
    assert.equal(outAgents.ok, true);
    assert.equal(outAgents.configPath, agentsInitCfg);
    assert.equal(outAgents.webhookTest.ok, true);
    assert.ok(!resAgents.stdout.includes("agents-secret-789"), "secret never printed");
    assert.equal(statSync(agentsInitCfg).mode & 0o777, 0o600);

    const claudeInitCfg = join(tmpRoot, "claude-init", "config.json");
    const resClaude = await runClaudeCli(
      ["init", "--webhook-url", HOOK_URL, "--webhook-secret-stdin", "--config", claudeInitCfg, "--json"],
      {},
      "claude-secret-789\n",
    );
    assert.equal(resClaude.status, 0, `stdout=${resClaude.stdout} stderr=${resClaude.stderr}`);
    const outClaude = JSON.parse(resClaude.stdout);
    assert.equal(outClaude.ok, true);
    assert.equal(outClaude.backend, "claude-code");
    assert.equal(outClaude.configPath, claudeInitCfg);
    assert.equal(outClaude.webhookTest.ok, true);
    assert.ok(!resClaude.stdout.includes("claude-secret-789"), "secret never printed");
    assert.equal(statSync(claudeInitCfg).mode & 0o777, 0o600);

    const got = await waitFor(() =>
      captured.slice(before).find((r) => r.headers.authorization === "Bearer claude-secret-789"),
    );
    assert.ok(got, "grok-claude init test webhook captured");
  });

  await checkAsync("regression(P1): fresh install -> grok-opencode init -> grok-claude & plugin share grokbot-agents/config.json", async () => {
    const freshHome = join(tmpRoot, "e2e-fresh-home");
    mkdirSync(freshHome, { recursive: true });
    const freshXdg = join(freshHome, ".config");
    const freshState = join(freshHome, ".local", "state");
    const baseEnv = {
      ...process.env,
      HOME: freshHome,
      XDG_CONFIG_HOME: freshXdg,
      XDG_STATE_HOME: freshState,
      GROKBOT_WEBHOOK_URL: "",
      GROKBOT_WEBHOOK_SECRET: "",
      GROKBOT_OPENCODE_BIN: fakeBin,
      GROKBOT_CLAUDE_BIN: fakeClaude,
      GROKBOT_DEDUPE_DIR: join(freshState, "dedupe"),
    };
    delete baseEnv.GROKBOT_CONFIG;

    const installRun = spawnSync("bash", [join(ROOT, "install.sh")], {
      encoding: "utf8",
      env: baseEnv,
      timeout: 30_000,
    });
    assert.equal(installRun.status, 0, `install.sh failed: ${installRun.stderr}`);

    // Run grok-opencode init WITHOUT --config; it must update ~/.config/grokbot-agents/config.json
    const initRun = await runProcessAsync(
      [process.execPath, CLI_MJS, "init", "--webhook-url", HOOK_URL, "--webhook-secret-stdin", "--no-test", "--json"],
      baseEnv,
      "shared-e2e-secret\n",
    );
    assert.equal(initRun.status, 0, `init failed: stdout=${initRun.stdout} stderr=${initRun.stderr}`);
    const expectedSharedPath = join(freshXdg, "grokbot-agents", "config.json");
    assert.equal(JSON.parse(initRun.stdout).configPath, expectedSharedPath);

    // grok-claude test-webhook WITHOUT --config must read the exact same shared file
    const before = captured.length;
    const claudePing = await runProcessAsync(
      [process.execPath, CLAUDE_CLI_MJS, "test-webhook", "--dir", projDir],
      baseEnv,
    );
    assert.equal(claudePing.status, 0, `grok-claude test-webhook failed: stdout=${claudePing.stdout} stderr=${claudePing.stderr}`);
    assert.equal(JSON.parse(claudePing.stdout).configPath, expectedSharedPath);
    const got = await waitFor(() =>
      captured.slice(before).find((r) => r.headers.authorization === "Bearer shared-e2e-secret"),
    );
    assert.ok(got, "grok-claude read shared config written by grok-opencode init");
  });

  check("manifest: .cursor-plugin/plugin.json is synced to v0.5.2 with valid skills", () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, ".cursor-plugin", "plugin.json"), "utf8"));
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    assert.equal(manifest.version, pkg.version);
    assert.equal(manifest.displayName, "Grokbot Agents");
    assert.ok(Array.isArray(manifest.skills) && manifest.skills.length >= 2);
    assert.ok(manifest.skills.includes("skills/opencode-bridge"));
    assert.ok(manifest.skills.includes("skills/claude-code-bridge"));
    for (const skillDir of manifest.skills) {
      assert.ok(existsSync(join(ROOT, skillDir, "SKILL.md")), `missing SKILL.md in ${skillDir}`);
    }
  });
  // --- v0.5.0 tests: ACP JSON-RPC stdio adapter, notify CLI, agent registry, setup-prompt, npm pack ---
  const ACP_CLI_MJS = join(ROOT, "bin", "grok-acp.mjs");
  const MOCK_ACP_AGENT = join(ROOT, "test", "mock-acp-agent.mjs");

  await checkAsync("acp: initialize -> session/new -> session/prompt -> completed webhook", async () => {
    const acpCfg = join(tmpRoot, "acp-basic-config.json");
    writeFileSync(
      acpCfg,
      JSON.stringify({ webhookUrl: HOOK_URL, webhookSecret: "acp-secret-1" }),
      { mode: 0o600 },
    );
    const before = captured.length;
    const res = await runProcessAsync(
      [
        process.execPath,
        ACP_CLI_MJS,
        "dispatch",
        "--cmd",
        `${process.execPath} ${MOCK_ACP_AGENT}`,
        "--agent",
        "mock-acp",
        "--dir",
        projDir,
        "--title",
        "ACP basic task",
        "--prompt",
        "Refactor router module",
        "--config",
        acpCfg,
        "--wait",
      ],
      { ...process.env, GROKBOT_DEDUPE_DIR: join(tmpRoot, "dedupe-acp-1") },
    );
    assert.equal(res.status, 0, `grok-acp dispatch failed: ${res.stdout} ${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.protocol, "acp");
    assert.equal(out.sessionId, "ses_acp_new_001");
    assert.match(out.summary, /ACP handled \(ses_acp_new_001\): Refactor router module/);

    const hook = await waitFor(() =>
      captured.slice(before).find(
        (r) =>
          r.headers.authorization === "Bearer acp-secret-1" &&
          r.json?.event === "completed" &&
          r.json?.protocol === "acp",
      ),
    );
    assert.ok(hook, "expected completed ACP webhook");
    assert.equal(hook.json.backend, "mock-acp");
    assert.equal(hook.json.agent, "mock-acp");
    assert.equal(hook.json.sessionId, "ses_acp_new_001");
  });

  await checkAsync("acp: mid-run session/request_permission fires real-time permission_required webhook", async () => {
    const acpCfg = join(tmpRoot, "acp-perm-config.json");
    writeFileSync(
      acpCfg,
      JSON.stringify({ webhookUrl: HOOK_URL, webhookSecret: "acp-perm-secret" }),
      { mode: 0o600 },
    );
    const before = captured.length;
    const res = await runProcessAsync(
      [
        process.execPath,
        ACP_CLI_MJS,
        "dispatch",
        "--cmd",
        `${process.execPath} ${MOCK_ACP_AGENT}`,
        "--agent",
        "mock-acp",
        "--dir",
        projDir,
        "--title",
        "ACP perm task",
        "--prompt",
        "Please TRIGGER_PERMISSION now",
        "--permission-mode",
        "cancel",
        "--config",
        acpCfg,
        "--wait",
      ],
      { ...process.env, GROKBOT_DEDUPE_DIR: join(tmpRoot, "dedupe-acp-perm") },
    );
    assert.equal(res.status, 0, `grok-acp perm run failed: ${res.stdout} ${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.permissionCount, 1);
    assert.match(out.summary, /Permission outcome: cancelled/);

    const permHook = await waitFor(() =>
      captured.slice(before).find(
        (r) =>
          r.headers.authorization === "Bearer acp-perm-secret" &&
          r.json?.event === "permission_required",
      ),
    );
    assert.ok(permHook, "expected real-time permission_required webhook");
    assert.equal(permHook.json.protocol, "acp");
    assert.match(permHook.json.summary, /rm -rf dist/);
  });

  await checkAsync("acp: multi-turn reply uses session/load with existing sessionId", async () => {
    const acpCfg = join(tmpRoot, "acp-reply-config.json");
    writeFileSync(
      acpCfg,
      JSON.stringify({ webhookUrl: HOOK_URL, webhookSecret: "acp-reply-secret" }),
      { mode: 0o600 },
    );
    const res = await runProcessAsync(
      [
        process.execPath,
        ACP_CLI_MJS,
        "reply",
        "--cmd",
        `${process.execPath} ${MOCK_ACP_AGENT}`,
        "--agent",
        "mock-acp",
        "--session-id",
        "ses_existing_99",
        "--dir",
        projDir,
        "--prompt",
        "Add unit tests too",
        "--config",
        acpCfg,
        "--wait",
      ],
      { ...process.env, GROKBOT_DEDUPE_DIR: join(tmpRoot, "dedupe-acp-reply") },
    );
    assert.equal(res.status, 0, `grok-acp reply failed: ${res.stdout} ${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.sessionId, "ses_existing_99");
    assert.match(out.summary, /ACP handled \(ses_existing_99\): Add unit tests too/);
  });

  await checkAsync("acp: detached dispatch spawns background runner and delivers completed webhook", async () => {
    const acpCfg = join(tmpRoot, "acp-bg-config.json");
    writeFileSync(
      acpCfg,
      JSON.stringify({ webhookUrl: HOOK_URL, webhookSecret: "acp-bg-secret" }),
      { mode: 0o600 },
    );
    const before = captured.length;
    const res = await runProcessAsync(
      [
        process.execPath,
        ACP_CLI_MJS,
        "dispatch",
        "--cmd",
        `${process.execPath} ${MOCK_ACP_AGENT}`,
        "--agent",
        "mock-bg",
        "--dir",
        projDir,
        "--prompt",
        "Background ACP run",
        "--config",
        acpCfg,
      ],
      { ...process.env, GROKBOT_DEDUPE_DIR: join(tmpRoot, "dedupe-acp-bg") },
    );
    assert.equal(res.status, 0, `grok-acp bg dispatch failed: ${res.stdout} ${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.dispatched, true);
    assert.ok(out.pid > 0);

    const hook = await waitFor(
      () =>
        captured.slice(before).find(
          (r) =>
            r.headers.authorization === "Bearer acp-bg-secret" &&
            r.json?.event === "completed",
        ),
      5_000,
    );
    assert.ok(hook, "expected background ACP runner to deliver completed webhook");
    assert.match(hook.json.summary, /Background ACP run/);
  });

  await checkAsync("agents registry: add/list/remove and grok-agents <name> shortcut routing", async () => {
    const regCfg = join(tmpRoot, "agents-reg-config.json");
    writeFileSync(
      regCfg,
      JSON.stringify({ webhookUrl: HOOK_URL, webhookSecret: "reg-secret" }),
      { mode: 0o600 },
    );
    const regEnv = { ...process.env, GROKBOT_CONFIG: regCfg };

    const addRun = await runProcessAsync(
      [
        process.execPath,
        AGENTS_CLI_MJS,
        "agents",
        "add",
        "my-acp",
        "--cmd",
        `${process.execPath} ${MOCK_ACP_AGENT}`,
        "--json",
      ],
      regEnv,
    );
    assert.equal(addRun.status, 0, `agents add failed: ${addRun.stdout} ${addRun.stderr}`);
    assert.equal(JSON.parse(addRun.stdout).ok, true);

    const listRun = await runProcessAsync(
      [process.execPath, AGENTS_CLI_MJS, "agents", "list", "--json"],
      regEnv,
    );
    assert.equal(listRun.status, 0);
    assert.ok(JSON.parse(listRun.stdout).agents["my-acp"]);

    // Shortcut routing: `grok-agents my-acp dispatch --dry-run ...`
    const dryRun = await runProcessAsync(
      [
        process.execPath,
        AGENTS_CLI_MJS,
        "my-acp",
        "dispatch",
        "--dir",
        projDir,
        "--prompt",
        "Dry run test",
        "--dry-run",
      ],
      regEnv,
    );
    assert.equal(dryRun.status, 0, `shortcut dispatch failed: ${dryRun.stdout} ${dryRun.stderr}`);
    const dryOut = JSON.parse(dryRun.stdout);
    assert.equal(dryOut.dryRun, true);
    assert.equal(dryOut.agent, "my-acp");
    assert.equal(dryOut.protocol, "acp");

    const rmRun = await runProcessAsync(
      [process.execPath, AGENTS_CLI_MJS, "agents", "remove", "my-acp", "--json"],
      regEnv,
    );
    assert.equal(rmRun.status, 0);
    assert.equal(JSON.parse(rmRun.stdout).removed, true);
  });

  await checkAsync("notify: grok-agents notify sends normalized webhook, reads stdin, and dedupes", async () => {
    const notifyCfg = join(tmpRoot, "notify-config.json");
    writeFileSync(
      notifyCfg,
      JSON.stringify({ webhookUrl: HOOK_URL, webhookSecret: "notify-secret-1" }),
      { mode: 0o600 },
    );
    const notifyEnv = {
      ...process.env,
      GROKBOT_CONFIG: notifyCfg,
      GROKBOT_DEDUPE_DIR: join(tmpRoot, "dedupe-notify"),
    };
    const before = captured.length;
    const r1 = await runProcessAsync(
      [
        process.execPath,
        AGENTS_CLI_MJS,
        "notify",
        "--agent",
        "nightly-etl",
        "--event",
        "completed",
        "--session-id",
        "job_42",
        "--title",
        "ETL finished",
        "--json",
      ],
      notifyEnv,
      "Loaded 14k rows cleanly\n",
    );
    assert.equal(r1.status, 0, `notify failed: ${r1.stdout} ${r1.stderr}`);
    assert.equal(JSON.parse(r1.stdout).ok, true);

    const got = await waitFor(() =>
      captured.slice(before).find(
        (r) =>
          r.headers.authorization === "Bearer notify-secret-1" &&
          r.json?.protocol === "notify",
      ),
    );
    assert.ok(got, "expected notify webhook");
    assert.equal(got.json.agent, "nightly-etl");
    assert.match(got.json.summary, /Loaded 14k rows cleanly/);

    // Duplicate call within window must dedupe
    const r2 = await runProcessAsync(
      [
        process.execPath,
        AGENTS_CLI_MJS,
        "notify",
        "--agent",
        "nightly-etl",
        "--event",
        "completed",
        "--session-id",
        "job_42",
        "--title",
        "ETL finished",
        "--json",
      ],
      notifyEnv,
      "Loaded 14k rows cleanly\n",
    );
    assert.equal(r2.status, 0);
    assert.equal(JSON.parse(r2.stdout).deduped, true);
  });

  await checkAsync("setup-prompt: grok-agents setup-prompt outputs Grok Bot bootstrap instructions", async () => {
    const res = await runProcessAsync([process.execPath, AGENTS_CLI_MJS, "setup-prompt"], process.env);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /Webhook Routine/);
    assert.match(res.stdout, /grok-agents init/);
  });

  check("packaging: package.json is npm-publishable with valid bin entries", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    assert.equal(pkg.name, "grokbot-agents");
    assert.equal(pkg.version, "0.5.2");
    assert.equal(pkg.private, undefined);
    assert.equal(pkg.bin["grokbot-agents"], "./bin/grok-agents.mjs");
    assert.equal(pkg.publishConfig?.registry, "https://registry.npmjs.org/");
    assert.equal(pkg.publishConfig?.access, "public");
    for (const [binName, relPath] of Object.entries(pkg.bin || {})) {
      assert.ok(existsSync(join(ROOT, relPath)), `missing bin target for ${binName}: ${relPath}`);
    }
    assert.ok(Array.isArray(pkg.files) && pkg.files.includes("adapters/"));
  });

} finally {
  server.close();
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
