#!/usr/bin/env python3
"""bg-broker — detached holder process for one headless pi background session.

Architecture (pi/docs/xbj-session-design.md, 施工第 1 步):

    bg_broker.py <sessionId> [--first-prompt TEXT] [--fg]
        │  spawns: pi --mode rpc --session-id <sid>   (no tty, long-lived)
        │  serves:  $XBJ_SESSION_BROKER_DIR/<sid>.sock (default ~/.pi/agent/xbj-session)
        │
        ├── client lines (JSONL) ──verbatim──> pi stdin
        └── pi stdout lines (JSONL) ──broadcast──> every connected client

The broker owns the pi child. When pi exits (or the broker gets
SIGTERM/SIGINT/SIGHUP), the registry entry flips to "stopped" and the socket
goes away; the pi session file survives, and `pibg send` respawns a broker
to wake the session (same --session-id → same session file).

Registry / config / logs all live under $XBJ_SESSION_BROKER_DIR (default
~/.pi/agent/xbj-session): registry.json, config.json, logs/<sid>.log. Set
XBJ_SESSION_BROKER_DIR to isolate tests.

The broker is spawned detached by its caller (`pibg new` / wake path) via
Popen(start_new_session=True) — setsid — so it survives the caller, its
zellij, its shell and CC/bash-tool process-tree cleanup. stdio go to the
log file / devnull: no tty anywhere.

Socket protocol: pure JSONL passthrough, framed exactly like pi RPC (one
JSON object per LF; see docs/rpc.md — no U+2028 splitting, clients must
buffer on LF). Clients correlate responses by the `id` they chose; the
broker neither parses nor rewrites commands. `--first-prompt` is delivered
as `{"id":"bg-first","type":"prompt",...}` right after spawn; wait for its
response to learn the prompt was accepted.
"""
from __future__ import annotations

import argparse
import contextlib
import fcntl
import json
import os
import select
import selectors
import shutil
import signal
import socket
import subprocess
import sys
import time
from typing import Any

HOME = os.path.expanduser("~")

# ---------------------------------------------------------------------------
# Broker dir / registry / config — shared with the pibg CLI (imports this
# module). Lifecycle semantics ported from zpi's index.ts (zpi deleted
# 2026-12-18; see git history) — watchdogTick / wakeAgent / zpi_close —
# fields reworked for sockets:
# paneId/tabId are gone; socket path, parentSid, brokerPid, clients are new.
# ---------------------------------------------------------------------------


def broker_dir() -> str:
    return os.environ.get("XBJ_SESSION_BROKER_DIR") or os.path.join(HOME, ".pi", "agent", "xbj-session")


def registry_path() -> str:
    return os.path.join(broker_dir(), "registry.json")


def config_path() -> str:
    return os.path.join(broker_dir(), "config.json")


DEFAULT_CONFIG: dict[str, Any] = {
    # idle stop + reconcile belong to the central coordinator pi-bgd (cron
    # keepalive; 施工第 4 步) — reconcile_registry() below is its core, and
    # `pibg list` runs it opportunistically so the registry self-heals even
    # before pi-bgd exists. Applies uniformly to every session (no keep-
    # exemption — 2026-12-16 修订 2：stopped 可唤醒已覆盖 keep 的诉求).
    "idleTimeoutMinutes": 60,
    "checkIntervalMinutes": 5,
    "maxDepth": 3,  # nesting guard, enforced by pibg new / the open_session tool
    "stoppedRetentionDays": 14,  # stopped entries stay wakeable this long, then retire
}


def load_config() -> dict[str, Any]:
    try:
        with open(config_path(), encoding="utf-8") as f:
            raw = json.load(f)
        return {**DEFAULT_CONFIG, **raw} if isinstance(raw, dict) else dict(DEFAULT_CONFIG)
    except OSError:
        return dict(DEFAULT_CONFIG)


def save_config(cfg: dict[str, Any]) -> None:
    os.makedirs(broker_dir(), exist_ok=True)
    _atomic_write(config_path(), json.dumps(cfg, ensure_ascii=False, indent="\t") + "\n")


def load_registry() -> list[dict[str, Any]]:
    try:
        with open(registry_path(), encoding="utf-8") as f:
            reg = json.load(f)
        return reg if isinstance(reg, list) else []
    except OSError:
        return []


# ---------------------------------------------------------------------------
# Registry write lock (施工第 4 步): registry.json updates are read-merge-write
# across processes (brokers flushing lastActivity/clients, pibg commands,
# pi-bgd reconcile). flock on a sidecar lock file serializes the merge part;
# loads for display stay lock-free (writes are tmp+rename atomic, a load always
# sees a consistent snapshot). Reentrant within one process (single-threaded
# callers; the depth guard makes accidental nesting a no-op instead of a
# self-deadlock).
# ---------------------------------------------------------------------------

_LOCK_DEPTH = 0


@contextlib.contextmanager
def registry_lock():
    global _LOCK_DEPTH
    if _LOCK_DEPTH > 0:
        _LOCK_DEPTH += 1
        try:
            yield
        finally:
            _LOCK_DEPTH -= 1
        return
    os.makedirs(broker_dir(), exist_ok=True)
    fh = open(os.path.join(broker_dir(), "registry.lock"), "a")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX)
        _LOCK_DEPTH = 1
        try:
            yield
        finally:
            _LOCK_DEPTH = 0
            fcntl.flock(fh, fcntl.LOCK_UN)
    finally:
        fh.close()


def _atomic_write(path: str, data: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(data)
    os.replace(tmp, path)


def save_registry(reg: list[dict[str, Any]]) -> None:
    _atomic_write(registry_path(), json.dumps(reg, ensure_ascii=False, indent="\t") + "\n")


def find_entry(reg: list[dict[str, Any]], target: str) -> dict[str, Any] | None:
    """zpi semantics: live entries win over stopped ones; closed are invisible.
    Match by exact sessionId, then exact name, then name prefix."""
    t = target.strip()
    live = [e for e in reg if not e.get("closedAt") and not e.get("stoppedAt")]
    stopped = [e for e in reg if not e.get("closedAt") and e.get("stoppedAt")]

    def f(ls: list[dict[str, Any]]) -> dict[str, Any] | None:
        return (
            next((e for e in ls if e.get("sessionId") == t), None)
            or next((e for e in ls if e.get("name") == t), None)
            or next((e for e in ls if str(e.get("name", "")).startswith(t)), None)
        )

    return f(live) or f(stopped)


def update_entry(session_id: str, **fields: Any) -> dict[str, Any] | None:
    """Read-merge-write one entry (value None deletes the key), so a broker's
    lastActivity flush doesn't clobber a concurrent pibg stop. The merge holds
    the registry lock (施工第 4 步) — cross-process read-merge-writes no longer
    race."""
    with registry_lock():
        reg = load_registry()
        e = next((x for x in reg if x.get("sessionId") == session_id), None)
        if e is None:
            return None
        for k, v in fields.items():
            if v is None:
                e.pop(k, None)
            else:
                e[k] = v
        save_registry(reg)
        return e


def append_entry(entry: dict[str, Any]) -> None:
    """Atomically append a new entry (cmd_new / wake path): lock, load, append,
    save — so a concurrent reconcile can't write a registry that misses the
    just-created session."""
    with registry_lock():
        reg = load_registry()
        reg.append(entry)
        save_registry(reg)


def revive_entry(session_id: str) -> dict[str, Any] | None:
    """Bring a retired (closedAt) entry back to wakeable: clear
    closedAt/closedReason, make sure it is marked stopped. `pibg stop` twice
    retires an entry; adopt/attach/continue/send on that sid must revive
    THAT entry instead of appending a duplicate — Broker.run() and
    update_entry() match by next(sessionId==sid) and would keep hitting the
    retired one, so a duplicate entry can never wake (scheduled jobs stop+retire
    on completion; --followup / pi attach must reopen them). Returns the
    revived entry, or None when no retired entry with that sid exists."""
    with registry_lock():
        reg = load_registry()
        e = next((x for x in reg if x.get("sessionId") == session_id and x.get("closedAt")), None)
        if e is None:
            return None
        e.pop("closedAt", None)
        e.pop("closedReason", None)
        if not e.get("stoppedAt"):
            e["stoppedAt"] = now_ms()
            e["stoppedReason"] = "revived from retirement"
        save_registry(reg)
        return e


def socket_path_for(session_id: str) -> str:
    return os.path.join(broker_dir(), f"{session_id}.sock")


def log_path_for(session_id: str) -> str:
    return os.path.join(broker_dir(), "logs", f"{session_id}.log")


def now_ms() -> int:
    return int(time.time() * 1000)


# Session-identity env vars that must NOT leak from the launcher (a CC bash
# tool, a foreground pi, zellij) into the hosted broker / its pi child:
# External scripts tell sessions apart by exactly these (CLAUDECODE/CLAUDE_*
# = "I'm inside Claude Code", ZELLIJ* = zellij panes, ZPI_*/PI_SESSION_ID/
# PI_SESSION_FILE = zpi-era session identity, XBJ_SESSION_FG = foreground
# wrapper marker) and a hosted pi inheriting them misidentifies itself
# (historical incident precedent). Config vars stay: PI_CODING_AGENT_DIR,
# XBJ_SESSION_BROKER_DIR, XBJ_SESSION_PI_BIN, PATH, HOME, …
#
# The launcher's proxy vars are stripped too: a CC shell exports
# HTTP(S)_PROXY=http://127.0.0.1:10010 with NO_PROXY=<internal-CIDR> — pi's
# undici does not parse CIDR no_proxy entries, so a hosted pi inheriting
# them would CONNECT its intra-net model-service requests (an internal endpoint)
# through the external proxy: connection errors at best, API keys and
# proprietary content through a foreign hop at worst. A hosted pi that
# needs the outside sets its proxy explicitly per host-network skill —
# "how to reach the internet" is the launcher's business, not a config
# var to inherit. no_proxy is stripped together with the proxies it
# qualifies (a bare no_proxy with no proxy vars is dead weight).
_ENV_STRIP_EXACT = frozenset(
    {
        "CLAUDECODE",
        "PI_SESSION_ID",
        "PI_SESSION_FILE",
        "XBJ_SESSION_FG",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "NO_PROXY",
        "no_proxy",
    }
)
_ENV_STRIP_PREFIXES = ("CLAUDE_", "ZELLIJ", "ZPI_")


def _broker_env() -> dict[str, str]:
    """Launcher env minus session-identity vars (see _ENV_STRIP_*). Applied
    both where the broker is spawned (spawn_broker) and where the broker
    spawns its pi (Broker.run) so a directly-started broker leaks nothing
    either."""
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in _ENV_STRIP_EXACT and not k.startswith(_ENV_STRIP_PREFIXES)
    }
    env["XBJ_SESSION_BROKER_DIR"] = broker_dir()  # propagate test isolation
    return env


def spawn_broker(entry: dict[str, Any], first_prompt: str | None = None) -> None:
    """Detached broker launch (setsid): survives the caller, its shell, its
    zellij and CC bash-tool cleanup. Broker reads its entry for cwd/name/
    model/sessionDir, so the entry must be saved (and stoppedAt cleared)
    before this call. The broker env is scrubbed of the launcher's
    session-identity vars (see _broker_env) — the hosted pi must not inherit
    CC's/zellij's/zpi's idea of who it is."""
    sid = entry["sessionId"]
    os.makedirs(os.path.join(broker_dir(), "logs"), exist_ok=True)
    pkg_dir = os.path.dirname(os.path.realpath(__file__))
    cmd = [sys.executable, os.path.join(pkg_dir, "bg_broker.py"), sid]
    if first_prompt:
        cmd += ["--first-prompt", first_prompt]
    env = _broker_env()
    log = open(log_path_for(sid), "ab", 0)
    try:
        subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            cwd=entry.get("cwd") or HOME,
            env=env,
            start_new_session=True,  # setsid: detach from caller's session/pgroup
            close_fds=True,
        )
    finally:
        log.close()


def socket_alive(sock_path: str) -> bool:
    """True when something is accepting connections on sock_path."""
    if not os.path.exists(sock_path):
        return False
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(1.0)
    try:
        s.connect(sock_path)
        return True
    except OSError:
        return False
    finally:
        s.close()


# ---------------------------------------------------------------------------
# Central-coordinator core (pi-bgd runs this on a cron-kept loop; pibg list
# runs it opportunistically too)
# ---------------------------------------------------------------------------


def probe_socket(path: str, timeout: float = 3.0) -> dict[str, Any] | None:
    """Liveness probe + state for one session socket: connect, get_state.
    None = unreachable (entry is effectively stopped)."""
    if not os.path.exists(path):
        return None
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(path)
    except OSError:
        s.close()
        return None
    try:
        s.sendall(b'{"id":"bg-probe","type":"get_state"}\n')
        buf = b""
        deadline = time.time() + timeout
        while time.time() < deadline:
            r, _, _ = select.select([s], [], [], max(0.1, deadline - time.time()))
            if not r:
                continue
            chunk = s.recv(65536)
            if not chunk:
                return None
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if obj.get("id") == "bg-probe" and obj.get("type") == "response":
                    return (obj.get("data") or {}) if obj.get("success") else None
        return None
    finally:
        s.close()


def broker_pid_is_ours(pid: int, sid: str) -> bool:
    """Guard against recycled pids before killpg: /proc/<pid>/cmdline must
    name bg_broker.py and our sid."""
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            argv = f.read().decode(errors="replace").split("\0")
    except OSError:
        return False
    return any("bg_broker.py" in a for a in argv) and sid in argv


def kill_broker_pid(pid: int, session_id: str) -> None:
    """SIGTERM the broker process group (broker + pi share the setsid group;
    pi's rpc SIGTERM = graceful shutdown) and wait for exit — SIGKILL after
    10s. The pid must already have been validated against /proc/<pid>/cmdline
    (callers go through kill_broker, or re-verify after reading it under the
    registry lock)."""
    if not (isinstance(pid, int) and pid > 1 and broker_pid_is_ours(pid, session_id)):
        return
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        return
    for _ in range(100):
        try:
            os.kill(pid, 0)
        except OSError:
            return
        time.sleep(0.1)
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass


def kill_broker(session_id: str) -> None:
    """Kill the broker of a session: read the pid from the registry fresh (the
    broker writes it at startup), guard against recycled pids, then
    kill_broker_pid."""
    reg = load_registry()
    e = next((x for x in reg if x.get("sessionId") == session_id), None)
    pid = (e or {}).get("brokerPid")
    kill_broker_pid(pid, session_id)  # type: ignore[arg-type]


def _unlink_quiet(path: str) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass


def _sweep_orphan_sockets(live_sids: set[str], actions: list[str] | None = None) -> None:
    """Remove socket files no live entry claims: leftovers of crashed brokers
    (SIGKILL'd before cleanup) or retired entries. Safe without the registry
    lock because cmd_new/wake always append the entry BEFORE spawning the
    broker — a socket younger than the grace period whose sid is missing from
    the snapshot can only belong to an entry created after our load, which by
    that invariant is already in live_sids… unless the entry was retired in
    between; the 60s mtime grace covers that too."""
    try:
        names = os.listdir(broker_dir())
    except OSError:
        return
    now = time.time()
    for name in names:
        if not name.endswith(".sock"):
            continue
        sid = name[: -len(".sock")]
        if sid in live_sids:
            continue
        path = os.path.join(broker_dir(), name)
        try:
            if now - os.path.getmtime(path) < 60:
                continue
        except OSError:
            continue
        _unlink_quiet(path)
        if actions is not None:
            actions.append(f"removed orphan socket {name}")


def reconcile_registry(cfg: dict[str, Any], idle_stop: bool = True, actions: list[str] | None = None) -> tuple[list[dict[str, Any]], bool]:
    """Central-coordinator core (pi-bgd; `pibg list` calls it too):
    reconcile registry <-> live processes.
      - stopped entries retire after stoppedRetentionDays (uniform — no
        keep- exemption, 2026-12-16 修订 2)
      - retired (closedAt) entries are PHYSICALLY DELETED from registry.json
        once their closedAt outlives stoppedRetentionDays (zpi's registry
        grew to 1.9MB by never deleting tombstones)
      - live entries whose socket is unreachable flip to stopped (wakeable)
      - with idle_stop: live entries idle > idleTimeoutMinutes with NO
        attached clients get stopped (wakeable); an attach client connected
        counts as "someone is watching" and keeps the session alive (施工第 4
        步：idle = 事件流静默 + 无 attach 客户端，两项都满足才停)
      - orphan socket files (no live entry claims them) are removed

    Two-phase so a reconcile never blocks brokers for more than a
    read-modify-write: probes (the slow part, up to 3s per socket) run
    lock-free; kills run lock-free (SIGTERM + wait for exit, the tested
    cmd_stop order); only the final flip+save holds the registry lock, with
    conditions re-verified against a fresh load so concurrent wakes/activity
    aren't clobbered.
    Returns (entries, changed). pi-bgd dying is fine: brokers hold their own
    pi children, and the next reconcile heals the registry."""

    def act(msg: str) -> None:
        if actions is not None:
            actions.append(msg)

    reg = load_registry()
    now = now_ms()
    retention_ms = int(cfg.get("stoppedRetentionDays", 14)) * 86_400_000
    idle_ms = int(cfg.get("idleTimeoutMinutes", 60)) * 60_000
    # ---- pass 1 (lock-free): probe every live-marked entry FIRST, then load
    # the registry again and decide from that post-probe snapshot. Each probe
    # is itself a socket client — the broker transiently writes clients=1/0
    # around it — so deciding from a pre-probe load would read our own
    # transient in pass 2a's re-verification. The 0.5s settle covers the
    # brokers' accept/drop registry writes (EOF wakes their select loop
    # immediately). ----
    targets: dict[str, dict[str, Any] | None] = {}
    for e in reg:
        if e.get("closedAt") or e.get("stoppedAt"):
            continue
        sid = e["sessionId"]
        targets[sid] = probe_socket(e.get("socket") or socket_path_for(sid))
    if targets:
        time.sleep(0.5)
    reg = load_registry()
    now = now_ms()
    live_sids: set[str] = set()
    to_retire: list[str] = []
    to_stop: list[tuple[str, str]] = []  # (sid, reason) — dead socket or idle
    to_delete: list[str] = []  # retired long enough — drop from registry.json
    for e in reg:
        if e.get("closedAt"):
            if now - e.get("closedAt", 0) > retention_ms:
                to_delete.append(e["sessionId"])
            continue
        sid = e["sessionId"]
        if e.get("stoppedAt"):
            if now - e["stoppedAt"] > retention_ms:
                to_retire.append(sid)
            continue
        live_sids.add(sid)
        if sid not in targets:
            continue  # spawned/woken while we were probing — too fresh to judge
        state = targets[sid]
        if state is None:
            to_stop.append((sid, "broker unreachable (socket dead)"))
        elif (
            idle_stop
            and not e.get("clients")
            and now - e.get("lastActivity", e.get("spawnedAt", now)) > idle_ms
        ):
            to_stop.append((sid, f"idle > {cfg.get('idleTimeoutMinutes', 60)}m, no clients (stopped, wakeable)"))

    _sweep_orphan_sockets(live_sids, actions)

    if not to_retire and not to_stop and not to_delete:
        return reg, False

    # ---- pass 2a (lock-free): re-verify each candidate against fresh state,
    # THEN kill its broker process group. Verifying before the kill matters:
    # a wake respawns a live socket (must not kill the new broker), an attach
    # client or fresh activity since the snapshot must spare the session —
    # and post-kill re-verification is worthless because the dying broker's
    # own cleanup flush refreshes lastActivity as a death artifact.
    # kill_broker waits for full exit (the broker unlinks its socket before
    # exiting), so a respawn after it can't hit the double-spawn guard on a
    # stale socket file.
    fresh = load_registry()
    by_fresh = {e.get("sessionId"): e for e in fresh}
    now = now_ms()
    confirmed: list[tuple[str, str]] = []
    for sid, reason in to_stop:
        e = by_fresh.get(sid)
        if e is None or e.get("closedAt") or e.get("stoppedAt"):
            continue  # retired / stopped by someone else meanwhile
        path = e.get("socket") or socket_path_for(sid)
        if reason.startswith("idle"):
            # idle candidates have live brokers by definition — only activity
            # / attach-clients since the snapshot can spare them
            if e.get("clients") or now - e.get("lastActivity", e.get("spawnedAt", now)) <= idle_ms:
                continue
        elif socket_alive(path):
            # dead-socket candidate: a live socket now means it woke — must
            # not kill the new broker
            continue
        confirmed.append((sid, reason))
    for sid, _reason in confirmed:
        kill_broker(sid)

    # ---- pass 2b (registry lock): flip + retire against a fresh load ----
    changed = False
    with registry_lock():
        reg = load_registry()
        now = now_ms()
        by_sid = {e.get("sessionId"): e for e in reg}
        for sid in to_retire:
            e = by_sid.get(sid)
            if e is None or e.get("closedAt") or not e.get("stoppedAt"):
                continue
            if now - e.get("stoppedAt", now) <= retention_ms:
                continue
            e["closedAt"] = now
            e["closedReason"] = f"stopped > {cfg.get('stoppedRetentionDays', 14)}d (retired)"
            changed = True
            act(f"retired {e.get('name')} ({sid}): stopped > {cfg.get('stoppedRetentionDays', 14)}d")
        for sid, reason in confirmed:
            e = by_sid.get(sid)
            if e is None or e.get("closedAt"):
                continue
            path = e.get("socket") or socket_path_for(sid)
            if socket_alive(path):
                continue  # woke between the kill and this flip
            # The SIGTERMed broker flips its own entry during cleanup (generic
            # "stopped (broker got …)" reason) before kill_broker returns; a
            # specific reason from whoever ordered the stop (pibg stop / this
            # reconcile) wins. Anything more specific than the generic text
            # means someone else stopped it first — leave theirs.
            prior = str(e.get("stoppedReason") or "")
            if e.get("stoppedAt") and prior and not prior.startswith("stopped (broker got"):
                continue
            _unlink_quiet(path)
            if not e.get("stoppedAt"):
                e["stoppedAt"] = now
            e["stoppedReason"] = reason
            e.pop("brokerPid", None)
            e.pop("clients", None)
            changed = True
            act(f"stopped {e.get('name')} ({sid}): {reason}")
        # physically drop retired entries whose closedAt outlived the
        # retention window; re-verified against this fresh load so a
        # concurrent revive_entry (which clears closedAt under the same lock)
        # can't be deleted out from under it
        if to_delete:
            kept: list[dict[str, Any]] = []
            for e in reg:
                if e.get("closedAt") and now - e.get("closedAt", 0) > retention_ms:
                    changed = True
                    act(f"deleted {e.get('name')} ({e.get('sessionId')}): closed > {cfg.get('stoppedRetentionDays', 14)}d")
                    continue
                kept.append(e)
            reg = kept
        if changed:
            save_registry(reg)
    return reg, changed


# ---------------------------------------------------------------------------
# Broker
# ---------------------------------------------------------------------------

FIRST_PROMPT_ID = "bg-first"
CLIENT_OUT_CAP = 10 * 1024 * 1024  # a client this far behind is dead/buggy


class Client:
    __slots__ = ("conn", "inbuf", "out")

    def __init__(self, conn: socket.socket):
        self.conn = conn
        self.inbuf = b""  # incoming line assembly
        self.out = bytearray()  # undelivered broadcast backlog


class Broker:
    def __init__(self, sid: str, first_prompt: str | None, fg: bool):
        self.sid = sid
        self.first_prompt = first_prompt
        self.fg = fg
        self.entry: dict[str, Any] | None = None
        self.sock_path = socket_path_for(sid)
        self.proc: subprocess.Popen | None = None
        self.sel: selectors.BaseSelector | None = None
        self.srv: socket.socket | None = None
        self.clients: dict[socket.socket, Client] = {}
        self.pi_in = bytearray()  # pending writes to pi stdin
        self.pi_out_buf = b""  # pi stdout line assembly
        self.pi_in_registered = False
        self.stop_requested = False
        self.exit_reason = ""
        self.first_prompt_pending = bool(first_prompt)
        self.last_activity = 0
        self.activity_dirty = False
        self.last_flush = 0.0
        # xbj_reload（attach 客户端 /reload 的后端）：优雅杀 pi 后同 sid 原地
        # 换新进程。restarting = 已发 SIGTERM、等旧进程退出的窗口；期间到达的
        # waiters 是并发请求（换新完成后一并回答）。见 handle_reload_request。
        self.restarting = False
        self.restart_deadline = 0.0
        self.reload_waiters: list[tuple[str, socket.socket]] = []

    def log(self, msg: str) -> None:
        line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] bg-broker[{self.sid}] {msg}"
        print(line, file=sys.stderr, flush=True)

    # -- setup ---------------------------------------------------------------

    def _spawn_pi(self) -> bool:
        """拉起 pi 子进程（argv/env/cwd 来自 self.entry，run() 首次与
        _complete_restart 换新共用；失败返回 False，调用方决定停机路径）。"""
        if self.fg:
            err = None
            child_stderr = subprocess.STDOUT
        else:
            err = open(log_path_for(self.sid), "ab", 0)
            child_stderr = err
        try:
            self.log(f"spawning: {' '.join(self.pi_cmd)} (cwd {self.pi_cwd})")
            # bufsize=0: raw FileIO pipes, so nonblocking read(size)/write()
            # work for the selectors loop
            self.proc = subprocess.Popen(
                self.pi_cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=child_stderr,
                cwd=self.pi_cwd,
                env=self.pi_env,
                bufsize=0,
            )
        except OSError as ex:
            self.log(f"spawn failed: {ex}")
            self.proc = None
            return False
        finally:
            if err is not None:
                err.close()
        assert self.proc.stdin is not None and self.proc.stdout is not None
        os.set_blocking(self.proc.stdin.fileno(), False)
        os.set_blocking(self.proc.stdout.fileno(), False)
        return True

    def run(self) -> int:
        reg = load_registry()
        e = next((x for x in reg if x.get("sessionId") == self.sid), None)
        if e is None:
            print(f"bg-broker: no registry entry for {self.sid}", file=sys.stderr)
            return 2
        if e.get("closedAt"):
            print(f"bg-broker: entry for {self.sid} is retired (closedAt)", file=sys.stderr)
            return 2
        self.entry = e

        # double-spawn guard: a live socket means another broker owns this sid
        if socket_alive(self.sock_path):
            print(f"bg-broker: {self.sock_path} already served by another broker", file=sys.stderr)
            return 3
        try:
            os.unlink(self.sock_path)
        except OSError:
            pass
        os.makedirs(broker_dir(), exist_ok=True)

        pi_bin = os.environ.get("XBJ_SESSION_PI_BIN")
        if not pi_bin:
            for cand in (
                os.path.join(HOME, ".local", "bin", "pi"),
                "/usr/local/bin/pi",
            ):
                if os.path.exists(cand) and os.access(cand, os.X_OK):
                    pi_bin = cand
                    break
            else:
                pi_bin = shutil.which("pi") or os.path.join(HOME, ".local", "bin", "pi")
        # --session-id <sid>（默认；桶内可按 id 找到）或 --session <path>
        # （pi --session <路径> 收编的会话：文件可能不在任何桶里，只能按路径开）
        if e.get("sessionPath"):
            self.pi_cmd = [pi_bin, "--mode", "rpc", "--session", str(e["sessionPath"])]
        else:
            self.pi_cmd = [pi_bin, "--mode", "rpc", "--session-id", self.sid]
        if e.get("name"):
            self.pi_cmd += ["-n", str(e["name"])]
        if e.get("model"):
            self.pi_cmd += ["--model", str(e["model"])]
        if e.get("sessionDir"):
            self.pi_cmd += ["--session-dir", str(e["sessionDir"])]
        if e.get("piArgs"):
            # 第 6 步：组合形状的透传 flag（--model/-e/--thinking/未知长
            # flag…），仅本次 spawn 有效（ensure_hosted / cmd_new 在 socket
            # 就绪后即从 entry 清掉，非粘滞）。--api-key 已在 pibg 侧拦下，
            # 不会经这里落到日志的 argv 回显里。
            self.pi_cmd += [str(x) for x in e["piArgs"]]
        env = _broker_env()  # scrub launcher's session identity even for a directly-started broker
        env.update(
            {
                "XBJ_SESSION": "0",  # pi wrapper: plain foreground pi, never re-host
                "XBJ_SESSION_SESSION_ID": self.sid,
                "XBJ_SESSION_PARENT_SID": str(e.get("parentSid") or ""),
                "XBJ_SESSION_DEPTH": str(e.get("depth") or 0),
                "XBJ_SESSION_BROKER_DIR": broker_dir(),
            }
        )
        if not e.get("parentSid"):
            env.pop("XBJ_SESSION_PARENT_SID", None)
        self.pi_env = env
        cwd = e.get("cwd") or HOME
        if not os.path.isdir(cwd):
            self.log(f"cwd missing: {cwd}, falling back to HOME")
            cwd = HOME
        self.pi_cwd = cwd

        if not self._spawn_pi():
            update_entry(self.sid, stoppedAt=now_ms(), stoppedReason="broker spawn failed", brokerPid=None)
            return 4

        self.srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.srv.bind(self.sock_path)
        os.chmod(self.sock_path, 0o600)
        self.srv.listen(8)
        self.srv.setblocking(False)

        update_entry(
            self.sid,
            brokerPid=os.getpid(),
            socket=self.sock_path,
            stoppedAt=None,
            stoppedReason=None,
            lastActivity=now_ms(),
            clients=0,
        )
        self.log(f"broker pid {os.getpid()}, socket {self.sock_path}")

        if self.first_prompt:
            self.queue_pi_line(
                (json.dumps({"id": FIRST_PROMPT_ID, "type": "prompt", "message": self.first_prompt}) + "\n").encode()
            )

        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(sig, self._on_signal)

        try:
            self.loop()
        finally:
            self.cleanup()
        return 0

    def _on_signal(self, signum: int, _frame: Any) -> None:
        self.log(f"signal {signum}, stopping")
        self.stop_requested = True
        if not self.exit_reason:
            self.exit_reason = f"stopped (broker got {signal.Signals(signum).name})"

    # -- selectors loop --------------------------------------------------------

    def loop(self) -> None:
        sel = selectors.DefaultSelector()
        self.sel = sel
        sel.register(self.proc.stdout, selectors.EVENT_READ, "piout")
        sel.register(self.srv, selectors.EVENT_READ, "srv")
        while True:
            if self.stop_requested:
                break
            rc = self.proc.poll()
            if rc is not None:
                if self.restarting:
                    # xbj_reload：旧 pi 已退，原地换新（socket/registry/客户端
                    # 连接全部保活）；换新失败会置 stop_requested，下一轮走停机
                    self._complete_restart(rc)
                    continue
                self.exit_reason = self.exit_reason or f"pi exited (code {rc})"
                self.log(self.exit_reason)
                break
            if self.restarting and time.monotonic() > self.restart_deadline:
                # SIGTERM 后迟迟不退（挂死的 bash 子进程等）：升级 SIGKILL，
                # 下一轮 poll 分支完成换新。/reload 按约定只在空闲时发生，
                # 会话文件是逐条落盘的，KILL 不丢已写入的轮次
                self.log("pi did not exit after SIGTERM within 10s, killing")
                try:
                    self.proc.kill()
                except OSError:
                    pass
            events = sel.select(timeout=1.0)
            for key, mask in events:
                if key.data == "piout":
                    if not self.read_pi():
                        if self.restarting:
                            # 旧 pi 的 stdout EOF 是 reload 路径的预期现象：先
                            # 注销 fd 防 select 忙轮询；换新在循环顶部的 poll
                            # 分支完成
                            try:
                                sel.unregister(self.proc.stdout)
                            except (KeyError, ValueError):
                                pass
                        else:
                            rc = self.proc.wait()
                            self.exit_reason = self.exit_reason or f"pi exited (code {rc})"
                            self.log(self.exit_reason)
                            return
                elif key.data == "srv":
                    self.accept_client()
                elif key.data == "piin":
                    self.flush_pi_in()
                else:
                    if mask & selectors.EVENT_WRITE:
                        self.flush_client_writes(key.fileobj)
                    if mask & selectors.EVENT_READ:
                        self.read_client(key.fileobj)
            self.maybe_flush_activity()

    def maybe_flush_activity(self) -> None:
        if not self.activity_dirty:
            return
        if time.time() - self.last_flush < 5.0:
            return
        update_entry(self.sid, lastActivity=self.last_activity)
        self.activity_dirty = False
        self.last_flush = time.time()

    # -- pi side ---------------------------------------------------------------

    def read_pi(self) -> bool:
        """Read a chunk from pi stdout, broadcast complete lines. False = EOF.
        Activity semantics（事件流静默）：RPC response 行（探活 / 查询应答）
        不刷新 lastActivity，只事件行刷新——否则 pi-bgd / pibg list 的周期
        探活会把每个会话永久标成活跃，idle 停止永不触发。两种线格式都匹配
        （真 pi 是 JSON.stringify 紧凑式，测试 fake-pi 是 json.dumps 带空格）。"""
        if self.proc is None:
            return False  # 换新窗口：fd 已注销，不应到达
        try:
            chunk = self.proc.stdout.read(65536)
        except BlockingIOError:
            return True
        except OSError:
            return False
        if chunk == b"":
            return False
        if chunk:
            self.pi_out_buf += chunk
            while True:
                nl = self.pi_out_buf.find(b"\n")
                if nl < 0:
                    break
                line = self.pi_out_buf[: nl + 1]
                self.pi_out_buf = self.pi_out_buf[nl + 1 :]
                if b'"type":"response"' not in line and b'"type": "response"' not in line:
                    self.touch_activity()
                self.note_first_prompt_ack(line)
                self.broadcast(line)
        return True

    def note_first_prompt_ack(self, line: bytes) -> None:
        """The bg-first response usually races ahead of any client connect
        (pi answers within ~1s, pibg connects later) — the broadcast would be
        lost. Record the ack in the registry so clients can poll for it."""
        if not self.first_prompt_pending or FIRST_PROMPT_ID.encode() not in line:
            return
        try:
            obj = json.loads(line)
        except ValueError:
            return
        if obj.get("id") != FIRST_PROMPT_ID or obj.get("type") != "response":
            return
        data = obj.get("data") or {}
        update_entry(
            self.sid,
            firstPromptAck={
                "success": bool(obj.get("success")),
                "disposition": data.get("disposition"),
                "error": obj.get("error"),
                "at": now_ms(),
            },
        )
        self.first_prompt_pending = False

    def touch_activity(self) -> None:
        self.last_activity = now_ms()
        self.activity_dirty = True

    def queue_pi_line(self, data: bytes) -> None:
        if self.proc is None:
            return  # 换新窗口（xbj_reload）：没有活的 pi 可写，丢弃——reload 按约定发生在空闲
        self.pi_in += data
        self.flush_pi_in()

    def flush_pi_in(self) -> None:
        if not self.pi_in:
            return
        if self.proc is None:
            self.pi_in.clear()  # 同上：换新窗口的残余行
            return
        try:
            n = self.proc.stdin.write(bytes(self.pi_in))
            if n:
                del self.pi_in[:n]
        except BlockingIOError:
            pass
        except (BrokenPipeError, OSError):
            # pi is dying; let the poll/EOF path handle it
            self.pi_in.clear()
        if self.pi_in and not self.pi_in_registered:
            self.sel.register(self.proc.stdin, selectors.EVENT_WRITE, "piin")
            self.pi_in_registered = True
        elif not self.pi_in and self.pi_in_registered:
            self.sel.unregister(self.proc.stdin)
            self.pi_in_registered = False

    # -- xbj_reload（/reload 的后端：原地重启 pi） ------------------------------

    def handle_session_sync(self, obj: dict[str, Any]) -> None:
        """xbj_session_sync：attach 客户端上报宿主当前会话（/new、switch、
        fork、/name、attach 自愈时发；fire-and-forget，不转发给 pi）。
        registry.currentSessionId 是 pibg ensure_hosted 的双开防线：pi -c /
        --session 收编不在册的会话文件前，先按它找活宿主——否则 /new 切走
        后 pi -c 会把新会话收编成第二个宿主，双进程写同一文件（2026-12-18
        用户实测踩坑）。name 一并同步：/name 改的是会话文件，登记表名跟走
        （pibg rename 对活会话也经 set_session_name 落文件，两边不打架）。"""
        sid = str(obj.get("sid") or "").strip()
        if not sid:
            return
        name = str(obj.get("name") or "").strip()
        fields: dict[str, Any] = {"currentSessionId": sid}
        if name:
            fields["name"] = name[:32]
        update_entry(self.sid, **fields)
        self.log(f"session sync: host now on {sid}{f' (name {name[:32]})' if name else ''}")

    def handle_reload_request(self, obj: dict[str, Any], conn: socket.socket) -> None:
        """xbj_reload：优雅杀掉 pi 子进程后同 sid 原地换新——新 pi 从会话文件
        全量重载，扩展 / skills / prompts / 上下文文件全部新读（原生 /reload
        的托管等价物；pi 的 RPC 协议没有 reload 命令，这是 broker 自有线路
        命令，不转发给 pi）。请求行带 id 时，换新完成后按 RPC 响应形状回答
        该连接；其余客户端广播 xbj_pi_restarted 标记行（attach 客户端据此
        resync）。要求会话空闲（attach 客户端已按原生语义检查 isStreaming /
        isCompacting；broker 是纯管道不辩流式态，这里不再拦）。"""
        rid = obj.get("id")
        if self.restarting:
            # 已有换新在进行：并入 waiters（完成时一并应答，双请求都成功）
            if rid is not None:
                self.reload_waiters.append((str(rid), conn))
            return
        if self.proc is None or self.proc.poll() is not None:
            if rid is not None:
                self._respond(conn, str(rid), ok=False, error="pi process already gone")
            return
        self.restarting = True
        self.restart_deadline = time.monotonic() + 10.0
        if rid is not None:
            self.reload_waiters.append((str(rid), conn))
        self.log("xbj_reload: restarting pi in place (session file preserved)")
        # 丢掉还没写进旧 pi 的行（reload 按约定发生在空闲，正常为空）
        self.pi_in.clear()
        if self.pi_in_registered:
            try:
                self.sel.unregister(self.proc.stdin)
            except (KeyError, ValueError):
                pass
            self.pi_in_registered = False
        try:
            self.proc.terminate()  # SIGTERM = pi rpc 优雅退出（会话文件安全）
        except OSError:
            pass

    def _complete_restart(self, old_rc: int) -> None:
        """旧 pi 已退（loop 顶部的 poll 分支调）：清理旧管道，同 argv/env/cwd
        拉新进程并重注册 selector；回答所有 waiters。失败 → 停机路径（cleanup
        会把 registry 翻成 stopped，可唤醒）。"""
        old = self.proc
        self.proc = None
        try:
            self.sel.unregister(old.stdout)
        except (KeyError, ValueError):
            pass
        try:
            old.stdin.close()
        except OSError:
            pass
        try:
            old.stdout.close()
        except OSError:
            pass
        try:
            old.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
        self.pi_out_buf = b""
        self.pi_in.clear()
        self.restarting = False
        waiters, self.reload_waiters = self.reload_waiters, []
        if not self._spawn_pi():
            self.exit_reason = "pi respawn failed after xbj_reload"
            self.stop_requested = True
            for rid, conn in waiters:
                self._respond(conn, rid, ok=False, error="pi respawn failed")
            return
        self.sel.register(self.proc.stdout, selectors.EVENT_READ, "piout")
        update_entry(self.sid, lastActivity=now_ms())
        self.log(f"pi restarted after xbj_reload (old exit code {old_rc})")
        # 标记行广播给全部客户端（含请求者）：他端 attach 客户端据此整体 resync
        self.broadcast((json.dumps({"type": "xbj_pi_restarted", "sid": self.sid}) + "\n").encode())
        for rid, conn in waiters:
            self._respond(conn, rid, ok=True, data={"restarted": True})

    def _respond(self, conn: socket.socket, rid: str, *, ok: bool, data: dict[str, Any] | None = None, error: str | None = None) -> None:
        """按 pi RPC 的响应线形状回答单条线路命令（xbj_reload 用）。"""
        obj: dict[str, Any] = {"id": rid, "type": "response", "success": ok}
        if data is not None:
            obj["data"] = data
        if error is not None:
            obj["error"] = error
        self._client_send(conn, (json.dumps(obj) + "\n").encode())

    # -- client side -----------------------------------------------------------

    def accept_client(self) -> None:
        try:
            conn, _ = self.srv.accept()
        except (BlockingIOError, OSError):
            return
        conn.setblocking(False)
        self.clients[conn] = Client(conn)
        self.sel.register(conn, selectors.EVENT_READ, conn)
        update_entry(self.sid, clients=len(self.clients))
        self.log(f"client connected ({len(self.clients)} now)")

    def drop_client(self, conn: socket.socket, why: str = "") -> None:
        c = self.clients.pop(conn, None)
        if c is None:
            return
        try:
            self.sel.unregister(conn)
        except (KeyError, ValueError):
            pass
        try:
            conn.close()
        except OSError:
            pass
        update_entry(self.sid, clients=len(self.clients))
        self.log(f"client dropped{f' ({why})' if why else ''} ({len(self.clients)} left)")

    def read_client(self, conn: socket.socket) -> bool:
        """Read client bytes; each complete line is forwarded verbatim to pi
        stdin（命令直通）. False = client gone. 例外：broker 自有线路命令
        xbj_reload（attach 客户端 /reload 的后端）不转发给 pi。"""
        c = self.clients.get(conn)
        if c is None:
            return False
        try:
            chunk = conn.recv(65536)
        except BlockingIOError:
            return True
        except (ConnectionResetError, OSError):
            self.drop_client(conn, "error")
            return False
        if chunk == b"":
            self.drop_client(conn, "eof")
            return False
        if chunk:
            c.inbuf += chunk
            while True:
                nl = c.inbuf.find(b"\n")
                if nl < 0:
                    break
                line = c.inbuf[: nl + 1]
                c.inbuf = c.inbuf[nl + 1 :]
                if not line.strip():
                    continue
                if b'"xbj_reload"' in line:
                    try:
                        obj = json.loads(line)
                    except ValueError:
                        obj = None
                    if isinstance(obj, dict) and obj.get("type") == "xbj_reload":
                        self.handle_reload_request(obj, conn)
                        continue
                if b'"xbj_session_sync"' in line:
                    try:
                        obj = json.loads(line)
                    except ValueError:
                        obj = None
                    if isinstance(obj, dict) and obj.get("type") == "xbj_session_sync":
                        self.handle_session_sync(obj)
                        continue
                self.queue_pi_line(line)
        return True

    def broadcast(self, line: bytes) -> None:
        for conn in list(self.clients):
            self._client_send(conn, line)

    def _client_send(self, conn: socket.socket, line: bytes) -> None:
        """向单个客户端投递一行（广播与定向响应共用；背压写不进就排队）。
        背压语义（2026-12-18 根因修复）：非阻塞 send 的 BlockingIOError
        = 对端读得慢、内核发送缓冲满——这是**正常背压**，排队等
        EVENT_WRITE 决不能 drop。旧代码把它当死连接 drop（drop 关闭
        conn，客户端看到 FIN 断连）：六次「与会话的连接已断开」全是它
        （流式大消息时 TUI 渲染慢 / attach 初始拉取 1MB 历史时客户端
        还在 boot，缓冲一满就被杀）。真正的死连接 = send 的
        BrokenPipe/Reset/OSError，照旧 drop。"""
        c = self.clients.get(conn)
        if c is None:
            return
        try:
            if c.out:
                c.out += line
            else:
                try:
                    n = conn.send(line)
                    if n < len(line):
                        c.out += line[n:]
                except BlockingIOError:
                    c.out += line  # 缓冲满：排队（EVENT_WRITE 冲刷）
            if len(c.out) > CLIENT_OUT_CAP:
                self.drop_client(conn, "backlog overflow")
                return
            self.reregister_client(conn)
        except (BrokenPipeError, ConnectionResetError, OSError):
            self.drop_client(conn, "send error")

    def reregister_client(self, conn: socket.socket) -> None:
        c = self.clients.get(conn)
        if c is None:
            return
        mask = selectors.EVENT_READ | (selectors.EVENT_WRITE if c.out else 0)
        try:
            self.sel.modify(conn, mask, conn)
        except (KeyError, ValueError):
            pass

    def flush_client_writes(self, conn: socket.socket) -> None:
        c = self.clients.get(conn)
        if c is None or not c.out:
            return
        try:
            n = conn.send(bytes(c.out))
            if n:
                del c.out[:n]
        except BlockingIOError:
            return  # 缓冲仍满（select 假唤醒等）：等下轮 EVENT_WRITE，不 drop
        except (BrokenPipeError, ConnectionResetError, OSError):
            self.drop_client(conn, "send error")
            return
        if not c.out:
            self.reregister_client(conn)

    # -- teardown ----------------------------------------------------------------

    def cleanup(self) -> None:
        reason = self.exit_reason or "stopped (unknown reason)"
        # terminate pi: SIGTERM = pi rpc graceful shutdown (session file safe)
        if self.proc is not None and self.proc.poll() is None:
            try:
                self.proc.terminate()
            except OSError:
                pass
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.log("pi did not exit in 10s, killing")
                try:
                    self.proc.kill()
                    self.proc.wait(timeout=5)
                except (OSError, subprocess.TimeoutExpired):
                    pass
        for conn in list(self.clients):
            self.drop_client(conn, "broker shutdown")
        if self.sel is not None:
            self.sel.close()
        if self.srv is not None:
            try:
                self.srv.close()
            except OSError:
                pass
        try:
            os.unlink(self.sock_path)
        except OSError:
            pass
        update_entry(
            self.sid,
            stoppedAt=now_ms(),
            stoppedReason=reason,
            brokerPid=None,
            clients=None,
            lastActivity=self.last_activity or now_ms(),
            currentSessionId=None,  # 宿主已死：双开防线标记随停清除
        )
        self.log(f"broker exit: {reason}")


def main() -> int:
    ap = argparse.ArgumentParser(description="bg-broker: hold one pi --mode rpc session behind a unix socket")
    ap.add_argument("sessionId", help="pi session id (= registry key); the entry must already exist")
    ap.add_argument("--first-prompt", help="deliver this as the first RPC prompt (id bg-first) once spawned")
    ap.add_argument("--fg", action="store_true", help="foreground debug: pi stderr to broker stdout")
    args = ap.parse_args()
    broker = Broker(args.sessionId, args.first_prompt, args.fg)
    try:
        return broker.run()
    except Exception as ex:  # noqa: BLE001 — crash must never leave a live-marked entry
        import traceback

        traceback.print_exc()
        try:
            update_entry(args.sessionId, stoppedAt=now_ms(), stoppedReason=f"broker crashed: {ex}", brokerPid=None)
        except OSError:
            pass
        return 1


if __name__ == "__main__":
    sys.exit(main())
