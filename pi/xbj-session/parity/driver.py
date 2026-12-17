#!/usr/bin/env python3
"""parity 驱动原语：pty 会话、键注入、可见文本断言。

设计参考 /tmp/xbjs-t6/drive.py（attach-cluster 的测试驱动同款模式），
差异：read_until 原语（等可见文本出现）+ 显式 winsize + 输出留档。

关键纪律：
- 剥掉本进程继承的托管会话身份（XBJ_SESSION_SESSION_ID 等）——本驱动
  跑在托管 pi 的 bash 里，不剥的话被测 wrapper / pibg 会误判「托管内」；
- pty winsize 显式 100x30（bash 工具无 tty，forkpty 拿不到合理尺寸，
  TUI 需要非零尺寸）；TERM=xterm-256color；
- 可见文本 = 剥 ANSI 转义后的全量输出（保留时间序，断言用子串/正则）。
"""
import errno
import fcntl
import json
import os
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time
import pty

ANSI_RE = re.compile(
    rb"\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])"
)

# 本进程是托管 pi 会话：剥身份，防被测端误判「已在托管内」
_STRIP_ENV = (
    "XBJ_SESSION",
    "XBJ_SESSION_FG",
    "XBJ_SESSION_SESSION_ID",
    "XBJ_SESSION_PARENT_SID",
    "XBJ_SESSION_DEPTH",
    "XBJ_SESSION_ATTACH_SOCKET",
    "XBJ_SESSION_ATTACH_SID",
    "ZPI_SESSION_ID",
    "PI_SESSION_ID",
    "PI_SESSION_FILE",
    "CLAUDECODE",
)


def base_env(agent_dir: str, broker_dir: str) -> dict:
    env = dict(os.environ)
    for k in _STRIP_ENV:
        env.pop(k, None)
    env.update(
        {
            "PI_CODING_AGENT_DIR": agent_dir,
            "XBJ_SESSION_BROKER_DIR": broker_dir,
            "PI_OFFLINE": "1",
            "TERM": "xterm-256color",
        }
    )
    return env


def strip_ansi(buf: bytes) -> str:
    return ANSI_RE.sub(b"", buf).decode("utf-8", errors="replace")


class PtySession:
    """一个被测进程 + 它的 pty。键注入 / 超时等待可见文本 / 收尾。"""

    def __init__(self, argv, cwd, env, name, log_path, cols=100, rows=30):
        self.name = name
        self.log_path = log_path
        self.buf = bytearray()
        self.deadline_scale = 1.0
        pid, fd = pty.fork()
        if pid == 0:
            try:
                os.chdir(cwd)
                os.execvpe(argv[0], argv, env)
            except Exception:
                os._exit(127)
        self.pid, self.fd = pid, fd
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        fl = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)
        self._start = time.time()
        self._log = open(log_path, "wb", 0)

    def _drain(self):
        while True:
            try:
                chunk = os.read(self.fd, 65536)
            except OSError as ex:
                if ex.errno == errno.EAGAIN:
                    return True  # 暂无数据，进程未证死
                return False  # EIO：子进程已退出
            if not chunk:
                return False
            self.buf.extend(chunk)
            self._log.write(chunk)

    def visible(self) -> str:
        return strip_ansi(bytes(self.buf))

    def snapshot(self) -> str:
        """drain + visible：读最新的全部可见文本（断言前先收数据）。"""
        self._drain()
        return strip_ansi(bytes(self.buf))

    def keys(self, data: bytes):
        self._drain()
        os.write(self.fd, data)

    def type_text(self, text: str):
        """逐字输入（模拟真实打字，给 TUI 渲染时间）+ 回车提交。"""
        for ch in text:
            self.keys(ch.encode())
            time.sleep(0.01)
        time.sleep(0.1)
        self.keys(b"\r")

    def wait_for(self, pattern, timeout=20.0, since=None) -> bool:
        """等可见文本匹配 pattern（str=子串；re.Pattern=搜索）。since=None 从头搜，
        传 time() 起点只搜该时刻之后新增的部分（等待第二轮相同文本时用）。"""
        if isinstance(pattern, str):
            pat = re.compile(re.escape(pattern))
        else:
            pat = pattern
        base_len = len(self.buf) if since is None else self._len_at_since
        deadline = time.time() + timeout
        while time.time() < deadline:
            alive = self._drain()
            text = strip_ansi(bytes(self.buf[base_len:] if since is not None else self.buf))
            if pat.search(text):
                return True
            if not alive:
                return False
            time.sleep(0.08)
        return False

    # since 实现：调用方先 mark()，之后 wait_for(..., since=mark) 只看新增
    def mark(self) -> int:
        self._drain()
        self._len_at_since = len(self.buf)
        return self._len_at_since

    def exited(self, timeout=0.0) -> bool:
        deadline = time.time() + timeout
        while True:
            try:
                rp, _ = os.waitpid(self.pid, os.WNOHANG)
                if rp == self.pid:
                    return True
            except ChildProcessError:
                return True
            if time.time() >= deadline:
                return False
            time.sleep(0.05)

    def close(self, kill=True):
        if kill and not self.exited(0):
            try:
                os.kill(self.pid, signal.SIGKILL)
            except OSError:
                pass
            try:
                os.waitpid(self.pid, 0)
            except OSError:
                pass
        try:
            os.close(self.fd)
        except OSError:
            pass
        self._log.close()

    def elapsed(self) -> float:
        return time.time() - self._start


def wait_port_file(proc, path, timeout=10.0) -> int:
    """等 fake_provider 的就绪行落盘（stdout 重定向到文件）。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if proc.poll() is not None:
            raise RuntimeError("fake_provider died at startup")
        try:
            with open(path) as f:
                return json.load(f)["port"]
        except Exception:
            time.sleep(0.1)
    raise RuntimeError("fake_provider readiness timeout")


def run(argv, env=None, cwd=None, timeout=60, check=True):
    """普通子进程跑法（pibg new / pibg stop 等非交互命令）。"""
    return subprocess.run(
        argv,
        env=env,
        cwd=cwd,
        timeout=timeout,
        capture_output=True,
        text=True,
        check=check,
    )
