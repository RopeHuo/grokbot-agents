// grok-claude install-hooks — merge grokbot-agents hooks into
// ~/.claude/settings.json (or --settings <path>), safely.
//
// Guarantees:
// - Existing user settings, keys, and hook entries are preserved;
//   only entries whose command points at adapters/claude-code/hook.mjs
//   are treated as ours and replaced.
// - Idempotent: running install twice leaves the file byte-identical.
// - --uninstall removes only our entries (and the event/hooks keys
//   when they become empty), leaving everything else untouched.
// - --dry-run writes nothing and reports the planned change.
// - An unparseable existing settings file is never clobbered.
//
// No secret is written into settings.json: hook.mjs resolves the
// shared grokbot-agents config (with legacy fallback) at runtime.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VERSION } from "../../src/core/config.mjs";

export const BACKEND = "claude-code";
export { VERSION };
export const HOOK_EVENTS = ["Stop", "Notification", "SubagentStop"];
export const HOOK_MARKER = "adapters/claude-code/hook.mjs";

export function defaultSettingsPath(env = process.env) {
  void env;
  return join(homedir(), ".claude", "settings.json");
}

export const claudeSettingsPath = defaultSettingsPath;

export function defaultHookPath() {
  return join(dirname(fileURLToPath(import.meta.url)), "hook.mjs");
}

export function hookCommand(
  hookPath = defaultHookPath(),
  nodeBin = process.execPath,
) {
  const escapedNode = String(nodeBin || "node")
    .replace(/\\/g, "/")
    .replace(/"/g, '\\"');
  const escapedHook = String(hookPath)
    .replace(/\\/g, "/")
    .replace(/"/g, '\\"');
  return `"${escapedNode}" "${escapedHook}"`;
}

export function isGrokbotHookEntry(entry) {
  try {
    const text = JSON.stringify(entry ?? "").replace(/\\/g, "/");
    return (
      text.includes(HOOK_MARKER) || text.includes("claude-code/hook.mjs")
    );
  } catch {
    return false;
  }
}

export function buildHookEntries(hookPath = defaultHookPath()) {
  const command = hookCommand(hookPath);
  return Object.fromEntries(
    HOOK_EVENTS.map((event) => [
      event,
      [{ hooks: [{ type: "command", command }] }],
    ]),
  );
}

export const grokbotHookEntries = buildHookEntries;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cloneSettings(settings) {
  if (!isPlainObject(settings)) return {};
  return JSON.parse(JSON.stringify(settings));
}

/** Remove only grokbot-agents entries from a settings object (clone). */
export function removeGrokbotHooks(settings) {
  const next = cloneSettings(settings);
  if (!isPlainObject(next.hooks)) return next;
  for (const event of Object.keys(next.hooks)) {
    const entries = next.hooks[event];
    if (!Array.isArray(entries)) continue;
    const kept = entries.filter((entry) => !isGrokbotHookEntry(entry));
    if (kept.length === 0) delete next.hooks[event];
    else next.hooks[event] = kept;
  }
  if (Object.keys(next.hooks).length === 0) delete next.hooks;
  return next;
}

export const withoutGrokbotHooks = removeGrokbotHooks;

/** Merge grokbot-agents entries into a settings object (clone). */
export function mergeGrokbotHooks(settings, hookPath = defaultHookPath()) {
  const next = removeGrokbotHooks(settings);
  if (!isPlainObject(next.hooks)) next.hooks = {};
  const entries = buildHookEntries(hookPath);
  for (const event of HOOK_EVENTS) {
    const existing = Array.isArray(next.hooks[event]) ? next.hooks[event] : [];
    next.hooks[event] = [...existing, ...entries[event]];
  }
  return next;
}

export const mergeSettings = mergeGrokbotHooks;
export const mergeGrokbotSettings = mergeGrokbotHooks;

function resolveSettingsPath(options) {
  const raw =
    (typeof options.settings === "string" && options.settings) ||
    (typeof options.settingsPath === "string" && options.settingsPath) ||
    (typeof options.path === "string" && options.path) ||
    "";
  if (raw) return resolve(raw);
  return defaultSettingsPath(options.env || process.env);
}

/**
 * Install (or with `uninstall: true`, remove) the grokbot-agents
 * Claude Code hooks. Returns a result object; never throws for
 * expected conditions (missing file, invalid JSON, dry-run).
 */
export function installHooks(options = {}) {
  const settingsPath = resolveSettingsPath(options);
  const hookPath = options.hookPath || defaultHookPath();
  const uninstall = Boolean(options.uninstall);
  const dryRun = Boolean(options.dryRun ?? options["dry-run"]);
  const action = uninstall ? "uninstall" : "install";

  let existingRaw = "";
  let parsed = {};
  let fileExists = false;
  try {
    fileExists = existsSync(settingsPath);
    if (fileExists) {
      existingRaw = readFileSync(settingsPath, "utf8");
      if (existingRaw.trim()) {
        const value = JSON.parse(existingRaw);
        if (!isPlainObject(value)) {
          return {
            ok: false,
            error: `settings file ${settingsPath} does not contain a JSON object; refusing to modify it`,
            action,
            settingsPath,
            dryRun,
            changed: false,
          };
        }
        parsed = value;
      }
    }
  } catch (err) {
    return {
      ok: false,
      error: `failed to read settings ${settingsPath}: ${err.message}`,
      action,
      settingsPath,
      dryRun,
      changed: false,
    };
  }

  const settings = uninstall
    ? removeGrokbotHooks(parsed)
    : mergeGrokbotHooks(parsed, hookPath);
  const serialized = `${JSON.stringify(settings, null, 2)}\n`;
  let changed;
  if (!fileExists) {
    changed = !uninstall;
  } else {
    changed = serialized !== existingRaw;
  }

  if (!dryRun && changed) {
    try {
      mkdirSync(dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, serialized);
    } catch (err) {
      return {
        ok: false,
        error: `failed to write settings ${settingsPath}: ${err.message}`,
        action,
        settingsPath,
        dryRun,
        changed: false,
      };
    }
  }

  return {
    ok: true,
    action,
    settingsPath,
    dryRun,
    changed,
    hookPath,
    command: hookCommand(hookPath),
    hooks: [...HOOK_EVENTS],
    settings,
  };
}

export const installGrokbotHooks = installHooks;
export const install = installHooks;

export function uninstallHooks(options = {}) {
  return installHooks({ ...options, uninstall: true });
}

export const removeGrokbotHooksFromSettings = uninstallHooks;

const USAGE = `grok-claude install-hooks ${VERSION}

Usage:
  grok-claude install-hooks [--settings <path>] [--dry-run] [--uninstall]

Merges grokbot-agents Claude Code hooks (Stop, Notification,
SubagentStop) into ~/.claude/settings.json without clobbering
existing settings or hooks. --uninstall removes only our entries.

Options:
  --settings <path>  Claude settings.json path (default ~/.claude/settings.json)
  --dry-run          Report the planned change without writing
  --uninstall        Remove grokbot-agents hook entries
`;

const BOOLEAN_FLAGS = new Set(["--dry-run", "--uninstall", "--help"]);

export function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        opts[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (BOOLEAN_FLAGS.has(arg)) {
        opts[arg.slice(2)] = true;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          opts[arg.slice(2)] = true;
        } else {
          opts[arg.slice(2)] = next;
          i++;
        }
      }
    } else {
      opts._.push(arg);
    }
  }
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  const args = [...argv];
  if (args[0] === "install-hooks") args.shift();
  if (
    args.includes("--help") ||
    args.includes("-h") ||
    args[0] === "help"
  ) {
    process.stdout.write(USAGE);
    return 0;
  }
  const opts = parseArgs(args);
  const result = installHooks({
    settings: typeof opts.settings === "string" ? opts.settings : undefined,
    dryRun: Boolean(opts["dry-run"]),
    uninstall: Boolean(opts.uninstall),
  });
  // Do not echo the user's full settings object to stdout/stderr.
  const { settings: _settings, ...printable } = result;
  process.stdout.write(`${JSON.stringify(printable, null, 2)}\n`);
  return result.ok ? 0 : 1;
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
  main()
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: err?.message ?? String(err) }, null, 2)}\n`,
      );
      process.exit(1);
    });
}
