# plugin/ —— zellij 后台插件（Rust → wasm32-wasip1）

依赖钉死 `zellij-tile = 0.45.1`，和本机 zellij 版本一致（插件与宿主的 protobuf 接口按版本走，升级 zellij 要跟着升）。
10-28 本机 zellij 从 0.43.1 升到 0.45.1：按 0.43.1 编的插件在 0.45 里还能加载，但 tab 名停在第一次改的样子不再更新，当天随之升级（见 `docs/design.md` 第 4 节）。

- `Cargo.toml`：依赖与 feature。`debug-log` feature 会把每条 tab 事件也打进 zellij 日志
  （`/tmp/zellij-<uid>/zellij-log/zellij.log`，行首 `zcs:`），平时不开。
- [`src/`](src/CLAUDE.md)：源码。`lib.rs` 是纯逻辑和单测 —— 状态（🔄 在跑 / ✋ 举手 / 👌 收起）、pane 标题与 tab 后缀、
  pane 名的管理（`Titles`：名字取自原始终端标题，`name_in_title`；普通交互会话用自己的进程，viewer / agents view 按名字找 job）、
  tab 原名与本插件改名回声的区分（`TabNames::observe`，按 `tab_id` 记）、0.45 单 pane 自动 tab 名的识别（`is_single_pane_title`）；
  `main.rs` 是插件本体 —— 收事件、定时调探测脚本、改 pane 名 / tab 名；pipe 命令 `claude-status-dump`（打印状态；`viewed` = 插件认定的焦点 pane，只取 zellij 当前可见那一层，11-18 起）、
  `claude-status-stop`（还原名字并卸掉自己）、`claude-status-mute`（收起 / 取消收起有焦点 pane 上的会话，Alt q 发的就是它）；被开成 pane 时 `hide_self()`；tab 用 `rename_tab_with_id` 改名；没收到 ModeUpdate（拿不到会话名）时把 zellij server 的 pid 交给探测脚本。

插件配置（写在 `config.kdl` 的 `load_plugins` 里，或 `zellij pipe -c` 的 `k=v,k=v`）：

| 键 | 默认 | 说明 |
|---|---|---|
| `probe` | 必填 | `probe/claude_panes.py` 的绝对路径 |
| `python` | `/usr/bin/python3` | |
| `sessions_dir` | `~/.claude/sessions` | 测试时换成假注册表 |
| `jobs_dir` | `~/.claude/jobs` | 测试时换成假 job（只读名字和 sessionId） |
| `muted_file` | `state/muted.json` | 收起列表，同时传给探测脚本和 mute.py |
| `mute` | 和 `probe` 同目录的 `mute.py` | |
| `interval` | `1` | 探测周期（秒）。改名也按这个周期做，事件里不改名（原因见 `docs/design.md`「限速」） |

权限：ReadApplicationState、ChangeApplicationState、RunCommands、ReadCliPipes。后台插件弹不出授权框，
要预先写进 zellij 的权限缓存（`scripts/CLAUDE.md`）。
