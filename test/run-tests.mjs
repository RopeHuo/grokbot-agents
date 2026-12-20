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
  mkdtempSync,
  readFileSync,
  readdirSync,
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
} finally {
  server.close();
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
