/**
 * attach — 直构路径：完整 attach 生命周期（连接 + 状态拉取 + IM 全程 + 收尾）。
 *
 * 从 attach-client.mjs 终版原样迁移（installLeftExit 提取到 attach-core 共用）。
 * 使用方：agents-view 的进程内进出（enterSession / attachThenView）、CLI 薄壳。
 * takeover 真客户端（client/takeover.mjs）不用本文件——它复用进程内现成的
 * services 与 runner，不重新构造。
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
	SDK_PATH,
	RpcConnection,
	RemoteAgentSession,
	RemoteRuntime,
	ExtensionUiRelay,
	installLeftExit,
} from "./attach-core.mjs";

const HOME = os.homedir();
process.env.PI_OFFLINE ||= "1";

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

export function parseArgs(argv) {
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

export async function attach(opts = {}) {
	const socket = opts.socket;
	if (!socket) throw new Error("缺少 socket（attach({ socket })）");
	const messages = opts.messages ?? [];

	const sdk = await loadSdk();

	const rpc = new RpcConnection(socket);
	await rpc.connect();
	const _t0 = Date.now();
	const _crumb = (tag) => console.error(`attach-trace ${Date.now() - _t0}ms ${tag}`); // 2026-12-18 Enter 卡死取证：stderr 无缓冲，卡在哪一眼可见
	_crumb("connected");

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
	_crumb("pulled");

	const sessionCwd =
		opts.cwd || entriesR.entries?.find((e) => e.type === "session")?.cwd || process.cwd();
	if (sessionCwd && sessionCwd !== process.cwd()) {
		try {
			process.chdir(sessionCwd);
		} catch {}
	}

	// 本地真 services（与 host 同机同文件；按 cwd 缓存——settings 中途改了要
	// 重启 agents-view 才生效，与常驻 pi 同级语义）
	// getServices 带 60s 超时（2026-12-18）：同进程二次 attach（agents 视图
	// Enter）曾无限悬挂且无任何反馈（连接保持、30s 拉取超时已过、无关闭痕迹），
	// 卡点未能定位——超时把静默挂死变成可见错误，面包屑同时落地
	const services = await Promise.race([
		getServices(sdk, sessionCwd || process.cwd()),
		new Promise((_, rej) =>
			setTimeout(() => rej(new Error(`本地 services 初始化超时（cwd=${sessionCwd}）——见 attach-trace 面包屑`)), 60000)
		),
	]);
	_crumb("services");

	// 内存 sessionManager 灌入历史条目（真实 sid：getEntries() 滤掉 session
	// header，inMemory 会随机生成 id，需显式传入——/export jsonl 的 header、
	// 扩展的 ctx.sessionManager.getSessionId() 都依赖它）
	const sm = sdk.SessionManager.inMemory(
		sessionCwd || process.cwd(),
		typeof state.sessionId === "string" ? { id: state.sessionId } : undefined,
		entriesR.entries ?? [],
	);
	// 本地真扩展宿主（takeover 同款形状）：createAgentSessionFromServices 走真
	// agent-session 的 _bindExtensionCore/_applyExtensionBindings，把本地
	// ExtensionRunner 完整接好（appendEntry/exec/getCommands 等 runtime 动作
	// 全部可用），runner 的 sessionManager 就是镜像 sm。没有它（旧直构路径），
	// 扩展命令只能 RPC 到 host 执行——host 的 RPC ui context 对 custom() 是
	// no-op，/seen 全屏永远弹不出；且流式中提交会被 host 的 steer 拒绝
	// （"cannot be queued"）→ 客户端 uncaughtException → attach 崩回列表
	// （2026-12-17 用户实测 pi agents→Enter→/seen）。prompts 一律经 RPC 走
	// host，本地会话只做扩展宿主（takeover 路径里这个会话由 main.js
	// --no-session 提供，这里自建；创建失败退回 Fake 镜像，行为同旧版）。
	let localRunner = null;
	try {
		// 返回 { session, extensionsResult, modelFallbackMessage } 包装（sdk.js）
		const local = await sdk.createAgentSessionFromServices({
			services,
			sessionManager: sm,
		});
		localRunner = local.session.extensionRunner;
	} catch (e) {
		console.error("attach: 本地扩展宿主创建失败（扩展命令将走 host RPC）:", e?.message || e);
	}
	session = new RemoteAgentSession({
		rpc,
		services,
		sessionManager: sm,
		state,
		messages: messagesR.messages ?? [],
		commands: (commandsR.commands ?? []).filter((c) => c.source === "extension"),
		sdk,
		localRunner,
	});
	session._installManager(sm); // appendLabelChange 改道 RPC set_session_name
	session._refreshUsage();
	// 双开防线的自愈上报（同 takeover 9b）：宿主可能已切到别的水会话
	session._syncSessionState();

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
	// 提交路径的底栏告警（attach-core 的 onPromptError）：im 就绪后注入
	session.onPromptError = (msg) => im["showWarning"]?.(msg);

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
	installLeftExit(im, matchesKey);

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
		_crumb("im-run");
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

