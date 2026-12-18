/**
 * takeover — 真 pi 进程内的 xbj-session 客户端接管（设计稿
 * pi/docs/xbj-native-attach-plan.md §一 / §二）。
 *
 * 装载条件：XBJ_SESSION_ATTACH_SOCKET 存在（pibg attach 注入，exec 的是
 * dist/cli.js --no-session）。xbj-session 扩展工厂 await 调本模块——工厂在
 * IM 构造**之前**跑（loader.js:561 await factory），此时一次性 patch
 * InteractiveMode.prototype.run；origRun 开头把 im.runtimeHost 换成 RPC 背书
 * 的 RemoteRuntime。IM 对 session 的全部访问走 this.runtimeHost / this.session
 * 动态 getter（interactive-mode.js:441,453），swap 后 init()/rebind/subscribe/
 * render 全部落到远端。
 *
 * 与直构路径（client/attach.mjs，agents-view 进程内进出用）的差异：
 *   - services / ExtensionRunner 复用**本进程现成的**（main.js 建的本地
 *     session 里就有）——扩展只加载一次，真 runner 原生在场；
 *   - 构造器把 rebind 回调注册在旧 runtime 上、footer 捕获了本地 session——
 *     swap 后重注册（镜像 interactive-mode.js:461-467）+ footer.setSession 重指；
 *   - 初始消息注入 im.options.initialMessage（run() 开头才解构）。
 *
 * 硬约束（阶段 1 实测）：客户端 pi 必须经 dist/cli.js 启动（bundle 内的
 * InteractiveMode 与扩展 import dist/index.js 拿到的不是同一个类，patch 打
 * 不中）。pibg attach 负责 exec 正确入口。
 */
import path from "node:path";
import os from "node:os";
import process from "node:process";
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

/** pi-tui 的 matchesKey（与 attach.mjs 同款 deep import；失败退化 legacy 匹配）。 */
async function loadMatchesKey() {
	try {
		const { pathToFileURL } = await import("node:url");
		const pkgRoot = path.dirname(path.dirname(SDK_PATH));
		const m = await import(
			pathToFileURL(path.join(pkgRoot, "node_modules", "@earendil-works", "pi-tui", "dist", "index.js")).href
		);
		return m.matchesKey ?? null;
	} catch {
		return null;
	}
}

let installed = false; // /reload 后工厂重跑时幂等跳过（IM 已在远端 runtime 上）

/**
 * 装 takeover：patch IM.prototype.run（一次性）。扩展工厂里 await 调用——
 * jiti 内动态 import SDK 与 main.js 共享同一 Node ESM 模块注册表（阶段 1
 * 实测验证；注意宿主必须是 dist/cli.js 而非 bundle 入口）。
 */
export async function installClientTakeover(opts = {}) {
	if (installed) return;
	const socket = opts.socket || process.env.XBJ_SESSION_ATTACH_SOCKET;
	if (!socket) throw new Error("takeover: 缺少 XBJ_SESSION_ATTACH_SOCKET");
	installed = true;

	const sdk = await import(SDK_PATH);
	const IM = sdk.InteractiveMode;
	if (typeof IM?.prototype?.run !== "function") {
		throw new Error("takeover: InteractiveMode 不可用（bundle 入口？需 dist/cli.js）");
	}

	const origRun = IM.prototype.run;
	IM.prototype.run = async function (...args) {
		IM.prototype.run = origRun; // one-shot：只劫持本次构造的 IM
		let exitGuard;
		try {
			exitGuard = await takeover(this, sdk, { ...opts, socket });
		} catch (e) {
			// 接管失败宁可起不来也不带病跑：原样退出（pibg/调用方看到退出码）
			console.error("takeover: 接管失败:", e?.stack || e);
			process.exit(1);
		}
		// exit 劫持：IM 的 shutdown 以 exit(code) 收尾、run() 是 while(true)，
		// 劫持期间一切 exit 只结算（settled），收尾统一回到这里：
		//   exit(0)    = 会话正常结束 → 恢复 exit、清连接、转 agents 视图；
		//   exit(非 0) = 出错路径（断连兜底 closeHandler / IM 的 uncaughtCrash
		//               → exit(1) / run() 自身 reject）→ 恢复 exit、清连接、
		//               真 exit(code)。
		// 关键红线：结算**绝不 reject 出去**。pi 的 cli.js 调 main() 是裸调用
		// （cli.js 尾部 main(argv)，无 .catch），任何从 run() 逃逸的 rejection
		// 都无人接；而断连 / uncaughtCrash 路径又都先调过 IM.stop()——它内部
		// unregisterSignalHandlers 把 pi 的 uncaughtException 处理器摘了——
		// 逃逸的 rejection 只会变成 Node 的 fatal dump（2026-12-18 用户实测
		// 三连崩：「Error: pi 以退出码 1 退出 … Node.js v24.18.0」，pty 复现
		// byte 级一致）。
		const settled = { done: false };
		let settle;
		const done = new Promise((r) => (settle = r));
		const origExit = process.exit;
		process.exit = (code) => {
			if (settled.done) return;
			settled.done = true;
			settle({ code: code === undefined ? 0 : code });
		};
		let cleaned = false;
		const cleanup = () => {
			if (cleaned) return;
			cleaned = true;
			exitGuard?.();
		};
		try {
			void origRun.apply(this, args).then(
				() => !settled.done && settle({ code: 0 }),
				(e) => !settled.done && settle({ code: 1, error: e }),
			);
			const result = await done;
			// 会话退出已收尾：恢复 process.exit（否则视图的 finishExit 被劫持吞
			// 掉，agents 视图的 q 退不了进程），清理连接，然后转视图（挂住）。
			process.exit = origExit;
			cleanup();
			if (result.code !== 0) {
				// 非 0：真退（调用方 / pibg 看到退出码）。消息由触发方打印过了
				// （closeHandler 的断连行 / IM uncaughtCrash 的崩溃报告）；只有
				// run() 自身的 rejection 还没人报，这里补上。
				if (result.error !== undefined) {
					console.error("takeover: pi 客户端运行出错:", result.error?.stack || result.error);
				}
				process.exit(result.code);
			}
			try {
				await enterAgentsView(socket);
			} catch (e) {
				// 转视图失败也不能让 rejection 逃逸（同上红线）：报错真退
				console.error("takeover: 进 agents 视图失败:", e?.stack || e);
				process.exit(1);
			}
			return result;
		} finally {
			process.exit = origExit;
			cleanup();
		}
	};
}

/** 会话退出后进程内转 agents 视图（动态 import 避免静态循环依赖）。
 * socket → sid 传入：视图把光标钉在刚退出的会话上 + « 标记（重名也能认出）。 */
async function enterAgentsView(socket) {
	if (!process.stdout.isTTY || !process.stdin.isTTY) {
		process.exit(0); // 非 tty（脚本管道）：纯会话客户端，直接退
	}
	const { runAgentsView } = await import(
		new URL("../../../xbj-session/agents-view.mjs", import.meta.url).href
	);
	// 拆卸窗口退出键：runAgentsView 挂好 stdin 监听即返回，挂好前用临时监听
	// 接住 q/Esc/Ctrl+C 直接真退（对齐 attachThenView 的键所有权语义）。
	const tmp = (buf) => {
		for (const ch of buf.toString("utf8")) {
			if (ch === "q" || ch === "\x1b" || ch === "\x03") {
				process.exit(0);
			}
		}
	};
	process.stdin.on("data", tmp);
	try {
		const focusSid = socket ? path.basename(socket).replace(/\.sock$/, "") : null;
		await runAgentsView(focusSid ? { focusSid } : {}); // 挂监听即返回；事件循环归视图（finishExit 退出）
	} finally {
		process.stdin.removeListener("data", tmp);
	}
	await new Promise(() => {}); // 挂住：退出权在视图
}

async function takeover(im, sdk, opts) {
	const socket = opts.socket;

	// 1) 连接 + 初始状态拉取（connect→就绪之间的事件先排队，就绪后按序重放）
	const rpc = new RpcConnection(socket);
	await rpc.connect();
	const queued = [];
	let session = null;
	let relay = null;
	let pumping = false;
	const runQueue = async () => {
		if (pumping) return;
		pumping = true;
		while (queued.length > 0) {
			const obj = queued.shift();
			try {
				if (obj?.type === "extension_ui_request") {
					void relay?.handle(obj);
				} else if (session) {
					await session.processWire(obj);
				}
			} catch (e) {
				console.error("takeover: 事件泵出错:", e?.message || e);
			}
		}
		pumping = false;
	};
	rpc.eventHandler = (obj) => {
		queued.push(obj);
		void runQueue();
	};

	const [state, entriesR, messagesR] = await Promise.all([
		rpc.request({ type: "get_state" }, 30000),
		rpc.request({ type: "get_entries" }, 60000),
		rpc.request({ type: "get_messages" }, 60000),
	]);

	// 2) 复用进程内现成的资源：main.js 建的本地 runtime 的 services 与真
	//    ExtensionRunner（本地扩展的原生注册表——命令/UI/渲染器本地执行）
	const localRuntime = im.runtimeHost;
	const localSession = localRuntime.session;
	const services = localRuntime.services;
	const runner = localSession.extensionRunner;

	// 3) 远端内存管理器灌历史；sessionFile 展示用（persist=false 不写盘）。
	//    真实 sid：getEntries() 滤掉 session header，inMemory 会随机生成 id，
	//    必须显式传入（what-model-sees 按 sid 匹配 host 落盘的快照）
	const sm = sdk.SessionManager.inMemory(
		localSession.sessionManager.getCwd(),
		typeof state.sessionId === "string" ? { id: state.sessionId } : undefined,
		entriesR.entries ?? [],
	);
	try {
		if (state.sessionFile) sm.sessionFile = state.sessionFile;
	} catch {}

	session = new RemoteAgentSession({
		rpc,
		services,
		sessionManager: sm,
		state,
		messages: messagesR.messages ?? [],
		commands: [], // localRunner 模式不用 Fake 镜像
		sdk,
		localRunner: runner,
	});
	session._installManager(sm); // runner.sessionManager 重指远端管理器
	session._refreshUsage();

	const runtime = new RemoteRuntime({ rpc, services, session });
	relay = new ExtensionUiRelay(rpc);
	relay.attach(im);
	session._runtimeResync = () => runtime._resync();
	session._onPiRestarted = () => {
		void runtime._resync().catch(() => {});
	};

	// 4) swap：此后 IM 的一切 session/runtimeHost 访问都指远端
	im.runtimeHost = runtime;

	// 5) 重注册构造器建在旧 runtime 上的回调（镜像 interactive-mode.js:461-467）
	runtime.setBeforeSessionInvalidate(() => {
		im.resetExtensionUI();
	});
	runtime.setRebindSession(async () => {
		await im.rebindCurrentSession({ renderBeforeBind: true });
		im.themeController.applyFromSettings();
		im.showRuntimeDiagnostics(runtime.takeUnreportedDiagnostics());
	});

	// 6) footer 重指（构造器捕获的是本地 session；setSession 是公开方法）
	im.footer.setSession(session);
	im.footer.setAutoCompactEnabled(session.autoCompactionEnabled);

	// 6b) 提交路径的底栏告警（attach-core 的 onPromptError）：本地已注册的
	// 命令在 localRunner 分支本地执行不走 RPC，但 host-only 扩展命令流式中
	// 提交仍会撞 host 的 steer 拒绝——降级为警告而不是 uncaughtException。
	session.onPromptError = (msg) => im["showWarning"]?.(msg);

	// 7) ←（空编辑器）优雅退出（attach.mjs 同款，经 attach-core 共用实现）
	const matchesKey = await loadMatchesKey();
	installLeftExit(im, matchesKey);

	// 8) 初始消息：首条注入 initialMessage（run() 开头才解构 this.options），
	//    其余 follow_up 预排队（RPC prompt 在 disposition 即返回，交给 IM 的
	//    initialMessages 循环会撞流式降级 steering）
	const messages = opts.messages ?? parseMessagesEnv();
	if (messages.length > 0) {
		im.options = { ...im.options, initialMessage: messages[0] };
		for (const extra of messages.slice(1)) {
			await rpc.request({ type: "follow_up", message: extra }, 60000);
		}
	}

	// 9) 断连兜底：broker 死了 = 会话停了——恢复终端、报错退出（不静默挂死）。
	//    exit(1) 走劫持位，由 installClientTakeover 的包装器统一真退（2026-
	//    12-18 修复：此前包装器把它变成 rejection 抛回，而 pi 的 main 不接
	//    rejection，变成 Node fatal dump 崩给用户看）。
	rpc.closeHandler = () => {
		try {
			im["stop"]?.();
		} catch {}
		console.error("takeover: 与会话的连接已断开（会话被停止或 broker 退出）。");
		process.exit(1);
	};

	// 9b) 双开防线的自愈上报：宿主的当前会话可能在旧客户端时期已切走
	//     （/new 等）——初始拉取后上报一次，registry.currentSessionId
	//     补齐后 pibg 收编路径才不会双开同一会话文件
	session._syncSessionState();

	void runQueue(); // connect→就绪期间积压事件按序重放

	// 退出兜底：exit 劫持的 finally 里补一次 IM.stop（shutdown 已 stop 过则跳过）
	return () => {
		rpc.close();
		try {
			if (!im.isShuttingDown) im.stop?.();
		} catch {}
	};
}

function parseMessagesEnv() {
	const raw = process.env.XBJ_SESSION_ATTACH_MESSAGES;
	if (!raw) return [];
	try {
		const arr = JSON.parse(raw);
		return Array.isArray(arr) ? arr.map(String) : [];
	} catch {
		return [];
	}
}
