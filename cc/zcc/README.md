# zcc — 新开 / 续起的 Claude Code 后台会话自动进 zellij pane

新会话自动开 pane、每 tab 上限 8、满了往后开新 tab。auto-pane 规则承自 pi 侧的 zpi（2026-12-18 已删，git 历史可考）。
CC 没有 pi 那样的扩展钩子能接管「开会话」这一步，所以做成一个常驻 watcher：盯 `~/.claude/jobs/`，
一出现新的后台会话（`claude --bg …`、各种脚本 / 别的会话起的），或已有的会话被续起（`claude respawn`、停掉后又被拉起），
就在 zellij 会话里开一个 pane 跑 `claude attach <job>`。

## 行为

| 情况 | 做法 |
|---|---|
| 新后台会话 | 在 `zellijSession`（默认 `main`）里开 pane 跑 `claude attach <job>`，pane 用 close-on-exit |
| 已有会话续起 | 同上。判据是 `~/.claude/daemon/roster.json` 里这个任务的活 worker 进程是新的（从没有到有，或 pid 变了）：`claude respawn`、停掉（`claude stop` / supervisor 闲置停）后又被拉起都算。用户自己在 shell pane 里 `claude attach <id>` 拉起的，这个 pane 的前台命令就是 attach，按下一行跳过。watcher 启动时在跑的 worker 是基线，不回头补；只补启动前 2 分钟内起来的 |
| 往哪个 tab | 按位置找第一个「终端 pane 数 < `maxPanesPerTab`」的 tab：该 tab 的**所有**终端 pane 都算，平铺和浮动、不管谁开的（手动、zcc）；插件 pane 和被 in-place 替换而隐藏的 pane 不算。都满了开新 tab `cc-N`。规则承自 zpi（已删） |
| 有全屏 pane 的 tab | 当作已满、不往里塞：往 tab 里加 pane 会取消它的全屏 |
| tab 里放哪 | 按 2 行 × 4 列的网格切（`grid_split`，满 8 个 = 2×4）：选面积最大的平铺 pane（并列取上、再取左），按格子数算，宽 ≥ 高的 2 倍就往右切，否则跨两行就往下切。顺序 1 → 左右 2 个 → 2×2 → 上排到 4 → 下排到 4；关掉一个后它的空间并给邻居，下一个就切这个邻居，网格复原。规则承自 zpi 的 `gridSplit`（zpi 已删，git 历史） |
| 焦点 | 不抢：定向切用 `run --no-focus --direction`，`new-tab --no-focus`、兜底的 `run --tab-id` 也都不动任何客户端的焦点 |
| 用户在 agents view 里自己新建的会话 | 跳过（roster 里 `dispatch.source` 为 `spare`，用户正看着它） |
| 被 `close` 关过 pane 的 | 跳过，直到手动 `open`（见下面「按需关 pane」） |
| 已经有 pane 在显示它 | 跳过：有 `claude attach <它>` 的 pane，或 pane 标题（去掉开头状态字形）就是它的名字（agents view 正看着它）。zcc 登记过、但 pane 已经没了的（会话停了 attach 退出），当场核对后作废，不等下一轮回收 |
| 会话停了 / 结束了 | `claude attach` 自己退出，pane 随之关掉 |
| 按需关 pane（`close`） | 只在被叫时做：关掉所有 zellij 会话里正显示这个会话的 pane —— 前台是 `claude attach <它>` 的（谁开的都算），和标题就是它名字的 agents view（`claude agents`）。前台直接跑着它的 `claude`（不是后台会话）不关、只报出来：关了会话就没了。会话本身不动，照常在后台跑。记下这个会话（`~/.claude/zcc/closed.json`，7 天过期）：之后它被 respawn / 叫醒也不再补开 pane，直到手动 `zcc.py open <它>` |
| attach pane 的标题卡在命令行 | 每 10 秒查一次 `zellijSession`：前台是裸 `claude attach <id>`、标题仍等于这条命令行的 pane（典型是 zellij 会话从复活缓存恢复：缓存里存的是 `exec` 之后的命令，开头那步发标题没了，Claude 又只在状态变化时才发标题），清掉 pane 名并往这个 attach 进程的终端补写 `✳ <会话名>` 标题，状态插件随即接管。每个 pane（按 attach 进程）只试一次；谁开的 pane 都管；不受 `enabled` 影响，`healTitles: false` 关掉 |
| 闲置回收 | 只回收 zcc 开的 pane：会话状态 idle 且没有客户端正看着这个 pane，连续超过 `idleTimeoutMinutes`（默认 60）就关 pane。名字以 `keepPrefix`（`keep-`）开头的不回收 |

- 关 pane 只是断开查看端，**会话本身不动**：之后 Claude Code 自己的 supervisor 会把没人 attach 的闲置会话停掉（约 1 小时），对话保留，`claude attach <id>` 随时接回。
  反过来也要知道：attach 着的会话不会被 supervisor 停，这正是要回收 pane 的原因。
- 标题：pane 命令先发一个 `✳ <会话名>` 的终端标题再 exec `claude attach`，并把 zellij 钉在命令 pane 上的命令行标题清掉——
  这样 zellij-claude-status（本仓 `zellij-claude-status/`）一类按标题认会话的插件能直接认出来（Claude 只在状态变化时才设标题，attach 到已经 idle 的会话不会马上有）。
- watcher 不管手动开的 pane，不管别的 zellij 会话，不会新建 zellij 会话（目标会话没在跑就跳过并记日志）；只有手动 `close` 会去别的 zellij 会话里关显示这个会话的 pane。

## 命令

```bash
python3 cc/zcc/zcc.py status          # watcher 在不在跑、配置、zcc 开着的 pane 及各自闲置多久
python3 cc/zcc/zcc.py open <id|名字>   # 立刻给某个会话开 pane（--force 跳过来源 / 名字 / 已显示的检查）
python3 cc/zcc/zcc.py open <id|名字> --tab here|<tab id>  # 开到指定 tab（here = 客户端正看着的 tab），满了也放；zcc 先前给它开在别的 tab 的 pane 关掉（= 挪过来）
python3 cc/zcc/zcc.py close [<id|名字>] [--dry-run]  # 关掉显示某会话的 pane，会话照常在后台跑；不给参数 = 当前后台会话自己（$CLAUDE_JOB_DIR）
python3 cc/zcc/zcc.py reap            # 立刻跑一轮闲置回收
python3 cc/zcc/zcc.py heal [--dry-run] # 立刻修一轮标题卡在命令行的 attach pane（watcher 每 10 秒自动做）
python3 cc/zcc/zcc.py watch           # watcher 本体（单例，cron 保活，一般不手动跑）
```

## 安装与运行

`install.sh` 做两件事：`~/.claude/zcc/config.json` 不存在时从 `config.template.json` 写入；crontab 加一行每分钟拉起 watcher：

```cron
* * * * * /usr/bin/python3 -I <本仓>/cc/zcc/zcc.py watch >> ~/.claude/zcc/cron.log 2>&1
```

- watcher 用 `~/.claude/zcc/watch.lock` 的 flock 做单例，cron 每分钟那次发现锁被占就直接退出；机器重启后一分钟内自动起来。
- **改 `zcc.py` 即上线**：watcher 每轮检查自身文件的 mtime，变了就退出、由 cron 拉起新版本（最多一分钟）。
- 停用：配置里 `"enabled": false`（watcher 照跑但什么都不做），或删掉 crontab 那行再 `kill $(cat ~/.claude/zcc/watch.lock)`。
- 运行时状态都在仓外：`~/.claude/zcc/`（`config.json`、`registry.json` = zcc 开过的 pane、`zcc.log`、`cron.log`、`watch.lock`）。
  `ZCC_HOME=<目录>` 可以换一套状态目录（测试用）。

## 配置 `~/.claude/zcc/config.json`

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 自动开 pane / 闲置回收的总开关 |
| `healTitles` | `true` | 修标题卡在命令行的 attach pane（和 `enabled` 无关） |
| `zellijSession` | `main` | 往哪个 zellij 会话开 pane |
| `maxPanesPerTab` | 8 | 每个 tab 终端 pane 上限（平铺 + 浮动，含别人开的） |
| `tabNamePrefix` | `cc-` | 新 tab 名 = 前缀 + 序号 |
| `idleTimeoutMinutes` | 60 | 闲置多久关 pane；0 = 不回收 |
| `keepPrefix` | `keep-` | 会话名以它开头的不回收 |
| `skipSources` | `["spare"]` | roster `dispatch.source` 在列表里的不开（`spare` = agents view 里新建；命令行 `claude --bg` 是 `shell`） |
| `skipNamePattern` | `""` | 会话名匹配这个正则的不开（例如不想看的定时任务） |
| `pollSeconds` / `reapIntervalSeconds` / `graceSeconds` | 2 / 60 / 3 | 扫描间隔 / 回收间隔 / 新会话出现或续起后先等几秒再判断「是否已显示」 |

## 依据（zellij 0.45.1、Claude Code 2.1.332 上实测）

- pane 里的命令拿的是 zellij **server** 的环境，不继承调用方；`run --tab-id` 往任意 tab、`new-tab --no-focus` 都不动客户端焦点，不带 `--no-focus` 的 `new-tab` 会把客户端切过去。
- 不带方向的 `run`，zellij 切该 tab 里最大的 pane，且本配置关了 `auto_layout`：空 tab（280×71）连放 8 个得到 4 个 140×18 + 4 个 70×35，加上关 pane 后的残留，会退化成一整行细条（2026-12-07 出现过 15/25/10/220/10 列宽的一行）。
- 指定切哪个 pane：带 `--tab-id` 时 zellij 切该 tab 的活动 pane、无视 `ZELLIJ_PANE_ID`；不带 `--tab-id`、环境设 `ZELLIJ=0`、`ZELLIJ_SESSION_NAME=<会话>`、`ZELLIJ_PANE_ID=<目标>` 再 `run --no-focus --direction right|down`，就精确切开目标 pane（在哪个 tab 都行），不动焦点。`--near-current-pane` 不能和 `--tab-id` 同用。
- 上面这条在目标 pane 已关掉（或环境里的会话名和 `-s` 不一致）时静默失败：退出码 0、照样打印一个 `terminal_<id>`（还白耗一个 id），pane 不出现 → 定向切后用 `list-panes` 确认报出的 pane 在该 tab，3 秒内没出现就退回 `run --tab-id`。
- 不指定目标 pane 开的命令 pane（`run --tab-id`、不带 `ZELLIJ_PANE_ID` 的 `run`、`new-tab -- <cmd>`）会把整条命令行存成 pane 的**名字**（`tab/mod.rs` 的 `new_tiled_pane`），
  名字压过程序发的 OSC 标题，`rename-pane -p <id> ""` 后才显示程序自己设的终端标题；定向切出来的 pane（`run --direction` + `ZELLIJ_PANE_ID`）不钉，标题直接生效。
  zcc 开完一律 `rename-pane ""`。**别手写 `zellij run` 开 attach pane**：要放进指定 tab 用 `open --tab`。2026-12-11 有会话照抄 `attach_cmd` 用 `run --tab-id` 开 pane、漏了这一步，
  pane 名一直是整条 `/bin/sh -c printf …` 命令行，状态插件认不出（隔离会话实测：`--tab-id` 两组都钉住、晚 1 秒再发 OSC 也一样，定向切的一组不钉，清名字后两组都显示 OSC 标题）。
- zellij 会话从复活缓存恢复时，按缓存里的命令重开 pane：zcc 开的 attach pane 变成裸 `claude attach <id>`（`/bin/sh -c printf …` 那层已经 `exec` 掉了），
  没被插件改过名的 pane 名字为空，标题退回命令行（`current_title`：没名字、终端也没收到过标题时用初始标题 = 命令行），此时 `rename-pane ""` 不起作用。
  往 attach 进程的终端（`/proc/<pid>/fd/1` 指向的 `/dev/pts/N`）写一个 OSC 0 标题即可，和程序自己发的等价（2026-12-18 实测：三个 pane 恢复成 `✳ <名字>`，插件一秒内换成 `✋ <名字>`）。
- zellij CLI 退出码和打印的 pane id 不可靠，所以每次变更后都用 `list-panes` 复核。
- 往有全屏 pane 的 tab 加 pane 会取消全屏；`toggle-fullscreen -p` 能恢复但会经过两次重排。
- 新后台会话在 `~/.claude/jobs/<短 id>/` 建目录；续起（respawn / 唤醒）不建新目录，只是 `~/.claude/daemon/roster.json` 的 `workers.<短 id>` 换成新的 `pid`（会话停掉时这一项被删掉）；
  `workers.<短 id>.dispatch.source` 区分来源（`claude respawn` 续起的是 `fleet`）；
  `claude stop` 和 `claude respawn` 都会让连着的 `claude attach` 退出（respawn 时 pane 先关、再由 zcc 按「续起」开一个新的，Claude Code 2.1.335 实测）；
  `~/.claude/sessions/<pid>.json` 有 `jobId`、`status`（busy / shell / idle …）和 `statusUpdatedAt`。这些是 CC 的内部文件，升级后格式可能变，失效时看 `zcc.log`。
