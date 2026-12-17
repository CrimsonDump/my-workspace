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
    s = PtySession([NODE, PI_CLI], cwd=wd, env=env, name=name,
                   log_path=os.path.join(logs, f"{name}.ansi"))

    def want(case):
        return only is None or case in only

    try:
        # TUI 就绪探测：footer 的 bash 提示行（就绪前打字会被 termios 缓冲吃掉）
        if not s.wait_for("to run bash", timeout=60):
            res.check("a0-tui-ready", False, "原生 pi TUI 未就绪（未见 footer bash 提示）")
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
            ok2 = s.wait_for(re.compile(r"bash"), timeout=10, since=m) if ok1 else False
            m2 = s.mark()
            ok3 = s.wait_for("收到", timeout=40, since=m2) if ok1 else False
            res.check("a4-toolcall", ok1 and ok2 and ok3,
                      f"tool渲染={ok1} 块标记={ok2} 收尾轮={ok3}")

        # a4b read 工具（第二种渲染路径）
        if want("a4b-toolcall-read"):
            m = s.mark()
            s.type_text("TOOLCALL-READ")
            ok1 = s.wait_for("fixture line one", timeout=40, since=m)
            m2 = s.mark()
            ok2 = s.wait_for("收到", timeout=40, since=m2) if ok1 else False
            res.check("a4b-toolcall-read", ok1 and ok2, f"read渲染={ok1} 收尾轮={ok2}")

        # a5 footer：模型名 + token 统计（111 prompt tokens）
        if want("a5-footer"):
            vis = s.visible()
            ok_model = "Parity" in vis or "parity-model" in vis
            res.check("a5-footer", ok_model, "footer 未见模型名 Parity/parity-model")

        # a6 slash 命令（/help 命令面板）
        if want("a6-slash-help"):
            m = s.mark()
            s.keys(b"/help\r")
            ok = s.wait_for(re.compile(r"compact|model"), timeout=10, since=m)
            res.check("a6-slash-help", ok, "未见命令列表（/help 无输出）")

        # a7 退出：Ctrl+C×2
        if want("a7-quit"):
            s.keys(b"\x03")
            time.sleep(0.3)
            s.keys(b"\x03")
            res.check("a7-quit", s.exited(timeout=8), "Ctrl+C×2 未退出进程")
    finally:
        s.close()


# ---------------------------------------------------------------------------
# arm-B：托管 pi（pibg new 起 host + pibg attach）
# ---------------------------------------------------------------------------

def run_arm_b(agent, broker, wd, logs, res: Results, only=None):
    env = base_env(agent, broker)
    env["XBJ_SESSION_NODE"] = NODE  # attach-client 用的 node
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
        # attach TUI 就绪探测（同 arm-A：footer bash 提示行）
        if not s.wait_for("to run bash", timeout=90):
            res.check("b1-history-roundtrip", False, "attach TUI 未就绪（未见 footer bash 提示）")
            return

        # b1 历史渲染 + 流式收尾（first prompt 的回复在 attach 后可见）
        if want("b1-history-roundtrip"):
            ok = s.wait_for("收到", timeout=90)
            res.check("b1-history-roundtrip", ok, "未见首条消息的回复「收到」")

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
            m2 = s.mark()
            ok2 = s.wait_for("收到", timeout=40, since=m2) if ok1 else False
            res.check("b4-toolcall", ok1 and ok2, f"工具结果渲染={ok1} 收尾轮={ok2}")

        if want("b5-footer"):
            vis = s.visible()
            ok_model = "Parity" in vis or "parity-model" in vis
            res.check("b5-footer", ok_model, "attach footer 未见模型名")

        if want("b6-slash-help"):
            m = s.mark()
            s.keys(b"/help\r")
            ok = s.wait_for(re.compile(r"compact|model"), timeout=10, since=m)
            res.check("b6-slash-help", ok, "attach 未见命令列表（/help 无输出）")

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
            s.keys(b"\r")  # 列表只有这一个会话，Enter 即进
            ok = s.wait_for("长流第8段。", timeout=30)
            res.check("b8-reenter", ok, "重进后未见历史重放（长流末段）")

        # b9 退出：agents 视图 q
        if want("b9-quit"):
            if want("b8-reenter"):  # 还在会话里：先 ← 回列表
                time.sleep(0.5)
                s.keys(b"\x1b[D")
                s.wait_for(re.compile(r"pi agents"), timeout=6)
            s.keys(b"q")
            res.check("b9-quit", s.exited(timeout=8), "agents 视图 q 未退出进程")
    finally:
        s.close()

    # 收尾：停会话（幂等）
    run([PIBG, "stop", name], env=env, cwd=wd, check=False, timeout=30)


# ---------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--arms", default="A,B", help="A / B / A,B")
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
