# xbj-session attach：←（空编辑器）= 优雅退出回 agents 列表

2026-12-16。用户在 agents-view Enter 进 attach 后不知道怎么出来（已知出口 Ctrl+C×2 / Ctrl+D
不可见），对标 CC attach（`claude attach --help`：「← to return to agent view」）。

**需求改道记录**：最初任务含「Ctrl+Z = 退出查看端」。排查宿主时发现 pi 默认已把 ctrl+z 绑到
`app.suspend`（`dist/core/keybindings.js:17`，InteractiveMode.handleCtrlZ → SIGTSTP 挂起整个
前台进程组，含 agents-view 父进程）——与 attach 场景语义冲突，且用户随后明确否了 Ctrl+Z，
改做 CC 原版的 ←。可见提示文案随之写 ←。

## 改动清单

### 1. `pi/xbj-session/attach-client.mjs`（核心）

main() 里 `im` 构造后、`im.run()` 前新增（约 60 行，见「←（空编辑器）= 优雅退出」注释块）：

- **输入拦截**：`im["addExtensionTerminalInputListener"](onLeftExit)` —— 宿主自己的扩展
  输入通道（`InteractiveMode.addExtensionTerminalInputListener`，interactive-mode.js:2203；
  底层是 pi-tui 公开 API `TUI.addInputListener`，tui.js:668，listener 返回 `{consume:true}`
  即吞键，在 `handleTerminalInput` 最前段运行，早于编辑器/任何组件）。**不需要包装
  prototype**——这是宿主给扩展留的正式通道，且 renderer 切换（fullscreen 模式切换）后由
  宿主 `rebindExtensionTerminalInputListeners`（interactive-mode.js:2211）自动重绑。
- **判左键**：优先用 pi-tui 的 `matchesKey(data, "left")`（从 SDK 包布局 deep import
  `pi-coding-agent/node_modules/@earendil-works/pi-tui/dist/index.js`，其 package.json 无
  exports 字段限制；import 失败退化为精确匹配 `"\x1b[D"` / `"\x1bOD"`）。单测验证：
  `\x1b[D`、`\x1bOD` 命中；`alt+left`(\x1b[1;3D)、`ctrl+left`(\x1b[1;5D)、`ctrl+b`(\x02)、
  down、普通字符不命中（matchesKey 的 left 无修饰分支，keys.js:914-930，kitty 协议变体
  也覆盖）。
- **判「编辑器为空」**：`im["editor"] === im["defaultEditor"] && getText().length === 0`
  —— 判据与宿主 Ctrl+D 完全同款（custom-editor.js:96 `if (this.getText().length === 0)`）；
  选择器/扩展对话框占编辑器槽（`im["editor"]` 被换掉）时放行，非空时放行（← 照旧移光标）。
- **退出路径**：`void im["shutdown"]()` —— 与宿主 Ctrl+D 同一条（handleCtrlD →
  `void this.shutdown()`，interactive-mode.js:3679）。shutdown 的 interactive-quit 分支：
  drainInput → `this.stop()`（停 TUI/恢复终端）→ `await this.runtimeHost.dispose()` ——
  attach-client 里 RemoteRuntime.dispose 就是 `rpc.close()`（只关客户端 socket，broker 与
  远端会话照跑）→ exit(0)。`isShuttingDown` 防双触发（连按 ←← 无害）。
  副作用：宿主 shutdown 会按 sessionManager 打一行「To resume this session: pi
  --session-id …」（formatResumeCommand；inMemory manager 灌了 host 的 sessionFile）。
  退出 agents 列表后该行留在主屏，无害。
- **可见提示（常驻）**：`im["setExtensionStatus"]("xbj-attach", "← 空输入返回列表（会话照跑）")`
  —— 复用宿主 footer 扩展状态区（footer.js:253-263，按 key 常驻显示一行）。放在编辑器
  正下方，视线焦点区。
- **重装（坑）**：`switch/new/fork` 会话走 `RemoteRuntime._resync` →
  `_beforeInvalidate`（= `resetExtensionUI()`，interactive-mode.js:2083 区段）→ **清掉输入
  监听器与 footer 状态**。对策：实例上包装 `im["rebindCurrentSession"]`（IM 构造器注册的
  rebind 闭包是 `this.rebindCurrentSession(...)` 动态属性查找，实例替换生效），在
  `_resync` 末尾的 rebind 之后 `finally` 重装（幂等：同一 handler 引用进 Set 去重、footer
  按 key 覆盖）。

### 2. `pi/xbj-session/agents-view.mjs`（一行）

列表头 `Enter 进入` 后补 `· ← 返回`：`↑↓/jk 移动 · Enter 进入 · ← 返回 · q/Esc 退出 · r 刷新`。

## 测试与证据

隔离环境（`XBJ_SESSION_BROKER_DIR=/tmp/xbj-lexit-test-*`，`pibg new --cwd /tmp/xbj-lexit-cwd
"只回复两个字：好的"` 起 broker+真 pi），python pty 驱动（120x40，TERM=xterm-256color）。
测试脚本与 pty 原始日志为一次性产物，已清理；关键断言结果如下。

**T1 直接驱动 attach-client（client 模式）——ALL-PASS**
- `PASS attach TUI 启动 + footer 常驻提示可见`（pty 日志含「← 空输入返回列表（会话照跑）」渲染行）
- `PASS 编辑器非空时 ← 不退出（进程仍活）`（输入 "hi" 后 ←：光标左移，进程不退）
- `PASS 空编辑器 ← → 客户端优雅退出 (exit 0) [rc=0, 16.2s]`

**T2 agents-view 全链路（view 模式）——ALL-PASS**
- `PASS agents-view 列表渲染`（新 header）
- `PASS Enter → attach TUI 启动 + footer 提示可见`
- `PASS ← → attach 退出，agents-view 回列表`（pty 日志重画「↑↓/jk 移动」列表头）
- `PASS q → agents-view 退出 (exit 0)`

**T3 会话照跑**
- attach 退出后 `pibg list`：`lexit [bg 运行中·空闲·clients 0]`
- `pibg send --wait lexit "再回两个字：收到"` → 回复「收到」（socket 事件流继续、远端 pi 活着）

**T4 /new 后重装路径——ALL-PASS**
- `PASS attach 启动 + 历史渲染（init 完成）`
- `PASS /new 命令执行（✓ New session started）`
- `PASS /new 后 ← 仍退出 (rc=0, 17.9s)`

**T0 对照组**：同一 pty 环境下**原生 pi（XBJ_SESSION=0 前台直跑）Ctrl+D 也需 18.3s 才退**——
pty 退出延迟是测试环境固有（无终端仿真器应答退出恢复序列），非 attach-client 特有；
真实终端无此延迟。T1/T4 的 16-18s 同源。

**模型服务 用量**：恰好 2 条（`~/.pi/agent/sessions/--tmp-xbj-lexit-cwd--/` 下 request-*.json
快照 ×2 实证；第一条「只回复两个字：好的」、第二条「再回两个字：收到」），符合 ≤2 约束。
测试会话文件与隔离目录已全部清理。

## 排查过程中证伪/修正的两个测试脚本 bug（非实现 bug）

1. 「← 后 backspace 清空」无效：← 把光标移到行首，行首 backspace 是 no-op；换 ctrl+a
   （行首）+ ctrl+k（删至行尾）才真清空。日志实证编辑器从 "hi"→"i"→""。
2. 「footer 提示一出现就发 /new」无效：footer 提示出现在 IM init 早期（初始渲染），
   此时提交的文本被 `handleStartupSubmit` **塞回编辑器**并显示 "Startup is still in
   progress"（interactive-mode.js: handleStartupSubmit），/new 根本没执行、编辑器非空、
   ← 放行是正确行为。改为等历史消息渲染（init 尾段）再操作后通过。host 侧 get_state
   佐证：两次失败尝试期间 host 从未切换会话。

## 边界与注意

- ← 退出只在**默认编辑器聚焦且为空**时生效；斜杠命令选择器、扩展对话框、/tree 等组件
  占编辑器槽时 ← 照旧给组件（不退出）。多键合并 chunk（如快速连按 ←← 合并为一个
  "\x1b[D\x1b[D"）不触发（精确匹配语义，与宿主键位解析一致），再按一次即可。
- alt+left / ctrl+left（词移动）、ctrl+b 不受影响（matchesKey 无修饰分支，单测覆盖）。
- 退出打印的「To resume this session」行是宿主 shutdown 固有行为，指向 `pi --session-id`；
  attach 场景下找回会话更自然的方式是 `pi agents` / `pibg attach`，该行仅留主屏不误导操作。
