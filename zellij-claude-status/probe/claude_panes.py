#!/usr/bin/env python3
"""列出某个 zellij 会话里每个 pane 上的 claude 会话，以及它在不在跑；输出一行 JSON。

状态只有两种（用户 2026-10-26 定的）：
  working = 进程在干活：注册表 status 是 busy；
  blocked = 其余所有情况：等你回复、等权限批准、做完了、刚打开，以及 shell（这一轮答完了、只剩后台 Bash / Monitor 在跑）——
  也就是「轮到你了」。shell 从 2026-11-06 起算举手（用户定的；之前算 working），理由见 docs/design.md 第 1 节。
不判断任务做完没有：Claude 自己的分类只在 agents view 开着时才写（docs/design.md 第 1 节），job 的 state.json 只拿来取名字。
数据源：
- 会话注册表 ~/.claude/sessions/<pid>.json：每个 claude 进程的 status、kind、sessionId、jobId、parkedJobId；
- job 状态 ~/.claude/jobs/<id>/state.json：只用 name、sessionId、resumeSessionId。
pane 对应关系：
- interactive 会话的进程环境里有 ZELLIJ_PANE_ID / ZELLIJ_SESSION_NAME，直接对上 pane；
- 带 parkedJobId 的 interactive 进程是挂着 bg 会话的显示壳（viewer），它显示的是哪个会话以 pane 标题为准，插件按标题去 "jobs" 里找；
  parkedJobId 指向现有 job 时这里先按它给一份，标题对不上任何 job 时插件用这份（parkedJobId 会过期，见 docs/design.md）；
- bg 会话没有自己的 pane（它的 ZELLIJ_* 是从拉起 daemon 的那个 pane 继承来的，不能用）；
- agents view 所在的 pane 没有注册表记录，插件按 pane 标题去 "jobs" 里找。
一个 job 在不在跑：看它的 bg 进程（jobId），以及在前台跑着同一个会话的 interactive 进程（sessionId 相同、不是 viewer）。
viewer 自己的 status 不算：实测它停在挂上去之前的值（10-26，pane 4 的 viewer 从 10:35 起一直是 busy，它显示的 bg 会话早就是 shell）。

输出：{"panes": {"<pane id>": {...}}, "jobs": {"<job 名>": {...}}}，每项是 {"state", "name", "key", "viewer", "muted", "hidden"}：
  key = 会话的稳定标识 "session:<sessionId>"（bg job 和前台 resume 的同一个会话是同一个 key）；
  viewer = 这个 pane 的进程是 viewer；muted = 用户按 Alt q 收起了这次举手（state/muted.json，probe/mute.py 切换）。
  收起只管到会话下次跑起来：看到 working 的会话还在 muted.json 里，就把它删掉。
  hidden = 用户按 Alt Shift q 隐藏了这个会话（state/hidden.json，mute.py toggle-hidden 切换）：不显示状态、不计数、不变色；
  不会自动取消，再按一次才恢复（11-06 用户要的，给老是举手的常驻 bot 会话用）。

插件每秒调一次，所以只导入 json/os/sys（写 muted.json 时才导入 fcntl）：argparse 连带导入 re、shutil 等，单是导入就要约 26 ms，
比干活本身（约 5 ms）贵得多。
用法：claude_panes.py (--session <zellij 会话名> | --zellij-pid <server pid>) [--sessions-dir <目录>] [--jobs-dir <目录>]
                     [--muted-file <文件>] [--hidden-file <文件>]
--zellij-pid：从 zellij server 的命令行（`zellij --server <socket 目录>/<会话名>`）取会话名。zellij 0.45 不一定给后台插件发
ModeUpdate（会话名原来只从它来），插件拿不到会话名时改传它。
"""
import json
import os
import sys

STATE_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "state")
MUTED_FILE = os.path.join(STATE_DIR, "muted.json")
HIDDEN_FILE = os.path.join(STATE_DIR, "hidden.json")
RUNNING = ("busy",)  # shell 不算（11-06 起）：回合已结束，后台命令重不重要由用户判断


def proc_start(pid):
    """/proc/<pid>/stat 的第 22 列（启动时刻，clock ticks），注册表里的 procStart 就是它。"""
    try:
        with open(f"/proc/{pid}/stat", "rb") as f:
            stat = f.read().decode("utf-8", "replace")
    except OSError:
        return None
    # comm 可能带空格和括号，从最后一个 ')' 之后再切
    fields = stat[stat.rfind(")") + 2:].split()
    return fields[19] if len(fields) > 19 else None


def zellij_env(pid):
    try:
        with open(f"/proc/{pid}/environ", "rb") as f:
            raw = f.read()
    except OSError:
        return None, None
    env = dict(e.split(b"=", 1) for e in raw.split(b"\0") if b"=" in e)
    pane = env.get(b"ZELLIJ_PANE_ID")
    session = env.get(b"ZELLIJ_SESSION_NAME")
    return (pane.decode() if pane else None), (session.decode() if session else None)


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None  # 正在被改写或已删除，下一轮再读


def read_keys(path):
    """收起列表 / 隐藏列表：一个 JSON 数组，元素是会话的 key。文件不在 = 空列表。"""
    keys = read_json(path)
    return [k for k in keys if isinstance(k, str)] if isinstance(keys, list) else []


def update_keys(path, change):
    """在锁里读出列表、交给 change 改、写临时文件再原子替换；返回改后的列表。
    收起列表探测脚本（会话跑起来时删 key）和 mute.py（Alt q）都会写，不加锁的话两边的读改写会互相覆盖；隐藏列表只有 mute.py 写，同样走这里。"""
    import fcntl

    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path + ".lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        keys = change(read_keys(path))
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "w") as f:
            json.dump(keys, f, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
    return keys


def live_records(sessions_dir):
    try:
        names = os.listdir(sessions_dir)
    except OSError:
        return []
    records = []
    for name in names:
        if not (name.endswith(".json") and name[:-5].isdigit()):
            continue
        rec = read_json(os.path.join(sessions_dir, name))
        if not isinstance(rec, dict) or not isinstance(rec.get("pid"), int):
            continue
        # pid 被复用的进程不算：启动时刻要和注册表记的一致
        if rec.get("procStart") is not None and proc_start(rec["pid"]) != str(rec["procStart"]):
            continue
        records.append(rec)
    return records


def read_jobs(jobs_dir):
    try:
        names = os.listdir(jobs_dir)
    except OSError:
        return {}
    jobs = {}
    for name in names:
        st = read_json(os.path.join(jobs_dir, name, "state.json"))
        if isinstance(st, dict):
            jobs[name] = st
    return jobs


def state_of(records):
    return "working" if any(r.get("status") in RUNNING for r in records) else "blocked"


def session_of_server(pid):
    """zellij server 的命令行是 `zellij --server <socket 目录>/<会话名>`（0.43 / 0.45 实测），会话名是最后一段。"""
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            args = f.read().decode("utf-8", "replace").split("\0")
    except OSError:
        return None
    if "--server" in args and args.index("--server") + 1 < len(args):
        return os.path.basename(args[args.index("--server") + 1].rstrip("/")) or None
    return None


def parse_args(argv):
    opts = {
        "--session": None,
        "--zellij-pid": None,
        "--sessions-dir": os.path.expanduser("~/.claude/sessions"),
        "--jobs-dir": os.path.expanduser("~/.claude/jobs"),
        "--muted-file": MUTED_FILE,
        "--hidden-file": HIDDEN_FILE,
    }
    it = iter(argv)
    for flag in it:
        if flag not in opts:
            sys.exit(f"未知参数 {flag}")
        opts[flag] = next(it, None)
    session = opts["--session"] or (opts["--zellij-pid"] and session_of_server(opts["--zellij-pid"]))
    if not session:
        sys.exit("缺少 --session（或 --zellij-pid 对应的进程不是 zellij server）")
    return session, opts["--sessions-dir"], opts["--jobs-dir"], opts["--muted-file"], opts["--hidden-file"]


def main():
    session_name, sessions_dir, jobs_dir, muted_file, hidden_file = parse_args(sys.argv[1:])
    records = live_records(sessions_dir)
    jobs = read_jobs(jobs_dir)

    # 能说明一个 job 在不在跑的进程：它的 bg 进程，和在前台跑着同一个会话的 interactive 进程（viewer 不算）
    bg_of_job, fg_of_session = {}, {}
    for rec in records:
        if rec.get("kind") == "bg" and rec.get("jobId"):
            bg_of_job.setdefault(rec["jobId"], []).append(rec)
        elif rec.get("kind") == "interactive" and not rec.get("parkedJobId") and rec.get("sessionId"):
            fg_of_session.setdefault(rec["sessionId"], []).append(rec)

    def job_view(job_id):
        st = jobs[job_id]
        recs = list(bg_of_job.get(job_id, []))
        for sid in {st.get("sessionId"), st.get("resumeSessionId")} - {None}:
            recs += fg_of_session.get(sid, [])
        return {
            "state": state_of(recs),
            "name": st.get("name") or job_id,
            "key": f"session:{st['sessionId']}" if st.get("sessionId") else f"job:{job_id}",
            "viewer": False,
        }

    by_pane = {}
    for rec in records:
        if rec.get("kind") != "interactive":
            continue
        pane, session = zellij_env(rec["pid"])
        if pane is None or session != session_name:
            continue
        # 同一个 pane 里有多个（比如在 claude 的 Bash 里又起了一个），取最晚启动的
        if pane in by_pane and by_pane[pane].get("startedAt", 0) >= rec.get("startedAt", 0):
            continue
        by_pane[pane] = rec

    panes = {}
    for pane, rec in by_pane.items():
        parked = rec.get("parkedJobId")
        if parked in jobs:
            view = job_view(parked)
        else:
            view = {"state": state_of([rec]), "name": rec.get("name") or rec.get("sessionId", "")[:8],
                    "key": "session:" + rec.get("sessionId", str(rec["pid"]))}
        view["viewer"] = bool(parked)
        panes[pane] = view

    # 有名字的 job，重名时取最近更新的
    named = {}
    for job_id, st in sorted(jobs.items(), key=lambda kv: kv[1].get("updatedAt") or ""):
        if st.get("name"):
            named[st["name"]] = job_view(job_id)

    views = list(panes.values()) + list(named.values())
    running = {v["key"] for v in views if v["state"] == "working"}
    muted = read_keys(muted_file)
    if running & set(muted):
        muted = update_keys(muted_file, lambda keys: [k for k in keys if k not in running])
    hidden = set(read_keys(hidden_file))
    for v in views:
        v["muted"] = v["key"] in muted
        v["hidden"] = v["key"] in hidden

    json.dump({"panes": panes, "jobs": named}, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
