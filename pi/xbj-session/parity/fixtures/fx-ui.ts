/**
 * fx-ui — parity 对拍的 fixture 扩展：把扩展 UI 各类型全部调一遍。
 *
 * 用 `--extension <本文件绝对路径>` 装载（arm-A 原生臂 / arm-B 新客户端）；
 * host 侧转发（broker 起的 RPC pi）用 XBJ_SESSION_PI_BIN 包装脚本补同一
 * flag。命令全部走 `ctx.ui`（ExtensionUIContext 公开 API），每种 UI 的
 * 结果经 notify 回显成 `fx-<type>=<value>` 形态——parity 驱动以可见文本
 * 断言（见 ../README.md 的 case 表）。
 *
 *   /fx select    选择器（j/k 移动 + Enter 确认，Esc 取消）
 *   /fx confirm   确认框（Yes/No）
 *   /fx input     单行输入（打字 + Enter）
 *   /fx editor    多行编辑器（Enter 提交，Esc 取消）
 *   /fx notify    通知
 *   /fx status    footer 状态（setStatus）
 *   /fx widget    编辑器下方组件（setWidget，字符串行）
 *   /fx title     终端标题（setTitle；断言只看 notify 回显，title 本身不进可见文本）
 *   /fx settext   编辑器预填文本（setEditorText）
 *   /fx overlay   全屏 custom 组件（overlay: true；q/Esc 关闭）——新客户端核心验收
 *   /fx inline    内嵌 custom 组件（占编辑器槽；q/Esc 关闭）
 *   /fx footer    自定义 footer 开关（setFooter(factory)）
 *   /fx header    自定义 header 开关（setHeader(factory)）
 *   /fx all       顺序过一遍非交互类（notify/status/widget/title/settext）
 *
 * 工具 fx_ui（layer-2：host 侧扩展 UI 的 RPC 转发链路）：
 *   模型调 fx_ui {kind:"select"|"confirm"|...} → 在 host 进程里调 ctx.ui.*
 *   → 经 extension_ui_request 转发到 attach 客户端渲染，结果回传给工具。
 *   fake provider 的 TOOLCALL-FX 路由词触发（见 ../fake_provider.py）。
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { matchesKey } from "@earendil-works/pi-tui";

function showResult(ctx: ExtensionCommandContext, key: string, value: string) {
	ctx.ui.notify(`fx-${key}=${value}`, "info");
}

export default function (pi: ExtensionAPI) {
	const state = { footerOn: false, headerOn: false };

	async function handle(args: string, ctx: ExtensionCommandContext): Promise<void> {
		const kind = args.trim();
		if (!ctx.hasUI || ctx.mode !== "tui") {
			// 非 TUI（RPC host 上被 prompt 直接触发等）：给个可断言的回显
			ctx.ui.notify?.(`fx-mode=${ctx.mode}`, "info");
			return;
		}
		switch (kind) {
			case "select": {
				const v = await ctx.ui.select("fx-选择一项", ["fx-甲", "fx-乙", "fx-丙"]);
				showResult(ctx, "select", v ?? "cancelled");
				return;
			}
			case "confirm": {
				const v = await ctx.ui.confirm("fx-确认", "选 Yes 吗？");
				showResult(ctx, "confirm", String(v));
				return;
			}
			case "input": {
				const v = await ctx.ui.input("fx-输入", "占位文本");
				showResult(ctx, "input", v ?? "cancelled");
				return;
			}
			case "editor": {
				const v = await ctx.ui.editor("fx-多行编辑", "预填一行");
				showResult(ctx, "editor", v ? v.replace(/\n/g, "\\n").slice(0, 40) : "cancelled");
				return;
			}
			case "notify":
				ctx.ui.notify("fx-notify-可见", "info");
				return;
			case "status":
				ctx.ui.setStatus("fx", "FX-状态-OK");
				showResult(ctx, "status", "set");
				return;
			case "widget":
				ctx.ui.setWidget("fxw", ["FX-WIDGET-下行1", "FX-WIDGET-下行2"], { placement: "below" });
				showResult(ctx, "widget", "set");
				return;
			case "title":
				ctx.ui.setTitle("FX-TITLE-OK");
				showResult(ctx, "title", "set");
				return;
			case "settext":
				ctx.ui.setEditorText("FX-EDITORTEXT");
				showResult(ctx, "settext", "set");
				return;
			case "overlay": {
				const v = await ctx.ui.custom(
					(_tui, _theme, _keybindings, done) => ({
						render(_width: number): string[] {
							return [
								"FX-OVERLAY-SCREEN",
								"",
								"全屏 custom 组件（overlay: true）",
								"q / Esc 关闭",
							];
						},
						handleInput(data: string): void {
							if (matchesKey(data, "escape") || matchesKey(data, "q")) {
									done(true); // 关闭通道：factory 的第四参，不是返回值
							}
						},
					}),
					{
						overlay: true,
						overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 },
					},
				);
				showResult(ctx, "overlay", v === true ? "closed" : String(v));
				return;
			}
			case "inline": {
				const v = await ctx.ui.custom(
					(_tui, _theme, _keybindings, done) => ({
						render(_width: number): string[] {
							return ["FX-INLINE-COMPONENT", "q / Esc 关闭"];
						},
						handleInput(data: string): void {
							if (matchesKey(data, "escape") || matchesKey(data, "q")) {
									done(true);
							}
						},
					}),
				);
				showResult(ctx, "inline", v === true ? "closed" : String(v));
				return;
			}
			case "footer":
				state.footerOn = !state.footerOn;
				ctx.ui.setFooter(
					state.footerOn
						? (_tui, _theme) => ({
								render(_w: number): string[] {
									return ["FX-FOOTER-OK"];
								},
								dispose(): void {},
							})
						: undefined,
				);
				showResult(ctx, "footer", state.footerOn ? "on" : "off");
				return;
			case "header":
				state.headerOn = !state.headerOn;
				ctx.ui.setHeader(
					state.headerOn
						? () => ({
								render(_w: number): string[] {
									return ["FX-HEADER-OK"];
								},
								dispose(): void {},
							})
						: undefined,
				);
				showResult(ctx, "header", state.headerOn ? "on" : "off");
				return;
			case "all":
				ctx.ui.notify("fx-notify-可见", "info");
				ctx.ui.setStatus("fx", "FX-状态-OK");
				ctx.ui.setWidget("fxw", ["FX-WIDGET-下行1"], { placement: "below" });
				ctx.ui.setTitle("FX-TITLE-OK");
				ctx.ui.setEditorText("FX-EDITORTEXT");
				return;
			case "throw":
				// 本地命令异常：验证客户端不崩（emitError → 底栏扩展错误提示，
				// attach 存活——2026-12-17 用户验收②）
				throw new Error("fx-thrower-故意抛错");
			default:
				ctx.ui.notify(
					"用法: /fx select|confirm|input|editor|notify|status|widget|title|settext|overlay|inline|footer|header|all",
					"warning",
				);
				return;
		}
	}

	pi.registerCommand("fx", {
		description: "parity fixture: 扩展 UI 各类型（对拍用）",
		getArgumentCompletions: (prefix: string) => {
			const all = ["select", "confirm", "input", "editor", "notify", "status", "widget", "title", "settext", "overlay", "inline", "footer", "header", "throw", "all"];
			const hit = all.filter((k) => k.startsWith(prefix));
			return hit.length ? hit.map((value) => ({ value, label: value, description: "fx-ui fixture" })) : null;
		},
		handler: handle,
	});

	// layer-2：host 侧（RPC pi）经模型触发的 UI 转发链路。select 类返回值
	// 回到工具结果里（对拍断言 fake 的收尾轮 + 工具结果文本）。
	pi.registerTool({
		name: "fx_ui",
		label: "parity fixture UI",
		description: "parity 对拍用：在当前进程调一种扩展 UI（kind=select|confirm|input|notify），返回结果",
		parameters: Type.Object({
			kind: Type.String({ description: "select | confirm | input | notify" }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const kind = String((params as { kind?: string }).kind ?? "");
			if (kind === "select") {
				const v = await ctx.ui.select("fx-host-选择", ["fx-宿主甲", "fx-宿主乙"]);
				return { content: [{ type: "text", text: `fx-host-select=${v ?? "cancelled"}` }], details: {} };
			}
			if (kind === "confirm") {
				const v = await ctx.ui.confirm("fx-host-确认", "host 侧转发确认");
				return { content: [{ type: "text", text: `fx-host-confirm=${v}` }], details: {} };
			}
			if (kind === "input") {
				const v = await ctx.ui.input("fx-host-输入", "host 侧");
				return { content: [{ type: "text", text: `fx-host-input=${v ?? "cancelled"}` }], details: {} };
			}
			ctx.ui.notify("fx-host-notify-可见", "info");
			return { content: [{ type: "text", text: "fx-host-notify=shown" }], details: {} };
		},
	});
}
