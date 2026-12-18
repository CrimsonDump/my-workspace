/**
 * xbj-system: fill placeholders in the custom system prompt (SYSTEM.md) with live values.
 *
 * SYSTEM.md stays the one editable text; this extension only substitutes values the model
 * should be told directly instead of being told how to look them up.
 *
 *   {{readme}}       pi's README.md (getReadmePath())
 *   {{sessionFile}}  this session's transcript file (ctx.sessionManager.getSessionFile())
 *
 * Unknown placeholders are left untouched. pi hands before_agent_start a fresh copy of the
 * prompt options on every run, so the template is re-filled each run and follows /new,
 * /resume and /fork. The filled text is stable within a session, so the prompt cache holds.
 */
import { getReadmePath, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PLACEHOLDER = /\{\{(\w+)\}\}/g;

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", (event, ctx) => {
		const options = event.systemPromptOptions;
		const template = options.customPrompt;
		if (!template || !template.includes("{{")) return;
		const values: Record<string, string> = {
			readme: getReadmePath(),
			sessionFile: ctx.sessionManager.getSessionFile() ?? "（本会话不落盘，没有记录文件）",
		};
		options.customPrompt = template.replace(PLACEHOLDER, (match, key: string) => values[key] ?? match);
	});
}
