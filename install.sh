#!/bin/bash
# grokbot-opencode-bridge installer
# - Creates ~/.config/grokbot-opencode-bridge/config.json if missing (mode 600; never overwrites)
# - Installs the plugin to ~/.config/opencode/plugins/grokbot-opencode-bridge/ (auto-discovered by OpenCode)
# - Symlinks the CLI to ~/.local/bin/grok-opencode
# Never writes any secret; run `grok-opencode init` to configure your webhook.
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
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

# --- 1. Config directory & file (preserve existing secret) ---
mkdir -p "$BRIDGE_CONFIG_DIR"
chmod 700 "$BRIDGE_CONFIG_DIR" 2>/dev/null || true
CONFIG_FILE="$BRIDGE_CONFIG_DIR/config.json"
if [ ! -f "$CONFIG_FILE" ]; then
  cp "$SCRIPT_DIR/config.example.json" "$CONFIG_FILE"
  chmod 600 "$CONFIG_FILE"
  echo "Created config file: $CONFIG_FILE (mode 600)"
else
  chmod 600 "$CONFIG_FILE"
  echo "Existing config preserved: $CONFIG_FILE (mode 600)"
fi

# --- 1b. Cross-instance dedupe state directory (hashed keys + timestamps only) ---
STATE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}"
mkdir -p "$STATE_HOME/grokbot-opencode-bridge/dedupe"
chmod 700 "$STATE_HOME/grokbot-opencode-bridge/dedupe" 2>/dev/null || true

# --- 2. Install plugin into OpenCode global auto-discovery directory ---
PLUGIN_DEST="$OPENCODE_PLUGINS_DIR/grokbot-opencode-bridge"
mkdir -p "$PLUGIN_DEST"
cp "$SCRIPT_DIR/plugin/package.json" "$PLUGIN_DEST/package.json"
cp "$SCRIPT_DIR/plugin/index.js" "$PLUGIN_DEST/index.js"
echo "Plugin installed: $PLUGIN_DEST"
echo "  (Auto-discovered by OpenCode — do not also list it in opencode.json plugins.)"

# --- 3. Link CLI into ~/.local/bin ---
mkdir -p "$LOCAL_BIN"
ln -sf "$SCRIPT_DIR/bin/grok-opencode" "$LOCAL_BIN/grok-opencode"
chmod +x "$SCRIPT_DIR/bin/grok-opencode"
echo "CLI linked: $LOCAL_BIN/grok-opencode -> $SCRIPT_DIR/bin/grok-opencode"
case ":$PATH:" in
  *":$LOCAL_BIN:"*) ;;
  *) echo "Tip: $LOCAL_BIN is not in PATH. Add 'export PATH=\"$LOCAL_BIN:\$PATH\"' to your shell profile." ;;
esac

cat <<'EOF'

== Installation complete! Next steps ==
1. Configure and verify your Grok Bot webhook in one command:
   grok-opencode init

2. Reload OpenCode so it picks up the plugin:
   opencode reload
   (If callbacks still do not fire, run: opencode service restart)

3. Dispatch an async task:
   grok-opencode dispatch --dir ~/path/to/project \
     --title "Fix login bug" --prompt @/tmp/task.md
   When OpenCode finishes, the plugin POSTs to your webhook and wakes Grok Bot.

Uninstall:
  rm -rf ~/.config/opencode/plugins/grokbot-opencode-bridge
  rm -f ~/.local/bin/grok-opencode
  # Optional — also remove local config (including secret):
  # rm -rf ~/.config/grokbot-opencode-bridge
EOF
