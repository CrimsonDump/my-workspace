#!/usr/bin/env python3
"""xbj-session 2026-12-18 两项改动的 e2e：自动命名（nameSource 三态）+ agents-view 焦点恢复。

隔离：PI_CODING_AGENT_DIR / XBJ_SESSION_BROKER_DIR 全在 <work> 下，模型后端是
parity/fake_provider.py（本地 SSE，零额度）。复用 parity/driver.py 的 pty 原语。

用例：
  N1 占位名：pibg new（无 --name）→ entry.nameSource=auto、name=任务首行头
  N2 自动命名：首个 agent_settled 后模型侧调 → nameSource=model、name=「收到」
     （fake provider 默认路由；主回合走 THINK 路由回「思考完成…」，两者可区分）
  N3 用户改名：pibg rename → nameSource=user；此后 rename --auto 被跳过
  N4 存量条目（无 nameSource）→ rename --auto 跳过（按用户名处理）
  F1 agents-view Enter 进会话 ← 退回：光标 + « 钉在刚退出的会话（重名行用 sid 判）
  F2 r 手动刷新不把光标拽回焦点行
  F3 takeover 路径（pibg attach ← ）：同样带焦点进视图
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "..", ".."))
PARITY = os.path.dirname(os.path.realpath(__file__))
PIBG = os.path.join(REPO, "pi/xbj-session/pibg")
AGENTS_VIEW = os.path.join(REPO, "pi/xbj-session/agents-view.mjs")
PKG = os.path.join(REPO, "pi/extensions/xbj-session")
NODE = os.path.expanduser("~/.local/pi-node/bin/node")
sys.path.insert(0, PARITY)
sys.path.insert(0, PKG)
import driver  # noqa: E402
import bg_broker as bg  # noqa: E402

WORK = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp(prefix="xbj-an-"))
AGENT_DIR = os.path.join(WORK, "agent")
BROKER_DIR = os.path.join(WORK, "broker")
WD = os.path.join(WORK, "wd")
LOGS = os.path.join(WORK, "logs")
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok)))
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}", flush=True)


def run(argv, timeout=120):
    env = test_env()
    return subprocess.run(argv, capture_output=True, text=True, env=env, timeout=timeout)


def test_env():
    env = driver.base_env(AGENT_DIR, BROKER_DIR)
    env["XBJ_SESSION_PACKAGE_DIR"] = PKG
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
        env.pop(k, None)  # 模型后端是 127.0.0.1，绝不走代理
    return env


def visible_since(pty, mark):
    """mark 之后新增的可见文本（断言只看最新帧，别被旧帧的同名行骗）。"""
    pty._drain()
    return driver.strip_ansi(bytes(pty.buf[mark:]))


def load_reg():
    with open(os.path.join(BROKER_DIR, "registry.json")) as f:
        return json.load(f)


def entry_of(sid):
    return next((e for e in load_reg() if e.get("sessionId") == sid), None)


def wait_entry(sid, pred, timeout=90):
    t0 = time.time()
    while time.time() - t0 < timeout:
        e = entry_of(sid)
        if e and pred(e):
            return e
        time.sleep(1.0)
    return entry_of(sid)


def setup():
    for d in (AGENT_DIR, BROKER_DIR, WD, LOGS):
        os.makedirs(d, exist_ok=True)
    with open(os.path.join(AGENT_DIR, "settings.json"), "w") as f:
        json.dump(
            {
                "defaultProvider": "maas",
                "defaultModel": "glm-5.3",
                "packages": [{"source": REPO, "extensions": ["-pi/extensions/auto-mem.ts"]}],
            },
            f,
        )
    # fake provider 起来后再写 models.json（要端口）
    src = os.path.join(os.path.expanduser("~/.pi/agent/SYSTEM.md"))
    dst = os.path.join(AGENT_DIR, "SYSTEM.md")
    if not os.path.islink(dst):
        os.symlink(src, dst)


def start_fake_provider():
    p = subprocess.Popen(
        [sys.executable, os.path.join(PARITY, "fake_provider.py"), "0"],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    line = p.stdout.readline().decode()
    port = json.loads(line)["port"]
    models = {
        "providers": {
            "maas": {
                "name": "fake maas",
                "baseUrl": f"http://127.0.0.1:{port}/v1",
                "api": "openai-completions",
                "apiKey": "test-key",
                "models": [
                    {
                        "id": "glm-5.3",
                        "name": "GLM-5.3 (fake)",
                        "reasoning": True,
                        "input": ["text"],
                        "contextWindow": 1048576,
                        "maxTokens": 131072,
                        "compat": {
                            "supportsStore": False,
                            "supportsDeveloperRole": False,
                            "supportsReasoningEffort": True,
                            "maxTokensField": "max_tokens",
                        },
                        "thinkingLevelMap": {
                            "off": "low",
                            "minimal": "low",
                            "low": "low",
                            "medium": "high",
                            "high": "high",
                        },
                    }
                ],
            }
        }
    }
    with open(os.path.join(AGENT_DIR, "models.json"), "w") as f:
        json.dump(models, f)
    return p, port


def stop_all(sids):
    for sid in sids:
        for _ in range(2):
            run([PIBG, "stop", sid], timeout=30)


def main():
    print(f"work dir: {WORK}", flush=True)
    # 进程内 bg_* 直调（N4 造假条目用）也必须落在隔离 broker dir——
    # bg_broker.broker_dir() 每次调用时读 env，这里先设好（第一版脚本漏了
    # 这步，假条目写进了真实 registry，已手术清除）
    os.environ["XBJ_SESSION_BROKER_DIR"] = BROKER_DIR
    setup()
    provider, port = start_fake_provider()
    sids = []
    try:
        # --- N1/N2: 占位名 → 自动命名 --------------------------------------
        task_a = "THINK 请帮我验证自动命名链路"
        r = run([PIBG, "new", "--cwd", WD, "--", task_a], timeout=120)
        m = re.search(r"pi 会话 ([\w.-]+)", r.stdout)
        check("N1a pibg new 成功（扩展加载无语法错）", m is not None and r.returncode == 0, r.stdout.strip()[:120] or r.stderr.strip()[:120])
        sid_a = m.group(1) if m else ""
        sids.append(sid_a)
        e = wait_entry(sid_a, lambda x: x.get("nameSource") == "model")
        check("N2a 自动命名落表 nameSource=model", bool(e and e.get("nameSource") == "model"), f"name={e.get('name')!r}" if e else "no entry")
        check("N2b 名字来自侧调（「收到」，非主回合 THINK 文本）", bool(e and e.get("name") == "收到"), f"name={e.get('name')!r}" if e else "")

        # --- N3: 用户改名后 --auto 让位 -------------------------------------
        r = run([PIBG, "rename", sid_a, "我用户起的名"], timeout=30)
        e = entry_of(sid_a)
        check("N3a 用户改名 nameSource=user", bool(e and e.get("nameSource") == "user" and e.get("name") == "我用户起的名"), r.stdout.strip()[:80])
        r = run([PIBG, "rename", "--auto", sid_a, "模型抢注"], timeout=30)
        e = entry_of(sid_a)
        check("N3b --auto 不碰用户名", bool(e and e.get("name") == "我用户起的名"), r.stdout.strip()[:80])

        # --- N4: 存量条目（无 nameSource）----------------------------------
        now = bg.now_ms()
        bg.append_entry(
            {
                "sessionId": "fake-legacy-entry",
                "name": "老条目",
                "task": "",
                "cwd": WD,
                "depth": 1,
                "socket": bg.socket_path_for("fake-legacy-entry"),
                "spawnedAt": now,
                "lastActivity": now,
                "stoppedAt": now,
                "stoppedReason": "test legacy",
            }
        )
        r = run([PIBG, "rename", "--auto", "fake-legacy-entry", "模型抢注"], timeout=30)
        e = entry_of("fake-legacy-entry")
        check("N4 存量条目 --auto 跳过", bool(e and e.get("name") == "老条目"), r.stdout.strip()[:80])

        # --- F1/F2: agents-view 直构路径焦点 --------------------------------
        r = run([PIBG, "new", "--cwd", WD, "--", "LONGSTREAM 另一个会话备用"], timeout=120)
        m = re.search(r"pi 会话 ([\w.-]+)", r.stdout)
        sid_b = m.group(1) if m else ""
        sids.append(sid_b)
        e = wait_entry(sid_b, lambda x: x.get("nameSource") == "model")
        check("F0 第二会话也就绪（重名「收到」场景）", bool(e and e.get("nameSource") == "model"), f"sid_b={sid_b}")

        pty = driver.PtySession([NODE, AGENTS_VIEW], WD, test_env(), "agents-view", os.path.join(LOGS, "view.ansi"))
        try:
            ok = pty.wait_for(" pi agents", timeout=20) and pty.wait_for(sid_a[:20], timeout=10)
            check("F1a 视图列出会话", ok)
            pty.keys(b"\r")  # Enter → 进 A（我用户起的名）
            ok = pty.wait_for("验证自动命名链路", timeout=40)  # A 的历史任务文本
            check("F1b attach 进会话", ok)
            mark = pty.mark()
            pty.keys(b"\x1b[D")  # ←
            ok = pty.wait_for(" pi agents", timeout=20, since=mark) and pty.wait_for("«", timeout=10, since=mark)
            snap = visible_since(pty, mark)
            line_focus = next((ln for ln in snap.splitlines() if "«" in ln and "pi agents" not in ln), "")
            line_cursor = next((ln for ln in snap.splitlines() if ln.startswith(">")), "")
            check("F1c « 标记钉在刚退出的会话行（sid 判，重名不迷路）", "«" in line_focus and sid_a[:20] in line_focus, line_focus[:90])
            check("F1d 光标也在该行", sid_a[:20] in line_cursor, line_cursor[:90])
            mark = pty.mark()
            pty.keys(b"j")  # 移到 B
            ok = pty.wait_for(re.compile(r">\s*\S*\s*«?\s*●.*" + re.escape(sid_b[:20])), timeout=10, since=mark)
            check("F2a j 移到 B", ok)
            mark = pty.mark()
            pty.keys(b"r")  # 手动刷新：不该把光标拽回焦点行
            time.sleep(2.0)
            snap = visible_since(pty, mark)
            line_cursor = next((ln for ln in snap.splitlines() if ln.startswith(">")), "")
            check("F2b r 刷新不拽光标", sid_b[:20] in line_cursor, line_cursor[:90])
            pty.keys(b"q")
            check("F2c q 退出视图", pty.exited(5))
        finally:
            pty.close()

        # --- F3: takeover 路径（pibg attach ← → 视图带焦点）------------------
        pty = driver.PtySession([PIBG, "attach", sid_b], WD, test_env(), "takeover", os.path.join(LOGS, "takeover.ansi"))
        try:
            ok = pty.wait_for("另一个会话备用", timeout=90)  # B 的任务文本（真 pi 客户端渲染历史）
            check("F3a takeover attach 进会话", ok)
            mark = pty.mark()
            pty.keys(b"\x1b[D")  # ←
            ok = pty.wait_for(" pi agents", timeout=30, since=mark) and pty.wait_for("«", timeout=10, since=mark)
            snap = visible_since(pty, mark)
            line_focus = next((ln for ln in snap.splitlines() if "«" in ln and "pi agents" not in ln), "")
            line_cursor = next((ln for ln in snap.splitlines() if ln.startswith(">")), "")
            check("F3b takeover ← 后焦点钉在 B（sid 判）", "«" in line_focus and sid_b[:20] in line_focus, line_focus[:90])
            check("F3c 光标也在 B", sid_b[:20] in line_cursor, line_cursor[:90])
            pty.keys(b"q")
            check("F3d q 退出", pty.exited(5))
        finally:
            pty.close()
    finally:
        stop_all(sids)
        provider.terminate()

    fails = [n for n, ok in RESULTS if not ok]
    print(f"\n{len(RESULTS) - len(fails)}/{len(RESULTS)} PASS" + (f"；FAIL: {fails}" if fails else ""), flush=True)
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
