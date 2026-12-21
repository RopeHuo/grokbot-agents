// Shared config resolution for grokbot-agents (OpenCode + Claude Code).
//
// Precedence for the config file path, first match wins:
//   1. explicit path argument
//   2. $GROKBOT_CONFIG
//   3. $XDG_CONFIG_HOME/grokbot-agents/config.json   (new, v0.4.0+)
//   4. $XDG_CONFIG_HOME/grokbot-opencode-bridge/config.json (legacy fallback)
//   5. the new grokbot-agents path (default-to-create)
//
// Precedence for webhookUrl / webhookSecret values:
//   url:    GROKBOT_WEBHOOK_URL env > plugin options > config file > placeholder
//   secret: GROKBOT_WEBHOOK_SECRET env > plugin options > config file
//
// The secret is never printed by callers using this module.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const VERSION = "0.4.0";
export const DEFAULT_WEBHOOK_URL =
  "https://api2.cursor.sh/automations/webhook/<your-webhook-id>";
export const CONFIG_DIRNAME = "grokbot-agents";
export const LEGACY_CONFIG_DIRNAME = "grokbot-opencode-bridge";

export function configHome(env = process.env) {
  return env.XDG_CONFIG_HOME || join(homedir(), ".config");
}

export function newConfigPath(env = process.env) {
  return join(configHome(env), CONFIG_DIRNAME, "config.json");
}

export function legacyConfigPath(env = process.env) {
  return join(configHome(env), LEGACY_CONFIG_DIRNAME, "config.json");
}

// Alias names kept short and obvious for callers/tests.
export const grokbotAgentsConfigPath = newConfigPath;
export const legacyGrokbotConfigPath = legacyConfigPath;

export function resolveConfigPath(explicit, env = process.env) {
  const effectiveEnv = env || process.env;
  if (explicit) return resolve(String(explicit));
  if (effectiveEnv.GROKBOT_CONFIG) return effectiveEnv.GROKBOT_CONFIG;
  const fresh = newConfigPath(effectiveEnv);
  if (existsSync(fresh)) return fresh;
  const legacy = legacyConfigPath(effectiveEnv);
  if (existsSync(legacy)) return legacy;
  return fresh;
}

export const configFilePath = resolveConfigPath;
export const getConfigPath = resolveConfigPath;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Load webhook config. Accepts either an explicit path string or an
 * options object: loadConfig(path?) / loadConfig({ config, env,
 * pluginOptions }) / loadConfig({ webhookUrl, webhookSecret }).
 */
export function loadConfig(explicitOrOptions, maybeOptions = {}) {
  let explicitPath;
  let options = isPlainObject(maybeOptions) ? maybeOptions : {};
  if (typeof explicitOrOptions === "string") {
    explicitPath = explicitOrOptions;
  } else if (isPlainObject(explicitOrOptions)) {
    options = { ...explicitOrOptions, ...options };
    explicitPath =
      options.config || options.configPath || options.path || undefined;
  }
  const env = options.env || process.env;
  const pluginOptions = isPlainObject(options.pluginOptions)
    ? options.pluginOptions
    : isPlainObject(options.options)
      ? options.options
      : options.webhookUrl || options.webhookSecret
        ? options
        : {};

  const path = resolveConfigPath(explicitPath, env);
  let file = {};
  let fileExists = false;
  let error;
  try {
    fileExists = existsSync(path);
    if (fileExists) {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      if (isPlainObject(parsed)) file = parsed;
    }
  } catch (err) {
    error = `failed to read config ${path}: ${err.message}`;
  }

  const url =
    env.GROKBOT_WEBHOOK_URL ||
    pluginOptions.webhookUrl ||
    file.webhookUrl ||
    DEFAULT_WEBHOOK_URL;
  const secret = String(
    env.GROKBOT_WEBHOOK_SECRET || pluginOptions.webhookSecret || file.webhookSecret || "",
  );

  const result = {
    path,
    fileExists,
    file,
    url: String(url),
    webhookUrl: String(url),
    secret,
    webhookSecret: secret,
  };
  if (error) result.error = error;
  return result;
}

export const resolveConfig = loadConfig;
export const readConfig = loadConfig;

export function isPlaceholderUrl(rawUrl) {
  return (
    !rawUrl ||
    rawUrl === DEFAULT_WEBHOOK_URL ||
    /<[^>]+>/.test(rawUrl) ||
    /%3c[^%]+%3e/i.test(rawUrl)
  );
}

export function validateWebhookUrl(rawUrl) {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) {
    return { ok: false, error: "webhookUrl is required" };
  }
  if (isPlaceholderUrl(trimmed)) {
    return {
      ok: false,
      error:
        "webhookUrl still contains a placeholder (<your-webhook-id>); paste your actual Grok Bot routine Webhook URL",
    };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      return { ok: false, error: "webhookUrl must use http:// or https://" };
    }
  } catch {
    return { ok: false, error: `invalid webhookUrl: ${trimmed}` };
  }
  return { ok: true, url: trimmed };
}

export function maskUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "(invalid webhookUrl)";
  }
}
