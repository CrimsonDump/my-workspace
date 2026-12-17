# xbj-session 设计定稿（2026-12-16 晚，会话「pi-bg」讨论定案）

原名 pi-bg / better-pi-sessions，2026-12-16 用户定名 xbj-session，第 2 步起
文档与代码统一改名（含 env：`XBJ_SESSION_*`，默认目录：`~/.pi/agent/xbj-session/`）。

## 目标（用户原话锚定）

- **所有 pi 会话默认后台常驻**：关 pane、关 tab、关整个 zellij、关终端都不死；以后不存在「关掉就中断消失」的 pi 会话
- **attach = 完全接管**：`pi --attach X` 进去就是和原生 pi 一模一样的 TUI（编辑器、斜杠命令、模型切换……CC agent view 同款体验）；不是降级的流式视图
- pi 会话之间、CC↔pi 之间可收发消息；列出 / 打开 / 关闭会话
- **全部能力与 zellij 无关**（zellij 只是用户碰巧放 attach 客户端的地方）
- 一个新 pi package 实现，**整体替换 zpi**

## 架构（CC 同构）

```
会话进程: pi --mode rpc --session-id X（无头常驻，无 tty）
   │  由 bg-broker（每会话一个 detached 持有进程，~百行）拉起：
   │    unix socket $XBJ_SESSION_BROKER_DIR/<sid>.sock（默认 ~/.pi/agent/xbj-session/）
   │    命令/事件在 N 个客户端间复用
   │    子进程归 broker 管，任何 pi 会话 / zellij 死亡都不影响
   ├── pi --attach X   ← 扩展注册的 flag：InteractiveMode + RPC 通道
   ├── open_session / send_msg / list_session / close_session（扩展四工具，
   │    socket 客户端；薄封装 exec pibg，生命周期逻辑全在 python 包里）
   ├── pibg CLI（CC / shell 入口，同一客户端）
   └── `pi` wrapper：spawn broker + 立即 attach（所有交互会话默认走这条）
```

## 今晚已验证的事实（新会话不必重验）

1. **RPC 无头跑通**：`pi --mode rpc --session-id pibg-rpc-2 --session-dir /tmp/pibg-rpc-test-sessions`，stdin 写 `{"id":"r1","type":"prompt","message":"只回复两个字：收到"}` → 会话文件里 user/assistant 轮次齐全（回复「收到」）。事件流类型实测：`response / agent_start / message_start / message_update / message_end / turn_start / turn_end / agent_end / agent_settled / extension_ui_request`（注意：**没有** `type:"message"` 事件，消息载荷在 message_* 里）。
2. **prompt 命令形状**（docs/rpc-commands.md）：`{"id","type":"prompt","message","images"?,"streamingBehavior":"steer"|"interrupt"?}`——steering 是协议字段，替代 zpi 的按键注入 + 智能中断；多行长消息从此可用。
3. **SDK 公开导出**（`dist/index.d.ts`，包内可直接 import）：`InteractiveMode`（构造：`constructor(runtimeHost: AgentSessionRuntime, options?: InteractiveModeOptions)`——TUI 与 agent 运行时解耦）、`RpcClient`、`runRpcMode`、TUI 组件全套（`CustomEditor`、`AssistantMessageComponent`、`UserMessageComponent`、`ToolExecutionComponent`、`FooterComponent`、`ModelSelectorComponent`、主题…）、`AgentSessionRuntime`、`createAgentSession*`。`pi-tui` 是独立包。
4. 扩展能力边界：**工厂期不能起后台资源，事件回调里可以**（zpi 的 subscriber 子进程 + watchdog 定时器是先例）；扩展可注册 CLI flag（`--plan` 先例）；扩展可 import 宿主 SDK。
5. `pi` wrapper 劫持 bug 已修（白名单透传：`--mode/-p/--print/--no-session/-c/--continue/-r/--resume/--session/--session-id/--fork/--export/-e/--extension` 及子命令全部直通，只转全新交互启动）。

## 待定量的关键点

`pi --attach` 的完全体 = 给 `InteractiveMode` 喂一个 **RPC 通道背书的 AgentSessionRuntime 适配层**。工作量取决于该接口宽度——**动工第 3 步前先读 `dist/core/sdk.ts`（或 .d.ts）里 AgentSessionRuntime / AgentSessionServices 的面**。fallback：用公开组件自己拼（体验对齐度略降但仍是真编辑器真命令）。

## 施工顺序

1. **bg-broker + registry 接线 + pibg 切 socket** ✅（2026-12-16 完成，报告
   `pi/docs/pi-bg-step1-report.md`——成文时包名还叫 pi-bg，第 2 步已改名
   xbj-session；工具行为不变，env 前缀 PI_BG_* → XBJ_SESSION_*、默认目录
   ~/.pi/agent/bg → ~/.pi/agent/xbj-session）
   - broker：python3（本机无 socat 依赖顾虑），setsid 脱离，`XBJ_SESSION_BROKER_DIR` 可覆盖（测试用隔离目录）
   - registry 生命周期逻辑**当晚已写在 zpi/index.ts**（stopped/wake/retention 14 天/parent），已搬进新包，字段去掉 paneId/tabId，加 socket 路径与 parent sid
2. **新包 `pi/extensions/xbj-session/` 四工具切 socket；zpi 退役** ✅（2026-12-16
   完成，报告 `pi/docs/xbj-session-step2-report.md`）；zpi 归档在
   `pi/extensions/zpi/`（index.ts → index.ts.retired，README 顶部退役横幅，zellij 踩坑记录保留）；auto-mem 的 /memory 依赖 zpi 开 pane——用户 2026-12-16 已停用 auto-mem（见其未提交改动），无碍
3. **`pi --attach` 完全体客户端** ✅（2026-12-16 完成，方案定量
   `pi/docs/xbj-session-step3-plan.md`、报告 `pi/docs/xbj-session-step3-report.md`）
   - 路线拍板：**RPC 通道背书的 AgentSessionRuntime 适配层**（非组件拼装）：InteractiveMode
     构造只吃一个 runtimeHost（dist/main.js:868 同款接线），客户端给 RemoteRuntime ——
     本地真 services（createAgentSessionServices，同机同文件）+ RemoteAgentSession
     （方法→RPC 命令、getter←事件流同步）+ SessionManager.inMemory（get_entries 灌入）
   - `attach-client.mjs`（pi/xbj-session/，Node ESM，绝对路径 import 宿主 SDK）；
     `pibg attach` 解析目标后 exec 它；wrapper `--attach` 路由不变（零改动）
   - 线上 message_update 剥掉累积快照 → 客户端从 message_start + delta 重建
     （StreamReconstructor）；扩展 UI 走 extension_ui_request/response 转发，
     客户端用 InteractiveMode 同名私有方法渲染
   - 降级面（无 RPC 对应，报告列全）：/tree、/export jsonl、/import、/reload、
     /scoped-models、!cmd 非流式、cycleModel 反向、扩展自定义 footer/header/组件/快捷键
4. wrapper 默认化（spawn + attach）+ idle 看门狗（flock 单例，事件流静默 + 无 attach 客户端 → 超时 kill → stopped）✅（2026-12-17 完成，报告
   `pi/docs/xbj-session-step4-report.md`）
   - wrapper：裸交互 `pi [消息]`（stdin/stdout 均为 tty）= `pibg new
     --print-sid` 拉会话（名默认 cwd 目录名）+ `pibg attach` 接管终端，
     消息依次作初始 prompt；拉起失败回退前台直跑；透传白名单不变；
     逃生口 `XBJ_SESSION=0`（现名）+ `PI_BG=0`（旧名兼容）；非 zellij 裸
     终端同一行为（tty 判定，与 zellij 无关）
   - pi-bgd：`pi/xbj-session/pi-bgd`（cron 保活，zcc watcher 同款 flock
     单例；watch/reconcile/status）：对账 registry↔socket（死会话转
     stopped、清孤儿 socket）、idle 停止（lastActivity 超时 **且** 无
     attach 客户端）、stopped 过期除名；核心全在 reconcile_registry
   - registry 读写加 flock（registry.lock，读-合并-写与整表翻转都持锁；
     reconcile 两段式：探活不加锁，翻转前复核条件）
   - 清欠：send_msg 加 waitReply / waitTimeoutSeconds（pibg send
     --wait：agent_settled + get_state 无 pending 判完成，带回回复文本，
     超时返回送达确认）；交互会话 parent 不可达随 wrapper 默认化消除
     （白名单透传 / 逃生口启动的残余场景仍有明确报错）；降级面逐项定
     论——/export jsonl 客户端实现（宿主同一段序列化代码），/tree
     /import /reload 等明确「不支持」并写入文档
5. **原生选项全兼容：交互续会话也托管** ✅（2026-12-17 完成，报告
   `pi/docs/xbj-session-step5-report.md`；动机：用户 `pi -c` 命中透传白名单
   直通原生前台，关 pane 即死——所有交互路径统一后台托管，非交互透传不变）
   - wrapper：纯形状 `pi -c`/`--continue`/`--session-id X`（tty 下、无其他
     flag、可带消息）→ `pibg continue`；组合形状（与任何 `--` 前 dash 参数
     同现）仍透传原生（flag 语义留在原生侧）；`-r/--resume` 见下方 r-fix
     一节；`--session` 透传（可跨项目 + fork 交互提示，v1 不托管）；非 tty /
     逃生口 / 子命令 / 托管内直通不变；real_pi 注入 `XBJ_SESSION_FG=1`
     供前台占用检测
   - pibg：`continue [--sid X] [msgs…]`（sid 解析精确复刻原生
     findMostRecentSession：cwd 转义桶名（`/\:`→`-`、点号下划线原样）、
     mtime 降序 + header 校验；桶空 = 新开）；`adopt [sid] [--name N]`
     （登记 stopped entry，cwd 取会话 header、name 取 session_info 或目录
     名；省略 sid = 最新）；`ensure_hosted(sid)` 三态统一入口（在册活着
     直接用 / 在册停或 socket 失联 → 唤醒 / 不在册 → adopt 后唤醒）+
     `hosting.lock` 进程外互斥 + 前台占用检测（读 /proc environ 的 FG
     标记 + cwd 匹配——pi 设 process.title 后 cmdline 不可见；broker 的
     pi 带 SESSION_ID 不误伤）；`attach`/`wake` 对已停会话不再报错、自动
     ensure_hosted（attach 对不在册但有会话文件的 sid 收编）
   - **绝不双开**：三态判定 + hosting.lock（并发入口串行化）+ broker
     double-spawn guard 三层；前台占用（经 wrapper 的前台 pi）直接拒绝
   - 有意偏离原生一处：`--session-id X` 指到其他目录的既有会话时收编该
     会话（原生在当前 cwd 新建同 id 会话，会产生两份）

## 当前仓状态（2026-12-17 第 5 步后，全部未提交）

- `pi/extensions/xbj-session/`：`bg_broker.py`（broker + registry/config/
  probe/kill/reconcile 共享模块，第 4 步加 registry flock、两段式 reconcile、
  clients 感知 idle、孤儿 socket 清扫、append_entry）+ `index.ts`（四工具，
  exec pibg；send_msg 带 waitReply）+ README
- `pi/xbj-session/`：`pibg`（socket 版 CLI；attach 带初始消息 + 环境注入、
  send 带 --wait、new 带 --print-sid；第 5 步加 continue / adopt /
  ensure_hosted 三态托管 + hosting.lock + 前台占用检测，attach / wake 自动
  唤醒；r-fix 加 resume = pi -r 的托管选择器后端：resume_rows 三态行 →
  resume-view → ensure_hosted → attach）、`resume-view.mjs`（r-fix：pi -r
  的全屏选择器，纯 UI，选中经临时文件回 pibg）、`attach-client.mjs`（完全体 TUI 客户端；--message 初始消息、
  /export jsonl 客户端实现）、`pi-bgd`（中央协调器：watch/reconcile/
  status）、`pi-wrapper`（第 4 步裸交互默认托管 + 透传白名单 + 逃生口；
  第 5 步补 -c/--continue/--session-id 纯形状托管续会、-r 退出指路、
  real_pi 注入 XBJ_SESSION_FG=1）、`config.template.json`
- `pi/extensions/zpi/`：归档（README 横幅 + `index.ts.retired`）；
  `~/.pi/agent/zpi/` 运行时目录（旧 registry、place.lock）留在仓外不动——
  zcc 还共用 place.lock
- install.sh / 根 README / 本设计文档已同步 xbj-session 命名；install.sh
  第 4 步起还装 pi-bgd 的 cron 保活行（幂等）
- **用户的未提交改动勿动**：根 `README.md` auto-mem 行、
  `pi/docs/auto-mem-design.md` §12、未跟踪的 `pi/docs/xbj-compact-plan.md`；
  `pi/docs/pi-bg-step1-report.md` 为第 1 步产出，保留原名不改
- 各步测试证据：第 1 步 `~/.pi/agent/sessions/--tmp--/*zpitest*`、
  `/tmp/pibg-rpc-test-sessions/`、`/tmp/zpitest-1701107/`；第 2 步见其报告；
  第 3 步 `/tmp/xbjs-t0/`、`/tmp/xbjs-t3/`；第 4 步 `/tmp/xbjs-t4/`

## 归档：zellij 托管阶段学到的事实（该路线已否决，防重蹈）

- `zellij attach <名> --create-background -- <命令>` 建 detached 会话；两种僵尸残留：pane 全死 = 无标记（`kill-session` 管），客户端死 = `(EXITED)`（`delete-session` 管），不存在的两者都报成功——存活判定须「在列表且有终端 pane」
- About 浮动 pane 会抢 attach 焦点吞按键（建完须 hide-floating-panes）；嵌套 attach 需 clear-defaults 配置穿透，代价是 chrome 全丢 + EXITED 尸体复活边角——用户实测否决
- `list-sessions` 不暴露 attach 客户端状态
- 历史：本设计之前先后否决了 pane 托管（进程随 zellij 死）、tmux 托管（引入第二复用器）、zellij 会话托管 + 嵌套 attach（套娃）。根因都是「给 tty 找宿主」；RPC 模式根本不需要 tty。

## 命名（2026-12-16 用户定；第 2 步落实）

- 包/目录名：**xbj-session**（2026-12-16 用户定，替代此前更名决定；文档与代码中的 pi-bg / better-pi-sessions 字样已在第 2 步统一改，含 env 前缀 `XBJ_SESSION_*` 与默认目录 `~/.pi/agent/xbj-session/`）
- 四个工具名：**`open_session` / `send_msg` / `list_session` / `close_session`**（替代 zpi_open/zpi_send/zpi_list/zpi_close；promptGuidelines 等文案随之改。同日晚补充：自定义系统提示词开头启用后 pi 不再生成 `<tools>/<rules>/<docs>` 三段——pi 1.10.0 `dist/core/system-prompt.js` 的 `buildSystemPromptSections` 在 customPrompt 分支跳过它们，触发规则改写入各工具 description（随原生工具声明发给模型），promptSnippet / promptGuidelines 已从 index.ts 删除）
- pibg CLI 子命令不变（send/attach/list/stop/new）；**不注册斜杠命令**（原 /zpi 删除，2026-12-16 用户定——list_session 工具已覆盖）

## 四项修订（2026-12-16 用户定）

1. **maxDepth 保留 3**。证据：ZPI_DEPTH 分布 180×1、3×0、1×3、无 ≥4——只有一个会话跑到过第 3 层，限制几乎从未真咬到（注意：grep 会话文件里「已达到 zpi 嵌套上限」出现 200 次不可采信——包含大量只是读过 zpi 源码的会话回显）。
2. **取消 keep- 豁免**：配置删 keepPrefix；idle 停止与 stopped 过期对所有会话一视同仁（stopped 可唤醒已经覆盖了 keep 的诉求，做减法）。
3. **parent 回报约定移出插件**：插件只在 registry 记 parent sid（让 send_msg(target="parent") 可解析），**不再自动往任务尾部追加任何回报话术**——怎么让子会话回报是派活方 prompt 自己的事。
4. **架构澄清为中央协调**：`pi-bgd`（cron 保活，zcc watcher 同款）做中央协调器——对账 registry↔socket、idle 停止、按需唤醒；每会话 broker 仍独立持有子进程（pi-bgd 死了会话照跑，重启后对账自愈）。比「单进程攥着全部会话管道」多一层容错：协调器不是单点故障。

## r-fix：`pi -r` 托管化（2026-12-17 下午，会话 xbj-r-fix）

用户报「pi -r 拿到的会话不符合要求」——原生选择器不感知托管态、选完走前台直跑，
会话落在托管外，违反「所有交互会话默认后台托管」。

- wrapper：纯形状 `pi -r`/`--resume`[+消息]（tty 下、无其他 flag）→
  `pibg resume`（组合形状 / 非 tty / 逃生口 / 托管内仍透传原生，同 -c 规则）
- pibg：`resume [msgs…]`——`resume_rows()` 列当前 cwd 桶的会话（mtime 降序 +
  header 校验，同原生 SessionManager.list 的 current-folder 规则；上限 200
  行），托管三态标注：● 运行中（在册且探活应答）/ ○ 已停（在册已停，或 live
  标记但 socket 已死——等价已停）/ · 不在册；选中 → `ensure_hosted` →
  attach（pi -c 同款语义，绝不双开），剩余词作初始消息（原生 `pi -r <msgs>`
  同形）；非 tty 退化为文本列表；空桶 = 空列表（原生 -r 不新建会话，开新走
  裸 pi / pi -c）
- 新文件 `pi/xbj-session/resume-view.mjs`：纯 UI 选择器（零生命周期逻辑），
  数据进 / 选中出都走 pibg 的临时文件（argv/env 不背 JSON，tty 不落机器可
  读输出）；↑↓/jk 移动、Enter 恢复、q/Esc/Ctrl+C 退出（pibg 静默退出 0，
  同原生「No session selected」）；键解码沿用 agents-view 的结论（合并 chunk
  逐键拆、CSI/SS3/Alt 处理）
- 测试：`/tmp/xbjs-t6/`（PI_CODING_AGENT_DIR + XBJ_SESSION_BROKER_DIR 双隔离，
  真 LLM 恰 1 条造会话文件）：T1 路由矩阵 6/6（纯形状接管；组合形状 /
  非 tty / 逃生口透传原生，与原生行为逐项对齐）、T2 选择器三态 + 收编唤醒
  8/8、T3 真会话文件端到端 7/7（选择 → ensure_hosted → attach 历史可见、
  registry live、会话文件无分叉）；真实 ~/.pi/agent/xbj-session 全程未动
  （隔离目录零污染，registry md5 前后一致）

## 待办（2026-12-17 第 5 步后交接）

- **切换提速（xbj-fast2 会话在做）**：agents-view ↔ 会话进出数秒级 → 目标 <500ms。方案：attach-client.mjs 重构为可导出 attach(opts)（import.meta.url 守自动 main），agents-view import 后进程内进出（SDK 只加载一次）；← 退出收尾排查多余等待。列表探测已改并行+250ms。worker 被关 pane 中断，会话文件 zpi-xbj-switch-fast-26d6 可恢复。第 5 步实测补充：agents-view spawnSync attach-client 期间自身的 stdin 监听还挂着会抢按键（Enter 后 Ctrl+C 偶发被吞），进程内进出方案顺带解决；attach-client 冷启动（node + SDK + InteractiveMode + 历史重放）偶发 >30s，过早敲键会被吞——与提速同源，一起看。
- `-r/--resume` 托管化（可选）：等 agents-view 重构后评估「xbj 版选择器 →
  选中走 ensure_hosted」。→ **r-fix 已做（见上）**。
- 用户已验收：四工具、attach 完全体、pi agents 选择器（Enter 唤醒已停会话已实现）、← 空编辑器退出。
- 全部改动仍未提交（含用户自己的 auto-mem 两条）。
