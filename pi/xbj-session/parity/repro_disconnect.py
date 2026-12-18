#!/usr/bin/env python3
"""复现 2026-12-18 14:30 的 takeover 断连崩溃：attach 中杀 broker，看客户端收尾。

用法：python3 repro_disconnect.py [--work /tmp/xbjs-repro]
产出：客户端可见输出 + 退出码。预期（bug 在场）：
    takeover: 与会话的连接已断开（会话被停止或 broker 退出）。
    Error: pi 以退出码 1 退出 ...（Node fatal dump，栈指向 takeover.mjs:94）
"""
import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
from driver import PtySession, base_env, run, wait_port_file  # noqa: E402
from run_parity import prepare, PIBG  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--work", default="/tmp/xbjs-repro")
    args = ap.parse_args()

    work = os.path.realpath(args.work)
    if os.path.exists(work):
        shutil.rmtree(work)
    os.makedirs(work, exist_ok=True)

    ready = os.path.join(work, "provider-ready.json")
    with open(ready, "wb") as f:
        proc = subprocess.Popen(
            [sys.executable, os.path.join(HERE, "fake_provider.py"), "0"],
            stdout=f, stderr=subprocess.DEVNULL, start_new_session=True,
        )
    try:
        port = wait_port_file(proc, ready)
        print(f"[fake provider] 127.0.0.1:{port}")
        agent, broker, wd, logs = prepare(work, port)
        env = base_env(agent, broker)
        name = "repro"

        r = run([PIBG, "new", "--brief", "--name", name, "--cwd", wd, "--", "你好"],
                env=env, cwd=wd, check=False)
        print("[pibg new]", r.returncode, r.stdout.strip()[:80], r.stderr.strip()[:80])
        assert r.returncode == 0

        s = PtySession([PIBG, "attach", name], cwd=wd, env=env, name="repro-attach",
                       log_path=os.path.join(logs, "repro-attach.ansi"))
        try:
            if not s.wait_for("← agents", timeout=90):
                print("FAIL: attach TUI 未就绪")
                return 1
            if not s.wait_for("收到", timeout=60):
                print("FAIL: 首轮回复未见")
                return 1
            print("[attach] TUI 就绪 + 首轮完成，现在杀 broker ……")

            reg = json.load(open(os.path.join(broker, "registry.json")))
            e = next(x for x in reg if x.get("name") == name)
            pid = e.get("brokerPid")
            print(f"[broker] pid={pid}，SIGTERM")
            os.kill(pid, signal.SIGTERM)

            # 看客户端输出与退出（自己 waitpid：exited() 会抢先回收拿不到码）
            saw_msg = s.wait_for("与会话的连接已断开", timeout=15)
            code = None
            exited = False
            deadline = time.time() + 15
            while time.time() < deadline:
                try:
                    rp, status = os.waitpid(s.pid, os.WNOHANG)
                    if rp == s.pid:
                        code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -os.WTERMSIG(status)
                        exited = True
                        break
                except ChildProcessError:
                    exited = True
                    break
                time.sleep(0.1)
            time.sleep(0.5)
            vis = s.snapshot()
            print(f"[result] 断连消息可见={saw_msg} 进程退出={exited} 退出码={code}")
            tail = vis[-1500:]
            print("---- 客户端尾部可见输出 ----")
            print(tail)
            print("---- 判定 ----")
            bad_dump = ("^" in tail and "pi 以退出码" in tail) or "Node.js v" in tail
            clean = saw_msg and exited and code == 1 and not bad_dump
            print(f"崩溃 dump（应为否）: {bad_dump}")
            print(f"总体: {'PASS（干净退出）' if clean else 'FAIL'}")
            return 0 if clean else 1
        finally:
            s.close()
    finally:
        os.killpg(proc.pid, signal.SIGTERM)
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)


if __name__ == "__main__":
    sys.exit(main())
