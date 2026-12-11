# 设计与依据

日期没特别注明的是 2026-10-22，环境是开发机上的 Claude Code 2.1.308 和 zellij 0.43.1；10-26 的改动在 Claude Code 2.1.310 上核对；
10-28 本机 zellij 升到 0.45.1，插件随之改按 0.45.1 编译（第 4 节开头）。
标了「实测」的都在本机跑过，标了「推断」的没有直接验证。

## 1. 状态从哪来：只看进程在不在跑（10-26 起；11-06 起 shell 算举手）

**口径**（用户 10-26 定的）：只有两种状态 —— 🔄 在跑、✋ 举手（轮到你了），插件不判断任务做没做完；
看过、认为做完了的举手，用户自己按 Alt q 收起（第 3.5 节）。

- 🔄：注册表 `~/.claude/sessions/<pid>.json` 的 `status` 是 `busy`。
- ✋：其余所有情况（`idle`、`waiting`、`shell`、进程不在了、刚打开还没发过消息）。

**`shell` 从 11-06 起算 ✋**（10-22 到 11-06 算 🔄，理由是「后台跑完它会自己接着干」）。用户 11-06 提的：Claude 只是挂着后台 shell / Monitor、
不再吐字也不调工具时仍显示 🔄，而那个后台命令常常并不重要。用户认可的理由：

- `shell` 时这一轮已经结束、最后一条回复摆在屏幕上、输入框开着 —— 按「轮到谁」算就是轮到用户；后台命令重不重要只有用户能判断，
  和「做没做完」一样，插件不替用户判。
- 两种误判代价不对称：本该举手却显示 🔄 会漏看，盯 PR 的 Monitor、开着的服务能让 `shell` 挂几个小时；
  本该 🔄 却举手，只是多看一眼、按一下 Alt q。
- 和收起配上：之前 `shell` 的会话按 Alt q 下一秒就被当成「跑起来」取消，收不起来；现在收起后保持到后台跑完、它被唤醒（`busy`）为止（第 3.5 节）。

代价：等编译跑完会自己接着干的会话会多举一次手；频繁醒来的盯梢类会话每醒一次就重新举一次手。没加第三种状态（「后台挂着东西」），
保持 10-26 的两态。前台阻塞着的长命令（Bash 不带 `run_in_background`）仍是 `busy`、仍算 🔄：那时 Claude 在这一轮中间。

受控实验【11061659 实验】（Claude Code 2.1.319；伪终端里并行起两个一次性的 Haiku 交互会话，只差用的工具，每 0.3 秒轮询注册表记录）：
A 组用 Bash `run_in_background` 跑 `sleep 45`、B 组用 Monitor 盯 `sleep 45; echo finished`，都要求启动后立即结束这一轮。
两组都是 `busy` →（约 3–6 秒后）`shell` → 约 43 秒后台跑完、被唤醒 `busy` → `idle`；等后台的整段都是 `shell`，从没出现 `busy`。
做这个实验时踩到两点：会话在发第一条消息之前不写注册表记录（只有 `<pid>.<hash>.key`）；从 Claude 会话里起子 claude 要清掉继承的
`CLAUDE*` 环境变量（`CLAUDECODE`、`CLAUDE_CODE_CHILD_SESSION` 等），否则子会话不登记注册表。
- job 的 `state.json` 只用 `name`、`sessionId`、`resumeSessionId`，不再读 `state` / `tempo`。

**为什么不再照抄 agents view 的分栏**（10-22 到 10-26 的做法，见下面「历史」）：用户的会话大多改成了直接在 pane 里跑的交互会话，
它们回合一结束就显示成 💤（空闲），而用户期望的是 ✋ 或 ✅。读 2.1.310 的源码 + 受控实验查清了原因：

- 回合结束时判「等你 / 已完成」的分类器（`classifyAndPush`，模型是小模型 Haiku、不开 thinking —— `tengu_bg_classifier_config`
  的默认值 `useSmallFastModel: true`，本机远程配置缓存里没有覆盖），对交互会话只在 **agents view 开着**时才跑并写结果：
  agents view 每秒刷新 `~/.claude/sessions/.fleetview-heartbeat`，会话看到它 5 秒内被改过（`pbn()`，阈值 `ex=5000`）
  才把 `watched` 加进 surfaces → 用 LLM 分类 → 把 `state / tempo / needs / detail` 合并写进自己的注册表记录（`zVe()`）。
  agents view 关掉时心跳文件被删，交互会话什么都不写，插件只能看到 `status: idle`。
- 受控实验（10-26【10261449 无心跳组】【10261451 有心跳组】：伪终端里起一次性的 Haiku 交互会话，发同样两条提示，
  两组只差心跳文件在不在，每 0.3 秒轮询注册表记录）：
  无心跳 —— 两轮（回复以「你选哪个？」结尾、回复「已完成。」）结束后记录里都只有 `status: idle`；
  有心跳 —— 第一轮结束即写入 `state: blocked, tempo: blocked, needs: 方案 A 和方案 B，你选哪个？`，第二轮 1 秒后写入 `state: done`。
- 当时给用户的两个方案：A 插件替 agents view 刷心跳（和 agents view 同源，但本机所有交互会话每轮多一次 Haiku 调用、依赖内部机制）；
  B 按最后一条回复是否以问号结尾自己判。用户都没选，改成只分「在跑 / 举手」。

注册表里 `status` 本身的含义（10-22，伪终端里起一次性的 Haiku 会话、每 0.3 秒轮询它的记录，实测）：

| 场景 | 记录 |
|---|---|
| 空闲 | `status: idle` |
| 干活中 | `status: busy` |
| 等权限批准（`touch` 一个文件） | `status: waiting, waitingFor: "permission prompt"` |
| AskUserQuestion | `status: waiting, waitingFor: "input needed"` |
| 这一轮答完了、只剩后台 Bash / Monitor 在跑（11-06【11061659 实验】） | `status: shell` |

`shell` = 回合结束、还有后台命令在跑（10-22 在 main 里核对：SWA 会话 `status=shell`；11-06 实验确认后台 Bash 和 Monitor 都是它）。
`status` 是程序按界面状态写的：实测 waiting 放 75 秒不变、焦点进出 pane 不改它，源码里没看到超时转 idle 的逻辑（10-22）。
`procStart` 等于 `/proc/<pid>/stat` 第 22 列（实测），用来排除 pid 被复用。

**为什么不用终端标题**：Claude 自己设的终端标题（OSC 0）空闲时是 `✳ <话题>`，干活时是 `◐/◑ <话题>`，
**等批准时也是 `✳`**，和空闲分不开（实测）。环境变量 `CLAUDE_CODE_DISABLE_TERMINAL_TITLE` 能关掉它（插件靠它取名字，别关）。

**历史：10-22 到 10-26 照抄 agents view 的分栏。** agents view 把会话分四栏：`review` Ready for review、`blocked` Needs input、
`working` Working、`done` Completed，分栏函数 `is(h, E, R)`（2.1.308 和 2.1.310 里同名同逻辑）：

```
R == busy                      → working
activity ∈ {failure, stopped}  → done
R == waiting                   → blocked
有 PR 的 CI 出错 / 有警告且没批准 → review
activity == success            → done
state.tempo == blocked         → blocked
其余                           → working
```

输入是 job 的 `state.json`（`state`、`tempo`）和进程的 `status`；没有 job 的交互会话按 busy / shell → 干活、waiting → 等你、其余 → 💤。
job 的 `state` 由模型读会话（上一状态、本轮工具、用户最后一条、回复结尾）分类：needs_reply / needs_approval（都落成 blocked）/ done / working / failed；
进程崩溃退出时由 daemon 直接写。所以 ✅ 和部分 ✋ 是模型判断，可能判错（10-22 用户怀疑过一次 paged，核对是对的）。
第一版（只看 `status`）把 SWA（`shell`）和回合结束等你回复的 job（`idle`）显示成空闲，用户纠正后改成照抄分栏。

## 2. 会话怎么对到 pane（`probe/claude_panes.py`）

- interactive 会话：进程环境里有 `ZELLIJ_PANE_ID`、`ZELLIJ_SESSION_NAME`，读 `/proc/<pid>/environ` 就能拿到（实测）。
- bg 会话：它的 `ZELLIJ_*` 是从拉起 daemon 的那个 pane 继承来的，实测所有 bg 会话的 pane 都是 53，不能用。
  显示 bg 会话的是一个 interactive 进程，它的 `parkedJobId` 指向这个 bg 会话的 `jobId`。这一点是**推断**，依据有三条：
  (1) `ListAgents` 不列带 `parkedJobId` 的 interactive 会话，Claude 源码里 `ne(e){return e.spare===true||e.parkedJobId!==void 0}` 也把它们排除在 peer 之外；
  (2) `~/.claude/daemon/attach-journal/` 里，这些 pid 都有 `surface: "fleet"` 的 attach 记录；
  (3) pane 60 的 interactive 记录是 busy，它 parked 的那个 bg 会话也是 busy，两者一致。
- **viewer 自己的 `status` 不准**（10-26 实测）：pane 4 的 viewer 记录从 10:35 起一直是 `busy`（`parkedJobId` 指向不存在的 0ffe1e87），
  它显示的 bg 会话 mimo serve-api 10:41 起就在后台、早就是 `shell`。所以 job 在不在跑只看它的 bg 进程（`jobId`），
  以及在前台 resume 着同一个会话的 interactive 进程（`sessionId` 相同、没有 `parkedJobId`，比如前台跑着的 mimo conformance），不看 viewer。
- wasm 插件读不了 `/proc`，所以这一步放在探测脚本里，插件用 `run_command` 每周期调一次。
- **agents view 的 pane**（跑 `claude agents` 的 pane）：没有注册表记录，盘上（注册表、job 状态、daemon 的 roster / attach-journal / 日志）
  也都没有「哪个 agents view 正在看哪个会话」；它连的是 daemon 的 `control.sock`，由 daemon 转发，从 socket 也看不出来（实测）。
  唯一的信号是它的终端标题：打开某个会话时是那个会话自己的终端标题（`✳ SWA`）或会话名，列表页是 `… claude agents`。
  插件按标题里的名字找 job（第 3 节），和普通 claude pane 走同一套逻辑；列表页对不上任何 job，就不改名。
  第二版是 agents view 有焦点时一直还原，聚焦 / 离开时图标来回跳（原始标题里 Claude 自己的 ✳ 在用户终端里是绿色 emoji），用户 10-22 嫌乱。
  扫 `/proc` 找 agents view 进程（约 42 ms）太贵，没用；靠标题识别不需要知道进程。

## 3. 显示规则

- pane 标题：`<emoji> <名字>`，只用 emoji（不带文字）：🔄 在跑、✋ 举手、👌 收起（10-26 起；之前是 🔄 干活中、✋ 等你、✅ 已完成、💤 空闲；收起 10-26 ~ 11-06 是 🔕，
  插件重启后清理残留 pane 名、去 tab 后缀时仍认 ✅ 💤 🔕）。
  选 emoji 时避开了要变体选择符（VS16）才显示成彩色的字符（如 ⚙️ ✔️ ☑️），这几个都是默认就以 emoji 显示、单个码位。
- **名字取自 pane 的原始终端标题**（Claude 自己设的「<转圈字形> <会话名>」，去掉开头字形，`name_in_title`），也就是不装插件时显示的名字
  （用户 10-22 纠正：第二版用注册表 / job 里的名字，pane 1 被显示成进程记录的 `mimo-paged-85`，它实际显示的是 paged 会话）。
- **状态取哪个会话的**：pane 里是普通交互会话（有注册表记录、没有 `parkedJobId`）就用它自己的进程，哪怕标题和某个 job 同名
  （前台 resume 了一个 bg job 时就是这样，按名字找会拿到 job 那份）；是 viewer 或 agents view 的 pane，先按标题里的名字找 job，
  找不到再用探测脚本对到这个 pane 的记录。pane 1 的进程记录里 `parkedJobId` 指向一个不存在的 job（5f2e230c），
  attach-journal 里它加载的消息数（3993）和 paged 会话一致 —— 记录是过期的，标题是对的。
- 改名后看不到原始标题，所以名字只在「原始标题可见」时更新：插件启动时、以及每次离开一个 pane 的那一刻（先还原、读到标题再改回去，
  在 PaneUpdate 里立刻处理；实测离开 3 次，按约 0.1 秒采样都没采到原始标题）。名字基本只在 pane 有焦点时变（/rename、在 agents view 里切会话），
  这样能跟上；pane 没焦点时 Claude 自己改了标题（比如第一轮之后自动起的话题名）要等下次离开它才跟上。
  claude 退出后把 pane 名改回空串，zellij 就会退回显示程序自己设的终端标题（`TerminalPane::current_title`：`pane_name` 为空时用 grid 的 title）。
- tab 名：原名 + ` 🔄N ✋N 👌N`，只列不为 0 的（去后缀时也认第一版的 ◐ ●、10-26 之前的 ✅、11-06 之前的 🔕）；agents view 的 pane 按它正在看的会话计数。
  原名的判定：TabUpdate 里看到的名字如果不是插件最近设过的几个之一，就算用户改的名，以它（去掉后缀）为新原名。
- 用户在 UI 里改名时（RenameTab / RenamePane 模式），插件不碰 tab 名、pane 名。空的 tab 名也跳过：CLI 的 `rename-tab` 是先清空再写入，空名只是中间状态。

## 3.5 收起（Alt q）

- 用法（用户 10-26）：插件不判断做没做完，所有停下来的会话都举手；用户看过、认为做完了的，按 Alt q 收起，显示 👌、tab 上单独计数（10-26 用户从 ✅ 👌 🔕 🏁 里选了 🔕；
  11-06 用户想要「已读」的意思，从 📭 📪 👀 📖 🉑 💮 🙆 👌 等候选里换成 👌。🫳 因为是 Unicode 14 的新字符、终端宽度表可能不认，没进候选）。
  10-22 的最初用途是「暂时不关心、又不想关掉的会话」长期搁置，只显示名字、不计数。
- **会话下次跑起来时自动取消**：探测脚本看到状态是 🔄 的会话还在 `state/muted.json` 里，就把它删掉。
  否则收起后又给它派了活，它跑的时候和停下来都不显示，会漏掉。代价：会自己醒来的会话（`/loop`、定时任务、等后台通知）每醒一次都会重新举手。
  11-06 起 `shell` 不算跑起来：只剩后台命令在跑的会话收起后保持 👌，后台跑完、它被唤醒（`busy`）时才取消（e2e 覆盖）。
  对正在跑的会话按 Alt q 等于没按（下个周期就被删掉，e2e 覆盖）。
  探测脚本只在 `status` 变成 busy 时看得到「跑起来」，短于一个周期（1 秒）的回合会漏掉，不会因此取消收起。
- 标的方式：zellij 快捷键 `Alt q`（`MessagePlugin { name "claude-status-mute" }`，不写插件地址 = 广播，任何一次加载的实例都收得到），
  对有焦点的 pane 上的会话切换收起。没用 agents view 的置顶（`Ctrl+T`，存在 `~/.claude/jobs/pins.json`）：和 zellij 的 tab 模式冲突，
  而且得切到 agents view 去按（用户否了）。`Alt q` 在用户的 zellij 配置和 Claude 快捷键里都没占用（10-22 核对）。
- 按会话记，不按 pane：key 是 `session:<sessionId>`（job 用它 `state.json` 里的 `sessionId`，没有的话 `job:<id>`），
  bg 会话和前台 resume 着的同一个会话是同一个 key。10-26 之前 job 的 key 是 job id，当天把 `state/muted.json` 里的旧 key 一次性换成了新的。
  存在 `state/muted.json`，探测脚本每个周期读；`probe/mute.py`（Alt q）和探测脚本（自动取消）都会写，在 `muted.json.lock` 上加锁读改写。
  插件找有焦点 pane 的 key：和第 3 节找状态的规则相同。
- 「有焦点的 pane」只取 zellij 当前可见那一层的焦点（11-18 起）：浮动层显示着取浮动层的，否则取平铺层的，和 zellij 的 `Tab::get_active_pane_id` 一致。
  zellij 对藏着的浮动层的焦点 pane 也报 `is_focused`，之前两层都算、从 HashSet 里随便取一个：11-18 用户在 glm5.4-wep 的 pane 里按 Alt q，
  切的是藏着的浮动 pane上的会话，看起来像「按不掉 / 反应慢」。当时实测各段耗时：探测脚本 0.08 s、mute.py 0.06 s、
  插件回 pipe 约 50 ms（开发机，负载 22 / 288 核），慢不在这几段。`lib.rs` 的 `focused_panes`，单测 + e2e 覆盖；dump 的 `viewed` 是插件认定的焦点 pane。
  坑见 skill `pitfall-zellij-hidden-floating-pane-is-focused`。
- zellij 0.43 会自动重读 config.kdl：会话启动后才加的 `Alt q` 绑定，3 秒后按就生效（测试会话里实测），装的时候不用重启会话。
- 坑：`zellij pipe --name X -- payload` 会给插件送两条消息，先是 payload，再是一条 payload 为空的（输入结束）；快捷键只送一条、payload 为空（实测）。
  插件忽略 CLI 来源、payload 为空的那条，否则一次 CLI 调用会切换两次。所以 `zellij pipe --name claude-status-dump` 也要带 `-- x` 才有回应。

## 3.6 隐藏（Alt Shift q，11-06）

- 用法（用户 11-06）：常驻 bot 这类会话老是举手、又不需要看，Alt q 收起每次跑完都会被自动取消。按 `Alt Shift q` 隐藏：pane 上只显示名字、
  不计数；**不自动取消**（跑起来、停下都保持），再按一次恢复。和收起是两个独立的列表，两个都开着时按隐藏显示。
  键名用户提的；`Alt Shift q` 在用户的 zellij 配置和 Claude 快捷键里都没占用（11-06 核对；zellij 先截走，Claude 也看不到）。
- 隐藏时 pane 名设成**纯名字**，不还原成 Claude 自己的终端标题：那样开头会露出 Claude 的 ✳ / ◐（在用户终端里也是 emoji）。
  代价：插件崩溃没还原时，纯名字不像本插件的格式，启动清理认不出来；不过重启后的插件会把它当原始标题读到同一个名字，照常接管，停用时再还原。
- 按会话记（`session:<sessionId>`，`state/hidden.json`），和收起一样，bg 会话和前台 resume 的同一个会话是同一个 key。常驻 bot 的会话 id 平时不变
  （它的启动脚本一直 resume 同一个），只有重开它时会变，那时要再按一次。
- zellij 0.45 比较按键时把大写字母归一成「小写 + Shift」（`KeyWithModifier` 的 `PartialEq` / `Hash`），所以终端发的 `ESC Q` 对得上
  `bind "Alt Shift q"`（e2e 就是写 `ESC Q`，通过）。

## 3.7 举手的额外提醒：先后试过边框变色、红点，11-11 起都不要

- **现在（11-11 起）**：举手就是「✋ 名字」，有没有焦点都一样，不加红点、不碰边框。用户原话：「举手左边的红色点太丑了还是删了吧，就回到最初的样子只剩举手就行」。
  `lib.rs` 的 `OLD_ALERT` 只用来认、剥旧实例留下的「🔴✋ 名字」（`looks_like_ours`、`name_in_title`），重载后自动改回「✋ 名字」（单测 `old_red_dot_names_are_cleaned_up`）。
  11-11 验证：单测 11 条、e2e 全部通过；`scripts/reload.sh main` 后 dump 里 6 个 claude pane 都不带 🔴，只有一个实例。

### 11-09 ~ 11-11 的红点（已撤）

- **当时的做法**：✋ 而且不在焦点上的 pane，名字前再加一个 🔴：「🔴✋ 名字」（`lib.rs` 的 `ALERT`）。有焦点的只显示「✋ 名字」；
  👌、隐藏、🔄 都不加。「焦点」= 当前 tab 里有焦点的那个（第 3 节的 viewed），别的 tab 里的 pane 都算不在焦点上。
  拿到焦点后下一个探测周期（约 1 秒）去掉 🔴；离开时照常先还原、重读原始标题，改回来时加上 🔴（第 3 节）。不碰边框颜色，也不用主题。
- 🔴 是单个码位、默认就以彩色 emoji 显示，不需要 VS16（和第 3 节选 emoji 的规矩一样）。`looks_like_ours`、`name_in_title` 都认 🔴 前缀：
  插件崩溃后重启，读到的「原始标题」可能是上一个实例留下的「🔴✋ 名字」，不剥掉会叠成「🔴✋ 🔴✋ 名字」（单测覆盖）。

### 为什么不再给边框变色（用户 11-09）

- 用户原话：「focus 的框框本来就是绿色的，这个红和绿很容易搞混。现在我规定，focus pane 的框框上下左右一定要是绿的（默认行为），
  举手 pane 的框框不变色（原行为），只变 pane name 的颜色为红」。
- 红绿混在一起的原因（读 zellij 0.45.1 源码）：插件接口 `highlight_and_unhighlight_panes` 设的是整块覆盖色（`pane_frame_color_override`），
  标题文字、标题行和四周分隔线都用它。分隔线由相邻两个 pane 共用，取色看优先级（`frame_color` 里覆盖色是 4、焦点绿是 3；
  `boundaries.rs` 的 `combine_symbols` 取大的），所以焦点 pane 挨着举手 pane 的那条边被染红。
  边框样式 `titles` 下，没焦点的 pane 标题行只有居中的名字（`render_one_line_title`），红色实际就落在名字和分隔线上。
- 原版 0.45.1 做不到「只有名字红」：
  - 标题文字和边框用同一个颜色（`pane_boundaries_frame.rs` 里 `foreground_color(&title, self.color)`，`override_color` 一改全改），插件没有别的口子：
    `set_pane_color` 改的是 pane 内容区的默认前景 / 背景色，`set_pane_regex_highlights` 只作用在 pane 内容（grid）上。
  - **名字里塞 ANSI 颜色码不行**。zellij 不过滤 pane 名（`TerminalPane::rename` 只做 `from_utf8_lossy`），输出时原样吐字符，
    边框里确实画成红色。但有两个问题：
    ① 排版按 unicode-width 算宽度，ESC 算 0、`[38;5;196m` 这些参数字符各算 1，标题行会比 zellij 以为的短十几格；
    ② zellij 把焦点 pane 的名字原样拼进外层终端的窗口标题（`make_terminal_title`：`ESC ] 0 ; <会话> | <名字> BEL`），
    焦点一切过去就发出夹着 ESC 的 OSC。【11091107 ANSI 名字实验】（隔离会话，不加载插件，把不在焦点上的 pane 改名成带颜色码的名字再把焦点移过去）
    在客户端输出里抓到了 `\x1b]0;ansi | \x1b[38;5;196mX a2\x1b[39m\x07`。按标准 VT 解析器的规矩，ESC 会把 OSC 截断，
    后半截名字被当成普通文字画在光标处，最后的 BEL 让终端响铃 —— 这一步是按解析规则推的，没在用户的终端上看过。
- 当时给用户的选项：给 zellij 打补丁（分隔线不吃覆盖色；要自己编 zellij、换 `~/.local/bin/zellij`、重启 main 会话）、
  不改 zellij 用红色 emoji、只去掉变色。**用户 11-09 选了「不改 zellij，用红色 emoji」**。
- 随之撤掉的东西：插件里的 `Highlights`（每 5 个周期重发覆盖色那套）、主题 `claude-status`（config.kdl 里的主题块，
  11-09 用 `install.py` 删掉，改前原样 `config.kdl.bak.20261109-113406`；zellij 颜色回到默认）、`scripts/theme.kdl` 和 `scripts/gen_theme/`
  （生成、核对整套主题的做法见提交 ddeffc0）。新实例启动后把 claude pane 的覆盖色清一次（`clear_old_highlights`），
  兜住旧版本崩溃留下的红色；旧实例经 `reload.sh` 停用时会自己恢复。
- 11-06 版本的实测记录：e2e【11061717 e2e】里 dump 的 `highlighted` 和预期一致，客户端输出里出现主题的 `38;5;196`；
  zellij 自己会清覆盖（响铃闪烁后、拿到焦点时 `clear_pane_frame_color_override`），所以当时每 5 个探测周期整体重发一次。

### 顺带修的：单 pane tab 的名字判定要容忍滞后（11-09）

- 0.45 只画标题时，单 pane、没命名的 tab 报上来的名字就是那个 pane 的标题，插件不碰（第 4 节）。原来只和 pane 的**当前**标题比；
  TabUpdate 和 PaneUpdate 不同步，pane 刚被改名时 tab 名可能还是旧标题，就会被当成用户起的名字、加上后缀冻住
  （11-09 e2e 偶发一次：`✳ e1` → `✳ e1 ✋1`）。拿到焦点去掉 🔴 让单 pane tab 多改一次名，更容易撞上，所以改成：
  这个 pane 最近显示过的名字（原始标题、插件最近设过的 4 个名字，`Titles::was_shown`）也算（单测覆盖）。

### 验证（11-09）

- 单测 11 条（删了变色的一条，加了 🔴 的一条，单 pane 判定补了滞后的情形）。
- e2e：不在焦点上的 ✋ 带 🔴、拿到焦点去掉、离开加回来、换 tab 后别的 tab 里的加上、收起 / 隐藏 / 在跑的不加，都按 pane 名核对。
  【11091133 e2e ×4】连跑 4 轮全部通过（每轮 53 项）。
- e2e 原来有时序竞态：测试设完终端标题只等 1 秒就写注册表，开发机忙的时候插件第一次改名时还没看到新标题，名字取成了初始标题或命令行。
  对照组用 HEAD 的旧版本（插件 + 旧 e2e，单独编译，另一个 socket 目录）在同样的机器状态下跑：【11091126 旧版 e2e】挂了同一类 6 项，
  【11091127 旧版 e2e】全过 —— 是原来就有的问题，不是这次改动带来的。现在测试改成等 dump 里出现新标题再写注册表（`wait_titles`）。
- 装进 main（`scripts/reload.sh main`，11-09 11:34）：只剩一个实例、没有报错，启动清理清了 4 个 claude pane 的覆盖色；
  当时焦点在 pane 65（`zellij action list-clients`），它显示「✋ public release 流程」、不带 🔴，和预期一致。
  当时 main 里没有「不在焦点上的 ✋」，🔴 在用户屏幕上的样子没有直接看到。

## 4. zellij 的机制与坑（读 `3rdparty/zellij` 源码 + 实测）

### 0.45.1（10-28 起本机的版本）

- **升级当天的症状**（用户 10-28 报：明明 1 个在跑、2 个举手，tab 上只显示 🔄1）：按 0.43.1 编的插件在 0.45 里第一次改 tab 名后，
  3 秒内没在 TabUpdate 里等到新名字，就按下面第 5 节旧的设计判定「index 对应错了」、停用 tab 改名，tab 名从此停在那一次的样子；
  pane 标题照常（dump 里 `tab_rename_broken: true`，日志 `broken at pos 0`）。为什么等不到没有深查：0.45 服务端改名后会立刻上报 tab 状态，
  旧插件还要求 TabUpdate 和 PaneUpdate 的 tab 数一致才确认；这套确认已经整个删掉，不再相关。
- **tab 按 `tab_id` 改名**：0.44 起 `TabInfo` 带稳定的 `tab_id`，有 `rename_tab_with_id`（0.44.0「canonicalize tab_id vs. tab_position
  and expose tab_id to plugins」）。0.45 的 `rename_tab(n)` 改成按**显示位置**（`get_tab_by_position_mut(n-1)`），不再是 0.43 的内部 index ——
  旧插件传自己跟踪的 index，关过 tab 后会改到别的 tab 上。现在：pane 按 PaneManifest 的键（tab 位置）归到 tab，位置在 TabInfo 里对上 `tab_id`，
  再 `rename_tab_with_id`。下面 0.43 的第 1、2、3、6 条和第 5 节的确认 / 停用，都因此不再需要（`TabTracker`、`/cache/tab-index.json` 已删）。
- **单 pane 的 tab 报的是 pane 标题**：边框样式只画标题（`pane_frame_style "titles"`，0.45 的默认）时，只有一个内容 pane、名字还是默认「Tab #N」的 tab，
  报给插件的 `TabInfo.name` 是那个 pane 的标题（`Tab::single_pane_tab_name`），不是 tab 自己的名字。当成原名去改会把 pane 标题冻成 tab 名，
  所以这种 tab 插件不碰（`is_single_pane_title`：tab 里平铺的终端 pane 只有一个且标题等于 tab 名）；标题里本来就带着状态 emoji。
  升级当天日志里 tab 名一度是「✳ claude」「6 awaiting input · claude agents」就是这个；用户之后把 `pane_frame_style` 设成了 `"full"`，本机暂时碰不到。
- **后台插件不一定收到 ModeUpdate**：会话名原来只从它来。e2e 里按 0.45.1 编的新插件拿到权限后 30 秒都没有会话名（10-28 实测），
  主会话里的旧插件有，多半是用户切过模式。改成：没有会话名时把 `get_plugin_ids().zellij_pid` 交给探测脚本（`--zellij-pid`），
  它从 server 的命令行 `zellij --server <socket 目录>/<会话名>` 取最后一段。
- socket 的版本目录从 `0.43.1` 变成 `contract_version_1`（e2e 停测试 server 时改成通配）。升级后旧版本的 server 可能还活着（10-28 本机就同时有两个 main）。
- 仍然成立（10-28 在 0.45.1 上实测或 e2e 覆盖）：第 5 条（pipe 拉起会是浮动 pane，`hide_self`）、第 7 条（权限缓存的键）、第 9 条（`--skip-plugin-cache`）、第 10 条。

### 0.43.1（10-22 时的版本）

1. **`rename_tab(n)` 改的是内部 index 为 n-1 的 tab，不是位置为 n-1 的**（`screen.rs` 里 `screen.tabs.get_mut(&tab_index.saturating_sub(1))`，
   `tabs` 是按 index 做键的 BTreeMap）。关掉一个 tab 后，后面 tab 的位置减 1，index 不变（`close_tab_at_index`）。插件只拿得到位置。
   0.45 新增了 `TabInfo.tab_id` 和 `rename_tab_with_id`，可见上游也认这是个问题。
   源码里成立的规律：新 tab 的 index = 现有最大 index + 1（`get_new_tab_index`），位置排在最后（`position = self.tabs.len()`）；
   挪 tab 时 index 和位置一起交换（`switch_tabs`）。所以 **index 的先后与位置的先后始终一致**，插件只要跟踪每个 tab 的 index（`TabTracker`）。
2. **隐藏（suppressed）pane 会在 tab 之间迁移**：后台插件自己就是挂在某个 tab 下的隐藏 pane，关掉那个 tab 时它被挪到别的 tab
   （`move_suppressed_panes_from_closed_tab`）。一开始用 pane 集合做对应时没有排除它，结果把 B 认成了 A（实测，e2e 场景 1 当时失败），
   现在排除了隐藏 pane 和插件自己。另外优先按插件 pane（每个 tab 自己的 tab-bar / status-bar）做对应，终端 pane 可能被挪走。
3. 会话刚启动时插件比 pane 先加载，第一份 PaneManifest 里**每个 tab 都是空的**（实测），这份要跳过。
4. **TabUpdate 会滞后**：改名生效并确认之后，还可能再收到一份带旧名字的 TabUpdate（实测日志里有）。
   事件一来就改名的话会来回拉锯，所以改名按周期做（第 5 节），而且看到自己设过的旧名字时当作回声，不当成用户改名。
5. **后台插件只在会话启动时加载**（`load_background_plugin` 只在插件线程启动时调用）。对正在跑的会话，`zellij pipe --plugin` 和
   `zellij action start-or-reload-plugin` 都会把插件开成**浮动 pane**（CliPipe 里 `floating.unwrap_or(true)`）。
   插件发现自己处在可见的 pane 里就调 `hide_self()` 变成隐藏 pane，效果和后台加载一样（实测 dump-layout 里不再有浮动 pane）。
   重新加载的做法见 `scripts/reload.sh`：先停掉旧实例，再用新的 `generation` 配置拉起新实例（同一路径、不同配置算另一个插件）。
6. 插件的 `/data` 是按实例分的，卸载时删掉；`/cache` 是同一会话里同一插件路径共用的，重新加载后还在。
   插件把 tab index 存在 `/cache/tab-index.json`，同时记下 zellij server 的 pid（会话被复活后 index 和 pane id 都会从头编号，旧存档不能用）。
7. **权限**：后台插件没有自己的 pane，授权框弹不出来，请求会一直挂着（`not found - caching request`）。要预先写进
   `~/.cache/zellij/permissions.kdl`，**键是 wasm 路径本身，不带 `file:` 前缀**（`RunPluginLocation::File` 的 Display 只输出路径）。
8. 往 CLI 回写 pipe 输出要 `ReadCliPipes` 权限。CLI pipe 在所有收到它的插件都处理完、而且没有插件主动阻塞时才结束。
   插件还没加载完时发 pipe 会一直等着。

9. **重新编译后加载的还是旧代码**：插件线程在内存里按**路径**缓存编译好的模块（`plugin_cache: HashMap<PathBuf, Module>`，
   `load_module_from_memory` 优先），换了 wasm 文件、路径不变就会拿到旧模块（10-22 在 main 里实测：新实例的 dump 里没有新加的字段）。
   `zellij action pipe --skip-plugin-cache` 跳过缓存重新编译；顶层的 `zellij pipe` 没有这个选项。`scripts/reload.sh` 用前者。
10. 停用时插件调 `close_self()` 卸掉自己（实测后台的隐藏 pane 也能这样关掉），重新加载就不会在内存里攒下停用的旧实例。

## 5. 限速：事件里不改名

改名只在探测结果回来时做（每个周期一次），名字已经是想要的就不发，所以稳态下不改名。
10-28 之前（0.43）tab 改名一次只改一个，等 TabUpdate 确认之后再改下一个；确认超时（至少 3 秒）或者名字出现在别的位置，就认定 index 对应错了，
还原误改的 tab 并停用 tab 改名。按 `tab_id` 改名之后不会改错 tab，这套确认和停用删掉了（升到 0.45 时正是它误判、把 tab 改名停掉，见第 4 节）。
当时稳态下实测 10 秒内 tab 改名 0 次，测试 server 的 CPU 占用 2.3%（周期 0.3 秒）。

起因：17:15 有一次 e2e 跑到 `new-tab` 之后，测试会话的 zellij server **持续 99% CPU**，所有 CLI action 都超时（见第 7 节）。

## 6. 开销

探测脚本每次约 68 ms CPU，其中 Python 启动约 21 ms；10-22 加上读 job 状态（当时 24 个 state.json）之前是 54 ms。
10-26 改成只看进程之后实测 66 ms（20 次平均，26 个 job 目录），没有变化：时间主要花在启动和读文件上。
去掉 argparse 之前还要多 20 ms，argparse 连带导入 re、shutil 等，光导入就要 26 ms。按每秒一次算，大约占一个核的 7%。
main 会话的 zellij server CPU：装插件前 7%，第二版装上后 5%（各测 15 秒，有波动，看不出插件带来的增量）。

## 7. 待解决

- **17:15 那次 server 卡死没有找到原因**。之后在没有限速的版本上跑了调试版全量 e2e 2 遍、正式版 3 遍、针对 new-tab 的定向复现 12 轮，
  加上限速后又跑了正式版全量若干遍，都没有再出现。限速只是防御措施，不是确认过的修复。
  怀疑方向：插件和滞后的 TabUpdate 来回拉锯，把 server 的插件通道灌满了。没有证据。
- （已解决，10-28）插件加载之前会话里就关过 tab 时 index 对不上、只能停用 tab 改名：改按 `tab_id` 改名后不存在了，e2e 场景 2 现在验证的是照样改对。
- `parkedJobId` 的含义是推断（第 2 节）。
- **12-11 撞见一个过时的第二个实例，原因没查清**：`claude-status-dump` 回了两行。其中一个的 pane / tab 表停在 12-10 07:11 前后（还列着已关掉的 tab id 2 和十几个早没了的 pane），
  却照样每秒跑探测、按旧表改 tab 名，和正常实例来回拉锯：tab 名每秒在两套计数间跳，zellij.log 每秒一条 `Failed to find tab with ID: 2`（约 27 小时累计 9.9 万条）。
  `scripts/reload.sh main` 停掉全部实例、再拉起一个新的之后恢复：dump 只剩一行，tab 名 10 次采样不变，报错停在 reload 那一刻。
  没查清的：它为什么收不到 PaneUpdate / TabUpdate，旧的是 `load_plugins` 那个还是 pipe 拉起的那个（list-panes 里 suppressed 的插件 pane）。
  再看到 dump 回不止一行、或 tab 名每秒在两个值之间跳，先 `reload.sh`。
