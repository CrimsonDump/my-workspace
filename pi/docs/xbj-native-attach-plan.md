# xbj-native-attach 设计稿：attach 扩展化（真 pi 进程承载）

2026-12-17，会话 xbj-native-attach。目标：`pi attach` 不再 exec 手搓宿主
attach-client.mjs，而是起**真 pi 进程**（dist/cli.js），xbj-session 插件在
进程内接管——连 broker socket、把 IM 的会话运行时换成 RPC 背书的
RemoteRuntime。本地扩展原生加载与渲染：/seen 全屏 UI、自定义键位、footer、
压缩块等全部走 pi 自己的代码路径。用户核心要求：**不想再漏**。

阶段 1 只读核验已完成，本稿是结论 + 实施方案 + 风险与限制清单。

## 一、三个核验点的结论（全部实测）

### 1. 扩展内做「会话热切换」——可行，但有一个硬约束

机制：扩展工厂是 **await 的**（`loader.js:561 await factory(load.api)`，
runner 在 createRuntime 闭包内、IM 构造**之前**调它）→ 异步工厂里
`await import(SDK)` 拿到 InteractiveMode 类，一次性 patch
`InteractiveMode.prototype.run`：origRun 之前把 `im.runtimeHost` 换成
RemoteRuntime。IM 的全部 session 访问都走 `this.runtimeHost` / `this.session`
动态 getter（`interactive-mode.js:441,453`），换属性即换世界。
IM.run() 开头才 init()（rebind/subscribe/render 全在后面），所以 swap 点
干净。

**硬约束（实测踩到）**：官方 bin 是 `dist/bundle/cli.js` ——自包含打包，
里面的 InteractiveMode 与扩展 `import dist/index.js` 拿到的**不是同一个类**
（bundle 内是独立模块图；实测补丁打上不生效）。**客户端 pi 必须走
`dist/cli.js`**（169 字节转发入口：setupCli + main），它与 dist/index.js
共享同一 Node ESM 模块注册表——实测补丁互通、标题换成标记串、flag 时序
factory→run 间隔 35ms。pibg attach 改为 exec
`node <pkg>/dist/cli.js --no-session …`（不经 wrapper，无递归）。

swap 后必须补两件事（构造器把状态建在旧 runtime 上）：
- 重注册回调：`remoteRuntime.setBeforeSessionInvalidate(() =>
  im.resetExtensionUI())`、`setRebindSession(rebind…)`（镜像
  `interactive-mode.js:461-467` 构造器原文）；
- 重建 footer：构造器 `new FooterComponent(this.session, …)` 捕获了本地
  session，swap 后重造一个挂回 footerContainer，否则 footer 统计永远停在
  本地空会话。

`--no-session` 交互模式实测：`createSessionManager`（main.js:326）对
noSession 返回 `SessionManager.inMemory`——不落任何会话文件（pty 实测
agentdir/sessions 为空），且交互模式容忍无 model（main.js 只在非 interactive
因无 model 退出）。给内存管理器补 `sessionFile` 字段（persist=false 不会
写盘）可让 shutdown 的 "To resume this session" 提示与 /session 显示对齐。

### 2. 扩展双载角色切分——host 全量 / client 显示面，不喂事件

- **host 侧**（`pi --mode rpc`，现状不变）：模型、工具执行、全部事件
  钩子、压缩、捕获（what-model-sees 的 before_provider_request）、
  xbj-compact。host 的 ui.* 调用继续经 extension_ui_request 转发
  （ExtensionUiRelay 原样迁移）。
- **client 侧**（`pi --no-session` + 接管）：**真 ExtensionRunner**（本地
  扩展原生加载）——斜杠命令（真 handler + 真 ctx）、select/confirm/input/
  editor/notify、**custom 全屏 overlay**（/seen 直接活）、自定义
  footer/header/编辑器组件、markdown transformer、tool 渲染器、自动补全、
  `ui.onTerminalInput`（← 退出的公开 API 通道）。
- **关键切分：wire 事件只进 IM listener，不进 client runner.emit**。
  RPC 线转发的是 session listener 事件全集（`rpc-mode.js:240-241`），但
  handler 类事件（before_*、tool_call/result、message_end 改写）若灌进
  client runner，mutating 扩展会双跑（xbj-compact 会在客户端再压一次）。
  不喂事件 = 捕获/钩子类扩展在 client 侧静默（数据在 host，见限制清单）。
- **工具去重**：client 模式工厂只做接管、**不注册四工具**（无本地模型，
  本来也不会被调；不注册则彻底无双载）。
- **runner 复用与重指**：client 的 RemoteAgentSession.extensionRunner =
  本地 session 的真 runner；`runner.sessionManager` 重指远程内存管理器
  （ctx.sessionManager 看到真条目、真 sid）；`bindExtensions` 转发 IM 的
  uiContext/actions 并 emit `session_start`（reason: "resume"）。
- **bindCore actions 重绑到 RPC**：setModel/setThinkingLevel/
  setSessionName/sendMessage/sendUserMessage（扩展命令里调 pi.* 时落到
  远端）；appendEntry/setLabel/setActiveTools/refreshTools 无 RPC，客户端
  no-op（限制清单）。
- **/reload 客户端语义**：沿用 xbj_reload（broker 原地重启 host pi）+
  本地 services reload + resync；resync 里重建本地 runner（reload 后工厂
  重跑，attach 分支需幂等跳过二次 patch）。
- **shutdown 保真**：RemoteRuntime.dispose 时对 client runner emit
  session_shutdown（扩展收尾语义对齐原生）。

### 3. `pi attach` 进程形状

```
pi attach <target>            （用户）
 └ wrapper: exec pibg attach  （现状路由，不动）
    └ pibg attach: ensure_hosted（现状）→ exec:
        node <pkg>/dist/cli.js --no-session [无位置参数]   cwd=<会话目录>
        env: XBJ_SESSION_ATTACH_SOCKET=<sock>   ← 接管开关（无此变量=普通 pi）
             XBJ_SESSION_ATTACH_SID / _NAME / _MESSAGES(JSON)
             XBJ_SESSION_SESSION_ID / _DEPTH / _BROKER_DIR（!cmd shell 身份，现状）
             PI_OFFLINE=1（现状兜底）
```

- 不落新会话文件（--no-session，实测）；
- 不进 registry / 不 spawn broker（attach 只连既有 socket；防双开三层
  机制在 pibg 层原样保留）；
- 初始消息：首条注入 `im.options.initialMessage`（run() 开头才解构，
  swap 时注入时机正好），其余经 RPC follow_up 预排队（沿用 attach-client
  语义：prompt 在 disposition 即返回，交给 IM 的 initialMessages 循环会
  撞流式降级 steering）；
- IM 退出（←/Ctrl+D/Ctrl+C×2//quit）：exit(0) 劫持 → runAgentsView()
  进程内转 agents 列表（CC 同款）→ q/Esc 真退。agents-view 的 Enter →
  `attach()`（新客户端模块导出，直接 new IM + RemoteRuntime——复用迁移
  后的 attach-client 核心；此时进程内二次加载扩展，一次性成本）。

## 二、模块布局（阶段 2）

```
pi/extensions/xbj-session/
  index.ts            # 工厂：attach 分支（幂等）→ takeover；否则四工具（现状）
  client/             # 从 attach-client.mjs 迁入（模块化，.mjs 原生 ESM）
    takeover.mjs      #   patch IM.run + swap runtimeHost + 重建 footer + 重注册回调
    handoff.mjs       #   pi 续会话族原生化（12-18）：resume/continue/session 的
                      #   真 pi 客户端里 IM.run 前把原生解析好的会话写进
                      #   XBJ_SESSION_HANDOFF_OUT 后干净退出，托管交 pibg
                      #   （解析全程原生，见设计文档 r-native + 二期节）
    attach.mjs        #   attach(opts)（agents-view 宿主路径直接 new IM）+ preload
    rpc.mjs           #   RpcConnection（原样）
    remote-session.mjs#   RemoteAgentSession/RemoteRuntime/StreamReconstructor
                      #   （原样 + extensionRunner 真_runner 重指/bindCore 重绑）
    relay.mjs         #   ExtensionUiRelay（原样）
pi/xbj-session/
  attach-client.mjs   # 退役为薄转发（exec 或 import 新模块），保留一个过渡期
  agents-view.mjs     # import 改指新模块（行为不变）
  pibg                # cmd_attach 改 exec dist/cli.js（SDK 路径解析：
                      #   XBJ_SESSION_PI_CLI > <pkg>/dist/cli.js）
  pi-wrapper          # 无改动（attach 路由已在 pibg）
```

兼容清单全部保留：← agents（宿主+standalone 两路径）、Ctrl+R 改名、
Ctrl+X 强停、q/Esc <300ms（键所有权状态机原样）、PI_OFFLINE 空串兜底、
防双开 ensure_hosted、pi -c 托管语义（wrapper/pibg 层不动；pi -r 于
12-18 原生化：pibg resume 起真 pi -r + handoff 交接，选择器不再手搓）、
唤醒语义、/export jsonl 客户端实现、压缩 resync、/reload（xbj_reload）。

## 三、风险与限制清单（如实交付给用户）

**架构性限制（与影子客户端时代一致或略优）**：
1. /tree：视图可用（内存管理器有全树）；**导航（navigateTree）无 RPC**，
   不支持——与现状一致。
2. /import：不支持（无 RPC）。
3. !cmd（RPC bash）：只有终态输出，无流式。
4. cycleModel 反向：本地快照算前一个再 set_model。
5. 客户端扩展动作面：appendEntry / setLabel / setActiveTools /
   refreshTools 落 no-op（无 RPC 等价物）。
6. what-model-sees：~~/seen 全屏视图在客户端能弹但捕获数据在 host、客户端
   store 为空会提示「尚无捕获」~~ **已修（2026-12-17 二次交付）**：/seen 时
   store 从磁盘增量补载同会话快照——客户端的 persistDir 从镜像的
   sessionFile 推导（dirname＝host 会话目录＝host 的快照目录），按
   sessionId 匹配 host 落盘的 request-*.json；每次 /seen 重扫增量，
   attach 期间 host 新产生的捕获下次 /seen 可见。原生行为不变：本进程
   已有捕获且从未走过磁盘路径时零扫描短路（内存优先）。附带修复：客户端
   内存管理器此前因 getEntries() 滤掉 session header 而拿到**随机 sid**
   （对拍实测发现），现已传入真实 sid（/export jsonl 的 header 同步修正）。
7. 事件不进 client runner：依赖事件驱动刷新的扩展 UI 在客户端不自动更新
   （host 侧 setStatus/setWidget/notify 仍经转发生效）。

**新引入的风险（本次改造特有）**：
8. **双入口依赖**：客户端必须 dist/cli.js（bundle 内类不同实例，实测）。
   pi 升级若去掉 dist 源码只留 bundle，接管会在启动即失效——对拍脚本
   （takeover 自检）会兜住，升级跑一遍对拍即可。
9. takeover 依赖 SDK 内部形状（runtimeHost 属性、prototype.run、footer
   重建、构造器回调注册原文）。pi 版本升级可能移动这些——对拍脚本兜底，
   升级时核对 `interactive-mode.js` 构造器段落。
10. 进程内 ← 后再 Enter：扩展第二次加载（新 services/runner），内存多一份；
    正确性无影响（旧 IM 已 stop、旧 runner 孤儿不接事件）。
11. jiti 内动态 import 的模块身份依赖 Node ESM URL 语义（稳定 API）。

## 四、验收：保真度对拍清单（可重跑脚本）

脚本 `pi/xbj-session/parity-check`（python3，隔离目录）：
- 环境：`PI_CODING_AGENT_DIR=<tmp>` + `XBJ_SESSION_BROKER_DIR=<tmp>` +
  fake-pi（本地 HTTP 假 模型服务：openai-completions 端点，回放固定增量流，
  models.json 指向它）——**不烧真额度**；真 pi 预算 ≤2 条「只回复两个字」
  冒烟（模型服务 真端点各一条，验 provider 链路）。
- 两臂：arm-A = 原生 pi（fake provider，前台直跑）、arm-B = 托管 pi
  （broker+RPC host）+ 原生 attach 客户端。同一组 pty 驱动脚本逐项操作，
  屏幕输出/落盘产物逐项对比。
- 能力面枚举（来源：IM 命令表 + ExtensionUIContext 全方法 + 键位表）：
  - 斜杠命令：/help /new /resume /switch /fork /tree(视图) /export jsonl
    /export html /compact /model /thinking /scoped-models /settings
    /hotkeys /changelog /theme /login /agents(视图侧) /session /name
    /quit /bug /reload；扩展命令：/seen（全屏）/seen diff、/memory 类
    （如有）
  - 扩展 UI：select / confirm / input / editor / notify / setStatus /
    setWidget / setTitle / set_editor_text / custom 全屏 overlay /
    custom inline / setFooter / setHeader（host 侧经转发 vs client 侧本地）
  - 消息流：消息渲染（text/thinking/toolCall/toolResult）、流式重建、
    steering 队列显示、queue_update、aborted 轮、自动重试标记
  - 压缩：手动 /compact 的 [compaction] 块、footer 统计跳变、
    auto-compaction 开关
  - footer：模型名、token 累计、上下文占用百分比、队列徽标、git 分支、
    扩展 status、自动压缩标记
  - 编辑器：多行、粘贴折叠、自动补全（斜杠/skill/路径）、bash 模式 !cmd、
    keybindings.json 自定义键（外部编辑器 Ctrl+\）、上下历史
  - 退出：←（空编辑器）→ agents 视图 <300ms、Ctrl+D、Ctrl+C×2、/quit
  - 会话操作：/switch、/fork、/new（经 RPC 的 switch/fork/new_session）
  - 键位所有权：退出后立即 q 之类连击（agents-view 状态机回归）
- 判定：逐项 PASS / FAIL / KNOWN-UNSUPPORTED（§三 清单）；全 PASS +
  KNOWN 清单经用户确认 = 交付。报告落 `pi/docs/xbj-native-attach-parity.md`。

## 五、施工顺序（阶段 2）

1. `client/` 模块迁移（新文件，不碰 attach-client.mjs/agents-view.mjs
   ——**动这两个文件前必须等 xbj-r-fix 交付**，它正在改同两个文件）；
2. index.ts 加 attach 分支（幂等）+ pibg attach 改 exec dist/cli.js
   （XBJ_SESSION_ATTACH_* 注入）；
3. agents-view / attach-client 切换到新模块（r-fix 交付后）；
4. parity-check 脚本 + 两臂跑全绿 + 真 pi 2 条冒烟；
5. 报告（设计结论 → 实施摘要 → 对拍结果表）回报 parent。

## 六、实施记录（2026-12-17 交付）

全部落地，对拍两臂 44/44 全绿 + 真 pi 冒烟 1 条通过：

- `pi/extensions/xbj-session/client/`：**attach-core.mjs**（attach-cluster 终版
  可复用件原样迁移 + 四处 localRunner 小改：runner 注入 / bindExtensions
  转发 / resync 不重建 Fake runner / _installManager 重指 runner.sessionManager
  + installLeftExit 提取共用 + **扩展命令本地执行**——prompt 先判本地命令，
  与 agent-session._tryExecuteExtensionCommand 同构）、**attach.mjs**（直构
  路径，agents-view 进程内进出 / CLI 薄壳用）、**takeover.mjs**（机制层：
  patch IM.run + swap runtimeHost + 重注册构造器回调（镜像 interactive-mode
  .js:461-467）+ footer.setSession 重指 + relay + exit 劫持（进视图前恢复
  process.exit，否则视图 finishExit 被吞）+ 转视图拆卸窗口退出键临时监听）。
- `index.ts`：工厂头部 attach 分支（XBJ_SESSION_ATTACH_SOCKET 存在 →
  await installClientTakeover()，不注册四工具——工具零双载）。
- `pibg cmd_attach`：native 默认（exec `node <pkg>/dist/cli.js --no-session`，
  cwd=会话目录，env 注入 XBJ_SESSION_ATTACH_SOCKET/SID/NAME/MESSAGES）+
  legacy 逃生口（XBJ_SESSION_ATTACH_CLIENT=legacy）。SDK 入口解析：
  XBJ_SESSION_PI_CLI > 从 XBJ_SESSION_PI_SDK 推导 > 默认。
- `attach-client.mjs`：退役为薄壳（re-export client/attach.mjs + CLI main）；
  `agents-view.mjs`：import 改指 client/attach.mjs（少一跳，解除薄壳环）。
- 对拍中新发现并修复：见 parity/README.md「arm-B 状态」节的缺口清单。
- 维持不碰：真实 ~/.pi/agent/xbj-session 与 zpi registry（对拍/冒烟全隔离目录）。

### 二次交付（2026-12-17，修 §三.6：attach 客户端 /seen 看到真实捕获）

- `what-model-sees/capture.ts`：`CaptureStore.syncFromDisk()`——增量磁盘同步
  （同 sessionId 匹配、known 文件不重读、半写文件下次重试、盘载+内存混合按
  时间戳稳定排序、MEMORY_LIMIT 同样适用）；`diskLoaded` 标记控制重扫面。
- `what-model-sees/index.ts`：persistDir 解析加内内存管理器分支
  （sessionDir==="" 时从镜像 sessionFile 推导，dirname＝host 会话目录）；
  handleSeen 在空检查前调 syncFromDisk（幂等增量，attach 期间新捕获下次
  /seen 可见；打开中的 viewer 不实时刷新，关掉重开即见——取舍：目录监听
  （fs.watch）实时但重、易碎，按需重扫最小侵入且零常驻成本）。
- `xbj-session/client/`：三处 inMemory 重建（takeover/attach/_rebuildManager）
  传入真实 sid（getEntries() 滤 session header，不传则随机 id，对拍实测
  客户端 sid 与 host 对不上号）；`_installManager` 统一补 sessionFile
  （resync 重建后不丢，/session 显示与捕获目录推导都依赖）。
- 测试：parity b12 升级（viewer +「请求 #N」+ 消息 tab 真实内容 + 增量
  5→6），两臂 44/44；单测 `test-sync.ts` 13 项；原生 /reload 后 /seen
  补载验证（设计内补充路径）；真 pi 冒烟 1 条 模型服务（隔离目录，复刻
  /tmp/xbjs-smoke 配方：models.json 软链 + 隔离 broker）。

### 三次交付（2026-12-17，修 agents-view 直构路径 /seen 崩溃 + Ctrl+X 二次确认）

用户实测：`pi agents`→Enter→发消息→`/seen` → viewer 不弹且 attach 崩回
列表；`pibg attach`（takeover 路径）同操作正常。根因（对拍+插桩定位）：

- **直构路径（client/attach.mjs）没有本地 runner**——扩展命令只能 RPC 到
  host 执行，host 的 RPC ui context 对 custom() 是 no-op，viewer 永远弹不出；
- 流式中提交时客户端 IM 走 steer 分支，host 的 `_throwIfExtensionCommand`
  拒绝扩展命令排队 → 错误响应回到客户端 → `RemoteAgentSession.prompt` 抛出
  → editor.onSubmit 不被 await/catch（pi-tui editor.js:1134）→
  uncaughtException → attach 崩回列表（抓屏：`Extension command "/seen"
  cannot be queued…` + pi 的 crash reporter）。

修法：

- `attach.mjs`：`createAgentSessionFromServices({services, sessionManager: 镜像
  sm})` 自建本地扩展宿主会话（与 takeover 同款全绑定 runner，返回值是
  `{session, extensionsResult, …}` 包装）；创建失败退回 Fake 镜像（旧行为）。
- `attach-core.mjs`：`RemoteAgentSession.prompt` 流式分支兑底（onPromptError
  → im.showWarning，rejection 不再逃逸）；takeover/attach 两路径在 IM 就绪后
  注入同一告警通道。
- `agents-view.mjs`：**Ctrl+X 改二次确认**（用户定，防误杀）：首按只标记
  （底栏「再按一次 Ctrl+X 停止…」+ 行首红 !>），3 秒内再按才真停（原
  pibg stop 路径）；其他任意键/超时取消；renaming 态不响应。
- 对拍新增 **arm-C**（agents-view.mjs 直起，不经 wrapper/pibg 路由）：c0-c8
  覆盖直构路径的 /seen 真实捕获、流式中 /seen 崩溃回归、Ctrl+X 四态；
  全量三臂 55/55（两次）。顺带修了 b8-reenter 的假阳性断言（无 since= 且
  断中段文本；重进实际只渲染尾部，旧断言一直在假通过）与 b9 的 ← 重试。
- 真 pi 冒烟 1 条 模型服务（隔离目录）：agents-view→Enter→/seen viewer+请求号+
  消息 tab 真实内容 + ←回列表 + q 退全通。

### 四次交付（2026-12-18，修 takeover 断连兜底的 Node fatal dump）

用户实测三连崩（others 会话，14:30:05 / 14:34:23 / 14:38:04，broker 全程
活着）：attach 客户端突然打出

```
takeover: 与会话的连接已断开（会话被停止或 broker 退出）。
Error: pi 以退出码 1 退出
    at process.exit (takeover.mjs)  at rpc.closeHandler …
Node.js v24.18.0
```

pty 复现 byte 级一致（broker SIGTERM 即可触发）。
根因链（三层叠加，全在 takeover 的 exit 劫持）：

1. 断连 closeHandler 兜底调 `process.exit(1)`——但那是**劫持位**，劫持把
   非 0 码结算成 `settle(Promise.reject(...))` 想抛回调用方；
2. 调用方是 pi 的 `main()`，而 cli.js 尾部 `main(argv)` 是裸调用——
   **没有任何 .catch 接 rejection**（原生 pi 的 run() 从不 reject，没人
   需要接；劫持凭空造出了第一个 rejection）；
3. closeHandler 自己先调了 `IM.stop()`，其内部 `unregisterSignalHandlers()`
   已把 pi 的 uncaughtException 处理器（uncaughtCrash）摘掉——逃逸的
   rejection 无人接也无人兜，直接变 Node 的 fatal dump。

同样的链路还会咬 uncaughtCrash 自身（任何未捕获异常 → 报告 → 劫持位
exit(1) → rejection 逃逸 → dump），一并有份。

修法（takeover.mjs 的 exit 契约重写，**结算绝不 reject**）：

- 劫持位 `exit(code)` 一律 `settle({ code })`；包装器统一收尾：恢复真
  exit → 清连接（幂等 one-shot）→ `code===0` 进 agents 视图（原路径），
  `code!==0` 补印未报过的错误后**真 exit(code)**；
- run() 自身 reject / 进视图失败同样兜住（打印 + 真 exit），rejection
  一律不逃逸出 `IM.prototype.run`；
- closeHandler 行为不变（恢复终端 → 一行消息 → exit(1)），只是现在真的
  会干净退出（pibg/终端看到退出码 1，无栈）。

验收：

- parity 新增 **b16-disconnect**（arm-B，broker SIGTERM → 断连消息可见 +
  退出码 1 + 无 Node dump），全量 arm-B 20/20 绿；
- 触发源追查：三次崩溃时 broker 均无 drop 记录、pi 宿主存活（一次流式、
  一次空闲旁观），客户端 socket `close` 事件来源未定（对端 FIN vs 本地
  destroy）。attach-core.mjs 加了**断连取证**：RpcConnection 把
  sock-end/error/close 与本端 close() 调用栈记到
  `$XBJ_SESSION_BROKER_DIR/attach-forensics-<pid>.log`，下次发生对照两
  端日志即可定位（监控挂件 parity/monitor-attach.mjs 可常驻对照）。

### 根因闭环（同日稍后，broker 背压误杀）

四次交付遗留的「触发源未定」当天破案：六次断连的根因**不在客户端**——
bg_broker 的 `_client_send` 把非阻塞 send 的 **BlockingIOError 当死连接
drop**（drop 关闭 conn → 客户端看到 FIN → 断连兜底触发）。而
BlockingIOError 是**正常背压**：客户端读得慢（流式大消息时 TUI 在渲染）、
内核发送缓冲满（wmem_default=212992B）。attach 后 1 秒内暴毙那次同理：
初始拉取 ~1MB 历史，客户端还在 boot，缓冲一满即被误杀。

定位链：断连取证（attach-forensics 的 sock-end=对端 FIN + 客户端无本地
close）→ 对照监控客户端（纯读者，从不被杀）→ 慢读者复现（500×get_state
不读 3s：未修复时第 ~94 个响应断开，恰为 212992B 缓冲的容量）。

修复：`_client_send` / `flush_client_writes` 里 BlockingIOError 排队进
c.out 等 EVENT_WRITE 冲刷，不 drop；真正的死连接（BrokenPipe/Reset/
OSError）照旧 drop。回归：parity b18-slowreader（arm-B 全量 22/22）。
断连取证保留——再出问题两端日志可直接对时。
