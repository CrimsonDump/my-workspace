/**
 * xbj-session — orchestrate background pi sessions over bg-broker sockets.
 * (replaces the retired zpi; design: pi/docs/xbj-session-design.md)
 *
 * Every background session is a headless `pi --mode rpc --session-id <sid>`
 * process held by its own detached bg-broker (bg_broker.py in this package:
 * setsid, no tty, no zellij). The broker serves $XBJ_SESSION_BROKER_DIR/<sid>.sock;
 * client lines are forwarded verbatim to pi stdin, pi's JSONL event stream is
 * broadcast to every connected client. Brokers survive the caller, its shell,
 * its zellij and any pane/tab closure — only an explicit stop (or idle
 * timeout, via reconcile) ends them.
 *
 * Four tools, available in every session (background children included):
 *   open_session:  spawn a broker with the task as the first prompt. The task
 *                  text is delivered VERBATIM — no reporting boilerplate is
 *                  appended (2026-12-16 修订 3: how a child reports back is
 *                  the spawner's prompt business). Only parentSid is recorded
 *                  (for send_msg(target="parent") resolution).
 *   send_msg:      deliver a message over the socket — prompt when the target
 *                  is idle, steer mid-run; a stopped session wakes (same sid
 *                  reopens the session file, message as the first prompt).
 *   list_session:  reconcile + list live/stopped sessions.
 *   close_session: stop a session (SIGTERM the broker process group: broker
 *                  and pi exit gracefully, the pi session file survives);
 *                  closing a stopped entry retires it.
 *
 * All lifecycle logic (registry read-merge-write, spawn, wake, pid-guarded
 * kill, reconcile/retire) lives in the python package — bg_broker.py plus the
 * pibg CLI — and the tools simply exec `pibg <subcommand>`: one
 * implementation shared with CC sessions and plain shells, tested once.
 * Nesting is guarded by maxDepth (default 3) through XBJ_SESSION_DEPTH, which
 * brokers inject into their pi child. No slash commands (2026-12-16 用户定:
 * list_session already covers /zpi's job).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// ---------------------------------------------------------------------------
// pibg CLI location: env override > ~/.local/bin/pibg (install.sh symlinks
// the repo copy there, so repo edits are live) > PATH. pibg locates this
// package's bg_broker.py relative to its own realpath, so a symlinked or
// repo-path invocation both work.
// ---------------------------------------------------------------------------

function pibgCommand(): string {
	const fromEnv = process.env.XBJ_SESSION_PIBG;
	if (fromEnv) return fromEnv;
	const standard = path.join(os.homedir(), ".local", "bin", "pibg");
	try {
		fs.accessSync(standard, fs.constants.X_OK);
		return standard;
	} catch {
		return "pibg";
	}
}

interface PibgRun {
	stdout: string;
	stderr: string;
}

/** Run pibg; a nonzero exit (pibg `die()`s on hard errors) becomes a tool error. */
async function runPibg(pi: ExtensionAPI, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<PibgRun> {
	const r = await pi.exec(pibgCommand(), args, { timeout: timeoutMs, signal });
	const stdout = (r.stdout ?? "").trim();
	const stderr = (r.stderr ?? "").trim();
	if (r.code !== 0) {
		throw new Error(stderr || stdout || `pibg ${args[0]} 退出码 ${r.code}`);
	}
	return { stdout, stderr };
}

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// 后台会话自动命名（2026-12-18 用户定，见工厂内 agent_settled 块）：首轮后
// 用当前模型侧调把任务总结成短名，pibg rename --auto 写登记表——只动
// nameSource=auto（占位名）的条目，用户起过名的绝不碰。

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((b) => b && typeof b === "object" && (b as { type?: string }).type === "text")
			.map((b) => String((b as { text?: string }).text ?? ""))
			.join(" ");
	}
	return "";
}

const AUTONAME_LOG = path.join(os.homedir(), ".pi", "agent", "xbj-session", "logs", "autoname.log");
function autonameLog(sid: string, msg: string): void {
	try {
		fs.mkdirSync(path.dirname(AUTONAME_LOG), { recursive: true });
		fs.appendFileSync(AUTONAME_LOG, `[${new Date().toISOString()}] ${sid} ${msg}\n`);
	} catch {
		/* 日志失败不影响会话 */
	}
}

/** 模型侧调：首条用户消息（+助手首轮回应节选）换一个 ≤12 字短名；不进主对话。 */
async function summarizeTitle(
	ctx: { model?: unknown; modelRegistry: unknown },
	sessionId: string | undefined,
	firstUser: string,
	firstReply: string,
): Promise<string> {
	const model = ctx.model;
	if (!model) return "";
	// complete 走 pi 自己的模型层（带重试/鉴权）；reasoningEffort 压低思考档
	// （MaaS 不发 effort 会按 max 想——起个名不值得想 4000 token）
	const registry = ctx.modelRegistry as {
		complete: (m: unknown, c: unknown, o?: unknown) => Promise<{ content?: unknown; stopReason?: string; errorMessage?: string }>;
	};
	const out = await registry.complete(
		model,
		{
			systemPrompt:
				"你给 AI 编程助手的会话起名。读用户请求与助手回应，输出一个不超过 12 个字的中文短语，概括这个会话在做什么（做什么事/查什么/修什么）。只输出名字本身：不带引号、标点、前缀或任何解释。",
			messages: [
				{
					role: "user",
					content: `用户请求：\n${firstUser.slice(0, 1500)}\n\n助手回应（节选）：\n${firstReply.slice(0, 800)}`,
					timestamp: Date.now(),
				},
			],
		},
		{ signal: AbortSignal.timeout(60_000), reasoningEffort: "low", sessionId },
	);
	if (out.stopReason === "error" || out.stopReason === "aborted") {
		throw new Error(`模型侧调未成功（stopReason=${out.stopReason}${out.errorMessage ? `: ${out.errorMessage}` : ""}）`);
	}
	return messageText(out.content);
}

/** 模型输出的名字归一化：取首行、剥引导词/引号/尾标点、空白折叠、≤32 字符（同 pibg rename 校验）。 */
function sanitizeTitle(raw: string): string {
	const s = (raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] ?? "")
		.replace(/^(名字|会话名|标题|name)\s*[:：]\s*/, "")
		.replace(/^["'「『《]+/, "")
		.replace(/["'」』》。.，,！!？?~～\s]+$/, "")
		.replace(/["「」]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return Array.from(s).slice(0, 32).join("");
}

async function autoname(
	pi: ExtensionAPI,
	ctx: { model?: unknown; modelRegistry: unknown; sessionManager: { buildSessionProjection: () => { messages: { role: string; content: unknown }[] }; getSessionId: () => string | undefined }; ui?: { notify: (m: string, l?: string) => void } },
	sid: string,
): Promise<boolean> {
	const msgs = ctx.sessionManager.buildSessionProjection().messages;
	const firstUser = msgs.find((m) => m.role === "user");
	const userText = firstUser ? messageText(firstUser.content).trim() : "";
	if (!userText) {
		autonameLog(sid, "skip: 还没有用户消息");
		return false;
	}
	const model = ctx.model as { provider?: string; id?: string } | undefined;
	if (!model) {
		autonameLog(sid, "skip: ctx.model 为空");
		return false;
	}
	const firstReply = messageText((msgs.find((m) => m.role === "assistant") ?? {}).content);
	autonameLog(sid, `start: model=${model.provider}/${model.id} user=${JSON.stringify(userText.slice(0, 60))}`);
	const name = sanitizeTitle(await summarizeTitle(ctx, ctx.sessionManager.getSessionId(), userText, firstReply));
	if (!name) {
		autonameLog(sid, "skip: 模型返回空名字");
		return false;
	}
	const r = await runPibg(pi, ["rename", "--auto", sid, name], 30_000);
	autonameLog(sid, `done: name=${JSON.stringify(name)} pibg=${JSON.stringify(r.stdout || r.stderr)}`);
	ctx.ui?.notify?.(`会话已自动命名：「${name}」`, "info");
	return true;
}

// ---------------------------------------------------------------------------

export default async function (pi: ExtensionAPI) {
	// 客户端接管模式（native-attach，2026-12-17）：XBJ_SESSION_ATTACH_SOCKET
	// 存在 = 本进程是 pibg attach 起的真 pi 客户端（dist/cli.js --no-session）。
	// 一次性 patch InteractiveMode.prototype.run，把 runtimeHost 换成 RPC 背书
	// 的 RemoteRuntime——本地扩展原生加载与渲染（/seen 全屏、自定义 footer/
	// 编辑器、键位全部走 pi 自己的代码路径）。不注册四工具（无本地模型，
	// 避免双载）。工厂是 await 的（loader.js:561），patch 在 IM 构造前落地。
	if (process.env.XBJ_SESSION_ATTACH_SOCKET) {
		const mod = (await import("./client/takeover.mjs")) as {
			installClientTakeover: () => Promise<void>;
		};
		await mod.installClientTakeover();
		return;
	}

	// pi 续会话族原生化（2026-12-18，用户定：原生的功能就用原生）：
	// XBJ_SESSION_HANDOFF_OUT 存在 = 本进程是 pibg resume / continue /
	// session 起的真 pi 客户端（-r 选择器 / -c findMostRecentSession /
	// --session-id findById / --session resolveSessionPath+fork 确认，全在
	// createSessionManager 里原生跑完——本工厂之前的阶段）。工厂在 IM 构造
	// 前装交接 patch：IM.run 拿到原生解析好的会话后把 {sid, sessionFile,
	// cwd} 写进交接文件干净退出，托管交给 pibg（ensure_hosted → attach）。
	// 不注册四工具（本进程不跑会话，双载无意义）。
	if (process.env.XBJ_SESSION_HANDOFF_OUT) {
		const mod = (await import("./client/handoff.mjs")) as {
			installResumeHandoff: () => Promise<void>;
		};
		// 安装失败宁可响亮死掉也不静默前台裸跑（托管承诺不能无声失效）。
		// 此时选择器已跑完（工厂在它之后），exit(1) 用户重跑即可。
		try {
			await mod.installResumeHandoff();
		} catch (err) {
			console.error("handoff: 交接安装失败，中止（不静默前台跑）:", err instanceof Error ? err.stack : err);
			process.exit(1);
		}
		return;
	}

	// 触发规则写进 description（自定义开头启用后 pi 不再生成 <tools>/<rules> 段，
	// promptSnippet/promptGuidelines 模型看不到——2026-12-16 用户定）；会话名 /
	// 深度上限 / 唤醒语义在结果与拒绝错误里按次交付

	// --- 后台会话自动命名（2026-12-18 用户定）---------------------------
	// XBJ_SESSION_SESSION_ID 存在 = 本进程是 broker 托管的后台会话（客户端
	// 接管 / resume 交接进程在上面已早退，到不了这里）。首个非中止的
	// agent_settled 后，用当前模型做一次侧调（不经主对话：不进上下文、不碰
	// 缓存），把任务总结成 ≤12 字短名写进登记表——pibg rename --auto 只动
	// nameSource=auto（占位名）的条目，用户起过名（-n / Ctrl+R / pibg rename）
	// 的绝不碰。一次性：本进程无论成败只试一次（失败等下次唤醒的新进程再
	// 试）；fire-and-forget，不阻塞 settled 事件（send --wait 等它回家）。
	const hostedSid = process.env.XBJ_SESSION_SESSION_ID;
	if (hostedSid) {
		let attempts = 0;
		let done = false;
		pi.on("agent_settled", (event, ctx) => {
			if (done || attempts >= 3 || event.aborted) return;
			attempts += 1;
			void autoname(pi, ctx, hostedSid)
				.then((ok) => {
					if (ok) done = true;
				})
				.catch((err) => {
					/* 起名失败不影响会话：占位名还在，下一轮 settle / 下次唤醒再试 */
					autonameLog(hostedSid, `failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
				});
		});
	}

	// --- open_session (available in every session, depth-guarded in pibg) -----

	pi.registerTool({
		name: "open_session",
		label: "新开后台 pi 会话",
		description:
			"新开一个 pi 子会话（无头后台常驻，broker+socket 托管，与 zellij 无关）并派发任务，立即开始工作；可嵌套但有深度上限。想并行 / 开 subagent / 用户要开新会话时用它。",
		parameters: Type.Object({
			task: Type.String({
				description: "任务提示词：写清目标、约束、收尾要求。原样投递，不追加任何回报约定——要子会话回报就在这里写明",
			}),
			name: Type.Optional(Type.String({ description: "短名（send_msg / close_session 的 target）" })),
			cwd: Type.Optional(Type.String({ description: "工作目录（默认当前）" })),
			model: Type.Optional(Type.String({ description: "provider/model" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const cwd = path.resolve(ctx.cwd, params.cwd ?? ".");
			if (!fs.existsSync(cwd)) {
				return { content: [{ type: "text", text: `cwd 不存在: ${cwd}` }], details: {} };
			}
			// 名字三态（2026-12-18）：显式 name → 用户名（模型不覆盖）；不传 →
			// pibg 落占位名（任务首行）+ 首轮后自动总结改名，所以这里别替它
			// 拍 --name，用返回的 sid 当稳定 target（名字会被自动改）
			const args = ["new", "--brief", "--cwd", cwd];
			const explicitName = params.name?.trim().replace(/\s+/g, " ").slice(0, 32);
			if (explicitName) args.push("--name", explicitName);
			if (params.model?.trim()) args.push("--model", params.model.trim());
			args.push("--", params.task);
			try {
				const r = await runPibg(pi, args, 180_000, signal);
			const sid = (r.stdout.match(/pi 会话 ([\w.-]+)/) || [])[1] || "";
			const target = sid || explicitName || "";
			const lines = [
				r.stdout,
				target
					? `发消息：send_msg(target="${target}")；停止：close_session(target="${target}")（sid 不随改名变；名字可用 list_session 查）。`
					: `发消息/停止：先用 list_session 查目标（本次未拿到 sid）。`,
			];
				lines.push(
					process.env.XBJ_SESSION_SESSION_ID
						? "子会话已记录 parentSid，可用 send_msg(target=\"parent\") 回报本会话。"
						: "本会话非托管（前台直跑 / 逃生口启动），子会话用 \"parent\" 找不到你——要它回报，请在任务文本里另行约定。",
				);
				lines.push("闲置超时自动停止（投递即唤醒），已停过保留期后除名；pi 会话文件始终保留。");
				return { content: [{ type: "text", text: lines.filter(Boolean).join("\n") }], details: {} };
			} catch (err) {
				return { content: [{ type: "text", text: `open_session failed: ${errText(err)}` }], details: {}, isError: true };
			}
		},
	});

	// --- send_msg: unified messaging (target or parent) -----------------------

	pi.registerTool({
		name: "send_msg",
		label: "向后台 pi 会话发消息",
		// 只留调用契约；prompt/steer 机制与唤醒语义模型无参数可控，结果文本按次交付
		description:
			"向另一个 pi 会话投递消息（目标运行中立即生效：空闲 = 新一轮，流式中 = steering 等本轮结束后进上下文；已停会话自动唤醒续跑后送达）。多行可用；长内容建议先写文件、消息里只引用路径。需要回复才继续时用 waitReply（等到对方本轮完成并带回回复文本，超时则返回送达确认）。",
		parameters: Type.Object({
			target: Type.String({
				minLength: 1,
				description: '会话名或 session id（list_session 查），或 "parent"（仅被 open_session 派生的后台会话可用）',
			}),
			message: Type.String({ description: "消息内容" }),
			waitReply: Type.Optional(
				Type.Boolean({
					description: "true = 等到目标完成本轮并带回回复（默认 false，投递即返回）；目标在跑长任务时慎用",
				}),
			),
			waitTimeoutSeconds: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: 600,
					description: "waitReply 的超时秒数（默认 120，上限 600）；超时不报错，返回送达确认 + 超时说明",
				}),
			),
		}),
		async execute(_toolCallId, params, signal) {
			try {
				const args = ["send", params.target.trim(), params.message];
				let timeoutMs = 180_000;
				if (params.waitReply) {
					const waitS = params.waitTimeoutSeconds ?? 120;
					args.push("--wait", "--timeout", String(waitS));
					timeoutMs = (waitS + 60) * 1000; // 投递/唤醒开销之外富余一分钟
				}
				const r = await runPibg(pi, args, timeoutMs, signal);
				return { content: [{ type: "text", text: r.stdout }], details: {} };
			} catch (err) {
				return { content: [{ type: "text", text: `send_msg failed: ${errText(err)}` }], details: {}, isError: true };
			}
		},
	});

	// close_session 的触发规则并进本工具 description（一条说两件事比两条便宜；
	// 自定义开头启用后 <rules> 段不生成，guidelines 已不可见）
	// --- list_session -----------------------------------------------------------

	pi.registerTool({
		name: "list_session",
		label: "列出后台 pi 会话",
		description:
			"列出全部 agent 会话及实时状态（是否在跑、闲置多久、任务、恢复句柄）。确认其他会话状态先用它查，别凭记忆猜；回收或终止后台会话用 close_session。",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, signal) {
			try {
				const r = await runPibg(pi, ["list"], 90_000, signal);
				return { content: [{ type: "text", text: r.stdout }], details: {} };
			} catch (err) {
				return { content: [{ type: "text", text: `list_session failed: ${errText(err)}` }], details: {}, isError: true };
			}
		},
	});

	// --- close_session ----------------------------------------------------------

	pi.registerTool({
		name: "close_session",
		label: "关闭后台 pi 会话",
		// 目标匹配机制不进描述：找不到时错误文本会列出全部可选目标
		description: "停止一个后台会话（进程结束、socket 关闭；pi 会话文件保留，可恢复）；对已停会话再执行 = 除名。",
		parameters: Type.Object({
			target: Type.String({ description: "要关闭的会话名或 session id" }),
		}),
		async execute(_toolCallId, params, signal) {
			try {
				const r = await runPibg(pi, ["stop", params.target.trim()], 60_000, signal);
				return { content: [{ type: "text", text: r.stdout }], details: {} };
			} catch (err) {
				return { content: [{ type: "text", text: `close_session failed: ${errText(err)}` }], details: {}, isError: true };
			}
		},
	});
}
