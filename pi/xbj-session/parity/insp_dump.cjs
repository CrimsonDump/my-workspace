#!/usr/bin/env node
/** 抓 inspector 目标进程的活跃 handles / pending requests（卡死诊断用）。 */
const http = require("http");
const port = process.argv[2] || "9330";
http.get(`http://127.0.0.1:${port}/json`, (r) => {
	let b = "";
	r.on("data", (c) => (b += c));
	r.on("end", () => {
		const targets = JSON.parse(b);
		const page = targets.find((t) => t.webSocketDebuggerUrl);
		if (!page) {
			console.log("NO_INSPECTOR_TARGET");
			process.exit(1);
		}
		const ws = new WebSocket(page.webSocketDebuggerUrl);
		let id = 0;
		ws.onopen = () => {
			ws.send(
				JSON.stringify({
					id: ++id,
					method: "Runtime.evaluate",
					params: {
						expression:
							"JSON.stringify({handles:process._getActiveHandles().map(h=>h.constructor?.name+':'+(h.fd??h.port??'')), requests:process._getActiveRequests().length, heapMB:Math.round(process.memoryUsage().heapUsed/1048576)}, null, 1)",
						returnByValue: true,
					},
				}),
			);
		};
		ws.onmessage = (ev) => {
			const m = JSON.parse(ev.data);
			if (m.id) {
				console.log(m.result?.result?.value ?? JSON.stringify(m.result));
				process.exit(0);
			}
		};
		setTimeout(() => {
			console.log("INSPECTOR_TIMEOUT");
			process.exit(1);
		}, 5000);
	});
});
