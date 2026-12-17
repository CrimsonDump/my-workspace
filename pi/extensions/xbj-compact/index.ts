/**
 * xbj-compact：接管 pi 的压缩摘要（session_before_compact），用 Claude Code 的做法。
 *
 * - 压缩这一轮就是主对话的下一轮：当前的完整上下文，末尾多一条「写 Summary」的用户消息。
 *   记下主对话最近一次请求当基准，系统提示、工具、思考强度、缓存键照抄它；消息由 pi-ai 按当前上下文现拼，
 *   前面和基准逐条一致才发（服务端前缀缓存接得上），多出来的（最后一次回复、工具结果）按正常格式接在后面。
 * - 用户原话由程序逐字附在 Summary 后面（跨多次压缩累积）；模型照 prompt.md 写 Summary，程序不检查内容；没跑成（没输出、被截断、调了工具）重试一次。
 * - Summary 开头由程序附接手须知：先重读本会话改过的文档、否决过的不选回去、冲突以文件 / 原话为准。
 * - 发不成（还没记下请求、上下文超窗、换过模型、上下文和基准对不上、两次都没跑成）就让 pi 默认压缩写正文，
 *   须知、原话、文件清单照样附上，并提示原因；pi 默认压缩也失败就完全交回 pi。
 * - 自动压缩连续失败 stopAfterFailures 次就停下这一轮（防止失败后照常干活、再触发压缩的循环）
 * - 排查用：环境变量 XBJ_COMPACT_DUMP=<目录> 时，把压缩那一轮实际发出的请求体存成 compact-<时间>.json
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
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { compact, convertToLlm } from "@earendil-works/pi-coding-agent";
import {
	type AppendixInput,
	type CallModel,
	type WireApi,
	assembleFallback,
	buildForkBody,
	collectUserTexts,
	findPreviousDetails,
	isCapturablePayload,
	loadConfig,
	mergeFileOps,
	newMessagesSince,
	prepareAppendix,
	prepareRequest,
	runCheckpoint,
	splitCheckpoint,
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

function replyOf(msg: { content: Array<{ type: string; text?: string }>; usage?: unknown; stopReason?: string; errorMessage?: string }) {
	const text = msg.content
		.filter((c) => c.type === "text")
		.map((c) => c.text ?? "")
		.join("\n");
	const toolCalls = msg.content.filter((c) => c.type === "toolCall").length;
	return { text, usage: msg.usage as Record<string, unknown>, stopReason: msg.stopReason, errorMessage: msg.errorMessage, toolCalls };
}

export default function (pi: ExtensionAPI): void {
	const config = () => loadConfig((pi.getSettings() as { xbjCompact?: unknown }).xbjCompact);
	const captures = new Map<string, Capture>();
	/** 正在发本扩展自己的请求的会话：这期间的 before_provider_request 不记 */
	const inFlight = new Set<string>();
	let consecutiveFailures = 0;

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
		const input: AppendixInput = {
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

		/** 分叉没成：正文让 pi 默认压缩写，须知、原话、清单照样附上。返回 undefined = 完全交回 pi */
		const fallback = async (why: string, level: "info" | "warning") => {
			if (signal.aborted) return;
			ctx.ui.notify(`xbj-compact：${why}，正文改由 pi 默认压缩写`, level);
			const old = splitCheckpoint(preparation.previousSummary);
			const retry = (pi.getSettings() as { retry?: { enabled?: boolean; maxRetries?: number; baseDelayMs?: number } }).retry;
			inFlight.add(id);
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
					{ enabled: retry?.enabled ?? true, maxRetries: retry?.maxRetries ?? 3, baseDelayMs: retry?.baseDelayMs ?? 2000 },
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
			}
		};

		const tpl = loadPromptTemplate();
		if (!tpl.text) return fallback(tpl.error ?? "读不了压缩指令", "warning");

		const cap = captures.get(id);
		const api = wireApi(model.api);
		let skip: string | undefined;
		if (reason === "overflow") skip = "上下文已超窗";
		else if (!cap) skip = "还没有记下主对话的请求";
		else if (cap.stale) skip = "上次压缩后还没有新的请求";
		else if (cap.modelKey !== modelKey(model)) skip = "压缩用的模型和记下的请求不是同一个";
		else if (!api || api !== cap.api) skip = "接口类型不支持";
		if (skip || !cap || !api) return fallback(skip ?? "条件不满足", "info");

		try {
			// 当前上下文：和主对话下一轮要发的一样（主对话也是 buildSessionProjection → convertToLlm）
			const current = convertToLlm(ctx.sessionManager.buildSessionProjection().messages);
			const req = prepareRequest({ ...input, customInstructions, promptTemplate: tpl.text }, cfg);
			let appended = 0;
			const callModel: CallModel = async (instruction, opts) => {
				inFlight.add(id);
				try {
					// pi 自己的发送通道（鉴权、会话头和主对话一样）。pi-ai 按当前上下文拼出请求后，
					// 系统提示、工具等照抄记下的请求，只取它记下之后多出来的消息，末尾加指令
					const stream = ctx.modelRegistry.streamSimple(
						model,
						{ systemPrompt: "", messages: current },
						{
							maxTokens: opts.maxTokens,
							signal,
							sessionId: id,
							onPayload: (built: unknown) => {
								const extra = newMessagesSince(cap.payload, built as Record<string, unknown>);
								appended = extra.length;
								const body = buildForkBody(cap.payload, api, instruction, opts.maxTokens, extra);
								dumpBody(body);
								return body;
							},
						},
					);
					return replyOf(await stream.result());
				} finally {
					inFlight.delete(id);
				}
			};
			const result = await runCheckpoint(callModel, req, cfg);
			if (!result.ok) return fallback(result.reason, "warning");
			result.details.xbjCompact.appended = appended;
			return {
				compaction: {
					summary: result.summary,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					usage: result.usage as never,
					details: result.details,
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
