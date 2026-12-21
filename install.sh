#!/bin/bash
# grokbot-opencode-bridge installer
# - Creates ~/.config/grokbot-agents/config.json if neither it nor the legacy
#   ~/.config/grokbot-opencode-bridge/config.json exists (mode 600; never overwrites)
# - Installs the plugin to ~/.config/opencode/plugins/grokbot-opencode-bridge/ (auto-discovered by OpenCode)
# - Symlinks the CLIs to ~/.local/bin/: grok-opencode, grok-claude, grok-agents
# Never writes any secret; run `grok-agents init` to configure your webhook.
# Claude Code hooks are installed separately with `grok-claude install-hooks`.
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
AGENTS_CONFIG_DIR="$CONFIG_HOME/grokbot-agents"
BRIDGE_CONFIG_DIR="$CONFIG_HOME/grokbot-opencode-bridge"
OPENCODE_PLUGINS_DIR="$CONFIG_HOME/opencode/plugins"
LOCAL_BIN="$HOME/.local/bin"

echo "== Installing grokbot-opencode-bridge =="
echo "Repo directory: $SCRIPT_DIR"

# --- Environment checks (advisory only) ---
OPENCODE_BIN="${GROKBOT_OPENCODE_BIN:-}"
if [ -z "$OPENCODE_BIN" ]; then
  if [ -x "/opt/homebrew/bin/opencode" ]; then
    OPENCODE_BIN="/opt/homebrew/bin/opencode"
  elif command -v opencode >/dev/null 2>&1; then
    OPENCODE_BIN="$(command -v opencode)"
  fi
fi
if [ -n "$OPENCODE_BIN" ]; then
  VERSION_OUT="$("$OPENCODE_BIN" --version 2>/dev/null || echo 'unknown')"
  echo "OpenCode: $OPENCODE_BIN ($VERSION_OUT)"
else
  echo "Warning: opencode binary not found in PATH; install OpenCode before dispatching tasks." >&2
fi
if ! command -v node >/dev/null 2>&1 && ! command -v bun >/dev/null 2>&1; then
  echo "Warning: neither Node (>= 18) nor Bun was found; grok-opencode CLI requires one of them." >&2
fi

# --- Claude Code check (advisory only; grok-opencode works without it) ---
CLAUDE_BIN="${GROKBOT_CLAUDE_BIN:-}"
if [ -z "$CLAUDE_BIN" ]; then
  if [ -x "/opt/homebrew/bin/claude" ]; then
    CLAUDE_BIN="/opt/homebrew/bin/claude"
  elif [ -x "$HOME/.local/bin/claude" ]; then
    CLAUDE_BIN="$HOME/.local/bin/claude"
  elif command -v claude >/dev/null 2>&1; then
    CLAUDE_BIN="$(command -v claude)"
  fi
fi
if [ -n "$CLAUDE_BIN" ]; then
  VERSION_OUT="$("$CLAUDE_BIN" --version 2>/dev/null || echo 'unknown')"
  echo "Claude Code: $CLAUDE_BIN ($VERSION_OUT)"
else
  echo "Note: claude binary not found in PATH; grok-claude needs Claude Code installed before dispatching."
fi

# --- 1. Config directory & file (preserve existing secret) ---
# New installs get ~/.config/grokbot-agents/config.json; an existing legacy
# ~/.config/grokbot-opencode-bridge/config.json is preserved as-is and still
# honored by the shared config resolution (fallback), so nothing migrates.
AGENTS_CONFIG_FILE="$AGENTS_CONFIG_DIR/config.json"
LEGACY_CONFIG_FILE="$BRIDGE_CONFIG_DIR/config.json"
if [ -f "$AGENTS_CONFIG_FILE" ]; then
  chmod 600 "$AGENTS_CONFIG_FILE"
  echo "Existing config preserved: $AGENTS_CONFIG_FILE (mode 600)"
elif [ -f "$LEGACY_CONFIG_FILE" ]; then
  chmod 600 "$LEGACY_CONFIG_FILE" 2>/dev/null || true
  echo "Existing legacy config preserved: $LEGACY_CONFIG_FILE (honored as fallback; no new config needed)"
else
  mkdir -p "$AGENTS_CONFIG_DIR"
  chmod 700 "$AGENTS_CONFIG_DIR" 2>/dev/null || true
  cp "$SCRIPT_DIR/config.example.json" "$AGENTS_CONFIG_FILE"
  chmod 600 "$AGENTS_CONFIG_FILE"
  echo "Created config file: $AGENTS_CONFIG_FILE (mode 600)"
fi
mkdir -p "$BRIDGE_CONFIG_DIR"
chmod 700 "$BRIDGE_CONFIG_DIR" 2>/dev/null || true

# --- 1b. Cross-process dedupe state directories (hashed keys + timestamps only) ---
STATE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}"
mkdir -p "$STATE_HOME/grokbot-opencode-bridge/dedupe"
chmod 700 "$STATE_HOME/grokbot-opencode-bridge/dedupe" 2>/dev/null || true
mkdir -p "$STATE_HOME/grokbot-agents/dedupe" "$STATE_HOME/grokbot-agents/claude-code/logs"
chmod 700 "$STATE_HOME/grokbot-agents/dedupe" 2>/dev/null || true

# --- 2. Install plugin into OpenCode global auto-discovery directory ---
PLUGIN_DEST="$OPENCODE_PLUGINS_DIR/grokbot-opencode-bridge"
mkdir -p "$PLUGIN_DEST"
cp "$SCRIPT_DIR/plugin/package.json" "$PLUGIN_DEST/package.json"
cp "$SCRIPT_DIR/plugin/index.js" "$PLUGIN_DEST/index.js"
echo "Plugin installed: $PLUGIN_DEST"
echo "  (Auto-discovered by OpenCode — do not also list it in opencode.json plugins.)"

# --- 3. Link CLIs into ~/.local/bin ---
mkdir -p "$LOCAL_BIN"
for CLI_NAME in grok-opencode grok-claude grok-acp grok-agents; do
  if [ -f "$SCRIPT_DIR/bin/$CLI_NAME" ]; then
    ln -sf "$SCRIPT_DIR/bin/$CLI_NAME" "$LOCAL_BIN/$CLI_NAME"
    chmod +x "$SCRIPT_DIR/bin/$CLI_NAME" 2>/dev/null || true
    echo "CLI linked: $LOCAL_BIN/$CLI_NAME -> $SCRIPT_DIR/bin/$CLI_NAME"
  fi
done
case ":$PATH:" in
  *":$LOCAL_BIN:"*) ;;
  *) echo "Tip: $LOCAL_BIN is not in PATH. Add 'export PATH=\"$LOCAL_BIN:\$PATH\"' to your shell profile." ;;
esac

cat <<'EOF'

== Installation complete! Next steps ==
1. Configure and verify your shared Grok Bot webhook in one command:
   grok-agents init   (also available as grok-opencode init / grok-claude init)

2. Reload OpenCode so it picks up the plugin:
   opencode reload
   (If callbacks still do not fire, run: opencode service restart)

3. Dispatch an async task:
   grok-opencode dispatch --dir ~/path/to/project \
     --title "Fix login bug" --prompt @/tmp/task.md
   When OpenCode finishes, the plugin POSTs to your webhook and wakes Grok Bot.

4. Claude Code (optional): install the native hooks, then dispatch:
   grok-claude install-hooks
   grok-claude dispatch --dir ~/path/to/project \
     --title "Fix login bug" --prompt @/tmp/task.md
   When Claude Code stops (or needs permission), the hook POSTs to
   the same webhook. Or use the unified entrypoint:
   grok-agents claude dispatch ...  /  grok-agents opencode dispatch ...

Uninstall:
  grok-claude install-hooks --uninstall   # optional: remove Claude hooks first
  rm -rf ~/.config/opencode/plugins/grokbot-opencode-bridge
  rm -f ~/.local/bin/grok-opencode ~/.local/bin/grok-claude ~/.local/bin/grok-acp ~/.local/bin/grok-agents
  # Optional — also remove local config (including secret):
  # rm -rf ~/.config/grokbot-agents ~/.config/grokbot-opencode-bridge
EOF
