/**
 * xbj-compact：接管 pi 的压缩摘要（session_before_compact），用 Claude Code 的做法。
 *
 * - 压缩这一轮就是主对话的下一轮：当前的完整上下文，末尾多一条「写 Summary」的用户消息。
 *   记下主对话最近一次请求当基准，系统提示、工具、思考强度、缓存键照抄它；消息由 pi-ai 按当前上下文现拼，
 *   前面和基准逐条一致才发（服务端前缀缓存接得上），多出来的（最后一次回复、工具结果）按正常格式接在后面。
 * - 这一轮和普通一轮一样能用 read / bash / edit / write：调了就执行、结果接回去再发，直到模型只输出文字，那段文字就是 Summary。
 *   要不要动文件、写什么全由 prompt.md 说，程序不检查；没输出或被截断就接着提醒，最多 2 次。
 *   这一轮不写进会话；调过的工具记在压缩记录的 details.xbjCompact.tools，改过文件会弹提示。
 *   注意：这一轮的工具调用不经过别的扩展的 tool_call / tool_result 钩子，扩展注册的工具也用不了。
 * - 用户原话由程序逐字附在 Summary 后面（跨多次压缩累积）。
 * - Summary 开头由程序附接手须知：先重读本会话改过的文档、否决过的不选回去、冲突以文件 / 原话为准。
 * - 记下的主对话请求只用来让请求一字不差、接上前缀缓存。没记下（刚打开、/reload 过、上次压缩后还没发过、换过模型）
 *   就用 pi-ai 按当前会话现拼的请求，照样自己写；details.xbjCompact.cold 记原因。
 * - 写不成（上下文超窗、读不了 prompt.md、提醒后仍没跑成、出错）才让 pi 默认压缩写正文，
 *   须知、原话、文件清单照样附上，并提示原因；pi 默认压缩也失败就完全交回 pi。
 * - 压缩时状态栏每秒刷新进度（秒数、第几次请求、已输出多少字、在跑哪个工具）。
 * - 屏幕上把 Summary 里附的用户原话折成一行（registerMarkdownTransformer，只改显示）。
 * - 自动压缩连续失败 stopAfterFailures 次就停下这一轮（防止失败后照常干活、再触发压缩的循环）
 * - 排查用：环境变量 XBJ_COMPACT_DUMP=<目录> 时，把压缩那一轮实际发出的每个请求体存成 compact-<时间>.json
 *   （主对话的请求 what-model-sees 会记，压缩这一轮它看不到）
 *
 * 配置（settings.json 顶层 "xbjCompact"，默认关）：
 *   { "enabled": false, "maxOutputTokens": 32768, ... }
 *   全部键见 core.ts 的 DEFAULT_CONFIG。
 * 压缩指令只在同目录的 prompt.md：整个文件原样就是追加的那条用户消息，没有设置段和占位符，随便改。
 *
 * 设计与离线回放：pi/docs/xbj-compact-plan.md
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { retryAssistantCall } from "@earendil-works/pi-ai";
import {
	compact,
	convertToLlm,
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	type AppendixInput,
	type TurnDriver,
	PrefixChangedError,
	type WireApi,
	addTurnFiles,
	assembleFallback,
	buildForkBody,
	collectUserTexts,
	findPreviousDetails,
	finishSummary,
	foldForDisplay,
	isCapturablePayload,
	loadConfig,
	mergeFileOps,
	newMessagesSince,
	prepareAppendix,
	runSummaryTurn,
	splitCheckpoint,
	summaryInstruction,
	wireApi,
} from "./core.ts";

/** 主对话最近一次真实请求 */
interface Capture {
	payload: Record<string, unknown>;
	modelKey: string;
	api: WireApi;
	/** 之后压缩过、还没有新请求：记下的前缀已经不是现在的上下文 */
	stale: boolean;
}

type ModelLike = { provider?: string; id?: string; api?: unknown };

const modelKey = (m: ModelLike | undefined) => (m ? `${m.provider ?? ""}/${m.id ?? ""}` : "");

function dumpBody(body: unknown): void {
	const dir = process.env.XBJ_COMPACT_DUMP;
	if (!dir) return;
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `compact-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), JSON.stringify(body, null, 1));
	} catch {
		// 排查用，写不了不影响压缩
	}
}

/** 压缩指令：只认同目录的 prompt.md，每次压缩现读（改了不用重启 pi） */
const PROMPT_FILE = join(dirname(fileURLToPath(import.meta.url)), "prompt.md");

function loadPromptTemplate(): { text?: string; error?: string } {
	try {
		const text = readFileSync(PROMPT_FILE, "utf8");
		return text.trim() ? { text } : { error: `压缩指令文件是空的：${PROMPT_FILE}` };
	} catch (e) {
		return { error: `读不了压缩指令文件 ${PROMPT_FILE}：${e instanceof Error ? e.message : String(e)}` };
	}
}

/** 这一轮能用的工具：pi 自带的四个，主对话里关掉的不给 */
function turnTools(ctx: ExtensionContext, active: string[], shell: { shellPath?: string; commandPrefix?: string }) {
	const defs = [
		createReadToolDefinition(ctx.cwd),
		createBashToolDefinition(ctx.cwd, shell),
		createEditToolDefinition(ctx.cwd),
		createWriteToolDefinition(ctx.cwd),
	] as unknown as Array<{ name: string; execute: (...args: unknown[]) => unknown }>;
	return defs
		.filter((d) => active.includes(d.name))
		.map((d) => ({ ...d, execute: (id: unknown, args: unknown, signal: unknown, onUpdate: unknown) => d.execute(id, args, signal, onUpdate, ctx) }));
}

/** 状态栏里每秒刷新的进度；不这样做，压缩那几分钟看起来像卡住了 */
function progressLine(ctx: ExtensionContext) {
	const start = Date.now();
	let doing = "准备";
	let chars = 0;
	const show = () =>
		ctx.ui.setStatus("xbj-compact", `压缩中 ${Math.round((Date.now() - start) / 1000)} 秒 · ${doing}${chars ? ` · 已输出 ${chars} 字` : ""}`);
	const timer = setInterval(show, 1000);
	timer.unref?.();
	show();
	return {
		set(text: string) {
			doing = text;
			chars = 0;
			show();
		},
		/** 看着流往前走，原样返回同一个流 */
		async watch<S extends AsyncIterable<{ type: string; delta?: unknown }>>(stream: S): Promise<S> {
			for await (const e of stream) if (e.type.endsWith("_delta") && typeof e.delta === "string") chars += e.delta.length;
			return stream;
		},
		stop() {
			clearInterval(timer);
			ctx.ui.setStatus("xbj-compact", undefined);
		},
	};
}

export default function (pi: ExtensionAPI): void {
	const config = () => loadConfig((pi.getSettings() as { xbjCompact?: unknown }).xbjCompact);
	const captures = new Map<string, Capture>();
	/** 正在发本扩展自己的请求的会话：这期间的 before_provider_request 不记 */
	const inFlight = new Set<string>();
	let consecutiveFailures = 0;

	// 只改屏幕显示：几十条用户原话展开来像刚发了一堆消息，折成一行。存的和发给模型的都不变
	pi.registerMarkdownTransformer((markdown) => foldForDisplay(markdown), { messageTypes: ["summary"] });

	pi.on("before_provider_request", (event, ctx) => {
		const cfg = config();
		if (!cfg.enabled) return;
		const id = ctx.sessionManager.getSessionId();
		if (inFlight.has(id)) return;
		const api = wireApi((ctx.model as ModelLike | undefined)?.api);
		if (!api || !isCapturablePayload(event.payload)) return;
		captures.set(id, {
			payload: structuredClone(event.payload as Record<string, unknown>),
			modelKey: modelKey(ctx.model as ModelLike | undefined),
			api,
			stale: false,
		});
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		captures.delete(ctx.sessionManager.getSessionId());
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const cfg = config();
		if (!cfg.enabled) return;
		const model = ctx.model as (ModelLike & Parameters<typeof ctx.modelRegistry.streamSimple>[0]) | undefined;
		if (!model) return;
		const { preparation, branchEntries, customInstructions, signal, reason } = event;
		const id = ctx.sessionManager.getSessionId();

		const prev = findPreviousDetails(branchEntries as unknown as Array<Record<string, unknown>>);
		let input: AppendixInput = {
			...collectUserTexts(
				[...preparation.messagesToSummarize, ...preparation.turnPrefixMessages],
				preparation.previousSummary,
				branchEntries as unknown as Array<Record<string, unknown>>,
				preparation.firstKeptEntryId,
			),
			previousSummary: preparation.previousSummary,
			sessionFile: ctx.sessionManager.getSessionFile(),
			fileOps: mergeFileOps(preparation.fileOps, prev),
			cwd: ctx.cwd,
		};

		const settings = pi.getSettings() as {
			retry?: { enabled?: boolean; maxRetries?: number; baseDelayMs?: number };
			shellPath?: string;
			shellCommandPrefix?: string;
		};
		const retry = { enabled: settings.retry?.enabled ?? true, maxRetries: settings.retry?.maxRetries ?? 3, baseDelayMs: settings.retry?.baseDelayMs ?? 2000 };

		/** 分叉没成：正文让 pi 默认压缩写，须知、原话、清单照样附上。返回 undefined = 完全交回 pi */
		const fallback = async (why: string, level: "info" | "warning") => {
			if (signal.aborted) return;
			ctx.ui.notify(`xbj-compact：${why}，正文改由 pi 默认压缩写`, level);
			const old = splitCheckpoint(preparation.previousSummary);
			inFlight.add(id);
			const progress = progressLine(ctx);
			progress.set("pi 默认压缩在写 Summary");
			try {
				const r = await compact(
					// 上一份是本扩展写的就只给正文：须知和原话由程序附，不让模型再抄一遍
					{ ...preparation, previousSummary: old.ours ? old.modelPart || undefined : preparation.previousSummary },
					model,
					undefined,
					undefined,
					customInstructions,
					signal,
					pi.getThinkingLevel(),
					(m, c, o) => ctx.modelRegistry.streamSimple(m, c, o),
					undefined,
					retry,
				);
				const out = assembleFallback(r.summary, prepareAppendix(input, cfg), why);
				return {
					compaction: {
						summary: out.summary,
						firstKeptEntryId: r.firstKeptEntryId,
						tokensBefore: r.tokensBefore,
						usage: r.usage,
						details: out.details,
					},
				};
			} catch (error) {
				if (!signal.aborted) {
					const message = error instanceof Error ? error.message : String(error);
					ctx.ui.notify(`xbj-compact：调 pi 默认压缩出错（${message}），完全交回 pi`, "warning");
				}
				return;
			} finally {
				inFlight.delete(id);
				progress.stop();
			}
		};

		const tpl = loadPromptTemplate();
		if (!tpl.text) return fallback(tpl.error ?? "读不了压缩指令", "warning");

		if (reason === "overflow") return fallback("上下文已超窗", "info");

		// 记下的请求只是为了一字不差、接得上前缀缓存；没有它（刚打开或 /reload 过、换过模型……）就直接用 pi-ai 按当前会话拼的
		const cap = captures.get(id);
		let base: Capture | undefined;
		let cold: string | undefined;
		if (!cap) cold = "还没有记下主对话的请求";
		else if (cap.stale) cold = "上次压缩后还没有新的请求";
		else if (cap.modelKey !== modelKey(model)) cold = "换过模型";
		else if (wireApi(model.api) !== cap.api) cold = "换过接口类型";
		else base = cap;

		let progress: ReturnType<typeof progressLine> | undefined;
		try {
			// 当前上下文：和主对话下一轮要发的一样（主对话也是 buildSessionProjection → convertToLlm）
			const current = convertToLlm(ctx.sessionManager.buildSessionProjection().messages);
			const instruction = summaryInstruction(tpl.text, customInstructions);
			const tools = turnTools(ctx, pi.getActiveTools(), { shellPath: settings.shellPath, commandPrefix: settings.shellCommandPrefix });
			let appended: number | undefined;
			let step = 0;
			const level = pi.getThinkingLevel();
			const driver: TurnDriver = {
				// pi 自己的发送通道（鉴权、会话头和主对话一样）。pi-ai 按当前上下文 + 这一轮的消息拼出请求后，
				// 系统提示、工具等照抄记下的请求，只取它记下之后多出来的消息接在后面
				send: (messages, opts) =>
					retryAssistantCall(
						async () => {
							progress?.set(`第 ${++step} 次请求`);
							const stream = ctx.modelRegistry.streamSimple(
								model,
								{ systemPrompt: "", messages: [...current, ...(messages as unknown as typeof current)] },
								{
									maxTokens: opts.maxTokens,
									signal,
									sessionId: id,
									reasoning: level === "off" ? undefined : level,
									onPayload: (built: unknown) => {
										let body = built as Record<string, unknown>;
										if (base) {
											try {
												const extra = newMessagesSince(base.payload, body);
												appended ??= extra.length - 1;
												body = buildForkBody(base.payload, opts.maxTokens, extra);
											} catch (e) {
												// 只在第一步改用现拼的；中途对不上是出错
												if (!(e instanceof PrefixChangedError) || appended !== undefined) throw e;
												base = undefined;
												cold = e.message;
											}
										}
										dumpBody(body);
										return body;
									},
								},
							);
							await progress?.watch(stream);
							return stream.result();
						},
						retry,
						signal,
					) as unknown as ReturnType<TurnDriver["send"]>,
				execute: async (call, reply) => {
					if (!tools.some((t) => t.name === call.name)) {
						return { content: [{ type: "text", text: `写 Summary 这一轮只能用：${tools.map((t) => t.name).join("、")}` }], isError: true };
					}
					progress?.set(`${call.name} ${String(call.arguments?.path ?? call.arguments?.command ?? "").replace(/\s+/g, " ").slice(0, 60)}`);
					const out = await runToolCall(call as never, { tools: tools as never, assistantMessage: reply as never, context: { systemPrompt: "", messages: [] } as never, signal });
					return { content: out.result.content as never, isError: out.isError };
				},
			};
			inFlight.add(id);
			progress = progressLine(ctx);
			let turn: Awaited<ReturnType<typeof runSummaryTurn>>;
			try {
				turn = await runSummaryTurn(driver, instruction, cfg);
			} finally {
				inFlight.delete(id);
				progress.stop();
			}
			// 没跑成也可能已经改过文件：清单照样带上
			input = { ...input, fileOps: addTurnFiles(input.fileOps, turn.files) };
			if (turn.files.edited.size) ctx.ui.notify(`xbj-compact：写 Summary 时改了文件：${[...turn.files.edited].join("、")}`, "info");
			if (!turn.ok) return fallback(turn.reason, "warning");
			const out = finishSummary(turn, prepareAppendix(input, cfg), base ? { appended } : { cold });
			return {
				compaction: {
					summary: out.summary,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					usage: turn.usage as never,
					details: out.details,
				},
			};
		} catch (error) {
			return fallback(`出错：${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	});

	pi.on("session_compact", async (_event, ctx) => {
		consecutiveFailures = 0;
		const cap = captures.get(ctx.sessionManager.getSessionId());
		if (cap) cap.stale = true;
	});

	pi.on("session_compact_failed", async (event, ctx) => {
		const cfg = config();
		if (!cfg.enabled || cfg.stopAfterFailures <= 0) return;
		if (event.aborted || event.reason === "manual") return;
		consecutiveFailures++;
		if (consecutiveFailures < cfg.stopAfterFailures) return;
		consecutiveFailures = 0;
		ctx.ui.notify(
			`自动压缩连续失败 ${cfg.stopAfterFailures} 次（${event.errorMessage ?? "原因未知"}），已停下这一轮，避免反复重试。处理后用 /compact 手动压缩再继续。`,
			"error",
		);
		ctx.abort();
	});
}
