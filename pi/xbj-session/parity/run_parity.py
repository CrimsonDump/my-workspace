#!/usr/bin/env python3
"""xbj-session attach 保真度对拍：arm-A 原生 pi vs arm-B 托管+attach。

用法：
  python3 run_parity.py                 # 全量（arm-A + arm-B 基线 case）
  python3 run_parity.py --arms A        # 只跑原生臂
  python3 run_parity.py --cases a1,b1   # 指定 case
  python3 run_parity.py --work /tmp/x   # 换工作目录（默认 /tmp/xbjs-parity）

两臂同源同断言：同一个 fake provider（本地 SSE，零 模型服务 额度）、同一套
键序列、同一组可见文本断言。产出逐 case PASS/FAIL 表（logs/parity-report.md）。

基线 case 集（本文件）覆盖：消息往返 / 思考块 / 长流式 / 工具调用链 /
footer 模型名 / slash 命令 / ← 退出语义 / 历史重进 / 进程退出。
完整 TUI 能力面清单（压缩块、/seen 全屏、/tree、编辑器键位、扩展 UI 全
类型）在新客户端迁移后逐项补入（设计稿 pi/docs/xbj-native-attach-plan.md
§四）；KNOWN-UNSUPPORTED 项必须能在 xbj-native-attach-plan.md §三里找到
对应条目。

fixture 纪律（parent 2026-12-17）：assistant 条目必须带完整 usage——
usage-totals.js:11/15 对缺 usage.input / usage.cost.total 的条目会直接
TypeError 炸 footer（/tmp/xbjs-t6 实炸三次，crashes.json 有档）。本脚本
的历史由真 pi 交互产生（fake provider 每 chunk 带 usage），不经手工造
条目；将来手工 fixture 生成器必须遵守此纪律。
"""
import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
from driver import PtySession, base_env, run, wait_port_file  # noqa: E402

HOME = os.path.expanduser("~")
NODE = os.path.join(HOME, ".local", "pi-node", "bin", "node")
if not os.path.exists(NODE):
    NODE = shutil.which("node") or "node"
SDK = os.environ.get(
    "XBJ_SESSION_PI_SDK",
    os.path.join(
        HOME, ".local/lib/node_modules/@earendil-works/pi-coding-agent"
    ),
)
PI_CLI = os.path.join(SDK, "dist", "cli.js")  # 原生臂入口（非 bundle）
PI_WRAPPER = os.path.join(HERE, "..", "pi-wrapper")  # 备用（暂不用）
PIBG = os.path.realpath(os.path.join(HERE, "..", "pibg"))
WORKSPACE = os.path.realpath(os.path.join(HERE, "..", "..", ".."))

MODEL_ID = "fake/parity-model"
FX_EXT = os.path.join(HERE, "fixtures", "fx-ui.ts")      # 扩展 UI fixture（arm-A/新客户端 --extension）
FX_HOST_BIN = os.path.join(HERE, "fixtures", "pi-bin-host.sh")  # arm-B host 补挂 fixture


def prepare(work: str, port: int):
    """隔离环境：agent dir（settings/models）、broker dir、会话 cwd。"""
    agent = os.path.join(work, "agent")
    broker = os.path.join(work, "broker")
    wd = os.path.join(work, "wd")
    logs = os.path.join(work, "logs")
    for d in (agent, broker, wd, logs, os.path.join(agent, "sessions")):
        os.makedirs(d, exist_ok=True)

    models = {
        "providers": {
            "fake": {
                "name": "Fake Parity",
                "baseUrl": f"http://127.0.0.1:{port}/v1",
                "api": "openai-completions",
                "apiKey": "fake-key",
                "models": [
                    {
                        "id": "parity-model",
                        "name": "Parity",
                        "reasoning": False,
                        "input": ["text"],
                        "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
                        "contextWindow": 128000,
                        "maxTokens": 4096,
                    }
                ],
            }
        }
    }
    with open(os.path.join(agent, "models.json"), "w") as f:
        json.dump(models, f, indent=1)
    settings = {
        "defaultProvider": "fake",
        # 压缩阈值调小：默认 keepRecentTokens=20000 意味着小会话永远 "Nothing to
        # compact"；100 让几轮对话即可压（my-pi skill 测压缩同配方）
        "compaction": {"keepRecentTokens": 100, "reserveTokens": 512},
        # 真实扩展集（对拍要带着它们跑才保真；过滤 auto-mem 同生产配置）
        "packages": [
            {
                "source": WORKSPACE,
                "extensions": ["-pi/extensions/auto-mem.ts"],
            }
        ],
    }
    with open(os.path.join(agent, "settings.json"), "w") as f:
        json.dump(settings, f, indent=1)
    # TOOLCALL-READ 的读取目标
    with open(os.path.join(wd, "FIXTURE-README"), "w") as f:
        f.write("fixture line one\nfixture line two\nfixture line three\n")
    return agent, broker, wd, logs


class Results:
    def __init__(self, logs):
        self.rows = []
        self.logs = logs

    def check(self, case, ok, detail=""):
        tag = "PASS" if ok else "FAIL"
        self.rows.append((case, tag, detail))
        print(f"  {tag}  {case}" + (f"   -- {detail}" if detail and not ok else ""))

    def known(self, case, reason):
        self.rows.append((case, "KNOWN-UNSUPPORTED", reason))
        print(f"  KNOWN-UNSUPPORTED  {case}   -- {reason}")

    def report(self, path):
        with open(path, "w") as f:
            f.write("# parity 对拍结果（%s）\n\n" % time.strftime("%F %T"))
            f.write("| case | 结果 | 说明 |\n|---|---|---|\n")
            for case, tag, detail in self.rows:
                f.write(f"| {case} | {tag} | {detail} |\n")
        n_pass = sum(1 for _, t, _ in self.rows if t == "PASS")
        n_fail = sum(1 for _, t, _ in self.rows if t == "FAIL")
        n_known = sum(1 for _, t, _ in self.rows if t == "KNOWN-UNSUPPORTED")
        print(
            f"\n== {n_pass} PASS / {n_fail} FAIL / {n_known} KNOWN-UNSUPPORTED"
            f"  报告: {path}"
        )
        return n_fail


# ---------------------------------------------------------------------------
# arm-A：原生 pi（dist/cli.js 直跑，不经 wrapper、不经托管）
# ---------------------------------------------------------------------------

def run_arm_a(agent, broker, wd, logs, res: Results, only=None):
    env = base_env(agent, broker)
    name = "armA-native-pi"
    print(f"\n[arm-A 原生 pi] node {PI_CLI}（cwd={wd}）")
    s = PtySession([NODE, PI_CLI, "--extension", FX_EXT], cwd=wd, env=env, name=name,
                   log_path=os.path.join(logs, f"{name}.ansi"))

    def want(case):
        return only is None or case in only

    try:
        # TUI 就绪探测：footer 的 bash 提示行（就绪前打字会被 termios 缓冲吃掉）
        if not s.wait_for("alt+enter to queue", timeout=60):
            res.check("a0-tui-ready", False, "原生 pi TUI 未就绪（未见 footer 提示行）")
            return
        res.check("a0-tui-ready", True)

        # a1 往返（兼作链路探测）
        if want("a1-roundtrip"):
            s.type_text("你好")
            res.check("a1-roundtrip", s.wait_for("收到", timeout=60),
                      "未见模型回复「收到」")

        # a2 思考块（正文出现即链路通；thinking 折叠与否不断言）
        if want("a2-think"):
            m = s.mark()
            s.type_text("THINK 思考测试")
            ok = s.wait_for("思考完成，正文如下。", timeout=30, since=m)
            res.check("a2-think", ok, "未见思考块后的正文")

        # a3 长流式（8 chunk 重建）
        if want("a3-longstream"):
            m = s.mark()
            s.type_text("LONGSTREAM")
            ok = s.wait_for("长流第8段。", timeout=30, since=m)
            res.check("a3-longstream", ok, "未见长流末段（流式重建不完整）")

        # a4 工具调用链（bash 调用 + 结果渲染 + 收尾轮）
        if want("a4-toolcall"):
            m = s.mark()
            s.type_text("TOOLCALL")
            ok1 = s.wait_for("fixture-tool-ok", timeout=40, since=m)
            ok2 = s.wait_for(re.compile(r"\$ echo fixture-tool-ok"), timeout=10, since=m) if ok1 else False
            if ok1:
                s.wait_for("收到", timeout=40, since=m)  # 等流式落定（可能已在 mark 前）
                time.sleep(1.0)
                vis = s.snapshot()
                tail = vis[vis.rfind("fixture-tool-ok"):]
                ok3 = "收到" in tail
            else:
                ok3 = False
            res.check("a4-toolcall", ok1 and ok2 and ok3,
                      f"tool渲染={ok1} 块标记={ok2} 收尾轮={ok3}")

        # a4b read 工具（第二种渲染路径）
        if want("a4b-toolcall-read"):
            m = s.mark()
            s.type_text("TOOLCALL-READ")
            ok1 = s.wait_for("fixture line one", timeout=40, since=m)
            if ok1:
                s.wait_for("收到", timeout=40, since=m)
                time.sleep(1.0)
                vis = s.snapshot()
                tail = vis[vis.rfind("fixture line one"):]
                ok2 = "收到" in tail
            else:
                ok2 = False
            res.check("a4b-toolcall-read", ok1 and ok2, f"read渲染={ok1} 收尾轮={ok2}")

        # a5 footer：模型名 + token 统计（111 prompt tokens）
        if want("a5-footer"):
            vis = s.visible()
            ok_model = "Parity" in vis or "parity-model" in vis
            res.check("a5-footer", ok_model, "footer 未见模型名 Parity/parity-model")

        # a6 斜杠命令补全面板（输入 / 触发列表；pi 无内置 /help——
        # 该 case 测的是命令面板渲染，不是 /help 的输出）
        if want("a6-slash-panel"):
            m = s.mark()
            s.keys(b"/c")
            ok = s.wait_for(re.compile(r"compact"), timeout=10, since=m)
            s.keys(b"\x1b")  # Esc 关闭面板
            time.sleep(0.3)
            s.keys(b"\x7f\x7f")  # 退掉编辑器里的 /c
            res.check("a6-slash-panel", ok, "未见 /c 的命令补全面板（compact）")

        # a8 键位表（/hotkeys 面板）
        if want("a8-hotkeys"):
            time.sleep(1.5)
            m = s.mark()
            s.keys(b"/hotkeys\r")
            ok = s.wait_for("Toggle thinking block visibility", timeout=10, since=m)
            s.keys(b"\x1b")  # Esc 关面板
            time.sleep(0.5)
            res.check("a8-hotkeys", ok, "未见 /hotkeys 键位表")

        # a9 bash 模式（!cmd 本地流式执行）
        if want("a9-bash"):
            time.sleep(1.0)
            m = s.mark()
            s.keys(b"!echo parity-bash-ok\r")
            ok = s.wait_for("parity-bash-ok", timeout=15, since=m)
            ok2 = s.wait_for(re.compile(r"\$ echo parity-bash-ok"), timeout=5, since=m)
            time.sleep(1.0)
            res.check("a9-bash", ok and ok2, f"输出={ok} 命令块={ok2}")

        # a10 全屏扩展 UI（/seen：what-model-sees viewer）
        if want("a10-seen"):
            time.sleep(1.0)
            m = s.mark()
            s.keys(b"/seen\r")
            ok = s.wait_for(re.compile(r"what-model-sees"), timeout=10, since=m)
            ok2 = s.wait_for(re.compile(r"\u8bf7\u6c42 #\d+"), timeout=5, since=m) if ok else False
            s.keys(b"q")  # viewer 的退出键（viewer.ts:845 escape/q → done）
            time.sleep(1.0)
            res.check("a10-seen", ok and ok2, f"viewer={ok} 捕获数据={ok2}")

        # a11 压缩块（先 BIG×2 灌过 keepRecentTokens，再 /compact）
        if want("a11-compact"):
            for _ in range(2):
                time.sleep(1.0)
                m = s.mark()
                s.type_text("BIG")
                if not s.wait_for("BIG完。", timeout=30, since=m):
                    res.check("a11-compact", False, "BIG 填充轮未完成")
                    break
            else:
                time.sleep(1.5)
                s.keys(b"/compact\r")
                time.sleep(3.0)  # 压缩轮完成（fake 秒回）
                vis = s.snapshot()
                cut = vis.rfind("BIG完。")
                seg = vis[cut:] if cut >= 0 else vis
                ok = re.search(r"compaction|Compacted", seg) is not None
                err = "Compaction failed" in seg
                res.check("a11-compact", ok and not err,
                          f"压缩标记={ok} 报错={err}")

        # a12 扩展 UI 全类型（fixture 扩展 fx-ui.ts，见 fixtures/）
        if want("a12-select"):
            time.sleep(1.0); m = s.mark()
            s.keys(b"/fx select\r")
            ok1 = s.wait_for("fx-\u9009\u62e9\u4e00\u9879", timeout=10, since=m)
            s.keys(b"j"); time.sleep(0.3); s.keys(b"\r")
            ok2 = s.wait_for("fx-select=fx-\u4e59", timeout=10, since=m)
            res.check("a12-select", ok1 and ok2, f"\u9009\u62e9\u5668={ok1} \u7ed3\u679c={ok2}")
        if want("a12-confirm"):
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx confirm\r")
            ok1 = s.wait_for("fx-\u786e\u8ba4", timeout=10, since=m)
            s.keys(b"\r")
            ok2 = s.wait_for("fx-confirm=true", timeout=10, since=m)
            res.check("a12-confirm", ok1 and ok2, f"\u786e\u8ba4\u6846={ok1} \u7ed3\u679c={ok2}")
        if want("a12-input"):
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx input\r")
            ok1 = s.wait_for("fx-\u8f93\u5165", timeout=10, since=m)
            s.keys(b"fx-input-text\r")
            ok2 = s.wait_for("fx-input=fx-input-text", timeout=10, since=m)
            res.check("a12-input", ok1 and ok2, f"\u8f93\u5165\u6846={ok1} \u7ed3\u679c={ok2}")
        if want("a12-editor"):
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx editor\r")
            ok1 = s.wait_for("fx-\u591a\u884c\u7f16\u8f91", timeout=10, since=m)
            s.keys(b"editor-line\r")
            ok2 = s.wait_for(re.compile(r"fx-editor=.*editor-line"), timeout=10, since=m)
            res.check("a12-editor", ok1 and ok2, f"\u591a\u884c\u7f16\u8f91\u5668={ok1} \u7ed3\u679c={ok2}")
        if want("a12-notify"):
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx notify\r")
            res.check("a12-notify", s.wait_for("fx-notify-\u53ef\u89c1", timeout=10, since=m), "\u672a\u89c1\u901a\u77e5")
        if want("a12-status"):
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx status\r")
            ok = s.wait_for("FX-\u72b6\u6001-OK", timeout=10, since=m)
            res.check("a12-status", ok, "\u672a\u89c1 footer \u72b6\u6001\u6587\u672c")
        if want("a12-widget"):
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx widget\r")
            res.check("a12-widget", s.wait_for("FX-WIDGET-\u4e0b\u884c1", timeout=10, since=m), "\u672a\u89c1 widget")
        if want("a12-overlay"):
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx overlay\r")
            ok1 = s.wait_for("FX-OVERLAY-SCREEN", timeout=10, since=m)
            s.keys(b"q")
            ok2 = s.wait_for("fx-overlay=closed", timeout=10, since=m)
            res.check("a12-overlay", ok1 and ok2, f"\u5168\u5c4f={ok1} \u5173\u95ed\u56de\u663e={ok2}")
        if want("a12-inline"):
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx inline\r")
            ok1 = s.wait_for("FX-INLINE-COMPONENT", timeout=10, since=m)
            s.keys(b"q")
            ok2 = s.wait_for("fx-inline=closed", timeout=10, since=m)
            res.check("a12-inline", ok1 and ok2, f"\u5185\u5d4c={ok1} \u5173\u95ed\u56de\u663e={ok2}")
        if want("a12-footer"):
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx footer\r")
            ok1 = s.wait_for("FX-FOOTER-OK", timeout=10, since=m)
            s.keys(b"/fx footer\r")
            ok2 = s.wait_for("fx-footer=off", timeout=10, since=m)
            res.check("a12-footer", ok1 and ok2, f"\u81ea\u5b9a\u4e49footer={ok1} \u6062\u590d={ok2}")
        if want("a12-header"):
            # header 显示在 chat 上方：transcript 长了会滚出可视区（单独跑可见、
            # 全量跑不可见）。挂载/卸载由 notify 双向证明；可见文本作附加记录。
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx header\r")
            ok1 = s.wait_for("fx-header=on", timeout=10, since=m)
            visible = "FX-HEADER-OK" in s.snapshot()[m:] if ok1 else False
            s.keys(b"/fx header\r")
            ok2 = s.wait_for("fx-header=off", timeout=10, since=m)
            res.check("a12-header", ok1 and ok2,
                      f"\u6302\u8f7d/\u5378\u8f7d={ok1 and ok2} \u5c4f\u5185\u53ef\u89c1={visible}")
        if want("a12-settext"):
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx settext\r")
            ok = s.wait_for("FX-EDITORTEXT", timeout=10, since=m)
            time.sleep(0.5)
            s.keys(b"\x7f" * 13)  # 清编辑器残留（FX-EDITORTEXT 13 字符）
            res.check("a12-settext", ok, "\u7f16\u8f91\u5668\u9884\u586b\u672a\u89c1")

        # a7 退出：Ctrl+C×2（0.6s 间隔，重试一轮）
        if want("a7-quit"):
            ok = False
            for _attempt in range(2):
                time.sleep(1.5)
                s.keys(b"\x03")
                time.sleep(0.25)  # IM 双击窗口 500ms：间隔必须更小
                s.keys(b"\x03")
                if s.exited(timeout=8):
                    ok = True
                    break
            res.check("a7-quit", ok, "Ctrl+C×2 未退出进程")
    finally:
        s.close()


# ---------------------------------------------------------------------------
# arm-B：托管 pi（pibg new 起 host + pibg attach）
# ---------------------------------------------------------------------------

def run_arm_b(agent, broker, wd, logs, res: Results, only=None):
    env = base_env(agent, broker)
    env["XBJ_SESSION_NODE"] = NODE  # attach-client 用的 node
    # host pi 走包装脚本补挂 fixture 扩展（layer-2 工具触发链路要用）
    env["XBJ_SESSION_PI_BIN"] = FX_HOST_BIN
    # 客户端（真 pi）也补挂 fixture：XBJ_SESSION_PI_CLI 指向 node 可执行的
    # 包装（pibg native 分支 exec node <该文件> --no-session）
    env["XBJ_SESSION_PI_CLI"] = os.path.join(HERE, "fixtures", "pi-cli-fx.mjs")
    name = "parity-b"

    def want(case):
        return only is None or case in only

    print(f"\n[arm-B 托管] pibg new {name}（cwd={wd}）")
    r = run([PIBG, "new", "--brief", "--name", name, "--cwd", wd, "--", "你好"],
            env=env, cwd=wd, check=False)
    if r.returncode != 0:
        res.check("b0-spawn-host", False, f"pibg new 失败: {r.stderr.strip()[:200]}")
        return
    res.check("b0-spawn-host", True)

    att_name = "armB-attach"
    s = PtySession([PIBG, "attach", name], cwd=wd, env=env, name=att_name,
                   log_path=os.path.join(logs, f"{att_name}.ansi"))
    try:
        # 就绪守卫：任何 case 单跑都先等 TUI 挂好（native 客户端是真 IM，
        # footer 提示行稳定；真 pi 冷启动 node+SDK+扩展+连接可达数秒——
        # 未就绪时敲键会被 termios 缓冲吃掉）
        # 就绪标记用 takeover 的 footer 状态「← agents」（installLeftExit 设置；
        # 有历史的会话不显示键位提示行，arm-A 的 alt+enter 标记在这里不可用）
        if not s.wait_for("← agents", timeout=90):
            res.check("b0-attach-ready", False, "attach 客户端 TUI 未就绪（未见 ← agents footer）")
            return
        res.check("b0-attach-ready", True)

        # b1 历史渲染 + 流式收尾（first prompt 的回复在 attach 后可见）
        if want("b1-history-roundtrip"):
            ok = s.wait_for("收到", timeout=120)
            res.check("b1-history-roundtrip", ok, "未见首条消息的回复「收到」（TUI 未就绪或链路不通）")

        if want("b2-think"):
            m = s.mark()
            s.type_text("THINK 思考测试")
            ok = s.wait_for("思考完成，正文如下。", timeout=30, since=m)
            res.check("b2-think", ok, "未见思考块后的正文")

        if want("b3-longstream"):
            m = s.mark()
            s.type_text("LONGSTREAM")
            ok = s.wait_for("长流第8段。", timeout=30, since=m)
            res.check("b3-longstream", ok, "未见长流末段（客户端流式重建不完整）")

        if want("b4-toolcall"):
            m = s.mark()
            s.type_text("TOOLCALL")
            ok1 = s.wait_for("fixture-tool-ok", timeout=40, since=m)
            if ok1:
                # 收尾可能在 mark 前渲染（README 坑清单）：用工具结果定位之后的
                # 全文检查，不用 since 窗口（同 a4）
                s.wait_for("收到", timeout=40, since=m)
                time.sleep(1.0)
                vis = s.snapshot()
                tail = vis[vis.rfind("fixture-tool-ok"):]
                ok2 = "收到" in tail
            else:
                ok2 = False
            res.check("b4-toolcall", ok1 and ok2, f"工具结果渲染={ok1} 收尾轮={ok2}")

        if want("b5-footer"):
            vis = s.visible()
            ok_model = "Parity" in vis or "parity-model" in vis
            res.check("b5-footer", ok_model, "attach footer 未见模型名")

        if want("b6-slash-panel"):
            time.sleep(2.0)  # 等上一轮 settled
            m = s.mark()
            s.keys(b"/c")
            ok = s.wait_for(re.compile(r"compact"), timeout=10, since=m)
            s.keys(b"\x1b")
            time.sleep(0.3)
            s.keys(b"\x7f\x7f")
            res.check("b6-slash-panel", ok, "未见 /c 的命令补全面板（compact）")

        # b10 键位表
        if want("b10-hotkeys"):
            # 表格是长内容加进 transcript：历史长时表格头部滚出 30 行 pty 的
            # 可视区，只有尾部渲染——断言用尾部稳定行（Ctrl+T Toggle thinking）
            time.sleep(1.5)
            m = s.mark()
            s.keys(b"/hotkeys\r")
            ok = s.wait_for("Toggle thinking block visibility", timeout=25, since=m)
            s.keys(b"\x1b")
            time.sleep(0.5)
            res.check("b10-hotkeys", ok, "未见 /hotkeys 键位表（尾部行）")

        # b11 bash 模式（RPC bash，终态）
        if want("b11-bash"):
            time.sleep(1.0)
            m = s.mark()
            s.keys(b"!echo parity-bash-ok\r")
            ok = s.wait_for("parity-bash-ok", timeout=15, since=m)
            ok2 = s.wait_for(re.compile(r"\$ echo parity-bash-ok"), timeout=5, since=m)
            time.sleep(1.0)
            res.check("b11-bash", ok and ok2, f"输出={ok} 命令块={ok2}")

        # b12 全屏扩展 UI（/seen）：命令客户端本地执行 + 磁盘补载 host 侧真实
        # 捕获（设计稿 §三.6 修复项，依赖 b1-b4 先跑过：host 的请求已落盘）。
        # 客户端 store 内存为空 → /seen 时 syncFromDisk 按 sessionId 增量加载
        # host 落盘的 request-*.json → viewer 弹出「请求 #N」；「4」进消息标签
        # 能看到 host 侧发过的真实消息；再触发一轮新请求后重开 /seen 计数 +1
        # （attach 期间的增量）。
        if want("b12-seen"):
            time.sleep(1.0)
            m = s.mark()
            s.keys(b"/seen\r")
            ok_view = s.wait_for(re.compile(r"what-model-sees"), timeout=10, since=m)
            ok_num = s.wait_for(re.compile(r"\u8bf7\u6c42 #\d+"), timeout=5, since=m) if ok_view else False
            total1 = 0
            ok_content = False
            if ok_num:
                vis = s.snapshot()
                mm = re.findall(r"\u8bf7\u6c42 #(\d+)\uff08(\d+)/(\d+)\uff09", vis)
                total1 = int(mm[-1][2]) if mm else 1
                time.sleep(0.5)
                m4 = s.mark()
                s.keys(b"4")  # \u6d88\u606f\u6807\u7b7e\uff1ahost \u4fa7\u5bf9\u8bdd\u539f\u6587\uff08\u5355\u8dd1 b12 \u65f6\u53ea\u6709\u9996\u8f6e\u4f60\u597d\uff0c\u5168\u91cf\u8dd1\u542b b4 \u7684 TOOLCALL\uff09
                ok_content = s.wait_for(
                    re.compile(r"TOOLCALL|\u4f60\u597d|LONGSTREAM|THINK"), timeout=5, since=m4)
                s.keys(b"q")
                time.sleep(1.0)
            # \u589e\u91cf\uff1aattach \u671f\u95f4 host \u65b0\u4ea7\u751f\u7684\u6355\u83b7\uff0c\u91cd\u5f00 /seen \u53ef\u89c1
            ok_inc = False
            if ok_content:
                m2 = s.mark()
                s.type_text("\u4f60\u597d")
                if s.wait_for("\u6536\u5230", timeout=60, since=m2):
                    time.sleep(1.5)  # host \u843d\u76d8 + agent_end flush \u5b8c\u6210
                    m3 = s.mark()
                    s.keys(b"/seen\r")
                    if s.wait_for(re.compile(r"\u8bf7\u6c42 #\d+"), timeout=10, since=m3):
                        vis2 = s.snapshot()
                        # \u53d6\u6700\u540e\u4e00\u4e2a\u5339\u914d\uff1a\u7f13\u51b2\u533a\u91cc\u8fd8\u6709\u7b2c\u4e00\u6b21 viewer \u7684\u65e7 header
                        mm2 = re.findall(r"\u8bf7\u6c42 #(\d+)\uff08(\d+)/(\d+)\uff09", vis2)
                        total2 = int(mm2[-1][2]) if mm2 else 1
                        ok_inc = total2 >= total1 + 1
                        s.keys(b"q")
                        time.sleep(0.8)
            res.check("b12-seen", ok_view and ok_num and ok_content and ok_inc,
                      f"viewer={ok_view} \u8bf7\u6c42\u53f7={ok_num} "
                      f"\u5185\u5bb9={ok_content} \u589e\u91cf={ok_inc}\uff08total {total1}\uff09")

        # b13 压缩块
        if want("b13-compact"):
            time.sleep(1.0)
            m = s.mark()
            s.keys(b"/compact\r")
            ok = s.wait_for(re.compile(r"compaction|Compact|\u538b\u7f29", re.I), timeout=30, since=m)
            time.sleep(2.0)
            res.check("b13-compact", ok, "未见压缩块/压缩流程标记")

        # b14 扩展 UI 全类型（fixture 扩展命令，客户端本地执行——
        # 旧影子客户端无真 runner，预期全挂；新客户端验收项）
        if want("b14-fx-select"):
            time.sleep(1.0); m = s.mark()
            s.keys(b"/fx select\r")
            ok1 = s.wait_for("fx-\u9009\u62e9\u4e00\u9879", timeout=8, since=m)
            if ok1:
                s.keys(b"j"); time.sleep(0.3); s.keys(b"\r")
            ok2 = s.wait_for("fx-select=fx-\u4e59", timeout=8, since=m)
            res.check("b14-fx-select", ok1 and ok2, f"\u9009\u62e9\u5668={ok1} \u7ed3\u679c={ok2}")
        if want("b14-fx-overlay"):
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx overlay\r")
            ok1 = s.wait_for("FX-OVERLAY-SCREEN", timeout=8, since=m)
            if ok1:
                s.keys(b"q")
            ok2 = s.wait_for("fx-overlay=closed", timeout=8, since=m)
            res.check("b14-fx-overlay", ok1 and ok2, f"\u5168\u5c4f={ok1} \u5173\u95ed={ok2}")
        if want("b14-fx-widget"):
            time.sleep(0.8); m = s.mark()
            s.keys(b"/fx widget\r")
            res.check("b14-fx-widget", s.wait_for("FX-WIDGET-\u4e0b\u884c1", timeout=8, since=m), "\u672a\u89c1 widget")

        # b15 host 侧扩展 UI 转发（layer-2：模型调 fx_ui 工具 → RPC ui 转发）
        if want("b15-hostfx"):
            time.sleep(1.0); m = s.mark()
            s.type_text("TOOLCALL-FX")
            ok1 = s.wait_for("fx-host-notify-\u53ef\u89c1", timeout=40, since=m)
            ok2 = s.wait_for("fx-host-notify=shown", timeout=20, since=m)
            time.sleep(1.0)
            res.check("b15-hostfx", ok1 and ok2, f"\u8f6c\u53d1\u6e32\u67d3={ok1} \u5de5\u5177\u7ed3\u679c={ok2}")

        # b7 ← 退出语义（xbj 特有：空编辑器 ← → agents 视图，<300ms 目标）
        if want("b7-left-exit"):
            time.sleep(0.5)  # 确保编辑器空且稳定
            m = s.mark()
            t0 = time.time()
            s.keys(b"\x1b[D")
            ok = s.wait_for(re.compile(r"pi agents"), timeout=6, since=m)
            dt = time.time() - t0
            res.check("b7-left-exit", ok and dt < 3.0,
                      f"agents视图={ok} 耗时={dt:.2f}s")

        # b8 重进（agents 视图 Enter 回会话 → 历史重放渲染）
        if want("b8-reenter"):
            # 断言用尾部标志（b15 的 TOOLCALL-FX）：重进渲染的是历史尾部，
            # 18 条消息在 30 行 pty 里必然滚出中段（曾用「长流第8段」断言——
            # 中段文本不可见，今早的 PASS 是无 since= 的陈旧匹配假阳性）。
            # Enter 重试：拆卸→视图 stdin 监听就绪之间存在吞键窗口（同 b9 的
            # ← 重试；attaching 守卫防重入，列表态重发 Enter 无害）。
            ok = False
            for _attempt in range(3):
                time.sleep(0.8)
                m = s.mark()
                s.keys(b"\r")  # 列表只有这一个会话，Enter 即进
                if s.wait_for("TOOLCALL-FX", timeout=12, since=m):
                    ok = True
                    break
            res.check("b8-reenter", ok, "重进后未见历史尾部重放（TOOLCALL-FX）")

        # b9 退出：agents 视图 q
        if want("b9-quit"):
            ok_list = True
            if want("b8-reenter"):  # 还在会话里：先 ← 回列表
                # ← 重试：重进后 IM 输入通道就绪前的 ← 会被吃（列表里 ← 是
                # ignore，重发无害）；就绪判定 = 「pi agents」重现
                ok_list = False
                for _attempt in range(4):
                    time.sleep(1.0)
                    m = s.mark()
                    s.keys(b"\x1b[D")
                    if s.wait_for(re.compile(r"pi agents"), timeout=4, since=m):
                        ok_list = True
                        break
            s.keys(b"q")
            ok_exit = s.exited(timeout=8)
            res.check("b9-quit", ok_exit,
                      f"agents\u89c6\u56fe q \u9000\u51fa={ok_exit}\uff08\u2190 \u56de\u5217\u8868={ok_list}\uff09")
    finally:
        s.close()

    # b16 断连兜底（2026-12-18 修复验收）：broker 被停时 takeover 客户端必须
    # 干净退 1（一行断连消息，无 Node fatal dump）。修复前：exit 劫持把
    # closeHandler 的 exit(1) 变成 rejection 抛回，而 pi 的 cli.js 调 main()
    # 不接 rejection，IM.stop 又已摘掉 uncaughtException 处理器 → Node 崩
    # dump（用户实测三连崩，临时杀 broker 的会话可直演）。单独开会话：
    # 杀 broker 是破坏性操作，不碰主流程的 parity-b。
    if want("b16-disconnect"):
        r16 = run([PIBG, "new", "--brief", "--name", "parity-b16", "--cwd", wd, "--", "你好"],
                  env=env, cwd=wd, check=False)
        if r16.returncode != 0:
            res.check("b16-disconnect", False, f"pibg new parity-b16 失败: {r16.stderr.strip()[:120]}")
        else:
            s16 = PtySession([PIBG, "attach", "parity-b16"], cwd=wd, env=env,
                             name="armB-b16", log_path=os.path.join(logs, "armB-b16.ansi"))
            try:
                ok_ready = s16.wait_for("← agents", timeout=90) and s16.wait_for("收到", timeout=60)
                if not ok_ready:
                    res.check("b16-disconnect", False, "attach TUI 未就绪")
                else:
                    reg = json.load(open(os.path.join(broker, "registry.json")))
                    e16 = next(x for x in reg if x.get("name") == "parity-b16")
                    os.kill(e16["brokerPid"], signal.SIGTERM)
                    ok_msg = s16.wait_for("与会话的连接已断开", timeout=15)
                    # 退出码：自己 waitpid（PtySession.exited 会抢先回收）
                    code = None
                    deadline = time.time() + 10
                    while time.time() < deadline:
                        try:
                            rp, status = os.waitpid(s16.pid, os.WNOHANG)
                            if rp == s16.pid:
                                code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -os.WTERMSIG(status)
                                break
                        except ChildProcessError:
                            break
                        time.sleep(0.1)
                    vis = s16.snapshot()
                    tail = vis[-800:]
                    no_dump = "Node.js v" not in tail and "pi 以退出码" not in tail
                    res.check("b16-disconnect", ok_msg and code == 1 and no_dump,
                              f"断连消息={ok_msg} 退出码={code} 无崩溃dump={no_dump}")
            finally:
                s16.close()

    # b17 双开防线（2026-12-18 修复验收）：attach 中 /new 切到新会话后，
    # registry.currentSessionId 上报 + pibg 收编前按它找活宿主。修复前：
    # wake/continue 一个已切走的会话 sid 会 adopt 成第二个 broker（双进程
    # 写同一会话文件，用户实测双活 14 分钟）。
    if want("b17-switch-track"):
        r17 = run([PIBG, "new", "--brief", "--name", "parity-b17", "--cwd", wd, "--", "你好"],
                  env=env, cwd=wd, check=False)
        if r17.returncode != 0:
            res.check("b17-switch-track", False, f"pibg new parity-b17 失败: {r17.stderr.strip()[:120]}")
        else:
            s17 = PtySession([PIBG, "attach", "parity-b17"], cwd=wd, env=env,
                             name="armB-b17", log_path=os.path.join(logs, "armB-b17.ansi"))
            try:
                ok_ready = s17.wait_for("← agents", timeout=90) and s17.wait_for("收到", timeout=60)
                if not ok_ready:
                    res.check("b17-switch-track", False, "attach TUI 未就绪")
                else:
                    # /new 切到新会话，并在新会话里跑一轮（验证切换生效）
                    s17.type_text("/new")
                    time.sleep(3.0)
                    m17 = s17.mark()
                    s17.type_text("SWITCHMARK")
                    ok_new = s17.wait_for("收到", timeout=30, since=m17)
                    # registry 上报：entry.currentSessionId = 新会话 sid，且新 sid 没被收编成独立条目
                    reg = json.load(open(os.path.join(broker, "registry.json")))
                    e17 = next((x for x in reg if x.get("name") == "parity-b17"), None)
                    s2 = (e17 or {}).get("currentSessionId") or ""
                    ok_track = bool(e17) and bool(s2) and s2 != e17["sessionId"] and \
                        not any(x.get("sessionId") == s2 for x in reg)
                    # 双开防线：wake 新 sid 必须回到活宿主（"已在运行"），不得收编成第二个 broker
                    ok_wake = False
                    if ok_track:
                        rw = run([PIBG, "wake", s2], env=env, cwd=wd, check=False)
                        reg = json.load(open(os.path.join(broker, "registry.json")))
                        # 修复前：adopt 成第二个 broker（registry 多出 s2 条目）；修复后：
                        # 返回宿主条（输出里是 parity-b17 的 sid，不是 s2）
                        ok_wake = (rw.returncode == 0 and e17["sessionId"] in rw.stdout
                                   and not any(x.get("sessionId") == s2 for x in reg))
                    # 活宿主还能正常收消息（同一个 broker，客户端可见）
                    ok_deliver = False
                    if ok_wake:
                        m17 = s17.mark()
                        run([PIBG, "send", "parity-b17", "switch-probe"], env=env, cwd=wd, check=False)
                        ok_deliver = s17.wait_for("switch-probe", timeout=15, since=m17) and \
                            s17.wait_for("收到", timeout=30, since=m17)
                    res.check("b17-switch-track", ok_new and ok_track and ok_wake and ok_deliver,
                              f"切会话往返={ok_new} 上报={ok_track} wake不双开={ok_wake} 消息投递={ok_deliver}")
            finally:
                s17.close()
            run([PIBG, "stop", "parity-b17"], env=env, cwd=wd, check=False, timeout=30)

    # b18 慢读者（2026-12-18 根因修复验收）：broker 对背压（非阻塞 send 的
    # BlockingIOError）必须排队等 EVENT_WRITE，不得 drop。修复前：客户端读得慢
    # （流式大消息渲染 / attach 初始拉取 1MB 历史）把发送缓冲撑满，下一次
    # send 撞 EAGAIN 被当死连接 drop——客户端看到 FIN 断连。当天六次
    # 「与会话的连接已断开」全是它（含 attach 后 1 秒内暴毙那种）。纯子进程
    # 用例（无需 pty）：慢读者连发 500 个 get_state 且 3s 不读，必须存活并
    # 收齐全部响应（未修复时第 ~94 个响应就把连接断了，恰为内核发送缓冲
    # 212992B 的大小）。
    if want("b18-slowreader"):
        r18 = run([PIBG, "new", "--brief", "--name", "parity-b18", "--cwd", wd, "--", "你好"],
                  env=env, cwd=wd, check=False)
        if r18.returncode != 0:
            res.check("b18-slowreader", False, f"pibg new parity-b18 失败: {r18.stderr.strip()[:120]}")
        else:
            reg = json.load(open(os.path.join(broker, "registry.json")))
            e18 = next(x for x in reg if x.get("name") == "parity-b18")
            rr = subprocess.run(
                [sys.executable, os.path.join(HERE, "slow_reader.py"), e18["socket"], "500", "3"],
                capture_output=True, text=True, timeout=180,
            )
            res.check("b18-slowreader", rr.returncode == 0,
                      (rr.stdout.strip() or rr.stderr.strip())[:160])
            run([PIBG, "stop", "parity-b18"], env=env, cwd=wd, check=False, timeout=30)

    # 收尾：停会话（幂等）
    run([PIBG, "stop", name], env=env, cwd=wd, check=False, timeout=30)


# ---------------------------------------------------------------------------
# arm-C：agents-view 进程内进出（直构路径 client/attach.mjs）
# ---------------------------------------------------------------------------

def run_arm_c(agent, broker, wd, logs, res: Results, only=None):
    """pi agents → Enter 进会话（agents-view.mjs 直起，不经 wrapper/pibg 路由）。

    与 arm-B（pibg attach，takeover 路径）同 fake provider 同隔离目录，验证
    直构路径的扩展命令本地执行：/seen 弹 viewer 且有 host 侧真实捕获；
    流式中打 /seen 不再崩（2026-12-17 用户实测 pi agents→Enter→/seen 崩回
    列表：直构路径无本地 runner，steer RPC 被 host 拒绝 → uncaughtException
    → attach 中断）。"""
    env = base_env(agent, broker)
    env["XBJ_SESSION_NODE"] = NODE
    env["XBJ_SESSION_PI_BIN"] = FX_HOST_BIN  # host 补挂 fixture（与 arm-B 同）

    def want(case):
        return only is None or case in only

    name = "parity-c"
    print(f"\n[arm-C agents-view] pibg new {name}（cwd={wd}）")
    r = run([PIBG, "new", "--brief", "--name", name, "--cwd", wd, "--", "你好"],
            env=env, cwd=wd, check=False)
    if r.returncode != 0:
        res.check("c0-spawn-host", False, f"pibg new 失败: {r.stderr.strip()[:200]}")
        return
    res.check("c0-spawn-host", True)

    view = os.path.realpath(os.path.join(HERE, "..", "agents-view.mjs"))
    att_name = "armC-agents-view"
    s = PtySession([NODE, view], cwd=wd, env=env, name=att_name,
                   log_path=os.path.join(logs, f"{att_name}.ansi"))
    try:
        # 就绪：列表里出现会话行（agents-view 只列 live 会话，parity-b 已停不干扰）
        if not s.wait_for(re.compile(r"parity-c"), timeout=60):
            res.check("c0-agents-ready", False, "agents-view 未就绪（未见 parity-c 行）")
            return
        res.check("c0-agents-ready", True)

        # Enter 进会话 → 直构路径 attach（client/attach.mjs）就绪
        m = s.mark()
        s.keys(b"\r")
        if not s.wait_for("← agents", timeout=90):
            res.check("c0-enter-attach", False, "Enter 后 attach 未就绪（未见 ← agents footer）")
            return
        res.check("c0-enter-attach", True)

        # c1 首轮回复（历史 + host 链路）
        if want("c1-roundtrip"):
            res.check("c1-roundtrip", s.wait_for("收到", timeout=120), "未见首条回复「收到」")

        # c2 /seen 有真实数据（验收①：与 pibg attach 路径行为一致）。断言
        # 要求「请求 #N」而不只 what-model-sees：启动资源列表同样含该字样。
        if want("c2-seen-data"):
            time.sleep(1.5)  # host 落盘 + flush
            m = s.mark()
            s.keys(b"/seen\r")
            ok_view = s.wait_for(re.compile(r"what-model-sees"), timeout=10, since=m)
            ok_num = s.wait_for(re.compile(r"\u8bf7\u6c42 #\d+"), timeout=5, since=m) if ok_view else False
            ok_content = False
            if ok_num:
                time.sleep(0.5)
                m4 = s.mark()
                s.keys(b"4")  # 消息标签：host 侧对话原文
                ok_content = s.wait_for(re.compile(r"\u4f60\u597d"), timeout=5, since=m4)
                s.keys(b"q")
                time.sleep(1.0)
            res.check("c2-seen-data", ok_view and ok_num and ok_content,
                      f"viewer={ok_view} \u8bf7\u6c42\u53f7={ok_num} \u5185\u5bb9={ok_content}")

        # c3 流式中打 /seen（崩溃回归：旧代码 steer 被拒 → uncaughtException →
        # 弹回列表；新代码本地执行弹 viewer，且 attach 存活到 LONGRUN 收尾）。
        # 断言用「请求 #N」：启动资源列表里也有 "what-model-sees" 字样，
        # 单用它会把崩回列表误判成 viewer 弹出（首次实测踩过）。
        if want("c3-seen-streaming"):
            time.sleep(1.0)
            m = s.mark()
            s.type_text("LONGRUN")
            # 立即 /seen：撞进流式窗口（LONGRUN 20 chunk × 0.15s ≈ 3s）
            s.keys(b"/seen\r")
            ok_num = s.wait_for(re.compile(r"\u8bf7\u6c42 #\d+"), timeout=10, since=m)
            ok_alive = False
            if ok_num:
                s.keys(b"q")
                time.sleep(0.5)
                m5 = s.mark()
                # attach 存活证明：LONGRUN 收尾文本在会话里渲染（崩了就回列表了）。
                # LONGRUN 是 20 个 chunk 编号 0-19，尾段是「慢慢说19。」
                ok_alive = s.wait_for(re.compile(r"\u6162\u6162\u8bf419"), timeout=30, since=m5)
            res.check("c3-seen-streaming", ok_num and ok_alive,
                      f"viewer(\u8bf7\u6c42\u53f7)={ok_num} attach\u5b58\u6d3b={ok_alive}")

        # c4 ← 回列表（后续 Ctrl+X 用例在列表层跑）
        if want("c4-back-list"):
            time.sleep(0.5)
            m = s.mark()
            s.keys(b"\x1b[D")
            res.check("c4-back-list", s.wait_for(re.compile(r"pi agents"), timeout=10, since=m),
                      "← 未回列表")

        # c5 单次 Ctrl+X：提示出现、会话照跑；其他键取消；取消后再按重新
        # 进入待确认态（无残留状态）
        if want("c5-ctrlx-single"):
            time.sleep(1.0)
            m = s.mark()
            s.keys(b"\x18")  # Ctrl+X（raw 0x18）
            ok_hint = s.wait_for(re.compile(r"\u518d\u6309\u4e00\u6b21 Ctrl\+X \u505c\u6b62"), timeout=5, since=m)
            # 其他键取消（j 移动光标）→ 提示从新帧里消失
            time.sleep(0.3)
            m2 = s.mark()
            s.keys(b"j")
            time.sleep(0.5)
            s.keys(b"r")  # 刷新重绘：行还在（探活通过）= 会话照跑
            ok_row = s.wait_for(re.compile(r"parity-c"), timeout=10, since=m2)
            vis = s.snapshot()
            new_text = vis  # 已用 since 窗口内新帧；再按整体缓冲验残留
            ok_cancel = "\u518d\u6309\u4e00\u6b21" not in vis[vis.rfind("pi agents"):] if ok_row else False
            # 无残留：取消后再按 Ctrl+X 应重新进入待确认（而非直接停）
            ok_rearm = False
            if ok_cancel:
                time.sleep(0.3)
                m3 = s.mark()
                s.keys(b"\x18")
                ok_rearm = s.wait_for(re.compile(r"\u518d\u6309\u4e00\u6b21 Ctrl\+X \u505c\u6b62"), timeout=5, since=m3)
                s.keys(b"j")  # 取消，回到普通态
                time.sleep(0.5)
            res.check("c5-ctrlx-single", ok_hint and ok_row and ok_cancel and ok_rearm,
                      f"\u63d0\u793a={ok_hint} \u4f1a\u8bdd\u7167\u8dd1={ok_row} "
                      f"\u53d6\u6d88\u5e72\u51c0={ok_cancel} \u91cd\u65b0\u8fdb\u5165\u5f85\u786e\u8ba4={ok_rearm}")

        # c6 超时取消：单按后 3 秒不动作 → 自动回普通态，列表正常
        if want("c6-ctrlx-timeout"):
            time.sleep(1.0)
            m = s.mark()
            s.keys(b"\x18")
            ok_hint = s.wait_for(re.compile(r"\u518d\u6309\u4e00\u6b21 Ctrl\+X \u505c\u6b62"), timeout=5, since=m)
            ok_timeout = False
            if ok_hint:
                time.sleep(4.0)  # 超时（3s）后自动重绘回普通态
                m2 = s.mark()
                s.keys(b"r")  # 刷新：行仍在 = 会话照跑，提示不再现
                ok_row = s.wait_for(re.compile(r"parity-c"), timeout=10, since=m2)
                if ok_row:
                    vis = s.snapshot()
                    ok_timeout = "\u518d\u6309\u4e00\u6b21" not in vis[vis.rfind("pi agents"):]
            res.check("c6-ctrlx-timeout", ok_hint and ok_timeout,
                      f"\u63d0\u793a={ok_hint} \u8d85\u65f6\u53d6\u6d88\u540e\u5217\u8868\u6b63\u5e38={ok_timeout}")

        # c7 二次确认：3 秒内再按 Ctrl+X → 真停（行消失 + 状态行报已停）
        if want("c7-ctrlx-confirm"):
            time.sleep(1.0)
            m = s.mark()
            s.keys(b"\x18")
            ok_hint = s.wait_for(re.compile(r"\u518d\u6309\u4e00\u6b21 Ctrl\+X \u505c\u6b62"), timeout=5, since=m)
            ok_stop = False
            if ok_hint:
                s.keys(b"\x18")  # 3 秒内二次确认
                ok_stop = s.wait_for(re.compile(r"\u5df2\u505c\u6b62"), timeout=20, since=m)
                if ok_stop:
                    # 行被过滤：只剩空列表提示（parity-c 是唯一 live 会话）
                    ok_stop = s.wait_for(re.compile(r"\u6ca1\u6709\u8fd0\u884c\u4e2d\u7684"), timeout=10, since=m)
            res.check("c7-ctrlx-confirm", ok_hint and ok_stop,
                      f"\u5f85\u786e\u8ba4\u63d0\u793a={ok_hint} \u505c\u6b62+\u884c\u6d88\u5931={ok_stop}")

        # c8 q 退出
        if want("c8-quit"):
            time.sleep(0.5)
            s.keys(b"q")
            res.check("c8-quit", s.exited(timeout=8), "q 未退出进程")
    finally:
        s.close()

    run([PIBG, "stop", name], env=env, cwd=wd, check=False, timeout=30)


# ---------------------------------------------------------------------------
# arm-D：pi -r 原生化（pibg resume → 真 pi -r 原生选择器 → 交接 → 托管 attach）
# ---------------------------------------------------------------------------

def _scan_session_files(agent: str):
    """agent/sessions 下全部 .jsonl：{路径: header dict}（header 首行 JSON）。"""
    out = {}
    root = os.path.join(agent, "sessions")
    for bucket in sorted(os.listdir(root)):
        bd = os.path.join(root, bucket)
        if not os.path.isdir(bd):
            continue
        for fn in sorted(os.listdir(bd)):
            if not fn.endswith(".jsonl"):
                continue
            fp = os.path.join(bd, fn)
            try:
                with open(fp, encoding="utf-8") as f:
                    h = json.loads(f.readline())
                out[fp] = h
            except (OSError, ValueError):
                pass
    return out


def _all_session_files(agent: str):
    """agent/sessions 下全部 .jsonl 路径集合（零写入断言用：改动面覆盖全桶，
    不逐桶猜 slug）。"""
    root = os.path.join(agent, "sessions")
    files = set()
    for bucket in os.listdir(root):
        bd = os.path.join(root, bucket)
        if not os.path.isdir(bd):
            continue
        for fn in os.listdir(bd):
            if fn.endswith(".jsonl"):
                files.add(os.path.join(bd, fn))
    return files


def _file_hashes(paths):
    import hashlib
    out = {}
    for fp in paths:
        try:
            out[fp] = hashlib.md5(open(fp, "rb").read()).hexdigest()
        except OSError:
            out[fp] = None
    return out


def run_arm_d(agent, broker, wd, logs, res: Results, only=None):
    """pi -r 原生化验收（2026-12-18）：pibg resume 起真 pi -r——原生
    SessionSelectorComponent（搜索 / Tab 全部会话 / Esc 取消）与原生 pi -r
    同一代码路径；选完经扩展 handoff 交接 → ensure_hosted → attach。

    d1 搜索+Enter 选会话 → 托管 attach（历史可见 + registry live）
    d2 Esc 取消 = 原生「No session selected」退 0 + 全部会话文件零写入
    d4 跨项目：All 页签选别的 cwd 的未托管会话 → 在原目录收编托管
    d5 非 tty：die 指路（原生 -r 同样需要终端）
    """
    env = base_env(agent, broker)
    env["XBJ_SESSION_NODE"] = NODE
    env["XBJ_SESSION_PI_BIN"] = FX_HOST_BIN  # host 补挂 fixture（同 arm-B）
    env["XBJ_SESSION_PI_CLI"] = os.path.join(HERE, "fixtures", "pi-cli-fx.mjs")
    wd2 = os.path.join(os.path.dirname(wd), "wd2")

    def want(case):
        return only is None or case in only

    # d0 造料：parity-d1（wd 桶，先停——picker 要的是会话文件，不是活宿主）
    print("\n[arm-D pi -r 原生] pibg new parity-d1（cwd=%s）" % wd)
    r = run([PIBG, "new", "--brief", "--name", "parity-d1", "--cwd", wd, "--", "D1MARK"],
            env=env, cwd=wd, check=False)
    if r.returncode != 0:
        res.check("d0-setup", False, f"pibg new 失败: {r.stderr.strip()[:200]}")
        return
    reg = json.load(open(os.path.join(broker, "registry.json")))
    e1 = next(x for x in reg if x.get("name") == "parity-d1")
    sid1 = e1["sessionId"]
    f1 = None
    deadline = time.time() + 60
    while time.time() < deadline:
        for fp, h in _scan_session_files(agent).items():
            if h.get("id") == sid1:
                f1 = fp
                break
        if f1 and "收到" in open(f1, encoding="utf-8").read():
            break
        time.sleep(0.5)
    run([PIBG, "stop", "parity-d1"], env=env, cwd=wd, check=False, timeout=30)
    if f1 is None:
        res.check("d0-setup", False, "parity-d1 会话文件未找到")
        return
    res.check("d0-setup", True)

    # d2 Esc 取消（先跑：此刻没有任何活宿主，零写入证明最有说服力）
    if want("d2-cancel"):
        before = _file_hashes(_all_session_files(agent))
        s = PtySession([PIBG, "resume"], cwd=wd, env=env, name="armD-d2",
                       log_path=os.path.join(logs, "armD-d2.ansi"))
        try:
            ok_picker = s.wait_for("Resume Session (Current Folder)", timeout=60)
            ok_row = s.wait_for("parity-d1", timeout=20) if ok_picker else False
            if ok_row:
                s.keys(b"\x1b")  # Esc = 原生 tui.select.cancel
                ok_none = s.wait_for("No session selected", timeout=10)
            else:
                ok_none = False
            ok_exit = s.exited(timeout=8)
            after = _file_hashes(_all_session_files(agent))
            no_write = before == after
            res.check("d2-cancel", ok_picker and ok_row and ok_none and ok_exit and no_write,
                      f"原生选择器={ok_picker} 行可见={ok_row} No session selected={ok_none} "
                      f"退0={ok_exit} 会话文件零写入={no_write}")
        finally:
            s.close()

    # d1 搜索 + Enter → 交接 → 托管 attach（历史可见 + registry live）
    if want("d1-pick-hosted"):
        s = PtySession([PIBG, "resume"], cwd=wd, env=env, name="armD-d1",
                       log_path=os.path.join(logs, "armD-d1.ansi"))
        try:
            ok_picker = s.wait_for("Resume Session (Current Folder)", timeout=60)
            ok_row = s.wait_for("parity-d1", timeout=20) if ok_picker else False
            if ok_row:
                s.type_text("D1MARK")  # 原生搜索：按消息文本过滤到唯一行
                time.sleep(0.8)
                s.keys(b"\r")
            ok_attach = s.wait_for("← agents", timeout=90) if ok_row else False
            ok_hist = s.wait_for("D1MARK", timeout=60) if ok_attach else False
            reg = json.load(open(os.path.join(broker, "registry.json")))
            e = next((x for x in reg if x.get("sessionId") == sid1), None)
            ok_live = bool(e) and not e.get("stoppedAt") and not e.get("closedAt")
            res.check("d1-pick-hosted", ok_picker and ok_row and ok_attach and ok_hist and ok_live,
                      f"原生选择器={ok_picker} 搜索行={ok_row} attach={ok_attach} "
                      f"历史={ok_hist} registry活={ok_live}")
        finally:
            s.close()
        run([PIBG, "stop", "parity-d1"], env=env, cwd=wd, check=False, timeout=30)

    # d4 跨项目：原生 pi 在 wd2 造未托管会话 → wd 里 -r 的 All 页签选中 →
    #    交接 cwd=wd2 → ensure_hosted 在原目录收编
    if want("d4-cross-project"):
        os.makedirs(wd2, exist_ok=True)
        # 会话文件在 pi 启动即落盘：差集基准必须在起进程前取
        sids_before = {h.get("id") for h in _scan_session_files(agent).values()}
        n = PtySession([NODE, PI_CLI, "-n", "crossproj-d4"], cwd=wd2, env=env,
                       name="armD-d4-native", log_path=os.path.join(logs, "armD-d4-native.ansi"))
        sid4 = None
        try:
            if not n.wait_for("alt+enter to queue", timeout=60):
                res.check("d4-cross-project", False, "wd2 原生 pi 未就绪")
                return
            n.type_text("CROSSMARK")
            if not n.wait_for("收到", timeout=60):
                res.check("d4-cross-project", False, "wd2 原生会话首轮未完成")
                return
            n.keys(b"\x03"); time.sleep(0.25); n.keys(b"\x03")
            if not n.exited(timeout=8):
                n.keys(b"\x03"); time.sleep(0.25); n.keys(b"\x03")
                n.exited(timeout=8)
        finally:
            n.close()
        # 找到 wd2 桶里新出现的 sid
        for fp, h in _scan_session_files(agent).items():
            if (
                h.get("id")
                and h.get("id") not in sids_before
                and os.path.realpath(h.get("cwd") or "") == os.path.realpath(wd2)
            ):
                sid4 = h["id"]
        if sid4 is None:
            res.check("d4-cross-project", False, "wd2 会话文件未找到")
            return
        reg = json.load(open(os.path.join(broker, "registry.json")))
        if any(x.get("sessionId") == sid4 for x in reg):
            res.check("d4-cross-project", False, "wd2 会话不该在册（应是未托管原生会话）")
            return
        s = PtySession([PIBG, "resume"], cwd=wd, env=env, name="armD-d4",
                       log_path=os.path.join(logs, "armD-d4.ansi"))
        try:
            ok_picker = s.wait_for("Resume Session (Current Folder)", timeout=60)
            if ok_picker:
                s.keys(b"\t")  # Tab = tui.input.tab：Current Folder ↔ All
            ok_all = s.wait_for("Resume Session (All)", timeout=15) if ok_picker else False
            if ok_all:
                s.type_text("crossproj")  # 按会话名搜索（-n 落盘）
                time.sleep(0.8)
                ok_row = s.wait_for("crossproj-d4", timeout=15)
            else:
                ok_row = False
            if ok_row:
                s.keys(b"\r")
            ok_attach = s.wait_for("← agents", timeout=90) if ok_row else False
            ok_hist = s.wait_for("CROSSMARK", timeout=60) if ok_attach else False
            reg = json.load(open(os.path.join(broker, "registry.json")))
            e4 = next((x for x in reg if x.get("sessionId") == sid4), None)
            ok_adopt = bool(e4) and os.path.realpath(e4.get("cwd") or "") == os.path.realpath(wd2) \
                and not e4.get("stoppedAt")
            res.check("d4-cross-project", ok_picker and ok_all and ok_row and ok_attach and ok_hist and ok_adopt,
                      f"选择器={ok_picker} All页签={ok_all} 搜索行={ok_row} attach={ok_attach} "
                      f"历史={ok_hist} 原目录收编={ok_adopt}")
        finally:
            s.close()
        run([PIBG, "stop", sid4], env=env, cwd=wd, check=False, timeout=30)

    # d5 非 tty：die 指路（原生 -r 同样需要终端）
    if want("d5-non-tty"):
        r5 = run([PIBG, "resume"], env=env, cwd=wd, check=False)
        ok = r5.returncode != 0 and "tty" in (r5.stderr + r5.stdout)
        res.check("d5-non-tty", ok,
                  f"rc={r5.returncode} 提示含tty={'tty' in (r5.stderr + r5.stdout)}")


# ---------------------------------------------------------------------------
# arm-E：续会话族原生化（pibg continue / session → 真 pi 原生解析 → handoff）
# ---------------------------------------------------------------------------

def _bucket_sessions(agent: str, cwd: str):
    """某 cwd 的会话文件 [(path, header)]，按 mtime 降序（原生 list 同序）。"""
    items = []
    for fp, h in _scan_session_files(agent).items():
        if h.get("cwd") and os.path.realpath(h["cwd"]) == os.path.realpath(cwd):
            try:
                items.append((os.stat(fp).st_mtime, fp, h))
            except OSError:
                pass
    return [(fp, h) for _mt, fp, h in sorted(items, reverse=True)]


def run_arm_e(agent, broker, wd, logs, res: Results, only=None):
    """续会话族原生化验收（2026-12-18 二期）：pibg continue / session 起真
    pi——findMostRecentSession / findById+告警新建 / resolveSessionPath+
    跨项目 fork 确认全是原生；扩展 handoff 交接 → ensure_hosted → attach。

    e1 continue 裸用 = cwd 最新（原生 findMostRecentSession）→ 托管 attach
    e2 continue --sid X + --model → 精确 id + piArgs 落 entry
    e3 空桶 continue → 原生新建会话 → 收编托管
    e4 continue --sid 全新 id → 原生黄字告警 + 以该 id 新建 → 托管
    e5 session --session <前缀 id> → 原生前缀解析（当前桶）
    e6 session --session <跨项目 id> → 原生「fork 到当前目录？」y → fork 托管
       （原文件零改动、不入册；12-18 前的「直接原目录续」偏离已删）
    e7 非 tty：continue / session die 指路
    e8 continue -- -c -n 名 → 客户端原生 appendSessionInfo 落盘
    """
    env = base_env(agent, broker)
    env["XBJ_SESSION_NODE"] = NODE
    env["XBJ_SESSION_PI_BIN"] = FX_HOST_BIN
    env["XBJ_SESSION_PI_CLI"] = os.path.join(HERE, "fixtures", "pi-cli-fx.mjs")
    wd2 = os.path.join(os.path.dirname(wd), "wd2")
    wd3 = os.path.join(os.path.dirname(wd), "wd3")

    def want(case):
        return only is None or case in only

    # e0 造料：parity-e2（先）、parity-e1（后，= wd 最新）；都停掉（picker/
    # continue 要的是会话文件，不是活宿主）
    print("\n[arm-E 续会话族] pibg new parity-e2 / parity-e1（cwd=%s）" % wd)
    for nm, mark in (("parity-e2", "E2MARK"), ("parity-e1", "E1MARK")):
        r = run([PIBG, "new", "--brief", "--name", nm, "--cwd", wd, "--", mark],
                env=env, cwd=wd, check=False)
        if r.returncode != 0:
            res.check("e0-setup", False, f"pibg new {nm} 失败: {r.stderr.strip()[:160]}")
            return
        run([PIBG, "stop", nm], env=env, cwd=wd, check=False, timeout=30)
    reg = json.load(open(os.path.join(broker, "registry.json")))
    sid1 = next(x["sessionId"] for x in reg if x.get("name") == "parity-e1")
    sid2 = next(x["sessionId"] for x in reg if x.get("name") == "parity-e2")
    res.check("e0-setup", True)

    # e1 裸 continue = 原生 findMostRecentSession（wd 最新 = parity-e1）
    if want("e1-continue-latest"):
        latest = _bucket_sessions(agent, wd)[0][1].get("id")
        s = PtySession([PIBG, "continue"], cwd=wd, env=env, name="armE-e1",
                       log_path=os.path.join(logs, "armE-e1.ansi"))
        try:
            ok_attach = s.wait_for("← agents", timeout=90)
            ok_hist = s.wait_for("E1MARK", timeout=60) if ok_attach else False
            reg = json.load(open(os.path.join(broker, "registry.json")))
            e = next((x for x in reg if x.get("sessionId") == latest), None)
            ok_latest = bool(e) and not e.get("stoppedAt") and latest == sid1
            res.check("e1-continue-latest", ok_attach and ok_hist and ok_latest,
                      f"attach={ok_attach} 历史={ok_hist} 最新会话被托管={ok_latest}")
        finally:
            s.close()
        run([PIBG, "stop", sid1], env=env, cwd=wd, check=False, timeout=30)

    # e2 --sid 精确 + --model 经 piArgs 落 entry（host spawn 生效）
    if want("e2-continue-sid-model"):
        s = PtySession([PIBG, "continue", "--sid", sid2, "--", "--model", "fake/parity-model"],
                       cwd=wd, env=env, name="armE-e2",
                       log_path=os.path.join(logs, "armE-e2.ansi"))
        try:
            ok_attach = s.wait_for("← agents", timeout=90)
            ok_hist = s.wait_for("E2MARK", timeout=60) if ok_attach else False
            reg = json.load(open(os.path.join(broker, "registry.json")))
            e = next((x for x in reg if x.get("sessionId") == sid2), None)
            ok_args = bool(e) and e.get("piArgs") == ["--model", "fake/parity-model"]
            res.check("e2-continue-sid-model", ok_attach and ok_hist and ok_args,
                      f"attach={ok_attach} 历史={ok_hist} piArgs落entry={ok_args}")
        finally:
            s.close()
        run([PIBG, "stop", sid2], env=env, cwd=wd, check=False, timeout=30)

    # e3 空桶 continue → 原生新建（内存态）→ 收编托管 → 首轮后文件以条目 sid
    #    落盘（unborn 通路：broker 走 --session-id，host 原生「未找到则以该 id
    #    新建」——曾踩坑：幻影路径让 host newSession 出随机新 id，条目/宿主分叉）
    if want("e3-continue-new"):
        os.makedirs(wd3, exist_ok=True)
        s = PtySession([PIBG, "continue"], cwd=wd3, env=env, name="armE-e3",
                       log_path=os.path.join(logs, "armE-e3.ansi"))
        try:
            ok_attach = s.wait_for("← agents", timeout=90)
            ok_round = False
            ok_file = False
            if ok_attach:
                m3 = s.mark()
                s.type_text("E3MARK")
                ok_round = s.wait_for("收到", timeout=60, since=m3)
            if ok_round:
                time.sleep(1.5)  # host 落盘 flush
                reg = json.load(open(os.path.join(broker, "registry.json")))
                new_e = [
                    x for x in reg
                    if x.get("cwd") and os.path.realpath(x["cwd"]) == os.path.realpath(wd3)
                    and not x.get("stoppedAt") and not x.get("closedAt")
                ]
                if len(new_e) == 1:
                    sid3 = new_e[0]["sessionId"]
                    ok_file = any(
                        h.get("id") == sid3 for _fp, h in _bucket_sessions(agent, wd3)
                    )
            res.check("e3-continue-new", ok_attach and ok_round and ok_file,
                      f"attach={ok_attach} 首轮={ok_round} 文件以条目sid落盘={ok_file}")
        finally:
            s.close()
        for x in [x for x in json.load(open(os.path.join(broker, "registry.json")))
                  if x.get("cwd") and os.path.realpath(x["cwd"]) == os.path.realpath(wd3)]:
            run([PIBG, "stop", x["sessionId"]], env=env, cwd=wd3, check=False, timeout=30)

    # e4 --sid 全新 id → 原生告警 + 以该 id 新建 → 托管；首轮后文件以该 id
    #    落盘（host 侧同样是原生「未找到则以该 id 新建」——e3 同款 unborn 通路）
    if want("e4-session-id-new"):
        e4sid = "e4-brand-new-sid"
        s = PtySession([PIBG, "continue", "--sid", e4sid], cwd=wd3, env=env, name="armE-e4",
                       log_path=os.path.join(logs, "armE-e4.ansi"))
        try:
            ok_warn = s.wait_for("creating a new session with that id", timeout=60)
            ok_attach = s.wait_for("← agents", timeout=90) if ok_warn else False
            ok_round = False
            ok_file = False
            if ok_attach:
                m4 = s.mark()
                s.type_text("E4MARK")
                ok_round = s.wait_for("收到", timeout=60, since=m4)
            if ok_round:
                time.sleep(1.5)
                ok_file = any(
                    h.get("id") == e4sid for _fp, h in _bucket_sessions(agent, wd3)
                )
            res.check("e4-session-id-new", ok_warn and ok_attach and ok_round and ok_file,
                      f"原生告警={ok_warn} attach={ok_attach} 首轮={ok_round} 文件以该id落盘={ok_file}")
        finally:
            s.close()
        run([PIBG, "stop", e4sid], env=env, cwd=wd3, check=False, timeout=30)

    # e5 --session <前缀 id>（当前桶原生前缀解析；e2 的 e1 都已停——唯一命中）
    if want("e5-session-prefix"):
        s = PtySession([PIBG, "session", "--", "--session", sid1[:12]], cwd=wd, env=env,
                       name="armE-e5", log_path=os.path.join(logs, "armE-e5.ansi"))
        try:
            ok_attach = s.wait_for("← agents", timeout=90)
            ok_hist = s.wait_for("E1MARK", timeout=60) if ok_attach else False
            res.check("e5-session-prefix", ok_attach and ok_hist,
                      f"attach={ok_attach} 历史={ok_hist}")
        finally:
            s.close()
        run([PIBG, "stop", sid1], env=env, cwd=wd, check=False, timeout=30)

    # e6 --session <跨项目 id> → 原生 fork 确认（y）→ fork 托管在当前目录
    if want("e6-session-global-fork"):
        os.makedirs(wd2, exist_ok=True)
        sids_before = {h.get("id") for h in _scan_session_files(agent).values()}
        n = PtySession([NODE, PI_CLI, "-n", "crossproj-e6"], cwd=wd2, env=env,
                       name="armE-e6-native", log_path=os.path.join(logs, "armE-e6-native.ansi"))
        sid6 = None
        try:
            if not n.wait_for("alt+enter to queue", timeout=60):
                res.check("e6-session-global-fork", False, "wd2 原生 pi 未就绪")
                return
            n.type_text("E6MARK")
            if not n.wait_for("收到", timeout=60):
                res.check("e6-session-global-fork", False, "wd2 原生会话首轮未完成")
                return
            n.keys(b"\x03"); time.sleep(0.25); n.keys(b"\x03")
            if not n.exited(timeout=8):
                n.keys(b"\x03"); time.sleep(0.25); n.keys(b"\x03")
                n.exited(timeout=8)
        finally:
            n.close()
        for fp, h in _scan_session_files(agent).items():
            if h.get("id") and h.get("id") not in sids_before and h.get("cwd") == wd2:
                sid6 = h["id"]
                f6 = fp
        if sid6 is None:
            res.check("e6-session-global-fork", False, "wd2 会话文件未找到")
            return
        hash_before = _file_hashes([f6])[f6]
        s = PtySession([PIBG, "session", "--", "--session", sid6], cwd=wd, env=env,
                       name="armE-e6", log_path=os.path.join(logs, "armE-e6.ansi"))
        try:
            ok_found = s.wait_for("Session found in different project", timeout=60)
            ok_prompt = s.wait_for("Fork this session", timeout=10) if ok_found else False
            if ok_prompt:
                s.type_text("y\r")  # promptConfirm [y/N]
            ok_attach = s.wait_for("← agents", timeout=90) if ok_prompt else False
            ok_hist = s.wait_for("E6MARK", timeout=60) if ok_attach else False
            reg = json.load(open(os.path.join(broker, "registry.json")))
            forks = [
                x for x in reg
                if x.get("cwd") and os.path.realpath(x["cwd"]) == os.path.realpath(wd)
                and x.get("sessionId") != sid1 and x.get("sessionId") != sid2
                and not x.get("stoppedAt") and not x.get("closedAt")
            ]
            ok_fork = ok_hist and len(forks) == 1 and not any(
                x.get("sessionId") == sid6 for x in reg)
            ok_untouched = _file_hashes([f6])[f6] == hash_before
            if ok_fork:
                run([PIBG, "stop", forks[0]["sessionId"]], env=env, cwd=wd, check=False, timeout=30)
            res.check("e6-session-global-fork",
                      ok_found and ok_prompt and ok_attach and ok_hist and ok_fork and ok_untouched,
                      f"跨项目提示={ok_found} fork确认={ok_prompt} attach={ok_attach} "
                      f"历史={ok_hist} fork入册={ok_fork} 原文件零改动={ok_untouched}")
        finally:
            s.close()

    # e7 非 tty：continue / session die 指路
    if want("e7-non-tty"):
        r1 = run([PIBG, "continue"], env=env, cwd=wd, check=False)
        r2 = run([PIBG, "session", "--", "--session", sid1[:12]], env=env, cwd=wd, check=False)
        ok = all(r.returncode != 0 and "tty" in (r.stderr + r.stdout) for r in (r1, r2))
        res.check("e7-non-tty", ok, f"continue rc={r1.returncode} session rc={r2.returncode}")

    # e8 continue -- -c -n 名：客户端原生 appendSessionInfo 落盘（piArgs 不带 -n）
    if want("e8-continue-name"):
        # wd3 桶此刻最新 = e4 的会话（已停）——continue 会开它并落名
        s = PtySession([PIBG, "continue", "--", "-c", "-n", "e8name"], cwd=wd3, env=env,
                       name="armE-e8", log_path=os.path.join(logs, "armE-e8.ansi"))
        try:
            ok_attach = s.wait_for("← agents", timeout=90)
            named = False
            if ok_attach:
                for fp, h in _bucket_sessions(agent, wd3):
                    if "e8name" in open(fp, encoding="utf-8").read():
                        named = True
                        break
            res.check("e8-continue-name", ok_attach and named,
                      f"attach={ok_attach} 原生-n落盘={named}")
        finally:
            s.close()
        for x in [x for x in json.load(open(os.path.join(broker, "registry.json")))
                  if x.get("cwd") and os.path.realpath(x["cwd"]) == os.path.realpath(wd3)]:
            run([PIBG, "stop", x["sessionId"]], env=env, cwd=wd3, check=False, timeout=30)


# ---------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--arms", default="A,B,C,D,E", help="A / B / C / D / E / 任意逗号组合")
    ap.add_argument("--cases", default=None, help="逗号分隔的 case 名（默认全量）")
    ap.add_argument("--work", default="/tmp/xbjs-parity")
    ap.add_argument("--keep", action="store_true", help="保留既有 work 目录")
    args = ap.parse_args()

    work = os.path.realpath(args.work)
    if os.path.exists(work) and not args.keep:
        shutil.rmtree(work)
    os.makedirs(work, exist_ok=True)

    # fake provider
    ready = os.path.join(work, "provider-ready.json")
    with open(ready, "w"):
        pass
    with open(ready, "wb") as f:
        proc = subprocess.Popen(
            [sys.executable, os.path.join(HERE, "fake_provider.py"), "0"],
            stdout=f,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    try:
        port = wait_port_file(proc, ready)
        print(f"[fake provider] 127.0.0.1:{port} (pid {proc.pid})")

        agent, broker, wd, logs = prepare(work, port)
        res = Results(logs)
        only = set(args.cases.split(",")) if args.cases else None
        arms = {a.strip().upper() for a in args.arms.split(",")}

        if "A" in arms:
            run_arm_a(agent, broker, wd, logs, res, only)
        if "B" in arms:
            run_arm_b(agent, broker, wd, logs, res, only)
        if "C" in arms:
            run_arm_c(agent, broker, wd, logs, res, only)
        if "D" in arms:
            run_arm_d(agent, broker, wd, logs, res, only)
        if "E" in arms:
            run_arm_e(agent, broker, wd, logs, res, only)

        report = os.path.join(logs, "parity-report.md")
        n_fail = res.report(report)
        sys.exit(1 if n_fail else 0)
    finally:
        os.killpg(proc.pid, signal.SIGTERM)
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)


if __name__ == "__main__":
    main()
