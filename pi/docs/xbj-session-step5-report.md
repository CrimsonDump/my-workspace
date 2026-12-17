# xbj-session 施工第 5 步报告：原生选项全兼容（交互续会话也托管）

会话：pibg-1217101434-xbj-compat-00d1（本报告由该会话产出，2026-12-17）。
动机：用户 `pi -c` 命中 wrapper 的透传白名单直通原生前台 pi，关 pane 即死。
任务书六项：`-c/--continue` 托管、`--session-id X` 托管、`-r/--resume` 透传
+ 提示、非交互透传与逃生口不变、`pibg adopt` 固化、隔离测试（真 pi ≤2 条）。

## 改动清单

| 文件 | 改动 |
|---|---|
| `pi/xbj-session/pibg` | ① 新增 `continue [--sid X] [msgs…]`：解析目标 sid（无 `--sid` = 当前 cwd 最新会话；桶空 = 新开新 sid）→ `ensure_hosted` → 复用 `cmd_attach`（消息作初始 prompt）。② 新增 `adopt [sid] [--name N]`：登记 stopped entry（cwd 取会话 header、name 取 `-n` 写的 session_info 或目录名；省略 sid = 当前 cwd 最新），不动进程，唤醒走 `pi agents` Enter / `pibg send` / `pi -c`；重复 adopt 幂等提示。③ `ensure_hosted(sid)` 三态统一入口：在册且活着 → 原样返回；在册但已停 / live 标记但 socket 已死 → 唤醒（`cmd_wake` 顺序：kill 旧 broker → 清 socket 与 stopped 标记 → 同 sid 重开）；不在册 → adopt（有会话文件取其 header.cwd；无文件 cwd=当前、pi 起来自建，即 `--session-id X` 新 id 的原生语义）后走唤醒。④ 防双开三层：三态判定、新增 `<broker_dir>/hosting.lock` flock（锁内完成探活→kill→spawn→socket 就绪，并发 `pi -c` 后者出锁即见活会话）、broker 自带 double-spawn guard 兜底。⑤ 前台占用检测 `foreground_pi_pids(target_cwd)`：读 `/proc/<pid>/environ` 找 `XBJ_SESSION_FG=1` 且无 `XBJ_SESSION_SESSION_ID`、cmdline 首 token 是 `pi`、cwd 匹配 → 拒绝接管（报 pid）。⑥ `attach` / `wake` 对已停或 socket 失联的会话不再报错、自动走 `ensure_hosted`；`attach` 对不在册但存在会话文件的目标按 sid 收编。⑦ 会话文件定位精确复刻 `dist/core/session-manager.js`：`bucket_dir_for`（cwd 去首斜杠后 `[/\:]→"-"`、两端 `--`、点号下划线原样）、`find_latest_session_file`（桶内 .jsonl mtime 降序 + header 校验）、`find_session_file_by_sid`（当前桶 header.id 精确匹配 → 全 sessions/ 文件名 `<ts>_<sid>.jsonl` 兜底 + header 校验）。⑧ `wake` 重写为 `ensure_hosted` 薄封装（agents Enter 路径同样获得防双开保护）。 |
| `pi/xbj-session/pi-wrapper` | ① `-c/--continue/--session-id/--session-id=X` 从透传白名单移出；tty 块内新增分支：**纯形状**（目标 flag + 可选消息词，`--` 前无其他 dash 参数）→ `exec pibg continue [--sid X]`；组合形状还原参数后 `real_pi`（flag 语义、报错留原生）。② `-r/--resume` 同法：纯形状前台跑原生选择器，退出后 stderr 打印指路（`pi -c` 续最新 / `pibg adopt` 收编），exit 原生 rc；组合形状透传不变。③ `real_pi()` 注入 `XBJ_SESSION_FG=1`（前台占用检测的标记；`VAR=x exec cmd` 的 POSIX 赋值前缀）。④ 头注释与白名单注释同步。逃生口（`XBJ_SESSION=0`/`PI_BG=0`）、子命令、非 tty（管道 = print 模式）、托管内直通、`--session`、`-p/--print/--mode/--fork/...` 全部不变。 |
| `pi/extensions/xbj-session/README.md` | 标题、架构图、布局（pi-wrapper / pibg 段）、env（`XBJ_SESSION_FG=1`）、生命周期（ensure_hosted 语义）、测试证据（第 5 步）、已知边界（-r / --session 取舍、占用检测覆盖面、--session-id 收编偏离、agents-view 按键竞争） |
| `pi/docs/xbj-session-design.md` | 施工顺序第 5 步 ✅（含全部取舍与偏离）、当前仓状态、待办交接（给 xbj-fast2 的实测补充） |
| 根 `README.md` | 第 3 条 wrapper 行为描述补交互续会托管 |
| `~/.local/bin/pi` | 已按 install.sh 同款动作安装（md5 与仓内一致；pibg 是软链自动生效） |

`pi/extensions/xbj-session/index.ts`（四工具）与 `bg_broker.py` 零改动——
工具 exec 的 pibg 子命令接口不变。

## 关键设计决定

1. **纯形状才托管**（拍板延续第 4 步「wrapper 不吃 flag」精神）：`pi -c` /
   `pi -c 消息…` / `pi --session-id X [消息…]` 托管；`pi -c -m x`、
   `pi -c --version`、`pi --session-id X -p` 等任何组合 → 原样透传原生。
   flag 的取值、报错、扩展 flag 全部留在原生侧；托管路径只吃消息词。
2. **sid 解析以 header 为准**：`pi -c` 的目标是桶内 mtime 最新的**有效
   header** 会话（与原生 `findMostRecentSession` 一致，不是纯文件名排序）；
   sid 从 header.id 取，文件名后段只做全局兜底的初筛。
3. **前台占用检测走 environ 而非 cmdline**：实测 pi 启动后设
   `process.title='pi'`，`/proc/<pid>/cmdline` 里的 `--session-id` 全被抹掉
   （broker 的 pi 同样不可见）；pi 也不常驻持有会话文件 fd。唯一可靠途径
   是 wrapper 在 `real_pi` 注入 `XBJ_SESSION_FG=1` 标记后读 environ。覆盖
   面 = 所有经 wrapper 的前台直跑（逃生口、组合透传）；裸 `node cli.js` /
   `pi.fg-legacy` 直起的无标记，检测不到（已知边界，文档写明）——但托管
   侧不双开不依赖这层（三态 + hosting.lock + double-spawn guard）。
4. **`--session-id X` 指到其他目录的既有会话：收编而非新建**（有意偏离
   原生）：原生行为是在当前 cwd 新建一个同 id 会话（两份同 id）；托管版
   全局唯一匹配时 adopt 它（cwd = 会话自己的 cwd），杜绝两份。
5. **`-r/--resume` v1 透传**：选择器选完才知道 sid，无法预托管；退出后
   指路（`pi -c` / `pibg adopt`）。xbj 版选择器方案记入待办，等
   xbj-fast2 的 agents-view 重构后评估。
6. `pibg adopt` 的 entry 形状对齐本会话前的手工 adopt（workspace-main）：
   `stoppedAt` + `stoppedReason: "adopted from foreground"`，但走加锁的
   `append_entry`（手工版直接 reg.append 无锁）。

## 测试证据（`/tmp/xbjs-t5/`，隔离 `PI_CODING_AGENT_DIR` + `XBJ_SESSION_BROKER_DIR`，真 `~/.pi/agent` 全程未动）

### 干跑矩阵（0 模型调用，11/11 过）

`test_dry.sh`：`pi --version` / `XBJ_SESSION=0 pi --version` /
`PI_BG=0 pi --version` 透传；**组合形状** `pi -c --version`、
`pi --session-id foo --version`、`pi -r --version` 透传（输出 1.10.0）；
`pi --session-id` 缺值透传原生报错（`Error: Unknown option`，无 pibg 报错）；
非 tty `pi -c </dev/null` 与 `XBJ_SESSION=0 pi -c` 逐字节一致（rc 与 stderr
diff 相等）；隔离 broker 目录零文件；`pi --mode rpc </dev/null` 透传；
托管内（`XBJ_SESSION_SESSION_ID=x`）非 tty `pi -c` 同原生。

### 真跑（真 pi + 真 模型服务 恰 2 条「只回复两个字」，全程 pty 抓屏）

1. **造会话**：`-p "只回复两个字：芒果"` 与 `-p "只回复两个字：香蕉"`
   各 1 条（真调用 #1、#2，预算内），桶 `--tmp-xbjs-t5-work--` 自动创建、
   会话文件齐全、registry 无条目（前台会话）。
2. **M2 `pi -c`（不在册 → adopt+唤醒+attach）**：pty 抓屏见 `attaching` +
   「只回复两个字」+「香蕉」×3（**上下文完整重放**）；registry 出现
   entry（name=work=目录名、cwd、live、wakedAt、brokerPid）；broker 日志
   完整（spawn→probe 连接→attach 连接→EOF 断开）。**原前台无第二进程**：
   broker children 唯一 pi（pid 2077571）、会话文件 session header 仍 1 个
   （无分叉）、退出后 clients=0。
3. **M3 `pi -c`（在册活着 → 直接 attach）**：brokerPid 2077401 不变、
   wakedAt 不变（未走唤醒）、抓屏「香蕉」完整。
4. **M4 stop 后 `pi -c`（在册已停 → 唤醒）**：`pibg stop` 后 stoppedAt
   落盘；再 `pi -c` → 新 brokerPid 2393847、新 wakedAt、stoppedAt 清空、
   attach 正常。
5. **M2b `pi --session-id <芒果sid>`（同三分支）**：在册活着 → 直接
   attach，brokerPid 2591846 不变，抓屏「芒果」完整，退出后 clients=0、
   broker 照跑。
6. **M5 前台占用拒绝**：pty 挂一个组合形状 `pi -c -n occ`（透传原生前台，
   footer 见 occ 会话名）→ 旁边 `pibg continue --sid <sid>` →
   `pibg: 会话 … 所在目录（/tmp/xbjs-t5/work）有前台 pi 进程（pid
   2493600）正开着；先退出它再续（双进程写同一会话文件会分叉）` rc=1；
   前台 pi 正常退出。
7. **M6 adopt → agents 唤醒链路**：`pibg adopt <芒果sid> --name
   test-adopt` → registry stopped entry（cwd 取自 header）；pty `pi
   agents` 列表见 test-adopt（已停）→ j + Enter → 「唤醒 …」状态 →
   attach → 抓屏「芒果」×2（历史完整）→ 退出后 registry live、wakedAt
   更新。
8. **M7 重复 adopt**：`会话 … 已在登记表（已停），无需 adopt。` rc=0。
9. **M8 `pi -r`**：pty 下原生选择器列出两个会话（透传生效）→ Esc →
   `No session selected` → **wrapper 指路文案**（「会话已在前台结束…
   可用 pi -c 续…pibg adopt」）rc=0。0 模型调用。

收尾：两个测试会话 `pibg stop`，socket 清空，`/tmp/xbjs-t5/` 保留证据；
真实 `~/.pi/agent/xbj-session/registry.json` 核验无测试污染（隔离 env
不泄入）。

## 实测发现（超出任务书，已记录/处理）

- **`~/.local/bin/env` 是个坏 shim**（9 月某安装器遗留）：只把
  `~/.local/bin` 前置 PATH 后**没有 exec 真正的 env**，直接退出 rc 0，
  静默吞掉一切 `env VAR=x cmd` 形式的命令（本测试一度被它坑住）。
  测试脚本已改用 `/usr/bin/env` 绝对路径。**建议用户处理**（如把
  `~/.local/bin/env` 改回指向 `/usr/bin/env` 的软链），未擅动。
- pi 设 `process.title` 抹 cmdline（见设计决定 3）。
- attach-client 冷启动（node + SDK + InteractiveMode + 历史重放）偶发
  >30s，过早的 Ctrl+C 会被吞；agents-view spawnSync attach 期间自身
  stdin 监听抢按键——均与 xbj-fast2 的提速任务同源，已写进设计文档待办。
- 隔离测试的 `PI_CODING_AGENT_DIR` 需要实体拷贝 `models-store.json`
  （软链会被 pi 的原子写顶掉成空 `{}`）+ `auth.json`；只有 models.json
  软链时 `-p` 无凭据静默退出 rc 0（顺带发现 pi 的一个边角行为）。

## 未提交状态

全部改动未提交（含用户自己的 auto-mem / xbj-compact 两条既有未提交改动，
未触碰）；`pi/docs/` 既有报告未改动，本报告为新增。
