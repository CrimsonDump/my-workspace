# probe/ —— 探测脚本

- `claude_panes.py`：`(--session <zellij 会话名> | --zellij-pid <server pid>) [--sessions-dir <目录>] [--jobs-dir <目录>] [--muted-file <文件>] [--hidden-file <文件>]`，输出一行 JSON
  （`--zellij-pid`：从 zellij server 的命令行取会话名，插件拿不到会话名时用，10-28 加）：
  `{"panes": {"<pane id>": {"state", "name", "key", "viewer", "muted", "hidden"}}, "jobs": {"<job 名>": {...}}}`。
  `state` 只有 working（进程 busy）和 blocked（其余，举手；只剩后台命令在跑的 shell 也算，11-06 起）；`key` 是 `session:<sessionId>`；`viewer` = 这个 pane 的进程挂着 bg 会话；
  `muted` = 在 `state/muted.json` 里（Alt q 收起）。看到 working 的会话还在收起列表里就把它删掉（加锁写回）。
  `hidden` = 在 `state/hidden.json` 里（Alt Shift q 隐藏，11-06 起）；只读不删，不自动取消。
  只依赖标准库；为了每秒跑一次不贵，只导入 json/os/sys（不用 argparse）。实测每次约 66 ms CPU，其中 Python 启动约 21 ms（2026-10-26，开发机）。
  状态和 pane 对应规则写在文件头注释里，依据见 `docs/design.md`。
- `mute.py`：`[--muted-file <文件>] [--hidden-file <文件>] (toggle | toggle-hidden) <key>`：`toggle` 把会话加进 / 移出收起列表（Alt q），
  `toggle-hidden` 加进 / 移出隐藏列表（Alt Shift q）；和 `claude_panes.py` 共用加锁的读改写（`update_keys`）。插件收到快捷键时调它。
