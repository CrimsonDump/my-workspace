#!/usr/bin/env node
/** CDP CPU profile：对卡死进程采样 N 秒，打印烧 CPU 的 JS 函数。 */
const http = require("http");
const port = process.argv[2] || "9229";
const ms = parseInt(process.argv[3] || "3000", 10);
http.get(`http://127.0.0.1:${port}/json/list`, (r) => {
	let b = "";
	r.on("data", (c) => (b += c));
	r.on("end", async () => {
		const page = JSON.parse(b).find((t) => t.webSocketDebuggerUrl);
		if (!page) return console.log("NO_TARGET");
		const ws = new WebSocket(page.webSocketDebuggerUrl);
		let seq = 0;
		const pending = new Map();
		const call = (method, params) =>
			new Promise((res) => {
				const id = ++seq;
				pending.set(id, res);
				ws.send(JSON.stringify({ id, method, params }));
			});
		ws.onmessage = (ev) => {
			const m = JSON.parse(ev.data);
			if (m.id && pending.has(m.id)) {
				pending.get(m.id)(m.result);
				pending.delete(m.id);
			}
		};
		ws.onopen = async () => {
			try {
				await call("Runtime.enable");
				await call("Profiler.setSamplingInterval", { interval: 200 });
				await call("Profiler.start");
				await new Promise((r) => setTimeout(r, ms));
				const { profile } = await call("Profiler.stop");
				// 按 self samples 排序取 top
				const byId = new Map(profile.nodes.map((n) => [n.id, n]));
				const self = new Map();
				for (const [id, count] of Object.entries(profile.samples || {})) {
					self.set(id, (self.get(id) || 0) + 1);
				}
				const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
				const total = profile.samples ? profile.samples.length : 1;
				console.log(`总样本 ${total}（每样本≈0.2ms）`);
				for (const [id, n] of top) {
					const node = byId.get(Number(id));
					const cf = node.callFrame;
					const pct = ((n / total) * 100).toFixed(1);
					const loc = (cf.url || "").replace("file://", "").split("/").slice(-3).join("/");
					console.log(`${pct.padStart(5)}%  ${cf.functionName || "(anonymous)"}  ${loc}:${cf.lineNumber + 1}`);
				}
				// 附带活跃 handles
				const ev = await call("Runtime.evaluate", {
					expression:
						"JSON.stringify(process._getActiveHandles().map(h=>h.constructor?.name+':'+(h.fd??h._idleTimeout??'')).slice(0,20))",
					returnByValue: true,
				});
				console.log("handles:", ev?.result?.value);
				process.exit(0);
			} catch (e) {
				console.log("ERR", e.message);
				process.exit(1);
			}
		};
		setTimeout(() => {
			console.log("TIMEOUT");
			process.exit(1);
		}, ms + 8000);
	});
});
