/**
 * xbj-compact 核心逻辑：不依赖 pi 运行时（只有类型），扩展（index.ts）和离线回放共用这一份。
 *
 * Summary 全部由模型按 prompt.md 写：写什么、多长、分几节、动不动文件，程序不附加任何内容、不检查。
 * 程序只管三件事：
 *   - 把压缩这一轮当成主对话的下一轮发出去（记下主对话最近一次请求当基准，前缀一字不差，服务端缓存接得上）；
 *   - 执行这一轮模型调的工具（read / bash / edit / write，主对话开着的）；
 *   - 把这一轮的执行情况记进 details（会话里没有这一轮，调过什么只在这里查得到）。
 *
 * 写法（Claude Code 的做法）：压缩这一轮就是主对话的下一轮，只是末尾多一条「写 Summary」的用户消息（prompt.md 原样）。
 * 系统提示、工具、思考强度和之前的消息跟主对话一个字节都不差。模型不再调工具、输出的那段文字就是 Summary，原样存进会话。
 * 发不成就让 pi 默认压缩写正文，程序一行不加；这也失败就完全交回 pi。
 *
 * 设计见 pi/docs/xbj-compact-plan.md（§1–§8 是转文本写法的历史；§9 fork 写法）。
 */

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export interface CompactPromptConfig {
	enabled: boolean;
	/** 写 Summary 这一轮的输出上限（含思考） */
	maxOutputTokens: number;
	/** 写 Summary 这一轮最多发几次请求（每调一批工具就多一次）：只防死循环，到了就要求直接输出 */
	maxSteps: number;
	/** 自动压缩连续失败几次就停下这一轮（0 = 不管） */
	stopAfterFailures: number;
}

export const DEFAULT_CONFIG: CompactPromptConfig = {
	enabled: false,
	maxOutputTokens: 32768,
	maxSteps: 60,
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

export interface UsageLike {
	[k: string]: unknown;
}

// ---------------------------------------------------------------------------
// prompt
// ---------------------------------------------------------------------------

/** 追加的那条用户消息：prompt.md 原样，/compact 带的补充要求接在后面 */
export function summaryInstruction(template: string, customInstructions?: string): string {
	const body = template.trim();
	if (!body) throw new Error("压缩指令 prompt.md 是空的");
	const extra = customInstructions?.trim();
	return extra ? `${body}\n\n${extra}` : body;
}

// ---------------------------------------------------------------------------
// 记录（details）：压缩这一轮不写进会话，调过的工具只在这里查得到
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
		/** 记下的主对话请求之后多出来、按正常格式接上的消息条数（最后一次回复、工具结果……） */
		appended?: number;
		/** 没用记下的请求、按当前会话现拼的原因（不影响内容，只是前缀缓存不一定接得上） */
		cold?: string;
		/** 写 Summary 这一轮发了几次请求 */
		steps?: number;
		/** 这一轮调过的工具 */
		tools?: ToolLogEntry[];
		/** 正文由 pi 默认压缩写成时，分叉没成的原因 */
		fallback?: string;
	};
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

/**
 * 是主对话的真实请求才记：带工具、有对话；pi 默认摘要器的不记。
 * 本扩展自己发的请求由 index.ts 的 inFlight 挡住（压缩期间不记），见那边的注释。
 */
export function isCapturablePayload(payload: unknown): boolean {
	if (!payload || typeof payload !== "object") return false;
	const p = payload as Record<string, unknown>;
	const msgs = p.messages;
	if (!Array.isArray(msgs) || msgs.length < 2) return false;
	if (!Array.isArray(p.tools) || p.tools.length === 0) return false;
	const sys = payloadSystemText(p);
	if (sys.includes("context summarization assistant")) return false;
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

/** 分叉没成：正文用 pi 默认压缩写的，原样返回，程序一行不加 */
export function assembleFallback(piSummary: string, reason: string): { summary: string; details: CheckpointDetails } {
	return {
		summary: piSummary,
		details: { xbjCompact: { version: 1, fallback: reason } },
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

/** 这一轮跑成了：模型输出的那段文字原样就是 Summary，details 记执行情况 */
export function finishSummary(turn: Extract<TurnResult, { ok: true }>, how: { appended?: number; cold?: string }): { summary: string; details: CheckpointDetails } {
	return {
		summary: turn.text,
		details: {
			xbjCompact: {
				version: 1,
				...how,
				steps: turn.steps,
				...(turn.tools.length ? { tools: turn.tools } : {}),
			},
		},
	};
}
