#!/usr/bin/env node
// parity 专用客户端入口：pibg 的 XBJ_SESSION_PI_CLI 指到这里（node 可执行），
// 给真 pi 客户端补挂 fixture 扩展后转 dist/cli.js。argv 由 pibg 传
// （--no-session 等），push --extension 后 import cli.js（它读 process.argv）。
import { pathToFileURL } from "node:url";
import path from "node:path";
import os from "node:os";

const SDK =
	process.env.XBJ_SESSION_PI_SDK ||
	path.join(os.homedir(), ".local/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const cli = path.join(path.dirname(SDK), "cli.js");
process.argv.push("--extension", new URL("./fx-ui.ts", import.meta.url).pathname);
await import(pathToFileURL(cli).href);
