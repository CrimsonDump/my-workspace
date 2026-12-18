#!/usr/bin/env python3
"""zcc — give every new or revived Claude Code background session its own zellij pane.

Claude Code counterpart of zpi's auto-pane behaviour (zpi deleted 2026-12-18;
see git history):

  * A singleton watcher (`zcc.py watch`, kept alive by a once-a-minute cron
    line; a flock makes extra copies exit at once) polls ~/.claude/jobs/ for
    new background jobs, and the daemon roster for jobs whose live worker
    process is new (`claude respawn`, a stopped session started again), and
    opens a pane running `claude attach <job>` in the configured zellij
    session.  Workers already running when the watcher starts are the
    baseline and are not revisited.
  * Tab packing: the first tab (by position) holding fewer than
    maxPanesPerTab terminal panes gets the pane; when every tab is full a new
    tab is created.  Every terminal pane in the tab counts — tiled and
    floating, whoever opened it (the user, zpi, zcc …); only plugin panes and
    suppressed ones don't.  Same rule as zpi.  A tab with a fullscreen pane
    counts as full.
  * Skipped: jobs created from an interactive agents view (roster
    dispatch.source "spare" — the user is already looking at it), and jobs
    some pane already shows (a `claude attach` client or a pane whose title
    carries the session name).
  * `zcc.py close [job]` closes the panes showing a job (its `claude attach`
    panes, agents views on it) and leaves the session running; the job is
    remembered so a later wake-up does not bring a pane back, until
    `zcc.py open <job>`.
  * Idle reaping: only panes zcc opened are reaped, after idleTimeoutMinutes
    without activity (session status not idle, or a client viewing the pane).
    Names starting with keepPrefix are exempt.  Closing the pane only
    detaches the viewer; the session itself is left to Claude Code (its own
    supervisor stops unattached idle sessions; `claude attach` brings them
    back).
  * Title healing (`healTitles`, independent of `enabled`): every 10 s, a
    pane running a bare `claude attach <job>` whose title is still its
    command line (a zellij session revived from its resurrection cache reruns
    the post-`exec` command, without attach_cmd's leading OSC title) gets its
    name unpinned and "✳ <name>" written to the attach client's terminal.

zellij 0.45.1 facts this relies on (verified on this machine):
  * Pane commands get the zellij *server's* environment, not the caller's.
  * `run --tab-id` into any tab and `new-tab --no-focus` leave every
    client's focus alone; a plain `new-tab` switches clients to the new tab.
  * Adding a pane to a tab cancels that tab's fullscreen pane.
  * A command pane opened without a target pane (`run --tab-id`, plain
    `run`, `new-tab -- cmd`) gets its command line as its pane *name*, which
    hides every OSC title; one split off a given pane (`run --direction`
    under ZELLIJ_PANE_ID) does not.  Renaming it to "" lets the program's
    own terminal title (Claude's "<glyph> <name>") show, which is what
    zellij-claude-status keys on.  `zcc.py open <job> --tab here|<id>` is
    the way to put a pane in a given tab: don't hand-roll `zellij run`.
  * CLI exit codes and printed pane ids are unreliable -> every mutation is
    re-verified with `list-panes`.
  * When the attached session stops, `claude attach` exits and the
    close-on-exit pane disappears with it.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import time
from collections import Counter
from datetime import datetime
from pathlib import Path

HOME = Path.home()
CLAUDE_DIR = HOME / ".claude"
JOBS_DIR = CLAUDE_DIR / "jobs"
ROSTER_PATH = CLAUDE_DIR / "daemon" / "roster.json"
SESSIONS_DIR = CLAUDE_DIR / "sessions"

STATE_DIR = Path(os.environ.get("ZCC_HOME") or CLAUDE_DIR / "zcc")
CONFIG_PATH = STATE_DIR / "config.json"
REGISTRY_PATH = STATE_DIR / "registry.json"
CLOSED_PATH = STATE_DIR / "closed.json"  # jobs whose panes were closed on request
LOG_PATH = STATE_DIR / "zcc.log"
LOCK_PATH = STATE_DIR / "watch.lock"
# Serializes pane placement (list panes -> pick tab -> run -> pane visible) with
# the pi job runner (and historically zpi's placePane — zpi deleted, git
# history): same file in all of them, change it together.
PLACE_LOCK = HOME / ".pi" / "agent" / "zpi" / "place.lock"

DEFAULT_CONFIG = {
    "enabled": True,
    "zellijSession": "main",
    "maxPanesPerTab": 8,
    "tabNamePrefix": "cc-",
    "idleTimeoutMinutes": 60,  # 0 = never reap
    "keepPrefix": "keep-",
    "skipSources": ["spare"],  # roster dispatch.source values to leave alone
    "skipNamePattern": "",  # regex on the job name; matching jobs get no pane
    "pollSeconds": 2,
    "reapIntervalSeconds": 60,
    "graceSeconds": 3,  # let viewers/agents views settle before deduping
    "healTitles": True,  # fix attach panes stuck on their command-line title (independent of "enabled")
}

# Variables a Claude Code process exports to its children; a `claude attach`
# that inherits them would act as a child session.  Only matters when the
# zellij server itself was started from inside a Claude session.
STRIP_ENV = [
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_AGENT",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_JOB_DIR",
    "CLAUDE_PID",
]

GIVE_UP_SECONDS = 90  # a job with no live worker by then is not waited for


# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------


def log(msg: str) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    try:
        if LOG_PATH.exists() and LOG_PATH.stat().st_size > 1_000_000:
            LOG_PATH.replace(LOG_PATH.with_suffix(".log.1"))
        with LOG_PATH.open("a") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}\n")
    except OSError:
        pass


def read_json(path: Path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def write_json_atomic(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1))
    tmp.replace(path)


def load_config() -> dict:
    raw = read_json(CONFIG_PATH)
    cfg = dict(DEFAULT_CONFIG)
    if isinstance(raw, dict):
        cfg.update(raw)
    return cfg


def which(name: str) -> str:
    """Resolve a binary even under cron's minimal PATH."""
    path = os.environ.get("PATH", "") + os.pathsep + str(HOME / ".local" / "bin")
    found = shutil.which(name, path=path)
    if not found:
        raise RuntimeError(f"{name} not found on PATH or in ~/.local/bin")
    return found


def pid_alive(pid) -> bool:
    try:
        return Path(f"/proc/{int(pid)}").exists()
    except (TypeError, ValueError):
        return False


def created_at(st: dict | None) -> float:
    """Job creation time (epoch s) from state.json's ISO createdAt; 0 if unknown."""
    raw = (st or {}).get("createdAt") or ""
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def fmt_age(seconds: float) -> str:
    s = max(0, int(seconds))
    if s < 60:
        return f"{s}s"
    if s < 3600:
        return f"{s // 60}m"
    return f"{s // 3600}h{s % 3600 // 60}m"


# ---------------------------------------------------------------------------
# zellij
# ---------------------------------------------------------------------------


def zj(args: list[str], timeout: float = 10, extra_env: dict | None = None) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    # cron and Claude background sessions lack it; zellij then looks for its
    # sockets under /tmp and reports "There is no active session!".
    env.setdefault("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
    for k in ("ZELLIJ", "ZELLIJ_SESSION_NAME", "ZELLIJ_PANE_ID"):
        env.pop(k, None)
    env.update(extra_env or {})
    return subprocess.run(
        [which("zellij"), *args], capture_output=True, text=True, timeout=timeout, env=env
    )


def session_alive(zs: str) -> bool:
    r = zj(["list-sessions", "--no-formatting"])
    for line in r.stdout.splitlines():
        parts = line.split()
        if parts and parts[0] == zs and "EXITED" not in line:
            return True
    return False


def list_panes(zs: str) -> list[dict]:
    r = zj(["-s", zs, "action", "list-panes", "-a", "-j"])
    try:
        panes = json.loads(r.stdout or "[]")
    except ValueError:
        return []
    return [p for p in panes if isinstance(p, dict)]


def terminal_panes(panes: list[dict]) -> list[dict]:
    return [p for p in panes if not p.get("is_plugin")]


def pane_ref(p: dict) -> str:
    return f"terminal_{p['id']}"


def list_tabs(zs: str) -> list[tuple[int, int, str]]:
    """[(tab_id, position, name)] sorted by position."""
    r = zj(["-s", zs, "action", "list-tabs"])
    tabs = []
    for line in r.stdout.splitlines():
        m = re.match(r"^(\d+)\s{2,}(\d+)\s{2,}(.*)$", line)
        if m:
            tabs.append((int(m.group(1)), int(m.group(2)), m.group(3).strip()))
    return sorted(tabs, key=lambda t: t[1])


def viewed_panes(zs: str) -> set[str]:
    """Pane ids some attached client is currently looking at."""
    r = zj(["-s", zs, "action", "list-clients"])
    out = set()
    for line in r.stdout.splitlines()[1:]:
        parts = line.split()
        if len(parts) >= 2 and parts[1].startswith("terminal_"):
            out.add(parts[1])
    return out


# ---------------------------------------------------------------------------
# Claude Code state
# ---------------------------------------------------------------------------


def job_state(short: str) -> dict | None:
    st = read_json(JOBS_DIR / short / "state.json")
    return st if isinstance(st, dict) else None


def roster_workers() -> dict:
    r = read_json(ROSTER_PATH)
    w = r.get("workers") if isinstance(r, dict) else None
    return w if isinstance(w, dict) else {}


def live_workers() -> dict[str, int]:
    """jobId -> pid of the live worker process running it (roster.json)."""
    out: dict[str, int] = {}
    for short, w in roster_workers().items():
        if isinstance(w, dict) and pid_alive(w.get("pid")):
            out[short] = int(w["pid"])
    return out


def revived_jobs(prev: dict[str, int], cur: dict[str, int]) -> list[str]:
    """Jobs whose live worker is new since `prev`: none -> some, or another pid.

    That is `claude respawn` (which also ends any attached viewer) or a
    stopped session started again.  A brand-new job shows up
    here as well; the caller's pending dict dedups it with the jobs-dir scan.
    """
    return sorted(s for s, pid in cur.items() if prev.get(s) != pid)


def recently_started(now: float, window: float) -> list[str]:
    """Jobs whose live worker started within `window` seconds of `now`."""
    out = []
    for short, w in roster_workers().items():
        if not isinstance(w, dict) or not pid_alive(w.get("pid")):
            continue
        try:
            started = float(w.get("startedAt") or 0) / 1000
        except (TypeError, ValueError):
            continue
        if now - started < window:
            out.append(short)
    return sorted(out)


def sessions_by_job() -> dict[str, dict]:
    """jobId -> registry record of the live process running that job."""
    out: dict[str, dict] = {}
    for f in SESSIONS_DIR.glob("*.json"):
        d = read_json(f)
        if not isinstance(d, dict) or not d.get("jobId") or d.get("parkedJobId"):
            continue
        if d.get("kind") != "bg" or not pid_alive(d.get("pid")):
            continue
        prev = out.get(d["jobId"])
        if prev is None or d.get("startedAt", 0) > prev.get("startedAt", 0):
            out[d["jobId"]] = d
    return out


_GLYPH = re.compile(r"^[^\w\s]+\s+")


def title_name(title: str) -> str:
    """'✋ my session' / '✳ my session' -> 'my session'."""
    return _GLYPH.sub("", title or "").strip()


def displaying_pane(panes: list[dict], short: str, names: set[str]) -> dict | None:
    """A terminal pane already showing this job, if any."""
    for p in terminal_panes(panes):
        for cmd in (p.get("pane_command") or "", p.get("terminal_command") or ""):
            toks = cmd.split()
            if "attach" in toks:
                # last occurrence: zcc's own command carries the name earlier
                last = len(toks) - 1 - toks[::-1].index("attach")
                target = " ".join(toks[last + 1 :])
                if target and (target == short or target in names or target.startswith(short)):
                    return p
        if title_name(p.get("title", "")) in names:
            return p
    return None


# ---------------------------------------------------------------------------
# registry (panes zcc opened)
# ---------------------------------------------------------------------------


def load_registry() -> list[dict]:
    r = read_json(REGISTRY_PATH)
    return r if isinstance(r, list) else []


def save_registry(entries: list[dict]) -> None:
    week_ago = time.time() - 7 * 86400
    keep = [e for e in entries if not e.get("closedAt") or e["closedAt"] > week_ago]
    write_json_atomic(REGISTRY_PATH, keep)


def zcc_pane_up(cfg: dict, short: str) -> bool:
    """Whether a pane zcc opened for this job is still showing it.

    Registry entries whose pane is gone (the session was stopped, so its
    `claude attach` exited) are closed here instead of at the next reap pass,
    so a session respawned within that window still gets a new pane.
    """
    entries = load_registry()
    mine = [e for e in entries if e.get("job") == short and not e.get("closedAt")]
    if not mine:
        return False
    up = closed = False
    now = time.time()
    by_zs: dict[str, dict | None] = {}
    for e in mine:
        zs = e.get("zellijSession") or cfg["zellijSession"]
        if zs not in by_zs:
            alive = session_alive(zs)
            by_zs[zs] = {pane_ref(p): p for p in terminal_panes(list_panes(zs))} if alive else None
        live = by_zs[zs]
        if live is None:
            up = True  # zellij session down: can't tell, keep the entry
            continue
        p = live.get(e["paneId"])
        if p is not None and f"attach {short}" in (p.get("terminal_command") or ""):
            up = True
            continue
        e["closedAt"] = now
        e["closedReason"] = "pane gone (session ended or pane closed)"
        closed = True
        log(f"{short}: zcc pane {e['paneId']} is gone; registry entry closed")
    if closed:
        save_registry(entries)
    return up


# ---------------------------------------------------------------------------
# opening a pane
# ---------------------------------------------------------------------------


def attach_cmd(short: str, name: str) -> list[str]:
    """`claude attach <short>`, preceded by an OSC title "✳ <name>".

    Claude only sets the terminal title when its state changes, so a viewer
    attached to an already-idle session would otherwise keep zellij's
    command-line title and zellij-claude-status could not match it.  The
    "<glyph> <name>" shape is exactly what Claude itself emits.
    """
    env_cmd = ["/usr/bin/env"]
    for k in STRIP_ENV:
        env_cmd += ["-u", k]
    title = 'printf "\\033]0;%s\\007" "$1"; shift; exec "$@"'
    return ["/bin/sh", "-c", title, "zcc", f"✳ {name}", *env_cmd, which("claude"), "attach", short]


def _find_new_pane(zs: str, tab_id: int, short: str, claimed: str, known: set[str]) -> dict | None:
    for _ in range(12):
        time.sleep(0.3)
        for p in terminal_panes(list_panes(zs)):
            ref = pane_ref(p)
            if ref in known or p.get("tab_id") != tab_id:
                continue
            if ref == claimed or f"attach {short}" in (p.get("terminal_command") or ""):
                return p
    return None


def pick_tab(tabs: list[tuple[int, int, str]], panes: list[dict], max_per_tab: int):
    """First tab (by position) with room, or None when every tab is full.

    Capacity counts every terminal pane in the tab — tiled and floating,
    whoever opened it (the user, zpi, zcc …).  Plugin panes (tab-bar,
    status-bar, background plugins) and suppressed panes (hidden behind an
    in-place pane, same slot) don't count.  Same rule as zpi's pickTab.
    """
    counted = [p for p in terminal_panes(panes) if not p.get("is_suppressed")]
    counts = Counter(p.get("tab_id") for p in counted)
    # Adding a pane to a tab cancels its fullscreen pane (zellij 0.45.1);
    # treat such tabs as full rather than disturb a view the user maximized.
    fullscreen_tabs = {p.get("tab_id") for p in counted if p.get("is_fullscreen")}
    return next(
        (t for t in sorted(tabs, key=lambda t: t[1]) if t[0] not in fullscreen_tabs and counts[t[0]] < max_per_tab),
        None,
    )


def grid_split(panes: list[dict], tab_id: int, max_per_tab: int) -> tuple[int, str] | None:
    """(pane id, "right" | "down"): which pane of the tab to split, and how,
    so the tab fills up as a 2 x ceil(max_per_tab / 2) grid -- 8 panes are
    2 rows x 4 columns.  None when the tab has no tiled terminal pane.

    zellij's own spot for a new pane (split the biggest one; auto_layout is
    off in our config) is not a grid: 1 -> 8 panes into an empty 280x71 tab
    gives four 140x18 + four 70x35, and closed panes skew it further.  Rule:
    the biggest tiled pane (ties: top, then left); in grid cells, split it
    right if it is at least twice as wide as tall, else down if it spans both
    rows, else right if wider than one cell; a pane already one cell big
    (irregular tab) splits along its long edge.  Order: 1 -> 2 side by side ->
    2 x 2 -> top row to 4 -> bottom row to 4; when a pane closes, the
    neighbour that took its space is split next, which restores the grid.
    Same rule as zpi's gridSplit and the job runner's grid_split.
    """
    ps = [
        p for p in panes
        if p.get("tab_id") == tab_id and not p.get("is_plugin") and not p.get("is_floating")
        and not p.get("is_suppressed") and p.get("pane_columns") and p.get("pane_rows")
    ]
    if not ps:
        return None
    x0 = min(p["pane_x"] for p in ps)
    y0 = min(p["pane_y"] for p in ps)
    cell_w = (max(p["pane_x"] + p["pane_columns"] for p in ps) - x0) / max(1, -(-max_per_tab // 2))
    cell_h = (max(p["pane_y"] + p["pane_rows"] for p in ps) - y0) / 2
    p = max(ps, key=lambda p: (p["pane_columns"] * p["pane_rows"], -p["pane_y"], -p["pane_x"]))
    cw, ch = round(p["pane_columns"] / cell_w), round(p["pane_rows"] / cell_h)
    if cw >= 2 and cw >= 2 * ch:
        return p["id"], "right"
    if ch >= 2:
        return p["id"], "down"
    if cw >= 2:
        return p["id"], "right"
    return p["id"], "right" if p["pane_columns"] > 2 * p["pane_rows"] else "down"


def run_in_grid(zs: str, panes: list[dict], tab_id: int, max_per_tab: int, args: list[str]) -> subprocess.CompletedProcess:
    """`zellij run <args>` into the tab, splitting the pane grid_split picks.

    With --tab-id zellij splits the tab's active pane and ignores
    ZELLIJ_PANE_ID.  Without it, `run --no-focus --direction D` under ZELLIJ=0,
    ZELLIJ_SESSION_NAME and ZELLIJ_PANE_ID=<pane> splits exactly that pane (in
    whatever tab) and leaves every client's focus alone (zellij 0.45.1).
    When the target pane closed after the listing (or the env names another
    session) zellij still exits 0 and prints a pane id but opens nothing, so
    the claimed pane is looked up in the tab first.  Falls back to
    `run --tab-id` when there is nothing to split or the split opened nothing.
    """
    split = grid_split(panes, tab_id, max_per_tab)
    if split:
        pid, direction = split
        r = zj(
            ["-s", zs, "run", "--no-focus", "--direction", direction, *args],
            extra_env={"ZELLIJ": "0", "ZELLIJ_SESSION_NAME": zs, "ZELLIJ_PANE_ID": str(pid)},
        )
        claimed = r.stdout.strip()
        for _ in range(8 if r.returncode == 0 else 0):
            time.sleep(0.4)
            if any(pane_ref(p) == claimed and p.get("tab_id") == tab_id for p in terminal_panes(list_panes(zs))):
                return r
        log(f"grid run next to terminal_{pid} opened nothing ({r.stderr.strip() or 'no stderr'}); plain run")
    return zj(["-s", zs, "run", "--tab-id", str(tab_id), *args])


def _place_attach_pane(
    cfg: dict, zs: str, short: str, cwd: str, cmd: list[str], want_tab: int | None = None
) -> tuple[dict, int]:
    """open_pane's placement part (call it holding PLACE_LOCK): (pane, tab id).

    want_tab: a tab the caller named (`open --tab`): the pane goes there even
    when the tab is full or has a fullscreen pane, and never into a new tab.
    """
    panes = list_panes(zs)
    known = {pane_ref(p) for p in terminal_panes(panes)}
    if want_tab is not None:
        r = run_in_grid(zs, panes, want_tab, int(cfg["maxPanesPerTab"]), ["-c", "--cwd", cwd, "--", *cmd])
        pane = _find_new_pane(zs, want_tab, short, r.stdout.strip(), known)
        if pane is None:
            raise RuntimeError(f"run into tab {want_tab} did not produce a pane ({r.stderr.strip() or 'no stderr'})")
        return pane, want_tab
    tabs = list_tabs(zs)
    target = pick_tab(tabs, panes, int(cfg["maxPanesPerTab"]))

    pane = None
    tab_id = -1
    if target is not None:
        tab_id = target[0]
        r = run_in_grid(zs, panes, tab_id, int(cfg["maxPanesPerTab"]), ["-c", "--cwd", cwd, "--", *cmd])
        pane = _find_new_pane(zs, tab_id, short, r.stdout.strip(), known)
        if pane is None:
            log(f"{short}: run into tab {tab_id} did not produce a pane ({r.stderr.strip() or 'no stderr'}); trying a new tab")
    if pane is None:
        # tab names may carry a status-plugin suffix ("cc-2 ✋1"): compare the first word
        taken = {t[2].split(" ")[0] for t in tabs}
        n = len(tabs) + 1
        while f"{cfg['tabNamePrefix']}{n}" in taken:
            n += 1
        name = f"{cfg['tabNamePrefix']}{n}"
        r = zj(
            ["-s", zs, "action", "new-tab", "--no-focus", "--name", name,
             "--close-on-exit", "--cwd", cwd, "--", *cmd]
        )
        try:
            tab_id = int(r.stdout.strip())
        except ValueError:
            raise RuntimeError(f"new-tab failed: {r.stderr.strip() or r.stdout.strip() or 'no output'}")
        pane = _find_new_pane(zs, tab_id, short, "", known)
    if pane is None:
        raise RuntimeError("pane did not appear")
    return pane, tab_id


def open_pane(cfg: dict, short: str, st: dict, want_tab: int | None = None) -> dict:
    """Open `claude attach <short>` in the zellij session; returns the registry entry."""
    zs = cfg["zellijSession"]
    if not session_alive(zs):
        raise RuntimeError(f'zellij session "{zs}" is not running')
    cwd = st.get("cwd") or str(HOME)
    if not os.path.isdir(cwd):
        cwd = str(HOME)
    live = sessions_by_job().get(short) or {}
    cmd = attach_cmd(short, live.get("name") or st.get("name") or short)

    PLACE_LOCK.parent.mkdir(parents=True, exist_ok=True)
    with PLACE_LOCK.open("a") as place_lock:
        # zpi / the pi job runner may be placing panes right now: without the lock
        # both read the same pane list and overfill the same tab
        fcntl.flock(place_lock, fcntl.LOCK_EX)
        try:
            pane, tab_id = _place_attach_pane(cfg, zs, short, cwd, cmd, want_tab)
        finally:
            fcntl.flock(place_lock, fcntl.LOCK_UN)

    ref = pane_ref(pane)
    # Unpin the command-line title so Claude's own title (and the status
    # plugin's emoji) shows through.  Needed whenever the pane came from
    # `run --tab-id` / `new-tab` (zellij 0.45.1 stores the command line as the
    # pane's *name*, which hides every OSC title); a pane split off a given
    # pane (`run --direction` under ZELLIJ_PANE_ID) is not pinned, and there
    # this is a no-op.  A hand-rolled `zellij run` of attach_cmd that skips
    # this step keeps a command-line title the status plugin cannot match.
    zj(["-s", zs, "action", "rename-pane", "-p", ref, ""])
    now = time.time()
    return {
        "job": short,
        "sessionId": st.get("sessionId"),
        "name": st.get("name") or short,
        "cwd": cwd,
        "zellijSession": zs,
        "paneId": ref,
        "tabId": tab_id,
        "openedAt": now,
        "lastActive": now,
    }


# ---------------------------------------------------------------------------
# attach panes stuck on their command-line title
# ---------------------------------------------------------------------------

HEAL_SECONDS = 10


def stale_attach_panes(panes: list[dict]) -> list[tuple[dict, str]]:
    """[(pane, job)]: live panes running a bare `claude attach <job>` whose title
    is still their command line.

    A zellij session revived from its resurrection cache reruns each pane's
    command as it stood when saved: for a pane zcc opened that is the bare
    `claude attach <job>` left after attach_cmd's `exec`, without the leading
    OSC title.  Claude only sets the terminal title when the session's state
    changes, so the pane shows its command line (zellij's fallback title, or a
    pinned name) and zellij-claude-status cannot match it until then.
    """
    out = []
    for p in terminal_panes(panes):
        if p.get("exited") or p.get("is_held"):
            continue
        cmd = (p.get("pane_command") or p.get("terminal_command") or "").strip()
        toks = cmd.split()
        if len(toks) != 3 or os.path.basename(toks[0]) != "claude" or toks[1] != "attach":
            continue
        title = (p.get("title") or "").strip()
        if title and title in {cmd, (p.get("terminal_command") or "").strip()}:
            out.append((p, toks[2]))
    return out


def _proc_argv(pid: str) -> list[str]:
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return []
    return [a.decode(errors="replace") for a in raw.rstrip(b"\0").split(b"\0")] if raw else []


def attach_clients(zs: str, job: str) -> list[tuple[int, str]]:
    """[(pid, tty)] of the `claude attach <job>` processes that zellij session
    `zs` runs as pane commands (direct children of its server)."""
    out = []
    uid = os.getuid()
    for d in Path("/proc").iterdir():
        if not d.name.isdigit():
            continue
        try:
            if d.stat().st_uid != uid:
                continue
            argv = _proc_argv(d.name)
            if len(argv) != 3 or os.path.basename(argv[0]) != "claude" or argv[1:] != ["attach", job]:
                continue
            ppid = (d / "stat").read_text().rsplit(")", 1)[1].split()[1]
            server = _proc_argv(ppid)
            if not (server and os.path.basename(server[0]) == "zellij" and "--server" in server):
                continue
            if not server[-1].rstrip("/").endswith(f"/{zs}"):
                continue
            tty = os.readlink(d / "fd" / "1")
        except (OSError, IndexError):
            continue
        if tty.startswith("/dev/pts/"):
            out.append((int(d.name), tty))
    return out


def heal_titles(cfg: dict, tried: set) -> list[str]:
    """Give each stale attach pane the "✳ <name>" title zcc's own panes start
    with: unpin the pane name, then write the OSC title to the attach client's
    terminal.  Each (pane, attach pids) is tried once; Claude's own title
    takes over at the session's next state change either way."""
    zs = cfg["zellijSession"]
    acts = []
    stale = stale_attach_panes(list_panes(zs))
    if not stale:
        return acts
    live = sessions_by_job()
    for p, job in stale:
        clients = attach_clients(zs, job)
        key = (zs, p["id"], job, tuple(sorted(pid for pid, _ in clients)))
        if key in tried:
            continue
        tried.add(key)
        name = (live.get(job) or {}).get("name") or (job_state(job) or {}).get("name") or job
        zj(["-s", zs, "action", "rename-pane", "-p", pane_ref(p), ""])
        wrote = []
        for pid, tty in clients:
            try:
                fd = os.open(tty, os.O_WRONLY | os.O_NOCTTY | os.O_NONBLOCK)
                try:
                    os.write(fd, f"\033]0;✳ {name}\007".encode())
                finally:
                    os.close(fd)
                wrote.append(f"{pid}:{tty}")
            except OSError as exc:
                wrote.append(f"{pid}:{tty} failed {exc.strerror}")
        acts.append(
            f"{job}: {pane_ref(p)} showed its command line; title '✳ {name}' -> "
            + (", ".join(wrote) or "no attach client found")
        )
    return acts


def consider(cfg: dict, short: str, first_seen: float, force: bool = False) -> str:
    """Decide about one job. Returns 'wait' to retry later, else a final verdict."""
    now = time.time()
    st = job_state(short)
    if st is None:
        return "wait" if now - first_seen < GIVE_UP_SECONDS else "skip: no state.json"
    if not force and now - first_seen < float(cfg["graceSeconds"]):
        return "wait"
    worker = roster_workers().get(short)
    if worker is None or not pid_alive(worker.get("pid")):
        return "wait" if now - first_seen < GIVE_UP_SECONDS else "skip: no live worker"
    name = st.get("name") or short
    if not force:
        source = (worker.get("dispatch") or {}).get("source")
        if source in (cfg.get("skipSources") or []):
            return f"skip: source={source}"
        pat = cfg.get("skipNamePattern") or ""
        if pat and re.search(pat, name):
            return "skip: name matches skipNamePattern"
    if not force and short in closed_on_request():
        return f"skip: panes closed on request (zcc.py open {short} shows it again)"
    if zcc_pane_up(cfg, short):
        return "skip: already has a zcc pane"
    zs = cfg["zellijSession"]
    if not force:
        names = {name, short}
        live = sessions_by_job().get(short)
        if live and live.get("name"):
            names.add(live["name"])
        p = displaying_pane(list_panes(zs), short, names)
        if p is not None:
            return f"skip: already shown in {pane_ref(p)}"
    entry = open_pane(cfg, short, st)
    entries = load_registry()
    entries.append(entry)
    save_registry(entries)
    return f"opened {entry['paneId']} in tab {entry['tabId']} of {zs} ({name})"


# ---------------------------------------------------------------------------
# reaping
# ---------------------------------------------------------------------------


def reap(cfg: dict) -> list[str]:
    entries = load_registry()
    active = [e for e in entries if not e.get("closedAt")]
    if not active:
        return []
    actions: list[str] = []
    now = time.time()
    timeout = float(cfg.get("idleTimeoutMinutes") or 0) * 60
    keep = cfg.get("keepPrefix") or ""
    sess = sessions_by_job()
    by_zs: dict[str, list[dict]] = {}
    for e in active:
        by_zs.setdefault(e.get("zellijSession") or cfg["zellijSession"], []).append(e)

    for zs, group in by_zs.items():
        if not session_alive(zs):
            continue  # nothing to reconcile against; panes come back with the session
        live = {pane_ref(p): p for p in terminal_panes(list_panes(zs))}
        viewed = viewed_panes(zs)
        for e in group:
            p = live.get(e["paneId"])
            if p is None or f"attach {e['job']}" not in (p.get("terminal_command") or ""):
                e["closedAt"] = now
                e["closedReason"] = "pane gone (session ended or pane closed)"
                actions.append(f"{e['job']} ({e['name']}): pane gone")
                continue
            act = float(e.get("lastActive") or e.get("openedAt") or now)
            s = sess.get(e["job"])
            if s is not None:
                if s.get("name"):
                    e["name"] = s["name"]
                if s.get("status") != "idle":
                    act = now
                else:
                    act = max(act, float(s.get("statusUpdatedAt") or 0) / 1000)
            if e["paneId"] in viewed:
                act = now
            e["lastActive"] = act
            if timeout <= 0 or (keep and e["name"].startswith(keep)):
                continue
            if now - act > timeout:
                zj(["-s", zs, "action", "close-pane", "-p", e["paneId"]])
                still = any(pane_ref(q) == e["paneId"] for q in terminal_panes(list_panes(zs)))
                if still:
                    actions.append(f"{e['job']} ({e['name']}): close-pane failed, pane still there")
                    continue
                e["closedAt"] = now
                e["closedReason"] = f"idle > {cfg['idleTimeoutMinutes']}m"
                actions.append(f"{e['job']} ({e['name']}): closed after {fmt_age(now - act)} idle")
    save_registry(entries)
    return actions


# ---------------------------------------------------------------------------
# closing a session's panes on request (the session keeps running)
# ---------------------------------------------------------------------------


def live_zellij_sessions() -> list[str]:
    r = zj(["list-sessions", "--no-formatting"])
    return [line.split()[0] for line in r.stdout.splitlines() if line.split() and "EXITED" not in line]


def _claude_index(toks: list[str]) -> int | None:
    """Index of the Claude Code binary in a command line: `claude`, a path
    ending in /claude, or a versioned binary under .../claude/versions/."""
    for i, t in enumerate(toks):
        if t == "claude" or t.endswith("/claude") or "/claude/versions/" in t:
            return i
    return None


def viewer_kind(p: dict, short: str, names: set[str]) -> str | None:
    """How a terminal pane shows this job, judged by its foreground process.

    "attach"     -- `claude attach <job>`: closing it only detaches.
    "agents"     -- an agents view whose title is the session's name: closing
                    it ends the view; the session runs in the daemon.
    "foreground" -- a plain `claude` titled with the session's name: closing
                    that pane would end the session, so it is never closed.
    None         -- the pane does not show this job.
    """
    toks = (p.get("pane_command") or p.get("terminal_command") or "").split()
    i = _claude_index(toks)
    if i is None:
        return None
    rest = toks[i + 1 :]
    if "attach" in rest:
        last = len(rest) - 1 - rest[::-1].index("attach")
        target = " ".join(rest[last + 1 :])
        if target and (target == short or target in names or target.startswith(short)):
            return "attach"
        return None
    if title_name(p.get("title", "")) not in names:
        return None
    return "agents" if "agents" in rest else "foreground"


def closed_on_request() -> dict[str, float]:
    """job -> when its panes were closed on request (entries expire after 7 days)."""
    r = read_json(CLOSED_PATH)
    week_ago = time.time() - 7 * 86400
    return {k: v for k, v in r.items() if isinstance(v, (int, float)) and v > week_ago} if isinstance(r, dict) else {}


def set_closed_on_request(short: str, closed: bool) -> None:
    marks = closed_on_request()
    if closed:
        marks[short] = time.time()
    else:
        marks.pop(short, None)
    write_json_atomic(CLOSED_PATH, marks)


def close_viewers(cfg: dict, short: str, dry_run: bool = False) -> tuple[list[str], list[str]]:
    """Close every zellij pane that shows this job, in every live zellij
    session.  Returns (closed, notes).  The session itself is not touched."""
    st = job_state(short) or {}
    names = {short}
    if st.get("name"):
        names.add(st["name"])
    live = sessions_by_job().get(short)
    if live and live.get("name"):
        names.add(live["name"])
    closed: list[str] = []
    notes: list[str] = []
    gone: set[tuple[str, str]] = set()
    for zs in live_zellij_sessions():
        for p in terminal_panes(list_panes(zs)):
            kind = viewer_kind(p, short, names)
            if kind is None:
                continue
            ref = pane_ref(p)
            where = f"{zs} {ref} (tab {p.get('tab_name') or p.get('tab_id')})"
            if kind == "foreground":
                notes.append(f"{where}: runs the session in the foreground; closing it would end the session, left open")
                continue
            if dry_run:
                closed.append(f"{where}: {kind} viewer, would close")
                continue
            zj(["-s", zs, "action", "close-pane", "-p", ref])
            if any(pane_ref(q) == ref for q in terminal_panes(list_panes(zs))):
                notes.append(f"{where}: close-pane failed, pane still there")
                continue
            closed.append(f"{where}: {kind} viewer closed")
            gone.add((zs, ref))
    if gone:
        entries = load_registry()
        now = time.time()
        for e in entries:
            if e.get("job") == short and not e.get("closedAt"):
                if ((e.get("zellijSession") or cfg["zellijSession"]), e.get("paneId")) in gone:
                    e["closedAt"] = now
                    e["closedReason"] = "closed on request"
        save_registry(entries)
    return closed, notes


# ---------------------------------------------------------------------------
# commands
# ---------------------------------------------------------------------------


def cmd_watch(_args) -> int:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    lock = LOCK_PATH.open("a+")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return 0  # another watcher owns it
    lock.seek(0)
    lock.truncate()
    lock.write(str(os.getpid()))
    lock.flush()

    code = Path(__file__).resolve()
    code_mtime = code.stat().st_mtime
    now = time.time()
    pending: dict[str, float] = {}
    seen: set[str] = set()
    for d in (JOBS_DIR.iterdir() if JOBS_DIR.is_dir() else []):
        seen.add(d.name)
        # A job born just before a (re)start still deserves its pane.  Not the
        # dir's ctime: live jobs rewrite state.json, which bumps it.
        if now - created_at(job_state(d.name)) < 120:
            pending[d.name] = now
    # Workers running now are the baseline: only a worker that appears or
    # changes pid from here on (respawn, wake-up) is looked at, plus one that
    # started just before this (re)start.
    workers = live_workers()
    for short in recently_started(now, 120):
        pending.setdefault(short, now)
    log(
        f"watch: started pid={os.getpid()} session={load_config()['zellijSession']} "
        f"known_jobs={len(seen)} live_workers={len(workers)} pending={sorted(pending)}"
    )

    last_reap = 0.0
    last_heal = 0.0
    healed: set = set()
    while True:
        try:
            if code.stat().st_mtime != code_mtime:
                log("watch: code changed on disk, exiting so cron restarts the new version")
                return 0
            cfg = load_config()
            current = {d.name for d in JOBS_DIR.iterdir()} if JOBS_DIR.is_dir() else set()
            for short in current - seen:
                pending.setdefault(short, time.time())
            seen = current
            cur_workers = live_workers()
            for short in revived_jobs(workers, cur_workers):
                if short not in pending:  # a brand-new job is already pending
                    pending[short] = time.time()
                    if short in current:
                        log(f"{short}: worker (re)started (pid {workers.get(short, '-')} -> {cur_workers[short]})")
            workers = cur_workers
            if not cfg.get("enabled", True):
                pending.clear()
            for short, t0 in list(pending.items()):
                try:
                    verdict = consider(cfg, short, t0)
                except Exception as exc:
                    # transient zellij trouble: retry until the give-up window
                    # closes (a half-opened pane is caught by the dedup check)
                    verdict = f"error: {exc!r}"
                    if time.time() - t0 < GIVE_UP_SECONDS:
                        log(f"{short}: {verdict}; will retry")
                        continue
                if verdict != "wait":
                    pending.pop(short, None)
                    log(f"{short}: {verdict}")
            if cfg.get("enabled", True) and time.time() - last_reap >= float(cfg["reapIntervalSeconds"]):
                last_reap = time.time()
                for a in reap(cfg):
                    log(f"reap: {a}")
            if cfg.get("healTitles", True) and time.time() - last_heal >= HEAL_SECONDS:
                last_heal = time.time()
                for a in heal_titles(cfg, healed):
                    log(f"heal: {a}")
            time.sleep(max(0.5, float(cfg["pollSeconds"])))
        except KeyboardInterrupt:
            return 0
        except Exception as exc:
            log(f"watch: loop error: {exc!r}")
            time.sleep(5)


def resolve_job(ref: str) -> str | None:
    if (JOBS_DIR / ref).is_dir():
        return ref
    hits = []
    for d in JOBS_DIR.iterdir():
        st = job_state(d.name) or {}
        if d.name.startswith(ref) or st.get("name") == ref or st.get("sessionId", "").startswith(ref):
            hits.append(d.name)
    return hits[0] if len(hits) == 1 else None


def resolve_tab(zs: str, ref: str) -> int:
    """`--tab` value -> tab id.  'here': the tab the attached client is looking
    at (where its focused pane is); an error when clients look at different
    tabs or none is attached.  Otherwise a tab id as `list-tabs` prints it."""
    tabs = list_tabs(zs)
    if ref == "here":
        by_ref = {pane_ref(p): p.get("tab_id") for p in terminal_panes(list_panes(zs))}
        seen = {by_ref[r] for r in viewed_panes(zs) if by_ref.get(r) is not None}
        if len(seen) != 1:
            raise RuntimeError(
                f"--tab here: clients of {zs} look at tabs {sorted(seen) or 'none'}; give a tab id "
                f"({', '.join(f'{t[0]}={t[2]}' for t in tabs)})"
            )
        return seen.pop()
    try:
        tab_id = int(ref)
    except ValueError:
        raise RuntimeError(f"--tab takes a tab id or 'here', not {ref!r}")
    if tab_id not in {t[0] for t in tabs}:
        raise RuntimeError(f"no tab with id {tab_id} in {zs} ({', '.join(f'{t[0]}={t[2]}' for t in tabs)})")
    return tab_id


def open_in_tab(cfg: dict, short: str, tab_ref: str) -> str:
    """`open --tab`: show the job in that tab, then close the panes zcc opened
    for it in other tabs (a move).  Other panes showing it (an agents view,
    a hand-opened attach) are left alone."""
    zs = cfg["zellijSession"]
    if not session_alive(zs):
        raise RuntimeError(f'zellij session "{zs}" is not running')
    st = job_state(short)
    if st is None:
        raise RuntimeError(f"{short}: no state.json")
    tab_id = resolve_tab(zs, tab_ref)
    names = {short}
    for n in (st.get("name"), (sessions_by_job().get(short) or {}).get("name")):
        if n:
            names.add(n)
    here = displaying_pane([p for p in list_panes(zs) if p.get("tab_id") == tab_id], short, names)
    if here is not None:
        return f"skip: already shown in {pane_ref(here)} (tab {tab_id})"
    entry = open_pane(cfg, short, st, want_tab=tab_id)
    entries = load_registry()
    moved = []
    live = {pane_ref(p): p for p in terminal_panes(list_panes(zs))}
    for e in entries:
        if e.get("job") != short or e.get("closedAt") or (e.get("zellijSession") or zs) != zs:
            continue
        p = live.get(e["paneId"])
        if p is None or p.get("tab_id") == tab_id or f"attach {short}" not in (p.get("terminal_command") or ""):
            continue
        zj(["-s", zs, "action", "close-pane", "-p", e["paneId"]])
        e["closedAt"] = time.time()
        e["closedReason"] = f"moved to tab {tab_id}"
        moved.append(e["paneId"])
    entries.append(entry)
    save_registry(entries)
    tail = f"; closed zcc's {', '.join(moved)} in other tabs" if moved else ""
    return f"opened {entry['paneId']} in tab {tab_id} of {zs} ({st.get('name') or short}){tail}"


def cmd_open(args) -> int:
    short = resolve_job(args.job)
    if short is None:
        print(f"no unique job matches {args.job!r}", file=sys.stderr)
        return 1
    set_closed_on_request(short, False)  # asking for a pane lifts an earlier `close`
    if args.tab is not None:
        try:
            verdict = open_in_tab(load_config(), short, args.tab)
        except RuntimeError as e:
            verdict = f"failed: {e}"
        log(f"{short}: {verdict} (manual --tab {args.tab})")
        print(verdict)
        return 0 if verdict.startswith(("opened", "skip")) else 1
    verdict = consider(load_config(), short, 0.0, force=args.force)
    log(f"{short}: {verdict} (manual)")
    print(verdict)
    return 0 if verdict.startswith(("opened", "skip")) else 1


def cmd_close(args) -> int:
    ref = args.job
    if not ref:
        job_dir = os.environ.get("CLAUDE_JOB_DIR") or ""
        ref = Path(job_dir).name if job_dir else ""
        if not ref:
            print("no job given and $CLAUDE_JOB_DIR is unset (not inside a background session)", file=sys.stderr)
            return 1
    short = resolve_job(ref)
    if short is None:
        print(f"no unique job matches {ref!r}", file=sys.stderr)
        return 1
    closed, notes = close_viewers(load_config(), short, dry_run=args.dry_run)
    if not args.dry_run:
        set_closed_on_request(short, True)
    for line in closed + notes:
        if not args.dry_run:
            log(f"{short}: {line} (manual close)")
        print(line)
    if not closed and not notes:
        print(f"no pane shows {short}")
    if not args.dry_run:
        print(f"{short} keeps running in the background and gets no new zcc pane when woken; "
              f"`claude attach {short}` or `zcc.py open {short}` shows it again")
    return 1 if any("failed" in n for n in notes) else 0


def cmd_reap(_args) -> int:
    actions = reap(load_config())
    for a in actions:
        log(f"reap: {a} (manual)")
        print(a)
    if not actions:
        print("nothing to reap")
    return 0


def cmd_heal(args) -> int:
    cfg = load_config()
    if args.dry_run:
        stale = stale_attach_panes(list_panes(cfg["zellijSession"]))
        for p, job in stale:
            print(f"{job}: {pane_ref(p)} title {p.get('title')!r}; clients {attach_clients(cfg['zellijSession'], job)}")
        if not stale:
            print("no attach pane shows its command line")
        return 0
    acts = heal_titles(cfg, set())
    for a in acts:
        log(f"heal: {a}")
        print(a)
    if not acts:
        print("no attach pane shows its command line")
    return 0


def cmd_status(_args) -> int:
    cfg = load_config()
    try:
        lock = LOCK_PATH.open("a")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        watcher = "NOT running"
        fcntl.flock(lock, fcntl.LOCK_UN)
    except BlockingIOError:
        watcher = f"running (pid {LOCK_PATH.read_text().strip() or '?'})"
    except OSError:
        watcher = "unknown"
    print(f"watcher: {watcher}; enabled={cfg.get('enabled', True)}")
    print(
        f"zellij session: {cfg['zellijSession']}; max {cfg['maxPanesPerTab']} panes/tab; "
        f"idle reap {cfg['idleTimeoutMinutes']}m (keep prefix {cfg['keepPrefix']!r}); config {CONFIG_PATH}"
    )
    active = [e for e in load_registry() if not e.get("closedAt")]
    sess = sessions_by_job()
    now = time.time()
    if not active:
        print("no open zcc panes")
    for e in active:
        s = sess.get(e["job"]) or {}
        status = s.get("status", "?")
        idle_since = e.get("lastActive") or e.get("openedAt") or now
        if status == "idle":
            idle_since = max(idle_since, float(s.get("statusUpdatedAt") or 0) / 1000)
            idle = f"idle {fmt_age(now - idle_since)}"
        else:
            idle = status
        print(f"  {e['paneId']:<13} tab {e['tabId']:<3} {e['job']}  {idle:<10} {s.get('name') or e['name']}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(prog="zcc", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("watch", help="run the watcher (singleton; cron keeps it alive)").set_defaults(fn=cmd_watch)
    p = sub.add_parser("open", help="open a pane for a job now (id, id prefix or name)")
    p.add_argument("job")
    p.add_argument("--force", action="store_true", help="skip the source/name/already-shown checks")
    p.add_argument(
        "--tab",
        metavar="ID|here",
        help="put the pane in this tab ('here' = the tab the attached client is looking at), "
        "even if it is full; zcc's panes for the job in other tabs are closed (a move)",
    )
    p.set_defaults(fn=cmd_open)
    p = sub.add_parser(
        "close",
        help="close the panes showing a job (attach panes, agents views on it); the session keeps running",
    )
    p.add_argument("job", nargs="?", help="id, id prefix or name; default: this background session ($CLAUDE_JOB_DIR)")
    p.add_argument("--dry-run", action="store_true", help="only list the panes that would be closed")
    p.set_defaults(fn=cmd_close)
    sub.add_parser("reap", help="run one idle-reap pass now").set_defaults(fn=cmd_reap)
    p = sub.add_parser(
        "heal",
        help="give `claude attach` panes still titled with their command line (e.g. after a "
        "zellij session was revived) a '✳ <name>' title; the watcher does this every 10 s",
    )
    p.add_argument("--dry-run", action="store_true", help="only list such panes")
    p.set_defaults(fn=cmd_heal)
    sub.add_parser("status", help="watcher state and open zcc panes").set_defaults(fn=cmd_status)
    args = ap.parse_args()
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
