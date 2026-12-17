#!/bin/sh
# parity 专用 host pi 入口：broker 的 XBJ_SESSION_PI_BIN 指到这里，
# 给 RPC host 补挂 fixture 扩展（--extension）。真 pi 用 dist/cli.js
# （非 bundle；RPC 模式其实无类身份问题，但保持与客户端同入口）。
NODE="$HOME/.local/pi-node/bin/node"
[ -x "$NODE" ] || NODE="$(command -v node)"
SDK="${XBJ_SESSION_PI_SDK:-$HOME/.local/lib/node_modules/@earendil-works/pi-coding-agent}"
HERE="$(dirname "$(realpath "$0")")"
exec "$NODE" "$SDK/dist/cli.js" "$@" --extension "$HERE/fx-ui.ts"
