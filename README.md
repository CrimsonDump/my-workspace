# my-workspace

个人工作区配置，`./install.sh` 一键装：

- **pi/** —— [pi coding agent](https://github.com/earendil-works/pi-coding-agent) 的扩展、技能、搜索工具配置
- **zellij/** —— zellij 终端复用器配置
- **zellij-claude-status/** —— zellij 插件（Rust → wasm）：pane 标题和 tab 名上显示每个 claude 会话在跑还是在等你
- **cc/** —— Claude Code 侧的工具：[`zcc`](./cc/zcc/)，新开的后台会话自动进 zellij pane（自动选 tab、网格切分、闲置回收；auto-pane 规则承自已删的 zpi）

这不是（只是）pi 插件仓：整个仓同时注册为一个 pi package（见 `package.json`，指向 `pi/extensions`、`pi/vendor/pi-web-search-lite`、`pi/skills`），zellij 部分由 install.sh 安装到 `~/.config/zellij/`。

## 安装

```bash
git clone https://github.com/CrimsonDump/my-workspace.git ~/my-workspace
cd ~/my-workspace && ./install.sh
```

install.sh 幂等、可重复运行，做的事：

1. `pi install <本仓绝对路径>` —— extensions + skill-creator + vendor 的 pi-web-search-lite 注册为本地 package。本地 package 从仓库路径直接加载、不拷贝，改完代码 `/reload` 即生效。
2. pi-web-search-lite（已 vendor 进本仓，见下）：若有旧的 `npm:pi-web-search-lite` 安装则自动移除（避免重复注册工具）；`npm install` 装 undici；写入 / 对齐配置。
3. xbj-session（后台 pi 会话，socket 版）：`~/.pi/agent/xbj-session/config.json` 不存在时写入模板（idle 超时 / maxDepth / stopped 保留期；已存在不动）；`pibg` 软链到 `~/.local/bin/pibg`（改仓内代码即时生效）；`pi` wrapper 装到 PATH 上当前生效的 `pi` 启动器位置（旧布局 `~/.local/bin/pi` 或系统级安装的 `/usr/local/bin/pi`；原启动器首装备份为同目录 `pi.fg-legacy`；node 与 pi 包路径由 wrapper 运行时解析：`XBJ_SESSION_NODE` / `XBJ_SESSION_PI_SDK` / `XBJ_SESSION_PI_CLI` 可覆盖，兼容 `~/.local/pi-node` 与全局 npm 两种布局；~/.local/bin/pi 保持兼容软链并保留旧 IPv4 优先启动套壳的 `NODE_OPTIONS`，`XBJ_SESSION_NO_IPV4=1` 可关）；wrapper 与 pibg 必须同为 socket 版（zpi/zellij 托管版已退役）；`pi-bgd` 中央协调器加 crontab 保活行（每分钟拉起，flock 单例，幂等不重复加）。裸交互 `pi` 与交互续会话 `pi -c` / `pi --session-id X` / `pi -r`（纯形状）默认后台托管（spawn / adopt / 唤醒 + attach，退出即走、会话照跑，绝不双开；`pi -r` 用自家选择器列 cwd 会话 + 托管三态，选中经 ensure_hosted 进托管）；`XBJ_SESSION=0` 前台直跑。
4. pi 键位与全局指令：`~/.pi/agent/keybindings.json`、`~/.pi/agent/AGENTS.md`、`~/.pi/agent/SYSTEM.md` 分别软链到本仓 `pi/keybindings.json`、`pi/AGENTS.md`、`pi/SYSTEM.md`（已有实体文件不动）。`pi/AGENTS.md` 随本仓公开，只放通用的行为规则；和机器、组织相关的规则写在它第一行指向的 `~/.claude/CLAUDE.md`（不入仓）。`pi/SYSTEM.md` 是自定义系统提示词开头（「你是pi」三行 + 占位符），`xbj-system.ts` 扩展每轮把 `{{readme}}`/`{{sessionFile}}` 填成真值；删软链即回 pi 默认提示词。
5. zellij：已有 `~/.config/zellij/config.kdl` 先备份，再安装本仓版本和 `zellij_se.sh`；若以前装过 claude-status（旧 config.kdl 里有它的标记注释）且本仓有编译产物 `zellij-claude-status/dist/zellij-claude-status.wasm`（不入仓，`scripts/build.sh` 构建），就跑它的 `install.py` 把 Alt q 等注入回来。
6. zcc：`~/.claude/zcc/config.json` 不存在时写入模板；crontab 加一行每分钟保活 watcher（已有则不动）。详见 [`cc/zcc/README.md`](./cc/zcc/README.md)。

装完一般还差一步：编辑 `~/.pi/agent/pi-web-search-lite/config.json`，填 DeepSeek key（或 `export DEEPSEEK_API_KEY`，环境变量优先于文件）、按机器填 proxy。

## pi

### 扩展（pi/extensions）

| 扩展 | 一句话 |
|---|---|
| [`auto-mem.ts`](./pi/extensions/auto-mem.ts) | 跨会话持久记忆：按项目 cwd 分桶的 MEMORY.md 注入 system prompt，`/memory` 开整理会话；设计与运行一周的评估见 [`pi/docs/auto-mem-design.md`](./pi/docs/auto-mem-design.md)。作者本机 2026-12-16 起停用，理由见该文 §12 |
| [`xbj-compact/`](./pi/extensions/xbj-compact/) | 接管上下文压缩（默认关）：像 Claude Code 一样，压缩这一轮就是主对话的下一轮、末尾多一条写 Summary 的消息（接得上服务端前缀缓存），发不成就让 pi 默认压缩写正文；用户原话、接手须知（先重读本会话改过的文档、否决过的不选回去）由程序附上，模型照 [`prompt.md`](./pi/extensions/xbj-compact/prompt.md) 写 Summary；原 `compact-guard` 已并入；改指令只改这个文件，整个文件原样就是发给模型的那条消息，程序不检查内容；这一轮可以读写文件、跑命令（比如先把交接写进文档），跑到模型自己停下；设计与离线回放见 [`pi/docs/xbj-compact-plan.md`](./pi/docs/xbj-compact-plan.md) |
| [`expand-tool-output.ts`](./pi/extensions/expand-tool-output.ts) | TUI 里把截断的工具输出原地展开到全量。开关是全局的（= ctrl+o），启动横幅 [Context]/[Skills]/[Prompts]/[Extensions] 各区块也随之展开成路径树；想收按 ctrl+o，想默认收起须在 settings.json 过滤掉本扩展（代价：工具输出也默认收起） |
| [`xbj-session/`](./pi/extensions/xbj-session/) | 子 pi 会话编排：`open_session` / `send_msg`（可 `waitReply` 等回复）/ `list_session` / `close_session` + CLI `pibg` / `pi-bgd`。后台会话 = detached bg-broker 托管的无头 `pi --mode rpc`（unix socket 收发，与 zellij 无关），裸交互 `pi` 默认走同一托管（attach 完全体 TUI），闲置（无 attach 客户端 + 事件流静默）自动停止、投递即唤醒，会话文件保留可恢复；设计文档 [`pi/docs/xbj-session-design.md`](./pi/docs/xbj-session-design.md)。前身 zpi（zellij 托管版）已于 2026-12-18 删除（git 历史可考） |
| [`xbj-system.ts`](./pi/extensions/xbj-system.ts) | 把自定义系统提示词开头（SYSTEM.md）里的占位符填成真值：`{{readme}}` → pi 官方 README 路径、`{{sessionFile}}` → 本会话 transcript 文件（每轮重填，跟着 /new / /resume / /fork 走；未知占位符原样保留） |
| [`what-model-sees/`](./pi/extensions/what-model-sees/) | `/seen`：站在模型视角查看发出去的一切——system prompt、工具声明、完整对话、原始 wire payload，带 diff |

注意：auto-mem 的 `/memory`（开整理 pane）依赖**已删除的** zpi（读它的配置、用 zellij 开 pane），现不可用；单独取用 auto-mem 时记忆注入不受影响。
xbj-session 的运行时状态都在仓库之外（`~/.pi/agent/xbj-session/`：registry、config、socket、日志，模板在 `pi/xbj-session/config.template.json`，install.sh 首装写入）；其余同前（`~/.pi/agent/memory/`、`<project>/.pi/what-model-seens/`）。已删 zpi 的运行时目录 `~/.pi/agent/zpi/` 留在原地不动（zcc 仍共用其 place.lock）。

### 技能（pi/skills）

- **skill-creator** —— 创建 / 迭代 / 评测 skill 的通用技能，自包含，无工作相关内容。

### 键位（pi/keybindings.json）

`~/.pi/agent/keybindings.json` 软链到本仓的 `pi/keybindings.json`（pi 只从 agent 目录读键位，package 带不动）。目前一条：外部编辑器 `app.editor.external` → `Ctrl+\`，CC 侧同键（`~/.claude/keybindings.json` Chat 里 `ctrl+\: chat:externalEditor`；`ctrl+x ctrl+e` 和弦保留，CC 热载）。**定键诉求：不牺牲 readline 行内编辑键（ctrl+e/k/a/u/w 都在用）**。选键记录（2026-11-25，四层查证：pi 全部默认动作 + CC 本机配置与官方默认 + 本仓 zellij + 终端编码层）：

- 裸字母不可行（两边主输入框先匹配绑定、无绑定才落字）；字母族 a/e/f/w 有兜底、k/r/x/y 无兜底，但全是 readline 键，一律不动；c/d/j/l/v/z 刚需
- zellij normal 模式拦 9 个：`Ctrl+G`(locked) `Q`(Quit!) `B`(tmux) `H`(move) `N`(resize) `O`(session) `P`(pane) `S`(scroll) `T`(tab)；`Ctrl+I`/`M` 字节上就是 Tab/Enter
- 符号族：`[` = ESC；`-`/`_`/`]` pi 与 CC 都占（undo / jumpForward / openArtifact）；`` ` ``/`@`/`2`/`space` 同为 0x00 歧义且 ctrl+space 是输入法切换；数字 2–8 是符号键别名（ctrl+4=ctrl+\、ctrl+5=ctrl+]…），1/9/0 与 , . ; ' / = 无 legacy 编码
- `Alt+E` → 三层配置零冲突，但实测按了没反应：pi 对 legacy/kitty/xterm 三种编码全都匹配（loader 实测），说明键没到 pi——疑 zellij→pane 的 Alt 转发问题（其 kitty 协议转发有前科，zellij#5191 等），未深究；探针留在 `~/agentic/altprobe.mjs` 可复测 ✗
- `Ctrl+Shift+字母`、`Ctrl+,` 等无 legacy 编码的键：须 kitty 通道存活（自检法：pi 里按 ctrl+shift+p，模型反向切换=活）；未选只为不依赖这条未验证通道
- **`Ctrl+\`（0x1c 独立字节）** → pi/CC/zellij 三层全空、readline 一键不动、plain-ctrl 通道（日常验证过）即达；pi loader 实测 0x1c 字节触发 ✓ 定案

pi 侧改完 `/reload` 生效（注意 pi 忙碌时 /reload 会被拒，等空闲再敲）；CC 改 keybindings.json 自动热载。

### pi-web-search-lite（pi/vendor/pi-web-search-lite + pi/web-search-lite/config.template.json）

搜索（`web_search`）+ 抓网页（`web_fetch`）两件套。**源码 vendor 在本仓**（上游 [setwhite/pi-extensions](https://github.com/setwhite/pi-extensions) @ 0.14.0，MIT），本地改动见 [`pi/vendor/pi-web-search-lite/LOCAL-CHANGES.md`](./pi/vendor/pi-web-search-lite/LOCAL-CHANGES.md)：① 反爬拦截页（微信「环境异常」/ Cloudflare 质询页等）判为提取失败，让链条顺延 deepseek / jina（它们从服务端出口抓，本地被拦时往往能过）；② `<title>` 为空时标题回退 og:title / 微信 `var msg_title`。不再 `pi install npm:pi-web-search-lite`（install.sh 会自动移除旧安装）。

运行时依赖 undici 声明在仓根 `package.json`，install.sh 会 `npm install`（本地 package 的依赖不经 pi 安装）。

配置在 `~/.pi/agent/pi-web-search-lite/config.json`，本仓的推荐值：

- `provider`：deepseek
- `fetch.extractors`：`html → deepseek → jina`（html 被反爬拦住时，deepseek / jina 从服务端出口兜底）
- `fetch.minChars`：50
- `userAgent`：移动端浏览器 UA——**微信文章链接按 UA 的 mobile/desktop 信号放行**，桌面 UA / 非浏览器 UA 都会拿到验证页（2026-11-25 实测；副作用是其他站会拿到移动版页面，对正文提取无碍）
- `proxy`：出网受限的机器填代理（如 `http://127.0.0.1:10010`），直连机器留 `""`

install.sh 首次安装写入模板；已有配置时对齐 fetch 两项 + userAgent，key / proxy 不动。

## zellij

`zellij/config.kdl` 基于官方默认（`clear-defaults=true` 全量重写），定制点：

- **Alt 系快捷键**（中文输入法下 Ctrl 前缀后的单字母会被吃掉，常用动作都绑 Alt）：`Alt 1..9` 切 tab、`Alt i/o` 上/下 tab（MoveTab 挪到 tab 模式 `i/o`）、`Alt m` 全屏、`Alt x` 关 pane、`Alt n` 开 pane、`Alt f` 浮窗、`Alt hjkl`/方向键移焦点
- **删掉的官方默认绑定**：`Alt [ / ]`（鼠标上报的 ESC[ 前缀误触发）、scroll 模式的 `[ ] m c`、session 模式的 `[ ] f l`、pane 模式的 `;` 和 `Shift f`
- **选项**：`auto_layout false`、`advanced_mouse_actions false`、`pane_frame_style "titles"`、`scrollback_editor` 用 `zellij_se.sh`（先把 scrollback 拷到固定路径 `/tmp/scrollback` 再用 vim 打开）
- **load_plugins**：显式保留官方的 `zellij:link`（0.44+ 点击 pane 里的文件路径直接打开）。定义整个块会替换官方默认，所以必须带上。

claude-status 插件在本仓 [`zellij-claude-status/`](./zellij-claude-status/)（设计与实测记录见其 `docs/design.md`）：`scripts/build.sh` 编译出 `dist/zellij-claude-status.wasm`（不入仓），`scripts/install.py` 写进 config.kdl 的 `load_plugins` 与权限缓存（`--load-now <会话>` 在正在跑的会话里热加载），`Alt q` 收起、`Alt Shift q` 隐藏有焦点 pane 上的会话。install.sh 装完基础配置后，若以前装过它且编译产物在，会自动重新注入。zellij 配置改动会热载，但 `load_plugins` / `plugins` 别名的改动需重启会话。

## 环境要求

- pi coding agent（扩展 API 随版本演进，建议较新版本）+ Node
- zellij 0.45+（`pane_frame_style` 等选项）
