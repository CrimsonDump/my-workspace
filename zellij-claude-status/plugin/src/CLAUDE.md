# plugin/src/ —— 插件源码

- `lib.rs`：不调 zellij 宿主函数的纯逻辑和全部单测（本机直接跑：`cargo test --lib --target x86_64-unknown-linux-gnu`）。
- `main.rs`：插件本体（`register_plugin!`），只能编成 wasm 在 zellij 里跑；行为由 `tests/e2e.py` 覆盖。
