/**
 * handoff — `pi -r` 原生化（2026-12-18，用户定：原生的功能就用原生，
 * 不再手搓选择器）。
 *
 * 装载条件：XBJ_SESSION_RESUME_OUT 存在（pibg resume 注入）。pibg resume
 * 起的就是**真 pi**（dist/cli.js -r …）：原生会话选择器（SessionSelector
 * Component：搜索 / re: 正则 / "短语"精确 / Tab 切 Current Folder ↔ All /
 * 排序 / 改名 / 删除 / 主题 / 键位）与原生 pi -r 完全同一代码路径，本模块
 * 不碰它。选择器在 main.js createSessionManager（:610）里跑完、createRuntime
 * 加载扩展工厂（IM 构造之前，loader.js:561 await factory——native-attach
 * 阶段 1 已实测的顺序）时本模块装 patch；IM.run()（interactive-mode.js:940）
 * 开头才 init()（rebind/subscribe/render 全在后面），patch 在这里拿到「原生
 * 已经解析好的会话」——-r 选中的、--session/--session-id 指到的、-c 续上
 * 的，无论哪种，都是 IM 即将本地运行的那个会话——把 {sid, sessionFile,
 * cwd} 写进交接文件后干净退出（exit 0），托管交给 pibg 接力：
 * ensure_hosted → attach（native takeover 客户端）。
 *
 * 退出时机为什么干净：
 *   - 选择器收尾已恢复终端（selectSession 的 stopUi → flushStdout）；
 *   - IM 还没 init：没挂 TUI（mountInteractiveTui 在 init 里）、没注册
 *     信号处理器、没进 raw mode；
 *   - 会话文件未被写（SessionManager.open 纯读；-n/--name 的
 *     appendSessionInfo 是 main.js:635 的原生行为，早于且独立于本 patch，
 *     pibg 侧已按「客户端原生落盘」对齐——piArgs 里不再带 -n）。
 *
 * 未选（q/Esc/Ctrl+C）：原生在 createSessionManager 里就 exit(0)
 * （「No session selected」），走不到扩展加载，没有交接文件，pibg 静默
 * 退 0——与原生完全一致。
 *
 * 与 takeover（ATTACH_SOCKET 分支）的分工：takeover 连既有 broker 把 IM
 * 换成 RemoteRuntime（attach 客户端）；handoff 不连任何 socket，只把原生
 * 选定的会话交出去（-r 客户端）。两分支互斥，pibg 保证不在同一进程同时
 * 注入（resume 客户端环境会清掉 ATTACH_*）。
 */
import fs from "node:fs";
import process from "node:process";
import { SDK_PATH } from "./attach-core.mjs";

process.env.PI_OFFLINE ||= "1";

let installed = false; // /reload 后工厂重跑时幂等跳过

/**
 * 装 resume 交接：patch IM.prototype.run（一次性）。扩展工厂里 await 调用
 * ——jiti 内动态 import SDK 与 main.js 共享同一 Node ESM 模块注册表
 * （同 takeover；宿主必须是 dist/cli.js 而非 bundle 入口，pibg 保证）。
 */
export async function installResumeHandoff(opts = {}) {
	if (installed) return;
	const out = opts.out || process.env.XBJ_SESSION_RESUME_OUT;
	if (!out) throw new Error("handoff: 缺少 XBJ_SESSION_RESUME_OUT");
	installed = true;

	const sdk = await import(SDK_PATH);
	const IM = sdk.InteractiveMode;
	if (typeof IM?.prototype?.run !== "function") {
		throw new Error("handoff: InteractiveMode 不可用（bundle 入口？需 dist/cli.js）");
	}

	const origRun = IM.prototype.run;
	IM.prototype.run = async function (...args) {
		IM.prototype.run = origRun; // one-shot：只拦本次构造的 IM
		let payload;
		try {
			// this.session / this.sessionManager 是动态 getter
			// （interactive-mode.js:441,453）→ 原生解析好的本地会话
			const sess = this.session;
			const sm = sess?.sessionManager;
			payload = {
				sid: String(sess?.sessionId ?? ""),
				sessionFile: String(sess?.sessionFile ?? ""),
				cwd: String(sm?.getCwd?.() ?? process.cwd()),
			};
		} catch (e) {
			// 宁可响亮失败也不静默前台裸跑（托管承诺不能无声失效）
			console.error("handoff: 读取会话信息失败:", e?.stack || e);
			process.exit(1);
		}
		if (!payload.sid) {
			console.error("handoff: 会话无 id（--no-session 形状不该走到这里）");
			process.exit(1);
		}
		try {
			// wx：文件必须由本次交接创建（pibg 预占过名，存在即异常）
			fs.writeFileSync(out, JSON.stringify(payload), { flag: "wx" });
		} catch (e) {
			console.error(`handoff: 写交接文件失败（${out}）:`, e?.message || e);
			process.exit(1);
		}
		process.exit(0);
	};
}
