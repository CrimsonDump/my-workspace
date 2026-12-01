//! 不调用 zellij 宿主函数的纯逻辑：状态与标题、tab 后缀、pane 名的管理（含 agents view 的 pane）。
//! 单测在本机直接跑：`cargo test --lib --target x86_64-unknown-linux-gnu`。

use std::collections::{HashMap, HashSet, VecDeque};

use serde::Deserialize;

/// 会话状态，只有两种（用户 10-26 定的；probe/claude_panes.py 按进程的注册表 status 算好）：
/// Working = 在跑（busy）；Blocked = 其余所有情况，轮到你了（含答完了、只剩后台命令在跑的 shell，11-06 起）。
/// 不判断任务做完没有：看过、认为做完了的举手，用户自己按 Alt q 收起；老是举手、不想看的会话按 Alt Shift q 隐藏。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Working,
    /// 不认识的状态也当举手：宁可多提醒，不让整份输出解析失败
    #[serde(other)]
    Blocked,
}

/// 探测脚本报上来的一个 claude 会话（字段见 probe/claude_panes.py）。
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct Claude {
    pub state: Kind,
    pub name: String,
    /// 会话的稳定标识（"session:<sessionId>"），收起按它记
    #[serde(default)]
    pub key: String,
    /// 被用户收起（Alt q）：显示 👌、单独计数；会话下次跑起来时探测脚本自动取消
    #[serde(default)]
    pub muted: bool,
    /// 被用户隐藏（Alt Shift q，11-06 起）：只显示名字、不计数、不变色；不自动取消，再按一次才恢复
    #[serde(default)]
    pub hidden: bool,
    /// 这个 pane 的进程是挂着 bg 会话的显示壳（parkedJobId）：它显示的会话以 pane 标题为准
    #[serde(default)]
    pub viewer: bool,
}

#[derive(Debug, Deserialize)]
pub struct ProbeOutput {
    /// pane id → 这个 pane 里的会话
    pub panes: HashMap<String, Claude>,
    /// 有名字的 job：名字 → 会话。agents view 的 pane 和 viewer 按标题在这里找
    #[serde(default)]
    pub jobs: HashMap<String, Claude>,
}

/// pane 上显示的状态：探测结果的两种，加上被用户收起的、隐藏的。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shown {
    Working,
    Blocked,
    Muted,
    /// 只显示名字，不带 emoji、不计数、不变色
    Hidden,
}

impl Claude {
    pub fn shown(&self) -> Shown {
        // 隐藏压过收起：两个都开着时只显示名字
        match (self.hidden, self.muted, self.state) {
            (true, _, _) => Shown::Hidden,
            (false, true, _) => Shown::Muted,
            (false, false, Kind::Working) => Shown::Working,
            (false, false, Kind::Blocked) => Shown::Blocked,
        }
    }
}

/// 各状态的 emoji：在跑、举手、收起（收起用户 10-26 先选了 🔕，11-06 换成 👌 表示「看过了」）。只用 emoji，标题里不带文字。
/// 都是默认就以彩色 emoji 显示的单个码位，不需要变体选择符（VS16）。
pub const GLYPHS: [&str; 3] = ["🔄", "✋", "👌"];
/// 旧版本用过的：10-26 之前的 ✅（已完成）、💤（空闲），10-26 ~ 11-06 的收起 🔕。插件重启后清理残留的 pane 名时也要认
const OLD_GLYPHS: [&str; 3] = ["✅", "💤", "🔕"];

/// 11-09 ~ 11-11 的版本给不在焦点上的举手 pane 名字前加过红点（「🔴✋ 名字」），11-11 用户嫌丑撤掉了。
/// 插件重载后读到的「原始标题」可能是旧实例留下的这种名字，所以清理和取名时仍要认、要剥掉。
const OLD_ALERT: &str = "🔴";

fn glyph(shown: Shown) -> Option<&'static str> {
    match shown {
        Shown::Working => Some(GLYPHS[0]),
        Shown::Blocked => Some(GLYPHS[1]),
        Shown::Muted => Some(GLYPHS[2]),
        Shown::Hidden => None,
    }
}

/// pane 上要显示的标题：`<emoji> <名字>`；
/// 隐藏的只有名字（不还原成 Claude 自己的标题：那样开头会露出 Claude 的 ✳ / ◐）。
fn display(shown: Shown, name: &str) -> String {
    match glyph(shown) {
        Some(g) => format!("{g} {name}"),
        None => name.to_string(),
    }
}

/// 标题是不是本插件的格式（用于插件重启后清理残留的 pane 名）。
pub fn looks_like_ours(title: &str) -> bool {
    let title = title.strip_prefix(OLD_ALERT).unwrap_or(title);
    GLYPHS.iter().chain(&OLD_GLYPHS).any(|g| title.starts_with(&format!("{g} ")))
}

/// 每个 tab 的计数：在跑、举手、收起。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub working: usize,
    pub blocked: usize,
    pub muted: usize,
}

impl Counts {
    pub fn add(&mut self, shown: Shown) {
        match shown {
            Shown::Working => self.working += 1,
            Shown::Blocked => self.blocked += 1,
            Shown::Muted => self.muted += 1,
            Shown::Hidden => {},
        }
    }
}

const SUFFIX_GLYPHS: [char; 3] = ['🔄', '✋', '👌'];
/// 去后缀时也认旧版本的字形（第一版的 ◐ ●、10-26 之前的 ✅、11-06 之前的收起 🔕），免得旧版本留下的 tab 名被当成原名
const OLD_SUFFIX_GLYPHS: [char; 4] = ['◐', '●', '✅', '🔕'];

pub fn tab_suffix(c: Counts) -> String {
    let mut s = String::new();
    for (g, n) in SUFFIX_GLYPHS.iter().zip([c.working, c.blocked, c.muted]) {
        if n > 0 {
            s.push_str(&format!(" {g}{n}"));
        }
    }
    s
}

/// 去掉 tab 名末尾本插件加的后缀（` 🔄2 ✋1 ✅1` 这种），得到原名。
pub fn strip_suffix(name: &str) -> &str {
    let mut rest = name;
    loop {
        let Some(sp) = rest.rfind(' ') else { return rest };
        let token = &rest[sp + 1..];
        let mut chars = token.chars();
        let is_ours = matches!(chars.next(), Some(g) if SUFFIX_GLYPHS.contains(&g) || OLD_SUFFIX_GLYPHS.contains(&g))
            && !chars.as_str().is_empty()
            && chars.as_str().bytes().all(|b| b.is_ascii_digit());
        if !is_ours {
            return rest;
        }
        rest = &rest[..sp];
    }
}

/// Claude 自己设的终端标题是「<转圈字形> <会话名>」（✳ paged、◐ SWA）；agents view 打开某个会话时也转发这个标题，
/// 列表页是「… claude agents」。去掉开头那个单字形，剩下的就是会话名 —— 也是不装插件时 pane 上显示的名字。
/// 开头的 🔴 也剥掉：插件重载后，读到的「原始标题」可能是 11-09 ~ 11-11 旧实例留下的「🔴✋ 名字」。
pub fn name_in_title(title: &str) -> &str {
    let title = title.trim();
    let title = title.strip_prefix(OLD_ALERT).unwrap_or(title);
    if let Some((first, rest)) = title.split_once(' ') {
        let mut cs = first.chars();
        if let (Some(g), None) = (cs.next(), cs.next()) {
            if !g.is_alphanumeric() {
                return rest.trim();
            }
        }
    }
    title
}

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    Rename(String),
    /// 改回空名：zellij 就重新显示程序自己设的终端标题
    Restore,
    Nothing,
}

/// 管 pane 名。名字取自 pane 的原始终端标题（Claude 自己设的，去掉开头字形），只把开头换成状态 emoji
/// （用户 10-22：名字就用 claude session name，和不装插件时一样）。状态：pane 里是普通交互会话就用它自己的记录
/// （哪怕有同名的 job：前台 resume 的会话，job 那份是旧的）；是 viewer（挂着 bg 会话）或 agents view 就先按这个名字找 job，
/// 找不到再用注册表里这个 pane 的记录（parkedJobId 可能是过期的，见 docs/design.md）。
///
/// 改名之后 zellij 只报我们设的名字，原始标题就看不到了。名字和 agents view 里打开的会话基本只在 pane 有焦点时变
/// （/rename、在 agents view 里切会话），所以：有焦点时照样显示状态，但记一笔「可能变过」；失去焦点那一刻先还原、
/// 读到原始标题后再改回去（这次闪动只发生在刚离开的 pane 上）。
#[derive(Default)]
pub struct Titles {
    /// 本插件给每个 pane 最后设的名字。还原后也留着：滞后的快照里还会出现它，不能当成原始标题
    ours: HashMap<u32, String>,
    renamed: HashSet<u32>,
    /// 最近一次看到的原始终端标题
    raw: HashMap<u32, String>,
    /// 有过焦点、还没重新读原始标题的 pane
    stale: HashSet<u32>,
    /// 每个 pane 当前显示的状态（算 tab 计数用）
    kinds: HashMap<u32, Shown>,
    /// 每个 pane 上会话的 key（Alt q 收起的是有焦点 pane 上的这个会话）
    keys: HashMap<u32, String>,
    /// 本插件最近给每个 pane 设过的几个名字（`ours` 只留最后一个）：判断单 pane tab 的名字时用，见 `is_single_pane_title`
    history: HashMap<u32, VecDeque<String>>,
}

/// `Titles::history` 每个 pane 留几个
const PANE_HISTORY: usize = 4;

impl Titles {
    /// 一个终端 pane。`claude`：探测结果里这个 pane 的会话（有注册表记录的 claude 进程才有）。
    pub fn pane(
        &mut self,
        id: u32,
        title: &str,
        viewed: bool,
        claude: Option<&Claude>,
        jobs: &HashMap<String, Claude>,
    ) -> Action {
        if !self.renamed.contains(&id) && self.ours.get(&id).map_or(true, |o| o != title) {
            self.raw.insert(id, title.to_string());
            self.stale.remove(&id);
        }
        let name = self.raw.get(&id).map(|t| name_in_title(t)).filter(|n| !n.is_empty());
        let own = claude.filter(|c| !c.viewer);
        let Some(session) = own.or_else(|| name.and_then(|n| jobs.get(n))).or(claude) else {
            // 和 claude 无关的 pane，或 claude 退出了、agents view 回到了列表页
            self.kinds.remove(&id);
            self.keys.remove(&id);
            return if self.renamed.remove(&id) { Action::Restore } else { Action::Nothing };
        };
        self.keys.insert(id, session.key.clone());
        self.kinds.insert(id, session.shown());
        if viewed {
            self.stale.insert(id);
        } else if self.stale.contains(&id) {
            // 刚失去焦点：还原，等原始标题出来
            return if self.renamed.remove(&id) { Action::Restore } else { Action::Nothing };
        }
        let name = name.or(claude.map(|c| c.name.as_str())).unwrap_or_default();
        let want = display(session.shown(), name);
        self.renamed.insert(id);
        let action = if title == want { Action::Nothing } else { Action::Rename(want.clone()) };
        let history = self.history.entry(id).or_default();
        if history.back() != Some(&want) {
            if history.len() == PANE_HISTORY {
                history.pop_front();
            }
            history.push_back(want.clone());
        }
        self.ours.insert(id, want);
        action
    }

    /// 有 pane 刚还原、在等原始标题：这时插件在 PaneUpdate 里立刻处理，不等下一个探测周期。
    pub fn peeking(&self) -> bool {
        self.stale.iter().any(|id| !self.renamed.contains(id))
    }

    pub fn kind(&self, id: u32) -> Option<Shown> {
        self.kinds.get(&id).copied()
    }

    pub fn key(&self, id: u32) -> Option<&str> {
        self.keys.get(&id).map(String::as_str).filter(|k| !k.is_empty())
    }

    /// pane 关掉了：忘掉它。
    pub fn retain(&mut self, alive: &HashSet<u32>) {
        self.ours.retain(|id, _| alive.contains(id));
        self.renamed.retain(|id| alive.contains(id));
        self.raw.retain(|id, _| alive.contains(id));
        self.stale.retain(|id| alive.contains(id));
        self.kinds.retain(|id, _| alive.contains(id));
        self.keys.retain(|id, _| alive.contains(id));
        self.history.retain(|id, _| alive.contains(id));
    }

    /// 这个 pane 最近显示过 `name`：它的原始终端标题，或本插件最近设过的名字之一。
    pub fn was_shown(&self, id: u32, name: &str) -> bool {
        self.raw.get(&id).is_some_and(|t| t == name) || self.history.get(&id).is_some_and(|h| h.iter().any(|n| n == name))
    }

    /// 停用时要还原的 pane。
    pub fn take_renamed(&mut self) -> HashSet<u32> {
        std::mem::take(&mut self.renamed)
    }

    pub fn is_renamed(&self, id: u32) -> bool {
        self.renamed.contains(&id)
    }
}

/// 一个 tab 的名字（插件按 zellij 的 `tab_id` 记，0.44 起插件拿得到这个稳定 id，改名用 `rename_tab_with_id`）：
/// 不带后缀的原名，和本插件最近设过的几个名字。
#[derive(Clone, Debug, Default)]
pub struct TabNames {
    /// 不带后缀的原名；None = 还没见过这个 tab 的名字
    pub base: Option<String>,
    /// 本插件最近设过的几个名字（最新的在最后），用来判断名字是不是被别人改了
    pub recent: Vec<String>,
}

const RECENT_NAMES: usize = 4;

impl TabNames {
    /// 看到 TabUpdate 里的名字。是本插件最近设过的 = 自己改名的回声（zellij 的快照可能滞后，
    /// 晚到的快照里会是更早设的名字），不动；否则就是用户（或别的东西）改的，以它为新的原名。
    pub fn observe(&mut self, name: &str) {
        if !self.recent.iter().any(|n| n == name) {
            self.base = Some(strip_suffix(name).to_string());
        }
    }

    pub fn want(&self, counts: Counts) -> String {
        format!("{}{}", self.base.as_deref().unwrap_or_default(), tab_suffix(counts))
    }

    pub fn mark_set(&mut self, name: &str) {
        self.recent.retain(|n| n != name);
        self.recent.push(name.to_string());
        if self.recent.len() > RECENT_NAMES {
            self.recent.remove(0);
        }
    }

    /// 本插件改过这个 tab 的名字（停用时只还原这些）。
    pub fn touched(&self) -> bool {
        !self.recent.is_empty()
    }
}

/// zellij 0.45：边框只画标题（`pane_frame_style "titles"`，0.45 的默认）时，只有一个内容 pane、名字还是默认「Tab #N」的 tab，
/// 报给插件的名字是那个 pane 的标题（`Tab::single_pane_tab_name`），不是 tab 自己的名字。这种 tab 插件不碰：
/// 标题里已经带着状态 emoji；当成原名去改，会把 pane 标题冻成 tab 的名字。
/// `content`：这个 tab 里平铺的终端 pane 的 (id, 当前标题)（不含插件、隐藏、浮动 pane）。
/// zellij 推来的 TabUpdate 和 PaneUpdate 不同步：pane 刚被改名时，tab 名可能还是这个 pane 之前的标题（原始标题、插件上次设的名字），
/// 只和当前标题比会把它当成用户起的名字、加上后缀冻住（11-09 e2e 偶发一次；那天起拿到焦点时会去掉 🔴、多改一次名，更容易撞上）。
/// 所以这个 pane 最近显示过的名字也算。
pub fn is_single_pane_title(tab_name: &str, content: &[(u32, &str)], titles: &Titles) -> bool {
    matches!(content, [(id, title)] if *title == tab_name || titles.was_shown(*id, tab_name))
}

/// 当前 tab 里一个 pane 的焦点信息（取自 zellij 的 `PaneInfo`）。
#[derive(Clone, Copy, Debug)]
pub struct FocusInfo {
    pub id: u32,
    pub is_plugin: bool,
    pub is_focused: bool,
    pub is_floating: bool,
}

/// 当前 tab 里真正有焦点的终端 pane。zellij 的平铺层和浮动层各有自己的焦点，`PaneInfo::is_focused` 两层都会报：
/// 浮动 pane 藏起来（`are_floating_panes_visible` = false）时它照样是 true。zellij 自己按「浮动层可见就是浮动层的，
/// 否则是平铺层的」判断（`Tab::get_active_pane_id`），这里照做。11-18 之前两层的都算，Alt q 偶尔会收起藏着的浮动 pane 上的会话。
pub fn focused_panes(panes: &[FocusInfo], floating_visible: bool) -> HashSet<u32> {
    panes.iter().filter(|p| !p.is_plugin && p.is_focused && p.is_floating == floating_visible).map(|p| p.id).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claude(state: Kind, name: &str) -> Claude {
        Claude { state, name: name.into(), key: format!("k-{name}"), muted: false, hidden: false, viewer: false }
    }

    fn viewer(state: Kind, name: &str) -> Claude {
        Claude { viewer: true, ..claude(state, name) }
    }

    #[test]
    fn titles() {
        assert_eq!(name_in_title("✳ paged"), "paged");
        assert_eq!(name_in_title("◐ Zellij pane监控Claude session状态"), "Zellij pane监控Claude session状态");
        assert_eq!(name_in_title("SWA"), "SWA");
        assert_eq!(name_in_title("3 awaiting input · claude agents"), "3 awaiting input · claude agents");
        assert_eq!(name_in_title("中 文"), "中 文"); // 开头是字不是字形，不剥
        assert!(looks_like_ours("✋ paged") && looks_like_ours("👌 paged") && looks_like_ours("🔴✋ paged"));
        assert_eq!(name_in_title("🔴✋ paged"), "paged"); // 上一个实例留下的名字
        // 旧版本留下的名字也认，插件重启后清掉
        assert!(looks_like_ours("✅ paged") && looks_like_ours("💤 emp-7e") && looks_like_ours("🔕 paged"));
        assert!(!looks_like_ours("bash") && !looks_like_ours("✋paged") && !looks_like_ours("✳ Fix bug") && !looks_like_ours("🔴 x"));
    }

    #[test]
    fn probe_output_parses() {
        let out: ProbeOutput = serde_json::from_str(
            r#"{"panes": {"60": {"state": "working", "name": "mimo serve-api", "key": "session:a", "viewer": true}},
                "jobs": {"SWA": {"state": "something-new", "name": "SWA", "muted": true}}}"#,
        )
        .unwrap();
        assert_eq!(out.panes["60"].state, Kind::Working);
        assert!(out.panes["60"].viewer && !out.panes["60"].muted);
        // 不认识的状态当举手，不让整份输出解析失败；收起的显示成 👌
        assert_eq!(out.jobs["SWA"].state, Kind::Blocked);
        assert_eq!(out.jobs["SWA"].shown(), Shown::Muted);
        // 旧版探测脚本没有 hidden 字段：当作没隐藏
        assert!(!out.jobs["SWA"].hidden);
    }

    #[test]
    fn suffix_roundtrip() {
        let c = Counts { working: 2, blocked: 1, muted: 0 };
        assert_eq!(tab_suffix(c), " 🔄2 ✋1");
        assert_eq!(tab_suffix(Counts { working: 0, blocked: 0, muted: 3 }), " 👌3");
        assert_eq!(tab_suffix(Counts::default()), "");
        assert_eq!(strip_suffix("Tab #2 🔄2 ✋1 👌13"), "Tab #2");
        assert_eq!(strip_suffix("Tab #2 🔄2 ✋1 🔕13"), "Tab #2"); // 11-06 之前的收起
        assert_eq!(strip_suffix("Tab #2 🔄2 ✋1 ✅13"), "Tab #2"); // 10-26 之前的后缀
        assert_eq!(strip_suffix("Tab #2 ◐2 ✋1 ●13"), "Tab #2"); // 第一版的后缀
        assert_eq!(strip_suffix("Tab #2"), "Tab #2");
        // 用户自己的名字里碰巧有这些字符，但不是「字形+数字」的形式，保留
        assert_eq!(strip_suffix("build ✅"), "build ✅");
        assert_eq!(strip_suffix("v2 🔄x"), "v2 🔄x");
        assert_eq!(strip_suffix("🔄3"), "🔄3");
    }

    fn jobs() -> HashMap<String, Claude> {
        [
            ("SWA".to_string(), claude(Kind::Working, "SWA")),
            ("bot think".to_string(), claude(Kind::Blocked, "bot think")),
        ]
        .into()
    }

    #[test]
    fn name_from_claude_title() {
        let j = jobs();
        let mut t = Titles::default();
        // pane 1：viewer，注册表记录叫 mimo-paged-85、parkedJobId 过期（探测结果给的是它自己的状态），
        // 实际显示的是 SWA 会话 —— 名字和状态都按标题来
        let stale_rec = viewer(Kind::Blocked, "mimo-paged-85");
        assert_eq!(t.pane(1, "✳ SWA", false, Some(&stale_rec), &j), Action::Rename("🔄 SWA".into()));
        assert_eq!(t.kind(1), Some(Shown::Working));
        // viewer 的标题对不上任何 job：用它自己的记录
        assert_eq!(t.pane(2, "✳ 别的会话", false, Some(&stale_rec), &j), Action::Rename("✋ 别的会话".into()));
        // 普通交互会话：标题是 Claude 起的话题，名字照用；状态来自注册表
        let plain = claude(Kind::Blocked, "emp-7e");
        assert_eq!(t.pane(45, "✳ Termux 键盘", false, Some(&plain), &j), Action::Rename("✋ Termux 键盘".into()));
        assert_eq!(t.pane(45, "✋ Termux 键盘", false, Some(&plain), &j), Action::Nothing);
        // 状态变了：名字不变，只换 emoji
        let busy = claude(Kind::Working, "emp-7e");
        assert_eq!(t.pane(45, "✋ Termux 键盘", false, Some(&busy), &j), Action::Rename("🔄 Termux 键盘".into()));
        // claude 退出：还原一次，之后不再动
        assert_eq!(t.pane(45, "🔄 Termux 键盘", false, None, &j), Action::Restore);
        assert_eq!(t.pane(45, "bash", false, None, &j), Action::Nothing);
        // 和 claude 无关的 pane 从头到尾不动
        assert_eq!(t.pane(8, "htop", false, None, &j), Action::Nothing);
        assert!(!t.is_renamed(8));
    }

    #[test]
    fn own_session_wins_over_same_named_job() {
        // 前台 resume 了一个 bg job（mimo conformance）：标题和 job 同名，但 job 那份状态是旧的，以 pane 里的进程为准
        let j = jobs();
        let mut t = Titles::default();
        let fg = claude(Kind::Blocked, "bot think");
        assert_eq!(t.pane(13, "✳ SWA", false, Some(&fg), &j), Action::Rename("✋ SWA".into()));
        assert_eq!((t.kind(13), t.key(13)), (Some(Shown::Blocked), Some("k-bot think")));
    }

    #[test]
    fn muted_session_shows_ok_hand_and_counts_separately() {
        let mut j = jobs();
        let mut t = Titles::default();
        assert_eq!(t.pane(54, "✳ bot think", false, None, &j), Action::Rename("✋ bot think".into()));
        assert_eq!((t.kind(54), t.key(54)), (Some(Shown::Blocked), Some("k-bot think")));
        // 收起：换成 👌，单独计数，key 还在（好再切回来）
        j.get_mut("bot think").unwrap().muted = true;
        assert_eq!(t.pane(54, "✋ bot think", false, None, &j), Action::Rename("👌 bot think".into()));
        assert_eq!((t.kind(54), t.key(54)), (Some(Shown::Muted), Some("k-bot think")));
        assert_eq!(t.pane(54, "👌 bot think", false, None, &j), Action::Nothing);
        // 取消收起
        j.get_mut("bot think").unwrap().muted = false;
        assert_eq!(t.pane(54, "👌 bot think", false, None, &j), Action::Rename("✋ bot think".into()));
        // 普通交互会话也一样
        let mut c = claude(Kind::Blocked, "emp-7e");
        c.muted = true;
        assert_eq!(t.pane(45, "✳ Termux 键盘", false, Some(&c), &j), Action::Rename("👌 Termux 键盘".into()));
        assert_eq!(t.kind(45), Some(Shown::Muted));
    }

    #[test]
    fn hidden_session_shows_bare_name_and_is_not_counted() {
        let mut j = jobs();
        let mut t = Titles::default();
        assert_eq!(t.pane(54, "✳ bot think", false, None, &j), Action::Rename("✋ bot think".into()));
        // 隐藏：只剩名字（不带 Claude 自己的 ✳），不计数
        j.get_mut("bot think").unwrap().hidden = true;
        assert_eq!(t.pane(54, "✋ bot think", false, None, &j), Action::Rename("bot think".into()));
        assert_eq!(t.kind(54), Some(Shown::Hidden));
        assert_eq!(t.key(54), Some("k-bot think")); // key 还在，好再按一次恢复
        assert_eq!(t.pane(54, "bot think", false, None, &j), Action::Nothing);
        let mut c = Counts::default();
        c.add(Shown::Hidden);
        assert_eq!(c, Counts::default());
        // 跑起来、同时被收起：都还是只显示名字（隐藏压过收起）
        let s = j.get_mut("bot think").unwrap();
        s.state = Kind::Working;
        s.muted = true;
        assert_eq!(t.pane(54, "bot think", false, None, &j), Action::Nothing);
        // 有焦点再离开：照常还原、重读标题，再改回只有名字
        assert_eq!(t.pane(54, "bot think", true, None, &j), Action::Nothing);
        assert_eq!(t.pane(54, "bot think", false, None, &j), Action::Restore);
        assert_eq!(t.pane(54, "◐ bot think", false, None, &j), Action::Rename("bot think".into()));
        // 取消隐藏
        let s = j.get_mut("bot think").unwrap();
        s.hidden = false;
        s.muted = false;
        assert_eq!(t.pane(54, "bot think", false, None, &j), Action::Rename("🔄 bot think".into()));
    }

    #[test]
    fn old_red_dot_names_are_cleaned_up() {
        // 11-09 ~ 11-11 的版本给不在焦点上的举手加过 🔴（11-11 撤掉）。重载成新版本后（新的 Titles），
        // 旧实例留下的「🔴✋ paged」当原始标题读，名字照样是 paged，改回「✋ paged」
        let j = jobs();
        let mut t = Titles::default();
        let c = claude(Kind::Blocked, "x");
        assert_eq!(t.pane(3, "🔴✋ paged", false, Some(&c), &j), Action::Rename("✋ paged".into()));
        assert_eq!(t.pane(3, "✋ paged", false, Some(&c), &j), Action::Nothing);
        // 有焦点、没焦点都一样：不加红点
        let mut t = Titles::default();
        assert_eq!(t.pane(4, "✳ paged", true, Some(&c), &j), Action::Rename("✋ paged".into()));
        assert_eq!(t.pane(4, "✋ paged", true, Some(&c), &j), Action::Nothing);
        assert_eq!(t.pane(4, "✋ paged", false, Some(&c), &j), Action::Restore);
        assert_eq!(t.pane(4, "✳ paged", false, Some(&c), &j), Action::Rename("✋ paged".into()));
    }

    #[test]
    fn focus_then_blur_rereads_title() {
        let j = jobs();
        let mut t = Titles::default();
        // agents view（没有注册表记录）：按标题认会话
        let swa = "🔄 SWA".to_string();
        assert_eq!(t.pane(54, "✳ SWA", false, None, &j), Action::Rename(swa.clone()));
        // 拿到焦点：照样显示状态，不来回跳
        assert_eq!(t.pane(54, &swa, true, None, &j), Action::Nothing);
        assert!(!t.peeking());
        // （你在里面切到了 bot think，标题被我们盖着看不到）离开：先还原
        assert_eq!(t.pane(54, &swa, false, None, &j), Action::Restore);
        assert!(t.peeking());
        // 滞后的快照里还是我们的名字：不当成原始标题，继续等
        assert_eq!(t.pane(54, &swa, false, None, &j), Action::Nothing);
        // 原始标题出来了：认出新会话，改名
        assert_eq!(t.pane(54, "bot think", false, None, &j), Action::Rename("✋ bot think".into()));
        assert!(!t.peeking());
        // 再聚焦、在里面回到列表页、离开：还原后读到列表页标题，不再改名、不计数
        assert_eq!(t.pane(54, "✋ bot think", true, None, &j), Action::Nothing);
        assert_eq!(t.pane(54, "✋ bot think", false, None, &j), Action::Restore);
        assert_eq!(t.pane(54, "claude agents", false, None, &j), Action::Nothing);
        assert_eq!(t.kind(54), None);
        assert!(!t.peeking());
        // claude pane 里 /rename 了：离开时同样会读到新名字
        let c = claude(Kind::Working, "x");
        assert_eq!(t.pane(9, "✳ old", true, Some(&c), &j), Action::Rename("🔄 old".into()));
        assert_eq!(t.pane(9, "🔄 old", false, Some(&c), &j), Action::Restore);
        assert_eq!(t.pane(9, "✳ new", false, Some(&c), &j), Action::Rename("🔄 new".into()));
    }

    #[test]
    fn tab_names_user_rename_vs_echo() {
        let mut t = TabNames::default();
        t.observe("Tab #1");
        let busy = Counts { working: 1, ..Default::default() };
        assert_eq!(t.want(busy), "Tab #1 🔄1");
        assert!(!t.touched());
        t.mark_set("Tab #1 🔄1");
        t.mark_set("Tab #1");
        assert!(t.touched());
        // 晚到的快照里是更早设的名字：回声，原名不变
        t.observe("Tab #1 🔄1");
        assert_eq!(t.base.as_deref(), Some("Tab #1"));
        // 用户改名：以新名字为原名，名字里带着的旧后缀去掉
        t.observe("Build 🔄1");
        assert_eq!(t.want(Counts::default()), "Build");
        // CLI 的 rename-tab 先清空再写入，中间那个空名也按用户改名处理
        t.observe("");
        t.observe("Logs");
        assert_eq!(t.want(busy), "Logs 🔄1");
        // 旧版本留下的后缀（插件崩了没还原）：去掉再当原名
        let mut old = TabNames::default();
        old.observe("Tab #1 🔄2 ✅1");
        assert_eq!(old.base.as_deref(), Some("Tab #1"));
    }

    #[test]
    fn single_pane_auto_title_is_left_alone() {
        let none = Titles::default();
        // 0.45 只画标题时，单 pane tab 报上来的名字就是那个 pane 的标题
        assert!(is_single_pane_title("🔄 SWA", &[(1, "🔄 SWA")], &none));
        // 自己的名字、或者多个 pane：照常处理
        assert!(!is_single_pane_title("Tab #1", &[(1, "🔄 SWA")], &none));
        assert!(!is_single_pane_title("🔄 SWA", &[(1, "🔄 SWA"), (2, "✋ paged")], &none));
        assert!(!is_single_pane_title("Tab #1", &[], &none));
        // tab 名比 pane 标题滞后：还是 pane 改名前的原始标题、或插件上一次设的名字，照样认成单 pane 的自动标题
        let j = jobs();
        let mut t = Titles::default();
        let c = claude(Kind::Blocked, "x");
        assert_eq!(t.pane(5, "✳ e1", false, Some(&c), &j), Action::Rename("✋ e1".into()));
        assert!(is_single_pane_title("✳ e1", &[(5, "✋ e1")], &t));
        assert!(!is_single_pane_title("Build", &[(5, "✋ e1")], &t));
        // 别的 pane 显示过的名字不算
        assert!(!is_single_pane_title("✳ e1", &[(6, "✋ e1")], &t));
    }

    #[test]
    fn focus_follows_the_visible_layer() {
        let pane = |id, is_focused, is_floating| FocusInfo { id, is_plugin: false, is_focused, is_floating };
        // 11-18 main 会话的实况：藏起来的浮动 pane 100 照样报 focused，平铺层真正的焦点是 154
        let panes = [
            pane(100, true, true),
            pane(137, false, false),
            pane(154, true, false),
            FocusInfo { id: 8, is_plugin: true, is_focused: true, is_floating: false },
        ];
        assert_eq!(focused_panes(&panes, false), HashSet::from([154]));
        // 浮动层显示着：焦点在浮动层
        assert_eq!(focused_panes(&panes, true), HashSet::from([100]));
        // 没有浮动 pane 却说浮动层可见（不该发生）：没有焦点 pane，Alt q 什么都不做，不会收错会话
        assert!(focused_panes(&panes[1..], true).is_empty());
    }
}
