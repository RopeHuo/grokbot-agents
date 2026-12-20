#!/bin/bash
# grokbot-opencode-bridge 安装脚本（macOS）
# - 创建 ~/.config/grokbot-opencode-bridge/config.json（已存在则不覆盖，权限 600）
# - 把插件安装到 ~/.config/opencode/plugins/grokbot-opencode-bridge/（OpenCode 自动发现）
# - 把 CLI 链接到 ~/.local/bin/grok-opencode
# 不写入任何 secret；WebHook Secret 需手动粘贴到 config.json。
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
BRIDGE_CONFIG_DIR="$CONFIG_HOME/grokbot-opencode-bridge"
OPENCODE_PLUGINS_DIR="$CONFIG_HOME/opencode/plugins"
LOCAL_BIN="$HOME/.local/bin"

echo "== grokbot-opencode-bridge 安装 =="
echo "仓库目录: $SCRIPT_DIR"

# --- 环境检查（仅提示，不中断） ---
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
  case "$VERSION_OUT" in
    *2.6.5*) ;;
    *) echo "警告: 本脚本针对 OpenCode v2.6.5 验证；当前版本为 $VERSION_OUT，如遇插件不加载请先对齐版本。" >&2 ;;
  esac
else
  echo "警告: 未找到 opencode 可执行文件，请确认已安装 OpenCode 后再使用 dispatch。" >&2
fi
if ! command -v node >/dev/null 2>&1 && ! command -v bun >/dev/null 2>&1; then
  echo "警告: 未找到 Node 或 Bun，grok-opencode CLI 无法运行（请安装 Node >= 18 或 Bun）。" >&2
fi

# --- 1. 配置文件（不覆盖已有 secret） ---
mkdir -p "$BRIDGE_CONFIG_DIR"
CONFIG_FILE="$BRIDGE_CONFIG_DIR/config.json"
if [ ! -f "$CONFIG_FILE" ]; then
  cp "$SCRIPT_DIR/config.example.json" "$CONFIG_FILE"
  chmod 600 "$CONFIG_FILE"
  echo "已创建配置文件: $CONFIG_FILE （权限 600）"
  echo "  下一步：用编辑器打开该文件，把 webhookSecret 填成 Grok Bot routine 面板里的 Webhook Secret。"
else
  chmod 600 "$CONFIG_FILE"
  echo "配置文件已存在，保留不覆盖: $CONFIG_FILE （已收紧权限为 600）"
fi

# --- 1b. 跨实例去重状态目录（仅经哈希的 key + 时间戳，无密钥/无 payload） ---
STATE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}"
mkdir -p "$STATE_HOME/grokbot-opencode-bridge/dedupe"
chmod 700 "$STATE_HOME/grokbot-opencode-bridge/dedupe" 2>/dev/null || true

# --- 2. 插件安装到 OpenCode 全局自动发现目录 ---
PLUGIN_DEST="$OPENCODE_PLUGINS_DIR/grokbot-opencode-bridge"
mkdir -p "$PLUGIN_DEST"
cp "$SCRIPT_DIR/plugin/package.json" "$PLUGIN_DEST/package.json"
cp "$SCRIPT_DIR/plugin/index.js" "$PLUGIN_DEST/index.js"
echo "插件已安装: $PLUGIN_DEST"
echo "  （也可用 opencode.json 的 \"plugins\" 数组登记该目录路径，但不要与自动发现重复登记，以免重复通知。）"

# --- 3. CLI 链接到 ~/.local/bin ---
mkdir -p "$LOCAL_BIN"
ln -sf "$SCRIPT_DIR/bin/grok-opencode" "$LOCAL_BIN/grok-opencode"
chmod +x "$SCRIPT_DIR/bin/grok-opencode"
echo "CLI 已链接: $LOCAL_BIN/grok-opencode -> $SCRIPT_DIR/bin/grok-opencode"
case ":$PATH:" in
  *":$LOCAL_BIN:"*) ;;
  *) echo "提示: $LOCAL_BIN 不在 PATH 中，可把 export PATH=\"$LOCAL_BIN:\$PATH\" 加入 ~/.zshrc，或直接使用绝对路径。" ;;
esac

cat <<'EOF'

== 安装完成，接下来手动操作 ==
1. 粘贴 Webhook Secret：
   编辑 ~/.config/grokbot-opencode-bridge/config.json，把 "webhookSecret" 填为
   Grok Bot routine 面板里的 Webhook Secret（不要提交到任何 git 仓库）。

2. 让 OpenCode 重新加载插件（配置目录变动通常会自动 reload；保险起见执行其一）：
   opencode reload
   若插件仍未生效，再执行：opencode service restart

3. 验证 Webhook 连通性：
   grok-opencode test-webhook

4. 投递一个异步任务（示例）：
   grok-opencode dispatch --dir ~/path/to/project \
     --title "修复登录页报错" --prompt @/tmp/task.md
   任务结束后插件会自动 POST 到 Webhook，Grok Bot 被唤醒。

卸载：
  rm -rf ~/.config/opencode/plugins/grokbot-opencode-bridge
  rm -f ~/.local/bin/grok-opencode
  # 如需一并删除本机配置（含 secret）：rm -rf ~/.config/grokbot-opencode-bridge
EOF
