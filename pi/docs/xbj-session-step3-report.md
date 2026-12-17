# xbj-session 施工第 3 步报告：`pi --attach` 完全体客户端

会话：本报告由派生会话产出（2026-12-16）。任务与方案定量见
`pi/docs/xbj-session-step3-plan.md`（动工前的接口面测绘，结论与依据都在那里，
本报告只引不重复）。

## 定量结论（一句话版）

**走了适配层，没走组件拼装**：InteractiveMode 构造只要一个
`AgentSessionRuntime`（`dist/modes/interactive/interactive-mode.d.ts:108`，宿主
自己在 `dist/main.js:868` 这么接线），客户端喂它一个 RemoteRuntime =
**本地真 services**（`createAgentSessionServices()`，与 host 同机同文件）+
**RemoteAgentSession**（方法层→RPC 命令、getter 层←事件流同步）+
**SessionManager.inMemory**（RPC `get_entries` 灌入 + `entry_appended` 增量）。
原封复用全部 6248 行 TUI 逻辑。线格式剥掉 `message_update` 的累积快照
（`json-event.js` `toJsonEvent`）是唯一需要客户端重建的点——
`StreamReconstructor` 从 `message_start` + text/thinking/toolcall 增量重建
（pi-ai 事件协议是纯追加语义）。完整依据（file:line）见 plan 文档 §一。

## 改动清单

| 文件 | 动作 | 说明 |
|---|---|---|
| `pi/xbj-session/attach-client.mjs` | 新建 ~900 行 | 完全体客户端（Node ESM）。分区：`RpcConnection`（socket JSONL，按 id 关联响应）→ `StreamReconstructor`（累积快照重建）→ `FakeAgent`/`FakeExtensionRunner`（extensionRunner 只有 11 个方法面，命令表来自 RPC `get_commands`）→ `RemoteAgentSession`（60+ 成员四层拼装）→ `RemoteRuntime`（runtimeHost 11 成员 shim；switch/new/fork 后 `_resync()` 重拉状态并触发 TUI 的 rebind）→ `ExtensionUiRelay`（`extension_ui_request` 事件 → InteractiveMode 同名私有方法渲染 → `extension_ui_response` 回答）→ `main`（chdir 会话 cwd → 本地 services → 初始 get_state/get_entries/get_messages/get_commands → `im.run()`；退出仅关 socket） |
| `pi/xbj-session/pibg` | `cmd_attach` 重写 | 解析 registry 目标（stopped/不可达报错）→ `os.execv` node attach-client（`XBJ_SESSION_NODE` > `~/.local/pi-node/bin/node` > PATH；传 socket/cwd/name）。选型说明：**不改扩展、不注册新 flag**——wrapper 第 2 步已把 `--attach` 路由到 `pibg attach`（`pi-wrapper:15-18`），attach 走 pibg 的目标解析（name 前缀匹配、stopped 判定）与四工具同一条路径，零分叉 |
| `pi/docs/xbj-session-step3-plan.md` | 新建 | 动工前定量方案（本步第 1 项交付） |
| `pi/docs/xbj-session-design.md` | 施工顺序第 3 步标 ✅ + 当前仓状态更新 | |
| `pi/extensions/xbj-session/README.md` | 标题/架构图/布局/测试证据/已知边界 | attach 用法、attach-client 结构、降级面、升级回归方法 |

**零改动**：`pi-wrapper`（`--attach` 路由第 2 步已就位）、扩展 `index.ts`、
`bg_broker.py`、install.sh（`~/.local/bin/pibg` 软链到仓内 pibg，改仓即生效；
attach-client.mjs 与 pibg 同目录，realpath 定位）。**用户未提交改动与两份 step
报告未动**。

## 选型与关键实现点（file:行号）

- **宿主 SDK import**：绝对路径 `dist/index.js`（`XBJ_SESSION_PI_SDK` 可覆盖），
  实测 import 无副作用、`InteractiveMode`/`SessionManager`/`createAgentSessionServices`
  均可达（node --check + 干跑验证）。node 用 `~/.local/pi-node/bin/node`（与 wrapper 同源）。
- **事件保序**：socket 行先进队列，单一 async 泵串行 `dispatch`；connect→就绪
  之间到达的行排队重放（attach 时正流式中的会话不丢 message_start）。
- **提交路径与原生同构**：TUI 流式中的提交本来就带 `streamingBehavior` 调
  `session.prompt`（`interactive-mode.js:2906/3915`），shim 按 steeringBehavior
  转 RPC `steer`/`follow_up`；空闲 prompt 撞上竞态错误时按 pibg `deliver` 的
  兜底转 steering。
- **footer 统计**：全部来自内存 sessionManager 的条目（`footer.js:104` 遍历
  `getEntries()`），`entry_appended` 增量追加（`_appendEntry`，inMemory 不落盘）
  后 TUI 渲染路径与原生一致；`getContextUsage` 用 `get_session_stats` 缓存 +
  agent_settled 后台刷新。
- **扩展 UI**：host 侧 runRpcMode 本来就把扩展 UI 绑到 RPC 转发
  （`rpc-mode.js:84-207`：select/confirm/input/editor/notify/setStatus/setWidget/
  setTitle/set_editor_text），客户端用 `createExtensionUIContext` 同款私有方法
  渲染（`interactive-mode.js:4097-4150` 正是这些调用）。
- **断连处理**：socket close → `im.stop()` 恢复终端 → stderr 一行说明 → exit 1
  （broker 退出/会话被 stop/host 崩溃三种情况同路）。
- **退出语义**：Ctrl+C×2 / Ctrl+D → TUI `shutdown()` → `runtimeHost.dispose()`
  = 客户端只关自己的连接，broker 与 pi 会话照跑（registry clients 计数 -1）。

## 测试证据

### T0 干跑（假 broker + pty 驱动真 TUI，0 模型调用）——`/tmp/xbjs-t0/`

`fake-broker.py`（说同一套 JSONL 协议，prompt 后回放脚本化事件流：user
message_start → assistant 流式 delta → message_end → agent_settled →
entry_appended）+ `pty-drive.py`：

- TUI 完整启动：原生横幅、[Context]/[Skills]/[Extensions] 资源行（10 个真
  skill 全列出）、footer（cwd、`0.0%/131k (auto)`、`(fake) fake-1 • medium`——
  模型显示来自 get_state）
- 发消息 → `prompt hello fake` 到达假 broker → 流式 delta 重建 → **回复
  `FAKE-REPLY-OK` 在 pty 画面渲染可见**（两轮）；footer 用量统计随
  entry_appended 变为 `↑1 ↓2 $0.001`（假 usage 数据原样走进原生统计管线）
- `/name renamed-t0` → 收到 `set_session_name renamed-t0`（斜杠命令→RPC 映射）
- Ctrl+C×2 → 退出码 0 → **假 broker 仍活着**（会话照跑语义）
- 命令轨迹（received.log）：`get_state → get_entries → get_messages →
  get_commands → get_session_stats → prompt×2 → get_session_stats×2 →
  set_session_name`，与设计一致
- 插曲（如实记录）：三轮失败均为**假数据不全**（sourceInfo 缺 `source` 字段、
  usage 缺 `total`/`cost.total`——原生统计管线读这些字段），修假数据后全绿；
  attach-client 本体只改了一处（setModel 空响应防御）

### T3 真跑（真 pi rpc 会话 + 真 模型服务，共 2 条「只回复两个字」级）——`/tmp/xbjs-t3/`

隔离 `XBJ_SESSION_BROKER_DIR=/tmp/xbjs-t3/broker` + `--session-dir
/tmp/xbjs-t3/sessions`，`pibg new --name t3attach`（无任务，空闲待命，0 调用）：

1. **attach #1 → 回复可见**（调用 #1）：pty 走仓内 `pibg attach t3attach`
   → TUI 启动 → 发「只回复两个字：收到」→ recorder（被动 socket 客户端）
   录到 `message_end role=assistant text='收到'`（17:53:33），read_until
   「收到」命中后 Ctrl+C×2 退出
2. **attach 退出 → 会话照跑 + socket 事件继续**（调用 #2）：attach 客户端
   退出后 `pibg send t3attach "只回复两个字：好的"` → 已送达（prompt
   started）→ recorder 全程录到完整事件流（`message_end role=assistant
   text='好的'` 17:53:50）——会话文件两轮齐全：
   `user '只回复两个字：收到' / assistant '收到' / user '只回复两个字：好的' /
   assistant '好的'`
3. **再 attach → 历史还在**（0 调用）：attach #2 初始渲染含全部两轮（画面
   去噪后序列：`['只回复两个字：收到','收到','只回复两个字：好的','好的']`），
   thinking 块（dim 样式）、footer `↑2.2k ↓23 R4.9k CH97.9% 0.0%/1.0M (auto)
   默认模型 • max`、会话名 `t3attach`、标题 `π - t3attach - work` 全部
   原生渲染；退出码 0
4. **用户真实入口**：`~/.local/bin/pi --attach t3attach`（装好的 wrapper →
   `~/.local/bin/pibg` 软链 → exec attach-client）同验 PASS，退出码 0
5. **错误路径**：未知名字 → `没有匹配 "nosuchname" 的会话` rc=1；已停会话 →
   `会话已停（先 pibg send 唤醒）` rc=1
6. **隔离性**：真 `~/.pi/agent/xbj-session/` 全程只有 config.json（mtime 未变），
   真 registry 未创建，真 sessions 目录 t3attach 出现 0 次；测试 sid 只存在于
   `/tmp/xbjs-t3/broker/registry.json`

### 驱动脚本本身的坑（如实记录）

两次测试驱动脚本自身 bug（pty stderr PIPE 死锁、`global out` 缺失、有历史的
会话不显示 "Pi can explain" 横幅导致 needle 落空），均不影响被测对象；另两次
`pkill -f` 自匹配杀掉外层 shell（经典陷阱，已用 `[.]` 正则规避）。attach1 的
驱动崩溃发生在回复已可见之后的退出阶段，回复可见的证据以 recorder.log +
attach2 的历史渲染为准，未重跑（不浪费 模型服务 调用）。

## 本步拍板的决定（设计文档未明说、按其精神落实的）

1. **接线选 wrapper→pibg→exec，不注册扩展 flag**：四工具与 CLI 的目标解析
   已单点在 pibg（name 前缀匹配、stopped 判定），attach 走同一条路径；扩展
   保持加载零副作用。wrapper 零改动（第 2 步已路由）。
2. **attach 不自动唤醒已停会话**：与「关掉即走、会话照跑」的语义对称——
   attach 是接入运行中的会话，唤醒（带消息）是 send 的职责；stopped 报错
   提示先 send。
3. **客户端 services 用真实本地文件**（settings/auth/models/resource）：
   同机同文件即同源，/login、/settings、主题切换天然可用；代价是这些写操作
   是本地的（host 下次 reload 生效）——与「一模一样」的目标一致。
4. **降级命令明确报错而非静默**：/tree、/import、/reload、/export jsonl 抛
   「attach 客户端暂不支持」，用户看得见，不装成功。

## 剩余未决（第 4 步与后续）

1. **wrapper 默认化**（第 4 步主体）：裸交互 `pi` = spawn broker + attach。
   attach-client 已具备被 wrapper 直接 exec 的全部接口（--socket/--cwd）。
2. **pi-bgd 中央协调器**（第 4 步）：cron 保活跑 `reconcile_registry()`；
   registry 写加 flock。
3. **模型切换的跨客户端同步**：无 model_change 事件，另一客户端切模型时本端
   footer 不自动刷新（重 attach 即新）。可考虑轮询 get_state 或给宿主提
   PR 加事件。
4. **宿主升级回归**：客户端依赖 InteractiveMode 的编译期私有方法名
   （showExtensionSelector 等）渲染扩展 UI 转发；pi 升级后跑一遍
   `/tmp/xbjs-t0` 干跑（假 broker 还在）即可发现断裂。T0 目录与 fake-broker
   留作长期回归工具。
5. **多客户端同时 attach 的编辑器/对话框互斥**：两客户端同时开模型选择器
   各自独立（host 单点状态，后操作者生效）；无冲突检测——zellij 时代同样
   没有，先接受。
