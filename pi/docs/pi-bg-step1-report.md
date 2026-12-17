# pi-bg 施工第 1 步报告（bg-broker + registry 接线 + pibg 切 socket）

会话：pi-bg 施工第 1 步（本报告由该会话产出，2026-12-16 晚）
设计依据：`pi/docs/pi-bg-design.md`（含 2026-12-16 命名决定与「四项修订」，
本步已按修订落实：无 keepPrefix、任务文本原样投递不追加回报话术、
对账/idle 归 pi-bgd 的 `reconcile_registry()` 核心已就位）

## 改了哪些文件

| 文件 | 动作 | 说明 |
|---|---|---|
| `pi/extensions/pi-bg/bg_broker.py` | 新建 774 行 | bg-broker 本体 + 共享模块（registry/config/probe/kill/reconcile 全在这，pibg 与将来 pi-bgd、扩展都 import 它） |
| `pi/extensions/pi-bg/README.md` | 新建 | 包文档：架构、协议、字段、语义、安装状态、测试证据 |
| `pi/zpi/pibg` | 原地重写 479 行 | 骨架保留（send/list/stop/new/attach 五个子命令不变），传输层 zellij → socket |
| `.gitignore` | 加一行 `__pycache__/` | python import 会生成 pycache，别进公开仓 |

**未动**（约束遵守）：根 `README.md`、`pi/docs/auto-mem-design.md`、
`pi/docs/xbj-compact-plan.md`、`pi/extensions/zpi/index.ts`、
`pi/extensions/zpi/README.md`、`pi/zpi/config.template.json`、`install.sh`、
`pi/zpi/pi-wrapper`、`~/.local/bin/pibg`（旧 zellij 版仍装机，见未决问题 1）。

## 实现要点（文件:行号）

`bg_broker.py`：
- 共享层：`broker_dir/registry_path/config_path`（58-68，全走
  `PI_BG_BROKER_DIR`，默认 `~/.pi/agent/bg`）、`DEFAULT_CONFIG`（70，**无
  keepPrefix**：idleTimeoutMinutes 60 / maxDepth 3 / stoppedRetentionDays 14）、
  `find_entry`（118，live 优先 → sid 精确 → name 精确 → name 前缀）、
  `update_entry`（135，读-合并-写，None 删键，防 broker 的 lastActivity 刷写
  覆盖并发的 stop）、`spawn_broker`（163，`start_new_session=True` setsid 脱离，
  stdio → 日志文件）
- 中央协调器核心（修订 4，pi-bgd 第 4 步直接复用）：`probe_socket`（212）、
  `kill_broker`（260，SIGTERM 进程组 + 10s 后 SIGKILL；杀前验
  `/proc/<pid>/cmdline` 防 pid 复用误杀）、`reconcile_registry`（284：过期
  退役 / 死 socket 翻转 stopped / idle 停止，对所有会话一致）
- broker：selectors 单线程事件循环（`loop` 448），命令直通 pi stdin
  （`read_client` 627 逐行 verbatim）、事件广播全部客户端（`broadcast` 652，
  10MB 背压上限踢慢客户端）、断信号优雅收尾（`cleanup` 703）
- bg-first 竞态修复：pi 应答首 prompt 通常早于任何客户端连上（实测
  ~1s vs pibg 连接 +0.2~1s），广播会丢——broker 把应答 ack 写进 registry
  `firstPromptAck`（`note_first_prompt_ack` 594），pibg 轮询 registry 拿确认

`pibg`：
- `SockClient`（65，LF 分帧 + id 关联，遵守 rpc.md 不用 readline 的
  U+2028 坑）、`deliver`（341，get_state 查状态 → 空闲发 prompt / 流式发
  steer，prompt 撞上流式自动降级 steer）
- `cmd_new`（218）：entry 先落盘再 spawn broker；首 prompt ack 轮询确认；
  失败路径杀 broker 不留孤儿；任务文本**原样**投递（修订 3），registry 只记
  `parentSid`
- `cmd_send`（361）：探活 → live 投递 / stopped 唤醒（同 sid 重开，消息作
  首个 prompt）；`cmd_stop`（415）：killpg → stopped，对已停条目再 stop =
  除名；`cmd_attach`（446）：打印「待第 3 步实现」+ socket 路径

registry entry 字段变化（相对 zpi）：**删** paneId/tabId/host；**增**
socket / parentSid / brokerPid / clients / sessionDir / firstPromptAck。

## 测试证据

干跑（fake pi，0 模型调用，`/tmp/pibg-dry/run-test.sh`）：
- new→ack、双客户端广播、list、stop、send 唤醒（同 sid）、二次 stop 除名、
  15 天退役，全过
- reconcile：死 socket 自愈（live 条目 + 死 socket → `broker unreachable
  (socket dead)`，假 pid 不误杀）；idle-stop（lastActivity 改 2h 前 →
  `idle > 60m (stopped, wakeable)`）；pi 被 kill -9 → entry 自动
  `pi exited (code -9)`、broker 随之退出、socket 清理

真跑（真 pi + 真 模型服务，3 次「只回复两个字」调用，`/tmp/pibg-real-160807/`）：
- `pibg new` → 首个 prompt ack（started），回复「收到」落隔离会话文件
  `sessions/2026-12-16T08-08-08-142Z_pibg-1216160807-real-a.jsonl`
- `/proc/<pi>/environ` 实证注入：PI_BG=0、PI_BG_SESSION_ID、PI_BG_DEPTH=1、
  PI_BG_BROKER_DIR（pi 会把进程标题改写为 "pi"，pgrep -f 匹配不到参数，
  得用 ps --ppid / environ——踩坑已记 README）
- 双客户端广播：被动监听者与 pibg send 同时在线，两者都收到完整事件流
  （response/get_state、response/prompt、agent_start、turn_start、
  message_start/update/end ×2、turn_end、agent_end、agent_settled）
- stop → broker+pi 进程、socket 全清，entry `stopped via pibg stop`
- send 唤醒 → 同一会话文件继续增长：**收到 → 好的 → 醒好 三轮同文件**
  （9→12 行），换新 broker 进程（756870→908484），wakedAt 落盘
- 隔离边界：真实 `~/.pi/agent/bg` 全程不存在；真实 zpi registry（633 条）未动

## 未决问题

1. **install.sh 仍指向 `pi/zpi/pibg` 且装的是 zellij 版语义已变的文件**：
   仓库里的 pibg 已是 socket 版，用户此刻跑 install.sh 会把 socket 版装进
   `~/.local/bin/pibg`，而 `pi` wrapper（`pi/zpi/pi-wrapper`）还靠旧 pibg
   托管交互会话 → wrapper 半路挂。建议第 2 步改 wrapper/扩展时一并处理
   （我在包 README「安装状态」里写明了这个坑）。
2. **包目录仍叫 `pi/extensions/pi-bg`**：命名决定是 better-pi-sessions，
   设计文档写明第 2 步统一改名（含 PI_BG_* env 与 `~/.pi/agent/bg` 默认路径
   是否随改，需拍板）。
3. `pibg send` 对 live 会话是投递即返回（与 zpi_send 一致）；CC 侧若要
   「等回复」，第 2 步 send_msg 可加等待选项（协议上 get_last_assistant_text
   / agent_settled 都够用）。
4. registry 并发写是读-合并-写：极端并发下可能丢一次 lastActivity 刷新
   （无害，broker 5 秒节流重写）；pibg list 的 reconcile 用整表回写，与
   broker 并发时同理。pi-bgd 单点化后可加 flock 消除。
