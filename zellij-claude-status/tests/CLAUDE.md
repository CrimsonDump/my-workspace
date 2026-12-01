# tests/ —— 端到端测试

- `e2e.py`：在隔离的 zellij 会话里加载插件，用假注册表和假 job（state.json，只有名字和 sessionId）驱动，经 `claude-status-dump` pipe 读出 zellij 实际显示的 tab 名和 pane 标题来核对。
  隔离：`ZELLIJ_SOCKET_DIR`（`--sockdir`，要短）、`XDG_CACHE_HOME`（权限缓存）、收起 / 隐藏列表都在测试目录里，`zellij ls` 看不到测试会话；
  测试会话的配置和 `install.py` 写的一样（Alt q / Alt Shift q 绑定）；
  设了终端标题之后先等插件 dump 里出现新标题再写注册表（`wait_titles`；写死 sleep 1 在开发机忙的时候不够，11-09）；
  pane 里跑 `sh -c '...; sleep'` 冒充 claude 进程，名字以 v 开头的 pane 循环设终端标题冒充 agents view，不调模型。
  场景 1：🔄 在跑 / ✋ 举手（只剩后台命令在跑（shell）算举手、viewer 自己的 status 不算、等权限批准算举手）、名字取标题、
  Alt q 收起成 👌 / 恢复（往 zellij 客户端的终端写 `ESC q`，走真正的快捷键）、在跑时按 Alt q 不生效、收起的会话跑起来自动取消、shell 的会话收起后保持到被唤醒、
  Alt Shift q 隐藏（往客户端写 `ESC Q`；只显示名字、不计数、跑起来不取消、再按恢复）、
  藏着一个浮动 pane（里面也是举手的会话）时 Alt q 只作用于平铺层的焦点 pane（连按 4 次；11-18 起，旧版这里会切到浮动 pane 的会话；浮动 pane 靠 `default_shell "sh"` + `write-chars` 起，`new-pane -- 命令` 开的 pane 以命令行为名、终端标题盖不过去）、
  有没有焦点举手都只显示「✋ 名字」（11-11 撤掉红点）、
  用 CLI pipe 收起 bg 会话（key 是 job 的 sessionId）、agents view pane 失焦改名 / 聚焦还原 / 回列表页不改、
  agents view 里看的会话在别的 pane 前台跑着时跟着它的状态、
  关掉第一个 tab 后改名不串、新开 tab、claude 退出后还原 pane 名、用户改 tab 名后保留、
  没命名的单 pane tab（0.45 默认边框样式下报的是 pane 标题）不加后缀、停用后全部还原且插件卸掉自己；
  场景 2：插件加载前会话里就关过 tab —— 按 `tab_id` 改名，tab 名照样改对（0.43 时这里只能发现 index 对不上、停用 tab 改名）；
  场景 3：关过 tab 后重新加载 —— 接着改名、旧实例卸掉只剩一个、不留浮动 pane。
  10-28 起跑在 zellij 0.45.1 上（全部通过）；测试 server 的 socket 在 `--sockdir/<版本目录>/<会话名>`，0.45 的版本目录叫 `contract_version_1`。
  一轮约 60 秒。结束时只杀自己 socket 目录下的测试 server。
