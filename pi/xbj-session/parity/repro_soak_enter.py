#!/usr/bin/env python3
"""活体复现 Enter 卡死 v2：soak → ← → Enter → 用编辑器回显判成功。

成功判据不再用 "← agents"（会被离开备用屏后翻出的旧帧假阳性匹配）：
Enter 后敲一个字符，会话视图的编辑器会回显它；agents 视图对普通字符
无反应。卡死 = 无回显 + 客户端 forensics 出现第二个 connect 后无下文。
"""
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
from driver import PtySession, base_env  # noqa: E402

PIBG = os.path.realpath(os.path.join(HERE, "..", "pibg"))
TARGET = sys.argv[1] if len(sys.argv) > 1 else "pibg-1218143141-my-workspace-cd65"
SOAK = int(sys.argv[2]) if len(sys.argv) > 2 else 180
PORT = sys.argv[3] if len(sys.argv) > 3 else "9331"

env = base_env(os.path.expanduser("~/.pi/agent"), os.path.expanduser("~/.pi/agent/xbj-session"))
env["XBJ_SESSION_PIBG"] = PIBG
env["NODE_OPTIONS"] = f"--inspect=127.0.0.1:{PORT}"

s = PtySession([PIBG, "attach", TARGET], cwd="/data1/home/baijie.xie/agentic/my-workspace", env=env,
               name="repro-soak2", log_path="/tmp/repro-soak2.ansi")
try:
    if not s.wait_for("← agents", timeout=90):
        print("FAIL: attach TUI 未就绪"); sys.exit(1)
    print(f"[1] attach 就绪（pid 见 forensics），泡 {SOAK}s")
    left = SOAK
    while left > 0:
        step = min(30, left)
        time.sleep(step); left -= step
        print(f"    还剩 {left}s（buffer {len(s.buf)//1024} KiB）")
    m = s.mark()
    s.keys(b"\x1b[D")
    if not s.wait_for("pi agents", timeout=8, since=m):
        print("FAIL: ← 未回 view"); sys.exit(1)
    print("[2] ← 已回 agents view")
    time.sleep(1.5)
    m = s.mark()
    t0 = time.time()
    s.keys(b"\r")
    time.sleep(3.0)
    s.keys(b"z")          # 会话视图：编辑器回显 z；agents 视图：无反应
    ok = s.wait_for("z", timeout=8, since=m)
    dt = time.time() - t0
    if ok:
        print(f"[3] PASS: Enter {dt:.1f}s 进入（编辑器回显确认）")
        sys.exit(0)
    print(f"[3] HANG: Enter 后 {dt:.1f}s 无编辑器回显 —— SIGUSR1 激活 inspector 抓 CPU profile")
    pid = None
    for p in os.popen("pgrep -f 'dist/cli.js --no-session'").read().split():
        try:
            envf = open(f"/proc/{p}/environ", "rb").read()
            if f"127.0.0.1:{PORT}".encode() in envf:
                pid = p; break
        except OSError:
            pass
    print(f"    client pid = {pid}")
    if pid:
        os.system(f"kill -USR1 {pid}; sleep 1")
        out = subprocess.run(["node", os.path.join(HERE, "insp_profile.cjs"), "9229", "3000"],
                             capture_output=True, text=True, timeout=30)
        print(out.stdout or out.stderr)
    print("---- 屏幕尾部 ----")
    print(s.snapshot()[-400:])
    print(f"（进程保持存活：pid {pid}，可继续手动验尸）")
    time.sleep(600)  # 挂 10 分钟供验尸；驱动不杀客户端
    sys.exit(2)
finally:
    s.close()
