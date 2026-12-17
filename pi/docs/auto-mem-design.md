# pi auto-mem 设计方案 v1（待 review）

## 0. 一句话

每个 pi project（按启动 cwd）一个 MEMORY.md，全文注入 system prompt 的 `<memory>` 段；模型用内置 write/edit 直接写，指令文件（AGENTS.md 等）软规则保护；`/memory` 命令开新会话做整理（改错/合并/下沉/提案升级），MEMORY.md 超限自动 spawn 整理会话。

## 1. 存储

```
~/.pi/agent/memory/<sanitized-cwd>/
├── MEMORY.md     # 活跃记忆，唯一注入上下文的文件
└── ARCHIVE.md    # 下沉历史，不注入，append-only
```

- 键 = cwd（不做 git root 解析、不做全局层、不做别名映射——均已否决）
- sanitize：路径分隔符替换为 `-`（与 sessions 同风格；撞名风险接受）
- 不预建目录：pi 的 write 工具自动建父目录
- **条目格式**（**无类型标签**、无 frontmatter，趋向单行）：

```markdown
- **用户偏好简洁回复** (2026-11-24): 不要在结尾总结 diff，用户自己会看。
- **项目 X 的交付窗口** (2026-11-20, 确认 2026-11-24): 月底前要交第一版，排期由负责人定。
- **往共享机器送文件只走同步脚本** (2026-11-18):
  **Why:** 曾直接 rsync 了不该送的文件。 **How to apply:** 往外送任何东西之前。
```

- **不分类**（ChatGPT 式 untyped）：类型的三份活各有承担者——保存边界靠负面清单，过期检测靠日期，晋升去向 review 时按内容现判
- 日期一律绝对日期；裸日期 = 记下那天，review 确认仍成立就追加 `确认 YYYY-MM-DD` 并可 bump
- `**Why:**` / `**How to apply:**` 只在“不解释会做错”的规则条目上带（cap 紧张，默认单行）
- cap（注入时执行，超限截断 + 末尾警告行）：**默认 20 行且 4KB，先到为准**，`maxLines` / `maxBytes` 可配置；
  达 80%（16 行）起注入接近上限提示，引导模型当场合并/删过时的（CC near-limit 同款）

## 2. 注入

- 钩子：`before_agent_start` → `event.systemPromptOptions.sections.memory = <文本>`
- 位置：pi 自动包 `<memory>...</memory>`，追加在 `<cwd>` 之后（system prompt 末尾）
- 缓存：pi 按 section diff，记忆不变时缓存前缀完全保住
- 同时 `promptGuidelines.push("You have a persistent memory — see the <memory> section")` 一行指针
- **pi 不注入当前日期，`<memory>` 段自带**（条目要写绝对日期，模型需要知道今天）

### `<memory>` 段全文草稿（review 重点）

```
# Auto Memory

今天：{YYYY-MM-DD}。你有跨会话的持久记忆，目录：{memDir}。
读写用内置 write / edit 工具（write 会自动创建父目录，不要 mkdir/ls 确认）。

## 什么时候记
- 用户明确说"记住 / 以后都 / 别再…"：立即记
- 用户纠正你的做法，或明确认可一个非显然的做法（"对，就这样"）：记
- 了解到用户的偏好、知识边界（"这块我不熟"）：记
- 项目里进行中的事、决策及其动机、排期——无法从代码和 git 推导的：记
- 外部系统的位置和用途（看板、dashboard、群）：记

## 什么不要记（用户明确要求记也先问：哪部分是 surprising 的）
- 代码结构、约定、架构、文件路径——读代码就有
- git 历史、谁改了什么——git log 权威
- 修过的 bug 和解法——修复在代码和 commit message 里
- AGENTS.md / CLAUDE.md 已写明的事
- 只在本会话有意义的临时状态

## 条目格式
- 默认单行：`- **标题** (YYYY-MM-DD): 内容。`；仅“不解释会做错”的规则条目补 `**Why:**` / `**How to apply:**`
  （全文上限仅 {maxLines} 行，省着用）；review 确认过仍成立的追加 `确认 YYYY-MM-DD`
- 相对日期转绝对日期；写前先查重（更新旧条目优于新增重复）；发现过时就地改或删

## 指令文件边界
各级 AGENTS.md / AGENTS.override.md / CLAUDE.md / SYSTEM.md 是用户维护的指令文件，
默认不要修改。想沉淀的东西写到 MEMORY.md。仅当用户在本会话明确要求修改指令文件时
才改，改完明说改了什么。

## 想不起来时
- 上方即全部活跃记忆。历史下沉在 {memDir}/ARCHIVE.md（不进上下文，需要时 grep）。
- 最后手段：grep {sessionsDir}/ 下的会话 jsonl（窄词，别整读）。

## MEMORY.md 当前内容
{内容；为空则"（暂无记忆）"}
{≥80% 上限时："> 接近上限（{n}/{max} 行），写新条目前先合并或删过时的。"}
{超限时："> ⚠️ 已截断（{n}行/{n}B 超上限 {max}行/{max}B）。运行 /memory 整理。"}
```

## 3. 写入规则

- **不新增工具**、不做硬 tool_call 拦截（后者做成默认关的设置项 `guardInstructionFiles`，以后想开再开）
- AGENTS.md 等指令文件：纯软规则（上文"指令文件边界"节）
- 触发即上文 taxonomy；模型在对话中自行判断写（不设背景抽取——见 §7 Phase 3）

## 4. 读取 / 召回

- 单文件全文常驻 = 索引即内容，**不存在"想不起来"问题**（cap 内）
- 兜底：拿不准就读文件；ARCHIVE.md 靠 grep；最后 grep 会话 jsonl（路径都在 `<memory>` 段里给全）
- 无选择器 / 无 embedding / 无话题文件（记忆量到 cap 常态化拥挤时再演进）

## 5. /memory 整理

- 注册：`pi.registerCommand("memory", ...)`
- 动作：spawn 一个新 pi 会话（zellij pane，zpi 风格，可 attach 观看），注入整理 prompt
- 输入：MEMORY.md、ARCHIVE.md、各级 AGENTS.md、最近 N 个会话 jsonl（就在 `sessions/<bucket>/`）
- 四步，权限分级：
  - **a 改过时**、**b 合并重复**、**d 下沉 ARCHIVE.md**：直接落盘，事后出变更摘要
    （a 的顺序：按日期排序，裸日期/最早"确认"日期的先问"还成立吗"；确认的 bump 确认日期）
  - **c 升级提案**：只出提案，用户在整理会话里批准后才写（软规则此时放行：用户明确要求了）。
    去向按内容现判：用户级偏好 → `~/.pi/agent/AGENTS.md`；项目约定 → 项目 AGENTS.md；
    耐久的项目知识 → 项目 `docs/`；外部系统指针 → machines / colleagues 等 skill；不合再留原地
- ARCHIVE.md 只 append，不做 in-place 重写
- 整理会话本身装着插件：继承 `<memory>` 注入与软规则，无需特殊通道
- **超限自动触发**：`tool_result` 钩子（write/edit 目标是 MEMORY.md → 写后查行数/字节）→
  超限即 spawn 整理会话；**pending 标记文件防抖**（spawn 时落标记，整理完成或手动关闭才清除，
  防止超限状态下每个 run 都分裂出新 pane）
- session_start 时发现已超限：注入截断 + 警告 + 提示跑 /memory（不自动 spawn）

## 6. 明确不做

| 不做 | 原因 |
|---|---|
| 话题文件 + 召回选择器 | 单文件 cap 内索引即内容，无召回问题；规模化后再演进 |
| 全局层 / aliases.json | 已有 AGENTS.md（指令）+ skills（知识）两套全局机制，自动全局层=无人打扫的杂物间 |
| git root 键 | 主导启动模式是 home，git 解析救不了反而引入 monorepo/worktree/dotfiles 一堆边角 |
| session_shutdown flush | zellij pane 硬杀永远不触发；jsonl 增量落盘 + review 兜底已覆盖 |
| 硬拦截 AGENTS.md 写 | 软规则 + 个人机威胁模型（防失误不防投毒）够用 |
| 专门 memory 工具 | 内置 write/edit + tool_call 观察即可 |

## 7. 分期

- **Phase 1（完成 2026-11-24）**：extension 骨架、cwd→桶解析、`<memory>` 段注入（含日期、cap 截断警告）、promptGuidelines 指针、软规则文本。实测：注入/预警/截断/写入闭环/跨会话读取全部通过。
- **Phase 2（完成 2026-11-24）**：/memory 命令、整理 prompt、超限自动 spawn + 防抖。实测：手动/自动触发、空场景收尾、超限整理（下沉+合并+标记自删）全部通过。
  实现：本仓 `pi/extensions/auto-mem.ts`（当时放在 `~/.pi/agent/extensions/`）；整理会话开在 zpi 配置的 zellij 会话（main），
  pane 名 memory-review，`run -c` 退出自关，不进 zpi registry（不会被闲置回收）；
  review 自带 `PI_AUTO_MEM_REVIEW=1` 环境变量，其自身写入不再触发自动 spawn（防递归）。
- **Phase 3（已否决 2026-11-24）**：agent_end 背景抽取——判定标准：用一两周，若发现该记的没记（主模型偷懒）再上；否则永远不做。

## 8. 配置（settings.json）

```json
"autoMem": {
  "enabled": true,
  "maxLines": 20,
  "maxBytes": 4096,
  "autoReview": true,
  "extraction": false,
  "guardInstructionFiles": false
}
```

## 9. 已验证的 pi 机制依据

- sessions：`~/.pi/agent/sessions/<sanitized-cwd>/<ts>_<id>.jsonl`，增量落盘，**永不自动清理**；request-*.json 快照是体积大头
- `sections: Record<string, string>`（dist/core/system-prompt.d.ts）；自定义 section 包 `<name>` 标签追加在 `<cwd>` 后；按 section diff-patch，缓存友好
- pi 的 system prompt **不含当前日期**
- write 工具自动创建父目录
- 事件：`before_agent_start`（注入）、`tool_result`（超限检查）、`agent_end`（Phase 3）、`session_start`
- `pi.registerCommand`、`pi.exec`（spawn zellij）、`ctx.modelRegistry.complete()`（side query）
- 会话 cwd 创建时固定、`--resume` 回原目录 → 记忆桶跟会话走

## 10. Open questions（review 决定点）

1. `<memory>` 段草稿逐句过（§2，最重要的一段文本）
2. 命令名 `/memory`（已定，实测可用）
3. ~~Phase 3 背景抽取~~（已否决：及时性优化，非正确性依赖；主模型偷懒再上）
4. 超限自动 spawn 的 zellij 调用（已定：zpi 会话 + run -c，实测通过）

已定：cap = 20 行 / 4KB 双上限，可配置；80% 预警；条目默认单行，Why/How 仅限必要（2026-11-24）。

## 11. 运行一周后的评估与改动（2026-11-30，CC 会话「pi auto-mem memory.md 评估」）

数据（11-23 ~ 11-30，131 个会话 / 8629 次请求）：
- 写：49 次 write/edit + 1 次 bash 追加，18 个会话；集中在 11-24（11）、11-25（36），11-26 2 次，11-27 起为 0。pi-run worker 与项目目录一条没写。
- 读：每次请求都注入；memory 段约占 prompt 1–2%（最大的桶 5.3KB），大多命中缓存，成本可忽略。
  写入后真有下游会话读的只有 4 个桶（会话 / 请求：9 / 1213、3 / 53、3 / 14、1 / 5）；issue 目录的桶写了没人读。
- 帮助的正面证据：最大那个桶的「skill 惯例」一条被 3 个会话在思考里引用来做决定。
- 条目实际长度约 0.6–1.4KB（不是设计设想的单行），20 行上限基本不起作用，4KB 字节上限装 4–5 条就满。

改动：
- `autoMem.maxBytes` 4096 → 8192（本机 settings.json）。起因：最大的桶 11-27 被 bash 里 python 追加到 4139B，截断从尾部砍掉最新一条教训，110 次请求未注入，tool_result 钩子没触发。
- auto-mem.ts：截断警告列出没注入的条目标题；before_agent_start 发现超限也自动开整理（12h 冷却 `.review-last`）；`PI_AUTO_MEM_ZELLIJ_SESSION` 覆盖 zellij 会话（测试用）。
- 新扩展 compact-guard.ts（§7 Phase 3 之外的另一条路）：压缩后插 steer 消息，列本会话改过的文档 + 压缩前用户原话。（2026-12-17 并入 xbj-compact 后删除，见 `xbj-compact-plan.md` §9.6）
- 清理：issue 进度类条目挪进项目 docs / 已有文档；重复条目、旧中划线孤儿桶下沉 ARCHIVE；过时的服务地址改新。改前整个记忆目录打包备份。

对 Phase 3 判据（「该记的没记」）：11-27 一次长会话的事故算一例——用户在对话里的裁定（定了什么 / 否了什么）没进任何持久层，压缩即丢。
但它不是 MEMORY.md 的形态（MEMORY.md 装教训，装不下逐项裁定），这次先用 compact-guard 兜「压缩后重锚」，Phase 3 仍不做；再观察一周，若出现非压缩场景的漏记再议。

## 12. 停用（2026-12-16）

作者本机 2026-12-16 起停用 auto-mem：`settings.json` 里对本仓 package 加过滤 `-pi/extensions/auto-mem.ts`。`~/.pi/agent/memory/` 原样保留，不再注入；删掉过滤项即恢复。

起因是用户读 MEMORY.md 读不懂。复查后发现问题不在“AI 记忆天生难懂”，而在设计本身：

- **行数上限被钻空子**：提示写“单行、≤20 行、省着用”，模型省行不省字，一条三四百字挤在一行。用户读不懂，也就没法核对、纠错。
- **写给自己看**：条目里满是会话内自造的任务代号（类似 `w12`、`T7` 这样的编号），没有背景的读者（人或下一个会话的模型）都得回去翻报告才知道指什么。
- **内容跑偏**：最大的桶 10 条里 7 条是实验结论，项目文档里都已有完整报告。12-01 起写过 MEMORY.md 的 64 个会话里 56 个是派出去的一次性 worker，交付后“顺手更新跨会话记忆”，记忆成了项目进度汇总。
- **写错桶**：插件告诉模型的路径是对的，但模型手打路径时把用户名里的 `.` 改成了 `-`，20 个 worker 写进了插件从不读取的桶；3 个这样的桶共约 15KB（最大一份约 12KB），从未被注入。

以后若重做，至少要：worker 会话不写；按每条字数而不是行数限长；写明“读者是第一次进这个目录的人，不用会话内代号”；只记教训、偏好与裁定、外部系统指针三类；写入路径由插件给出，并拦下写到别的桶的调用。
