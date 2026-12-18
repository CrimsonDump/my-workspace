# parity：xbj-session attach 保真度对拍（可重跑脚本）

> 2026-12-18 起新增 arm-D（`pi -r` 原生化：pibg resume → 真 pi -r 原生
> 选择器 → 扩展 handoff 交接 → 托管 attach），四臂 63/63 绿。跑法：
> `python3 run_parity.py --arms D --work /tmp/x`。case：d0 造料、
> d2 Esc 取消（原生「No session selected」退 0 + 全部会话文件零写入）、
> d1 搜索+Enter 选会话（历史可见 + registry live）、d4 跨项目（All 页签
> 选别的 cwd 的未托管原生会话 → 按交接 cwd 原目录收编）、d5 非 tty die。
> 细节见 pi/docs/xbj-session-design.md「r-fix → r-native」节与
> pi/extensions/xbj-session/client/handoff.mjs 头注。

`pi attach` 与原生 pi 跑同一组操作，逐项对拍 TUI 能力面。设计稿
`pi/docs/xbj-native-attach-plan.md` §四；**对拍全绿 = 新客户端交付的硬验收**，
对拍不过的项要么修到绿、要么列入设计稿 §三限制清单并说服用户。

## 跑法

```bash
cd pi/xbj-session/parity
python3 run_parity.py                # 全量：arm-A（原生）+ arm-B（托管+attach）+ arm-C（agents-view 直构）
python3 run_parity.py --arms A       # 只跑原生臂
python3 run_parity.py --cases a10-seen,b12-seen
python3 run_parity.py --work /tmp/x  # 换隔离目录（默认 /tmp/xbjs-parity）
python3 run_parity.py --keep         # 保留上次目录（调试用）
```

- 退出码：0 = 无 FAIL；1 = 有 FAIL。逐项表落 `<work>/logs/parity-report.md`，
  每个被测进程的原始输出落 `<work>/logs/<臂名>.ansi`。
- **零 模型服务 额度**：模型后端是 `fake_provider.py`（本地 SSE 假
  openai-completions，127.0.0.1 随机端口），models.json 指向它。真 pi 只在
  最终验收时跑 ≤2 条「只回复两个字」冒烟（用户预算）。
- 隔离：`PI_CODING_AGENT_DIR` + `XBJ_SESSION_BROKER_DIR` 全在 `<work>` 下，
  不碰真实 `~/.pi/agent` 与 zpi/xbj registry。settings.json 装真实扩展集
  （my-workspace 包，过滤 auto-mem）——对拍必须带着真实扩展跑才保真。

## 三臂

| 臂 | 进程 | 说明 |
|---|---|---|
| A | `node <sdk>/dist/cli.js --extension fixtures/fx-ui.ts`（cwd=wd） | 原生基准：不经 wrapper、不经托管 |
| B | `pibg new`（broker+RPC host，`XBJ_SESSION_PI_BIN=fixtures/pi-bin-host.sh` 补挂 fixture）+ `pibg attach` | 被测臂：takeover 路径（真 pi 客户端） |
| C | `pibg new` 同 B + `node agents-view.mjs`（不经 wrapper/pibg 路由） | 被测臂：**agents-view 直构路径**（pi agents→Enter 同一条 client/attach.mjs；防与 takeover 路径漂移，2026-12-17 二次交付起） |

三臂同 fake provider、同隔离目录；B/C 键序列按各自入口分别驱动，断言集同源
（可见文本 = 剥 ANSI 后子串/正则）。xbj 特有语义（← 退 agents 视图等）按
各自预期分别断言。

## fixture 扩展（fixtures/fx-ui.ts）

扩展 UI 全类型的对拍用例，两臂都挂（arm-A 经 `--extension`；arm-B 的 host
经 pi-bin-host.sh 包装，客户端侧等新客户端接线后同样 `--extension`）。
`/fx <kind>` 命令客户端本地执行（layer-1，新客户端核心验收）；`fx_ui`
工具（layer-2）模型触发，验证 host 侧扩展 UI 的 RPC 转发链路
（fake 的 TOOLCALL-FX 路由词）。结果统一回显 `fx-<type>=<value>` 供断言。

## 基线 case（2026-12-17，arm-A 25/25 绿）

| case | 能力点 | 断言要点 |
|---|---|---|
| a0/b1 | TUI 就绪 + 往返 | footer bash 提示 / 「收到」 |
| a1/b1 | 消息往返 | user 回显 + 「收到」 |
| a2/b2 | 思考块 | reasoning_content + 正文 |
| a3/b3 | 长流式 | 8 chunk 全部渲染（流式重建） |
| a4/b4 | bash 工具链 | `$ echo` 块 + 结果 + 收尾轮 |
| a4b | read 工具链 | read 块 + 内容 + 收尾轮 |
| a5/b5 | footer | 模型名可见 |
| a6/b6 | 斜杠命令面板 | `/c` 触发补全列表（compact） |
| a8/b10 | /hotkeys 键位表 | `Open model selector` |
| a9/b11 | !cmd bash 模式 | `$ echo` + 输出 |
| a10/b12 | **/seen 全屏扩展 UI** | viewer 弹出 + `请求 #N` + 消息 tab 真实内容 + 增量（b12 验证磁盘补载：host 侧捕获 → 客户端可见） |
| a11/b13 | 压缩块 | `[compaction] Compacted from …` |
| a7/b9 | 进程退出 | Ctrl+C×2（**间隔须 <500ms**，interactive-mode.js:3671） |
| b7 | ← 退 agents 视图 | `pi agents` 出现（<3s） |
| b8 | 重进历史重放 | 既有消息重新渲染 |
| a12-select/b14 | 扩展 select 选择器 | 选择器弹出 + `fx-select=fx-乙`（j+Enter） |
| a12-confirm | 扩展 confirm 确认框 | Yes/No 框 + `fx-confirm=true` |
| a12-input | 扩展 input 输入框 | 输入框 + `fx-input=<文本>` |
| a12-editor | 扩展 editor 多行编辑器 | 编辑器 + `fx-editor=<文本>`（Enter 提交） |
| a12-notify | 扩展 notify 通知 | `fx-notify-可见` |
| a12-status | 扩展 setStatus（footer 状态） | `FX-状态-OK` |
| a12-widget | 扩展 setWidget（编辑器下方） | `FX-WIDGET-下行1` |
| a12-overlay/b14 | **扩展 custom 全屏 overlay** | `FX-OVERLAY-SCREEN` + q 关闭回显（新客户端核心验收） |
| a12-inline | 扩展 custom 内嵌组件（编辑器槽） | `FX-INLINE-COMPONENT` + q 关闭回显 |
| a12-footer | 扩展 setFooter（自定义 footer） | `FX-FOOTER-OK` + 恢复 |
| a12-header | 扩展 setHeader（自定义 header） | 挂载/卸载 notify 双向（可见性受 transcript 滚动影响，附加记录） |
| a12-settext | 扩展 setEditorText | `FX-EDITORTEXT` 预填 |
| b15-hostfx | host 侧 UI 转发（layer-2） | 模型调 fx_ui → `fx-host-notify-可见`（relay 渲染）+ `fx-host-notify=shown`（工具结果） |
| b16-disconnect | 断连兜底（2026-12-18 修复验收） | broker SIGTERM → `与会话的连接已断开` 可见 + 客户端退出码 1 + **无 Node fatal dump**（修复前：exit 劫持把 exit(1) 变 rejection 抛回，pi 的 main 不接 → 崩栈，用户三连崩；触发源追查见设计稿四次交付） |
| b17-switch-track | 双开防线（2026-12-18 修复验收） | attach 中 `/new` 切会话 → registry.currentSessionId 上报（新 sid 不成条目）→ `pibg wake <新sid>` 不收编双开（返回宿主条）→ 活宿主仍可投递（修复前：/new 后 pi -c 把新会话收编成第二个宿主，双进程写同一文件） |
| b18-slowreader | broker 背压（2026-12-18 根因修复验收） | 慢读者 500×get_state 不读 3s：存活 + 收齐全部响应（修复前：第 ~94 个响应被 drop 断开——BlockingIOError 被当死连接，恰为 212992B 发送缓冲；当天六次断连的根因） |

### arm-C 基线 case（2026-12-17 二次交付，agents-view 直构路径）

| case | 能力点 | 断言要点 |
|---|---|---|
| c0 | 列表→Enter 进会话 | parity-c 行可见；Enter 后「← agents」footer |
| c1 | 首轮回复 | 「收到」（历史+链路） |
| c2 | **/seen 有真实捕获**（验收①） | viewer + `请求 #N` + 消息 tab「你好」（磁盘补载） |
| c3 | **流式中打 /seen 不崩**（用户实测 bug 回归） | LONGRUN 流式窗口内 /seen → viewer 弹出 + attach 存活到 `慢慢说19。`（旧代码：steer 被拒 → uncaughtException → 弹回列表） |
| c4 | ← 回列表 | 「pi agents」重现 |
| c5 | Ctrl+X 单按：只提示不停 | 「再按一次 Ctrl+X 停止」提示；j 取消后行仍在（探活）；再按重新进入待确认态（无残留） |
| c6 | Ctrl+X 超时取消 | 4s 后提示自动消失，r 刷新列表正常 |
| c7 | Ctrl+X 二次确认停 | 3s 内再按 → 「已停止」+ 行消失（空列表提示） |
| c8 | q 退出 | 进程退出 |

（c2/c3 依赖 c1 先跑过：host 需已产生捕获。）

### 诚实记录的坑（写 case 时踩过，防重蹈）

- **fixture usage 纪律**（parent 2026-12-17）：assistant 条目必须带完整
  usage——`usage-totals.js:11/15` 裸读 `usage.input`/`usage.cost.total`，
  缺了直接 TypeError 炸 footer（/tmp/xbjs-t6 实炸三次，crashes.json 有档）。
  本脚本历史全部由真 pi 交互产生（fake 每 chunk 带 usage）；手工 fixture
  生成器必须同样遵守。
- fake provider 的 **tool-result 轮必须回收尾文本**：route 只看最后 user
  消息会死循环工具调用（tool 消息永远不是 user）。见 fake_provider.route
  的 tail-role==tool 分支。
- **压缩要过阈值**：`keepRecentTokens` 默认 20000，切点从后往前累积
  ≥keepRecent 才落中段——小会话永远 "Nothing to compact"。隔离 settings
  设 100 + BIG 路由词灌两轮 ~600 token 文本即可压。
- **Ctrl+C 双击窗口 500ms**：驱动间隔 0.25s；0.6s 会永远打不中双击。
- **/help 不是内置命令**（onSubmit 的 if 链没有它）：命令面板 case 用
  `/c` 前缀触发 autocomplete，别用 /help。
- **打字必须等 TUI 就绪**：raw mode 建立前的字符会被 termios 缓冲吃掉
  （表现为 ECHO 回显但 pi 收不到，sessions 目录无文件）。arm-A 等 footer
  的 `to run bash`；arm-B 直接等首条「收到」（attach footer 无该提示行）。
- `PtySession.snapshot()`（drain+visible）才是断言前该调的；`visible()`
  不 drain 会读到旧缓冲（a11 踩过：压缩明明成功断言 False）。
- wait_for 的 since=mark 模式有天然抖动（收尾可能在 mark 前渲染）：跨轮
  断言用「工具结果定位之后的全文检查」而非 since 窗口。
- **custom 组件的关闭通道是 factory 第四参 `done(result)`**
  （`ctx.ui.custom((tui, theme, kb, done) => …)`）：handleInput 返回值只是
  consume 语义，返回 true 不会关闭组件（fx-ui.ts 踩过：overlay 关不掉，
  后续 case 的键全被组件吃掉连坐全挂）。
- **footer 的 `!! to run bash` 提示行有条件**（状态相关，不一定渲染）：
  a0 就绪断言用 `alt+enter to queue`（两轮实测都在）。
- **setHeader 的可见性受 transcript 滚动影响**（header 在 chat 上方，历史
  长了滚出可视区）：断言用 notify 双向证明挂载/卸载，可见文本只作附加
  记录。
- **断言必须加 since= 且验尾部**（2026-12-17 二次交付实测）：b8-reenter 曾
  用「长流第8段」（中段消息）且无 since= ——重进只渲染历史尾部（18 条消息
  在 30 行 pty 里中段必滚出视口），旧断言全靠首次会话的陈旧文本假阳性
  「通过」，加 since= 后立刻暴露。重进类断言用尾部标志（如 b15 的
  TOOLCALL-FX），首次往返类断言用尾部回复（「收到」）。
- **重进/拆卸窗口的键要重试**：IM 拆卸→视图 stdin 监听就绪、重进 attach
  未就绪之间存在吞键窗口，单次键可能被吃；列表态重发无害（Enter 有
  attaching 守卫、← 是 ignore），断言配 3-4 次重试。

## 待补 case（新客户端迁移阶段）

- /tree 视图（需要分支会话：/fork 后才有树形；导航是 KNOWN-UNSUPPORTED）
- /settings 面板（探索时未弹出来，形态待查）
- /switch /resume 会话操作（RPC switch_session）
- 扩展 UI 其余类型：select/confirm/input/notify/setStatus/setWidget（需
  一个测试扩展把这些全调一遍——新客户端阶段加 fixture 扩展）
- 编辑器键位表逐键（含 keybindings.json 自定义键）
- steering 队列显示 / abort（LONGRUN 路由词已备）
- 真 pi 冒烟 ≤2 条（模型服务，最终验收）

## arm-B 状态（2026-12-17 native-attach 交付）

**native 客户端 19/19 全绿**（两臂合计 44/44）。`pibg attach` 默认走真 pi
进程接管（`pi/extensions/xbj-session/client/`：takeover.mjs 机制层 +
attach-core.mjs 可复用件 + attach.mjs 直构路径；pibg exec
`dist/cli.js --no-session` + XBJ_SESSION_ATTACH_* 注入）。逃生口
`XBJ_SESSION_ATTACH_CLIENT=legacy` 走旧影子客户端（attach-client.mjs 薄壳，
b1/b4 验证仍通）。真 pi 冒烟（模型服务 真端点，1 条「只回复两个字」）
/默认模型 回复/footer 模型名/←→视图/q 退出全通。

对拍过程中发现并修的真缺口（曾柏 b12/b14 全挂）：

- **扩展命令曾在 host 执行**（RemoteAgentSession.prompt 无脑 RPC）——host 的
  RPC ui context 对 custom() 是 no-op，/seen 全屏弹不出。修：localRunner 模式
  下 prompt 先判本地命令（与 agent-session._tryExecuteExtensionCommand 同构），
  本地 runner + 本地 ctx（ctx.mode==="tui"）执行。
- **b12-seen 的数据限制（设计稿 §三.6）已修（二次交付）**：捕获在 host 内存，
  客户端 store 空 → /seen 显示「尚无捕获」warning（命令本地执行 ✓，viewer 全屏
  通道由 b14-fx-overlay 独立验证）。

二次交付（修 §三.6）时又发现并修的缺口：

- **客户端内存管理器拿的是随机 sid**：`getEntries()` 会滤掉 session header，
  `SessionManager.inMemory(cwd, undefined, entries)` 找不到 header.id 就随机生
  成——客户端 sid 与 host 会话对不上号，what-model-sees 按 sessionId 匹配
  磁盘快照永远落空（对拍实测：persistDir 已对、sid 随机 → 同步 0 条）。修：
  三处 inMemory 重建（takeover / attach / _rebuildManager）显式传入真实 sid；
  顺带 _installManager 统一补 sessionFile（resync 重建后不再丢，「To resume」
  提示与捕获目录推导都依赖它）。
- **b12 断言取数要用 findall 取最后一个匹配**：pty 缓冲区里第一次 viewer 的
  旧 header（5/5）仍在，re.search 从头搜会把增量轮（6/6）误判成没长。
- **b4 收尾轮断言同样有 since=mark 竞争**（收尾可能在 mark 前渲染，全量跑
  第三次实测抖出 FAIL）：改成与 a4 同款的「工具结果定位之后的全文检查」。
  这也是坑清单里早已记录的模式，b4 此前漏改。

三次交付（修 agents-view 路径 /seen 崩溃）时又发现并修的缺口：

- **直构路径没有本地 runner**（与 takeover 路径的实质漂移）：扩展命令只能
  RPC 到 host 执行——host 的 RPC ui context 对 custom() 是 no-op，/seen 永远
  弹不出 viewer；且流式中提交时客户端 IM 走 steer 分支 → host 的
  `_throwIfExtensionCommand` 拒绝（"cannot be queued"）→ 客户端
  uncaughtException（editor.onSubmit 不被 await/catch，pi-tui editor.js:1134
  直接调）→ attach 崩回列表（用户实测 pi agents→Enter→/seen）。修：
  attach.mjs 用 `createAgentSessionFromServices` 自建本地扩展宿主会话
  （注意返回值是 `{session, extensionsResult, …}` 包装，runner 在
  `.session.extensionRunner`），与 takeover 同款全绑定 runner；两路径的
  RemoteAgentSession.prompt 增加流式分支兑底（onPromptError → 底栏警告，
  不让 rejection 逃逸成 uncaughtException）。
- **b8-reenter 的旧断言是假阳性**：无 since= 且断中段文本（「长流第8段」），
  重进实际只渲染历史尾部——旧代码一直在假通过（详见坑清单新条目）。

历史注（保留防重踭）：arm-B 基线曾须等 attach-cluster 交付（中间态语法
错误会弄挂 attach-client——14:23 实测），已于交付后完成迁移。
