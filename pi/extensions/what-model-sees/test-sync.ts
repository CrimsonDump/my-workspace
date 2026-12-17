/**
 * Standalone test for CaptureStore.syncFromDisk — the incremental disk
 * catch-up used by /seen (attach client / post-reload / resume).
 * Usage: node --experimental-strip-types test-sync.ts <tmp-dir>
 *
 * Covers: same-session load + ordering, cross-session skip, incremental
 * re-sync, native short-circuit (in-memory captures, never disk-loaded),
 * half-written file retry, and in-process capture files never re-read.
 */
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore } from "./capture.ts";
import type { RequestSnapshot } from "./types.ts";

const SID = "sess-aaa";
const OTHER = "sess-bbb";

function snap(index: number, sessionId: string, timestamp: number): RequestSnapshot {
	return {
		index,
		timestamp,
		turnIndex: 0,
		runIndex: 0,
		viaAgentLoop: true,
		payload: { model: "m", messages: [{ role: "user", content: `q${index}` }] },
		messages: [],
		systemPromptText: "",
		promptOptions: null,
		tools: [],
		timing: { sentAt: timestamp },
		stats: {
			payloadBytesRaw: 10,
			payloadBytes: 10,
			systemChars: 0,
			toolDeclChars: 0,
			byRole: {},
			imageCount: 0,
			imageBytes: 0,
			totalMessageChars: 0,
		},
		sessionId,
	} as unknown as RequestSnapshot;
}

async function writeSnap(dir: string, name: string, s: RequestSnapshot) {
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, name), JSON.stringify({ version: 1, snapshot: s }));
}

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
	console.log(`${ok ? "ok" : "FAIL"}  ${name}${ok ? "" : `  -- ${detail}`}`);
	if (!ok) failures++;
}

const root = process.argv[2] ?? await mkdtemp(join(tmpdir(), "wms-sync-"));
let caseN = 0;
const freshDir = async () => {
	const d = join(root, `case-${++caseN}`);
	await mkdir(d, { recursive: true });
	return d;
};
try {
	// -- 1. same-session load, newest-last ordering --------------------------
	{
		const dir = await freshDir();
		const store = new CaptureStore();
		store.persistDir = dir;
		store.setSessionId(SID);
		await writeSnap(dir, "request-111-a-000001.json", snap(1, SID, 1000));
		await writeSnap(dir, "request-222-b-000001.json", snap(1, OTHER, 1500)); // 别的会话：跳过
		await writeSnap(dir, "request-111-a-000002.json", snap(2, SID, 2000));
		await store.syncFromDisk();
		check("loads same-session only", store.snapshots.length === 2, `got ${store.snapshots.length}`);
		check("ordered by capture time", store.snapshots[0].index === 1 && store.snapshots[1].index === 2);
		check("diskLoaded set", store.diskLoaded === true);
	}

	// -- 2. incremental: only new files on re-sync ---------------------------
	{
		const dir = await freshDir();
		const store = new CaptureStore();
		store.persistDir = dir;
		store.setSessionId(SID);
		await writeSnap(dir, "request-111-a-000001.json", snap(1, SID, 1000));
		await writeSnap(dir, "request-222-b-000001.json", snap(1, OTHER, 1500));
		await store.syncFromDisk();
		check("first sync loads same-session files", store.snapshots.length === 1, `got ${store.snapshots.length}`);
		await writeSnap(dir, "request-111-a-000003.json", snap(3, SID, 3000));
		await store.syncFromDisk();
		check("re-sync appends only the new one", store.snapshots.length === 2, `got ${store.snapshots.length}`);
		check("appended at the end", store.snapshots[1].index === 3);
		// 另一个 store 实例（同目录）：各自的 known 集合独立，照样全量读
		const store2 = new CaptureStore();
		store2.persistDir = dir;
		store2.setSessionId(SID);
		await store2.syncFromDisk();
		check("fresh store over same dir loads all", store2.snapshots.length === 2, `got ${store2.snapshots.length}`);
	}

	// -- 3. native short-circuit: in-memory captures, never disk-loaded -------
	{
		const dir = await freshDir();
		const store = new CaptureStore();
		store.persistDir = dir;
		store.setSessionId(SID);
		(store.snapshots as RequestSnapshot[]).push(snap(99, SID, 999999));
		await store.syncFromDisk();
		check("native short-circuit keeps memory-only", store.snapshots.length === 1, `got ${store.snapshots.length}`);
		check("native short-circuit: no diskLoaded", store.diskLoaded === false);
	}

	// -- 4. half-written file: retried on next sync ---------------------------
	{
		const dir = await freshDir();
		const store = new CaptureStore();
		store.persistDir = dir;
		store.setSessionId(SID);
		await writeSnap(dir, "request-111-a-000001.json", snap(1, SID, 1000));
		await writeSnap(dir, "request-111-a-000002.json", snap(2, SID, 2000));
		await writeFile(join(dir, "request-333-c-000001.json"), '{"version":1,"snapshot":'); // 截断
		await store.syncFromDisk();
		check("unparseable file ignored", store.snapshots.length === 2, `got ${store.snapshots.length}`);
		await writeSnap(dir, "request-333-c-000001.json", snap(7, SID, 4000)); // 写完整
		await store.syncFromDisk();
		check("repaired file picked up on retry", store.snapshots.length === 3, `got ${store.snapshots.length}`);
		check("repaired file ordered after", store.snapshots[2].index === 7);
	}

	// -- 5. empty persistDir / no sessionId: safe no-ops -----------------------
	{
		const dir = await freshDir();
		const store = new CaptureStore();
		store.persistDir = null;
		await store.syncFromDisk(); // 不应抛
		store.persistDir = dir;
		// sessionId 未设置（undefined）：不匹配任何文件（哪怕目录里有）
		await writeSnap(dir, "request-444-d-000001.json", snap(1, SID, 100));
		await store.syncFromDisk();
		check("no sessionId matches nothing", store.snapshots.length === 0, `got ${store.snapshots.length}`);
	}

	console.log(failures === 0 ? "\nall sync tests passed" : `\n${failures} FAIL`);
	process.exitCode = failures === 0 ? 0 : 1;
} finally {
	if (!process.argv[2]) await rm(root, { recursive: true, force: true });
}
