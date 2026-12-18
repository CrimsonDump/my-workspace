#!/usr/bin/env python3
"""复现：takeover 客户端 ← 到 agents view 后 Enter 进不去（2026-12-18）。

真实环境（真 registry / 真 broker / 真会话），pty 驱动：
  attach s93 → 等 ← agents footer → ← 回 view → Enter 第一行 → 看是否进入。
判定：Enter 后 30s 内出现会话 footer（← agents 重现）= 能进；否则卡死。
"""
import os
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
from driver import PtySession, base_env  # noqa: E402

PIBG = os.path.realpath(os.path.join(HERE, "..", "..", "..", "my-workspace", "pi", "xbj-session", "pibg"))
if not os.path.exists(PIBG):
    PIBG = os.path.expanduser("~/.local/bin/pibg")

TARGET = sys.argv[1] if len(sys.argv) > 1 else "pirun-s93-tray4--4959"

env = base_env(os.path.expanduser("~/.pi/agent"), os.path.expanduser("~/.pi/agent/xbj-session"))
env["XBJ_SESSION_PIBG"] = PIBG

s = PtySession([PIBG, "attach", TARGET], cwd=os.path.expanduser("~/others"), env=env,
               name="repro-enter", log_path="/tmp/repro-enter.ansi")
try:
    if not s.wait_for("← agents", timeout=90):
        print("FAIL: attach TUI 未就绪")
        sys.exit(1)
    print("[1] attach 就绪")
    time.sleep(1.0)
    m = s.mark()
    s.keys(b"\x1b[D")  # ← 回 agents view
    if not s.wait_for("pi agents", timeout=8, since=m):
        print("FAIL: ← 未回到 agents view")
        sys.exit(1)
    print("[2] ← 已回 agents view")
    time.sleep(1.5)
    m = s.mark()
    t0 = time.time()
    s.keys(b"\r")  # Enter 第一行
    ok = s.wait_for("← agents", timeout=30, since=m)
    dt = time.time() - t0
    if ok:
        print(f"[3] PASS: Enter {dt:.1f}s 内进入了会话")
    else:
        vis = s.snapshot()
        print(f"[3] FAIL: Enter 后 {dt:.1f}s 未见会话 footer。视图尾部可见输出：")
        print(vis[-600:])
    sys.exit(0 if ok else 1)
finally:
    s.close()
