#!/usr/bin/env node
/**
 * attach-client — CLI 薄壳（2026-12-17 native-attach 起）。
 *
 * 实现已迁往 pi/extensions/xbj-session/client/（attach-core.mjs 可复用件 +
 * attach.mjs 直构路径）；`pibg attach` 默认改走真 pi 进程接管（client/
 * takeover.mjs，经 XBJ_SESSION_ATTACH_* 环境变量），本文件保留：
 *   - CLI 兼容（node attach-client.mjs --socket … 仍可用）；
 *   - 逃生口：XBJ_SESSION_ATTACH_CLIENT=legacy 时 pibg attach 走本壳
 *     （新客户端出问题的一键回滚）。
 * 行为不变：main = attachThenView（attach + agents-view 键所有权状态机）。
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { attachThenView } from "./agents-view.mjs";
import { attach, loadSdk, preload, parseArgs } from "../extensions/xbj-session/client/attach.mjs";

export { attach, loadSdk, preload };
export { RpcConnection, RemoteAgentSession, RemoteRuntime, ExtensionUiRelay } from "../extensions/xbj-session/client/attach-core.mjs";

async function main() {
	const args = parseArgs(process.argv.slice(2));
	// 终端路径（cluster 补全 r-fix）：attachThenView = attach + agents-view 的
	// 键所有权状态机（stdin 监听预装 / IM 拆卸窗口的退出键 / 收尾统一真退
	// 或进程内转视图），与 agents-view 宿主 Enter 进会话同一条路径。
	try {
		await attachThenView({
			socket: args.socket,
			cwd: args.cwd,
			name: args.name,
			messages: args.messages,
		});
	} catch (e) {
		console.error("attach-client:", e?.stack || e?.message || e);
		process.exit(1);
	}
	process.exit(0);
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
