# xbj-session 施工第 4 步报告（收尾）：wrapper 默认化 + pi-bgd + 清欠

会话：zpi-xbj-step4-357o（本报告由该会话产出，2026-12-17）。任务书四项：wrapper 默认化、
pi-bgd 中央协调器、清欠（send --wait / parent 可达 / 降级面）、测试与收口。设计依据
`pi/docs/xbj-session-design.md`；前序报告 `pi/docs/pi-bg-step1-report.md`、
`xbj-session-step2-report.md`、`xbj-session-step3-report.md`。

## 改了哪些文件

| 文件 | 动作 | 说明 |
|---|---|---|
| `pi/xbj-session/pi-wrapper` | 重写 | 裸交互默认托管：`pi [消息]`（stdin/stdout 均 tty）= `pibg new --print-sid`（名默认 cwd 目录名）+ `exec pibg attach <sid> <消息…>`；拉起失败回退前台直跑。透传白名单原样保留；逃生口 `XBJ_SESSION=0`（现名）+ `PI_BG=0`（旧名兼容，zpi 时代存量注入） |
| `pi/xbj-session/pi-bgd` | 新建 ~160 行 | 中央协调器：`watch`（cron 保活 + flock 单例，zcc watcher 同款）/ `reconcile`（单轮）/ `status`。核心全在 bg_broker.reconcile_registry，watch 只做循环与日志（只在有动作时输出行） |
| `pi/extensions/xbj-session/bg_broker.py` | 改 | ① registry 读写加 flock（`registry_lock`，registry.lock，同进程重入安全；`update_entry`/新增 `append_entry` 持锁）② reconcile 重构为「探活→落定→决策→复核→杀→持锁翻转」两段式（见实现要点）③ idle 判定加「无 attach 客户端」（`clients==0`）④ 孤儿 socket 清扫（`_sweep_orphan_sockets`，无 live 条目认领且 >60s 才删）⑤ **活动语义改「事件流静默」**：RPC response 行不再刷新 lastActivity（`read_pi`）⑥ `kill_broker` 拆出 `kill_broker_pid` |
| `pi/xbj-session/pibg` | 改 | ① `new --print-sid`（机器模式：stdout 只出 sid，wrapper 用）② `attach <目标> [msgs…]`：消息依次作初始 prompt；exec 时注入 `XBJ_SESSION_SESSION_ID`/`XBJ_SESSION_DEPTH`/`XBJ_SESSION_BROKER_DIR`（TUI 里 `!` shell 与宿主会话同源，`! pibg send parent …` 可解析）③ `send --wait [--timeout S]`：投递后等回复（超时返回送达确认，rc=0）④ `new` 落 registry 改走锁定 `append_entry` |
| `pi/xbj-session/attach-client.mjs` | 改 | ① `--message`（可重复）：首条走原生 `initialMessage`，其余启动前 RPC `follow_up` 预排队（见拍板 3）② `/export jsonl` 从「不支持」改为客户端实现：import 宿主 `dist/core/session-export.js`，内存 sessionManager 走宿主同一段序列化代码，导出与原生字节同构 |
| `pi/extensions/xbj-session/index.ts` | 改 | `send_msg` 加 `waitReply`（boolean）+ `waitTimeoutSeconds`（1–600，默认 120；工具 exec 超时 = 等待 + 60s）；open_session 结果文本里「非托管」分支措辞更新（残余场景 = 白名单透传 / 逃生口启动） |
| `install.sh` | 改 | pi-bgd 的 crontab 保活行（`* * * * * /usr/bin/python3 -I <repo>/pi/xbj-session/pi-bgd watch >> ~/.pi/agent/xbj-session/pi-bgd.log`，幂等不重复加，zcc 同款模式）；wrapper 安装说明更新 |
| `pi/extensions/xbj-session/README.md`、`pi/docs/xbj-session-design.md`、根 `README.md` | 改 | 第 4 步状态、wrapper 行为矩阵、pi-bgd、活动语义、降级面定论、测试证据 |

**未动**（约束遵守）：`pi/docs/pi-bg-step1-report.md`、step2/3 报告、`pi/docs/auto-mem-design.md`、
`pi/docs/xbj-compact-plan.md`、根 README 的 auto-mem / xbj-compact 行（用户未提交改动）、
`~/.pi/agent/zpi/`（旧 registry 留档）、`~/.local/bin/pi.fg-legacy`。

## 实现要点（关键定量与 file:行号）

### wrapper 默认化（任务 1）

- **tty 门控对齐原生**：原生 `resolveAppMode` 规则 = `!stdin.isTTY || !stdout.isTTY → print`（bundle chunk-A6IMDCBN.js），piped stdin 会被 readPipedStdin 吃掉并转 print。wrapper 只在 `[ -t 0 ] && [ -t 1 ]` 时接管，非 tty 全部透传——「非 zellij 裸终端同一行为」由 tty 判定天然成立，与 zellij 无关。
- **消息语义对齐原生**：原生定位参数 = `initialMessage`（首条自动提交，interactive-mode.js:998-1000 `await this.session.prompt(initialMessage)`）+ `initialMessages`（其余逐条 await 完整运行，:1007-1017）。远端 shim 的 prompt 在 disposition 即返回，余下消息若交给 IM 的 initialMessages 循环会撞进流式降级成 steering——改为**首条走 IM initialMessage、其余启动前 RPC follow_up 预排队**（host 队列本身就是前一轮完再吃下一条），语义等效顺序投递。
- **`--` 语义**：`--` 之前任何 `-` 开头参数 → 透传原生（原生处理 flag/报错/`-n`/`--model`/`--thinking`/扩展 flag）；`--` 之后全是消息（`pi -- --version` 会把 `--version` 当消息投给新会话，与原生定位参数规则一致）。
- **逃生口**：`XBJ_SESSION=0` 沿用现名（第 2 步起就是它），`PI_BG=0` 保留为旧名兼容——存量 zpi 会话与旧脚本的注入是它。两者任一命中即前台直跑。
- wrapper 落地：`pi-wrapper:63-82`（tty 门控 + 扫描）、`:83-90`（spawn + attach + 失败回退）。

### pi-bgd 与 reconcile（任务 2）

- **reconcile 两段式**（bg_broker.py `reconcile_registry`）：pass 1 先探活**全部** live 条目、`sleep 0.5` 等瞬态落定、再从一份**后探活快照**做决策；pass 2a 复核（fresh load：idle 候选取决 clients/lastActivity，dead-socket 候选取决 socket 是否复活）后才 `kill_broker`（SIGTERM + 等完整退出，cmd_stop 同款顺序）；pass 2b 持 registry flock 翻转。三处复核各有实义，见下「踩坑」。
- **idle = 事件流静默 + 无 attach 客户端**（任务书原话）：`clients==0` 且 `now-lastActivity > idleTimeoutMinutes` 才停；attach 客户端连着 = 有人在看，不停。
- **活动语义**：broker `read_pi` 只对**非 response 行**（事件）刷新 lastActivity——真 pi 线格式是 JSON.stringify 紧凑式（实测 `{"type":"extension_ui_request",...}`），测试 fake-pi 是 json.dumps 带空格，两种模式都匹配。
- **孤儿 socket**：`*.sock` 不被任何 live 条目认领且 mtime >60s → 删（cmd_new/wake 先落 entry 再 spawn broker，新 socket 永远有 live 条目认领，60s 只是兜底）。
- **stopped 过期除名**：`stoppedAt` 超过 `stoppedRetentionDays`（默认 14 天）→ `closedAt`（不可见不可唤醒），pi 会话文件保留。
- **pi-bgd 非单点**：watcher 死了会话照跑（broker 各自持有子进程），cron 下一分钟拉起，flock 单例防重入（第二实例立即退出，实测）。

### 清欠（任务 3）

- **send_msg 等回复**：完成判定 = `get_state` 的 `isStreaming==false && pendingMessageCount==0`（get_state 返回该字段，rpc-mode.js:373-380）。**入口先查状态再等事件**：wake 路径的 bg-first 运行可能在客户端连上之前就完成（settled 广播给空 audience，step1 的老竞态），入口状态查询兜住；仍在跑则等 `agent_settled` 后复查（steering 场景第一个 settled 只结束被打断的轮）。超时返回送达确认（rc=0）。
- **交互会话 parent 不可达消除**：wrapper 默认化后所有裸交互会话都经 broker 托管（在 registry、spawn 子会话时记 parentSid）。残余边界：白名单透传（`pi -c`/`--session-id`/`--mode rpc`）与逃生口启动的会话仍非托管，其子会话 `send_msg(target="parent")` 得到明确报错（非静默）。
- **降级面逐项定论**（任务书「逐项处理或明确不支持」）：
  - `/export jsonl`：**已实现**（客户端内存 sessionManager + 宿主 `session-export.js` 的 `exportSessionToJsonl`，dry run 验证产物含 session 头 + 原样 user + assistant 回复，紧凑 JSON 与原生同构，可被 `/import` 回读）
  - `/export html`：走 RPC `export_html`（第 3 步已有）
  - **明确不支持并写入 README**：`/tree`（leaf 导航是宿主侧状态）、`/import`（宿主侧导入）、`/reload`（宿主侧扩展重载）、`/scoped-models`（宿主启动参数，客户端只读）、`!cmd` 非流式（RPC bash 只有终态）、cycleModel 反向（本地快照算）、扩展自定义 footer/header/组件/快捷键（host 侧 rpc-mode 本就不转发）——前三者在 TUI 里明确报错「attach 客户端暂不支持」，不装成功。

### 本步挖出的三个真 bug（全部修复 + 测试复盖）

1. **探活即续命**：broker 原来对**任何** pi stdout 行（含 get_state 应答）刷 lastActivity——协调器每 5 分钟探活一次就把会话永久标成活跃，idle 停止永不触发。修：response 行不算活动（见上）。
2. **探活瞬态污染复核**：probe 本身是一个 socket 客户端，broker 短暂写 `clients=1/0`；pass 2a 复核读到自己的瞬态 → 把该停的跳过。修：决策快照改为探活后重载（探完 sleep 0.5 等落定）。
3. **被杀 broker 的收尾刷写**：SIGTERM 后 broker cleanup 自己翻转 stopped（reason="stopped (broker got SIGTERM)"）且把 lastActivity 刷成新值——kill 后的复核必被它骗过。修：复核提前到 kill 之前（verify-then-kill）；kill 后翻转时，泛化 reason 被 ours 覆盖、特化 reason（`stopped via pibg stop` 等）保留。

## 测试证据

### T4 干跑（fake pi，0 模型调用）——38/38 PASS

`/tmp/xbjs-t4/`（`run-dry.sh` + `t4-drive.py` + `fake-pi`；日志 `dry-run4.log`）。fake-pi 说全套
RPC（get_state/get_entries/get_messages/get_commands/get_session_stats/get_last_assistant_text/
prompt+脚本化事件流，条目跨 attach 累积；`FAKEPI_NO_SETTLE=1` 模拟挂起运行）。覆盖：

- **A/B/C wrapper 全链（pty）**：裸 `pi "dry 初始消息第一条"` → spawn → attach → 初始消息原样到达（fakepi.log 逐字验证）→ 回复可见 → `/export` → Ctrl+C×2 退出（rc=0）→ 会话照跑 + clients 归零；再 attach 历史可见；`pi -- --version` 的 `--` 语义（--version 作为消息投递）
- **D/F/K send --wait**：live 会话带回回复文本；唤醒 + 等回复；不 settle 的会话超时返回送达确认（rc=0）
- **E pi-bgd clients 保护 + idle 停止**：被动 viewer 连着（clients=1）→ 老化 2h → 不停；断开 → 停止（reason=idle, wakeable）
- **G/H 孤儿 socket 清扫、stopped 15 天 retired**
- **I flock 并发**：8 进程 × 25 次 update_entry 锤 + 4 个并行 reconcile → registry 合法 JSON、活会话未误停
- **J pi-bgd 单例**：watch 启动 → 第二实例立即退出（rc=0）→ SIGTERM 优雅停止 → status 正确
- **L 透传矩阵**（真 pi、0 调用）：`--version`/`-v`/`--list-models`/`list` 子命令、`XBJ_SESSION=0`、`PI_BG=0`、`--mode text`/`-p`/`-c`/`--session-id`/`-e`/`--no-session`/`-n`/`--thinking` + `--version` 探针全透传
- **M 非 tty 门控**：stdin 管道 / stdout 管道 → 透传 print 模式，不 spawn 会话（`PI_CODING_AGENT_SESSION_DIR` 隔离，无模型调用——print 模式无消息即无调用，print-mode.js:111-115 定量）
- **N 隔离性**：真 `~/.pi/agent/xbj-session/` 全程只有 config.json

### T4 真跑（真 pi + 真 模型服务）——13/13 PASS，1 条调用

`/tmp/xbjs-t4-real/`（`run-real.sh` + `t4-real-drive.py`；日志 `real-run.log`）。隔离
`XBJ_SESSION_BROKER_DIR` + `PI_CODING_AGENT_SESSION_DIR`：

- **R1（调用 #1）**：裸 `pi "只回复两个字：收到"`（pty，走仓内 wrapper）→ pty 画面实证：用户消息 → thinking → 回复「收到」→ footer `/tmp/xbjs-t4-real/work • work`（会话名 = wrapper 用 cwd 目录名）+ `默认模型 • max`；Ctrl+C×2 退出 rc=0；broker 存活、socket 在、clients=0；会话文件落隔离目录且两轮齐全（user「只回复两个字：收到」/ assistant「收到」）
- **R2（0 调用）**：老化 lastActivity → `pi-bgd reconcile` → 真 broker 被优雅停止（reason=`idle > 60m, no clients (stopped, wakeable)`，日志行留档），socket 清理、进程退出
- **R4 隔离性**：真 xbj-session 目录与真 sessions 目录全程无本轮文件

**模型服务 预算如实记录**：任务限额 ≤3 条「只回复两个字」级，实际用满 3 条。其中 2 条是首跑干跑时
的**意外消耗**——测试驱动跑在（zpi 托管的）本会话 bash 里，继承了 `ZPI_SESSION_ID`，wrapper
正确地走了「托管会话内再起 pi = 前台直跑」分支，回退把测试消息当任务跑了两轮真模型（产物在
`~/.pi/agent/sessions/--tmp-xbjs-t4-work--/`，两份完整轮次，留档）。修驱动（剥宿主 env 模拟用户
裸 shell）后全部路径 0 意外调用。教训入库：**在托管会话里测 wrapper，必须剥 `ZPI_*` /
`XBJ_SESSION_*` 宿主 env**。

### 装机验证（0 调用）

- `~/.local/bin/pi` = 新 wrapper（md5 与仓内一致）；`pi --version` 正常
- crontab 加 pi-bgd 行（幂等）；18:24:01 cron 拉起 watcher（pid 1778576），下一分钟 tick 撞单例立即退出；`pi-bgd status` 正常；真目录只新增 `pi-bgd.lock`/`pi-bgd.log`

## 本步拍板的决定（设计文档未明说、按其精神落实的）

1. **逃生口名沿用 `XBJ_SESSION=0`**（任务书「沿用现名或改 XBJ_*（说明）」）：第 2 步起 env 前缀已统一 XBJ_SESSION_*，逃生口现名即 XBJ 前缀；`PI_BG=0` 保留为旧名兼容（存量 zpi 会话/脚本注入的是它），两者等价，wrapper 注释与 README 已写明。
2. **wrapper 不吃任何 flag**（含 `-n/--name`、`--model`）：`--` 之前任何 `-` 开头参数透传原生——flag 语义（取值、报错、扩展 flag）交给原生 pi 最稳；要命名 hosted 会话用 `pibg new --name X` + `pi --attach X`。pibg new 的 `--model` 保留（open_session 用）。
3. **多条初始消息的投递方式**：首条走 IM 原生 initialMessage、其余启动前 follow_up 预排队（见实现要点）——不把 initialMessages 交给 IM 循环（会降级成 steering，偏离原生顺序语义）。
4. **wake+--wait 的等待策略**：入口先查状态、再等 agent_settled 事件（bg-first 竞态，见实现要点）。
5. **同 cwd 多个裸 `pi`**：registry 名字相同（cwd 目录名）但 sid 不同；名字匹配取第一个 live 条目，精确操作用 sid（wrapper 内部即用 sid attach）。README 已记。
6. **reconcile 的 reason 覆盖规则**：泛化 reason（`stopped (broker got …)`）被停令发起方覆盖（pibg stop / idle / unreachable），特化 reason 保留（先停先得）。

## 剩余未决（后续）

1. **模型切换跨客户端同步**：无 model_change 事件，另一客户端切模型本端 footer 不自动刷新（重 attach 即新）。可给宿主提 PR 加事件。
2. **宿主升级回归**：attach-client 依赖 InteractiveMode 的编译期私有方法名；pi 升级后跑 `/tmp/xbjs-t0/`（假 broker）与 `/tmp/xbjs-t4/`（fake pi wrapper 全链）两套干跑即可发现断裂。
3. **zpi 存量会话**：本机仍有 zpi 时代存活会话（含本报告作者会话自身），其 watchdog 周期重写 `~/.pi/agent/zpi/registry.json` 属既有行为，随其自然退出消失；`~/.pi/agent/zpi/` 留档不动（zcc 共用 place.lock）。
4. **多客户端同时 attach 的编辑器/对话框互斥**：host 单点状态、后操作者生效，无冲突检测（zellij 时代同样没有，先接受）。
5. attach 客户端 `/tree`、`/import`、`/reload`：需宿主加 RPC 才能支持，当前明确报错（见降级面定论）。
