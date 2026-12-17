# zpi（已退役，归档）

> **2026-12-16 退役（xbj-session 施工第 2 步）**：zpi 已被
> [`../xbj-session/`](../xbj-session/) 整体取代——后台会话改由 detached
> bg-broker + unix socket 托管（无头 `pi --mode rpc`，与 zellij 无关），工具
> 换为 `open_session` / `send_msg` / `list_session` / `close_session`，CLI `pibg`
> 保留；设计文档 `pi/docs/xbj-session-design.md`。本目录仅作归档：
> `index.ts` 已改名 `index.ts.retired`（pi 不再加载），以下内容原样保留，
> 其中「已知的 zellij 0.45.1 坑」是实测踩坑记录，后续谁还要碰 zellij 时仍值得读。

---

# zpi — pi sessions in their own zellij hosts, panes as viewers

子 pi 会话跑在各自的 detached zellij 会话（`pibg-<sessionId>`，无 chrome
的专用配置 `~/.pi/agent/zpi/hostcfg/`）里，zellij pane 只是随时可开可关的
嵌套 attach 查看端：关 pane、关 tab、关掉你的整个 zellij 会话都不影响后台
会话；随时 `zellij attach pibg-<sid>`（或 `pibg attach <名字>`）无缝接手；
pi 会话之间用 `zpi_send`、CC 会话和 shell 用 `pibg send` 互发消息（已停会话
投递即唤醒）。

## 工具（所有会话可用，包括 zpi 子会话自己）

| 工具 | 作用 |
|---|---|
| `zpi_open` | 后台开新 pi（独立 zellij 会话托管，消息即任务、argv 送达），并开一个查看端 pane：placePane 进配置的 zellij 会话，每 tab 最多 8 个 pane（该 tab **所有**终端 pane 都算：平铺和浮动、手动 / zpi / zcc 开的；插件 pane 不算；有全屏 pane 的 tab 算满），tab 里按 2 行 × 4 列的网格切（`gridSplit`：选最大的平铺 pane 定向切，满 8 个 = 2×4，和 zcc 的 `grid_split` 同一规则）；都满了开新 tab（`new-tab --no-focus` 直接带命令开：不抢焦点、不留空 shell）；查看端开失败不影响后台会话；嵌套深度受 maxDepth 限制 |
| `zpi_send` | 消息注入。`target`（会话名/session id，必填）→ 发给该会话（zpi 亲生或 pi-agents 里的手动 pi 会话，含 shell 开的 "π - 名字" 和 `zellij run -- pi` 命令式两种形态）；`target="parent"` → 回话给派生本会话的会话（经 ZPI_PARENT 环境变量，无需名字）。目标运行中投递时智能中断：无工具在执行则先 Escape 打断当前轮、消息立即生效；有工具在执行则不中断、steering 等本轮安全落地。**目标已停时自动唤醒**：重建托管会话（同 session id + cwd，`pi --session-id` 重开），消息作为续跑首个提示送达（无查看端，attach 按需）。旧版 pane 托管的 entry 在 pane 消失后也走这条唤醒路 |
| `zpi_list` | 列出 pi-agents 管理域内全部会话：`[zpi]` 亲生（idle/任务/resume 句柄）、`[手动]` shell 开的、`[手动·命令式]` 直启的、`[其他]` 非 pi pane；末尾附已停会话（可唤醒，最多列 8 条） |
| `zpi_close` | 停掉域内任意 pi 会话：bg 托管的杀托管 zellij 会话（各查看端 pane 随 attach 退出自行关闭；关自己时走优雅退出）；手动 pane 会话关 pane。entry 转 stopped（可唤醒）。对已停会话再执行 = 除名（不再列出、不可唤醒）。pi 会话文件始终保留 |
| `/zpi` `/zpi tidy` | 状态一览 / 手动整理：堆叠各 tab 里的 zpi pane；只重命名全是 zpi pane 的 tab；**不关 tab**（会话和用户、zcc 共用，没有 zpi pane 的 tab 是别人的；zpi 开的 tab 随最后一个 pane 退出自动关） |

另有 CLI **`pibg`**（`~/.local/bin/pibg`，仓内 `pi/zpi/pibg`，install.sh 安装）：`pibg send <名字> <消息>`（已停即唤醒）/ `attach` / `list` / `stop`——给 CC 会话、cron、裸 shell 用的同一套收发通道，不经过 zpi/zellij。

## 生命周期

- **托管**：`zpi_open` 起 pi 于 detached zellij 会话 `pibg-<sessionId>`（`attach <名字> --create-background -- sh -c 'cd <cwd> && exec … pi …'`，带 `ZELLIJ_CONFIG_DIR=~/.pi/agent/zpi/hostcfg`：无 tab/status bar 的 minimal 布局）；消息走 argv——新进程还没有编辑器可注入，argv 不会和 TUI 启动赛跑；建完 `hide-floating-panes`（否则 attach 的查看端焦点落在 About 浮动 pane 上、按键被吞——实测踩过）
- **查看端**：嵌套 attach 的 zellij pane（`ZELLIJ=0 ZELLIJ_CONFIG_DIR=<hostcfg> zellij attach pibg-<sid>`，`zellij run -c --close-on-exit` 放置）；hostcfg 的 `keybinds clear-defaults` 让全部按键穿透给 pi（Ctrl+P 切模型实测穿透；`Ctrl q` = detach，或直接关 pane）；关 pane / 关 tab / 关整个你的 zellij 会话都只是断开查看，后台会话照跑；任意终端都能 attach 接手
- **正常收尾**：子会话完成任务后用 `zpi_send(target="parent")` 回报派生它的会话（spawn 时任务尾部自动追加这个约定）；输出写进任务指定的文件，消息里引用路径。**没有 done 工具**——回报后自然闲置，交给超时停止
- **消息**：运行中投递 = `zj -s pibg-<sid> action write-chars`（智能中断：心跳显示无工具在执行则先 Escape 打断当前轮、消息立即生效；有工具在执行则不中断、steering 等本轮安全落地——心跳事件 `agent_start` / `agent_end` / `tool_execution_start` / `tool_call` / `tool_result` / `tool_execution_end` 写入 `~/.pi/agent/zpi/hb/`，内容为最近事件名）；CC 会话 / shell 走 `pibg send`（同一传输与同一套规则）
- 超过 `idleTimeoutMinutes`（默认 60 分钟）无活动 → watchdog 杀托管会话停进程，entry 转 stopped（keep- 前缀豁免；**查看端 pane 还在就不算闲置**——zellij 0.45.1 的 list-sessions 不暴露 attach 状态，用查看端 pane 存在当代理，zellij 外直连的 attach 探不到）。idle 判定信号：心跳文件 mtime + 最近投递时间；pi 退出后托管会话残留为 `(EXITED)`，存活判定排除之、停止时顺手 kill 清掉
- **会话永存、进程易失**：托管会话没了 / 被停，entry 不删而转 **stopped**（记 sessionId/cwd/name/task，心跳删除）；stopped 保留 `stoppedRetentionDays`（默认 14 天，keep- 豁免）后自动除名
- **唤醒**：`zpi_send` / `pibg send` 投到 stopped 会话 → 重建托管会话（同 session id + cwd），消息作为续跑首个提示送达，无查看端（attach 按需）
- 旧版 pane 托管的存量 entry（无 `host` 字段）行为不变：pane 在则照旧按键注入，pane 消失即转 stopped、唤醒后升级为 bg 托管；跑着旧版 zpi 的会话会把新 entry 误标 closed，新版 watchdog 每轮对账自愈（托管会话还活着就复活该 entry）——**上线时把常驻的 pi 会话 /reload 一遍最稳**
- watchdog 只在顶层交互会话（非 zpi 子会话、tui 模式）里运行；registry 全局共享，
  顶层的 watchdog 照看所有后代（子、孙……）。没有顶层会话存活时暂停回收，后台会话照常跑

## 管理域与边界

- **手动动作（open/send/close/tidy）覆盖管理域（config 的 zellijSession）里所有 pi 会话**，不管谁生的
- **自动动作（idle watchdog 停止）只碰 zpi 亲生会话**（registry 在案的）；手动会话永远不自动收，归用户管
- 手动会话两种形态都识别：shell 里开 `pi`（标题 "π - 名字 - 目录"）和 `zellij run -- pi ...` 直启（标题即命令行）

## 嵌套

- 每个 zpi 子会话可以再 `zpi_open` 孙会话、`zpi_close` 任意会话——权限对称
- 防失控：环境变量 `ZPI_DEPTH` 逐层 +1，达到 `maxDepth`（默认 3）后拒绝再开；设 0 不限

## 配置 `~/.pi/agent/zpi/config.json`

```json
{
  "zellijSession": "pi-agents",
  "maxPanesPerTab": 8,
  "idleTimeoutMinutes": 60,
  "checkIntervalMinutes": 5,
  "keepPrefix": "keep-",
  "maxDepth": 3,
  "stoppedRetentionDays": 14
}
```

## 已知的 zellij 0.45.1 坑（代码已防御）

- CLI 失败也返回退出码 0，且可能打印不存在的 pane id → 所有变更后用 `list-panes` 复核
- `run --no-focus` 在环境里的会话名和 `-s` 不一致、或 `ZELLIJ_PANE_ID` 指向已关掉的 pane 时静默失败（退出码 0、打印一个不存在的 pane id）→ 定向切时把 `ZELLIJ=0` / `ZELLIJ_SESSION_NAME` / `ZELLIJ_PANE_ID` 都设成目标会话和目标 pane，切完用 `list-panes` 确认报出的 pane 真出现了，没出现就退回 `run --tab-id`
- `run --tab-id` 只会切该 tab 的活动 pane（无视 `ZELLIJ_PANE_ID`），不带方向时切最大的 pane，排不成网格 → 定向切用不带 `--tab-id` 的 `run --no-focus --direction`
- 不带 `--no-focus` 的 `new-tab` 会把已 attach 的客户端切到新 tab → 开新 tab 一律 `--no-focus`
- 没有客户端 attach 的会话里，新 tab 尺寸只有 1×1，往里加的 pane 会被直接丢掉（命令照样报成功）→ 靠 `list-panes` 复核兜住、报错；测试要先挂一个有尺寸的客户端
- `toggle-fullscreen` 只对客户端正在看的 tab 生效；单 pane 的 tab 全屏是空操作
- `write-chars` 不带 `-p` 会写进焦点 pane（新会话里是浮动的 About 面板）→ 一律显式 pane id
- 新 zellij 会话自带浮动欢迎面板 → 创建后 `hide-floating-panes`

## 其他注意

- 消息按"单行按键注入"实现：换行会被折叠为 `⏎`，长内容请写文件后在消息里引用路径
- 注入会写进目标编辑器当前内容：如果父会话编辑器里有未发送的半截草稿，回报消息会和它拼在一起提交（上面 "j[zpi完成]…" 就是这个现象）——等待回报时别留草稿
- 放 pane 跨进程串行：`placePane` 整段（列 pane → 选 tab → run → 等 pane 出现）持 `~/.pi/agent/zpi/place.lock` 的 flock，zcc 和其他按同一规则放 pane 的工具共用这把锁。不加锁时一个 pi 并行开多个子代理，每个都读到同一份 pane 列表、一起挤进同一个 tab（实测 5 + 10 = 15），zellij 报回的 pane id 还会串（同一子代理起两份、另一个没起来却报成功）
- 多个编排会话共用 registry，atomic write 防损坏；watchdog 可能并发，重复关闭会被复核拦下
- zellij 会话被 kill 后 pane id 全变：registry 在每次 watchdog tick 时对账自愈；
  子 pi 会话用固定 `--session-id`，随时可恢复
- 用户在终端手动开的 pi 无法"搬进" pi-agents（进程不能迁移 tty）；
  要让新会话出生即在 pane 里，请通过任意运行中的 pi 调 `zpi_open`
