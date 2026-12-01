#!/usr/bin/env bash
# 跑单测、编 wasm，产物拷到 dist/（config.kdl 的 load_plugins 指向这里）。
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/../plugin"
export PATH="$HOME/.cargo/bin:$PATH"
# crates.io 在开发机上要走代理
export HTTPS_PROXY="${HTTPS_PROXY:-http://127.0.0.1:10010}"

cargo test --lib --target x86_64-unknown-linux-gnu -q
cargo build --release --target wasm32-wasip1 -q
mkdir -p ../dist
cp target/wasm32-wasip1/release/zellij-claude-status.wasm ../dist/
ls -la ../dist/zellij-claude-status.wasm
