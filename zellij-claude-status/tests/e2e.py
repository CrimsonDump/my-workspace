#!/usr/bin/env python3
"""端到端测试：在隔离的 zellij 会话里加载插件，用假的会话注册表和 job 驱动，检查 pane 名和 tab 名。

隔离方式：ZELLIJ_SOCKET_DIR、XDG_CACHE_HOME 都指向 --workdir，`zellij ls` 看不到测试会话，
权限缓存也写在 workdir 里。pane 里跑 `sleep` 冒充 claude 进程（它的环境里有 ZELLIJ_PANE_ID），
注册表是 workdir/sessions/<pid>.json、job 是 workdir/jobs/<id>/state.json 的假数据（只有名字和 sessionId），不调模型。
每个 pane 都循环把 workdir/titles/<名字> 的内容设成终端标题，和真的 Claude 一样（默认「✳ <名字>」）；
名字以 v 开头的 pane 冒充 agents view：没有注册表记录，标题是它正在看的会话。

用法：python3 tests/e2e.py --workdir <空目录> --sockdir <短路径> --wasm <插件 wasm 路径>
--sockdir 要短：unix socket 路径有约 108 字节上限，zellij 按它倒推会话名能多长，路径太长会报
「session name must be less than 0 characters」。
"""
import argparse
import json
import os
import pty
import re
import shutil
import subprocess
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROBE = os.path.join(ROOT, "probe", "claude_panes.py")


class Zellij:
    def __init__(self, workdir, sockdir, wasm, name, load_plugin):
        self.workdir, self.wasm, self.name = workdir, wasm, name
        self.sessions = os.path.join(workdir, "sessions")
        self.muted_file = os.path.join(workdir, "muted.json")
        self.hidden_file = os.path.join(workdir, "hidden.json")
        self.jobs = os.path.join(workdir, "jobs")
        self.pids = os.path.join(workdir, "pids")
        self.titles = os.path.join(workdir, "titles")
        for d in (self.sessions, self.jobs, self.pids, self.titles, os.path.join(workdir, "cache", "zellij"), sockdir):
            os.makedirs(d, exist_ok=True)
        self.agents_sh = os.path.join(workdir, "agents.sh")
        with open(self.agents_sh, "w") as f:
            f.write('echo $$ > "$1/pids/$2"\n'
                    'while :; do printf \'\\033]0;%s\\007\' "$(cat "$1/titles/$2" 2>/dev/null)"; sleep 0.2; done\n')
        self.bg_procs = {}  # job id → 冒充它 bg 进程的 sleep
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("ZELLIJ")}
        self.env.update(
            TERM="xterm-256color",
            ZELLIJ_SOCKET_DIR=sockdir,
            XDG_CACHE_HOME=os.path.join(workdir, "cache"),
        )
        with open(os.path.join(workdir, "cache", "zellij", "permissions.kdl"), "w") as f:
            # 键是插件路径本身，不带 file: 前缀（RunPluginLocation::File 的 Display 只输出路径）
            f.write(f'"{wasm}" {{\n    ReadApplicationState\n    ChangeApplicationState\n    RunCommands\n    ReadCliPipes\n}}\n')
        self.config = os.path.join(workdir, f"{name}.config.kdl")
        plugin_block = self.plugin_kdl() if load_plugin else ""
        with open(self.config, "w") as f:
            f.write(
                "show_startup_tips false\nshow_release_notes false\nsession_serialization false\n"
                # 不带命令开的 pane（浮动 pane 那一步）用 sh：用户的登录 shell 起得慢
                'default_shell "sh"\n'
                f"load_plugins {{\n{plugin_block}}}\n"
                # 和 scripts/install.py 写进用户 config.kdl 的绑定一样
                'keybinds {\n    shared_except "locked" {\n'
                '        bind "Alt q" { MessagePlugin { name "claude-status-mute"; }; }\n'
                '        bind "Alt Shift q" { MessagePlugin { name "claude-status-hide"; }; }\n    }\n}\n'
            )
        self.layout = os.path.join(workdir, f"{name}.layout.kdl")
        tabs = [("A", ["a1", "a2"]), ("B", ["b1"]), ("C", ["c1", "v1"])]
        with open(self.layout, "w") as f:
            f.write("layout {\n" + "".join(self.tab_kdl(t, ps, focus=(t == "A")) for t, ps in tabs) + "}\n")
        self.output = bytearray()

    def plugin_kdl(self):
        return (
            f'    "file:{self.wasm}" {{\n        probe "{PROBE}"\n'
            f'        sessions_dir "{self.sessions}"\n        jobs_dir "{self.jobs}"\n'
            f'        muted_file "{self.muted_file}"\n        hidden_file "{self.hidden_file}"\n        interval "0.3"\n    }}\n'
        )

    def plugin_conf(self):
        """`zellij pipe -c` / reload.sh 用的 k=v 形式（不含 probe）。"""
        return (f"sessions_dir={self.sessions},jobs_dir={self.jobs},muted_file={self.muted_file},"
                f"hidden_file={self.hidden_file},interval=0.3")

    def tab_kdl(self, tab, panes, focus=False):
        for p in panes:
            if not p.startswith("v"):
                self.set_title(p, f"✳ {p}")
        body = "".join(f'    pane command="sh" {{ args "{self.agents_sh}" "{self.workdir}" "{p}"; }}\n' for p in panes)
        return f'tab name="{tab}"{" focus=true" if focus else ""} {{\n{body}}}\n'

    def start(self):
        pid, fd = pty.fork()
        if pid == 0:
            os.execvpe("zellij", ["zellij", "--config", self.config, "--session", self.name, "--new-session-with-layout", self.layout], self.env)
        import fcntl, struct, termios
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 160, 0, 0))
        self.client_pid, self.fd = pid, fd
        threading.Thread(target=self.drain, daemon=True).start()

    def drain(self):
        while True:
            try:
                data = os.read(self.fd, 65536)
            except OSError:
                return
            if not data:
                return
            self.output += data

    def action(self, *args):
        try:
            return self._action(*args)
        except subprocess.TimeoutExpired:
            print(f"  zellij action {args} 超时")
            return None

    def _action(self, *args):
        return subprocess.run(["zellij", "--session", self.name, "action", *args], env=self.env,
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20)

    def pid_of(self, pane, timeout=10):
        path = os.path.join(self.pids, pane)
        deadline = time.time() + timeout
        while time.time() < deadline:
            if os.path.exists(path) and open(path).read().strip():
                return int(open(path).read())
            time.sleep(0.1)
        raise RuntimeError(f"pane {pane} 没起来")

    def write_record(self, pid, **fields):
        with open(f"/proc/{pid}/stat") as f:
            stat = f.read()
        rec = {"pid": pid, "procStart": stat[stat.rfind(")") + 2:].split()[19],
               "startedAt": int(time.time() * 1000), **fields}
        write_json(os.path.join(self.sessions, f"{pid}.json"), rec)

    def set_claude(self, pane, status, job=None, sid=None):
        """pane 里的交互会话；job = 它挂着的 bg job（parkedJobId，这时它是 viewer）；sid 默认 sid-<pane>。"""
        fields = {"kind": "interactive", "name": pane, "status": status, "sessionId": sid or f"sid-{pane}"}
        if job:
            fields["parkedJobId"] = job
        self.write_record(self.pid_of(pane), **fields)

    def set_job(self, job, name, bg_status=None):
        """job 的 state.json（sessionId 是 sid-<job>）；bg_status 不为空时用一个 sleep 冒充它的 bg 进程，写注册表记录。"""
        write_json(os.path.join(self.jobs, job, "state.json"),
                   {"state": "working", "tempo": "idle", "name": name, "sessionId": f"sid-{job}", "template": "bg",
                    "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
        if bg_status:
            proc = self.bg_procs.get(job) or subprocess.Popen(["sleep", "100000"])
            self.bg_procs[job] = proc
            self.write_record(proc.pid, kind="bg", jobId=job, name=name, status=bg_status, sessionId=f"sid-{job}")

    def set_title(self, pane, title):
        """设 pane 的终端标题（Claude 自己设的那个，或 agents view 转发的）。"""
        with open(os.path.join(self.titles, pane), "w") as f:
            f.write(title)

    def drop_claude(self, pane):
        os.remove(os.path.join(self.sessions, f"{self.pid_of(pane)}.json"))

    def pane_id(self, pane):
        """pane 里 sh 进程环境中的 ZELLIJ_PANE_ID。"""
        with open(f"/proc/{self.pid_of(pane)}/environ", "rb") as f:
            env = dict(e.split(b"=", 1) for e in f.read().split(b"\0") if b"=" in e)
        return int(env[b"ZELLIJ_PANE_ID"])

    def dump(self):
        """插件看到的状态：zellij 最近一次推给它的 tab 名和 pane 标题，即屏幕上显示的内容。"""
        # 插件还没加载完（首次编译 wasm 要 2 秒左右）时 pipe 会一直等，所以超时就当没拿到
        try:
            # stdin 必须接 /dev/null：zellij pipe 会读 stdin，继承终端时在后台进程组里（比如套了 timeout）会被 SIGTTIN 停住
            r = subprocess.run(["zellij", "--session", self.name, "pipe", "--name", "claude-status-dump", "--", "x"],
                               env=self.env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5)
        except subprocess.TimeoutExpired:
            return None
        # 重新加载后停下的旧实例也会回应，优先取还在运行的那个
        outs = [json.loads(l) for l in r.stdout.splitlines() if l.strip()]
        return next((o for o in outs if not o.get("stopped")), outs[-1] if outs else None)

    def wait_ready(self, timeout=30):
        deadline = time.time() + timeout
        while time.time() < deadline:
            d = self.dump()
            # 0.45 不一定给后台插件发 ModeUpdate（会话名原来从它来），以探测脚本跑通为准
            if d and d["granted"] and (d["session"] or d.get("have_probe")):
                return
            time.sleep(0.3)
        raise RuntimeError(f"插件没就绪，最后一次 dump: {d}")

    def snapshot(self, panes):
        d = self.dump()
        if d is None:
            return None, {}, None
        titles = {p["id"]: p["title"] for p in d["panes"]}
        return d["tabs"], {name: titles.get(self.pane_id(name)) for name in panes}, d

    def press_alt_q(self):
        """往 zellij 客户端的终端写 ESC q，就是按了 Alt+q —— 走真正的快捷键路径。"""
        os.write(self.fd, b"\x1bq")

    def press_alt_shift_q(self):
        """ESC Q 就是按了 Alt+Shift+q：zellij 比较按键时把大写字母归一成「小写 + Shift」，对上 "Alt Shift q" 的绑定。"""
        os.write(self.fd, b"\x1bQ")

    def mute_pipe(self):
        subprocess.run(["zellij", "--session", self.name, "pipe", "--name", "claude-status-mute", "--", "x"],
                       env=self.env, stdin=subprocess.DEVNULL, capture_output=True, timeout=10)

    def zellij_names(self):
        """zellij 自己报的 tab 名，以及被改过名的 pane（dump-layout 里带 name= 的）。插件卸掉之后用这个看。"""
        tabs = (self.action("query-tab-names").stdout or "").split("\n")
        layout = self.action("dump-layout").stdout.split("new_tab_template")[0]
        return [t for t in tabs if t], re.findall(r'pane [^\n]*name="([^"]*)"', layout)

    def stop(self):
        try:
            subprocess.run(["zellij", "kill-session", self.name], env=self.env, stdin=subprocess.DEVNULL,
                           capture_output=True, timeout=10)
        except subprocess.TimeoutExpired:
            FAILS.append(f"{self.name}: zellij server 无响应")
            print(f"  FAIL {self.name}: zellij server 无响应，强制结束")
        # 只认这个测试会话自己的 server（socket 路径在 --sockdir 下，中间一层是版本目录：0.43 是 0.43.1，0.45 是 contract_version_1），
        # 不会碰到别的 zellij
        sock = os.path.join(self.env["ZELLIJ_SOCKET_DIR"], "[^/]*", self.name)
        for pid in subprocess.run(["pgrep", "-f", f"zellij --server {sock}$"], capture_output=True,
                                  text=True).stdout.split():
            os.kill(int(pid), 9)
        try:
            os.kill(self.client_pid, 9)
        except OSError:
            pass
        for proc in self.bg_procs.values():
            proc.kill()


def write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f)
    os.replace(tmp, path)


FAILS = []


def expect(z, label, tabs=None, panes=None, timeout=6):
    """panes 里值为 None 表示「标题不是插件的格式」（claude 退出后应还原成 zellij 默认显示的内容）。"""
    deadline = time.time() + timeout
    while True:
        got_tabs, got_panes, raw = z.snapshot(list(panes or {}))
        ok_tabs = tabs is None or got_tabs == tabs
        ok_panes = all((got_panes.get(k) is not None and not looks_like_ours(got_panes[k])) if v is None
                       else got_panes.get(k) == v for k, v in (panes or {}).items())
        if ok_tabs and ok_panes:
            print(f"  ok   {label}: tabs={got_tabs} panes={got_panes}")
            return raw
        if time.time() > deadline:
            print(f"  FAIL {label}: tabs={got_tabs} (want {tabs}) panes={got_panes} (want {panes})")
            print(f"       插件状态: {json.dumps(raw, ensure_ascii=False, indent=1) if raw else raw}")
            FAILS.append(label)
            return raw
        time.sleep(0.3)


def wait_titles(z, want, timeout=15):
    """等插件看到的 pane 标题变成 want，再多等一秒（插件在下一个探测周期才记下原始标题）。"""
    deadline = time.time() + timeout
    while True:
        _, got, _ = z.snapshot(list(want))
        if got == want or time.time() > deadline:
            check(got == want, "插件收到了测试设的终端标题", f"{got}")
            time.sleep(1)
            return
        time.sleep(0.2)


def check(ok, label, detail):
    print(f"  {'ok  ' if ok else 'FAIL'} {label}: {detail}")
    if not ok:
        FAILS.append(label)


def check_no_floating(z, label):
    out = z.action("dump-layout")
    layout = out.stdout.split("new_tab_template")[0] if out else ""
    # 只认 `floating_panes {` 块；tab 行上的 hide_floating_panes=true 不算
    if re.search(r"^\s*floating_panes\s*\{", layout, re.M):
        FAILS.append(label)
        print(f"  FAIL {label}:\n{layout}")
    else:
        print(f"  ok   {label}")


def looks_like_ours(title):
    title = title.removeprefix("🔴")
    return any(title.startswith(g + " ") for g in "🔄✋👌🔕✅💤")


def muted_keys(z):
    try:
        return json.load(open(z.muted_file))
    except (OSError, ValueError):
        return []


def hidden_keys(z):
    try:
        return json.load(open(z.hidden_file))
    except (OSError, ValueError):
        return []


def scenario_main(workdir, sockdir, wasm):
    print("场景 1：会话启动时加载插件")
    z = Zellij(workdir, sockdir, wasm, "cstest-main", load_plugin=True)
    z.start()
    try:
        for p in ("a1", "a2", "b1", "c1", "v1"):
            z.pid_of(p)
        z.wait_ready()
        # 标题要先于注册表记录设好：真的 Claude pane 从一开始就是这个标题；插件改过名之后，pane 没焦点时标题再变它看不到
        # b1 挂着 bg job「paged」，显示的是那个会话的标题；a2 的标题是 Claude 起的话题，和注册表记录名不一样 —— 名字以标题为准
        z.set_title("b1", "✳ paged")
        z.set_title("a2", "✳ Fix bug")
        # 等插件真的收到新标题（还没改名时 dump 里就是原始标题）再写注册表：写死 sleep 1 在开发机忙的时候不够（11-09 新旧版本都偶发）
        wait_titles(z, {"b1": "✳ paged", "a2": "✳ Fix bug"})
        z.set_claude("a1", "busy")
        z.set_claude("a2", "idle")
        # b1 是 viewer，挂着 bg 会话 paged：bg 进程这一轮结束了（idle）
        z.set_job("j-paged", "paged", bg_status="idle")
        z.set_claude("b1", "idle", job="j-paged")
        z.set_claude("c1", "idle")
        # v1 是 agents view，正在看 SWA：REPL 答完了（✳）但后台命令还在跑，注册表 status=shell —— 算举手（11-06 起）
        z.set_job("j-swa", "SWA", bg_status="shell")
        z.set_title("v1", "✳ SWA")
        expect(z, "初始状态：在跑 🔄，其余举手 ✋（只剩后台命令在跑也举手）",
               tabs=["A 🔄1 ✋1", "B ✋1", "C ✋2"],
               panes={"a1": "🔄 a1", "a2": "✋ Fix bug", "b1": "✋ paged", "c1": "✋ c1", "v1": "✋ SWA"})

        # viewer 自己的 status 不算（实测停在挂上去之前的值），只看 bg 进程
        z.set_claude("b1", "busy", job="j-paged")
        time.sleep(1.5)
        expect(z, "viewer 的 status 不算", tabs=["A 🔄1 ✋1", "B ✋1", "C ✋2"], panes={"b1": "✋ paged"})
        z.set_job("j-paged", "paged", bg_status="busy")
        expect(z, "bg 会话跑起来", tabs=["A 🔄1 ✋1", "B 🔄1", "C ✋2"], panes={"b1": "🔄 paged"})
        z.set_job("j-paged", "paged", bg_status="waiting")
        expect(z, "等权限批准", tabs=["A 🔄1 ✋1", "B ✋1", "C ✋2"], panes={"b1": "✋ paged"})

        # Alt q 收起有焦点的 a1（tab A 的第一个 pane）。a1 正在跑：收起下个周期就被自动取消，不生效
        z.press_alt_q()
        time.sleep(1.5)
        expect(z, "在跑的会话按 Alt q 不生效", tabs=["A 🔄1 ✋1", "B ✋1", "C ✋2"], panes={"a1": "🔄 a1"})
        check(muted_keys(z) == [], "在跑的会话从收起列表里删掉了", f"muted={muted_keys(z)}")
        z.set_claude("a1", "idle")
        expect(z, "a1 停下：举手", tabs=["A ✋2", "B ✋1", "C ✋2"], panes={"a1": "✋ a1", "a2": "✋ Fix bug"})
        z.press_alt_q()
        expect(z, "Alt q 收起：👌、单独计数", tabs=["A ✋1 👌1", "B ✋1", "C ✋2"], panes={"a1": "👌 a1"})
        check(muted_keys(z) == ["session:sid-a1"], "收起按 sessionId 记", f"muted={muted_keys(z)}")
        z.press_alt_q()
        expect(z, "再按 Alt q 取消收起", tabs=["A ✋2", "B ✋1", "C ✋2"], panes={"a1": "✋ a1"})
        z.press_alt_q()
        expect(z, "再收起", tabs=["A ✋1 👌1", "B ✋1", "C ✋2"], panes={"a1": "👌 a1"})
        z.set_claude("a1", "busy")
        expect(z, "收起的会话跑起来：自动取消收起", tabs=["A 🔄1 ✋1", "B ✋1", "C ✋2"], panes={"a1": "🔄 a1"})
        check(muted_keys(z) == [], "跑起来之后收起列表清掉了", f"muted={muted_keys(z)}")
        z.set_claude("a1", "idle")
        expect(z, "再停下：重新举手，不再是 👌", tabs=["A ✋2", "B ✋1", "C ✋2"], panes={"a1": "✋ a1"})
        # Alt Shift q 隐藏 a1：只显示名字、不计数、不变色；跑起来也不自动取消，再按一次才恢复（11-06 起，给老是举手的常驻 bot 会话用）
        z.press_alt_shift_q()
        expect(z, "Alt Shift q 隐藏：只显示名字、不计数", tabs=["A ✋1", "B ✋1", "C ✋2"], panes={"a1": "a1"})
        check(hidden_keys(z) == ["session:sid-a1"], "隐藏按 sessionId 记", f"hidden={hidden_keys(z)}")
        z.set_claude("a1", "busy")
        time.sleep(1.5)
        expect(z, "隐藏的会话跑起来也只显示名字、不计数", tabs=["A ✋1", "B ✋1", "C ✋2"], panes={"a1": "a1"})
        check(hidden_keys(z) == ["session:sid-a1"], "跑起来不自动取消隐藏", f"hidden={hidden_keys(z)}")
        z.set_claude("a1", "idle")
        # 焦点挪到 a2：离开 a1 时重读标题，改回来还是只有名字
        z.action("focus-next-pane")
        expect(z, "离开隐藏的 pane：仍只显示名字", tabs=["A ✋1", "B ✋1", "C ✋2"],
               panes={"a1": "a1", "a2": "✋ Fix bug", "b1": "✋ paged"})
        z.action("focus-next-pane")
        time.sleep(0.5)
        z.press_alt_shift_q()
        expect(z, "再按 Alt Shift q 取消隐藏", tabs=["A ✋2", "B ✋1", "C ✋2"], panes={"a1": "✋ a1", "a2": "✋ Fix bug"})
        check(hidden_keys(z) == [] and muted_keys(z) == [], "取消隐藏后列表清空、没碰收起列表",
              f"hidden={hidden_keys(z)} muted={muted_keys(z)}")
        # 藏着的浮动 pane：zellij 对浮动层的焦点 pane 照样报 is_focused。11-18 用户的 main 会话里 Alt q 收起的是
        # 藏着的浮动 pane 上的会话，有焦点的平铺 pane 怎么按都不变。Alt q 只能作用于真正有焦点的那个（连按 4 次，碰运气过不了）
        z.set_title("f1", "✳ f1")
        # 不用 `new-pane -- 命令`：那样开的 pane 以命令行为名字，终端标题盖不过去；开个 shell 再 exec，和 layout 里的 pane 一样
        z.action("new-pane", "--floating")
        for _ in range(10):
            time.sleep(1)
            z.action("write-chars", f"exec sh {z.agents_sh} {z.workdir} f1\n")
            if os.path.exists(os.path.join(z.pids, "f1")):
                break
        z.pid_of("f1")
        wait_titles(z, {"f1": "✳ f1"})
        z.set_claude("f1", "idle")
        expect(z, "浮动 pane 里的会话举手", panes={"f1": "✋ f1"})
        z.action("toggle-floating-panes")  # 藏起来，焦点回到平铺层的 a1
        time.sleep(0.5)
        for i in range(2):
            z.press_alt_q()
            expect(z, f"藏着浮动 pane 时 Alt q 收起的是平铺层的焦点 pane（{i + 1}）", panes={"a1": "👌 a1", "f1": "✋ f1"})
            check(muted_keys(z) == ["session:sid-a1"], "收起的是 a1，不是浮动 pane", f"muted={muted_keys(z)}")
            z.press_alt_q()
            expect(z, f"再按恢复（{i + 1}）", panes={"a1": "✋ a1", "f1": "✋ f1"})
            check(muted_keys(z) == [], "恢复后收起列表清空", f"muted={muted_keys(z)}")
        z.drop_claude("f1")
        z.action("toggle-floating-panes")  # 显示并聚焦 f1，关掉它
        z.action("close-pane")
        expect(z, "关掉浮动 pane", tabs=["A ✋2", "B ✋1", "C ✋2"], panes={"a1": "✋ a1"})
        # 收起挂着 bg 会话的 pane（paged），用 CLI pipe；key 是 job 的 sessionId
        z.action("go-to-tab", "2")
        z.mute_pipe()
        expect(z, "收起 bg 会话", tabs=["A ✋2", "B 👌1", "C ✋2"],
               panes={"b1": "👌 paged", "a1": "✋ a1", "a2": "✋ Fix bug"})
        check(muted_keys(z) == ["session:sid-j-paged"], "bg 会话按 job 的 sessionId 记", f"muted={muted_keys(z)}")
        # 回到 tab A：b1 仍是收起
        z.action("go-to-tab", "1")
        expect(z, "换 tab 后收起的仍是 👌", panes={"b1": "👌 paged", "a1": "✋ a1", "c1": "✋ c1"})
        z.action("go-to-tab", "2")
        z.mute_pipe()
        expect(z, "取消收起 bg 会话", tabs=["A ✋2", "B ✋1", "C ✋2"], panes={"b1": "✋ paged"})
        z.action("go-to-tab", "1")
        expect(z, "取消收起后离开：仍是 ✋（不加红点，11-11 起）", panes={"b1": "✋ paged"})

        # 聚焦 agents view：照样显示状态，不跳回它自己的标题
        z.action("go-to-tab", "3")
        z.action("focus-next-pane")
        time.sleep(1.5)
        expect(z, "聚焦 agents view 时保持状态图标", tabs=["A ✋2", "B ✋1", "C ✋2"],
               panes={"v1": "✋ SWA", "a1": "✋ a1", "c1": "✋ c1"})
        # 只剩后台命令在跑（shell）的会话按 Alt q：收起后不会被当成「跑起来」自动取消；后台跑完、被唤醒（busy）才取消（11-06 起）
        z.press_alt_q()
        expect(z, "shell 的会话 Alt q 收起", tabs=["A ✋2", "B ✋1", "C ✋1 👌1"], panes={"v1": "👌 SWA"})
        time.sleep(1.5)
        check(muted_keys(z) == ["session:sid-j-swa"], "shell 的会话收起后不被自动取消", f"muted={muted_keys(z)}")
        z.set_job("j-swa", "SWA", bg_status="busy")
        expect(z, "后台跑完、被唤醒：自动取消收起", tabs=["A ✋2", "B ✋1", "C 🔄1 ✋1"], panes={"v1": "🔄 SWA"})
        check(muted_keys(z) == [], "被唤醒后收起列表清掉了", f"muted={muted_keys(z)}")
        z.set_job("j-swa", "SWA", bg_status="shell")
        expect(z, "又只剩后台命令：重新举手", tabs=["A ✋2", "B ✋1", "C ✋2"], panes={"v1": "✋ SWA"})
        # 在里面切到另一个会话 fgjob（没有 bg 进程，在 c1 里前台 resume 着、正在跑），离开：重新读标题，跟上新会话
        z.set_job("j-fg", "fgjob")
        z.set_claude("c1", "busy", sid="sid-j-fg")
        z.set_title("v1", "✳ fgjob")
        time.sleep(1)
        z.action("go-to-tab", "1")
        expect(z, "agents view 切到前台在跑的会话，离开后跟上", tabs=["A ✋2", "B ✋1", "C 🔄2"],
               panes={"v1": "🔄 fgjob", "c1": "🔄 c1"})
        z.set_claude("c1", "idle", sid="sid-j-fg")
        expect(z, "前台那个停下，agents view 里也举手", tabs=["A ✋2", "B ✋1", "C ✋2"],
               panes={"v1": "✋ fgjob", "c1": "✋ c1"})
        # 再进去回到列表页，离开：不是会话，不改名、不计数
        z.action("go-to-tab", "3")
        z.set_title("v1", "claude agents")
        time.sleep(1)
        z.action("go-to-tab", "1")
        expect(z, "agents view 回到列表页后不改名", tabs=["A ✋2", "B ✋1", "C ✋1"], panes={"v1": "claude agents"})

        # 关掉第一个 tab：B、C 的位置前移，index 不变 —— 这是 zellij 0.43 rename_tab 的坑
        z.action("close-tab")
        expect(z, "关掉 A", tabs=["B ✋1", "C ✋1"])
        z.set_claude("c1", "busy")
        expect(z, "关 tab 之后改 C 的名字，不能改到 B 头上", tabs=["B ✋1", "C 🔄1"], panes={"c1": "🔄 c1"})

        d_layout = os.path.join(workdir, "d.layout.kdl")
        with open(d_layout, "w") as f:
            f.write("layout {\n" + z.tab_kdl("D", ["d1"]) + "}\n")
        z.action("new-tab", "--layout", d_layout)
        z.pid_of("d1")
        wait_titles(z, {"d1": "✳ d1"})
        z.set_claude("d1", "waiting")
        expect(z, "新开的 tab", tabs=["B ✋1", "C 🔄1", "D ✋1"], panes={"d1": "✋ d1"})

        z.drop_claude("c1")
        expect(z, "claude 退出后 pane 名还原、计数清掉", tabs=["B ✋1", "C", "D ✋1"], panes={"c1": None})

        # 用户自己改 tab 名：以新名字为底继续加后缀
        z.action("go-to-tab", "1")
        z.action("rename-tab", "Build")
        z.set_job("j-paged", "paged", bg_status="busy")
        expect(z, "用户改过的 tab 名保留", tabs=["Build 🔄1", "C", "D ✋1"], panes={"b1": "🔄 paged"})

        # 没命名、只有一个 pane 的 tab：0.45 在「只画标题」的边框样式（0.45 默认）下，报给插件的 tab 名就是那个 pane 的标题，
        # 插件不能把它当原名去改（会把 pane 标题冻成 tab 名）
        e_layout = os.path.join(workdir, "e.layout.kdl")
        with open(e_layout, "w") as f:
            z.set_title("e1", "✳ e1")
            f.write(f'layout {{\n    tab {{\n        pane command="sh" {{ args "{z.agents_sh}" "{z.workdir}" "e1"; }}\n    }}\n}}\n')
        z.action("new-tab", "--layout", e_layout)
        z.pid_of("e1")
        wait_titles(z, {"e1": "✳ e1"})
        z.set_claude("e1", "waiting")
        expect(z, "单 pane 的自动 tab 名不加后缀", tabs=["Build 🔄1", "C", "D ✋1", "✋ e1"], panes={"e1": "✋ e1"})
        z.action("go-to-tab", "1")

        subprocess.run(["zellij", "--session", z.name, "pipe", "--name", "claude-status-stop", "--", "x"],
                       env=z.env, stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
        z.set_claude("c1", "busy")  # 停下之后状态再变也不该再改名
        time.sleep(2)
        tabs, renamed = z.zellij_names()
        # 第 4 个是没命名的单 pane tab：插件没碰过它，zellij 报的是默认名或 pane 标题，只要不带插件的后缀
        check(tabs[:3] == ["Build", "C", "D"] and len(tabs) == 4 and not re.search(r" [🔄✋👌🔕]\d+$", tabs[3])
              and not renamed, "停用后 pane 名、tab 名全部还原", f"tabs={tabs} 还带名字的 pane={renamed}")
        check(z.dump() is None, "停用后插件卸掉了自己", f"dump={z.dump()}")
    finally:
        z.stop()


def scenario_loaded_late(workdir, sockdir, wasm):
    print("场景 2：插件加载前会话里就关过 tab（0.43 时 index 和位置会错开；0.45 按 tab_id 改名，照样改对）")
    z = Zellij(workdir, sockdir, wasm, "cstest-late", load_plugin=False)
    z.start()
    try:
        for p in ("a1", "a2", "b1", "c1", "v1"):
            z.pid_of(p)
        z.action("go-to-tab", "1")
        z.action("close-tab")
        time.sleep(1)  # 插件还没加载，没法用 dump 看；关 tab 是同步的，等一下就够
        z.set_claude("b1", "idle")
        z.set_claude("c1", "busy")
        # 会话已经在跑时，用 pipe 把插件拉起来（不带 pane，和 load_plugins 一样在后台）
        conf = f"probe={PROBE},{z.plugin_conf()}"
        subprocess.Popen(["zellij", "--session", z.name, "pipe", "--plugin", f"file:{wasm}",
                          "--plugin-configuration", conf, "--name", "start", "--", "x"],
                         env=z.env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        z.wait_ready()
        expect(z, "pane 名照常", panes={"b1": "✋ b1", "c1": "🔄 c1"})
        expect(z, "关过 tab 后 tab 名也改对（按 tab_id）", tabs=["B ✋1", "C 🔄1"])
        check_no_floating(z, "pipe 拉起的插件藏起来了，不留浮动 pane")
    finally:
        z.stop()


def scenario_reload(workdir, sockdir, wasm):
    print("场景 3：会话里关过 tab 之后重新加载插件（比如重新编译之后）")
    z = Zellij(workdir, sockdir, wasm, "cstest-reload", load_plugin=True)
    z.start()
    try:
        for p in ("a1", "a2", "b1", "c1", "v1"):
            z.pid_of(p)
        z.wait_ready()
        z.action("go-to-tab", "1")
        z.action("close-tab")
        expect(z, "关掉 A", tabs=["B", "C"])
        # 重新加载 = 停掉旧实例 + 用不同的 generation 拉起新实例（scripts/reload.sh 的做法）
        subprocess.run([os.path.join(ROOT, "scripts", "reload.sh"), z.name, wasm, z.plugin_conf()],
                       env=z.env, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
        z.wait_ready()
        z.set_claude("b1", "idle")
        z.set_claude("c1", "busy")
        expect(z, "重新加载后接着改名", tabs=["B ✋1", "C 🔄1"], panes={"c1": "🔄 c1"})
        r = subprocess.run(["zellij", "--session", z.name, "pipe", "--name", "claude-status-dump", "--", "x"],
                           env=z.env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=10)
        n = len([l for l in r.stdout.splitlines() if l.strip()])
        check(n == 1, "重新加载后只剩一个实例（旧的卸掉了）", f"回应 dump 的实例数 {n}")
        check_no_floating(z, "重新加载不留浮动 pane")
    finally:
        z.stop()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workdir", required=True)
    ap.add_argument("--sockdir", required=True)
    ap.add_argument("--wasm", required=True)
    args = ap.parse_args()
    wasm = os.path.abspath(args.wasm)
    if os.path.exists(args.workdir):
        shutil.rmtree(args.workdir)
    os.makedirs(args.workdir)
    scenario_main(os.path.join(args.workdir, "main"), args.sockdir, wasm)
    scenario_loaded_late(os.path.join(args.workdir, "late"), args.sockdir, wasm)
    scenario_reload(os.path.join(args.workdir, "reload"), args.sockdir, wasm)
    print("全部通过" if not FAILS else f"失败 {len(FAILS)} 项: {FAILS}")
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
