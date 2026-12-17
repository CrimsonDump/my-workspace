#!/usr/bin/env node
/**
 * resume-view — `pi -r` / `--resume` 的托管版选择器（pibg resume 的 UI）。
 *
 *   ↑↓ / j k   移动      Enter   恢复选中会话（pibg 侧 ensure_hosted →
 *                        托管 attach：在册活着直接进 / 不在册收编 / 已停
 *                        唤醒，绝不双开——与 pi -c 同款语义）
 *   q / Esc / Ctrl+C    退出（不选）
 *
 * 纯 UI，零生命周期逻辑：数据与收尾都在 pibg（python）里——
 *   $XBJ_RESUME_ROWS = JSON 文件（[{sid,name,mtimeMs,state}]，mtime 降序，
 *     state ∈ live|stopped|none：在册运行中 / 在册已停或失联 / 不在册）；
 *   $XBJ_RESUME_CWD  = 列表所属目录（标题展示）；
 *   $XBJ_RESUME_OUT  = 输出文件：选中 sid 写入后退出 0；未选（q/Esc/Ctrl+C
 *     或空列表任意键）退出 3。tty 不被机器可读输出污染，pibg 读文件续走
 *     ensure_hosted + attach。
 * 键解码沿用 agents-view 的结论：一个 data chunk 可能携带多次按键（快速
 * 连击 / pty 合并），逐字符拆事件；CSI 序列吃到终结字节只认 ↑↓；SS3 与
 * Alt 组合整体吞掉（修饰键不泄漏成普通键）；单独 Esc（chunk 末尾）= 退出。
 */
import fs from "node:fs";

const rowsPath = process.env.XBJ_RESUME_ROWS;
const outPath = process.env.XBJ_RESUME_OUT;
const cwdLabel = process.env.XBJ_RESUME_CWD || process.cwd();
if (!rowsPath || !outPath) {
	console.error("resume-view: 缺少 XBJ_RESUME_ROWS / XBJ_RESUME_OUT（本脚本由 pibg resume 启动）");
	process.exit(2);
}
let rows = [];
try {
	const parsed = JSON.parse(fs.readFileSync(rowsPath, "utf8"));
	if (Array.isArray(parsed)) rows = parsed.filter((r) => r && typeof r.sid === "string");
} catch {
	/* 数据文件坏 = 空列表 */
}

// pibg fmt_idle 同款（相对时长，秒级精度）：45s / 5m / 1h23m
const fmtAge = (ms) => {
	const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	return `${Math.floor(m / 60)}h${m % 60}m`;
};

const STATE_TAG = {
	live: "\x1b[32m● 运行中\x1b[0m",
	stopped: "\x1b[33m○ 已停\x1b[0m",
	none: "\x1b[2m· 不在册\x1b[0m",
};

let cursor = 0;

function draw() {
	const lines = [];
	lines.push(`\x1b[2J\x1b[H\x1b[1m pi resume\x1b[0m  \x1b[2m${cwdLabel} · ${rows.length} 个会话 · ↑↓/jk 移动 · Enter 恢复（托管） · q/Esc 退出\x1b[0m`);
	lines.push("");
	if (!rows.length) {
		lines.push("  当前目录没有 pi 会话（开新的：裸 pi；续最新：pi -c）");
		lines.push("");
		lines.push("  按任意键退出");
	} else {
		for (let i = 0; i < rows.length; i++) {
			const r = rows[i];
			const mark = i === cursor ? "\x1b[36m>\x1b[0m " : "  ";
			const tag = STATE_TAG[r.state] ?? STATE_TAG.none;
			lines.push(`${mark}${String(r.name || r.sid).slice(0, 40)}  ${tag}  ${fmtAge(r.mtimeMs || 0)}  \x1b[2m${r.sid}\x1b[0m`);
		}
	}
	process.stdout.write(lines.join("\n") + "\x1b[K");
}

function finish(code, sid) {
	process.stdout.write("\x1b[?1049l\x1b[?25h");
	try {
		process.stdin.setRawMode(false);
	} catch {}
	if (sid) {
		try {
			fs.writeFileSync(outPath, sid);
		} catch {}
	}
	process.exit(code);
}

const up = () => {
	if (rows.length) cursor = cursor > 0 ? cursor - 1 : rows.length - 1;
	draw();
};
const down = () => {
	if (rows.length) cursor = cursor < rows.length - 1 ? cursor + 1 : 0;
	draw();
};
const select = () => {
	const r = rows[cursor];
	if (!r) {
		finish(3);
		return;
	}
	finish(0, r.sid);
};

process.stdout.write("\x1b[?1049h\x1b[?25l");
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
draw();

process.stdin.on("data", (buf) => {
	const s = buf.toString("utf8");
	if (!rows.length) {
		finish(3); // 空列表：任意键退出（提示已画在屏上）
		return;
	}
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (ch === "\x1b") {
			const n1 = s[i + 1];
			if (n1 === undefined) {
				finish(3); // 单独 Esc（chunk 末尾）
				return;
			}
			if (n1 === "\x1b") continue; // Alt+Esc：落在内层 \x1b 重解析
			if (n1 === "O") {
				i += 2; // SS3（F1–F4 等）：整体吞掉
				continue;
			}
			if (n1 === "[") {
				let j = i + 2;
				while (j < s.length && !(s[j] >= "@" && s[j] <= "~")) j++;
				const seq = s.slice(i, j + 1);
				if (seq === "\x1b[A") up();
				else if (seq === "\x1b[B") down();
				i = Math.min(j, s.length - 1);
				continue;
			}
			i += 1; // Alt+字符：吞掉被修饰的字符
			continue;
		}
		if (ch === "\r" || ch === "\n") {
			select();
			return;
		}
		if (ch === "\x03") {
			finish(3);
			return;
		}
		if (ch === "k") up();
		else if (ch === "j") down();
		else if (ch === "q") finish(3);
	}
});
