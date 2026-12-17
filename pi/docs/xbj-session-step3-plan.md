# xbj-session 第 3 步施工方案：`pi --attach` 完全体客户端（2026-12-17）

任务：`pi --attach <sid|名字>` = 与原生 pi 一模一样的 TUI（InteractiveMode），连到
broker socket 上的远端会话，关掉即走、会话照跑。本文是动工前的定量结论。

## 一、定量结论：走「RPC 通道背书的 AgentSessionRuntime 适配层」，不走组件拼装

**结论：可行，且是唯一能达到「一模一样」的路线。** 但适配层不是纯 RPC 代理——
实测依赖面拆出来是三类：**本地真服务（同机同文件，直接构造）+ RPC 命令映射 +
事件流同步状态**。依据如下（全部来自本机 1.10.0 宿主编译产物）。

### 1. InteractiveMode 的入口本来就只吃一个 runtimeHost

- 构造签名：`constructor(runtimeHost: AgentSessionRuntime, options?)`
  （dist/modes/interactive/interactive-mode.d.ts:108）。
- 宿主自己就这么接线：`dist/main.js:868` `new InteractiveMode(runtime, {...})`。
  客户端复用同一入口即得全部 6248 行 TUI 逻辑（编辑器、斜杠命令、模型切换、
  主题、键位、fullscreen、/tree、/session、autocomplete……）。
- 对比：公开组件拼装（CustomEditor / AssistantMessageComponent / FooterComponent…）
  要自己重写命令系统、footer、autocomplete、键位、主题装配——interactive-mode.js
  的主体逻辑等于全部重做，且永远达不到「一模一样」。否决。

### 2. runtimeHost 面窄（11 个成员），全部可 shim

grep `this.runtimeHost.*`（interactive-mode.js）：`services`（只用 `.agentDir`×2）、
`session`、`switchSession`×3、`newSession`×2、`fork`×3、`importFromJsonl`×2、
`dispose`×3、`takeUnreportedDiagnostics`、`setRebindSession`、`setBeforeSessionInvalidate`。
其中 switch/new/fork 有现成 RPC 命令（rpc-types.d.ts：`switch_session` / `new_session`
/ `fork`），响应形状 `{cancelled}` / `{text, cancelled}` 与 runtime 方法返回值对齐
（rpc-mode.js:522-541）。

### 3. AgentSession 面宽（~60 成员）但可拆成四层

grep `this.session.*`（interactive-mode.js，60 个不同成员）分层：

**(a) 本地真对象直通**——客户端与 host 同机同文件，直接构造：
- `settingsManager`（TUI 用 ~80 个 get/set）→ `createAgentSessionServices()`
  就地创建真 SettingsManager（agent-session-services.js:53-66，读同一
  settings.json；写也是同一份文件，host reload 时生效）。
- `modelRuntime`（11 个方法，全部只读：getAvailableSnapshot×8、getProvider、
  getProviderAuthStatus、login/logout…）→ 同上，真 ModelRuntime（auth.json /
  models.json 同源）。/login 在客户端本地完成后 host 侧下次请求即用新凭证。
- `resourceLoader`（getThemes/getSkills/getPrompts/getExtensions/getAgentsFiles/
  getSystemPromptSource/getAppendSystemPromptSources）→ 真 DefaultResourceLoader。
- `promptTemplates` = `resourceLoader.getPrompts().prompts`（agent-session.js:1364）。

**(b) sessionManager → 内存 SessionManager**：TUI 用 10 个方法
（getEntries/buildContextEntries/getTree/getBranch/getLeafId/getCwd/getSessionFile/
getSessionName/getCustomSessionDir/getEntry + appendLabelChange）。用
`SessionManager.inMemory(cwd, opts, entries)`（session-manager.js `static inMemory`）
以 RPC `get_entries`（返回全部条目 + leafId，rpc-mode.js:543-556）初始灌入，
`entry_appended` 事件增量追加（私有 `_appendEntry`，inMemory 下不落盘）。
`appendLabelChange` 改道 RPC `set_session_name`。

**(c) 事件流**：`subscribe(listener)` 直接把 broker 广播的 JSON 事件喂给 TUI 的
`handleEvent`。除 message_update 外所有 AgentSessionEvent 原样过线
（json-event.js:33 `if (event.type !== "message_update") return event`）。
TUI 的渲染完全事件驱动（handleEvent switch 覆盖 agent_start/turn_*/queue_update/
entry_appended/session_info_changed/thinking_level_changed/message_*/tool_execution_*/
compaction_*/auto_retry_*/model_change…）。

**(d) 唯一需要客户端重建的：message_update 的累积快照。** 线格式
`toJsonEvent` 把 `event.message`（累积消息）剥掉、`partial` 删除，只留
`usage + assistantMessageEvent` 增量（json-event.d.ts / json-event.js:35-41；实测
第一步也确认线上的 message_update 无 message 字段）。而 TUI 渲染恰恰读
`event.message`（interactive-mode.js:3036-3039 `this.streamingMessage = event.message;
streamingComponent.updateContent(...)`）。解法：客户端从 `message_start`（完整
初始 partial）+ delta 事件重建累积消息——pi-ai 的事件协议是纯追加语义
（pi-ai/dist/types.d.ts:604-656：text_start 建 `{type:"text",text:""}`，text_delta
追加，text_end 权威覆盖；thinking 同构；toolcall_start 建空 toolCall 块（线格式
补了 id+toolName，json-event.js:6-13），toolcall_delta 追加 arguments 字符串，
toolcall_end 给权威 ToolCall）。~60 行可覆盖。中途 attach（错过 message_start）
时跳过增量、等 message_end 终态，与 TUI streamingComponent 尚未创建的行为一致。

### 4. 同步状态（getter 层）全部有事件源

isStreaming（agent_start/settled）、isCompacting（compaction_*）、retryAttempt
（auto_retry_*）、model/thinkingLevel（model_change/thinking_level_changed + 初始
get_state）、steering/followUp 队列（queue_update）、sessionName（session_info_
changed）、sessionFile/sessionId/mode 快照（get_state：rpc-mode.js:368-381）。
`state`（AgentState）只被读 `messages.length`（interactive-mode.js:1094,1119）与
footer 的 `state.model?.contextWindow`（footer.js:132）——给
`{messages, model, thinkingLevel, isStreaming, pendingToolCalls, systemPrompt}` 即可。
`agent` 只用 `.signal` 和 `.transport =`（interactive-mode.js:1916,4374）——假对象。

### 5. 60+ 方法中绝大多数一对一映射到现成 RPC 命令

prompt/steer/follow_up（含 steering 协议字段）/abort/clear_queue/set_model/
cycle_model/set_thinking_level/cycle_thinking_level/get_available_thinking_levels/
set_steering_mode/set_follow_up_mode/compact/set_auto_compaction/set_auto_retry/
abort_retry/bash/abort_bash/get_session_stats/export_html/get_fork_messages/
get_entries/get_tree/get_last_assistant_text/set_session_name/get_messages/
get_commands（rpc-types.d.ts RpcCommand 全集）。prompt 的 disposition 经
preflightResult 提前应答（rpc-mode.js:333-351），steer/followUp 由 host 侧
AgentSession 按 isStreaming 语义排队——**与原生 TUI 提交路径完全同构**
（interactive-mode.js:2906/3915 正是带 streamingBehavior 调 prompt）。

### 6. 扩展（extensionRunner）面小且 RPC 已有转发通道

TUI 对 `session.extensionRunner` 只用 11 个方法（getRegisteredCommands/
getCommand/getCommandDiagnostics/getShortcutDiagnostics/getShortcuts/
getModelRegistry/resolveToolRenderers/getMarkdownTransformers/getEntryRenderer/
getMessageRenderer/emitUserBash，interactive-mode.js:548-6151 各处）。客户端给
no-op 假 runner：命令表用 RPC `get_commands` 喂（name/description/sourceInfo 齐，
rpc-mode.js:583-601），渲染器返回 undefined 走默认渲染，emitUserBash 放行。
host 侧扩展的 UI 请求已有现成转发：runRpcMode 把扩展 UI 绑到 RPC UI context
（rpc-mode.js:84-207），`select/confirm/input/editor/notify/setStatus/setWidget/
setTitle/set_editor_text` 以 `extension_ui_request` 事件过线、客户端以
`extension_ui_response` 回答（rpc-types.d.ts RpcExtensionUIRequest/Response）。
客户端用 InteractiveMode 的同名私有方法渲染（showExtensionSelector/
showExtensionConfirm/showExtensionInput/showExtensionEditor/showExtensionNotify/
setExtensionStatus/setExtensionWidget/setTitle/setEditorText——createExtensionUIContext
正是这么调的，interactive-mode.js:4097-4150；TS private 只是编译期，dist JS 可达）。

### 7. 明示的降级面（无 RPC 对应，接受）

- `/tree`（navigateTree）、`/export jsonl`、`/import`、`/reload`：无 RPC 命令，
  客户端报「attach 客户端暂不支持」。（/tree 的 leaf 导航本质是 host 侧状态，
  不加 host 支持做不了。）
- `/scoped-models`：scopedModels 属 host 启动参数，客户端只读（[]）。
- `!cmd` 输出非流式（RPC bash 只有终态）；recordBashResult no-op（host 侧已记录）。
- cycleModel 反向：RPC cycle_model 无方向参数——用本地快照算前一个再 set_model。
- abortCompaction / abortBranchSummary：无 RPC，no-op。
- 扩展自定义 footer/header/自定义组件/快捷键/参数补全：host 侧 rpc-mode 本就
  不转发（rpc-mode.js:113-140 setFooter/setHeader/custom/setEditorComponent 均
  no-op）——这是 RPC 模式的固有限制，attach 客户端继承之。
- getContextUsage：footer 同步读——缓存最近一次 get_session_stats 的
  contextUsage，agent_settled 后台刷新。

## 二、选型与落点

- **客户端**：`pi/xbj-session/attach-client.mjs`（Node ESM，单文件）。宿主 SDK 以
  绝对路径 import（`dist/index.js`，实测 import 无副作用、InteractiveMode/
  SessionManager/createAgentSessionServices 均可达；node 用
  `~/.local/pi-node/bin/node`，XBJ_SESSION_NODE 可覆盖）。
- **接线**：`pibg attach <target>` 解析 registry 目标后 exec node attach-client
  （传 socket 路径 + 会话 cwd）；wrapper 的 `--attach` 已路由到 `pibg attach`
  （pi-wrapper:15-18），零改动。不动扩展、不注册新 flag——理由：四工具与 CLI
  生命周期逻辑已单点在 pibg，attach 只是多一个客户端，走同一条解析路径
  （name 前缀匹配、stopped 判定）最省分叉。
- **结构**（attach-client.mjs 内部）：
  1. `RpcConnection`：connect broker socket；`request(cmd)` 按 id 关联响应；
     行分发到（响应 / 事件 / extension_ui_request）。
  2. `StreamReconstructor`：message_update 累积快照重建（§一.6d）。
  3. `RemoteState`：同步状态存储 + 事件增量更新。
  4. `FakeAgent` / `FakeExtensionRunner`。
  5. `RemoteAgentSession`：§一.3 的四层拼装，方法→RPC。
  6. `RemoteRuntime`：runtimeHost shim（§一.2）；switch/new/fork 后重拉
     get_state/get_entries 并触发 setRebindSession 回调（TUI 注册的
     rebindCurrentSession 会重渲染）。
  7. `ExtensionUiRelay`：extension_ui_request → im 私有方法 → 回写响应。
  8. `main`：chdir 会话 cwd → createAgentSessionServices → get_state/get_entries/
     get_commands → new InteractiveMode(runtime).run() → 退出仅关 socket。
- **退出语义**：TUI 退出（Ctrl+C×2 / Ctrl+D / /exit）→ runtimeHost.dispose() =
  客户端关 socket 走人；broker 与 pi 会话不动（broker 只在客户端计数 -1）。

## 三、测试（隔离 XBJ_SESSION_BROKER_DIR，模型服务 ≤3 条）

1. `pibg new --name t3 <task空>`：空闲会话 + socket 就绪（0 模型调用）。
2. pty 起 attach-client（python pty 驱动 TUI）：发「只回复两个字：收到」→
   pty 输出断言回复可见（调用 #1）；退出 attach。
3. attach 退出后 `pibg send` 投递「只回复两个字：好的」→ 会话文件出现新轮次，
   证明会话照跑（调用 #2）；期间另一被动 socket 客户端可观测到事件流。
4. 再 attach：历史（收到/好的 两轮）可见（0 调用）。
5. 全程真 `~/.pi/agent/xbj-session/` 不出现测试 sid。

## 四、约束遵守

- 用户未提交改动与两份 step 报告勿动；不碰真实 `~/.pi/agent/xbj-session/` 与
  zpi registry；第 4 步（wrapper 默认化 / pi-bgd / flock）不做。
