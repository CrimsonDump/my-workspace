/**
 * attach-core — RemoteRuntime / RemoteAgentSession / 事件泵 / UI relay。
 *
 * 从 attach-client.mjs（attach-cluster 终版，114/114 绿）原样迁移的可复用件；
 * 差异只有四处（搜 localRunner）：
 *   1. RemoteAgentSession 构造可注入 localRunner（takeover 真客户端）：
 *      本地真 ExtensionRunner 代替 Fake 镜像——扩展原生加载，命令/UI/渲染器
 *      本地执行；
 *   2. bindExtensions 在 localRunner 时把 IM 的 uiContext/actions 转发给
 *      runner（同 agent-session.bindExtensions 的绑定面）；
 *   3. resync 不再重建 Fake runner（localRunner 模式下 runner 持续在场）；
 *   4. _installManager 把 runner.sessionManager 重指远端内存管理器（扩展
 *      ctx.sessionManager 读到真条目与真 sid）。
 * 行为修复（压缩 resync / reload 钩子 / 键状态机）全部原样继承。
 */
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const HOME = os.homedir();
process.env.PI_OFFLINE ||= "1";

// 断连取证（2026-12-18）：takeover 客户端三次「与会话的连接已断开」崩溃
// 时 broker 全程活着且无 drop 记录，客户端 socket 的 close 来源不明（对端
// FIN vs 本地 destroy）。RpcConnection 把 socket 生命周期事件逐行记到
// broker 目录（attach-forensics-<pid>.log），下次发生时对照两端日志即可
// 定位触发端。低频事件（connect/end/error/close 每连接最多各一次），
// 同步 append 无性能顾虑；写不进去静默（取证不能影响主流程）。
function forensic(tag, extra = "") {
	try {
		const dir = process.env.XBJ_SESSION_BROKER_DIR || path.join(HOME, ".pi", "agent", "xbj-session");
		const line = `[${new Date().toISOString()}] pid=${process.pid} ${tag}${extra ? " " + extra : ""}\n`;
		fs.appendFileSync(path.join(dir, `attach-forensics-${process.pid}.log`), line);
	} catch {}
}

function resolveSdkPath() {
	if (process.env.XBJ_SESSION_PI_SDK) return process.env.XBJ_SESSION_PI_SDK;
	const roots = [
		path.join(HOME, ".local/lib/node_modules/@earendil-works/pi-coding-agent"),
		"/usr/local/lib/node_modules/@earendil-works/pi-coding-agent",
		"/usr/lib/node_modules/@earendil-works/pi-coding-agent",
	];
	const marker = "/@earendil-works/pi-coding-agent/dist/";
	// 当前进程就是真 pi dist/cli.js（native attach / resume handoff）时，
	// argv[1] 的 realpath 直接给出包根
	let argv1 = "";
	try {
		argv1 = fs.realpathSync(process.argv[1] || "");
	} catch {}
	if (argv1.includes(marker)) {
		roots.unshift(argv1.slice(0, argv1.indexOf(marker)) + "/@earendil-works/pi-coding-agent");
	}
	// PATH 上其它 pi 启动器（npm 全局软链）：wrapper 本身不是软链，跳过即可
	for (const d of (process.env.PATH || "").split(path.delimiter)) {
		if (!d) continue;
		try {
			const real = fs.realpathSync(path.join(d, "pi"));
			if (real.includes(marker)) {
				roots.push(real.slice(0, real.indexOf(marker)) + "/@earendil-works/pi-coding-agent");
			}
		} catch {}
	}
	for (const r of roots) {
		try {
			const idx = path.join(r, "dist", "index.js");
			if (fs.existsSync(idx)) return idx;
		} catch {}
	}
	return path.join(HOME, ".local/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
}

export const SDK_PATH = resolveSdkPath();


export class RpcConnection {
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
				forensic("sock-connect", this.socketPath);
				resolve();
			});
			this.sock.on("end", () => forensic("sock-end", "对端 FIN（broker 侧关了它的端）"));
			this.sock.on("data", (chunk) => this._onData(chunk));
			this.sock.on("error", (err) => {
				if (this.closed) return;
				this.closed = true;
				forensic("sock-error", `${err?.code || ""} ${err?.message || err}`);
				clearTimeout(timer);
				for (const p of this.pending.values()) {
					clearTimeout(p.timer);
					p.reject(new Error(`连接错误: ${err.message}`));
				}
				this.pending.clear();
				reject?.(err);
				this.closeHandler?.(err);
			});
			this.sock.on("close", (hadError) => {
				forensic("sock-close", `hadError=${hadError} localClosed=${this.closed}`);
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
		// 取证：谁调的 close（exitGuard / dispose / ……），取栈顶几帧
		const stack = (new Error().stack || "").split("\n").slice(2, 6).join(" <- ");
		forensic("rpc-close-local", stack);
		try {
			this.sock.end();
			this.sock.destroy();
		} catch {}
	}
}

// ---------------------------------------------------------------------------
// StreamReconstructor — 从线上的 message_update 增量重建累积消息快照
// ---------------------------------------------------------------------------


export class StreamReconstructor {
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


export class FakeAgent {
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


export class FakeExtensionRunner {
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

export class RemoteAgentSession {
	constructor({ rpc, services, sessionManager, state, messages, commands, sdk, localRunner }) {
		this.rpc = rpc;
		this._services = services;
		this._sdk = sdk;
		this._sessionManager = sessionManager;
		this._agent = new FakeAgent();
		// localRunner（takeover 真客户端）：本地真 ExtensionRunner——扩展原生
		// 加载，命令/UI/渲染器本地执行。缺省（直构路径）用 Fake 镜像。
		this._localRunner = localRunner;
		this._extensionRunner = localRunner ?? new FakeExtensionRunner(commands);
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
		this._syncSeq = 0; // xbj_session_sync 线 id 序号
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

	/** 通知 broker 宿主当前会话（双开防线的客户端侧）：xbj_session_sync。
	 * 触发点：attach 初始拉取后（自愈：宿主可能在旧客户端时期已切走）、
	 * resync（switch/new/fork/reload）、setSessionName。broker 据此更新
	 * registry.currentSessionId（+name），pibg 的 ensure_hosted 收编前先
	 * 按它找活宿主——否则 /new 切走后 pi -c 会把新会话收编成第二个宿主，
	 * 双进程写同一文件（2026-12-18 用户实测踩坑）。fire-and-forget：旧
	 * broker 不认识这行会转发给 pi（未知命令，应答被忽略），无害。 */
	_syncSessionState() {
		const sid = typeof this._sessionId === "string" ? this._sessionId : "";
		if (!sid) return;
		const name = typeof this._sessionName === "string" ? this._sessionName : "";
		try {
			this.rpc.send({
				id: `xbj-sync-${process.pid}-${++this._syncSeq}`,
				type: "xbj_session_sync",
				sid,
				...(name ? { name } : {}),
			});
		} catch {}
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
		// localRunner（native 客户端）：扩展命令**本地执行**——本地 runner 的
		// 命令拿本地 ctx（ctx.mode==="tui"，custom 全屏等真 TUI 能力可用），
		// 不 RPC 到 host：host 的 RPC ui context 对 custom() 是 no-op
		// （rpc-mode.js:157-160，官方 docs/rpc-extension-ui.md Limitations），
		// 在 host 执行 = /seen 全屏弹不出。与 agent-session.prompt 的
		// _tryExecuteExtensionCommand 同构（getCommand → createCommandContext
		// → handler；错误经 runner.emitError）。
		if (
			this._localRunner &&
			options.expandPromptTemplates !== false &&
			typeof text === "string" &&
			text.startsWith("/")
		) {
			const spaceIndex = text.indexOf(" ");
			const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
			const command = this._localRunner.getCommand(commandName);
			if (command) {
				const ctx = this._localRunner.createCommandContext();
				try {
					await command.handler(spaceIndex === -1 ? "" : text.slice(spaceIndex + 1), ctx);
				} catch (err) {
					this._localRunner.emitError?.({
						extensionPath: `command:${commandName}`,
						event: "command",
						error: err instanceof Error ? err.message : String(err),
					});
				}
				return;
			}
		}
		const images = options.images?.length ? options.images : undefined;
		if (options.streamingBehavior) {
			const cmd =
				options.streamingBehavior === "steer"
					? { type: "steer", message: text, images }
					: { type: "follow_up", message: text, images };
			// 流式提交的 rejection 不能逃逸：editor.onSubmit 不被 await/catch
			// （pi-tui editor.js:1134 直接 this.onSubmit(result)），逃逸的 rejection
			// 会撞 IM 的 uncaughtCrash → 劫持的 exit → attach 中断回列表（2026-12-17
			// 实测：直构路径无本地 runner，流式中打 /seen → host 的 steer 对扩展
			// 命令拒绝 "cannot be queued" → 崩）。降级为底栏警告，attach 存活。
			// host 只在 host-only 扩展命令上会拒绝（本地注册的命令已在上面的
			// localRunner 分支本地执行，不排队）。
			try {
				await this.rpc.request(cmd, 60000);
			} catch (e) {
				this._reportPromptError(e);
			}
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

	/**
	 * 底栏警告通道（可选）：两路径（takeover / attach）在 IM 就绪后注入
	 * im.showWarning。提交路径的 RPC 错误经它呈现，而不是抛回给不接异常的
	 * 调用方（editor.onSubmit）。
	 */
	onPromptError = null;

	_reportPromptError(e) {
		console.error("attach-client: 提交出错:", e?.message || e);
		try {
			this.onPromptError?.(`发送失败：${String(e?.message || e).slice(0, 160)}`);
		} catch {}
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
		// 登记表名跟走（双开防线同一条上报线）
		this._syncSessionState();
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
	async bindExtensions(bindings) {
		// takeover 真客户端：IM 的 uiContext/actions 转发给本地真 runner
		// （同 agent-session.bindExtensions 的绑定面）。直构路径维持 no-op。
		const runner = this._localRunner;
		if (!runner) return;
		if (bindings?.uiContext !== undefined) runner.setUIContext?.(bindings.uiContext, bindings.mode);
		if (bindings?.commandContextActions !== undefined)
			runner.bindCommandContext?.(bindings.commandContextActions);
		if (bindings?.onError !== undefined) runner.onError?.(bindings.onError);
		await runner.emit?.({ type: "session_start", reason: "resume" });
	}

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
		if (!this._localRunner) {
			this._extensionRunner = new FakeExtensionRunner(
				(commandsR.commands ?? []).filter((c) => c.source === "extension")
			);
		}
		// 重建内存 sessionManager（get_entries 含 header，append 顺序即树序）
		this._rebuildManager(entriesR.entries ?? []);
		this._reconstructor.onEnd();
		// 切会话/换新后上报宿主当前会话（双开防线，见 _syncSessionState）
		this._syncSessionState();
	}

	/** get_entries 全量重拉 → 重建内存 sessionManager（resync 与压缩同步共用）。 */
	async _reloadEntries() {
		const entriesR = await this.rpc.request({ type: "get_entries" }, 60000);
		this._rebuildManager(entriesR.entries ?? []);
	}

	_rebuildManager(entries) {
		const { SessionManager } = this._sdk;
		const cwd = this._sessionManager.getCwd();
		// 真实 sid：getEntries() 会滤掉 session header，inMemory 拿不到 header.id
		// 会生成随机 id——客户端从此与 host 会话对不上号（what-model-sees 的
		// 磁盘同步按 sessionId 匹配 host 落盘快照）。传入镜像的 sid。
		const sm = SessionManager.inMemory(
			cwd,
			typeof this._sessionId === "string" ? { id: this._sessionId } : undefined,
			entries,
		);
		this._installManager(sm);
	}

	_installManager(sm) {
		const rpc = this.rpc;
		// /name 走 session.setSessionName（RPC）；sessionManager.appendLabelChange
		// （TUI 有一处直接调）改道同一条路，避免只在内存里改名
		sm.appendLabelChange = async function (_targetId, label) {
			if (label) await rpc.request({ type: "set_session_name", name: label }, 30000);
		};
		// sessionFile（host 的真实会话文件，persist=false 不会写盘）：shutdown 的
		// “To resume” 提示、/session 显示、以及扩展（what-model-sees）从镜像
		// sessionFile 推导捕获目录都依赖它——resync/_rebuildManager 重建内存
		// 管理器时也统一在这里补上，避免 /reload、压缩 resync 后丢失
		if (this._sessionFile) {
			try {
				sm.sessionFile = this._sessionFile;
			} catch {}
		}
		this._sessionManager = sm;
		// takeover 真客户端：runner 上的 sessionManager 同步重指——扩展的
		// ctx.sessionManager 要读到远端真条目与真 sid
		if (this._localRunner) this._localRunner.sessionManager = sm;
	}
}

// ---------------------------------------------------------------------------
// RemoteRuntime —— AgentSessionRuntime shim（TUI 只用 11 个成员）
// ---------------------------------------------------------------------------


export class RemoteRuntime {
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


export class ExtensionUiRelay {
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

/**
 * installLeftExit — ←（空编辑器）优雅退出（CC attach 同款 return-to-view）。
 * 从 attach-client.mjs 终版提取（attach 直构与 takeover 共用）：经宿主扩展
 * 输入通道拦截无修饰左键，编辑器为空时触发宿主 Ctrl+D 同一条 shutdown()；
 * rebindCurrentSession 包装保证 switch/new/fork/resetExtensionUI 后幂等重装。
 */
export function installLeftExit(im, matchesKey) {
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
const install = () => {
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
		install();
	}
};
install();
}
