# xbj-session 施工第 2 步报告（扩展四工具 + zpi 退役 + 安装收口）

会话：zpi-xbj-step2-1m1t（本报告由该会话产出，2026-12-16）
设计依据：`pi/docs/xbj-session-design.md`（含命名决定与四项修订）；第 1 步报告
`pi/docs/pi-bg-step1-report.md`（成文时包名 pi-bg，保留原名未改）。

## 改了哪些文件

| 文件 | 动作 | 说明 |
|---|---|---|
| `pi/extensions/xbj-session/index.ts` | 新建 197 行 | 扩展四工具（open_session / send_msg / list_session / close_session），薄封装 exec `pibg` 子命令；无斜杠命令、无事件回调（加载零副作用） |
| `pi/extensions/xbj-session/bg_broker.py` | 自 `pi/extensions/pi-bg/` 改名 + env 改名 | `PI_BG_*` → `XBJ_SESSION_*`，默认目录 `~/.pi/agent/bg` → `~/.pi/agent/xbj-session`；逻辑未动（第 1 步已测） |
| `pi/extensions/xbj-session/README.md` | 重写 | 包文档：四工具表、协议、registry/config、生命周期、env、安装状态、测试证据 |
| `pi/extensions/zpi/` | 归档 | `index.ts` → `index.ts.retired`（pi 的目录发现只认子目录的 `index.ts`/`index.js`，见下「实现要点」；改名即不加载，比改 package.json 排除安全——排除 glob 写错会连坐全部扩展）；README 顶部加退役横幅指向 xbj-session，zellij 0.45.1 踩坑记录原样保留 |
| `pi/zpi/` → `pi/xbj-session/` | 目录改名 | `pibg`（env 改名 + `send` 支持 `target="parent"` + `new --brief` + sid 加固）、`pi-wrapper`（重写为 socket 时代过渡版）、`config.template.json`（换成 socket 时代四键：idleTimeoutMinutes 60 / checkIntervalMinutes 5 / maxDepth 3 / stoppedRetentionDays 14，**无 keepPrefix**） |
| `pi/docs/pi-bg-design.md` → `pi/docs/xbj-session-design.md` | 改名 + 更新 | 包名 / 架构图 env / 施工顺序标注第 1、2 步完成 / 仓状态重写 / 命名节注明 env 与默认目录已随包名统一 |
| `install.sh` | zpi 段 → xbj-session 段 | config 模板首装写入；`pibg` **软链**到 `~/.local/bin/pibg`（改仓内代码即时生效）；`pi` wrapper 拷贝安装（仅在本机有 pi-node 布局时，否则跳过并警告）；原启动器首装备份 `pi.fg-legacy`（已存在不覆盖） |
| 根 `README.md` | 四处 | cc/ 简介的 zpi 提法、install.sh 步骤 3、扩展表 zpi 行 → xbj-session 行、注意段的 zpi 运行时配置句 → xbj-session 句（auto-mem 句原样保留，为用户未提交改动） |

**未动**（约束遵守）：根 `README.md` auto-mem 行与 xbj-compact 行、
`pi/docs/auto-mem-design.md` §12、`pi/docs/xbj-compact-plan.md`、
`pi/docs/pi-bg-step1-report.md`、`pi/extensions/auto-mem.ts`、`cc/zcc/`
（zcc 仍用 `~/.pi/agent/zpi/place.lock`，路径不动即可）、`~/.pi/agent/zpi/`
运行时目录（旧 registry 留档）、`~/.local/bin/pi.fg-legacy`。

## 实现要点（文件:行号）

- **扩展只做薄封装，生命周期逻辑单点在 python**（`index.ts:66` `runPibg` →
  `pi.exec(pibg, …)`，非零退出转工具错误）：open_session→`pibg new --brief`、
  send_msg→`pibg send`、list_session→`pibg list`、close_session→`pibg stop`。
  registry 读-合并-写、spawn/wake、pid 防 reuse 误杀、reconcile 全在
  `bg_broker.py`，扩展不重复实现（实测 `pi.exec` = spawn 无 shell、env 原样
  继承、stdin ignore——`dist/core/exec.js:15`）。
- **pibg 定位**（`index.ts:48`）：`XBJ_SESSION_PIBG` env > `~/.local/bin/pibg`
  （存在且可执行时）> PATH。pibg 自身按 realpath 找 `bg_broker.py`
  （`XBJ_SESSION_PACKAGE_DIR` > 仓内相对路径），软链安装可用。
- **parent 解析在 pibg**（`pibg:370` `resolve_parent`）：按本进程
  `XBJ_SESSION_SESSION_ID` 查自己的 entry → 取 `parentSid` → 找 parent entry
  （closedAt 不可见）。CLI `pibg send parent <msg>` 同样可用；非后台会话 /
  无 parentSid / parent 不在册各有明确错误。扩展直接透传 target。
- **任务文本原样投递**（修订 3）：open_session 把 task 作为单个 argv 经
  `pibg new -- -- <task>` 下发（T1 逐字节验证，多行 / CJK / 前导 `--` 均原样）；
  结果文本里只给**调用方**一行提示（bg 会话说「子会话可用 send_msg(target=
  "parent") 回报本会话」；非托管会话说清 parent 不可达，要回报须在任务文本里
  自行约定）——不向任务文本注入任何话术。
- **maxDepth=3**：`pibg new` 读 `XBJ_SESSION_DEPTH`（broker 注入，逐层 +1），
  达上限拒绝（T1 验证拒绝文案）；扩展不重复判。
- **`pibg new --brief`**（`pibg:288`）：扩展调用时抑制 CLI 提示行，只要事实
  （已开启…/socket:…），提示由扩展按工具口径自己拼；CLI 裸跑仍带提示行
  （fake-pi 实测两条路径）。
- **sid 加固**（`pibg:239`）：`pibg-<时间戳>-<slugify(name)>-<rand4>`——name
  含 CJK / 空格时不再进 socket 文件名，rand 防「同秒 + 同名」碰撞。
- **bg_broker.py**：`broker_dir()`（:58）env `XBJ_SESSION_BROKER_DIR`，默认
  `~/.pi/agent/xbj-session`；给 pi 子进程注入 `XBJ_SESSION=0` /
  `XBJ_SESSION_SESSION_ID` / `XBJ_SESSION_PARENT_SID`（有才设）/
  `XBJ_SESSION_DEPTH` / `XBJ_SESSION_BROKER_DIR`（:411-415）。
- **归档不加载的依据**：pi 的扩展发现规则（`dist/bundle/chunks/` 内
  `discoverExtensionsInDir` / `resolveExtensionEntries`）——目录声明的路径下，
  `.ts/.js` 文件直接加载，**子目录只认 `index.ts` / `index.js`**（或子目录
  package.json 的 pi.extensions）。`index.ts.retired` 两头都不满足。
- **wrapper 过渡版**（`pi/xbj-session/pi-wrapper`）：zellij 托管路径删除；
  保留 `--attach` → `pibg attach`（第 3 步前打印状态）、透传白名单（子命令 /
  非交互 flag / `--mode` 等）、`XBJ_SESSION=0` 与 `PI_BG=0` 双兼容（后者给存量
  zpi 会话的 hostSession spawn）、`XBJ_SESSION_SESSION_ID` / `ZPI_SESSION_ID`
  直通；裸交互 = 前台直跑（第 4 步再默认 spawn+attach）。`sh -n` 语法过，
  `--version` 与 `XBJ_SESSION=0 --version` 实测透传。
- **装机收口**（未决问题 1 解决）：`~/.local/bin/pibg` = 软链 → 仓内
  `pi/xbj-session/pibg`（socket 版）；`~/.local/bin/pi` = 新 wrapper 拷贝
  （2163B）；`~/.pi/agent/xbj-session/config.json` = 模板；`pi.fg-legacy`
  保留未动。两者同为 socket 版，无混装。`pibg list` 实测「当前没有后台会话。」
  （真 registry 未被创建）。

## 测试证据

### T1 干跑（fake pi，0 模型调用）—— 27/27 PASS

目录 `/tmp/xbjs-t1/`（`harness.mjs`：假 ExtensionAPI 直接调四个工具的
`execute()`；`fake-pi`：stdin JSONL → 应答 + 全量落日志）。全语义覆盖：

- 四工具注册、无斜杠命令、无事件回调（加载零副作用）
- open：registry live entry / depth=1 / socket 存在 / **任务逐字节原样**
  （多行 + CJK + 引号 + 前导 `--`）
- send：多行消息原样到达 / name 前缀匹配
- close：entry stopped（`stopped via pibg stop`）/ brokerPid 清 / socket 清
- send 唤醒：同 sid / wakedAt / 唤醒消息作首个 prompt（bg-first）
- parent 链：孙会话 parentSid 记录 → 孙 `send_msg(target="parent")` 原样送达
  亲爹；无 env 时明确报错
- 深度拒绝：`XBJ_SESSION_DEPTH=3` 时 open 被拒（嵌套上限文案）
- 二次 close = 除名；终态 list 干净、无残留 socket

### 加载检查（真 pi，0 模型调用）

`/tmp/xbjs-e2e/rpc-probe.py`：隔离 agent 目录（`PI_CODING_AGENT_DIR` +
settings 副本 + models.json 软链）起真 pi rpc 会话，`get_state` 成功、
`get_commands` = `[seen, what-model-sees, llama, mcp, skill:skill-creator]`
——**/zpi 消失、xbj-session 无斜杠命令**；stderr 仅 97 字节（一条无害
warning）。此检查是强验证：pi 对扩展加载失败会 `writeDiagnosticsToStderr` +
`process.exit(1)`（`dist/main.js:835-842`），get_state 能应答即全部扩展
（含 xbj-session 四工具）加载成功。

### T2 真跑（真 pi + 真 模型服务，共 2 条「只回复两个字」级调用）

`/tmp/xbjs-e2e/e2e.mjs` + `e2e-continue.mjs`（同一套假 API harness，子会话
走**默认 `~/.local/bin/pi` = 新 wrapper**）：

- open_session(name=e2e-child, task=只回复两个字：收到) → broker+socket 就绪、
  firstPromptAck(started)、嵌套深度 1 → **子会话真回复「收到」落盘**（stop:
  stop；调用 #1）
- send_msg(e2e-child, 只回复两个字：好的) → prompt started → **「好的」落盘，
  同一会话文件**（9 行；调用 #2）
- list_session → `- e2e-child [bg 运行中·空闲·clients 0·idle 2s] …`
- close_session → entry stopped、brokerPid 清、socket 清、会话文件完整保留
- 隔离：真 `~/.pi/agent/xbj-session/` 全程只有 config.json；测试 sid 在真
  zpi registry 出现 0 次

插曲（如实记录）：首跑 bash 里 broker 目录 env 被我敲成 `/tmp/xbjs-e2/`
（少个 e），系统正确写入了该目录；为不浪费已花的调用 #1，以该目录为现场续跑
完成闭环（`e2e-continue.mjs`），总调用数仍为 2（预算 3 以内）。

**真 zpi registry mtime 变动的归因**：T2 期间 `~/.pi/agent/zpi/registry.json`
被重写一次（17:38:42，1904413→1904411 B）。证据链证明与本测试无关：(a) 测试
sid 在其中出现 0 次；(b) 新代码（pibg / bg_broker / index.ts / wrapper）无任何
写 `~/.pi/agent/zpi` 的路径（grep 为证）；(c) 本机有 ≥8 个 zpi 时代存活会话
（含本会话自身，`ZPI_SESSION_ID` 在 env），它们启动时加载的 zpi watchdog 每
5 分钟对账重写该 registry——17:38 正是一次 tick。属存量会话既有行为，随其
自然退出消失。

### CLI 面（fake pi，0 模型调用）

`pibg new`（不带 --brief）保留提示行、`pibg stop` 正常——`/tmp/xbjs-cli/`
（已清理）。

## 本步拍板的决定（设计文档未明说、按其精神落实的）

1. **env 与默认目录随包名统一**：`PI_BG_*` → `XBJ_SESSION_*`、
   `~/.pi/agent/bg` → `~/.pi/agent/xbj-session`（第 1 步报告未决问题 2；
   socket 版从未装机、真目录不存在，零迁移成本；设计文档命名节已注明）。
2. **pibg CLI 名与 `pibg-` sid 前缀保留**（命名决定明文保 pibg 子命令）；
   bg_broker.py 文件名、`bg-first`/`bg-probe` 内部 RPC id、`bg-broker[...]`
   日志前缀、`pi-bgd` 协调器名保留（概念名，非包名）。
3. **pibg 软链安装、wrapper 拷贝安装**：前者改仓即生效（对齐 pi package
   的加载哲学），后者是启动器、求稳（repo 挪走不连坐 `pi`）。
4. **close_session 不做自关特判**：killpg 的 SIGTERM 对自关同样优雅（进程组
   含自己），只是最后一轮工具结果可能不落盘；正常收尾靠闲置回收（zpi 的
   「没有 done 工具」语义延续）。已记包 README 已知边界。
5. **zpi 归档方式**：改 index.ts 文件名而非 package.json 排除 glob——后者写
   错会连坐全部扩展加载。

## 剩余未决（第 3 / 4 步与后续）

1. **`pi --attach` 完全体**（第 3 步，下一会话）：先读
   `dist/core/agent-session-runtime.d.ts` 的 `AgentSessionRuntime` /
   `AgentSessionServices` 接口面再动工；fallback = 公开 TUI 组件自拼。
   `pibg attach` / wrapper `--attach` 现在只打印状态与 socket 路径。
2. **wrapper 默认化**（第 4 步）：裸交互 `pi` = spawn broker + attach；现过渡
   版为前台直跑。live zpi 会话全部退出前，存量 watchdog 仍会周期重写
   `~/.pi/agent/zpi/registry.json`（无害，见上归因）。
3. **pi-bgd 中央协调器**（第 4 步）：cron 保活跑 `reconcile_registry()`；
   registry 并发写加 flock（现读-合并-写，极端并发丢一次 lastActivity 刷新，
   无害）。
4. **send_msg 等回复选项**：live 会话投递即返回（与 zpi_send 一致）；
   「等回复」可用 get_last_assistant_text / agent_settled 实现，需要时再加。
5. **交互会话的 parent 不可达**：非 broker 托管的会话不在 registry，其子会话
   `send_msg(target="parent")` 会得到明确报错（不是静默失败）。第 4 步 wrapper
   默认化后所有会话都有 broker，此边界自然消除。

## 同日晚补充：触发规则移入工具 description（promptSnippet / promptGuidelines 删除）

用户定（经佩力卡转告）：pi 系统提示词改用自定义开头，此时 pi 1.10.0 不再生成
`<tools>/<rules>/<docs>` 三段（`dist/core/system-prompt.js` 的
`buildSystemPromptSections`：customPrompt 分支跳过 else 里的三段构建），
promptSnippet 与 promptGuidelines 模型看不到。工具 description 仍随原生工具声明
发给模型（`dist/core/agent-session.js:1192-1194`，name/description/parameters 进
`agent.state.tools`），故「什么时候用」并进各自 description：

- open_session：末尾加「想并行 / 开 subagent / 用户要开新会话时用它。」
- list_session：末尾加「确认其他会话状态先用它查，别凭记忆猜；回收或终止后台会话用 close_session。」
- send_msg / close_session 的 description 本就自含用途，只删冗余的 promptSnippet。

index.ts 的 promptSnippet / promptGuidelines 全删（现 195 行）；T1 干跑重跑 27/27
（0 模型调用），四工具注册与行为不变。设计文档命名节已同步注记。
