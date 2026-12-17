#!/usr/bin/env node
/**
 * attach-client — xbj-session 施工第 3 步：`pi --attach` 完全体客户端。
 *
 * 把宿主的 InteractiveMode（全套原生 TUI：编辑器、斜杠命令、模型切换、主题、
 * 键位、fullscreen……）接到 broker socket 背书的远端会话上：
 *
 *   attach-client --socket <path> [--cwd <会话工作目录>] [--name <显示名>]
 *
 * 同时是可导入模块：export attach(opts) 供 agents-view.mjs 进程内进出
 * （SDK / matchesKey / services 按 cwd 只加载一次，Enter 不再冷启动 node）；
 * CLI 直跑与 `pibg attach` 用法不变（main 由 import.meta.url 守卫）。
 * 终端直跑（main）的新行为（r-fix 起，CC 同款）：attach 正常退出（← 空编
 * 辑器 / Ctrl+D / Ctrl+C×2 / /quit）后不退出进程，而是进程内转入 pi agents
 * 视图（agents-view.runAgentsView，预载共享）；q/Esc 才退出进程。attach 出
 * 错（断连）仍直接退 1。attach() 的进程内契约：
 *   - 终端态：不碰备用屏 / 光标；raw mode 由 IM 的 Terminal 自己管（进入时
 *     保存 wasRaw、停止时恢复），停止时会 stdin.pause()——调用方在 attach
 *     前后自己摘挂 stdin 监听并 resume。
 *   - IM.shutdown() 以 process.exit(0) 收尾、run() 是 while(true)：attach 期间
 *     劫持 process.exit——exit(0) 变成 attach() 正常返回，非 0 变成抛错；
 *     宿主进程（agents-view）不被杀，退出权还给调用方。
 *   - 旧 IM 的 run() promise 永远 pending（getUserInput 停在 onInputCallback），
 *     但 stop() 已摘掉全部监听/定时器，无外部根可被 GC——每次 attach 最多留
 *     一个这样的孤儿，不积压 fd / 监听器。
 *
 * 架构（定量依据见 pi/docs/xbj-session-step3-plan.md）：
 *   - InteractiveMode 构造只要一个 AgentSessionRuntime（dist/main.js:868 同款接线），
 *     我们给它一个 RemoteRuntime：
 *       services   = createAgentSessionServices() 本地真服务（同机同文件：
 *                    settings/modelRuntime/resourceLoader 与 host 同源）
 *       session    = RemoteAgentSession：getter 层由事件流同步，方法层映射到
 *                    pi RPC 命令（prompt/steer/follow_up/set_model/compact/...）
 *       sessionManager = SessionManager.inMemory()，get_entries 灌入 +
 *                    entry_appended 事件增量追加
 *   - broker 是纯 JSONL 直通：客户端行 verbatim 进 pi stdin，pi stdout 行广播给
 *     所有客户端，按 id 关联响应（bg_broker.py）。事件除 message_update 外原样
 *     过线；message_update 的累积快照被线格式剥掉（json-event.js toJsonEvent），
 *     由 StreamReconstructor 从 message_start + text/thinking/toolcall 增量重建
 *     （pi-ai 事件协议是纯追加语义）。
 *   - host 侧扩展 UI 经 extension_ui_request 事件转发（select/confirm/input/
 *     editor/notify/setStatus/setWidget/setTitle/set_editor_text），客户端用
 *     InteractiveMode 的同名私有方法渲染（createExtensionUIContext 正是这么调
 *     的；TS private 只是编译期），再以 extension_ui_response 回答。
 *   - 退出（← 空编辑器时 / Ctrl+C×2 / Ctrl+D）= 客户端关 socket 走人，broker 与会话照跑。
 *     ← 与 CC attach 同款肌肉记忆（return to agent view）：经宿主扩展输入通道
 *     （TUI addInputListener，onTerminalInput 同源）拦截无修饰左键，编辑器为空时
 *     触发宿主 Ctrl+D 同一条 shutdown()；选择器 / 对话框占编辑器槽或编辑器非空
 *     时照旧放行。switch/new/fork 会话后 resetExtensionUI 会清输入监听器，
 *     包装 rebindCurrentSession 在 _resync 末尾幂等重装（见 main 里 installLeftExit）。
 *
 * 已知降级面（无 RPC 对应，见 plan 文档 §一.7）：/tree、/import、
 * /scoped-models、!cmd 非流式、cycleModel 反向（本地快照算）、扩展自定义
 * footer/header/组件/快捷键。/export jsonl 已改为客户端实现（内存
 * sessionManager 走宿主同一段序列化代码）；/export html 走 RPC export_html；
 * /reload 已实现（broker 线路命令 xbj_reload：远端 pi 同 sid 原地重启 +
 * 客户端刷本地 services + resync，见 RemoteAgentSession.reload）。
 */

import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";
// 只在 main（终端直跑）里用；静态循环依赖安全：agents-view 对本模块的
// 引用（attach/preload）都是函数声明，运行期才求值，两边顶层代码互不调用
import { runAgentsView } from "./agents-view.mjs";

const HOME = os.homedir();

// PI_OFFLINE：本机（134）无外网出口，IM.run() 里 fire-and-forget 的版本检查 /
// 模型目录刷新 / 包更新检查的 fetch 会挂死（glibc DNS ~20s），挂起的请求还会让
// node 的原生退出路径同步阻塞 ~20s（← 退出被拖住，实测 2026-12-17：PI_OFFLINE
// 下 19.7s → ~0.1s）。调用方（pibg attach / agents-view）也各设一份。SDK 侧
// 判断是 presence（空串 = 未设），空串 export 会绕过注入点（实测 2026-12-17：
// PI_OFFLINE="" 时退出挂 20.0s），故 ||= 连空串一起兜住；显式 "0"/"false"
// （有网机器想要更新检查）仍被尊重。
process.env.PI_OFFLINE ||= "1";

const SDK_PATH =
	process.env.XBJ_SESSION_PI_SDK ||
	path.join(HOME, ".local/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js");

function die(msg) {
	console.error(`attach-client: ${msg}`);
	process.exit(1);
}

// ---------------------------------------------------------------------------
// 模块级缓存 —— 进程内复用（agents-view）只付一次冷启动；CLI 单次使用无感
// ---------------------------------------------------------------------------

let sdkPromise = null;
/** 宿主 SDK 整包（~0.9s 冷启动，实测 2026-12-17）。重复调用共享同一 promise。 */
export function loadSdk() {
	sdkPromise ??= import(SDK_PATH);
	return sdkPromise;
}

let matchesKeyPromise = null;
/** pi-tui 的 matchesKey（deep import，~0.1s）。失败返回 null（退化为 legacy 匹配）。 */
function loadMatchesKey() {
	matchesKeyPromise ??= (async () => {
		try {
			// pi-tui 是 pi-coding-agent 的嵌套依赖，主入口就导出 matchesKey（无
			// exports 字段限制，deep import 合法）。
			const pkgRoot = path.dirname(path.dirname(SDK_PATH));
			const m = await import(
				pathToFileURL(path.join(pkgRoot, "node_modules", "@earendil-works", "pi-tui", "dist", "index.js")).href
			);
			return m.matchesKey ?? null;
		} catch {
			return null;
		}
	})();
	return matchesKeyPromise;
}

/** 预热：SDK + matchesKey（agents-view 首帧后后台调，首次 Enter 不再等冷启动）。 */
export async function preload() {
	await Promise.all([loadSdk(), loadMatchesKey()]);
}

const servicesCache = new Map(); // cwd(绝对) -> Promise<services>
/** 本地真 services（settings/models/auth/资源），按 cwd 缓存；失败不缓存。 */
function getServices(sdk, cwd) {
	const key = path.resolve(cwd);
	let p = servicesCache.get(key);
	if (!p) {
		p = sdk.createAgentSessionServices({ cwd: key }).catch((e) => {
			servicesCache.delete(key);
			throw e;
		});
		servicesCache.set(key, p);
	}
	return p;
}

function parseArgs(argv) {
	const out = { socket: undefined, cwd: undefined, name: undefined, messages: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--socket" && argv[i + 1]) out.socket = argv[++i];
		else if (a === "--cwd" && argv[i + 1]) out.cwd = argv[++i];
		else if (a === "--name" && argv[i + 1]) out.name = argv[++i];
		else if (a === "--message" && argv[i + 1] !== undefined) out.messages.push(argv[++i]);
		else die(`未知参数: ${a}（用法: attach-client --socket <path> [--cwd <dir>] [--name <名>] [--message <文本>]…）`);
	}
	if (!out.socket) die("缺少 --socket");
	return out;
}

// ---------------------------------------------------------------------------
// RpcConnection — broker socket 上的 JSONL 客户端
// ---------------------------------------------------------------------------

class RpcConnection {
	constructor(socketPath) {
		this.socketPath = socketPath;
		this.sock = null;
		this.buf = "";
		this.pending = new Map(); // id -> {resolve, reject, timer}
		this.seq = 0;
		this.eventHandler = null; // (wireObj) => void  —— 非响应行（事件/ui）
		this.closeHandler = null;
		this.closed = false;
	}

	connect(timeoutMs = 10000) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`连接 ${this.socketPath} 超时`)), timeoutMs);
			this.sock = net.createConnection(this.socketPath, () => {
				clearTimeout(timer);
				resolve();
			});
			this.sock.on("data", (chunk) => this._onData(chunk));
			this.sock.on("error", (err) => {
				if (this.closed) return;
				this.closed = true;
				clearTimeout(timer);
				for (const p of this.pending.values()) {
					clearTimeout(p.timer);
					p.reject(new Error(`连接错误: ${err.message}`));
				}
				this.pending.clear();
				reject?.(err);
				this.closeHandler?.(err);
			});
			this.sock.on("close", () => {
				if (this.closed) return;
				this.closed = true;
				for (const p of this.pending.values()) {
					clearTimeout(p.timer);
					p.reject(new Error("broker 连接已断开（会话停止或 broker 退出）"));
				}
				this.pending.clear();
				this.closeHandler?.();
			});
		});
	}

	_onData(chunk) {
		this.buf += chunk.toString("utf8");
		let nl;
		while ((nl = this.buf.indexOf("\n")) >= 0) {
			const line = this.buf.slice(0, nl);
			this.buf = this.buf.slice(nl + 1);
			if (!line.trim()) continue;
			let obj;
			try {
				obj = JSON.parse(line);
			} catch {
				continue; // 坏行丢弃（broker 保证 LF 帧）
			}
			if (obj && obj.type === "response" && obj.id !== undefined) {
				const p = this.pending.get(obj.id);
				if (p) {
					this.pending.delete(obj.id);
					clearTimeout(p.timer);
					if (obj.success) p.resolve(obj.data ?? {});
					else p.reject(new Error(obj.error || `${obj.command} 失败`));
				}
				continue;
			}
			// 事件 / extension_ui_request / extension_error —— 交给泵
			this.eventHandler?.(obj);
		}
	}

	send(obj) {
		if (this.closed) throw new Error("连接已断开");
		this.sock.write(JSON.stringify(obj) + "\n");
	}

	/** 发命令等响应。timeoutMs=0 表示不限时（bash/compact 可能很久）。 */
	request(cmd, timeoutMs = 30000) {
		const id = `attach-${process.pid}-${++this.seq}`;
		return new Promise((resolve, reject) => {
			let timer = null;
			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					this.pending.delete(id);
					reject(new Error(`${cmd.type} 超时（${timeoutMs}ms）`));
				}, timeoutMs);
			}
			this.pending.set(id, { resolve, reject, timer });
			try {
				this.send({ ...cmd, id });
			} catch (e) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(e);
			}
		});
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		try {
			this.sock.end();
			this.sock.destroy();
		} catch {}
	}
}

// ---------------------------------------------------------------------------
// StreamReconstructor — 从线上的 message_update 增量重建累积消息快照
// ---------------------------------------------------------------------------

class StreamReconstructor {
	constructor() {
		this.msg = null; // 当前流式 assistant 消息（累积）
	}

	/** message_start：拿到初始 partial（content 可能有现成块，如 redacted thinking） */
	onStart(message) {
		if (message?.role !== "assistant") {
			this.msg = null;
			return;
		}
		this.msg = structuredClone(message);
		if (!Array.isArray(this.msg.content)) this.msg.content = [];
	}

	/** 线上 message_update：{usage, assistantMessageEvent}。返回重建后的事件或 null。 */
	onUpdate(wireEvent) {
		if (!this.msg) return null; // 中途 attach 错过了 message_start
		const ev = wireEvent.assistantMessageEvent;
		if (ev) this._apply(ev);
		if (wireEvent.usage) this.msg.usage = wireEvent.usage;
		return { type: "message_update", assistantMessageEvent: ev, message: this.msg };
	}

	onEnd() {
		this.msg = null; // message_end 自带权威终态
	}

	_apply(ev) {
		const content = this.msg.content;
		const i = ev.contentIndex ?? -1;
		const ensure = (i, block) => {
			while (content.length <= i) content.push({ type: "text", text: "" });
			if (!content[i] || content[i].type !== block.type) content[i] = block;
			return content[i];
		};
		switch (ev.type) {
			case "text_start":
				ensure(i, { type: "text", text: "" });
				break;
			case "text_delta":
				ensure(i, { type: "text", text: "" }).text = (content[i].text || "") + ev.delta;
				break;
			case "text_end":
				content[i] = { type: "text", text: ev.content ?? "" };
				break;
			case "thinking_start":
				ensure(i, { type: "thinking", thinking: "" });
				break;
			case "thinking_delta":
				ensure(i, { type: "thinking", thinking: "" }).thinking = (content[i].thinking || "") + ev.delta;
				break;
			case "thinking_end":
				content[i] = { type: "thinking", thinking: ev.content ?? "" };
				break;
			case "toolcall_start": {
				// 线格式在 toolcall_start 上补了 id + toolName（json-event.js）
				const block = { type: "toolCall", id: ev.id ?? "", name: ev.toolName ?? "", arguments: {} };
				if (i >= 0) content[i] = block;
				else content.push(block);
				break;
			}
			case "toolcall_delta": {
				const block = content[i];
				if (block?.type === "toolCall") {
					const raw = (block._rawArgs = (block._rawArgs || "") + ev.delta);
					try {
						block.arguments = JSON.parse(raw); // 完整 JSON 才解析得动；否则保留上次
					} catch {
						/* 流式中途的半截 JSON：等下一个 delta 或 toolcall_end */
					}
				}
				break;
			}
			case "toolcall_end":
				if (ev.toolCall) content[i] = ev.toolCall; // 权威 ToolCall（已解析）
				break;
			// start / done / error 不出现在 message_update 里
		}
	}
}

// ---------------------------------------------------------------------------
// FakeAgent —— TUI 只用 agent.signal 与 agent.transport 赋值
// ---------------------------------------------------------------------------

class FakeAgent {
	constructor() {
		this._controller = new AbortController();
		this.transport = undefined;
	}
	get signal() {
		return this._controller.signal;
	}
	subscribe() {
		return () => {};
	}
}

// ---------------------------------------------------------------------------
// FakeExtensionRunner —— host 侧扩展的注册表镜像（命令表来自 get_commands）
// ---------------------------------------------------------------------------

class FakeExtensionRunner {
	constructor(commands = []) {
		// commands: get_commands 里 source==="extension" 的条目
		this.commands = commands;
	}
	getRegisteredCommands() {
		return this.commands.map((c) => ({
			name: c.name,
			invocationName: c.name,
			description: c.description,
			sourceInfo: c.sourceInfo,
		}));
	}
	getCommand(name) {
		return this.commands.find((c) => c.name === name);
	}
	getCommandDiagnostics() {
		return [];
	}
	getShortcutDiagnostics() {
		return [];
	}
	getShortcuts() {
		return new Map();
	}
	getModelRegistry() {
		return undefined;
	}
	resolveToolRenderers(_toolName, fallback) {
		return fallback();
	}
	getMarkdownTransformers() {
		return [];
	}
	getEntryRenderer() {
		return undefined;
	}
	getMessageRenderer() {
		return undefined;
	}
	async emitUserBash() {
		return undefined; // 放行默认 executeBash（走 RPC bash，host 侧记录）
	}
	setUIContext() {}
}

// ---------------------------------------------------------------------------
// RemoteAgentSession —— AgentSession 的 RPC 背书适配层
// ---------------------------------------------------------------------------

const NOT_SUPPORTED = (what) => () => {
	throw new Error(`attach 客户端暂不支持 ${what}（远端会话的宿主侧状态，无 RPC 通道）`);
};

class RemoteAgentSession {
	constructor({ rpc, services, sessionManager, state, messages, commands, sdk }) {
		this.rpc = rpc;
		this._services = services;
		this._sdk = sdk;
		this._sessionManager = sessionManager;
		this._agent = new FakeAgent();
		this._extensionRunner = new FakeExtensionRunner(commands);
		this._reconstructor = new StreamReconstructor();
		this._listeners = new Set();
		this._idleWaiters = [];
		this._reloading = false; // 自发 /reload 进行中（xbj_pi_restarted 标记行的免重入）

		// —— 同步状态（get_state 初始 + 事件增量）——
		this._model = state.model ?? undefined;
		this._thinkingLevel = state.thinkingLevel ?? "medium";
		this._isStreaming = !!state.isStreaming;
		this._isCompacting = !!state.isCompacting;
		this._isRetrying = false;
		this._retryAttempt = 0;
		this._steeringMode = state.steeringMode ?? "all";
		this._followUpMode = state.followUpMode ?? "all";
		this._sessionFile = state.sessionFile;
		this._sessionId = state.sessionId;
		this._sessionName = state.sessionName;
		this._autoCompaction = !!state.autoCompactionEnabled;
		this._autoRetry = true;
		this._steering = [];
		this._followUp = [];
		this._messages = messages ?? [];
		this._contextUsage = undefined;
		this._thinkingLevels = null; // 缓存 get_available_thinking_levels
		this._scopedModels = [];
	}

	// —— 直通的本地真对象 ——
	get agent() {
		return this._agent;
	}
	get sessionManager() {
		return this._sessionManager;
	}
	get settingsManager() {
		return this._services.settingsManager;
	}
	get modelRuntime() {
		return this._services.modelRuntime;
	}
	get resourceLoader() {
		return this._services.resourceLoader;
	}
	get promptTemplates() {
		return this._services.resourceLoader.getPrompts().prompts ?? [];
	}

	// —— 同步 getter ——
	get model() {
		return this._model;
	}
	get thinkingLevel() {
		return this._thinkingLevel;
	}
	get routedModel() {
		return undefined;
	}
	get isStreaming() {
		return this._isStreaming;
	}
	get isIdle() {
		return !this._isStreaming && !this._isCompacting && !this._isRetrying;
	}
	get isCompacting() {
		return this._isCompacting;
	}
	get isRetrying() {
		return this._isRetrying;
	}
	get retryAttempt() {
		return this._retryAttempt;
	}
	get messages() {
		return this._messages;
	}
	get state() {
		return {
			messages: this._messages,
			model: this._model,
			thinkingLevel: this._thinkingLevel,
			isStreaming: this._isStreaming,
			pendingToolCalls: new Set(),
			systemPrompt: "",
		};
	}
	get steeringMode() {
		return this._steeringMode;
	}
	get followUpMode() {
		return this._followUpMode;
	}
	get sessionFile() {
		return this._sessionFile;
	}
	get sessionId() {
		return this._sessionId;
	}
	get sessionName() {
		return this._sessionName;
	}
	get scopedModels() {
		return this._scopedModels;
	}
	get pendingMessageCount() {
		return this._steering.length + this._followUp.length;
	}
	getSteeringMessages() {
		return this._steering;
	}
	getFollowUpMessages() {
		return this._followUp;
	}
	get autoCompactionEnabled() {
		return this._autoCompaction;
	}
	get autoRetryEnabled() {
		return this._autoRetry;
	}
	get isBashRunning() {
		return false; // RPC bash 无流式运行态
	}
	get hasPendingBashMessages() {
		return false;
	}
	get cacheWarmingStatus() {
		return undefined;
	}
	get systemPrompt() {
		return "";
	}
	get extensionRunner() {
		return this._extensionRunner;
	}
	getContextUsage() {
		return this._contextUsage;
	}
	supportsThinking() {
		return !!this._model?.reasoning;
	}

	// —— 事件订阅（TUI 的 subscribeToAgent）——
	subscribe(listener) {
		this._listeners.add(listener);
		return () => this._listeners.delete(listener);
	}

	/** 把一行线上对象转成 AgentSessionEvent 并分发（保序、串行）。 */
	async processWire(obj) {
		if (obj?.type === "xbj_pi_restarted") {
			// broker 原地换了远端 pi（本端或他端的 /reload）：非发起端整体 resync
			// （模型/条目/扩展命令表全部重拉）；发起端 reload() 里已 resync，跳过
			if (!this._reloading) {
				try {
					this._onPiRestarted?.();
				} catch {}
			}
			return;
		}
		let event = obj;
		if (obj?.type === "message_start") {
			this._reconstructor.onStart(obj.message);
		} else if (obj?.type === "message_update") {
			event = this._reconstructor.onUpdate(obj);
		} else if (obj?.type === "message_end") {
			this._reconstructor.onEnd();
		}
		if (event) await this.dispatch(event);
	}

	/** 泵调用：先同步状态再分发给 TUI（保序、串行） */
	async dispatch(event) {
		if (event.type === "compaction_end" && event.result) {
			// pi 1.10.0：压缩记录落盘不发 entry_appended（agent-session.js 的
			// appendCompaction 后无 _emit——手动 2453 / 自动 2742；只有普通条目 /
			// usage / 虚拟模型状态那几处发）——内存 sessionManager 缺这条压缩
			// 记录时，TUI 的 buildContextEntries() 会抛「Completed compaction is
			// missing from the session context」（interactive-mode.js compaction_end
			// 分支），[compaction] 块渲染不出来，footer 统计从此落后。带 result 的
			// compaction_end = 一条压缩记录刚落盘：先重拉 get_entries 重建内存
			// 管理器，再交给 TUI。失败不拦事件（退回 TUI 自己的报错路径）。
			try {
				await this._reloadEntries();
			} catch {}
		}
		this._syncFromEvent(event);
		for (const listener of [...this._listeners]) {
			try {
				await listener(event);
			} catch (e) {
				console.error("attach-client: 事件处理出错:", e?.message || e);
			}
		}
		if (event.type === "agent_settled" || event.type === "compaction_end") {
			this._notifyIdle();
			this._refreshUsage(); // 后台刷新 contextUsage（footer 同步读）
		}
	}

	_syncFromEvent(event) {
		switch (event.type) {
			case "agent_start":
				this._isStreaming = true;
				break;
			case "agent_settled":
				this._isStreaming = false;
				this._isRetrying = false;
				this._retryAttempt = 0;
				break;
			case "compaction_start":
				this._isCompacting = true;
				break;
			case "compaction_end":
				this._isCompacting = false;
				break;
			case "auto_retry_start":
				this._isRetrying = true;
				this._retryAttempt = event.attempt ?? 0;
				this._isStreaming = true;
				break;
			case "auto_retry_end":
				this._isRetrying = false;
				this._retryAttempt = 0;
				break;
			case "queue_update":
				this._steering = [...(event.steering ?? [])];
				this._followUp = [...(event.followUp ?? [])];
				break;
			case "session_info_changed":
				this._sessionName = event.name;
				break;
			case "thinking_level_changed":
				this._thinkingLevel = event.level;
				this._thinkingLevels = null;
				break;
			case "message_end":
				if (event.message && (event.message.role === "user" || event.message.role === "assistant")) {
					this._messages = [...this._messages, event.message];
				}
				break;
			case "entry_appended":
				try {
					// inMemory 管理器：内存追加（不落盘），树/条目统计保持与 host 同步
					this._sessionManager["_appendEntry"](event.entry);
				} catch {
					/* 追加失败只影响 /tree 与 footer 统计，不致命 */
				}
				break;
		}
	}

	_notifyIdle() {
		const waiters = this._idleWaiters;
		this._idleWaiters = [];
		for (const w of waiters) w();
	}

	_refreshUsage() {
		this.rpc
			.request({ type: "get_session_stats" }, 30000)
			.then((stats) => {
				this._contextUsage = stats.contextUsage;
			})
			.catch(() => {});
	}

	// —— 提交路径（与原生 TUI 同构：interactive-mode.js 正是带 streamingBehavior 调 prompt）——
	async prompt(text, options = {}) {
		const images = options.images?.length ? options.images : undefined;
		if (options.streamingBehavior) {
			const cmd =
				options.streamingBehavior === "steer"
					? { type: "steer", message: text, images }
					: { type: "follow_up", message: text, images };
			await this.rpc.request(cmd, 60000);
			return;
		}
		try {
			const r = await this.rpc.request({ type: "prompt", message: text, images }, 60000);
			if (r.disposition === "started") this._isStreaming = true;
		} catch (e) {
			if (String(e.message || e).includes("streamingBehavior")) {
				// 与 prompt 的投递竞态撞上进流式：按 pibg deliver 的兜底转 steering
				await this.rpc.request({ type: "steer", message: text, images }, 60000);
				return;
			}
			throw e;
		}
	}

	async steer(text, images) {
		await this.rpc.request({ type: "steer", message: text, images }, 60000);
	}

	async followUp(text, images) {
		await this.rpc.request({ type: "follow_up", message: text, images }, 60000);
	}

	async abort() {
		await this.rpc.request({ type: "abort" }, 120000);
	}

	clearQueue() {
		const p = this.rpc
			.request({ type: "clear_queue" }, 30000)
			.then((r) => {
				this._steering = r.steering ?? [];
				this._followUp = r.followUp ?? [];
				return { steering: [...this._steering], followUp: [...this._followUp] };
			})
			.catch(() => ({ steering: [], followUp: [] }));
		// 原生 clearQueue 是同步返回旧队列；这里给当前快照，异步纠正
		const snap = { steering: [...this._steering], followUp: [...this._followUp] };
		this._steering = [];
		this._followUp = [];
		void p;
		return snap;
	}

	waitForIdle() {
		if (this.isIdle) return Promise.resolve();
		return new Promise((resolve) => this._idleWaiters.push(resolve));
	}

	// —— 模型 / thinking ——
	async setModel(model) {
		const m = await this.rpc.request({ type: "set_model", provider: model.provider, modelId: model.id }, 30000);
		this._model = m && m.id ? m : model; // 响应应带回完整 model；异常时至少保留本地选择
		this._thinkingLevels = null;
	}

	async cycleModel(direction = "forward") {
		if (direction === "backward") {
			// RPC cycle_model 无方向参数：本地快照算前一个再 set_model
			const models = this._services.modelRuntime.getAvailableSnapshot();
			const idx = models.findIndex((m) => m.provider === this._model?.provider && m.id === this._model?.id);
			if (idx > 0) {
				const prev = models[idx - 1];
				await this.setModel(prev);
				return { model: this._model, thinkingLevel: this._thinkingLevel, isScoped: false };
			}
			if (models.length > 0 && idx === -1) {
				await this.setModel(models[models.length - 1]);
				return { model: this._model, thinkingLevel: this._thinkingLevel, isScoped: false };
			}
			return undefined;
		}
		const r = await this.rpc.request({ type: "cycle_model" }, 30000);
		if (!r) return undefined;
		this._model = r.model;
		this._thinkingLevel = r.thinkingLevel ?? this._thinkingLevel;
		this._thinkingLevels = null;
		return { model: r.model, thinkingLevel: r.thinkingLevel, isScoped: !!r.isScoped };
	}

	setThinkingLevel(level) {
		this._thinkingLevel = level;
		void this.rpc.request({ type: "set_thinking_level", level }, 30000).catch(() => {});
	}

	async cycleThinkingLevel() {
		const r = await this.rpc.request({ type: "cycle_thinking_level" }, 30000);
		if (!r?.level) return undefined;
		this._thinkingLevel = r.level;
		return r.level;
	}

	async getAvailableThinkingLevels() {
		if (!this._thinkingLevels) {
			try {
				const r = await this.rpc.request({ type: "get_available_thinking_levels" }, 30000);
				this._thinkingLevels = r.levels ?? ["off"];
			} catch {
				this._thinkingLevels = ["off"];
			}
		}
		return this._thinkingLevels;
	}

	setSteeringMode(mode) {
		this._steeringMode = mode;
		void this.rpc.request({ type: "set_steering_mode", mode }, 30000).catch(() => {});
	}

	setFollowUpMode(mode) {
		this._followUpMode = mode;
		void this.rpc.request({ type: "set_follow_up_mode", mode }, 30000).catch(() => {});
	}

	// —— 压缩 / 重试 ——
	async compact(customInstructions) {
		return await this.rpc.request(
			{ type: "compact", ...(customInstructions ? { customInstructions } : {}) },
			0
		);
	}

	setAutoCompactionEnabled(enabled) {
		this._autoCompaction = enabled;
		void this.rpc.request({ type: "set_auto_compaction", enabled }, 30000).catch(() => {});
	}

	setAutoRetryEnabled(enabled) {
		this._autoRetry = enabled;
		void this.rpc.request({ type: "set_auto_retry", enabled }, 30000).catch(() => {});
	}

	abortRetry() {
		void this.rpc.request({ type: "abort_retry" }, 30000).catch(() => {});
	}

	abortCompaction() {}
	abortBranchSummary() {}

	// —— bash（!cmd）：RPC bash 只有终态，无流式 ——
	async executeBash(command, onChunk, options = {}) {
		const result = await this.rpc.request(
			{ type: "bash", command, excludeFromContext: !!options.excludeFromContext },
			0
		);
		if (onChunk && result?.output) onChunk(result.output);
		return result;
	}

	abortBash() {
		void this.rpc.request({ type: "abort_bash" }, 30000).catch(() => {});
	}

	recordBashResult() {} // host 侧 RPC bash 已记录

	// —— 会话信息 ——
	async setSessionName(name) {
		await this.rpc.request({ type: "set_session_name", name }, 30000);
		this._sessionName = name;
		// label 条目经 entry_appended 事件落到内存管理器；给点时间让 footer 立即对上
		const deadline = Date.now() + 500;
		while (this._sessionManager.getSessionName() !== name && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 25));
		}
	}

	async getUserMessagesForForking() {
		const r = await this.rpc.request({ type: "get_fork_messages" }, 30000);
		return r.messages ?? [];
	}

	async getSessionStats() {
		const stats = await this.rpc.request({ type: "get_session_stats" }, 60000);
		this._contextUsage = stats.contextUsage;
		return stats;
	}

	async exportToHtml(outputPath) {
		const r = await this.rpc.request({ type: "export_html", ...(outputPath ? { outputPath } : {}) }, 0);
		return r.path;
	}

	async exportToJsonl(outputPath) {
		// /export jsonl：客户端实现——内存 sessionManager 就是当前分支的全部条目
		// （get_entries 灌入 + entry_appended 增量），用宿主同一段序列化代码写盘，
		// 与原生导出字节同构（可被 /import 回读）。host 侧无对应 RPC。
		const mod = await import(
			new URL("./core/session-export.js", pathToFileURL(SDK_PATH)).href
		);
		return mod.exportSessionToJsonl(this._sessionManager, outputPath);
	}

	navigateTree = NOT_SUPPORTED("/tree（leaf 导航是宿主侧状态）");

	async getLastAssistantText() {
		const r = await this.rpc.request({ type: "get_last_assistant_text" }, 30000);
		return r.text ?? undefined;
	}

	// —— 扩展绑定：host 侧已绑（RPC UI context），客户端 no-op ——
	async bindExtensions() {}

	setScopedModels() {} // scopedModels 是 host 启动参数，客户端只读
	setCacheWarmingMode(mode) {
		try {
			this._services.settingsManager.setCacheWarmingMode?.(mode);
		} catch {}
	}
	setActiveToolsByName() {}
	getToolDefinition() {
		return undefined; // 走默认渲染
	}
	hasExtensionHandlers() {
		return false;
	}

	/**
	 * /reload（托管版）。原生语义 = 重读 keybindings/extensions/skills/
	 * prompts/themes/上下文文件并重建扩展运行时（agent-session.reload：
	 * settings + resourceLoader 重载 + 新 ExtensionRunner + session_start）。
	 * pi 的 RPC 协议没有 reload 命令（rpc-commands.md），托管等价物是让远端
	 * pi 进程原地重启：broker 收 xbj_reload 后同 sid 换新进程（socket 不
	 * 动），新 pi 从会话文件全量重载——扩展/skills/prompts/上下文文件全部
	 * 新读，模型/思考等级从文件里的 model_change/thinking_level_change 恢复
	 * （与唤醒同一条恢复路径）。客户端侧再刷本地 services（主题等，
	 * resourceLoader.reload 内部含 settingsManager.reload）+ resync（模型/
	 * 条目/扩展命令表）。之后 IM.handleReloadCommand 自己的 keybindings /
	 * themeController / autocomplete / 快捷键重注册照原生流程走。
	 */
	async reload(options) {
		if (this.isStreaming) throw new Error("Wait for the current response to finish before reloading.");
		if (this.isCompacting) throw new Error("Wait for compaction to finish before reloading.");
		this._reloading = true;
		try {
			// broker 原地重启远端 pi；响应在新进程 spawn 后回来（大会话文件重放
			// 可能耗时，给 90s；后续 get_state 等会排队进新 pi 的 stdin 管道）
			await this.rpc.request({ type: "xbj_reload" }, 90000);
			try {
				await this._services.resourceLoader.reload();
			} catch {}
			// 整体 resync（含 IM 重绑）：handleReloadCommand 开头的 resetExtensionUI
			// 已把 ← 钩子与「← agents」状态清掉，必须经 runtime._resync 的
			// rebindCurrentSession 包装重装（无宿主场景退化为纯 session resync）
			if (this._runtimeResync) await this._runtimeResync();
			else await this.resync();
			try {
				await options?.beforeSessionStart?.();
			} catch {}
		} finally {
			this._reloading = false;
		}
	}

	// —— 供 RemoteRuntime 在 new/switch/fork 后整体重同步 ——
	async resync() {
		const [state, entriesR, messagesR, commandsR] = await Promise.all([
			this.rpc.request({ type: "get_state" }, 30000),
			this.rpc.request({ type: "get_entries" }, 60000),
			this.rpc.request({ type: "get_messages" }, 60000),
			this.rpc.request({ type: "get_commands" }, 30000).catch(() => ({ commands: [] })),
		]);
		this._model = state.model ?? undefined;
		this._thinkingLevel = state.thinkingLevel ?? this._thinkingLevel;
		this._isStreaming = !!state.isStreaming;
		this._isCompacting = !!state.isCompacting;
		this._steeringMode = state.steeringMode ?? this._steeringMode;
		this._followUpMode = state.followUpMode ?? this._followUpMode;
		this._sessionFile = state.sessionFile;
		this._sessionId = state.sessionId;
		this._sessionName = state.sessionName;
		this._autoCompaction = !!state.autoCompactionEnabled;
		this._messages = messagesR.messages ?? [];
		this._thinkingLevels = null;
		this._extensionRunner = new FakeExtensionRunner(
			(commandsR.commands ?? []).filter((c) => c.source === "extension")
		);
		// 重建内存 sessionManager（get_entries 含 header，append 顺序即树序）
		this._rebuildManager(entriesR.entries ?? []);
		this._reconstructor.onEnd();
	}

	/** get_entries 全量重拉 → 重建内存 sessionManager（resync 与压缩同步共用）。 */
	async _reloadEntries() {
		const entriesR = await this.rpc.request({ type: "get_entries" }, 60000);
		this._rebuildManager(entriesR.entries ?? []);
	}

	_rebuildManager(entries) {
		const { SessionManager } = this._sdk;
		const cwd = this._sessionManager.getCwd();
		const sm = SessionManager.inMemory(cwd, undefined, entries);
		this._installManager(sm);
	}

	_installManager(sm) {
		const rpc = this.rpc;
		// /name 走 session.setSessionName（RPC）；sessionManager.appendLabelChange
		// （TUI 有一处直接调）改道同一条路，避免只在内存里改名
		sm.appendLabelChange = async function (_targetId, label) {
			if (label) await rpc.request({ type: "set_session_name", name: label }, 30000);
		};
		this._sessionManager = sm;
	}
}

// ---------------------------------------------------------------------------
// RemoteRuntime —— AgentSessionRuntime shim（TUI 只用 11 个成员）
// ---------------------------------------------------------------------------

class RemoteRuntime {
	constructor({ rpc, services, session }) {
		this.rpc = rpc;
		this.services = services;
		this.session = session;
		this.diagnostics = [];
		this._rebind = undefined;
		this._beforeInvalidate = undefined;
	}
	get cwd() {
		return this.session.sessionManager.getCwd();
	}
	get modelFallbackMessage() {
		return undefined;
	}
	takeUnreportedDiagnostics() {
		return [];
	}
	setRebindSession(fn) {
		this._rebind = fn;
	}
	setBeforeSessionInvalidate(fn) {
		this._beforeInvalidate = fn;
	}
	async switchSession(sessionPath) {
		const r = await this.rpc.request({ type: "switch_session", sessionPath }, 0);
		if (!r.cancelled) await this._resync();
		return r;
	}
	async newSession(options) {
		const cmd = { type: "new_session" };
		if (options?.parentSession) cmd.parentSession = options.parentSession;
		const r = await this.rpc.request(cmd, 0);
		if (!r.cancelled) await this._resync();
		return r;
	}
	async fork(entryId) {
		const r = await this.rpc.request({ type: "fork", entryId }, 0);
		if (!r.cancelled) await this._resync();
		return { cancelled: r.cancelled, selectedText: r.text };
	}
	importFromJsonl = NOT_SUPPORTED("/import");
	async dispose() {
		// 客户端退出：只关自己的连接，broker 与会话照跑
		this.rpc.close();
	}
	async _resync() {
		await this.session.resync();
		try {
			this._beforeInvalidate?.();
		} catch {}
		await this._rebind?.(); // TUI 注册的 rebindCurrentSession：重渲染 + 重订阅
	}
}

// ---------------------------------------------------------------------------
// ExtensionUiRelay —— host 扩展 UI 请求 → InteractiveMode 私有方法 → 回响应
// ---------------------------------------------------------------------------

class ExtensionUiRelay {
	constructor(rpc) {
		this.rpc = rpc;
		this.im = null;
	}
	attach(im) {
		this.im = im;
	}

	async handle(req) {
		const respond = (obj) => {
			try {
				this.rpc.send({ type: "extension_ui_response", id: req.id, ...obj });
			} catch {}
		};
		const im = this.im;
		if (!im) {
			if (req.method !== "notify" && req.method !== "setStatus" && req.method !== "setWidget" && req.method !== "setTitle" && req.method !== "set_editor_text") {
				respond({ cancelled: true });
			}
			return;
		}
		try {
			switch (req.method) {
				case "select": {
					const value = await im["showExtensionSelector"](req.title, req.options, {
						timeout: req.timeout,
					});
					respond(value === undefined ? { cancelled: true } : { value });
					break;
				}
				case "confirm": {
					const confirmed = await im["showExtensionConfirm"](req.title, req.message, {
						timeout: req.timeout,
					});
					respond({ confirmed: !!confirmed });
					break;
				}
				case "input": {
					const value = await im["showExtensionInput"](req.title, req.placeholder, {
						timeout: req.timeout,
					});
					respond(value === undefined ? { cancelled: true } : { value });
					break;
				}
				case "editor": {
					const value = await im["showExtensionEditor"](req.title, req.prefill);
					respond(value === undefined ? { cancelled: true } : { value });
					break;
				}
				case "notify":
					im["showExtensionNotify"](req.message, req.notifyType);
					break;
				case "setStatus":
					im["setExtensionStatus"](req.statusKey, req.statusText);
					break;
				case "setWidget":
					im["setExtensionWidget"](req.widgetKey, req.widgetLines, { placement: req.widgetPlacement });
					break;
				case "setTitle":
					im["ui"].terminal.setTitle(req.title);
					break;
				case "set_editor_text":
					im["editor"].setText(req.text);
					im["ui"].requestRender();
					break;
				default:
					if (req.method !== "notify") respond({ cancelled: true });
			}
		} catch (e) {
			// 渲染失败也要回答，host 侧的 promise 不能悬着
			if (["select", "confirm", "input", "editor"].includes(req.method)) respond({ cancelled: true });
			console.error("attach-client: 扩展 UI 请求处理出错:", e?.message || e);
		}
	}
}

// ---------------------------------------------------------------------------
// attach(opts) —— 一次完整的「进入会话」：连接 + 状态拉取 + IM 全程 + 收尾
// ---------------------------------------------------------------------------

/**
 * attach 到一个后台会话，直到 IM 退出（← 空编辑器 / Ctrl+D / Ctrl+C×2）或断连。
 *
 * opts: { socket, cwd?, name?, messages?[], onTeardown? }（与 CLI 参数一一对应；
 * messages 依次作为初始 prompt：首个是 initialMessage，其余 follow_up 预排队；
 * onTeardown：IM 开始 shutdown 的瞬间同步回调一次——键盘所有权交还点，
 * agents-view 从此刻起接退出键，否则「← 退出会话后立刻 q」会撞进丢弃窗口，
 * 详见 agents-view.mjs 的 inAttach/imActive 注释）。
 *
 * 正常退出（IM exit 0 / run 返回）resolve { code: 0 }；出错（连接 / 拉取 /
 * 断连 / 非零退出码）reject。进程内调用方负责终端态与 stdin 监听接管（见
 * 文件头注释）。
 */
export async function attach(opts = {}) {
	const socket = opts.socket;
	if (!socket) throw new Error("缺少 socket（attach({ socket })）");
	const messages = opts.messages ?? [];

	const sdk = await loadSdk();

	const rpc = new RpcConnection(socket);
	await rpc.connect();

	// 先接线事件泵（connect 到 session 就绪之间到达的行先排队，之后按序重放）
	const queued = [];
	let session = null;
	let relay = null;
	let imRef = null;
	let pumping = false;
	const runQueue = async () => {
		if (pumping) return;
		pumping = true;
		while (queued.length > 0) {
			const obj = queued.shift();
			try {
				if (obj?.type === "extension_ui_request") {
					void relay?.handle(obj);
				} else if (obj?.type === "extension_error") {
					// host 侧扩展报错：以 TUI 警告呈现
					imRef?.["showWarning"]?.(`扩展错误（${obj.extensionPath ?? "?"}）: ${obj.error ?? ""}`);
				} else if (session) {
					await session.processWire(obj);
				}
			} catch (e) {
				console.error("attach-client: 事件泵出错:", e?.message || e);
			}
		}
		pumping = false;
	};
	rpc.eventHandler = (obj) => {
		queued.push(obj);
		void runQueue();
	};

	// 初始状态拉取（get_entries 全量：attach 语义 = 完整渲染历史；RPC 自带
	// since 增量参数，将来同会话复挂可做 per-sid 缓存 + 增量，先保持简单）
	let state, entriesR, messagesR, commandsR;
	try {
		[state, entriesR, messagesR, commandsR] = await Promise.all([
			rpc.request({ type: "get_state" }, 30000),
			rpc.request({ type: "get_entries" }, 60000),
			rpc.request({ type: "get_messages" }, 60000),
			rpc.request({ type: "get_commands" }, 30000),
		]);
	} catch (e) {
		rpc.close();
		throw new Error(`拉取会话状态失败: ${e.message}`);
	}

	const sessionCwd =
		opts.cwd || entriesR.entries?.find((e) => e.type === "session")?.cwd || process.cwd();
	if (sessionCwd && sessionCwd !== process.cwd()) {
		try {
			process.chdir(sessionCwd);
		} catch {}
	}

	// 本地真 services（与 host 同机同文件；按 cwd 缓存——settings 中途改了要
	// 重启 agents-view 才生效，与常驻 pi 同级语义）
	const services = await getServices(sdk, sessionCwd || process.cwd());

	// 内存 sessionManager 灌入历史条目
	const sm = sdk.SessionManager.inMemory(sessionCwd || process.cwd(), undefined, entriesR.entries ?? []);
	session = new RemoteAgentSession({
		rpc,
		services,
		sessionManager: sm,
		state,
		messages: messagesR.messages ?? [],
		commands: (commandsR.commands ?? []).filter((c) => c.source === "extension"),
		sdk,
	});
	session._installManager(sm); // appendLabelChange 改道 RPC set_session_name
	session._refreshUsage();

	const runtime = new RemoteRuntime({ rpc, services, session });
	relay = new ExtensionUiRelay(rpc);
	// 整体重同步（/reload 与他端 xbj_pi_restarted 共用）：session.resync（模型/
	// 条目/扩展命令表）+ IM 重绑。重绑是关键：IM 的 _beforeInvalidate 就是
	// resetExtensionUI（清 ← 输入监听 + 「← agents」footer 状态 + 标题等），
	// /reload 的 handleReloadCommand 开头就调它一次；不重绑的话钩子丢在那
	// 里，reload 完 ← 就死了（2026-12-17 用户报）。rebindCurrentSession 包装
	// （下方）在末尾重装 installLeftExit，switch/fork 同一条路。
	session._runtimeResync = () => runtime._resync();
	// 他端 /reload（broker 原地换 pi）时本端被动整体 resync（xbj_pi_restarted
	// 标记行 → RemoteAgentSession.processWire → 这里）；与 switch/fork 同一条
	// 重拉 + rebind 路径，保持多客户端视图新鲜
	session._onPiRestarted = () => {
		void runtime._resync().catch(() => {});
	};

	// 余下初始消息：follow_up 预排队（见下方 IM 构造处说明）
	for (const extra of messages.slice(1)) {
		await rpc.request({ type: "follow_up", message: extra }, 60000);
	}

	let settled = false;
	let settle;
	const done = new Promise((r) => (settle = r));

	// 断连：恢复终端后返回（broker 退出 / 会话被 stop / host 崩了）
	rpc.closeHandler = () => {
		if (settled) return;
		settled = true;
		try {
			imRef?.stop?.();
		} catch {}
		settle(Promise.reject(new Error("与会话的连接已断开（会话被停止或 broker 退出）。")));
	};

	const im = new sdk.InteractiveMode(runtime, {
		startupDiagnostics: services.diagnostics ?? [],
		// 原生 `pi [messages...]` 语义：首条自动提交（initialMessage），其余逐条
		// 跟在各自完整的运行之后。远端 shim 的 prompt 在 disposition 即返回，
		// 若把余下消息交给 IM 的 initialMessages 循环，会撞进流式降级成 steering；
		// 改为启动前用 follow_up 预排队（host 侧队列本身就是前一轮完再吃下一条）。
		...(messages.length > 0 ? { initialMessage: messages[0] } : {}),
	});
	imRef = im;
	relay.attach(im);

	// —— 拆卸通知：IM 一旦开始 shutdown（← 空编辑器 / Ctrl+D / Ctrl+C×2 /
	// /quit，任一路径都汇到 im.shutdown()），键盘所有权即刻交还调用方——
	// agents-view 靠它把「← 退出会话后立刻 q」从丢弃窗口里救出来（拆卸期
	// drainInput 会吞键，调用方需要知道可以开始接退出键了）。实例方法包一层
	// 不改行为（内部 this.shutdown() / installLeftExit 的 im["shutdown"]() 都
	// 解析到这里的 own property）；isShuttingDown 防重在原实现里，包装不影响。
	let teardownNotified = false;
	const origShutdown = im.shutdown.bind(im);
	im.shutdown = (...a) => {
		if (!teardownNotified) {
			teardownNotified = true;
			try {
				opts.onTeardown?.();
			} catch {}
		}
		return origShutdown(...a);
	};

	// —— ←（空编辑器）= 优雅退出，回 agents 列表（CC attach 同款）——
	// 输入拦截走宿主 onTerminalInput 扩展通道（TUI addInputListener，consume 吞键，
	// 比包装 prototype 稳：它是公开 API，且 renderer 切换（fullscreen）后由宿主
	// rebindExtensionTerminalInputListeners 自动重绑）。退出走宿主 Ctrl+D 同一条
	// shutdown()：drainInput → stop TUI → runtimeHost.dispose()（RemoteRuntime
	// 的实现就是 rpc.close()）→ exit(0)，broker 与远端会话照跑。
	const matchesKey = await loadMatchesKey();
	const isBareLeft = (data) =>
		matchesKey ? matchesKey(data, "left") : data === "\x1b[D" || data === "\x1bOD";
	const onLeftExit = (data) => {
		if (!isBareLeft(data)) return undefined; // 其余键原样放行（含 alt/ctrl+left、ctrl+b）
		const ed = im["editor"];
		if (!ed || ed !== im["defaultEditor"]) return undefined; // 选择器 / 扩展对话框占槽：放行
		if (ed.getText().length !== 0) return undefined; // 有内容：← 照旧移动光标
		void im["shutdown"](); // 与 Ctrl+D 同一条优雅退出路径（isShuttingDown 防双触发）
		return { consume: true };
	};
	const installLeftExit = () => {
		// 幂等：同一 handler 引用进 Set 去重，footer 状态按 key 覆盖。
		// switch/new/fork 会话（RemoteRuntime._resync → resetExtensionUI）会清掉
		// 这两者，下面的 rebindCurrentSession 包装在 _resync 末尾重装（闭包动态查
		// 属性，实例替换生效；init 里的首次调用也无害）。
		im["addExtensionTerminalInputListener"](onLeftExit);
		im["setExtensionStatus"]("xbj-attach", "← agents");
	};
	const origRebind = im["rebindCurrentSession"].bind(im);
	im["rebindCurrentSession"] = async (...a) => {
		try {
			await origRebind(...a);
		} finally {
			installLeftExit();
		}
	};
	installLeftExit();

	void runQueue(); // connect→就绪期间积压的事件按序重放

	// —— 劫持 process.exit：IM 的两条 shutdown 路径都以 exit(0) 收尾、run() 是
	// while(true)，只有 exit 能终结它。CLI 直跑时这里只是多一跳（attach 返回后
	// main 自己 exit）；进程内宿主（agents-view）则不被杀、拿回控制权。期间任何
	// exit 调用（含 exit(1)/exit(129)）都转为 attach 的返回/抛错，直到 finally
	// 恢复原函数——避免退出竞态把宿主带走。
	const origExit = process.exit;
	process.exit = (code) => {
		if (settled) return; // 已收尾（防重入）
		settled = true;
		const c = code === undefined ? 0 : code;
		settle(c === 0 ? { code: 0 } : Promise.reject(new Error(`pi 以退出码 ${c} 退出`)));
	};
	try {
		// run() 正常情况下永不返回（exit 劫持收尾）；then 分支只是兜底
		void im.run().then(
			() => !settled && settle({ code: 0 }),
			(e) => !settled && settle(Promise.reject(e)),
		);
		return await done;
	} finally {
		process.exit = origExit;
		settled = true;
		rpc.close();
		// 兜底：exit 若来自未跑完整 shutdown 的路径，补一次 IM.stop（shutdown 已
		// stop 过时 isShuttingDown 为真，跳过）
		try {
			if (!im.isShuttingDown) im.stop?.();
		} catch {}
	}
}

// ---------------------------------------------------------------------------
// CLI main（`node attach-client.mjs …` / `pibg attach`；直跑守卫防 import 副作用）
// ---------------------------------------------------------------------------

async function main() {
	const args = parseArgs(process.argv.slice(2));
	try {
		await attach({ socket: args.socket, cwd: args.cwd, name: args.name, messages: args.messages });
	} catch (e) {
		console.error("attach-client:", e?.message || e);
		process.exit(1);
	}
	// 会话退出（← 空编辑器 / Ctrl+D / Ctrl+C×2 / /quit）≠ 进程退出（CC 同款）：
	// 进程内转入 pi agents 视图（SDK/services 预载共享，重进 ~百 ms）——会话
	// 本就后台常驻，视图里 Enter 回本会话或选别的；q/Esc 才真正退出进程。
	// attach 出错（断连等）仍直接退 1，不进视图。非 tty（脚本管道）不进视图。
	if (!process.stdout.isTTY || !process.stdin.isTTY) process.exit(0);
	try {
		await runAgentsView();
	} catch (e) {
		console.error("attach-client:", e?.stack || e);
		process.exit(1);
	}
	// runAgentsView（agents-view 的 main）挂好 stdin 监听即返回——此后事件
	// 循环归视图，退出由它的 finishExit 直接 process.exit(0)（q/Esc）。这里
	// 不能跟着返回去 exit：否则首帧一画进程就没了（pty 实测复现）。挂住等它。
	await new Promise(() => {});
}

// argv[1] 要 realpath（同 agents-view：~ 是符号链接，import.meta.url 是 realpath）
if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href
) {
	main().catch((e) => {
		console.error("attach-client:", e?.stack || e);
		process.exit(1);
	});
}
