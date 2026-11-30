/**
 * compact-guard — 压缩后重锚（2026-11-30）
 *
 * 起因（2026-11-27，一次长会话）：用户定稿的一个格式要求和一项明确否决，压缩后只剩
 * 摘要里一行；模型 26 分钟后凭摘要重写移植，丢了定稿里的一个字段，次日又把被否决的
 * 方案用了回去。pi 默认摘要末尾其实列了 <modified-files>（设计文档在内），但那是被动
 * 清单，模型没回读。
 *
 * 做法：
 *   session_before_compact：从将被压掉的消息里摘出用户原话（逐条截断），并上此前
 *     compact-guard 消息带过的原话（details.quotes，跨多次压缩累积），留最近的若干条。
 *   session_compact：发一条 customType=compact-guard 的消息（steer：跑着就在下一次模型
 *     请求前插入，闲着就随下一条用户消息进上下文，不触发新 turn），要求动手前重读本会话
 *     改过的文档、对照用户原话核摘要，冲突以文件 / 原话为准。
 *
 * 配置（settings.json 顶层 "compactGuard"，全部可省略）：
 *   { "enabled": true, "maxQuotes": 30, "maxQuoteChars": 600, "maxQuoteTotalChars": 12000 }
 */

import { basename, extname, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CUSTOM_TYPE = "compact-guard";
const DOC_EXTS = new Set([".md", ".markdown", ".txt", ".rst", ".adoc", ".org"]);
const MAX_DOCS = 20;
const MAX_OTHER_NAMES = 8;

interface Quote {
  ts: number; // 用户消息时间（ms）
  text: string; // 截断后的原话
}

interface GuardConfig {
  enabled: boolean;
  maxQuotes: number;
  maxQuoteChars: number;
  maxQuoteTotalChars: number;
}

function loadConfig(pi: ExtensionAPI): GuardConfig {
  const raw = (pi.getSettings() as { compactGuard?: Partial<GuardConfig> }).compactGuard ?? {};
  const pos = (v: unknown, d: number): number =>
    typeof v === "number" && v > 0 ? Math.floor(v) : d;
  return {
    enabled: raw.enabled !== false,
    maxQuotes: pos(raw.maxQuotes, 30),
    maxQuoteChars: pos(raw.maxQuoteChars, 600),
    maxQuoteTotalChars: pos(raw.maxQuoteTotalChars, 12000),
  };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+\n/g, "\n").trim();
  return t.length <= n ? t : `${t.slice(0, n)}…（截断，全文见会话记录）`;
}

function fmtTime(ms: number): string {
  if (!ms) return "?";
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 收尾：去重、按时间排、从最新往前装，装满条数或字数为止 */
function trimQuotes(all: Quote[], cfg: GuardConfig): Quote[] {
  const seen = new Set<string>();
  const uniq = all
    .filter((q) => q.text && !seen.has(q.text) && (seen.add(q.text), true))
    .sort((a, b) => a.ts - b.ts);
  const kept: Quote[] = [];
  let total = 0;
  for (let i = uniq.length - 1; i >= 0 && kept.length < cfg.maxQuotes; i--) {
    const q = uniq[i];
    if (total + q.text.length > cfg.maxQuoteTotalChars) break;
    kept.unshift(q);
    total += q.text.length;
  }
  return kept;
}

function buildMessage(
  reason: string,
  tokensBefore: number | undefined,
  sessionFile: string | undefined,
  docs: string[],
  others: string[],
  quotes: Quote[],
): string {
  const L: string[] = [];
  L.push(
    `[compact-guard] 刚发生上下文压缩（${reason}${tokensBefore ? `，压缩前约 ${Math.round(tokensBefore / 1000)}k token` : ""}）。` +
      "摘要会丢细节，最容易丢的是用户的裁定（定了什么、否了什么、为什么否）和你答应过要交付的东西。继续动手前：",
  );
  L.push(
    "1. 先重读下面列出的、你在本会话里写过 / 改过的文档，对照摘要核一遍；摘要与文件冲突时以文件为准，并告诉用户哪里不一致。",
  );
  L.push(
    "2. 摘要里说「已记 / 已计划 / 已推迟」的，到文件里找到出处再信；找不到出处就当没记：按原承诺做，或先问用户。",
  );
  L.push(
    "3. 用户否决过的做法没有保质期，摘要没提也不能选回去；以下面的用户原话为准。" +
      (sessionFile ? `原话被截断、或要找更早的，grep 会话记录 \`${sessionFile}\`（窄关键词，别整读）。` : ""),
  );
  L.push(
    "4. 移植 / 重写 / 补改之前，先从源文件（设计稿、原实现）列特征清单逐项对照，不凭记忆重写；验证要覆盖没在改的部分。",
  );
  L.push("");
  if (docs.length) {
    L.push("本会话改过的文档：");
    for (const f of docs) L.push(`- ${f}`);
  } else {
    L.push("本会话没有改过文档类文件（.md / .txt 等）；若有设计稿或约定文件，自己找出来重读。");
  }
  if (others.length) {
    const shown = others.slice(0, MAX_OTHER_NAMES).map((f) => basename(f));
    L.push(
      `其余改过的文件 ${others.length} 个：${shown.join("、")}${others.length > shown.length ? " 等" : ""}（完整清单见摘要末尾 <modified-files>）。`,
    );
  }
  L.push("");
  if (quotes.length) {
    L.push(`压缩前用户原话（最近 ${quotes.length} 条，按时间先后）：`);
    for (const q of quotes) L.push(`- [${fmtTime(q.ts)}] ${q.text.replace(/\n+/g, " ⏎ ")}`);
  } else {
    L.push("被压掉的部分里没有用户原话。");
  }
  return L.join("\n");
}

export default function (pi: ExtensionAPI): void {
  // before_compact → compact 之间暂存（按会话文件区分）
  const pending = new Map<string, Quote[]>();

  pi.on("session_before_compact", async (event, ctx) => {
    try {
      const cfg = loadConfig(pi);
      if (!cfg.enabled) return;
      const key = ctx.sessionManager.getSessionFile() ?? "(memory)";

      // 上一条 guard 消息带过的原话（覆盖更早被压掉的部分）
      let base: Quote[] = [];
      for (const e of event.branchEntries) {
        if (e.type === "custom_message" && e.customType === CUSTOM_TYPE) {
          const qs = (e.details as { quotes?: Quote[] } | undefined)?.quotes;
          if (Array.isArray(qs)) base = qs;
        }
      }

      const fresh: Quote[] = [];
      const msgs = [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages];
      for (const m of msgs as Array<{ role?: string; content?: unknown; timestamp?: number }>) {
        if (m.role !== "user") continue;
        const t = textOf(m.content);
        if (!t.trim()) continue;
        fresh.push({ ts: typeof m.timestamp === "number" ? m.timestamp : 0, text: clip(t, cfg.maxQuoteChars) });
      }
      pending.set(key, trimQuotes([...base, ...fresh], cfg));
    } catch {
      // 不影响压缩
    }
  });

  pi.on("session_compact", async (event, ctx) => {
    try {
      const cfg = loadConfig(pi);
      if (!cfg.enabled) return;
      const sessionFile = ctx.sessionManager.getSessionFile();
      const key = sessionFile ?? "(memory)";
      const quotes = pending.get(key) ?? [];
      pending.delete(key);

      // 本会话所有压缩条目里记的改过的文件（pi 默认 details = {readFiles, modifiedFiles}）
      // 路径是模型调工具时传的原样（可能相对），按会话 cwd 归一成绝对路径
      const modified = new Set<string>();
      const addFrom = (d: unknown): void => {
        const mf = (d as { modifiedFiles?: unknown } | undefined)?.modifiedFiles;
        if (Array.isArray(mf)) for (const f of mf) if (typeof f === "string") modified.add(resolve(ctx.cwd, f));
      };
      for (const e of ctx.sessionManager.getEntries()) if (e.type === "compaction") addFrom(e.details);
      addFrom(event.compactionEntry.details);

      const docs: string[] = [];
      const others: string[] = [];
      for (const f of modified) {
        if (f.includes("/.pi/agent/memory/")) continue; // MEMORY.md 每轮已注入
        (DOC_EXTS.has(extname(f).toLowerCase()) ? docs : others).push(f);
      }

      const content = buildMessage(
        event.reason,
        event.compactionEntry.tokensBefore,
        sessionFile,
        docs.slice(0, MAX_DOCS),
        others,
        quotes,
      );
      pi.sendMessage(
        { customType: CUSTOM_TYPE, content, display: true, details: { quotes, docs, others } },
        { deliverAs: "steer" },
      );
    } catch {
      // 不影响会话
    }
  });
}
