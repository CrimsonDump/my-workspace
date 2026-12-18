#!/usr/bin/env node
/**
 * agents-view — `pi agents`：全屏会话选择器（CC agents view 极简版）。
 *
 *   ↑↓ / j k   移动      Enter / → / l   进入选中会话（attach-client；
 *   退出自动回列表；→/l 与 ← 退出对称，vim 风格对齐 CC）
 *   q / Esc    退出      r       刷新列表
 *   Ctrl+R     重命名光标处会话（底部状态行变内联输入框：预填当前名，
 *              Enter 确认 / Esc 取消；确认后 spawnSync 调 `pibg rename`
 *              写 registry（flock））
 *   Ctrl+X     强制停下光标处会话（二次确认：首按只标记，3 秒内再按
 *              才真停）：spawnSync `pibg stop <sid>`（kill
 *              broker、registry 转 stopped）；成功后刷新即走——该行随
 *              过滤消失；失败底栏报错，列表不动
 *
 * 只显示运行中（● 流式中 / 空闲）的会话，已停（○）与失联（✗）不进列表
 * （2026-12-17 用户定）——恢复是用户显式操作（pibg send 唤醒 / pi
 * attach / pibg adopt），不归本视图；列表空时底栏给出找回路径。
 *
 * 焦点恢复（2026-12-18 用户定）：从会话里退出（←）落到本视图时，光标钉在
 * 刚退出的会话上，且该行名字后面带黄色 « 标记（重名也能认出「我从哪来」）。
 * 三个入口都带焦点：takeover 客户端（pibg attach / 裸 pi 的 ←，传 socket
 * 推 sid）、attachThenView（attach-client 直跑）、视图内 Enter 进出
 * （enterSession 记 sid，返回后 refresh 重新对位——顺序变了也对）。
 *
 * live 会话的状态是探活连接里 get_state 的实时值（流式中 / 空闲；同 pibg
 * list / list_session——registry 的 lastActivity 是 broker 滞后刷写的，
 * 探不到 isStreaming，之前的「全是 idle」就是这么来的）；idle 时长取
 * registry lastActivity（get_state 无该字段）。
 *
 * 非 tty（管道 / 脚本调用）退化为纯文本列表后退出。registry 与 socket 约定
 * 同 bg_broker.py：$XBJ_SESSION_BROKER_DIR/registry.json、<sid>.sock。
 *
 * 两个入口：main（直跑 / pibg agents / runAgentsView 转入）与
 * attachThenView（attach-client 终端直跑的入口，cluster 起）：attach 前预装
 * stdin 监听并武装键所有权状态机，attach 正常退出后进程内转本视图——
 * 与宿主视图 Enter 进会话（enterSession）同一条状态机路径，只是方向相反。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { attach, preload } from "../extensions/xbj-session/client/attach.mjs";

// PI_OFFLINE：无外网出口的机器上，IM.run() 里 fire-and-forget 的版本检查 / 模型
// 目录刷新 / 包更新检查的 fetch 会挂死（glibc DNS ~20s），挂起的请求还会让
// node 的原生退出路径同步阻塞 ~20s（实测 2026-12-17：进程内进出不受影响，
// 但本进程 q 退出会被拖住）。关掉它们换即时进出；已显式设置时尊重——但
// SDK 侧判断是 presence（空串 = 未设），空串 export 会绕过全部注入点（实测
// 2026-12-17：PI_OFFLINE="" 时 q 退出挂 20.0s），故用 ||= 连空串一起兜住；
// 显式 "0"/"false"（有网机器想要更新检查）仍被尊重。
process.env.PI_OFFLINE ||= "1";

const brokerDir = process.env.XBJ_SESSION_BROKER_DIR || path.join(os.homedir(), ".pi", "agent", "xbj-session");
const here = path.dirname(new URL(import.meta.url).pathname);

function loadEntries() {
	let reg = [];
	try {
		reg = JSON.parse(fs.readFileSync(path.join(brokerDir, "registry.json"), "utf8"));
	} catch {
		/* no registry yet */
	}
	const out = [];
	for (const e of reg) {
		if (!e || e.closedAt) continue;
		out.push(e);
	}
	return out;
}

function probe(sock) {
	// 探活 + 实时状态：连接后发 get_state（同 pibg list / bg_broker.probe_socket），
	// 拿 isStreaming 等实时字段（registry 的 lastActivity 是 broker 5s 节流刷写的
	// 滞后值，且反映不了流式中）。三种结果：
	//   null  = 连不上（socket 死）→ lost
	//   {}    = 连上了但 get_state 未应答（活着，状态未知；等价旧 probe 的连通即活）
	//   {...} = get_state 应答的 data（isStreaming / messageCount / …）
	// 广播事件行可能在响应前到达，按 id 跳过；总预算 900ms（本地 socket 正常 <10ms）。
	return new Promise((res) => {
		let buf = "";
		let done = false;
		const s = net.connect(sock);
		const finish = (v) => {
			if (done) return;
			done = true;
			clearTimeout(t);
			s.destroy();
			res(v);
		};
		const t = setTimeout(() => finish({}), 900);
		s.on("connect", () => {
			s.write('{"id":"av-probe","type":"get_state"}\n');
		});
		s.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			let nl;
			while ((nl = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				if (!line.trim()) continue;
				let obj;
				try {
					obj = JSON.parse(line);
				} catch {
					continue;
				}
				if (obj && obj.id === "av-probe" && obj.type === "response") {
					// success=false 对齐 pibg 的 probe_socket：当作不可达（实际不会发生）
					finish(obj.success ? obj.data || {} : null);
					return;
				}
			}
		});
		s.on("error", () => finish(null));
	});
}

// pibg fmt_idle 同款（秒级精度）：45s / 5m / 1h23m
const fmtIdle = (ms) => {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	return `${Math.floor(m / 60)}h${m % 60}m`;
};

async function snapshot() {
	// 只返回运行中（live）的会话（2026-12-17 用户定）：已停（stoppedAt）
	// 不 probe 直接排除；失联（socket 探不到，probe null）同样不进列表。
	// 探活通而 get_state 未应答（{}）仍算运行中（活着，状态未知）。已停 /
	// 失联的找回路径是用户显式操作（pibg send 唤醒 / pi attach / pibg
	// adopt），见文件头——本视图不提供入口。
	const entries = loadEntries();
	const rows = await Promise.all(
		entries.map(async (e) => {
			const sock = e.socket || path.join(brokerDir, `${e.sessionId}.sock`);
			if (e.stoppedAt) return null;
			const st = await probe(sock);
			if (st === null) return null;
			return { e, sock, st };
		}),
	);
	return rows.filter(Boolean);
}

function plainPrint(rows) {
	// rows 已被 snapshot 过滤为仅运行中；已停 / 失联不列出（同全屏视图）。
	if (!rows.length) {
		console.log("没有运行中的 pi 后台会话（已停的：pibg list 查；pibg send <名> <消息> 唤醒；或裸 pi / pibg new 开新的）。");
		return;
	}
	console.log("运行中（可 attach）：");
	for (const r of rows) console.log(`  ${r.e.name}  ${r.e.sessionId}`);
}

// --- fullscreen picker -------------------------------------------------------

const NAME_MAX = 32; // 与 pibg rename 的校验一致（字符数）
let rows = []; // 仅运行中的会话（snapshot 已过滤，无已停 / 失联条目）
let cursor = 0;
let status = "";
let renaming = null; // Ctrl+R 后非空：{ sid, old, buf } —— 底部状态行变内联输入框
let focusSid = null; // 「刚从哪退出」的会话 id：行尾 « 标记 + 回视图时光标对位
let attaching = false; // Enter→attach 整个分支的重入保护（只挡 Enter 再触发）
// —— attach 生命周期的键所有权（修「← 后紧接 q 被吃、进程不退」：实测
//    2026-12-17 pty 复现，旧守卫 if (attaching) return 把 ← 之后 ~90–140ms
//    （IM 拆卸 drainInput/stop/dispose + 列表 refresh）内到达的 q/Esc/Ctrl+C
//    静默丢弃——「退出会话→立刻退选择器」的自然键序正中窗口，表现为
//    「q 后未退」，得再按一次才退；冒烟实测就是这么撞的）——
// inAttach：enterSession 全程为真。此间到达的键只认退出键（→ exitPending，
//   attach 收尾后统一真退：期间 process.exit 被劫持，直接 exit 只会 resolve
//   attach() 杀不掉进程，必须延后到劫持还原之后）。
// imActive：IM 拥有键盘（attach() await 中、尚未开始 shutdown）。全部键丢弃
//   （IM 有自己的 stdin 处理链），仅暂存 lastChunk——IM 开始 shutdown 时
//   （onTeardown，←/Ctrl+D/Ctrl+C×2//quit 任一路径）同步回放它：合并 chunk
//   （pty 把 ← 和 q 拼成一次 data 送达，如 "\x1b[Dq"）里跟在触发键后面的
//   退出键才不会跟着陪葬。回放只认退出键，其余丢弃（拆卸中的画面不该被
//   导航键重绘）。
let inAttach = false;
let imActive = false;
let exitPending = false;
let lastChunk = null;

// 键解码：终端可能把多次按键合并成一次 data 送达（快速连击 / 粘贴 / pty），
// 整块匹配会漏按键（如一次送达 "\x7f\x7f"）；逐字符拆成事件，CSI 序列按
// ECMA-48 吃到终结字节（@–~）为止，只认 ↑↓→；Alt 组合（\x1b+键）与 SS3
// （\x1bO?：F1–F4 等）整体吞掉——修饰后的字符不能泄漏成普通按键。
// 已知局限（终端本身的歧义，非本代码可解）：Esc 紧跟下一个按键且同 chunk
// 送达时，会被当成 Alt 组合吞掉（如 "\x1bj" → Alt+j）。
function* decodeKeys(s) {
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (ch === "\x1b") {
			const n1 = s[i + 1];
			if (n1 === undefined) { yield "esc"; continue; } // 单独 Esc（chunk 末尾）
			if (n1 === "\x1b") { continue; } // Alt+Esc / Alt+CSI 前缀：i++ 落到内层 \x1b 重新进本分支解析
			if (n1 === "O") { i += 2; yield "ignore"; continue; } // SS3（F1–F4 等）：三字节整体吞掉
			if (n1 === "[") {
				let j = i + 2;
				while (j < s.length && !(s[j] >= "@" && s[j] <= "~")) j++;
				const seq = s.slice(i, j + 1);
				if (seq === "\x1b[A") yield "up";
				else if (seq === "\x1b[B") yield "down";
				else if (seq === "\x1b[C") yield "right"; // → 进入：与 ← 退出对称
				else yield "ignore";
				i = Math.min(j, s.length - 1);
				continue;
			}
			i += 1; // Alt+字符：连被修饰的字符一起吞掉
			yield "ignore";
			continue;
		}
		if (ch === "\r" || ch === "\n") { yield "enter"; continue; }
		if (ch === "\x7f" || ch === "\x08") { yield "backspace"; continue; }
		if (ch === "\x03") { yield "ctrlc"; continue; }
		if (ch === "\x12") { yield "ctrlr"; continue; }
		if (ch === "\x18") { yield "ctrlx"; continue; }
		if (ch === "\t" || ch < " ") { yield "ignore"; continue; } // Tab / 其余控制字符
		yield ch; // 可打印字符（多字节 UTF-8 已由 toString 解成字符）
	}
}

// 行全为运行中会话（snapshot 过滤），无需再按状态挑选（原 selectableIdx 已删）。

// 统一退出路径。requestExit：attach 生命周期内只置 exitPending（此时
// process.exit 是 attach() 的劫持版，调了也只 resolve attach、杀不掉进程），
// 收尾点统一 finishExit 真退（劫持已还原）；不在 attach 内则立即真退。
function finishExit() {
	process.stdout.write("\x1b[?1049l\x1b[?25h");
	process.stdin.setRawMode(false);
	process.exit(0);
}
function requestExit() {
	if (inAttach) {
		exitPending = true;
		return;
	}
	finishExit();
}
// attach() 的 onTeardown 回调（IM.shutdown 开始的瞬间，同步调用）：键盘所有
// 权即刻交还，并回放暂存 chunk 里跟在触发键后面的退出键（见 lastChunk 注释）。
function onAttachTeardown() {
	imActive = false;
	if (lastChunk) {
		const buf = lastChunk;
		lastChunk = null;
		for (const ev of decodeKeys(buf.toString())) {
			if (ev === "q" || ev === "esc" || ev === "ctrlc") {
				requestExit();
				return;
			}
		}
	}
}

function draw() {
	const lines = [];
	lines.push(
		renaming
			? "\x1b[2J\x1b[H\x1b[1m pi agents\x1b[0m  \x1b[2m重命名：Enter 确认 · Esc 取消\x1b[0m"
			: "\x1b[2J\x1b[H\x1b[1m pi agents\x1b[0m  \x1b[2m↑↓/jk 移动 · Enter/→/l 进入 · ← 返回 · q/Esc 退出 · r 刷新 · Ctrl+R 重命名 · Ctrl+X 强停（按两次）· \x1b[33m«\x1b[0m\x1b[2m 刚退出\x1b[0m",
	);
	lines.push("");
	for (let i = 0; i < rows.length; i++) {
		const { e, st } = rows[i];
		const stopping = pendingStop && e.sessionId === pendingStop.sid;
		const mark = i === cursor
			? (stopping ? "\x1b[31m!>\x1b[0m " : "\x1b[36m>\x1b[0m ")
			: "  ";
		// « = 刚退出的会话（焦点恢复）：名字后面黄色标记，重名行也能认出
		const focus = e.sessionId === focusSid ? " \x1b[33m«\x1b[0m" : "";
		// 实时状态来自探活连接里的 get_state（流式中 / 空闲，同 pibg list /
		// list_session）；idle 时长来自 registry lastActivity（get_state 无此字段，
		// broker 5s 节流刷写，与 pibg list 同源）。st === {}（通但未应答）退化为空闲。
		const tag = st && st.isStreaming ? "\x1b[32m● 流式中\x1b[0m" : `\x1b[32m●\x1b[0m 空闲 ${fmtIdle(Date.now() - (e.lastActivity || e.spawnedAt || Date.now()))}`;
		lines.push(`${mark}${e.name || e.sessionId}${focus}  ${tag}  \x1b[2m${e.sessionId}\x1b[0m`);
	}
	if (!rows.length) lines.push("  没有运行中的 pi 后台会话（已停的：pibg list 查 · pibg send <名> <消息> 唤醒；或裸 pi / pibg new 开新的）");
	lines.push("");
	if (renaming) {
		lines.push(` 新名字：\x1b[36m${renaming.buf}▏\x1b[0m  \x1b[2m（原：${renaming.old} — Enter 确认 · Esc 取消）\x1b[0m`);
	} else if (pendingStop) {
		lines.push(` \x1b[31m再按一次 Ctrl+X 停止「${pendingStop.name}」（其他键取消，3 秒内有效）\x1b[0m`);
	} else if (status) {
		lines.push(` ${status}`);
	}
	process.stdout.write(lines.join("\n") + "\x1b[K");
}

// Ctrl+X 二次确认态（2026-12-17 用户定，防误杀：单发 Ctrl+X 只标记，3 秒内
// 再按才真停；其他任意键或超时取消）。renaming 态不响应（键事件在那之前
// 已被改名分支接住，ctrlx 事件不会进入本状态机）。
let pendingStop = null; // { sid, name, timer } | null
function setPendingStop(row) {
	clearPendingStop();
	pendingStop = {
		sid: row.e.sessionId,
		name: String(row.e.name || row.e.sessionId),
		timer: setTimeout(() => {
			pendingStop = null;
			draw();
		}, 3000),
	};
	draw();
}
function clearPendingStop() {
	if (!pendingStop) return;
	clearTimeout(pendingStop.timer);
	pendingStop = null;
}

const refresh = async (pinFocus = false) => {
	rows = await snapshot();
	// pinFocus：把光标对回 focusSid 那行（enterSession 返回时用——中间顺序
	// 可能变了；r 手动刷新不带，免得光标被拽走）
	const fi = pinFocus && focusSid ? rows.findIndex((r) => r.e.sessionId === focusSid) : -1;
	if (fi >= 0) cursor = fi;
	else if (cursor >= rows.length) cursor = Math.max(0, rows.length - 1);
	status = "";
	draw();
};

// 离开备用屏 → 进程内 attach（同终端；SDK/services 已预载，Enter 只剩
// socket 连接 + 状态拉取 + IM init）→ 回来重绘列表。
// stdin 契约：监听器全程不摘不挂（实测摘挂 + pause 的组合会让键入在线路
// 规程里丢失）；raw 全程保持 on（IM 的 Terminal 进 stop 时恢复 wasRaw=on）；
// IM 停止后 terminal.stop() pause 的 stdin 由这里 resume。
// 键所有权（模块级 inAttach/imActive/exitPending 注释）：IM 运行中全丢、
// IM 开始拆卸（onTeardown）起只认退出键、收尾点统一真退——否则「← 退出
// 会话后立刻 q」撞进旧守卫的丢弃窗口（q 后不退，2026-12-17 pty 复现）。
async function enterSession(row) {
	process.stdout.write("\x1b[?1049l\x1b[?25h");
	console.error(`enter-trace ${Date.now()} enterSession → ${row?.e?.name}（attach-trace 面包屑见后续行）`); // 2026-12-18 Enter 卡死取证
	inAttach = true;
	imActive = true;
	exitPending = false;
	let code = 0;
	try {
		({ code } = await attach({
			socket: row.sock,
			cwd: row.e.cwd || os.homedir(),
			name: String(row.e.name || row.e.sessionId),
			onTeardown: onAttachTeardown,
		}));
	} catch (e) {
		code = 1;
		console.error(`enter-trace ${Date.now()} attach 出错: ${e?.stack || e}`);
		status = `attach 出错：${String(e?.message || e).slice(0, 120)}`;
	} finally {
		imActive = false;
		lastChunk = null;
	}
	inAttach = false;
	if (exitPending) {
		// attach 已收尾、process.exit 劫持已还原：这是真退出。拆卸期按下的
		// 退出键在这里兑现（q→真退全程 <100ms 量级，实测见测试记录）
		finishExit();
		return;
	}
	process.stdin.setRawMode(true);
	process.stdin.resume();
	process.stdout.write("\x1b[?1049h\x1b[?25l");
	if (code !== 0 && !status) status = `上次 attach 退出码 ${code}`;
}

async function onData(buf) {
	if (imActive) {
		lastChunk = buf; // IM 拥有键盘：丢弃，暂存给 onTeardown 回放（合并 chunk 场景）
		return;
	}
	for (const ev of decodeKeys(buf.toString())) {
		if (inAttach) {
			// attach 分支内但 IM 已不拥有键盘（唤醒等待 / IM 拆卸中 / 收尾
			// refresh）：只认退出键（延后真退），其余丢弃
			if (ev === "q" || ev === "esc" || ev === "ctrlc") requestExit();
			continue;
		}
		if (renaming) {
			// 内联输入框：普通键入、退格；Enter 确认（pibg rename，sid 定位），
			// Esc / Ctrl+C 取消；其余按键（含 jk/r/q、方向键）不再触发列表动作。
			// renaming 逐事件检查：一个 chunk 里 "\x12abc" 也能先开框再收字。
			if (ev === "enter") {
				const sid = renaming.sid;
				const old = renaming.old;
				const name = renaming.buf.trim();
				renaming = null;
				if (!name) {
					status = "名字为空，未改名";
					draw();
					continue;
				}
				const w = spawnSync("pibg", ["rename", sid, name], { encoding: "utf8" });
				if (w.status !== 0) {
					status = `重命名失败：${(w.stderr || w.stdout || w.error?.message || "").trim().split("\n").pop().slice(0, 80)}`;
					draw();
					continue;
				}
				rows = await snapshot();
				const i = rows.findIndex((r) => r.e.sessionId === sid);
				if (i >= 0) cursor = i;
				if (cursor >= rows.length) cursor = Math.max(0, rows.length - 1);
				status = `已重命名「${old}」→「${name}」`;
				draw();
			} else if (ev === "esc" || ev === "ctrlc") {
				renaming = null;
				draw();
			} else if (ev === "backspace") {
				renaming.buf = Array.from(renaming.buf).slice(0, -1).join("");
				draw();
			} else if (typeof ev === "string" && ev.length === 1) {
				// 单字符事件 = 可打印键（命名事件都 ≥2 字符）
				if (Array.from(renaming.buf).length < NAME_MAX) renaming.buf += ev;
				draw();
			}
			continue; // up/down/ctrlr/tab/ignore 在输入框里无意义
		}
		// Ctrl+X 待确认态：其他任意键先取消（键本身继续正常处理，无残留；
		// ctrlx 除外——它走下方确认分支）
		if (pendingStop && ev !== "ctrlx") {
			clearPendingStop();
			draw();
		}
		if (ev === "up" || ev === "k") {
			cursor = cursor > 0 ? cursor - 1 : rows.length - 1;
			draw();
		} else if (ev === "down" || ev === "j") {
			cursor = cursor < rows.length - 1 ? cursor + 1 : 0;
			draw();
		} else if (ev === "r") {
			await refresh();
		} else if (ev === "ctrlr") {
			// Ctrl+R（raw 0x12，与 r 刷新区分）：重命名光标处会话（列表只有运行中条目）
			const row = rows[cursor];
			if (!row) continue;
			const cur = String(row.e.name || row.e.sessionId);
			renaming = { sid: row.e.sessionId, old: cur, buf: cur };
			draw();
		} else if (ev === "ctrlx") {
			// Ctrl+X（raw 0x18，与 r / Ctrl+R 区分）：强制停下光标处会话——
			// **二次确认制**（2026-12-17 用户定，防误杀）：第一次只进待确认态
			// （底栏提示 + 行标记，3 秒内再按才真停，其他键/超时取消）；真停
			// 走 spawnSync `pibg stop <sid>`（kill broker + registry 转 stopped）。
			// 成功后刷新即走（stoppedAt 条目被 snapshot 过滤，该行消失）；
			// 失败底栏报 pibg stderr 末行，列表不动。恢复是显式操作（pibg
			// send 唤醒 / pi attach），状态行顺带给一条找回路径。
			const row = rows[cursor];
			if (!row) continue;
			if (pendingStop && pendingStop.sid === row.e.sessionId) {
				// 3 秒内二次确认：真停
				const name = pendingStop.name;
				clearPendingStop();
				const w = spawnSync("pibg", ["stop", row.e.sessionId], { encoding: "utf8" });
				if (w.status !== 0) {
					status = `停止失败：${(w.stderr || w.stdout || w.error?.message || "").trim().split("\n").pop().slice(0, 80)}`;
					draw();
					continue;
				}
				await refresh();
				status = `已停止「${name}」（找回：pibg send ${name} "<消息>"，或 pibg list）`;
				draw();
			} else {
				// 第一次：进入待确认态
				setPendingStop(row);
			}
		} else if (ev === "enter" || ev === "right" || ev === "l") {
			// Enter / → / l 同一条进入路径（renaming 态在上面已拦：l 是普通字符）
			if (attaching) continue;
			const row = rows[cursor];
			if (!row) continue;
			attaching = true;
			try {
				// 列表只剩运行中条目：无唤醒分支（已停不进列表，找回走
				// pibg send / pi attach / pibg adopt，见文件头）
				await enterSession(row);
				focusSid = row.e.sessionId; // ← 退出回到列表时：光标 + « 都指着它
				await refresh(true);
			} finally {
				attaching = false;
			}
		} else if (ev === "q" || ev === "esc" || ev === "ctrlc") {
			requestExit(); // inAttach 时置 exitPending 等收尾真退，否则立即退
		}
	}
}

// stdin 监听器幂等安装：agents-view 直跑（main）与 attachThenView 预装共用
// 同一个 onData——同一函数 .on 两次会双触发，必须挡。
let stdinListenerInstalled = false;
function ensureStdinListener() {
	if (stdinListenerInstalled) return;
	stdinListenerInstalled = true;
	process.stdin.on("data", onData);
	process.stdin.resume();
}

// 终端 standalone attach（attach-client main 的入口，cluster 补）：attach 前
// 预装 stdin 监听并武装键所有权状态机——与 agents-view 宿主 Enter 进会话
// （enterSession）同一条路径，差别只是方向相反（attach-client 直跑 → 退出
// 会话后转视图；agents-view → 进会话后回列表）：
//   ensureStdinListener：attach 全程在场，IM 拆卸窗口（drainInput 吞键）与
//     收尾 snapshot 期间到达的键不再裸丢；
//   imActive / inAttach / exitPending / lastChunk / onTeardown：见模块头注释
//     ——IM 拥有键盘时全丢暂存，拆卸起只认退出键（→ exitPending），attach
//     收尾后统一兑现：真退（finishExit）或进程内转视图（runAgentsView，
//     SDK/监听器复用，无冷启动）。
// attach 出错（断连等）原样抛回调用方（退 1，不进视图）。
export async function attachThenView(opts = {}) {
	if (!process.stdout.isTTY || !process.stdin.isTTY) {
		await attach(opts); // 非 tty（脚本管道）：纯 attach（旧行为），不进视图
		process.exit(0);
	}
	ensureStdinListener();
	inAttach = true;
	imActive = true;
	exitPending = false;
	// 焦点恢复：记下刚退出的会话（socket 文件名即 sid），进视图时光标钉在它上
	const exitSid = opts.socket ? path.basename(opts.socket).replace(/\.sock$/, "") : null;
	let code = 0;
	try {
		({ code } = await attach({ ...opts, onTeardown: onAttachTeardown }));
	} catch (e) {
		imActive = false;
		lastChunk = null;
		inAttach = false;
		throw e;
	}
	imActive = false;
	lastChunk = null;
	inAttach = false;
	if (exitPending) {
		// 拆卸窗口按下的退出键在这里兑现（process.exit 劫持已还原）：真退
		finishExit();
		return;
	}
	// 会话退出 ≠ 进程退出（CC 同款）：进程内转 pi agents 视图；q/Esc 才退。
	// raw 恢复：IM 的 Terminal stop 把 raw 还给了 attach 前的值（终端直跑 =
	// off），视图需要 raw on（同 enterSession 的收尾）。
	process.stdin.setRawMode(true);
	process.stdin.resume();
	await runAgentsView(exitSid ? { focusSid: exitSid } : {});
	// runAgentsView 挂好 stdin 监听即返回（事件循环归视图，退出由它的
	// finishExit 直接 process.exit(0)）——这里挂住等它，返回即跟随退出。
	await new Promise(() => {});
}

async function main(focusFrom = null) {
	if (!process.stdout.isTTY || !process.stdin.isTTY) {
		plainPrint(await snapshot());
		return;
	}
	// 预热（SDK ~0.9s + matchesKey ~0.1s）与首帧的 snapshot/draw 并行：Enter
	// 时基本已就绪；从 attach-client 进程内转来时（r-fix 起）SDK 已加载，
	// 这里是不花钱的 no-op
	void preload().catch(() => {});
	rows = await snapshot();
	// 焦点恢复：从会话退出落到本视图时，光标钉在刚退出的会话上（takeover /
	// attachThenView 传入；找不到（已停/失联被过滤）就退回首行）
	if (focusFrom) {
		const i = rows.findIndex((r) => r.e.sessionId === focusFrom);
		if (i >= 0) cursor = i;
	}
	process.stdout.write("\x1b[?1049h\x1b[?25l");
	process.stdin.setRawMode(true);
	draw();
	ensureStdinListener();
}

// 可导出的入口（attach-client r-fix 起用）：终端路径 attach 退出（← 等）后
// 进程内转入本视图（CC 同款：会话退出 → 会话列表 → Enter 再进）。
// focusSid：刚退出的会话（« 标记 + 光标对位，重名也能认出从哪来）。
// 注意生命周期：本函数挂好 stdin 监听器即返回（事件循环归视图），真正的
// 退出由 finishExit 直接 process.exit(0)（q/Esc）——调用方 await 它得到
// 的不是「视图结束」，不能跟着退进程（attach-client main 里的挂住注释）。
export async function runAgentsView(opts = {}) {
	if (opts.focusSid) focusSid = opts.focusSid;
	return main(opts.focusSid || null);
}

// argv[1] 要 realpath（~ 是符号链接：node 的 import.meta.url
// 已是 realpath，直接 resolve(argv[1]) 会对不上，直跑静默变 no-op）
if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href
) {
	main().catch((e) => {
		console.error("agents-view:", e?.stack || e);
		process.exit(1);
	});
}
