/**
 * xbj-compact 核心逻辑：不依赖 pi 运行时（只有类型），扩展（index.ts）和离线回放共用这一份。
 *
 * 分工：能用程序做的不交给模型。
 *   - 用户原话：程序逐字附在 Summary 后面（跨多次压缩累积，有单条与总量上限）
 *   - 会话文件路径、读过 / 改过的文件清单：程序附上
 *   - 开头的接手须知（先重读改过的文档、否决过的不选回去……）：程序写；这部分职责原来在 compact-guard
 *   - 目标、约束、裁定、进展、检查、下一步、代号：模型写；写什么、多长、分几节全由 prompt.md 决定，程序不检查内容
 *
 * 写法（Claude Code 的做法）：压缩这一轮就是主对话的下一轮，只是末尾多一条「写 Summary」的用户消息。
 * 系统提示、工具、思考强度和之前的消息跟主对话一个字节都不差，服务端前缀缓存能接上；模型看到的是完整原样的上下文。
 * 这一轮也能用工具（读写文件、跑命令），要不要用由 prompt.md 说；模型不再调工具、输出的那段文字就是 Summary。
 * 发不成就让 pi 默认压缩写正文，须知、原话、清单照样由程序附上（由扩展决定）。
 *
 * 设计见 pi/docs/xbj-compact-plan.md。
 */

import { extname, resolve } from "node:path";

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export interface CompactPromptConfig {
	enabled: boolean;
	/** 写 Summary 这一轮的输出上限（含思考） */
	maxOutputTokens: number;
	/** 写 Summary 这一轮最多发几次请求（每调一批工具就多一次）：只防死循环，到了就要求直接输出 */
	maxSteps: number;
	/** 第一条用户消息（通常是任务书）最多保留的字数（超了留头尾） */
	firstMsgMaxChars: number;
	/** 其余用户消息单条超长时保留头 / 尾 */
	perMsgHead: number;
	perMsgTail: number;
	/** 原话段总字数上限（超了从中间往前略） */
	verbatimTotalChars: number;
	/** 自动压缩连续失败几次就停下这一轮（0 = 不管） */
	stopAfterFailures: number;
}

export const DEFAULT_CONFIG: CompactPromptConfig = {
	enabled: false,
	maxOutputTokens: 32768,
	maxSteps: 60,
	firstMsgMaxChars: 20000,
	perMsgHead: 3000,
	perMsgTail: 1000,
	verbatimTotalChars: 30000,
	stopAfterFailures: 2,
};

export function loadConfig(raw: unknown): CompactPromptConfig {
	const cfg: CompactPromptConfig = { ...DEFAULT_CONFIG };
	if (!raw || typeof raw !== "object") return cfg;
	const r = raw as unknown as Record<string, unknown>;
	for (const key of Object.keys(DEFAULT_CONFIG) as Array<keyof CompactPromptConfig>) {
		const v = r[key];
		if (v === undefined) continue;
		const def = DEFAULT_CONFIG[key];
		if (typeof def === "boolean" && typeof v === "boolean") (cfg as unknown as Record<string, unknown>)[key] = v;
		else if (typeof def === "number" && typeof v === "number" && Number.isFinite(v) && v >= 0) {
			(cfg as unknown as Record<string, unknown>)[key] = v;
		}
	}
	return cfg;
}

// ---------------------------------------------------------------------------
// 消息类型（只取用到的字段；与 pi-ai 的 Message 兼容）
// ---------------------------------------------------------------------------

type Block = { type: string; text?: string; name?: string; arguments?: Record<string, unknown> };
export type LlmMessage =
	| { role: "user"; content: string | Block[] }
	| { role: "assistant"; content: Block[] }
	| { role: "toolResult"; content: string | Block[]; isError?: boolean; toolName?: string };
/** pi 的 AgentMessage（压缩前的原始消息），只认 role 和 content */
export type AgentMessageLike = { role?: string; content?: unknown };

export interface FileOpsLike {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

export interface UsageLike {
	[k: string]: unknown;
}

// ---------------------------------------------------------------------------
// 文本工具
// ---------------------------------------------------------------------------

/** 不把代理对切成两半 */
function cut(s: string, end: number): string {
	if (end <= 0) return "";
	if (end >= s.length) return s;
	const c = s.charCodeAt(end - 1);
	return c >= 0xd800 && c <= 0xdbff ? s.slice(0, end - 1) : s.slice(0, end);
}
function cutFrom(s: string, start: number): string {
	if (start <= 0) return s;
	const c = s.charCodeAt(start);
	return c >= 0xdc00 && c <= 0xdfff ? s.slice(start + 1) : s.slice(start);
}

/** 超过 head + tail 就留头尾，中间标出省略了多少字 */
export function headTail(text: string, head: number, tail: number): string {
	if (text.length <= head + tail) return text;
	const omitted = text.length - head - tail;
	return `${cut(text, head)}\n\n[... 中间省略 ${omitted} 字 ...]\n\n${cutFrom(text, text.length - tail)}`;
}

function blocksText(content: string | Block[] | unknown, imagePlaceholder: string): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const b of content as Block[]) {
		if (b?.type === "text" && typeof b.text === "string") parts.push(b.text);
		else if (b?.type === "image") parts.push(imagePlaceholder);
	}
	return parts.join("\n");
}

// ---------------------------------------------------------------------------
// 用户原话
// ---------------------------------------------------------------------------

/** 只取真正的用户消息（role === "user"）；扩展插入的 custom 消息不算 */
export function extractUserTexts(messages: AgentMessageLike[]): string[] {
	const out: string[] = [];
	for (const m of messages) {
		if (m?.role !== "user") continue;
		const t = blocksText(m.content, "[图片]").trim();
		if (t) out.push(t);
	}
	return out;
}

/**
 * 这次要收的用户原话。上一份摘要不是本扩展写的（pi 默认压缩不留原话），就从会话记录里把保留段之前的全部补齐。
 * branchEntries 是当前分支的完整记录，压缩过的也在。
 */
export function collectUserTexts(
	toSummarize: AgentMessageLike[],
	previousSummary: string | undefined,
	branchEntries: Array<Record<string, unknown>>,
	firstKeptEntryId: string,
): { userTexts: string[]; userTextsComplete: boolean } {
	if (!previousSummary || previousSummary.startsWith(MARKER)) return { userTexts: extractUserTexts(toSummarize), userTextsComplete: true };
	const end = branchEntries.findIndex((e) => e.id === firstKeptEntryId);
	if (end < 0) return { userTexts: extractUserTexts(toSummarize), userTextsComplete: false };
	const all = branchEntries.slice(0, end).flatMap((e) => (e.type === "message" ? [e.message as AgentMessageLike] : []));
	return { userTexts: extractUserTexts(all), userTextsComplete: true };
}

export interface VerbatimEntry {
	n: number;
	text: string;
}

const MARKER = "<!-- xbj-compact v1 -->";
const VERBATIM_HEADER = "## 用户原话（程序逐字保留，最早的在前）";
const RECORD_HEADER = "## 原始记录";
const OPEN = (n: number) => `<user-message n="${n}">`;
const CLOSE = "</user-message>";

function escapeVerbatim(t: string): string {
	return t.split(CLOSE).join("</user-message​>");
}

/** 拆开上一份 Summary：模型写的部分 + 原话（只认本扩展生成的；pi 默认摘要整份当模型部分） */
export function splitCheckpoint(summary: string | undefined): {
	ours: boolean;
	modelPart: string;
	verbatim: VerbatimEntry[];
	total: number;
} {
	if (!summary) return { ours: false, modelPart: "", verbatim: [], total: 0 };
	if (!summary.startsWith(MARKER)) return { ours: false, modelPart: summary.trim(), verbatim: [], total: 0 };
	// 带上下一行的 total 一起认：正文里就算有同名标题也不会认错
	const vi = summary.indexOf(`\n${VERBATIM_HEADER}\n<!-- total=`);
	// 开头的须知都是「> 」引用行，去掉它就是正文
	const modelPart = (vi >= 0 ? summary.slice(MARKER.length, vi) : summary.slice(MARKER.length)).replace(/^\s*(?:>[^\n]*(?:\n|$))+/, "").trim();
	const verbatim: VerbatimEntry[] = [];
	let total = 0;
	if (vi >= 0) {
		const ri = summary.indexOf(`\n${RECORD_HEADER}`, vi);
		const section = ri >= 0 ? summary.slice(vi, ri) : summary.slice(vi);
		const re = /<user-message n="(\d+)">\n([\s\S]*?)\n<\/user-message>/g;
		for (let m = re.exec(section); m; m = re.exec(section)) verbatim.push({ n: Number(m[1]), text: m[2] });
		const tm = /<!-- total=(\d+) -->/.exec(section);
		total = tm ? Number(tm[1]) : verbatim.reduce((a, e) => Math.max(a, e.n), 0);
	}
	return { ours: true, modelPart, verbatim, total };
}

/** 屏幕上显示用：把原话那一段折成一行，其余不动。不是本扩展写的 Summary 原样返回 */
export function foldForDisplay(summary: string): string {
	if (!summary.startsWith(MARKER)) return summary;
	const vi = summary.indexOf(`\n${VERBATIM_HEADER}\n<!-- total=`);
	if (vi < 0) return summary;
	const ri = summary.lastIndexOf(`\n${RECORD_HEADER}`);
	const n = splitCheckpoint(summary).verbatim.length;
	return `${summary.slice(0, vi)}\n> （后面附了你之前说过的 ${n} 条原话，模型看得到，这里不显示）\n${ri > vi ? summary.slice(ri) : ""}`;
}

/** 单条截断（只对新收的原话做；上一份 Summary 带过来的已经截过） */
export function capEntry(e: VerbatimEntry, cfg: CompactPromptConfig): VerbatimEntry {
	return {
		n: e.n,
		text:
			e.n === 1
				? headTail(e.text, Math.floor(cfg.firstMsgMaxChars * 0.75), Math.ceil(cfg.firstMsgMaxChars * 0.25))
				: headTail(e.text, cfg.perMsgHead, cfg.perMsgTail),
	};
}

/** 总量上限：第一条必留，其余从最近的往前装，装不下的记成省略区间 */
export function selectVerbatim(
	capped: VerbatimEntry[],
	total: number,
	cfg: CompactPromptConfig,
): { kept: VerbatimEntry[]; total: number } {
	const first = capped.find((e) => e.n === 1);
	let used = first ? first.text.length : 0;
	const rest = capped.filter((e) => e.n !== 1).sort((a, b) => b.n - a.n);
	const keep: VerbatimEntry[] = first ? [first] : [];
	for (const e of rest) {
		if (used + e.text.length > cfg.verbatimTotalChars) break;
		keep.push(e);
		used += e.text.length;
	}
	keep.sort((a, b) => a.n - b.n);
	return { kept: keep, total };
}

function renderVerbatim(kept: VerbatimEntry[], total: number, carriedFromDefault: boolean): string {
	const lines: string[] = [VERBATIM_HEADER, `<!-- total=${total} -->`];
	if (carriedFromDefault) {
		lines.push("（更早的用户原话不在这里：上一份摘要由 pi 默认压缩生成，没有保留原话。）");
	}
	let expect = 1;
	for (const e of kept) {
		if (e.n > expect) lines.push(expect === e.n - 1 ? `（第 ${expect} 条略，见原始记录）` : `（第 ${expect}–${e.n - 1} 条略，见原始记录）`);
		lines.push(OPEN(e.n), escapeVerbatim(e.text), CLOSE);
		expect = e.n + 1;
	}
	if (expect <= total) lines.push(expect === total ? `（第 ${total} 条略，见原始记录）` : `（第 ${expect}–${total} 条略，见原始记录）`);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 接手须知（Summary 开头）
// ---------------------------------------------------------------------------

const DOC_EXTS = new Set([".md", ".markdown", ".txt", ".rst", ".adoc", ".org"]);
const MAX_DOCS = 20;

/** 本会话写过 / 改过的文档，按会话目录归一成绝对路径（工具参数里可能是相对路径） */
export function modifiedDocs(modifiedFiles: string[], cwd: string | undefined): string[] {
	const out = new Set<string>();
	for (const f of modifiedFiles) if (DOC_EXTS.has(extname(f).toLowerCase())) out.add(cwd ? resolve(cwd, f) : f);
	return [...out].sort();
}

/** fallbackReason 有值 = 正文由 pi 默认压缩写成（它看不到保留段） */
export function handoffNote(docs: string[], fallbackReason?: string): string {
	const scope =
		fallbackReason === undefined
			? "本 Summary 由压缩前的完整对话写成，后面原样保留的最近消息也已概括在内；压缩之后的新消息如有更新的要求或进展，以新消息为准。"
			: `本 Summary 正文由 pi 默认压缩写成（分叉压缩没成：${fallbackReason.replace(/\s+/g, " ").slice(0, 200)}），没看到后面原样保留的最近消息；那些消息和压缩之后的新消息如有更新的要求或进展，以它们为准。`;
	const shown = docs.slice(0, MAX_DOCS);
	const lines = [
		"接手须知（程序附，不是模型写的）：",
		`1. ${scope}`,
		"2. 动手前先重读下面列出的文档，对照本 Summary 核一遍；冲突时以文件为准，并告诉用户哪里不一致。",
		"3. Summary 里说「已记 / 已计划 / 已推迟」的，到文件里找到出处再信；找不到就当没记：按原承诺做，或先问用户。",
		"4. 用户否决过的做法没有保质期，Summary 没提也不能选回去；以后面附的用户原话为准。",
		"5. 移植 / 重写 / 补改之前，先从源文件（设计稿、原实现）列特征清单逐项对照，不凭记忆重写；验证要覆盖没在改的部分。",
		"",
		...(shown.length
			? ["本会话写过 / 改过的文档：", ...shown.map((f) => `- ${f}`), ...(docs.length > shown.length ? [`- 另有 ${docs.length - shown.length} 个，见末尾 <modified-files>`] : [])]
			: ["本会话没有写过 / 改过文档类文件（.md / .txt 等）；有设计稿或约定文件就自己找出来重读。"]),
	];
	return lines.map((l) => (l ? `> ${l}` : ">")).join("\n");
}

// ---------------------------------------------------------------------------
// 文件清单（pi 不会接着用扩展生成的压缩条目里的清单，要自己并）
// ---------------------------------------------------------------------------

export interface ToolLogEntry {
	tool: string;
	/** 路径或命令，截短 */
	arg: string;
	ok: boolean;
}

export interface CheckpointDetails {
	xbjCompact: {
		version: 1;
		verbatimTotal: number;
		attempts: number;
		/** 记下的主对话请求之后多出来、按正常格式接上的消息条数（最后一次回复、工具结果……） */
		appended?: number;
		/** 没用记下的请求、按当前会话现拼的原因（不影响内容，只是前缀缓存不一定接得上） */
		cold?: string;
		/** 写 Summary 这一轮发了几次请求 */
		steps?: number;
		/** 这一轮调过的工具（会话记录里没有这一轮，改过什么只在这里查得到） */
		tools?: ToolLogEntry[];
		/** 正文由 pi 默认压缩写成时，分叉没成的原因 */
		fallback?: string;
	};
	readFiles: string[];
	modifiedFiles: string[];
}

export function mergeFileOps(fileOps: FileOpsLike, prev: CheckpointDetails | undefined): FileOpsLike {
	const out: FileOpsLike = { read: new Set(fileOps.read), written: new Set(fileOps.written), edited: new Set(fileOps.edited) };
	if (prev) {
		for (const f of prev.readFiles ?? []) out.read.add(f);
		for (const f of prev.modifiedFiles ?? []) out.edited.add(f);
	}
	return out;
}

export function fileLists(fileOps: FileOpsLike): { readFiles: string[]; modifiedFiles: string[] } {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	return {
		readFiles: [...fileOps.read].filter((f) => !modified.has(f)).sort(),
		modifiedFiles: [...modified].sort(),
	};
}

/** 在会话条目里找最近一次本扩展生成的压缩条目的 details */
export function findPreviousDetails(entries: Array<Record<string, unknown>>): CheckpointDetails | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e?.type !== "compaction") continue;
		const d = e.details as CheckpointDetails | undefined;
		return d && d.xbjCompact ? d : undefined;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// prompt
// ---------------------------------------------------------------------------

/** 追加的那条指令以它开头；也用来认出自己发的分叉请求，不把它当成主对话请求记下来 */
export const FORK_TAG = "<!-- xbj-compact fork -->";

/** 追加的那条用户消息：prompt.md 原样（前面加 FORK_TAG），/compact 带的补充要求接在最后 */
export function summaryInstruction(template: string, customInstructions?: string): string {
	const body = template.trim();
	if (!body) throw new Error("压缩指令 prompt.md 是空的");
	const extra = customInstructions?.trim();
	return `${FORK_TAG}\n${body}${extra ? `\n\n补充要求（来自 /compact）：${extra}` : ""}`;
}

/** 程序附加的部分要用的输入 */
export interface AppendixInput {
	/** 这次要收的用户原话（collectUserTexts） */
	userTexts: string[];
	/** 上一份摘要不是本扩展写的，但更早的原话已经从会话记录补齐 */
	userTextsComplete?: boolean;
	previousSummary?: string;
	sessionFile?: string;
	fileOps: FileOpsLike;
	/** 会话目录：把改过的文档归一成绝对路径 */
	cwd?: string;
}

/** 程序附加的部分：开头须知里的文档、原话段、记录段、文件清单 */
export interface Appendix {
	verbatimBlock: string;
	recordBlock: string;
	verbatimTotal: number;
	fileLists: { readFiles: string[]; modifiedFiles: string[] };
	docs: string[];
}

export function prepareAppendix(input: AppendixInput, cfg: CompactPromptConfig): Appendix {
	const prev = splitCheckpoint(input.previousSummary);
	const startN = prev.ours ? prev.total : 0;
	const entries: VerbatimEntry[] = [
		...prev.verbatim,
		...input.userTexts.map((text, i) => capEntry({ n: startN + i + 1, text }, cfg)),
	];
	const total = startN + input.userTexts.length;
	const sel = selectVerbatim(entries, total, cfg);
	const carriedFromDefault = !prev.ours && !!input.previousSummary && !input.userTextsComplete;
	const verbatimBlock = sel.kept.length || total ? renderVerbatim(sel.kept, total, carriedFromDefault) : "";

	const lists = fileLists(input.fileOps);
	const rec: string[] = [RECORD_HEADER];
	if (input.sessionFile) rec.push(`完整会话：${input.sessionFile}。需要细节时用窄关键词 grep 这个文件，不要整读。`);
	if (lists.readFiles.length) rec.push(`<read-files>\n${lists.readFiles.join("\n")}\n</read-files>`);
	if (lists.modifiedFiles.length) rec.push(`<modified-files>\n${lists.modifiedFiles.join("\n")}\n</modified-files>`);
	const recordBlock = rec.length > 1 ? rec.join("\n\n") : "";

	return { verbatimBlock, recordBlock, verbatimTotal: total, fileLists: lists, docs: modifiedDocs(lists.modifiedFiles, input.cwd) };
}

// ---------------------------------------------------------------------------
// 压缩这一轮 = 主对话的下一轮
// 记下主对话最近一次请求（before_provider_request）当基准：系统提示、工具、思考强度等会进 prompt 的字段照抄它；
// 消息由 pi-ai 按当前上下文现拼，前面必须和基准逐条一致，多出来的（最后一次回复、工具结果）按正常格式接上，
// 再加一条「写 Summary」，之后的工具往返也照常接在后面。思路借自 pi-prefix-cache-compaction（MIT，github.com/jagdeepsinghdev/pi-prefix-cache-compaction）。
// ---------------------------------------------------------------------------

export type WireApi = "openai-completions" | "anthropic-messages";

export function wireApi(api: unknown): WireApi | undefined {
	return api === "openai-completions" || api === "anthropic-messages" ? api : undefined;
}

/**
 * 会改变模型看到的 prompt 的字段：压缩这一轮必须和主对话一字不差，否则前缀缓存整段失效。
 * 思考强度是最容易踩的：不少模型的聊天模板把它渲染在系统提示最前面（自建 OpenAI 兼容服务实测：只改 reasoning_effort，
 * 6.3 万 token 只剩 2% 命中）；tool_choice:"none" 会让服务端把工具从 prompt 里拿掉（实测冷缓存 0% 命中），所以也不能加。
 */
export const PROMPT_AFFECTING_KEYS = [
	"system",
	"tools",
	"tool_choice",
	"messages",
	"thinking",
	"reasoning",
	"reasoning_effort",
	"enable_thinking",
	"output_config",
	"chat_template_kwargs",
	"chat_template_args",
	"response_format",
	"model",
] as const;

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n");
	return "";
}

/** 系统提示文本：Anthropic 的顶层 system，或 OpenAI 的 system / developer 消息 */
export function payloadSystemText(payload: Record<string, unknown>): string {
	const parts = [contentText(payload?.system)];
	const msgs = payload?.messages;
	if (Array.isArray(msgs)) {
		for (const m of msgs as Array<{ role?: string; content?: unknown }>) {
			if (m?.role === "system" || m?.role === "developer") parts.push(contentText(m.content));
		}
	}
	return parts.filter(Boolean).join("\n");
}

/** 是主对话的真实请求才记：带工具、有对话；pi 默认摘要器、本扩展自己发的都不记 */
export function isCapturablePayload(payload: unknown): boolean {
	if (!payload || typeof payload !== "object") return false;
	const p = payload as Record<string, unknown>;
	const msgs = p.messages;
	if (!Array.isArray(msgs) || msgs.length < 2) return false;
	if (!Array.isArray(p.tools) || p.tools.length === 0) return false;
	const sys = payloadSystemText(p);
	if (sys.includes("context summarization assistant")) return false;
	const last = msgs[msgs.length - 1] as { content?: unknown };
	if (contentText(last?.content).startsWith(FORK_TAG)) return false;
	return true;
}

export class PrefixChangedError extends Error {}

/** 兜底：会进 prompt 的字段和原请求不一样就不发（不一样不是答错，是整段冷启动） */
export function assertPrefixPreserved(captured: Record<string, unknown>, body: Record<string, unknown>, appended: number): void {
	for (const key of PROMPT_AFFECTING_KEYS) {
		if (key === "messages") continue;
		if (JSON.stringify(captured[key]) !== JSON.stringify(body[key])) {
			throw new PrefixChangedError(`${key} 和主对话请求不一致，会接不上前缀缓存`);
		}
	}
	const cm = (captured.messages as unknown[]) ?? [];
	const bm = (body.messages as unknown[]) ?? [];
	if (bm.length !== cm.length + appended) throw new PrefixChangedError("消息条数变了（不只是追加的指令）");
	for (let i = 0; i < cm.length; i++) {
		if (JSON.stringify(cm[i]) !== JSON.stringify(bm[i])) throw new PrefixChangedError(`第 ${i} 条消息变了`);
	}
}

function isSystemMessage(m: unknown): boolean {
	const role = (m as { role?: unknown } | undefined)?.role;
	return role === "system" || role === "developer";
}

/** 比较消息时忽略缓存断点标记（cache_control 跟着「最后一条」走，位置每轮都变） */
function withoutCacheMarks(v: unknown): unknown {
	if (Array.isArray(v)) return v.map(withoutCacheMarks);
	if (v && typeof v === "object") {
		const o: Record<string, unknown> = {};
		for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (k !== "cache_control") o[k] = withoutCacheMarks(x);
		return o;
	}
	return v;
}

/**
 * pi-ai 按当前上下文拼好的请求（built）里，记下的请求（captured）之后多出来的消息：最后一次回复、工具结果……
 * 前面每一条都必须和记下的一样，否则说明上下文变过（压缩、回退、换了转换方式），不拼。
 */
export function newMessagesSince(captured: Record<string, unknown>, built: Record<string, unknown>): unknown[] {
	const cm = (captured.messages as unknown[]) ?? [];
	const bm = (built.messages as unknown[]) ?? [];
	let ci = 0;
	while (ci < cm.length && isSystemMessage(cm[ci])) ci++;
	let bi = 0;
	while (bi < bm.length && isSystemMessage(bm[bi])) bi++;
	const n = cm.length - ci;
	if (bm.length - bi < n) throw new PrefixChangedError("当前上下文比记下的请求还短");
	for (let k = 0; k < n; k++) {
		if (JSON.stringify(withoutCacheMarks(cm[ci + k])) !== JSON.stringify(withoutCacheMarks(bm[bi + k]))) {
			throw new PrefixChangedError(`当前上下文的第 ${k + 1} 条消息和记下的请求对不上`);
		}
	}
	return bm.slice(bi + n);
}

/** 记下的请求 + 之后多出来的消息（最后一次回复、写 Summary 的指令、这一轮的工具往返）；只改输出上限和流式开关 */
export function buildForkBody(captured: Record<string, unknown>, maxTokens: number, newMessages: unknown[]): Record<string, unknown> {
	const body: Record<string, unknown> = { ...captured, messages: [...((captured.messages as unknown[]) ?? []), ...newMessages], stream: true };
	const field = "max_completion_tokens" in captured && !("max_tokens" in captured) ? "max_completion_tokens" : "max_tokens";
	delete body.max_tokens;
	delete body.max_completion_tokens;
	body[field] = maxTokens;
	assertPrefixPreserved(captured, body, newMessages.length);
	return body;
}

// ---------------------------------------------------------------------------
// 组装、调用
// ---------------------------------------------------------------------------

export function assembleCheckpoint(modelText: string, a: Appendix, fallbackReason?: string): string {
	return [MARKER, handoffNote(a.docs, fallbackReason), modelText, a.verbatimBlock, a.recordBlock].filter((s) => s).join("\n\n");
}

/** 分叉没成：正文用 pi 默认压缩写的（去掉它自带的文件清单，用合并过的），须知、原话、清单照样附上 */
export function assembleFallback(piSummary: string, a: Appendix, reason: string): { summary: string; details: CheckpointDetails } {
	const body = piSummary
		.replace(/\n*<(read-files|modified-files)>[\s\S]*?<\/\1>/g, "")
		.trim();
	return {
		summary: assembleCheckpoint(body, a, reason),
		details: {
			xbjCompact: { version: 1, verbatimTotal: a.verbatimTotal, attempts: 0, fallback: reason },
			readFiles: a.fileLists.readFiles,
			modifiedFiles: a.fileLists.modifiedFiles,
		},
	};
}

type TurnBlock = { type: string; text?: string; id?: string; name?: string; arguments?: unknown };
/** 这一轮里的消息，pi 的消息格式 */
export type TurnMessage =
	| { role: "user"; content: TurnBlock[]; timestamp: number }
	| { role: "assistant"; content: TurnBlock[]; stopReason?: string; errorMessage?: string; usage?: unknown }
	| { role: "toolResult"; toolCallId: string; toolName: string; content: TurnBlock[]; isError: boolean; timestamp: number };
export type AssistantReply = Extract<TurnMessage, { role: "assistant" }>;
export interface ToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

/** 这一轮要的两件事：发请求（主对话当前上下文 + messages），执行一个工具 */
export interface TurnDriver {
	send(messages: TurnMessage[], opts: { maxTokens: number }): Promise<AssistantReply>;
	execute(call: ToolCall, reply: AssistantReply): Promise<{ content: TurnBlock[]; isError: boolean }>;
}

function addUsage(a: UsageLike | undefined, b: UsageLike | undefined): UsageLike | undefined {
	if (!a) return b;
	if (!b) return a;
	const out: UsageLike = { ...a };
	for (const [k, v] of Object.entries(b)) {
		const x = out[k];
		if (typeof v === "number" && typeof x === "number") out[k] = x + v;
		else if (v && typeof v === "object" && x && typeof x === "object") out[k] = addUsage(x as UsageLike, v as UsageLike);
		else if (x === undefined) out[k] = v;
	}
	return out;
}

export interface TurnFiles {
	read: Set<string>;
	edited: Set<string>;
}

export type TurnResult = { steps: number; nudges: number; tools: ToolLogEntry[]; files: TurnFiles; usage?: UsageLike } & (
	| { ok: true; text: string }
	| { ok: false; reason: string }
);

const userMessage = (text: string): TurnMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
const textOf = (m: AssistantReply) =>
	m.content
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("\n")
		.trim();

/**
 * 跑完「写 Summary」这一轮：和普通一轮一样，调工具就执行、结果接回去再发，直到模型只输出文字，那段文字就是 Summary。
 * 内容不检查（写什么、多长、动不动文件都由 prompt.md 说）；没输出或被截断就接着提醒，最多 2 次。
 */
export async function runSummaryTurn(driver: TurnDriver, instruction: string, cfg: CompactPromptConfig): Promise<TurnResult> {
	const messages: TurnMessage[] = [userMessage(instruction)];
	const done = { steps: 0, nudges: 0, tools: [] as ToolLogEntry[], files: { read: new Set<string>(), edited: new Set<string>() }, usage: undefined as UsageLike | undefined };
	for (;;) {
		done.steps++;
		const reply = await driver.send(messages, { maxTokens: cfg.maxOutputTokens });
		done.usage = addUsage(done.usage, reply.usage as UsageLike | undefined);
		if (reply.stopReason === "error" || reply.stopReason === "aborted") {
			return { ...done, ok: false, reason: `模型调用失败：${reply.errorMessage ?? reply.stopReason}` };
		}
		messages.push(reply);
		const calls = reply.content.filter((b) => b.type === "toolCall") as unknown as ToolCall[];
		const cut = reply.stopReason === "length";
		let problem = "";
		if (calls.length) {
			const stop = done.steps >= cfg.maxSteps;
			for (const call of calls) {
				// 被截断的回复里参数可能不全，不执行
				const why = cut ? "输出被截断，这次调用没有执行" : stop ? "步数到上限，这次调用没有执行" : "";
				const r = why ? { content: [{ type: "text", text: why }], isError: true } : await driver.execute(call, reply);
				messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: r.content, isError: r.isError, timestamp: Date.now() });
				const path = typeof call.arguments?.path === "string" ? call.arguments.path : undefined;
				done.tools.push({ tool: call.name, arg: String(path ?? call.arguments?.command ?? JSON.stringify(call.arguments ?? {})).slice(0, 200), ok: !r.isError });
				if (path && !r.isError) {
					if (call.name === "read") done.files.read.add(path);
					if (call.name === "edit" || call.name === "write") done.files.edited.add(path);
				}
			}
			if (!stop) continue;
			problem = `已经 ${done.steps} 步了，不要再调用工具`;
		} else if (cut) problem = "上一次输出被截断（撞到输出上限），写短一些";
		else if (!textOf(reply)) problem = "上一次没有输出文字";
		else return { ...done, ok: true, text: textOf(reply) };
		if (done.nudges >= 2) return { ...done, ok: false, reason: problem };
		done.nudges++;
		messages.push(userMessage(`${problem}。请直接输出完整的 Summary。`));
	}
}

/** 这一轮读过 / 改过的文件并进文件清单 */
export function addTurnFiles(fileOps: FileOpsLike, files: TurnFiles): FileOpsLike {
	return { read: new Set([...fileOps.read, ...files.read]), written: new Set(fileOps.written), edited: new Set([...fileOps.edited, ...files.edited]) };
}

/** 这一轮跑成了：拼成要存进会话的 Summary 和记录 */
export function finishSummary(turn: Extract<TurnResult, { ok: true }>, a: Appendix, how: { appended?: number; cold?: string }): { summary: string; details: CheckpointDetails } {
	return {
		summary: assembleCheckpoint(turn.text, a),
		details: {
			xbjCompact: {
				version: 1,
				verbatimTotal: a.verbatimTotal,
				attempts: turn.nudges + 1,
				...how,
				steps: turn.steps,
				...(turn.tools.length ? { tools: turn.tools } : {}),
			},
			readFiles: a.fileLists.readFiles,
			modifiedFiles: a.fileLists.modifiedFiles,
		},
	};
}
