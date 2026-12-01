#!/usr/bin/env bash
# 在已经在跑的 zellij 会话里（重新）加载插件，不开 pane、不用重启会话。
#   scripts/reload.sh <zellij 会话名> [wasm 路径] [额外配置 k=v,k=v]
# 做法：先让所有实例还原名字并卸掉自己（claude-status-stop），再用新的 generation 拉起一个新实例 ——
# zellij 把同一路径、不同配置当成另一个插件，pipe 到一个没在跑的插件会启动它（开成浮动 pane，插件自己 hide_self）。
# 用 `zellij action pipe --skip-plugin-cache`：zellij 在内存里按路径缓存编译好的模块，不跳过的话重新编译后加载的还是旧代码；
# `zellij pipe` 没有这个选项。不用 `zellij action start-or-reload-plugin`：它会把插件开成浮动 pane 并留着。
set -euo pipefail
ROOT="$(dirname "$(readlink -f "$0")")/.."
SESSION="$1"
WASM="${2:-$ROOT/dist/zellij-claude-status.wasm}"
EXTRA="${3:-}"
CONF="probe=$(readlink -f "$ROOT/probe/claude_panes.py"),generation=$(date +%s)${EXTRA:+,$EXTRA}"
# stdin 接 /dev/null：zellij pipe 会读 stdin，在后台进程组里继承终端会被 SIGTTIN 停住
timeout 10 zellij --session "$SESSION" pipe --name claude-status-stop -- stop < /dev/null > /dev/null || true
timeout 20 zellij --session "$SESSION" action pipe --plugin "file:$(readlink -f "$WASM")" --skip-plugin-cache \
  --plugin-configuration "$CONF" --name claude-status-dump -- x < /dev/null || true
