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
  send 带 --wait、new 带 --print-sid/--attach；第 5 步加 continue / adopt /
  ensure_hosted 三态托管 + hosting.lock + 前台占用检测，attach / wake 自动
  唤醒；r-fix 加 resume = pi -r 的托管选择器后端；第 6 步加 parse_pi_fragment
  片段解析 + session 命令 + piArgs/sessionPath 转发 + 75 退出协议）、
  `resume-view.mjs`（r-fix：pi -r 的
  全屏选择器，纯 UI，选中经临时文件回 pibg）、`attach-client.mjs`（完全体 TUI 客户端；--message 初始消息、
  /export jsonl 客户端实现）、`pi-bgd`（中央协调器：watch/reconcile/
  status）、`pi-wrapper`（第 4 步裸交互默认托管 + 透传白名单 + 逃生口；
  第 5 步补 -c/--continue/--session-id 纯形状托管续会、-r 退出指路、
  real_pi 注入 XBJ_SESSION_FG=1；第 6 步 classify 标量分类 + 组合形状/
  带 flag 裸起托管 + --session 收编 + 75 回退）、`config.template.json`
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

## 第 6 步：组合形状也走托管（2026-12-17 晚，本会话）

用户口径：所有交互 pi 会话默认后台可 attach。第 5 步后残余的前台会话洞
= 组合形状（`pi -c --model x`、`pi -r --foo`——续会话参数与其他 flag
混用）与带 flag 的裸起（`pi --model x`），此前一律透传原生。

- **flag 面逐条核对**（本机 `dist/cli/args.js` parseArgs + main.js 的
  createSessionManager / resolveSessionPath / applyAgentDirArg，非记忆），
  分四类：选择器（-c/-r/--session-id/--session，优先级同原生
  `--session > -r > -c > --session-id`，--session-id 与其余同现 = 原生
  报错 → 透传）；转发型（--model/--provider/--thinking/-n/--models/
  --session-dir/工具与扩展开关/-e/--skill/--theme/…/未知长 flag（扩展
  flag，如 --plan））经 entry.piArgs 透传给 broker spawn 的 pi；透传类
  （-p/--print/--mode/--fork/--export/--no-session/--api-key/
  --list-models/-h/-v/--agent-dir/未知短选项——**pi 没有 -m 短选项**，
  `pi -c -m x` 原生报 Unknown option，不构成会话）整条交原生；冲突组合
  透传让原生报。逐项口径与出处见 extensions/xbj-session/README.md
  「组合形状与 flag 转发」节。
- **`--session <path|id>` 收编**（r-fix 报过的透传残余）：新命令
  `pibg session [--] --session <p|i>`，resolveSessionTarget 复刻原生
  resolveSessionPath 本地子集（路径样→绝对路径；精确 id→前缀 id；当前
  桶→全局），broker 用 `--session <path>` 开文件（entry.sessionPath，
  桶外路径 / 跨项目都能开）；跨项目命中**有意偏离**原生：不问「fork 到
  当前目录」，直接原目录续（収编语义，同第 5 步 --session-id 跨目录），
  打 stderr 提示。
- **wrapper 重构**：classify 子 shell 只产标量（透传类有无 + 选择器字母
  串；值吞噬规则同 args.js——已知值 flag 无条件吞下一 token，`pi --model
  -c` 里 -c 是值不是选择器；未知长 flag 仅当下一 token 不以 -/@ 开头才
  吞；`--` 后停止扫描），原始 argv 原样放进 `--` 之后的片段交 pibg 拆
  （单一张 flag 表在 pibg 的 parse_pi_fragment，shell 侧不复制解析）；
  分派 = session/resume/continue/new --attach；**75 回退协议**：pibg
  spawn 失败（pi 拒了 flag/模型）以 75 退出并带 broker 日志尾，wrapper
  拿**原始 argv**（不是 pibg argv——首版就在这栽过）回退前台直跑让原生
  报真错；其他非零码不回退（前台占用拒绝等场景回退 = 双开）。
- **pibg**：`continue`/`resume`/`session`/`new --attach` 四入口统一吃
  `--` 后的 pi argv 片段（parse_pi_fragment：转发型 flag→piArgs、消息
  词→attach 初始 prompt、选择器吃掉、blocked flag 拒绝——`--api-key`
  是秘密，会落 registry 和 broker 日志）；`ensure_hosted` 加
  sessionPath/sessionDir/pi_args，piArgs 三态语义（_UNSET 不动 /
  list 覆写 / None 清）＝「该会话当前的启动配置」：spawn 写入、broker
  重启 pi 同 argv、attach/wake 唤醒沿用、裸 pi -c 显式清；活会话收到
  附加参数不重启打提示并消费。**前台占用检测改为「有会话文件/在册才
  查」**：全新 sid（空桶 pi -c 新开、pibg new）跳过——没有可冲突的
  文件，同目录双开是原生允许的（旧版对空桶 -c 会误拒）。spawn 失败
  统一 spawn_failed：杀干净、标停、日志尾、exit 75。
- **broker**：pi_cmd 支持 entry.sessionPath（`--session <path>`）与
  entry.piArgs（append 到 argv；--api-key 已在 pibg 拦下，日志回显安全）。
- **测试**（`/tmp/xbjs-t7/`，零污染 + 真 LLM 恰 1 条）：T1 路由矩阵 51
  项（fake pibg + fake 真pi：分类/`--`/透传/逃生口/非 tty/75 回退），
  T2 转发链路 18 项（真 pibg + 会应答最小 RPC 的 fake broker-pi——
  broker 是纯管道，get_state 由 pi 回答，哑 fake 会被探活判死（首版
  事故）+ fake attach），E2E 真 pi 1 条「只回复两个字」
  （`pi -c --model 默认模型`：spawn argv、会话文件 model、回复渲染
  全验）。真实 registry 判据改为 sid 集合（本会话自己就活在真实托管
  registry 里，md5 必然漂移；测试期间还撞上一个并发的真实新会话——
  用户/其它进程在 ~/tmp 裸起 pi，新 wrapper 直接托管，算一次意外的
  生产验证）。装机 `~/.local/bin/pi` 与仓内 md5 同步（ad3d476d…）。

## 现状与下一步（2026-12-17 全部收敛后交接）

- **已交付**：六步施工 + 三轮修补全部完成并提交（59d82c9 → 91f5954 共 5 个 xbj-session 提交）。所有交互 pi 会话默认后台托管可 attach（纯/组合形状/带 flag 裸起/--session 全收编，透传类口径见 extensions/xbj-session/README「组合形状与 flag 转发」）。/seen 在两条进入路径（pibg attach、pi agents→Enter）均验证可用；Ctrl+X 强停二次确认。等用户冒烟 + push（公开仓，push 前过内容）。
- **测试纪律**：一切改动以 parity 对拍为准（pi/xbj-session/parity/，fake 模型服务 零额度，三臂 A 原生/B takeover/C agents-view 直构）；真 pi 调用 ≤1-2 条「只回复两个字」，勿断言模型用词。改公共文件后立即 node --check。
- **派工纪律**：按活并行、不按文件划分（edit 工具天然区域合并）；git worktree 可用（基线已提交）。
- **用户裁定（勿翻案）**：agent 无关总线化重构（CC adapter 等）先不做；agents view 只显示运行中（已停/失联恢复走 pibg send / pi attach，不进视图）；Ctrl+X 二次确认；maxDepth=3；无斜杠命令。
- **逃生口**：XBJ_SESSION=0（旧名 PI_BG=0）= 前台直跑；XBJ_SESSION_ATTACH_CLIENT=legacy = 旧影子客户端（仅验证用）。
- **已知限制 11 条**：pi/docs/xbj-native-attach-plan.md §三（/tree、/import、!cmd 非流式等，含 /seen 捕获数据已修——磁盘加载已实现）。
- **遗留小项（不阻塞）**：pibg send 唤醒不记 parentSid（被唤醒方 send_msg(parent) 不可用，按名直发可绕）；长会话 get_entries 增量重放；agents-view 首绘 ~0.7s；pi 原生不渲染历史压缩块（对拍确认与原生一致，非漏，改它需上游）。
- **机器事实**：~/.local/bin/env 坏 shim 已修（2026-12-17，备份 .shim-broken-202609）；pi thinking 级别按会话持久化，唤醒不套用新全局默认（改老会话用 RPC set_thinking_level 或 attach 内切换）。
