//! zellij 后台插件：把每个 pane 里 claude 会话的状态写到 pane 标题上，并在 tab 名后面汇总。
//! 状态来自 probe/claude_panes.py（读 Claude Code 的会话注册表：进程在不在跑），插件定时调用它。

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

use zellij_claude_status::*;
use zellij_tile::prelude::*;

/// 探测脚本多少个周期没返回，就当它丢了、重新发。
const PROBE_TIMEOUT_TICKS: u32 = 10;
const TAB_LOG_LEN: usize = 40;
/// `zellij pipe --name claude-status-dump -- x` 打印插件看到的 tab 名、pane 标题和内部状态（排查和测试用；不带 payload 插件不回）。
const DUMP_PIPE: &str = "claude-status-dump";
/// `zellij pipe --name claude-status-stop`：把改过的 pane 名、tab 名还原，然后卸掉自己（重新加载插件才恢复）。
const STOP_PIPE: &str = "claude-status-stop";
/// 收起 / 取消收起有焦点的 pane 上的会话（显示 👌）。config.kdl 里 `bind "Alt q" { MessagePlugin { name "claude-status-mute"; }; }`
/// （不写插件地址 = 广播给所有插件，不管当前跑的是哪次加载的实例都能收到）；也可以 `zellij pipe --name claude-status-mute`。
const MUTE_PIPE: &str = "claude-status-mute";
/// 隐藏 / 取消隐藏有焦点的 pane 上的会话（只显示名字、不计数、不变色，不自动取消）。config.kdl 里绑在 `Alt Shift q`，同样是广播。
const HIDE_PIPE: &str = "claude-status-hide";

#[derive(Default)]
struct State {
    probe_argv: Vec<String>,
    /// probe/mute.py 的命令行（不含 toggle | toggle-hidden <key>）
    mute_argv: Vec<String>,
    interval: f64,
    granted: bool,
    session: Option<String>,
    mode: InputMode,
    tabs: Vec<TabInfo>,
    manifest: Option<PaneManifest>,
    /// tab_id → 这个 tab 的原名和本插件最近设过的名字
    tab_names: HashMap<usize, TabNames>,
    /// 终端 pane id → 这个 pane 里的 claude
    claudes: HashMap<u32, Claude>,
    /// 有名字的 job（agents view 的 pane 按标题在这里找会话）
    jobs: HashMap<String, Claude>,
    have_probe: bool,
    titles: Titles,
    cleaned_up: bool,
    /// 已经把 claude pane 上 11-06 ~ 11-09 版本留下的边框覆盖色清过一次（见 `clear_old_highlights`）
    old_highlights_cleared: bool,
    /// 探测脚本已经跑了几个周期；0 = 没在跑
    probe_ticks: u32,
    last_error: Option<String>,
    /// 最近的 tab 事件（收到的名字、发出的改名），dump 里输出，排查用
    tab_log: VecDeque<String>,
    stopped: bool,
}

register_plugin!(State);

impl ZellijPlugin for State {
    fn load(&mut self, configuration: BTreeMap<String, String>) {
        let python = configuration
            .get("python")
            .cloned()
            .unwrap_or_else(|| "/usr/bin/python3".into());
        let Some(probe) = configuration.get("probe").cloned() else {
            self.last_error = Some("配置里缺少 probe（claude_panes.py 的绝对路径）".into());
            eprintln!("zellij-claude-status: missing `probe` in plugin configuration");
            return;
        };
        let mute = configuration.get("mute").cloned().unwrap_or_else(|| {
            std::path::Path::new(&probe).with_file_name("mute.py").to_string_lossy().into_owned()
        });
        self.probe_argv = vec![python.clone(), probe];
        self.mute_argv = vec![python, mute];
        if let Some(file) = configuration.get("muted_file") {
            self.probe_argv.extend(["--muted-file".into(), file.clone()]);
            self.mute_argv.extend(["--muted-file".into(), file.clone()]);
        }
        if let Some(file) = configuration.get("hidden_file") {
            self.probe_argv.extend(["--hidden-file".into(), file.clone()]);
            self.mute_argv.extend(["--hidden-file".into(), file.clone()]);
        }
        if let Some(dir) = configuration.get("sessions_dir") {
            self.probe_argv.extend(["--sessions-dir".into(), dir.clone()]);
        }
        if let Some(dir) = configuration.get("jobs_dir") {
            self.probe_argv.extend(["--jobs-dir".into(), dir.clone()]);
        }
        self.interval = configuration
            .get("interval")
            .and_then(|s| s.parse().ok())
            .unwrap_or(1.0);
        request_permission(&[
            PermissionType::ReadApplicationState,
            PermissionType::ChangeApplicationState,
            PermissionType::RunCommands,
            PermissionType::ReadCliPipes,
        ]);
        subscribe(&[
            EventType::PermissionRequestResult,
            EventType::ModeUpdate,
            EventType::TabUpdate,
            EventType::PaneUpdate,
            EventType::Timer,
            EventType::RunCommandResult,
        ]);
    }

    fn update(&mut self, event: Event) -> bool {
        match event {
            Event::PermissionRequestResult(PermissionStatus::Granted) => {
                self.granted = true;
                set_timeout(0.1);
            },
            Event::PermissionRequestResult(PermissionStatus::Denied) => {
                self.last_error = Some("权限被拒绝".into());
            },
            Event::ModeUpdate(mode_info) => {
                self.mode = mode_info.mode;
                if mode_info.session_name.is_some() {
                    self.session = mode_info.session_name;
                }
            },
            Event::TabUpdate(tabs) => {
                // TabUpdate 很频繁（每次重绘都有），只在名字变了时记
                if tabs.iter().map(|t| &t.name).ne(self.tabs.iter().map(|t| &t.name)) {
                    let names: Vec<&str> = tabs.iter().map(|t| t.name.as_str()).collect();
                    self.log_tab(format!("TabUpdate {names:?}"));
                }
                let alive: HashSet<usize> = tabs.iter().map(|t| t.tab_id).collect();
                self.tab_names.retain(|id, _| alive.contains(id));
                self.tabs = tabs;
            },
            Event::PaneUpdate(manifest) => {
                let own_id = get_plugin_ids().plugin_id;
                // 运行中的会话没法再加载后台插件（只在会话启动时加载 load_plugins），
                // 用 `zellij pipe --plugin` 拉起来会是一个浮动 pane：发现自己可见就藏起来，和后台插件一样（都是隐藏 pane）
                if manifest.panes.values().flatten().any(|p| p.is_plugin && p.id == own_id && !p.is_suppressed) {
                    hide_self();
                }
                self.manifest = Some(manifest);
                // agents view 的 pane 刚还原在等原始标题：立刻处理，让它尽快改回去（只在这种时候，改完就不再触发）
                if self.titles.peeking() {
                    self.flush();
                }
            },
            Event::Timer(_) => self.tick(),
            Event::RunCommandResult(exit_code, stdout, stderr, context) => match context.get("source").map(String::as_str) {
                Some("probe") => {
                    self.probe_ticks = 0;
                    self.on_probe(exit_code, &stdout, &stderr);
                },
                Some("mute") => {
                    let out = String::from_utf8_lossy(if exit_code == Some(0) { &stdout } else { &stderr });
                    self.log_tab(format!("{} {:?}: {}", context.get("cmd").map_or("toggle", String::as_str), context.get("key"), out.trim()));
                    // 立刻重新探测，不等下一个周期
                    if self.probe_ticks == 0 {
                        self.start_probe();
                    }
                },
                _ => {},
            },
            _ => {},
        }
        // 后台运行没有 pane，不需要重绘
        false
    }

    fn pipe(&mut self, pipe_message: PipeMessage) -> bool {
        // `zellij pipe -- x` 会送来两条：先是 payload，再是一条 payload 为空的「输入结束」（实测）；快捷键只送一条、payload 为空
        if matches!(pipe_message.source, PipeSource::Cli(_)) && pipe_message.payload.is_none() {
            return false;
        }
        if pipe_message.name == MUTE_PIPE && !self.stopped {
            self.toggle("toggle");
        }
        if pipe_message.name == HIDE_PIPE && !self.stopped {
            self.toggle("toggle-hidden");
        }
        let stopping = pipe_message.name == STOP_PIPE;
        if stopping {
            self.stop();
        }
        if pipe_message.name == DUMP_PIPE || stopping {
            if let PipeSource::Cli(pipe_id) = &pipe_message.source {
                cli_pipe_output(pipe_id, &self.dump());
            }
        }
        // 名字还原完就把自己卸掉，不在内存里留一个停用的实例（重新加载时旧实例就是这么走的）
        if stopping {
            close_self();
        }
        false
    }

    fn render(&mut self, _rows: usize, _cols: usize) {
        println!("zellij-claude-status");
        println!("session: {:?}  granted: {}", self.session, self.granted);
        println!("claude panes: {}", self.claudes.len());
        let ids: Vec<usize> = self.tabs.iter().map(|t| t.tab_id).collect();
        println!("tab ids: {ids:?}");
        if let Some(e) = &self.last_error {
            println!("error: {e}");
        }
    }
}

impl State {
    /// 标题和 tab 名都是 zellij 最近一次推过来的，也就是屏幕上实际显示的。
    fn dump(&self) -> String {
        let mut panes: Vec<_> = self
            .manifest
            .iter()
            .flat_map(|m| m.panes.iter())
            .flat_map(|(&tab, ps)| ps.iter().filter(|p| !p.is_plugin).map(move |p| (tab, p)))
            .map(|(tab, p)| serde_json::json!({"id": p.id, "tab": tab, "title": p.title}))
            .collect();
        panes.sort_by_key(|p| p["id"].as_u64());
        let tabs: Vec<_> = self.tabs.iter().map(|t| &t.name).collect();
        let tab_ids: Vec<_> = self.tabs.iter().map(|t| t.tab_id).collect();
        let mut viewed: Vec<u32> = self.viewed_panes().into_iter().collect();
        viewed.sort_unstable();
        let out = serde_json::json!({
            "session": self.session,
            "granted": self.granted,
            "have_probe": self.have_probe,
            "tabs": tabs,
            "tab_ids": tab_ids,
            "tab_log": self.tab_log,
            "panes": panes,
            // 插件认定的有焦点的 pane（Alt q 作用的对象；正常只有一个，藏着的浮动 pane 不算）
            "viewed": viewed,
            "claude_panes": self.claudes.len(),
            "jobs": self.jobs.len(),
            "error": self.last_error,
            "stopped": self.stopped,
        });
        format!("{out}\n")
    }

    fn log_tab(&mut self, line: String) {
        if cfg!(feature = "debug-log") {
            eprintln!("zcs: {line}");
        }
        if self.tab_log.len() == TAB_LOG_LEN {
            self.tab_log.pop_front();
        }
        self.tab_log.push_back(line);
    }

    fn stop(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        for id in self.titles.take_renamed() {
            rename_terminal_pane(id, "");
        }
        // 只还原本插件改过名的 tab（单 pane 自动标题那种 tab 插件没碰过，不能按它报上来的名字去写）
        for tab in &self.tabs {
            let Some(names) = self.tab_names.get(&tab.tab_id).filter(|n| n.touched()) else { continue };
            let base = names.base.as_deref().unwrap_or_else(|| strip_suffix(&tab.name));
            if tab.name != base {
                rename_tab_with_id(tab.tab_id as u64, base);
            }
        }
        self.log_tab("stopped".into());
    }

    fn tick(&mut self) {
        if self.stopped {
            return; // 不再 set_timeout，定时器就此停下
        }
        if self.probe_ticks > 0 {
            self.probe_ticks += 1;
            if self.probe_ticks > PROBE_TIMEOUT_TICKS {
                self.probe_ticks = 0;
            }
        }
        if self.probe_ticks == 0 {
            self.start_probe();
        }
        set_timeout(self.interval);
    }

    fn start_probe(&mut self) {
        // 会话名原来只从 ModeUpdate 来，zellij 0.45 不一定给后台插件发（模式没变过就收不到，实测）：
        // 没有时把 zellij server 的 pid 交给探测脚本，它从 server 的命令行取会话名
        let zellij_pid = get_plugin_ids().zellij_pid.to_string();
        let mut argv: Vec<&str> = self.probe_argv.iter().map(String::as_str).collect();
        match &self.session {
            Some(session) => argv.extend(["--session", session]),
            None => argv.extend(["--zellij-pid", &zellij_pid]),
        }
        run_command(&argv, BTreeMap::from([("source".into(), "probe".into())]));
        self.probe_ticks = 1;
    }

    /// 切换有焦点的 pane 上的会话：`toggle` 收起 / 取消收起，`toggle-hidden` 隐藏 / 取消隐藏（mute.py 的子命令）。
    fn toggle(&mut self, cmd: &str) {
        let viewed = self.viewed_panes();
        let Some(key) = viewed.iter().find_map(|&id| self.titles.key(id)).map(str::to_owned) else {
            self.log_tab(format!("{cmd}: 有焦点的 pane 上没有 claude 会话"));
            return;
        };
        let mut argv: Vec<&str> = self.mute_argv.iter().map(String::as_str).collect();
        argv.extend([cmd, &key]);
        run_command(
            &argv,
            BTreeMap::from([("source".into(), "mute".into()), ("cmd".into(), cmd.into()), ("key".into(), key.clone())]),
        );
    }

    fn on_probe(&mut self, exit_code: Option<i32>, stdout: &[u8], stderr: &[u8]) {
        if exit_code != Some(0) {
            self.last_error = Some(format!(
                "probe 退出码 {exit_code:?}: {}",
                String::from_utf8_lossy(stderr).trim()
            ));
            return;
        }
        match serde_json::from_slice::<ProbeOutput>(stdout) {
            Ok(out) => {
                self.claudes = out
                    .panes
                    .into_iter()
                    .filter_map(|(id, c)| Some((id.parse().ok()?, c)))
                    .collect();
                self.jobs = out.jobs;
                self.have_probe = true;
                self.last_error = None;
                self.flush();
            },
            Err(e) => self.last_error = Some(format!("probe 输出解析失败: {e}")),
        }
    }

    /// 正被看着的终端 pane：当前 tab 里有焦点的那个（PaneManifest 按 tab 位置分组）。
    /// 浮动层藏着时它的焦点 pane 也报 is_focused，按浮动层可不可见只取一层（见 `focused_panes`）。
    fn viewed_panes(&self) -> HashSet<u32> {
        let Some(tab) = self.tabs.iter().find(|t| t.active) else { return HashSet::new() };
        let panes: Vec<FocusInfo> = self
            .manifest
            .iter()
            .filter_map(|m| m.panes.get(&tab.position))
            .flatten()
            .map(|p| FocusInfo { id: p.id, is_plugin: p.is_plugin, is_focused: p.is_focused, is_floating: p.is_floating })
            .collect();
        focused_panes(&panes, tab.are_floating_panes_visible)
    }

    /// 真正改名的地方，每个探测周期只调一次（外加 agents view 的 pane 等原始标题时）。
    /// 不在每个 TabUpdate / PaneUpdate 里改：zellij 推来的快照可能比实际滞后，事件驱动地改名会和
    /// 滞后的快照来回拉锯；按周期改，插件发出的操作数就有上限。
    fn flush(&mut self) {
        if self.stopped || !self.granted || !self.have_probe {
            return;
        }
        let viewed = self.viewed_panes();
        let Some(manifest) = &self.manifest else { return };
        if self.mode != InputMode::RenamePane {
            let alive = manifest.panes.values().flatten().filter(|p| !p.is_plugin).map(|p| p.id).collect();
            self.titles.retain(&alive);
            for p in manifest.panes.values().flatten().filter(|p| !p.is_plugin) {
                let viewed = viewed.contains(&p.id);
                let action = self.titles.pane(p.id, &p.title, viewed, self.claudes.get(&p.id), &self.jobs);
                match action {
                    Action::Rename(name) => rename_terminal_pane(p.id, &name),
                    Action::Restore => rename_terminal_pane(p.id, ""),
                    // 插件上次没停干净（崩溃）留下的名字：启动后清一次。对本来就没改名的 pane 是空操作
                    Action::Nothing if !self.cleaned_up && looks_like_ours(&p.title) && !self.titles.is_renamed(p.id) => {
                        rename_terminal_pane(p.id, "");
                    },
                    Action::Nothing => {},
                }
            }
            self.cleaned_up = true;
            self.clear_old_highlights();
        }
        self.flush_tabs();
    }

    /// 11-06 ~ 11-09 的版本用 `highlight_and_unhighlight_panes` 给举手的 pane 加过边框覆盖色（11-09 起不再变色，
    /// 见 docs/design.md 第 3.7 节）。旧实例经 reload.sh 停用时会自己恢复；它崩溃了就会留着，所以新实例启动后把 claude pane 的覆盖色清一次。
    /// 只碰 claude pane：命令 pane 退出码的红框之类不动。
    fn clear_old_highlights(&mut self) {
        if self.old_highlights_cleared {
            return;
        }
        let Some(manifest) = &self.manifest else { return };
        let claude_panes: Vec<PaneId> = manifest
            .panes
            .values()
            .flatten()
            .filter(|p| !p.is_plugin && self.titles.kind(p.id).is_some())
            .map(|p| PaneId::Terminal(p.id))
            .collect();
        self.old_highlights_cleared = true;
        if !claude_panes.is_empty() {
            self.log_tab(format!("clear old highlights {claude_panes:?}"));
            highlight_and_unhighlight_panes(vec![], claude_panes);
        }
    }

    /// tab 名 = 原名 + 本 tab 各状态的个数。按 `tab_id` 改名（0.44 起有；0.45 的 `rename_tab` 按显示位置，
    /// 0.43 按内部 index —— 插件以前只能自己跟踪 index、改完等确认，对不上就停用 tab 改名，升到 0.45 后这套反而出错）。
    fn flush_tabs(&mut self) {
        if self.stopped || self.mode == InputMode::RenameTab {
            return;
        }
        let Some(manifest) = &self.manifest else { return };
        let mut renames = Vec::new();
        {
            // 每个 tab 位置上：各状态的计数，和平铺的终端 pane 的标题（判断 0.45 的单 pane 自动标题）
            let mut counts: HashMap<usize, Counts> = HashMap::new();
            let mut content_titles: HashMap<usize, Vec<(u32, &str)>> = HashMap::new();
            for (&pos, panes) in &manifest.panes {
                for p in panes.iter().filter(|p| !p.is_plugin && !p.is_suppressed) {
                    if let Some(kind) = self.titles.kind(p.id) {
                        counts.entry(pos).or_default().add(kind);
                    }
                    if !p.is_floating {
                        content_titles.entry(pos).or_default().push((p.id, &p.title));
                    }
                }
            }
            for tab in &self.tabs {
                // CLI 的 rename-tab 先清空再写入：空名是过渡状态，这时改名会盖掉用户正要写入的名字
                if tab.name.is_empty() {
                    continue;
                }
                let titles = content_titles.get(&tab.position).map(Vec::as_slice).unwrap_or_default();
                if is_single_pane_title(&tab.name, titles, &self.titles) {
                    continue;
                }
                let names = self.tab_names.entry(tab.tab_id).or_default();
                names.observe(&tab.name);
                let want = names.want(counts.get(&tab.position).copied().unwrap_or_default());
                if tab.name != want {
                    names.mark_set(&want);
                    renames.push((tab.tab_id, tab.name.clone(), want));
                }
            }
        }
        for (id, old, want) in renames {
            rename_tab_with_id(id as u64, &want);
            self.log_tab(format!("rename tab {id} {old:?} -> {want:?}"));
        }
    }
}
