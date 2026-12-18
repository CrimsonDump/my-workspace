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

1. **bg-broker + registry 接线 + pibg 切 socket** ✅（2026-12-16 完成；成文时
   包名还叫 pi-bg，第 2 步起更名 xbj-session：env 前缀 `PI_BG_*` →
   `XBJ_SESSION_*`、默认目录 ~/.pi/agent/bg → ~/.pi/agent/xbj-session）
   - broker：python3（本机无 socat 依赖顾虑），setsid 脱离，`XBJ_SESSION_BROKER_DIR` 可覆盖（测试用隔离目录）
   - registry 生命周期逻辑**当晚已写在 zpi/index.ts**（stopped/wake/retention 14 天/parent），已搬进新包，字段去掉 paneId/tabId，加 socket 路径与 parent sid
2. **新包 `pi/extensions/xbj-session/` 四工具切 socket；zpi 退役** ✅（2026-12-16
   完成）；zpi 已于 2026-12-18 删除（git 历史可考；zellij 托管阶段的踩坑记录
   见本文末「归档」节）；auto-mem 的 /memory 依赖 zpi 开 pane——用户
   2026-12-16 已停用 auto-mem（理由见 auto-mem-design.md §12），无碍
3. **`pi --attach` 完全体客户端** ✅（2026-12-16 完成）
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
4. wrapper 默认化（spawn + attach）+ idle 看门狗（flock 单例，事件流静默 + 无 attach 客户端 → 超时 kill → stopped）✅（2026-12-17 完成）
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
5. **原生选项全兼容：交互续会话也托管** ✅（2026-12-17 完成；动机：用户 `pi -c` 命中透传白名单
   直通原生前台，关 pane 即死——所有交互路径统一后台托管，非交互透传不变）
   - wrapper：纯形状 `pi -c`/`--continue`/`--session-id X`（tty 下、无其他
     flag、可带消息）→ `pibg continue`；组合形状（与任何 `--` 前 dash 参数
     同现）仍透传原生（flag 语义留在原生侧）；`-r/--resume` 见下方 r-fix
     一节；`--session` 透传（可跨项目 + fork 交互提示，v1 不托管）；非 tty /
     逃生口 / 子命令 / 托管内直通不变；real_pi 注入 `XBJ_SESSION_FG=1`
     供前台占用检测
   - pibg：`continue [--sid X] [msgs…]`（sid 解析曾精确复刻原生
     findMostRecentSession——12-18 二期起删，见「续会话族全原生化」节）；
     `adopt [sid] [--name N]`
     （登记 stopped entry，cwd 取会话 header、name 取 session_info 或目录
     名；省略 sid = 最新）；`ensure_hosted(sid)` 三态统一入口（在册活着
     直接用 / 在册停或 socket 失联 → 唤醒 / 不在册 → adopt 后唤醒）+
     `hosting.lock` 进程外互斥 + 前台占用检测（读 /proc environ 的 FG
     标记 + cwd 匹配——pi 设 process.title 后 cmdline 不可见；broker 的
     pi 带 SESSION_ID 不误伤）；`attach`/`wake` 对已停会话不再报错、自动
     ensure_hosted（attach 对不在册但有会话文件的 sid 收编）
   - **绝不双开**：三态判定 + hosting.lock（并发入口串行化）+ broker
     double-spawn guard 三层；前台占用（经 wrapper 的前台 pi）直接拒绝
   - 曾有意偏离原生一处：`--session-id X` 指到其他目录的既有会话时收编该
     会话——12-18 二期已删（回原生口径：当前 cwd 以该 id 新建，见下节）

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

## r-fix → r-native：`pi -r` 托管化 → 原生化（2026-12-17 / 12-18）

r-fix（12-17，会话 xbj-r-fix）：用户报「pi -r 拿到的会话不符合要求」——原生
选择器选完走前台直跑，会话落在托管外。当时做法：wrapper 纯形状 `-r` →
`pibg resume` + 手搓选择器 `resume-view.mjs`（列 cwd 桶 + 托管三态）。

r-native（12-18，用户在 my-workspace 会话定调）：**「我不要你模仿一个乞丐，
我要你原生的功能就用原生」**——手搓选择器是对 attach 时代已否决的「模仿」
路线的重蹈。删除 resume-view.mjs，改为：

- `pibg resume`：起**真 pi**（`dist/cli.js -r`，片段 flag 原样透传——原生
  校验、原生报错、原生组合优先级）跑**原生**会话选择器
  （SessionSelectorComponent：搜索 / `re:` 正则 / "短语"精确 / Tab 切
  Current Folder ↔ All / 排序 / 改名 / 删除，与原生 pi -r 同一代码路径）
- 扩展进程内交接 `pi/extensions/xbj-session/client/handoff.mjs`
  （一期名 XBJ_SESSION_RESUME_OUT，二期扩族时改名 XBJ_SESSION_HANDOFF_OUT）：
  选择器在 main.js createSessionManager（:610）
  跑完，扩展工厂在 IM 构造前装 patch；IM.run() 开头（init 之前——无 TUI、
  无信号处理器、终端已被选择器恢复）把原生选定会话的 {sid, sessionFile,
  cwd} 写进交接文件后 exit(0)。交接是**选择器无关**的：-r 选中的、--session
  指到的，都是「IM 即将本地运行的那个会话」
- pibg 读交接 → `ensure_hosted`（cwd/sessionPath 用交接值——跨项目会话
  在 All 页签选中的按原目录收编）→ attach（native takeover 客户端）。
  未选（q/Esc/Ctrl+C）= 原生「No session selected」退 0（原生在
  createSessionManager 里就 exit(0)，扩展都没加载，天然零副作用）
- 边界：`-n/--name` 客户端原生落盘（appendSessionInfo），piArgs 不再带
  （防 host 唤醒二次追加）；--no-extensions 拒进（交接依赖扩展加载，否则
  IM 静默前台裸跑）；非 tty die（原生 -r 同样需要终端）；**托管三态标注
  （● 运行中 / ○ 已停 / · 不在册）不再显示**——原生选择器没有这列，往里
  塞列 = 又一次模仿；活会话看 `pi agents`，在册全量看 `pibg list`
- 测试：parity 新增 arm-D（run_parity.py，fake provider 零额度）：d1 搜索+
  Enter → 托管 attach（历史可见 + registry live）、d2 Esc 取消 = 原生
  「No session selected」退 0 + 全部会话文件零写入（handoff 退出点不写盘
  的实证）、d4 跨项目（All 页签选别的 cwd 的未托管会话 → 原目录收编）、
  d5 非 tty die；全量四臂 63/63，真 `pi -r`（wrapper 路由）E2E 隔离环境
  验证通过

## 二期：续会话族全原生化（2026-12-18 晚，同会话）

用户：「做，不要自己做丐版，做完之后再查一遍，然后删干净黑历史」——
`pi -c` / `pi --session-id X` / `pi --session <path|id>` 同样不再用 python
复刻原生解析，与 `-r` 共用同一 handoff 机制（env 改名
XBJ_SESSION_HANDOFF_OUT，pibg 抽公共件 `_native_handoff` / `_finish_handoff`，
三命令成薄壳）：

- `pibg continue`：起真 pi——findMostRecentSession（-c）/ findById+
  未找到黄字告警新建（--session-id）/ 空桶新建，全原生；`--sid` 是 pibg
  便利参数（映射 --session-id 注入，顺手吃掉冗余 -c/-r 防原生冲突报错）
- `pibg session`：起真 pi——resolveSessionPath（路径/精确/前缀 id）；
  跨项目命中原生「Fork this session into current directory?」确认
  （promptConfirm readline [y/N]：y = fork 到当前目录后托管新会话，
  n = 原生 Aborted 退 0）。**两处旧偏离删除**：--session 跨项目
  「直接原目录续」、--session-id 跨目录「收编既有会话」——都回到原生
  口径
- **unborn 会话**（实测踩坑后补的机制）：原生 SessionManager._persist 在
  `_hasConversation()` 为真（首轮对话）前**不写文件**——空桶 -c / 未找到
  --session-id 的会话在客户端里只有内存态，交接报的是幻影路径。若把
  幻影路径当 sessionPath 给 broker，host `--session <幻影>` 会在该路径
  newSession 出**随机新 sid**，登记条目与宿主实际会话分叉（arm-E e3/e4
  实测：bucket 空、条目 closed 后成僵尸）。修法：pibg 对不存在的
  sessionFile 不传 sessionPath——broker 走 `--session-id <sid>`，host 用
  原生「未找到则以该 id 新建」接生，条目/宿主同 sid，首轮对话后文件以
  该 sid 落盘；`-n` 同理注入 host piArgs（客户端内存态的名字落不了盘；
  已落盘会话的 -n 客户端已原生 appendSessionInfo 且 piArgs 已剥，不二次
  追加）。显式不存在的路径（`pi --session /x/y.jsonl`）会落到桶内默认
  位置而非字面路径——原生前台会在字面路径接生，托管版取可发现性
  （README 已知边界有记）
- 删除：`resolve_session_target`（python 复刻 resolveSessionPath）整体
  删除；`find_latest_session_file` 保留但只剩 `pibg adopt`（pibg 自有
  工具，非 pi 流程复刻）一个调用方；pibg 对选择器冲突/空 `--session-id=`
  的自查报错删除（原生报真错）
- 测试：parity 新增 arm-E 九 case：e1 裸 continue=原生最新、e2 --sid+
  --model（piArgs 落 entry）、e3 空桶新建（unborn：首轮后文件以条目 sid
  落盘——防分叉回归）、e4 --session-id 全新 id（原生告警+以该 id 接生）、
  e5 --session 前缀解析、e6 跨项目 fork 确认（y → fork 托管在当前目录，
  原文件零改动不入册）、e7 非 tty、e8 -n 原生落盘；真环境 `pi -c` /
  `pi --session` 抽查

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
  `pibg session [--] --session <p|i>`，resolveSessionTarget 曾复刻原生
  resolveSessionPath 本地子集 + 跨项目**有意偏离**（不问「fork 到当前
  目录」，直接原目录续）——12-18 二期起 python 复刻整体删除，回原生
  resolveSessionPath + fork 确认（见下节）。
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

- **已交付**：六步施工 + 三轮修补全部完成并提交（59d82c9 → 91f5954 共 5 个 xbj-session 提交，其后另有 /seen 直构崩溃修复、zcc 标题愈合等修补）。所有交互 pi 会话默认后台托管可 attach（纯/组合形状/带 flag 裸起/--session 全收编，透传类口径见 extensions/xbj-session/README「组合形状与 flag 转发」）。/seen 在两条进入路径（pibg attach、pi agents→Enter）均验证可用；Ctrl+X 强停二次确认。2026-12-18 已过内容审查（脱敏、过时信息清理）并 push。
- **测试纪律**：一切改动以 parity 对拍为准（pi/xbj-session/parity/，fake 模型服务 零额度，三臂 A 原生/B takeover/C agents-view 直构）；真 pi 调用 ≤1-2 条「只回复两个字」，勿断言模型用词。改公共文件后立即 node --check。
- **派工纪律**：按活并行、不按文件划分（edit 工具天然区域合并）；git worktree 可用（基线已提交）。
- **用户裁定（勿翻案）**：agent 无关总线化重构（CC adapter 等）先不做；agents view 只显示运行中（已停/失联恢复走 pibg send / pi attach，不进视图）；Ctrl+X 二次确认；maxDepth=3；无斜杠命令；attach 的退出键 = ← 空编辑器（CC 同款）——Ctrl+Z 被否（pi 默认绑 app.suspend，SIGTSTP 会挂起整个前台进程组、含 agents-view 父进程，语义冲突）。
- **逃生口**：XBJ_SESSION=0（旧名 PI_BG=0）= 前台直跑；XBJ_SESSION_ATTACH_CLIENT=legacy = 旧影子客户端（仅验证用）。
- **已知限制 11 条**：pi/docs/xbj-native-attach-plan.md §三（/tree、/import、!cmd 非流式等，含 /seen 捕获数据已修——磁盘加载已实现）。
- **遗留小项（不阻塞）**：pibg send 唤醒不记 parentSid（被唤醒方 send_msg(parent) 不可用，按名直发可绕）；长会话 get_entries 增量重放；agents-view 首绘 ~0.7s；pi 原生不渲染历史压缩块（对拍确认与原生一致，非漏，改它需上游）。
- **机器事实**：~/.local/bin/env 坏 shim 已修（2026-12-17，备份 .shim-broken-202609）；pi thinking 级别按会话持久化，唤醒不套用新全局默认（改老会话用 RPC set_thinking_level 或 attach 内切换）。

## registry.currentSessionId：宿主切会话的双开防线（2026-12-18，本会话）

**坑（用户实测）**：attach 客户端里 `/new`（switch/fork 同理）让**宿主 pi**
切到新会话文件——但 registry 不知道：条目还指向 spawn 时的 sid，新会话
不在册。之后 `pi -c`（取 cwd 最新会话文件）会把它**收编成第二个 broker +
宿主**，和还活着的旧宿主双进程写同一会话文件（others 会话双活 14 分钟，
靠手工 stop 才清理干净）。

**契约**：

- **客户端上报**（attach-core `RemoteAgentSession._syncSessionState`，两路径
  共用）：attach 初始拉取后（自愈——宿主可能在旧客户端时期已切走）、
  resync 尾部（switch/new/fork/reload）、setSessionName 成功后，向 broker
  发自有线路命令 `xbj_session_sync {sid, name?}`（fire-and-forget，与
  xbj_reload 同款拦截，不转发给 pi；旧 broker 会转发给 pi，未知命令应答
  被忽略，无害）。
- **broker**（`handle_session_sync`）：update_entry 写
  `currentSessionId`（+name——/name 改的是会话文件，登记表名跟走；
  pibg rename 对活会话也经 set_session_name 落文件，两边不打架）。停止/
  唤醒时清除（宿主死了防线标记随之失效；唤醒 = 宿主回到自己的 sid）。
- **pibg**（`ensure_hosted`，全部入口共用的漏斗）：sid 不在册（或已停）
  但它是某**活**条目的 currentSessionId → 直接返回那个条目（attach 到它
  的 broker）——绝不在这种状态下 adopt/wake 出第二个宿主。cmd_wake 的
  不在册分支据此打印「是 X 宿主的当前会话，已在运行」而不是「已收编」。

**验收**：parity b17-switch-track（/new → registry 上报 → `pibg wake <新
sid>` 不双开（无新条目、返回宿主条）→ 活宿主仍可投递），arm-B 全量
21/21。

同日另一修复（takeover 断连崩溃的 exit 契约）见
pi/docs/xbj-native-attach-plan.md 四次交付。

## broker 背压契约（2026-12-18 根因修复）

`_client_send` / `flush_client_writes`：非阻塞 send 的 **BlockingIOError
= 正常背压**（客户端读得慢、内核发送缓冲满），**排队进 c.out、等
EVENT_WRITE 冲刷，绝不 drop**；只有 BrokenPipe/ConnectionReset/OSError
（对端真死了）才 drop。累积上限仍是 CLIENT_OUT_CAP=10MB（backlog
overflow 才杀）。修复前把背压当死连接 drop，是当天六次
「与会话的连接已断开」的根因（含 attach 初始拉取 1MB 历史时 1 秒内
暴毙）。回归：parity b18-slowreader。
