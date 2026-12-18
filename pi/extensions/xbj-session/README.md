# xbj-session（后台 pi 会话：broker 托管 + 完全体 attach；原名 pi-bg）

设计定稿见 `pi/docs/xbj-session-design.md`（含命名决定与四项修订）。本包实现其中
「施工顺序」第 1 步（bg-broker + registry + pibg socket 传输）、第 2 步（扩展四
工具 + zpi 退役 + 安装收口）、第 3 步（`pi --attach` 完全体客户端）、第 4 步
（`pi` wrapper 默认化 + pi-bgd 中央协调器 + registry flock）、第 5 步（交互续会话
`-c/--continue`/`--session-id` 也走托管 + `pibg adopt`/`continue` + 前台占用
检测）与第 6 步（组合形状与 flag 转发全托管）；第 1 步成文时包名还叫 pi-bg，
本包更名后 env 前缀 `PI_BG_*` → `XBJ_SESSION_*`、默认目录
`~/.pi/agent/bg` → `~/.pi/agent/xbj-session`。

```
会话进程: pi --mode rpc --session-id <sid>（无头常驻，无 tty）
   │  由 bg-broker（每会话一个 detached 持有进程，setsid）拉起：
   │    unix socket $XBJ_SESSION_BROKER_DIR/<sid>.sock（默认 ~/.pi/agent/xbj-session/）
   │    客户端行 (JSONL) ──直通──> pi stdin
   │    pi stdout 行 (JSONL) ──广播──> 每个已连接客户端
   │    子进程归 broker 管：任何 pi 会话 / zellij / shell / CC bash 收尾都不影响
   ├── 扩展四工具（pi/extensions/xbj-session/index.ts，薄封装 exec pibg）：
   │    open_session / send_msg / list_session / close_session（无斜杠命令）
   ├── pibg CLI（CC / shell 入口，pi/xbj-session/pibg；send 支持 target="parent"
   │    与 --wait 等回复；attach 支持初始消息序列）
   ├── pi --attach 完全体 ✅：pibg attach → exec attach-client.mjs
   │    （InteractiveMode + RemoteRuntime，退出即走、会话照跑）
   ├── pi wrapper 默认化 ✅：裸交互 `pi [消息]` = spawn broker + 立即 attach；
   │    交互续会话 pi -c / --session-id X / -r（--resume）同走托管（第 5 步 +
   │    r-fix：在册活着直接进 / 不在册 adopt / 已停唤醒，绝不双开；-r 起
   │    真 pi 跑**原生**选择器 + 扩展 handoff 交接，2026-12-18 用户定
   │    「原生的功能就用原生」——不手搓选择器）
   │    （zellij 内外任何 tty 同一行为；逃生口 XBJ_SESSION=0 / 旧名 PI_BG=0）
   └── pi-bgd 中央协调器 ✅：cron 保活 + flock 单例，对账 / idle 停止 /
        stopped 过期除名（协调器非单点：它死了会话照跑，重启对账自愈）
```

## 布局

- `bg_broker.py` — bg-broker 本体，**兼共享模块**：registry / config / probe /
  kill / `reconcile_registry()`（中央协调器 pi-bgd 的核心）都在这里，pibg、
  扩展四工具、将来的 pi-bgd 全走它。
- `index.ts` — 扩展四工具。生命周期逻辑不重复实现：工具 exec `pibg`
  子命令（open_session→new、send_msg→send、list_session→list、
  close_session→stop），一套实现同时服务 pi 会话、CC 会话和裸 shell。
- `pi/xbj-session/pibg` — CLI（骨架沿用，传输层 socket）。定位共享模块的
  顺序：`XBJ_SESSION_PACKAGE_DIR` > 本文件仓库布局相对路径（软链安装亦可）。
  `attach` 子命令（第 3 步）：解析 registry 目标（stopped 报错）后 exec
  `attach-client.mjs`（node：`XBJ_SESSION_NODE` > `~/.local/pi-node/bin/node` >
  PATH），终端被 InteractiveMode 接管；退出即走，broker 与会话不动。
  第 4 步：`attach <目标> [msgs…]` 依次把 msgs 作为初始 prompt（原生
  `pi [messages…]` 的 initialMessage/initialMessages 语义）；exec 时注入
  `XBJ_SESSION_SESSION_ID`/`XBJ_SESSION_DEPTH`/`XBJ_SESSION_BROKER_DIR`，
  attach 里的 shell（TUI 的 ! 命令）与宿主会话同源（`! pibg send parent …`
  能解析）。`send` 第 4 步加 `--wait [--timeout S]`：投递后阻塞到目标完成
  本轮（agent_settled + get_state 无 pending）并带回回复文本，超时返回送达
  确认。`new` 加 `--print-sid`（机器模式：stdout 只出 sid，pi wrapper 用）。
  第 5 步：**`continue [--sid X] [msgs…]`**（wrapper 的 -c/--session-id 后
  端，12-18 原生化）：起真 pi 跑**原生**解析（findMostRecentSession /
  findById+未找到告警新建 / 空桶新建）→ 扩展 handoff 交接 →
  `ensure_hosted`（见生命周期节）→ attach；**`adopt [sid] [--name N]`**：
  把前台 pi 会话收编进登记表（stopped；省略 sid = 当前 cwd 最新），
  唤醒走 pibg send / pi attach / pi -c（pi agents 只显示运行中，已停不进视图）；`attach`/`wake` 对已停或
  socket 失联的会话不再报错，自动走 `ensure_hosted` 唤醒（`attach` 对
  不在册但存在会话文件的目标按 sid 收编）。会话文件定位精确复刻原生
  session-manager：cwd 转义桶名（`/\:`→`-`、点号下划线原样、两端
  `--`）、mtime 降序 + header 校验、header.id 精确匹配 + 全局文件名兜底。
  第 6 步：`continue`/`resume`/新命令 **`session [--] --session <path|id>`**
  （`pi --session` 的托管版；解析 12-18 起原生化——见已知边界节）的
  `--` 之后一律是 pi 的原始 argv 片段（`parse_pi_fragment`，规则逐条对着
  本机 dist/cli/args.js 抄，仅拆 flag/消息，不再复刻会话解析）：转发型
  flag（--model/-e/--thinking/--session-dir/未知长 flag（扩展 flag，
  如 --plan）…）→ entry.piArgs 由 broker 拼进 spawn 的 pi 的 argv；消息
  词 → attach 初始 prompt；选择器 flag 吃掉；`new` 加 **`--attach`**
  （wrapper 裸起机器模式：spawn+attach 一体、静默、失败以 75 退出）
- `pi/xbj-session/attach-client.mjs` — **完全体 attach 客户端**（第 3 步，
  Node ESM）：宿主 SDK 以绝对路径 import（`XBJ_SESSION_PI_SDK` 可覆盖），
  `new InteractiveMode(RemoteRuntime)` 复用全部原生 TUI。分四层：本地真
  services（createAgentSessionServices，与 host 同机同文件）、方法层→RPC
  命令、getter 层←事件流同步、SessionManager.inMemory←get_entries+
  entry_appended；message_update 的累积快照由 StreamReconstructor 从
  message_start+delta 重建；扩展 UI 走 extension_ui_request/response 转发
  （客户端调 InteractiveMode 同名私有方法渲染）。`--message`（可重复）＝
  初始消息序列。已知降级面（/tree、/import、/reload、/scoped-models、
  !cmd 非流式、cycleModel 反向、扩展自定义 footer/header/组件/快捷键）见
  `pi/docs/xbj-native-attach-plan.md` §三；`/export jsonl` 第 4 步改为客户端实现（内存
  sessionManager 走宿主同一段序列化代码，导出与原生字节同构）。
- `pi/xbj-session/pi-wrapper` — `pi` 启动器（安装到 PATH 上生效的 `pi` 位置）
  （第 4 步定型，
  第 5 步补续会话，第 6 步组合形状）：裸交互 `pi [消息/flag]`
  （stdin/stdout 均为 tty）= `pibg new --attach` 拉 broker 会话（名字默认
  cwd 目录名，`-n` 可覆盖）+ attach 接管终端；**交互续会话也托管**：
  `pi -c`/`--session-id X`（含 `--session-id=` 便利形式）→ `pibg continue`
  （12-18 原生化：起真 pi 跑**原生** findMostRecentSession / findById+
  未找到告警新建 / 空桶新建，扩展 handoff 交接 → 托管 attach）；
  `pi -r`/`--resume`
  （r-native，2026-12-18）→ `pibg resume`：起**真 pi**（`dist/cli.js -r`，
  片段 flag 原样透传——原生校验/报错/组合优先级）跑**原生**会话选择器
  （SessionSelectorComponent：搜索 / `re:` 正则 / "短语"精确 / Tab 切
  Current Folder ↔ All / 排序 / 改名 / 删除，与原生 pi -r 同一代码路径），
  扩展在客户端进程内于 IM.run 前交接（`client/handoff.mjs`，写
  XBJ_SESSION_HANDOFF_OUT 后干净退出）→ pibg ensure_hosted → attach；
  `pi --session <path|id>` → `pibg session`（12-18 原生化）：起真 pi 跑
  **原生** resolveSessionPath（路径 / 精确 / 前缀 id，当前桶→全局；跨项目
  命中原生「fork 到当前目录？」确认），交接后 broker 用
  `--session <path>`（已落盘）或 `--session-id <sid>`（unborn）开文件。**组合形状（第 6 步）不再透传**：选择器与转发型
  flag 混用（`pi -c --model x`）、带 flag 的裸起（`pi --model x`）都走
  托管——wrapper 只做标量分类（classify 子 shell：透传类 flag 有没有 +
  选择器是哪族，值吞噬规则同 args.js：已知值 flag 无条件吞下一 token，
  未知长 flag 仅当下一 token 不以 -/@ 开头才吞），原始 argv 原样放进
  `--` 之后的片段交 pibg 拆。透传：子命令、非交互/秘密/换根基 flag
  （-p/--print/--mode/--fork/--export/--api-key/--no-session/
  --list-models/-h/-v/--agent-dir，任意位置出现都算）、选择器冲突
  （--session-id 与 -c/-r/--session 同现，原生直接报错）、未知短选项
  （原生报 Unknown option）、托管会话内再起 pi、非 tty（管道 = print
  模式）；pibg 以 75 退出（托管 spawn 失败：pi 拒了 flag/模型）→ 拿原始
  参数回退前台直跑让原生报真错，其他非零码不回退（前台占用拒绝等场景
  回退 = 对同一会话文件双开）。逃生口 `XBJ_SESSION=0`（现名）/
  `PI_BG=0`（旧名兼容）。
- `pi/xbj-session/pi-bgd` — 中央协调器（cron 保活，flock 单例）：
  `watch` 常驻轮询（周期 = config 的 checkIntervalMinutes，下限 30s）、
  `reconcile` 单轮、`status` 概况。核心全在 bg_broker.reconcile_registry。
- `pi/extensions/xbj-session/client/handoff.mjs` — 续会话族的交接
  patch（r-native + 二期）：resume/continue/session 的真 pi 客户端里
  IM.run 前把原生解析好的会话的
  {sid, sessionFile, cwd} 写进 XBJ_SESSION_HANDOFF_OUT 后干净退出（解析
  已恢复终端、IM 未 init 无 TUI/信号处理器，退出点零残留）；托管交给
  pibg。resume-view.mjs（r-fix 的手搓选择器）已删除——2026-12-18 用户定
  「原生的功能就用原生，不要模仿」。
- `pi/xbj-session/config.template.json` — 首装写入 `~/.pi/agent/xbj-session/config.json`。

## 工具（所有会话可用，包括后台子会话自己）

| 工具 | 作用 |
|---|---|
| `open_session` | 后台开新 pi（broker 托管），任务文本作为首个 prompt **原样投递**（修订 3：不追加任何回报约定）；只记 `parentSid`。嵌套深度受 maxDepth（默认 3）限制，经 `XBJ_SESSION_DEPTH` 逐层 +1 |
| `send_msg` | 消息投递：目标空闲 = prompt 新一轮，流式中 = steering；**目标已停时自动唤醒**（同 sid 重开，消息作为续跑首个 prompt）。`target="parent"` 经 registry 的 parentSid 解析（`pibg send parent` 同理）。多行消息可用（RPC prompt 不再受按键注入的单行限制）。`waitReply=true` 时投递后阻塞等到目标本轮完成并带回回复文本（超时返回送达确认，不报错） |
| `list_session` | 对账（reconcile）+ 列出全部会话：运行中（流式/空闲、clients、idle）、任务、恢复句柄；已停会话（可唤醒，最多列 8 条） |
| `close_session` | 停止会话（SIGTERM broker 进程组，broker+pi 优雅退出）；对已停条目再执行 = 除名。pi 会话文件始终保留 |

无斜杠命令（2026-12-16 用户定：list_session 已覆盖原 /zpi 的职责）。

## socket 协议

纯 JSONL 直通，帧规则与 pi RPC 相同（按 LF 分帧；见 pi 官方 docs/rpc.md）。
客户端自带 id 关联响应；broker 不解析不改写命令（唯一例外见 bg-first）。

- `--first-prompt`：broker 拉起 pi 后立刻以 `{"id":"bg-first","type":"prompt",…}`
  投递。pi 通常在客户端连上之前就应答——广播会错过——所以 broker 把应答 ack
  （success/disposition/error/at）写进 registry 的 `firstPromptAck` 字段，
  `pibg new` / 唤醒路径轮询 registry 拿确认，不靠抢时机。
- 广播无回放：晚连的客户端拿不到历史事件（attach 取历史用 get_messages，
  第 3 步的事）。

## registry / config

都在 `$XBJ_SESSION_BROKER_DIR`（默认 `~/.pi/agent/xbj-session/`，env 可整体
覆盖，测试即用它隔离）：`registry.json`、`config.json`、`logs/<sid>.log`、
`<sid>.sock`。写盘全部 tmp+rename 原子写；跨进程按「读-合并-写」更新
（`update_entry(sid, **fields)`，值 None 删键）。

entry 字段（相对 zpi：**去掉 paneId/tabId/host，新增 socket/parentSid/brokerPid/
clients/sessionDir/firstPromptAck**）：`sessionId name task cwd model? sessionDir?
socket parentSid? depth spawnedAt lastActivity brokerPid? clients?
firstPromptAck? stoppedAt? stoppedReason? wakedAt? closedAt? closedReason?`

config（`pibg` 首次运行生成，模板 `pi/xbj-session/config.template.json`）：
`idleTimeoutMinutes 60`、`checkIntervalMinutes 5`、`maxDepth 3`、
`stoppedRetentionDays 14`。**无 keepPrefix**（修订 2：idle 与过期对所有会话
一致，stopped 可唤醒已覆盖 keep 的诉求）。

## 生命周期语义（自 zpi/index.ts 移植 + 四项修订）

- 停止的会话保留 `stoppedRetentionDays` 天可唤醒，过期 retired（closedAt，
  不可见不可唤醒）；pi 会话文件永远在磁盘（唤醒 = 同 `--session-id` 重开）。
- `send` / `send_msg`：先探活（get_state），活着按流式状态投 prompt / steer；
  已停（或 socket 已死）则唤醒——消息作为首个 prompt。`--wait` 等回复。
- `stop` / `close_session`：SIGTERM broker 进程组（broker+pi 同组；pi 的 rpc
  SIGTERM = 优雅关闭）→ entry 转 stopped；对已停条目再 stop = 除名。
- **任务文本原样投递，不追加任何回报话术**（修订 3）；registry 只记
  `parentSid`，供 `send_msg(target="parent")` / `pibg send parent` 解析。
- 对账 / idle 停止 = `reconcile_registry(cfg)`（bg_broker.py）：死 socket 的
  live 条目翻转 stopped、**idle = 事件流静默（lastActivity 超时）且无 attach
  客户端（clients==0）才停**、过期退役、孤儿 socket 文件清扫。中央协调器
  pi-bgd（cron 保活 + flock 单例）按 checkIntervalMinutes 轮询跑它，`pibg
  list` 顺带跑一遍；协调器死了会话照跑（broker 各自持有子进程），重启后
  对账自愈。杀进程前先验 `/proc/<pid>/cmdline`（防 pid 复用误杀）。
- registry 写并发：读-合并-写（`update_entry` / `append_entry`）与
  reconcile 的整表翻转均持 `<broker_dir>/registry.lock` 的 flock（同进程
  重入安全）；reconcile 两段式——探活不加锁（慢路径），只在最终
  读-改-写时持锁，且翻转前复核条件（并发唤醒/活跃不被误停）。
- close_session 自关：killpg 的 SIGTERM 同样优雅（进程组含自己），只是最后一
  轮的工具结果可能来不及落盘——正常收尾靠闲置超时回收，不鼓励自关。
- **托管续会话（第 5 步，ensure_hosted）**：让一个 sid 到「后台托管、socket
  可连」状态，三分支——在册且活着 → 原样返回（**绝不对同一 sid 起第二个
  进程**）；在册但已停 / live 标记但 socket 已死 → 唤醒（kill 旧 broker →
  清 socket 与 stopped 标记 → 同 sid 重开，会话文件全量重载）；不在册 →
  adopt（登记 stopped entry：cwd 取会话 header、name 取会话名（-n 写的
  session_info）或目录名）后走唤醒路径，会话文件不存在时 cwd=当前、pi 起
  来自建（--session-id X 指定新 id 的原生语义）。防双开三层：ensure_hosted
  的三态判定、`<broker_dir>/hosting.lock` 的进程外互斥（并发两个 pi -c
  不会双双 spawn）、broker 自身 double-spawn guard 兜底；前台占用检测
  （foreground_pi_pids）拒绝在「同 cwd 有 wrapper 前台直跑的 pi」时接管。

## env

- `XBJ_SESSION=0`：pi wrapper 逃生口——本次前台直跑真 pi（旧名 `PI_BG=0`
  等价，zpi 时代存量注入兼容）。
- `XBJ_SESSION_FG=1`：wrapper 的 real_pi 给前台直跑的 pi 注入的标记——
  `pibg continue`/`ensure_hosted` 的前台占用检测读 `/proc/<pid>/environ`
  用它（pi 设 process.title 后 cmdline 里的 flag 不可见；broker 的 pi 带
  XBJ_SESSION_SESSION_ID 不会被误判）。
- `XBJ_SESSION_BROKER_DIR`：socket/registry/config/logs 根目录（测试隔离）。
- `XBJ_SESSION_PI_BIN`：broker 拉起的 pi 命令（默认优先 `~/.local/bin/pi`
  wrapper，缺失时 PATH 的 `pi`；broker 带 `XBJ_SESSION=0` 让 wrapper 直通）。
- `XBJ_SESSION_PACKAGE_DIR`：pibg / pi-bgd 定位 bg_broker.py 用。
- `XBJ_SESSION_PIBG`：扩展 index.ts / wrapper 定位 pibg 用（默认 `~/.local/bin/pibg`，
  再退 PATH）。
- `XBJ_SESSION_NODE`：attach 时用的 node（默认 `~/.local/pi-node/bin/node`，
  缺失退 PATH 的 node）。
- `XBJ_SESSION_PI_SDK`：attach-client / wrapper 的宿主 SDK 入口（默认依次找
  `~/.local/lib/node_modules`、`/usr/local/lib/node_modules`、`/usr/lib/node_modules`
  及 PATH 上 pi 启动器反推）。
- `XBJ_SESSION_PI_CLI`：native attach / resume 与 wrapper 直跑的 pi 入口覆盖。
- `XBJ_SESSION_NO_IPV4=1`：wrapper 不注入 IPv4 优先的 NODE_OPTIONS。
- broker 给 pi 子进程注入：`XBJ_SESSION_SESSION_ID` `XBJ_SESSION_PARENT_SID`
  （有才设）`XBJ_SESSION_DEPTH` `XBJ_SESSION=0` `XBJ_SESSION_BROKER_DIR`；
  `pibg attach` 给 attach 客户端注入 `XBJ_SESSION_SESSION_ID` /
  `XBJ_SESSION_DEPTH` / `XBJ_SESSION_BROKER_DIR`（TUI 里 ! shell 与宿主同源）。

## 安装状态（第 2 步起已装机，第 4 步补 pi-bgd）

install.sh 的 xbj-session 段落：config 模板首装写入；`pibg` **软链**到
`~/.local/bin/pibg`（改仓内代码即时生效，另在 wrapper 所在目录放一份，
`~/.local/bin` 不在 PATH 时 shell 也能直接敲）；`pi` wrapper 装到 PATH 上
当前生效的 `pi` 启动器位置（`~/.local/bin/pi` 或系统级 `/usr/local/bin/pi`；
原启动器首装备份为同目录 `pi.fg-legacy`，已存在不覆盖）；pi-bgd
的 cron 保活行（每分钟，flock 单例，幂等不重复加）。node / pi 包路径不再
写死 `~/.local` 布局：wrapper、pibg、bg_broker、attach-core 均支持旧
`~/.local/pi-node` 与系统级 npm 安装两种布局。**pibg 与 wrapper
必须同为 socket 版**：旧 zellij 托管 wrapper + 新 pibg 混装会在交互启动
路径上挂掉（第 1 步踩过、第 2 步收口）。zpi 扩展已删除
（2026-12-18，git 历史可考）。

## 测试证据

- 第 1 步（2026-12-16，成文时包名 pi-bg，行为同现版）：干跑（fake pi，0 模型
  调用，`/tmp/pibg-dry/run-test.sh`）与真跑（真 pi + 真 模型服务 3 次「只回复两个
  字」，`/tmp/pibg-real-160807/`）全过。
- 第 2 步（2026-12-16）：隔离目录（`XBJ_SESSION_BROKER_DIR` +
  `PI_CODING_AGENT_DIR` 临时 agent 目录）跑通四工具闭环 open→send_msg→list→
  close（fake-pi 干跑全语义 + 真 pi 2 条「只回复两个字」级调用），真
  `~/.pi/agent/xbj-session` 与旧 zpi registry 全程未动。
- 第 3 步（2026-12-16）：T0 干跑（假 broker + pty 驱动真 TUI，0 模型调用，
  `/tmp/xbjs-t0/`：启动→发消息→流式重建回复可见×2→/name 映射→Ctrl+C×2
  退出，退出后假 broker 仍活）+ T3 真跑（隔离 broker 目录 + 真 pi rpc 会话 +
  真 模型服务 2 条「只回复两个字」，`/tmp/xbjs-t3/`：attach 发消息回复可见→退出
  后 pibg send 会话照跑（被动 recorder 全程录到事件流）→再 attach 历史两轮
  可见→`~/.local/bin/pi --attach` 全链路同验）；真 `~/.pi/agent/xbj-session/`
  全程只有 config.json。
- 第 4 步（2026-12-17）：T4 干跑（fake pi，0 模型调用：wrapper 裸交互全链
  spawn→attach→初始消息→退出、透传矩阵、pi-bgd 对账/idle/孤儿清扫/单例、
  send --wait 超时与回复、/export jsonl、flock 并发）+ T4 真跑（真 pi + 真
  模型服务 2 条「只回复两个字」：裸 `pi "…"` pty 全链→退出→pi-bgd idle 停止→
  send --wait 唤醒带回回复）；证据目录 `/tmp/xbjs-t4/`。
- 第 5 步（2026-12-17）：干跑矩阵 11 项（透传回归：子命令/逃生口/组合形状
  `pi -c --version` 等/缺值报错/非 tty 与原生行为逐字节一致/隔离目录零污染）
  + 真跑（真 pi 恰 2 条「只回复两个字」造两个前台会话，之后全程 0 调用）：
  `pi -c` 续不在册会话→adopt+唤醒+attach（pty 抓屏历史完整、registry live、
  broker 的 pi 唯一）；`pi -c` 在册活着→直接 attach（brokerPid 不变）；
  stop 后 `pi -c`→唤醒（新 brokerPid）；`pi --session-id X` 同验；
  前台占用拒绝（挂一个透传的前台 pi 后 `pibg continue` 报 pid 拒绝）；
  `pibg adopt`→`pibg send` 唤醒→attach（第二会话历史完整）；
  重复 adopt 幂等；`pi -r` 透传选择器 + 退出指路。证据目录 `/tmp/xbjs-t5/`。
- 第 6 步（2026-12-17 晚，组合形状）：T1 路由矩阵 51 项（fake pibg +
  fake 真pi：纯/组合形状、`--` 语义、透传白名单、逃生口/托管内/非 tty、
  75 回退协议含「回退拿原始 argv 而非 pibg argv」）+ T2 转发链路 18 项
  （真 pibg + fake broker-pi（最小 RPC 应答）+ fake attach：piArgs 端到端、
  --session 路径/前缀/桶外/跨项目、--session-dir、活会话提示与不重启、
  spawn 失败 75+日志尾、blocked flag、裸唤醒非粘滞）+ E2E 真 pi 恰 1 条
  LLM（`pi -c --model 默认模型 "只回复两个字"`：broker spawn argv 含
  --model、会话文件 assistant provider/model=默认、回复渲染可见）；
  真实 registry 只验 sid 集合（本测试自己就活在真实托管会话里，
  lastActivity 会自然刷新 md5；并发真实会话不算污染）。证据目录
  `/tmp/xbjs-t7/`（drive.py 71/71、e2e.py、fakebin/、fakepi-broker.py、
  fake-attach.mjs）。

## 组合形状与 flag 转发（第 6 步，2026-12-17 晚）

用户口径：**所有交互 pi 会话默认后台可 attach**——组合形状（续会话参数
与其他 flag 混用）与带 flag 的裸起不再透传成前台会话。flag 面从本机
pi 的 `dist/cli/args.js`（parseArgs，2026-12-17 版）逐条核对，分四类：

| 类 | flag | 处置 |
|---|---|---|
| 选择器 | `-c`/`--continue`、`-r`/`--resume`、`--session-id X`（含 wrapper 便利的 `--session-id=X`）、`--session <path\|id>` | 托管路由：continue / resume / session；优先级同原生 createSessionManager（`--session` > `-r` > `-c` > `--session-id`） |
| 转发型 | `--model`、`--provider`、`--thinking`、`-n`/`--name`、`--models`、`--session-dir`、`--system-prompt`、`--append-system-prompt`、`--tools`/`-t`、`--exclude-tools`/`-xt`、`--no-tools`/`-nt`、`--no-builtin-tools`/`-nbt`、`-e`/`--extension`、`--no-extensions`/`-ne`、`--no-mcp`、`--skill`、`--no-skills`/`-ns`、`--prompt-template`、`--no-prompt-templates`/`-np`、`--theme`、`--no-themes`、`--no-context-files`/`-nc`、`--verbose`、`-a`/`--approve`、`--no-approve`/`-na`、`--offline`、`--use-theme`、`--tui-mode`、未知长 flag（扩展 flag，如 `--plan`） | 经 `entry.piArgs` 透传给 broker spawn 的 pi（`--session-dir`/`-n` 在 new 路径提为登记字段）；值吞噬规则复刻 args.js（已知值 flag 无条件吞下一 token；未知长 flag 仅当下一 token 不以 `-`/`@` 开头才吞；值缺失 → 原生同款 unknown-flag 晚报错 → wrapper 75 回退） |
| 透传类 | `-p`/`--print`、`--mode`（含 = 形式）、`--fork`、`--export`、`--no-session`、`--api-key`、`--list-models`、`-h`/`--help`、`-v`/`--version`、`--agent-dir`、未知短选项、子命令 | 整条透传原生（见下边界条目的逐项口径） |
| 冲突 | `--session-id` 与 `-c`/`-r`/`--session` 同现 | 透传让原生报错（validateSessionIdFlags） |

**piArgs 语义**＝该会话当前的启动配置：组合形状 spawn 时写入 entry，
broker 重启 pi 用同一 argv、后续 `pi attach` / `pibg send` 唤醒沿用；
下一次**裸** `pi -c` 显式清空；活会话收到附加参数不重启，打 stderr 提示
并把参数消费掉（模型/思考级实际经首轮回复写进会话文件，后续唤醒从文件
恢复，与原生「每次调用只带自己的 flag」等价）。

## 已知边界（后续步骤处理）

- **续会话族原生化（r-native + 二期，2026-12-18 用户定「原生的功能就
  用原生」，丐版复刻全删）**：`pi -r`（r-fix 时代的手搓选择器
  resume-view.mjs 已删）、`pi -c`/`--session-id`、`pi --session` 三族现在
  统一 = 起**真 pi** 跑原生解析（选择器 / findMostRecentSession /
  findById+告警新建 / resolveSessionPath+跨项目 fork 确认），扩展
  handoff 交接（`client/handoff.mjs`，XBJ_SESSION_HANDOFF_OUT）→
  ensure_hosted → attach。**代价：-r 选择器的托管三态标注（● 运行中 /
  ○ 已停 / · 不在册）不再显示**——原生选择器没有这列，往里塞列 = 又一次
  模仿；活会话看 `pi agents`，在册全量看 `pibg list`。**原生偏离清零**：
  12-18 前的「--session 跨项目直接原目录续（不 fork）」「--session-id
  指到别目录收编既有会话」两处有意偏离已删，回到原生口径（fork 确认 /
  当前目录以该 id 新建）。unborn 会话（空桶 -c / 未找到 --session-id /
  显式不存在的路径）：原生 _persist 首轮对话前不落盘，交接只报内存态——
  pibg 不传幻影 sessionPath（broker 走 --session-id，host 原生「未找到
  则以该 id 新建」接生，条目/宿主同 sid），`-n` 注入 host piArgs 接生时
  命名（已落盘会话的 -n 客户端已原生写入，piArgs 已剥防二次追加）；
  显式不存在的路径会落到桶内默认位置（非该字面路径）——原生前台会在
  字面路径接生，托管版取可发现性。--no-extensions 拒进（交接依赖扩展
  加载，否则静默前台裸跑；纯净原生跑用 XBJ_SESSION=0 pi）；非 tty die
  （原生交互解析同样需要终端；非交互用 pibg wake / send）；组合形状
  （`pi -c --model x`）同托管（flag 经 entry.piArgs 转发，客户端侧原生
  校验一遍、host 侧生效）。
- **透传类 flag 的逐项口径（第 6 步定，都有出处）**：
  `--no-session`＝临时会话——原生在 createSessionManager 的 inMemory
  分支会**静默丢掉 -c/-r**（续会话语义自相矛盾），托管它得先造「无持久
  化会话」的 broker 语义，v1 透传保持原生行为（用户明确要了不落盘，
  与「默认后台可 attach」的诉求不同向）；`--api-key`＝秘密——piArgs 会
  落 registry.json（spawn 前落盘）和 broker 日志的 argv 回显，pibg 侧
  也直接拒（直用也不行），凭环境变量走；`--agent-dir`＝换
  settings/auth/sessions 根基，registry 跟不上；未知短选项（如 `-m`，
  **pi 没有 -m**，原生报 Unknown option）＝本来也起不了会话。这些形状
  透传后要么非交互、要么原生报错，不再构成「前台会话洞」。
- **活会话收到附加参数不生效**：托管会话活着时 `pi -c --model x` 打
  stderr 提示后照常 attach（原生无「活会话」概念，此场景无原生对照）；
  想换模型在 TUI 里 Ctrl+P 或重开。
- **wrapper 裸起路径的 flag 语义变化（第 6 步，有意）**：第 4 步的
  「`--` 前任何 dash 参数 → 透传」放宽为「透传类/未知短选项才透传」，
  转发型 flag 与未知长 flag（扩展 flag）改为托管 + 转发；错误 UX 由
  75 回退兜底（原生同款报错）。对 12-17 15:49 起的新会话生效。
- **前台占用检测的覆盖面**：只识别「经 wrapper 前台直跑」的 pi
  （XBJ_SESSION_FG=1）；裸 `node cli.js` / `pi.fg-legacy` 直起的无标记，
  检测不到（pi 设 process.title 后 cmdline 不可见、无常驻会话文件 fd，
  Linux 上无可靠途径）。托管侧不双开不受此影响（三态 + hosting.lock +
  double-spawn guard）。
- **`pi --session-id X` 指到其他目录的既有会话时收编而非新建**：原生会在
  当前 cwd 新建同 id 会话；托管版找到全局唯一匹配时 adopt 它（cwd=会话
  自己的 cwd）——避免产生两份同 id 会话，属有意偏离原生，见设计文档第
  5 步。
- **← 退出 attach 的边界**：只在默认编辑器聚焦且为空时触发（斜杠选择器/对话框占编辑器槽时 ← 照旧给组件；alt/ctrl+left 词移动不受影响）；快速连按合并成的 chunk（如 "\x1b[D\x1b[D"）不触发精确匹配，再按一次即可。
- **agents-view 的 attach 退出与按键竞争**（已处理）：attach 前预装 stdin 监听
  + 键所有权状态机（attach 期间暂存按键、正常退出后进程内转本视图，与
  enterSession 同一条状态机路径，见 agents-view.mjs 头注释的 stdin 契约——
  监听器全程不摘不挂）；spawnSync attach-client 期间偶发按键被两边抢的问题
  由此收敛。功能链路（唤醒 + 历史）不受影响。

- 广播无回放：attach 客户端取历史走 get_messages/get_entries 初始拉取，中途
  attach 错过 message_start 时该条流式增量丢弃、等 message_end 终态（T3 已验
  证重 attach 历史完整）。裸 `pi <消息>` 的首条消息在 attach 后由原生
  initialMessage 路径提交，不存在这个窗口。
- attach 客户端降级面（无 RPC 对应，`pi/docs/xbj-native-attach-plan.md` §三）：**/tree**（leaf 导航
  是宿主侧状态，明确报错）、**/import**（宿主侧导入，明确报错）、**/reload**
  （宿主侧扩展重载，明确报错）、/scoped-models（宿主启动参数，客户端只读）、
  !cmd 非流式（RPC bash 只有终态）、cycleModel 反向（本地快照算）、扩展自
  定义 footer/header/自定义组件/快捷键/参数补全（host 侧 rpc-mode 本就不
  转发）；/export jsonl 已客户端实现、/export html 走 RPC。模型切换只经 RPC
  响应同步（无 model_change 事件，另一客户端切模型本端 footer 不自动刷新，
  重 attach 即新）。
- 客户端用 InteractiveMode 的 TS-private 方法（编译后 JS 可达）渲染扩展 UI
  转发请求：宿主升版改这些私有方法名会静默失效（extension_ui_request 回
  cancelled，host 侧超时兜底）——升级 pi 后跑一遍 /tmp/xbjs-t0 干跑即可发现。
- `send_msg` 默认投递即返回；`waitReply` 才等（上限 600s）。等待中目标死了
  会报错（连接断开），超时则返回送达确认。
- registry 并发写已 flock（见生命周期节）；唯一不在锁内的是探活期间的瞬时
  clients 计数（broker 在探活连接/断开时刷写，只影响展示，不影响 idle 判定
  ——判定读的是探活前的快照）。
- broker 若被 SIGKILL，pi 子进程可能短暂孤儿（stdout 管道断裂后自行退出）。
- pi `--session-dir` 显式指定时会话 jsonl 落在该目录顶层（无 workspace 子目录）。
- 交互（非托管）会话的 parent 不可达问题已随 wrapper 默认化消除：裸交互
  会话全部经 broker 托管（在 registry、有 parentSid）。残余边界：白名单
  透传启动（`pi -c` / `--session-id` / `--mode rpc` …）与逃生口
  `XBJ_SESSION=0` 启动的会话仍非托管，其子会话 `send_msg(target="parent")`
  得到明确报错（不是静默失败）。
- 裸 `pi` 在同一目录重复启动：registry 名字相同（默认 cwd 目录名）但 sid
  不同；名字匹配取第一个 live 条目，精确操作用 sid（wrapper 内部即用 sid
  attach）。
