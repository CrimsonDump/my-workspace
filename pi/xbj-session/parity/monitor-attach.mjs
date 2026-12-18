#!/usr/bin/env node
/**
 * monitor-attach — 断连取证客户端（2026-12-18 三连崩排查用）。
 *
 * 背景：takeover 客户端三次「与会话的连接已断开」崩溃（14:30:05 / 14:34:23 /
 * 14:38:04，会话 others-4ff9），但 broker 全程活着、日志里没有任何 drop 记录
 * ——客户端 socket 的 close 事件来源不明（对端 FIN vs 本地 destroy）。本脚本
 * 以最小RpcConnection（无 TUI）常驻挂在一个会话上，把 socket 生命周期事件
 * （end / error / close / 本端 close() 调用栈）连同事件流量逐行记日志：
 * 下次用户客户端再断，对照本端是否同时断即可二分触发端。
 *
 * 用法：nohup node monitor-attach.mjs <socket路径> <标签> >> <日志> 2>&1 &
 */
import net from "node:net";
import fs from "node:fs";

const socketPath = process.argv[2];
const label = process.argv[3] || "monitor";
if (!socketPath) {
	console.error("用法: node monitor-attach.mjs <socket路径> <标签>");
	process.exit(2);
}

const log = (msg) => {
	const ts = new Date().toISOString();
	console.log(`[${ts}] ${label} ${msg}`);
};

let closedByUs = false;
const sock = net.createConnection(socketPath, () => {
	log(`connected ${socketPath}`);
	sock.write(`{"id":"mon-${process.pid}","type":"get_state"}\n`);
});

let bytes = 0;
let lines = 0;
sock.on("data", (chunk) => {
	bytes += chunk.length;
	lines++;
	if (lines % 500 === 0) log(`traffic: ${lines} lines, ${(bytes / 1024).toFixed(0)} KiB`);
});
sock.on("end", () => log("END: 对端 FIN（broker 侧关闭了它的端）"));
sock.on("error", (err) => log(`ERROR: ${err?.code || ""} ${err?.message || err}`));
sock.on("close", (hadError) => {
	log(`CLOSE: hadError=${hadError} byUs=${closedByUs} stats=${lines} lines/${(bytes / 1024).toFixed(0)} KiB`);
	if (!closedByUs) {
		// 意外断连：10s 后重连继续盯（会话可能被唤醒过）
		log("意外断连，10s 后重连");
		setTimeout(() => process.exit(42), 10000);
	} else {
		process.exit(0);
	}
});
// 退出时主动关（区分 byUs）
process.on("SIGTERM", () => {
	closedByUs = true;
	log("SIGTERM: 本端主动关闭");
	sock.end();
	setTimeout(() => process.exit(0), 500);
});
process.on("SIGINT", () => {
	closedByUs = true;
	sock.end();
	setTimeout(() => process.exit(0), 500);
});

// 心跳：每 60s 记一行活着；寿命 12h 自动退（本脚本算一个 attach 客户端，
// 挂着会让会话永不 idle 停，不能无限期跑；触发源抓到或到期即撤）
setInterval(() => log(`alive: ${lines} lines/${(bytes / 1024).toFixed(0)} KiB`), 60000);
setTimeout(() => {
	closedByUs = true;
	log("lifetime 12h 到期，退出");
	sock.end();
	setTimeout(() => process.exit(0), 500);
}, 12 * 60 * 60 * 1000).unref?.();
