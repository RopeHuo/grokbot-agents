// Shared interactive / scripted `init` wizard for grok-agents,
// grok-opencode, and grok-claude.
//
// Resolves the shared config path via src/core/config.mjs:
//   --config > $GROKBOT_CONFIG > ~/.config/grokbot-agents/config.json
//   > ~/.config/grokbot-opencode-bridge/config.json (legacy fallback)
//
// Writes webhookUrl & webhookSecret with mode 0600 (dir 0700), never
// prints the secret, and optionally verifies delivery via test-webhook.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  VERSION,
  isPlaceholderUrl,
  loadConfig,
  maskUrl,
  resolveConfigPath,
  validateWebhookUrl,
} from "./config.mjs";
import { sendTestWebhook } from "./webhook.mjs";

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function readAllStdin() {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () =>
      resolvePromise(Buffer.concat(chunks).toString("utf8")),
    );
    process.stdin.on("error", rejectPromise);
  });
}

function createLineReader() {
  if (!process.stdin.isTTY) {
    let loaded = false;
    let lines = [];
    let index = 0;
    return {
      async ask(promptText) {
        if (!loaded) {
          const raw = await readAllStdin();
          lines = raw.replace(/\r\n/g, "\n").split("\n");
          loaded = true;
        }
        process.stderr.write(promptText);
        const line = index < lines.length ? lines[index++] : "";
        process.stderr.write("\n");
        return line.trim();
      },
    };
  }

  return {
    ask(promptText, { hidden = false } = {}) {
      return new Promise((resolvePromise) => {
        process.stderr.write(promptText);
        const stdin = process.stdin;
        const wasRaw = stdin.isRaw;
        if (hidden && typeof stdin.setRawMode === "function") {
          stdin.setRawMode(true);
        }
        stdin.resume();
        stdin.setEncoding("utf8");

        let value = "";
        const cleanup = () => {
          stdin.removeListener("data", onData);
          if (hidden && typeof stdin.setRawMode === "function") {
            stdin.setRawMode(Boolean(wasRaw));
          }
          stdin.pause();
        };

        const onData = (chunk) => {
          for (const ch of chunk) {
            if (ch === "\u0003") {
              cleanup();
              process.stderr.write("\n");
              process.exit(130);
            }
            if (ch === "\r" || ch === "\n") {
              cleanup();
              process.stderr.write("\n");
              resolvePromise(value.trim());
              return;
            }
            if (ch === "\u007f" || ch === "\b") {
              if (value.length > 0) {
                value = value.slice(0, -1);
                if (!hidden) process.stderr.write("\b \b");
              }
              continue;
            }
            value += ch;
            if (!hidden) {
              process.stderr.write(ch);
            }
          }
        };

        stdin.on("data", onData);
      });
    },
  };
}

/**
 * Run the shared webhook setup wizard.
 * Returns a numeric process exit code (0 on success, 1 on failure).
 */
export async function runInit(opts = {}, context = {}) {
  const cliName = context.cliName || "grok-agents";
  const backend = context.backend || "all";
  const service = context.service ?? null;
  const claude = context.claude ?? null;
  const jsonMode = Boolean(opts.json);
  const skipTest = Boolean(opts["no-test"]);

  const configPath = resolveConfigPath(opts.config);
  const existing = loadConfig(opts.config);
  const existingUrl =
    existing.file && typeof existing.file.webhookUrl === "string"
      ? existing.file.webhookUrl
      : "";
  const existingSecret =
    existing.file && typeof existing.file.webhookSecret === "string"
      ? existing.file.webhookSecret
      : "";

  const extraMeta = {};
  if (service) extraMeta.service = service;
  if (claude) extraMeta.claude = claude;

  const fail = (error, extra = {}) => {
    if (jsonMode) {
      printJson({
        ok: false,
        backend,
        error,
        configPath,
        ...extraMeta,
        ...extra,
      });
    } else {
      process.stderr.write(`Error: ${error}\n`);
    }
    return 1;
  };

  if (!jsonMode) {
    process.stdout.write(`${cliName} ${VERSION} setup\n\n`);
    if (service) {
      if (service.running) {
        const ver = service.version ? ` v${service.version}` : "";
        const pid = service.pid ? ` (pid ${service.pid})` : "";
        process.stdout.write(`✓ OpenCode service running${ver}${pid}\n`);
      } else if (backend === "opencode") {
        process.stdout.write(
          `! OpenCode background service is not running (binary: ${service.opencodeBin}).\n` +
            `  Start it later with "opencode" or "opencode service restart".\n`,
        );
      } else {
        process.stdout.write(
          `· OpenCode: not running (optional if you only use Claude Code)\n`,
        );
      }
    }
    if (claude) {
      if (claude.found) {
        const ver = claude.version ? ` (${claude.version})` : "";
        const hookNote = claude.hooksInstalled
          ? "hooks installed"
          : 'run "grok-claude install-hooks" to enable callbacks';
        process.stdout.write(`✓ Claude Code found${ver} — ${hookNote}\n`);
      } else if (backend === "claude-code") {
        process.stdout.write(
          `! Claude Code binary not found (checked: ${claude.bin}).\n` +
            `  Install Claude Code or set GROKBOT_CLAUDE_BIN before dispatching.\n`,
        );
      } else {
        process.stdout.write(
          `· Claude Code: not found (optional if you only use OpenCode)\n`,
        );
      }
    }
    if (service || claude) {
      process.stdout.write("\n");
    }
  }

  let webhookUrl =
    typeof opts["webhook-url"] === "string"
      ? opts["webhook-url"].trim()
      : process.env.GROKBOT_WEBHOOK_URL?.trim() || "";

  let webhookSecret = "";
  if (opts["webhook-secret-stdin"]) {
    const stdinRaw = await readAllStdin();
    webhookSecret = stdinRaw.replace(/\r\n/g, "\n").split("\n")[0].trim();
  } else if (typeof opts["webhook-secret"] === "string") {
    webhookSecret = opts["webhook-secret"].trim();
  } else if (process.env.GROKBOT_WEBHOOK_SECRET) {
    webhookSecret = process.env.GROKBOT_WEBHOOK_SECRET.trim();
  }

  const hasExplicitFlags = Boolean(
    opts["webhook-url"] ||
      opts["webhook-secret"] ||
      opts["webhook-secret-stdin"] ||
      jsonMode,
  );

  if (
    !hasExplicitFlags ||
    (!webhookUrl && !jsonMode) ||
    (!webhookSecret && !jsonMode && !opts["webhook-secret-stdin"])
  ) {
    const reader = createLineReader();

    if (!webhookUrl) {
      const defaultHint =
        existingUrl && !isPlaceholderUrl(existingUrl)
          ? ` [${maskUrl(existingUrl)}]`
          : "";
      const enteredUrl = await reader.ask(`Webhook URL${defaultHint}: `);
      webhookUrl =
        enteredUrl || (!isPlaceholderUrl(existingUrl) ? existingUrl : "");
    }

    if (!webhookSecret) {
      const secretHint = existingSecret
        ? " [leave blank to keep existing]"
        : "";
      const enteredSecret = await reader.ask(`Webhook Secret${secretHint}: `, {
        hidden: true,
      });
      webhookSecret = enteredSecret || existingSecret;
    }
  } else {
    if (!webhookUrl && existingUrl && !isPlaceholderUrl(existingUrl)) {
      webhookUrl = existingUrl;
    }
    if (!webhookSecret && existingSecret) {
      webhookSecret = existingSecret;
    }
  }

  const urlCheck = validateWebhookUrl(webhookUrl);
  if (!urlCheck.ok) {
    return fail(urlCheck.error);
  }
  if (!webhookSecret) {
    return fail(
      "webhookSecret is required (pass --webhook-secret-stdin, set GROKBOT_WEBHOOK_SECRET, or run interactively)",
    );
  }

  const configDir = dirname(configPath);
  const nextConfig = {
    ...(existing.file && typeof existing.file === "object"
      ? existing.file
      : {}),
    webhookUrl: urlCheck.url,
    webhookSecret,
  };

  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`, {
      mode: 0o600,
    });
    chmodSync(configPath, 0o600);
  } catch (err) {
    return fail(`failed to write config ${configPath}: ${err.message}`);
  }

  if (!jsonMode) {
    process.stdout.write(`✓ Saved config to ${configPath} (mode 0600)\n`);
  }

  let webhookTest = { skipped: true, ok: true, status: null };
  if (!skipTest) {
    const dir = resolve(opts.dir || process.cwd());
    const testBackend = backend === "all" ? "grok-agents" : backend;
    const res = await sendTestWebhook(
      {
        backend: testBackend,
        projectDir: dir,
        title: `${cliName} test-webhook`,
        summary: `test ping from ${cliName} init`,
      },
      { url: urlCheck.url, secret: webhookSecret, timeoutMs: 15_000 },
    );
    webhookTest = {
      skipped: false,
      ok: res.ok,
      status: res.status,
      error: res.error,
      response: res.response,
    };
    if (!jsonMode) {
      if (res.ok) {
        process.stdout.write(
          `✓ Webhook verified (HTTP ${res.status}) -> ${maskUrl(urlCheck.url)}\n`,
        );
      } else {
        process.stderr.write(
          `✗ Webhook verification failed (${res.error}) -> ${maskUrl(urlCheck.url)}\n`,
        );
      }
    }
  }

  const ok = skipTest ? true : Boolean(webhookTest.ok);
  if (jsonMode) {
    printJson({
      ok,
      backend,
      configPath,
      webhookUrl: maskUrl(urlCheck.url),
      secretConfigured: true,
      ...extraMeta,
      webhookTest,
    });
  } else if (ok) {
    if (backend === "claude-code") {
      process.stdout.write(
        `\nReady! Next steps for Claude Code:\n` +
          `  grok-claude install-hooks\n` +
          `  grok-claude dispatch --dir . --title "Smoke test" --prompt "Say hello"\n`,
      );
    } else if (backend === "opencode") {
      process.stdout.write(
        `\nReady! Try dispatching a task:\n` +
          `  grok-opencode dispatch --dir . --title "Smoke test" --prompt "Say hello"\n`,
      );
    } else {
      process.stdout.write(
        `\nReady! Dispatch a task with either backend:\n` +
          `  OpenCode:    grok-agents opencode dispatch --dir . --title "Smoke test" --prompt "Say hello"\n` +
          `  Claude Code: grok-claude install-hooks && grok-agents claude dispatch --dir . --title "Smoke test" --prompt "Say hello"\n`,
      );
    }
  }
  return ok ? 0 : 1;
}
