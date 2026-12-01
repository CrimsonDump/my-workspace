# state/ —— 运行时状态（数据文件不进 git）

- `muted.json`：被收起（👌）的会话（JSON 数组，元素是 claude_panes.py 输出里的 key：`session:<sessionId>`）。
  `probe/mute.py` 写（插件里绑在 Alt q）；`probe/claude_panes.py` 每个周期读，会话跑起来时把它删掉。删掉文件 = 全部取消收起。
- `hidden.json`：被隐藏的会话（同样的 key 数组；11-06 起）。只有 `probe/mute.py toggle-hidden` 写（Alt Shift q），不会自动删；删掉文件 = 全部取消隐藏。
- `muted.json.lock` / `hidden.json.lock`：读改写对应文件时加的锁（空文件）。
