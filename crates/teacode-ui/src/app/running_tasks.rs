//! What is still going on in the session: the one pill above the composer
//! ("1 question · 2 subagents · 1 command") whose card opens upward as a tree.
//! Questions lead the summary and carry the questions accent (blue): they are
//! what needs the user.
//!
//! - Every unanswered `tc ask` question, under the subagent that asked it,
//!   else in a "Questions" group at the top.
//! - Running subagents, nested under the subagent that started them.
//! - Backgrounded shells, under the subagent that started them; the main
//!   agent's (and those a finished subagent left running) sit in their own
//!   "Background commands" group.
//!
//! Click a row to open it (the subagent's tab, the shell's terminal, the
//! ask's card, scrolled to and focused); ■ stops it. Stopping something with running children asks
//! once more, in place. Finished things drop out, and with nothing running
//! the pill is gone. PWA: packages/pwa/src/components/RunningTasks.tsx, which
//! builds the same tree (lib/running-tasks.ts).

use std::collections::{HashMap, HashSet};
use std::f32::consts::TAU;

use gpui::{radians, svg, Transformation};

use super::*;
use crate::theme::reduce_motion;
use crate::protocol::{AskInfo, AskStatus, SessionDetail, SubagentDetail, ToolRunInfo, ToolRunStatus};

const CARD_W: f32 = 520.0;
const CARD_MAX_H: f32 = 340.0;
const GUIDE_W: f32 = 10.0;
/// How long a stop that would take children with it stays armed.
const CONFIRM_FOR: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum TaskKind {
    Subagent {
        /// The model, when it says more than the title.
        model: Option<String>,
        /// It waits on the user (an unanswered question).
        waiting: bool,
    },
    Shell {
        subagent_id: Option<String>,
        /// The finished subagent that left it running.
        owner: Option<String>,
    },
    Ask {
        subagent_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TaskNode {
    pub kind: TaskKind,
    pub id: String,
    pub title: String,
    pub started_at: String,
    pub children: Vec<TaskNode>,
}

impl TaskNode {
    /// Everything under it that stopping it stops too.
    pub(super) fn descendants(&self) -> usize {
        self.children.iter().map(|c| 1 + c.descendants()).sum()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct RunningTasks {
    pub subagents: Vec<TaskNode>,
    pub commands: Vec<TaskNode>,
    pub questions: Vec<TaskNode>,
    pub subagent_count: usize,
    pub command_count: usize,
    pub question_count: usize,
}

impl RunningTasks {
    pub(super) fn is_empty(&self) -> bool {
        self.subagent_count + self.command_count + self.question_count == 0
    }

    /// The summary's pieces, questions first: "1 question", "2 subagents", "1 command".
    pub(super) fn parts(&self) -> Vec<(bool, String)> {
        let plural = |n: usize, one: &str, many: &str| format!("{n} {}", if n == 1 { one } else { many });
        let mut parts = Vec::new();
        if self.question_count > 0 {
            parts.push((true, plural(self.question_count, "question", "questions")));
        }
        if self.subagent_count > 0 {
            parts.push((false, plural(self.subagent_count, "subagent", "subagents")));
        }
        if self.command_count > 0 {
            parts.push((false, plural(self.command_count, "command", "commands")));
        }
        parts
    }

    /// "1 question · 2 subagents · 1 command".
    #[cfg(test)]
    pub(super) fn label(&self) -> String {
        self.parts().into_iter().map(|(_, text)| text).collect::<Vec<_>>().join(" · ")
    }
}

fn is_background_shell(t: &ToolRunInfo) -> bool {
    t.status == ToolRunStatus::Backgrounded
}

fn is_pending_ask(a: &AskInfo) -> bool {
    a.status == AskStatus::Pending
}

fn subagent_title(s: &SubagentDetail) -> String {
    let t = s.title.trim();
    if !t.is_empty() {
        return t.to_string();
    }
    s.display_name.clone().unwrap_or_else(|| s.model.clone())
}

fn model_label(s: &SubagentDetail) -> Option<String> {
    let label = s
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .or_else(|| s.model.rsplit('/').next())?
        .trim()
        .to_string();
    (!label.is_empty() && !label.eq_ignore_ascii_case(&subagent_title(s))).then_some(label)
}

fn shell_node(t: &ToolRunInfo, subagent_id: Option<&str>, owner: Option<String>) -> TaskNode {
    let first = t.command.as_deref().and_then(|c| c.lines().next()).map(str::trim).filter(|c| !c.is_empty());
    TaskNode {
        kind: TaskKind::Shell { subagent_id: subagent_id.map(str::to_string), owner },
        id: t.id.clone(),
        title: first.unwrap_or(&t.title).to_string(),
        started_at: t.started_at.clone(),
        children: Vec::new(),
    }
}

fn ask_node(a: &AskInfo) -> TaskNode {
    let q = a.questions.first();
    let title = q
        .map(|q| q.question.trim())
        .filter(|s| !s.is_empty())
        .or_else(|| q.map(|q| q.header.trim()).filter(|s| !s.is_empty()))
        .unwrap_or("A question")
        .to_string();
    TaskNode {
        kind: TaskKind::Ask { subagent_id: a.subagent_id.clone() },
        id: a.id.clone(),
        title,
        started_at: a.created_at.clone(),
        children: Vec::new(),
    }
}

/// The session's running tasks as a tree (see the module docs).
pub(super) fn build_running_tasks(detail: &SessionDetail) -> RunningTasks {
    let running: Vec<&SubagentDetail> = detail.subagents.iter().filter(|s| s.status == "running").collect();
    let running_ids: HashSet<&str> = running.iter().map(|s| s.id.as_str()).collect();
    let waiting: HashSet<&str> = detail
        .asks
        .iter()
        .filter(|a| a.status == AskStatus::Pending)
        .filter_map(|a| a.subagent_id.as_deref())
        .collect();

    let mut asks_by_sub: HashMap<&str, Vec<&AskInfo>> = HashMap::new();
    let mut questions = Vec::new();
    let mut question_count = 0;
    for a in detail.asks.iter().filter(|a| is_pending_ask(a)) {
        question_count += 1;
        match a.subagent_id.as_deref().filter(|s| running_ids.contains(s)) {
            Some(sub) => asks_by_sub.entry(sub).or_default().push(a),
            None => questions.push(ask_node(a)),
        }
    }

    let mut children_of: HashMap<&str, Vec<&SubagentDetail>> = HashMap::new();
    let mut roots: Vec<&SubagentDetail> = Vec::new();
    for s in &running {
        match s.parent_subagent_id.as_deref().filter(|p| *p != s.id && running_ids.contains(p)) {
            Some(parent) => children_of.entry(parent).or_default().push(s),
            None => roots.push(s),
        }
    }

    struct Ctx<'a> {
        children_of: HashMap<&'a str, Vec<&'a SubagentDetail>>,
        asks_by_sub: HashMap<&'a str, Vec<&'a AskInfo>>,
        waiting: HashSet<&'a str>,
        seen: HashSet<&'a str>,
        commands: usize,
    }
    fn build<'a>(s: &'a SubagentDetail, cx: &mut Ctx<'a>) -> Option<TaskNode> {
        if !cx.seen.insert(s.id.as_str()) {
            return None;
        }
        let mut children = Vec::new();
        for c in cx.children_of.get(s.id.as_str()).cloned().unwrap_or_default() {
            children.extend(build(c, cx));
        }
        for t in s.tools.iter().filter(|t| is_background_shell(t)) {
            cx.commands += 1;
            children.push(shell_node(t, Some(&s.id), None));
        }
        // Questions first among a subagent's children: they wait on the user.
        let asks: Vec<TaskNode> = cx.asks_by_sub.get(s.id.as_str()).into_iter().flatten().map(|a| ask_node(a)).collect();
        children.splice(0..0, asks);
        Some(TaskNode {
            kind: TaskKind::Subagent { model: model_label(s), waiting: cx.waiting.contains(s.id.as_str()) },
            id: s.id.clone(),
            title: subagent_title(s),
            started_at: s.created_at.clone(),
            children,
        })
    }

    let mut cx = Ctx { children_of, asks_by_sub, waiting, seen: HashSet::new(), commands: 0 };
    // Roots first; then anything only reachable through a cycle of parent links.
    let subagents: Vec<TaskNode> = roots.iter().chain(running.iter()).filter_map(|s| build(s, &mut cx)).collect();

    let mut commands: Vec<TaskNode> = detail.tools.iter().filter(|t| is_background_shell(t)).map(|t| shell_node(t, None, None)).collect();
    for s in detail.subagents.iter().filter(|s| !running_ids.contains(s.id.as_str())) {
        for t in s.tools.iter().filter(|t| is_background_shell(t)) {
            commands.push(shell_node(t, Some(&s.id), Some(subagent_title(s))));
        }
    }

    RunningTasks {
        subagent_count: running.len(),
        command_count: cx.commands + commands.len(),
        question_count,
        subagents,
        commands,
        questions,
    }
}

/// "42s", "18m", "2h 5m".
pub(super) fn format_elapsed(secs: u64) -> String {
    match secs {
        s if s < 60 => format!("{s}s"),
        s if s < 3600 => format!("{}m", s / 60),
        s if s % 3600 / 60 == 0 => format!("{}h", s / 3600),
        s => format!("{}h {}m", s / 3600, s % 3600 / 60),
    }
}

/// Now as `YYYY-MM-DDTHH:MM:SSZ`, for a subagent whose spawn event carried no time.
pub(super) fn now_rfc3339() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    // Civil from days (Howard Hinnant), the inverse of util::parse_rfc3339.
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// The soft glow the questions-coloured pill carries.
fn glow_shadow(accent: Rgba) -> gpui::BoxShadow {
    gpui::BoxShadow { color: tint(accent, 0.16).into(), offset: point(px(0.), px(2.)), blur_radius: px(12.), spread_radius: px(0.), inset: false }
}

/// UI state, kept on `TeaCodeApp`.
#[derive(Default)]
pub(super) struct RunningTasksUi {
    pub open: bool,
    /// Bumped on each open so the card's entrance plays again.
    opens: usize,
    /// The row whose stop was pressed once and waits for a second press.
    armed: Option<(String, Instant)>,
    pill_bounds: Rc<std::cell::Cell<Option<Bounds<Pixels>>>>,
}

/// A 10px ring turning, or a still dot when motion is reduced (amber: running; blue: waiting on the user).
fn status_mark(id: SharedString, waiting: bool) -> AnyElement {
    let color = if waiting { colors::ACCENT_BLUE() } else { colors::ACCENT_AMBER() };
    let frame = div().flex_shrink_0().size(px(10.)).relative();
    if waiting || reduce_motion() {
        let dot = div().absolute().top(px(1.5)).left(px(1.5)).size(px(7.)).rounded_full().bg(color);
        if waiting && !reduce_motion() {
            return frame
                .child(dot.with_animation(id, Animation::new(Duration::from_millis(2000)).repeat().with_easing(pulsating_between(0.45, 1.0)), |d, t| d.opacity(t)))
                .into_any_element();
        }
        return frame.child(dot).into_any_element();
    }
    frame
        .child(svg().path("status/ring-track.svg").absolute().top_0().left_0().size(px(10.)).text_color(tint(color, 0.24)))
        .child(
            svg()
                .path("status/ring-arc.svg")
                .absolute()
                .top_0()
                .left_0()
                .size(px(10.))
                .text_color(color)
                .with_animation(id, Animation::new(Duration::from_millis(850)).repeat(), |el, t| {
                    el.with_transformation(Transformation::rotate(radians(t * TAU)))
                }),
        )
        .into_any_element()
}

impl TeaCodeApp {
    pub(super) fn active_running_tasks(&self) -> RunningTasks {
        self.active_detail().map(build_running_tasks).unwrap_or_default()
    }

    pub(super) fn toggle_running_tasks(&mut self, cx: &mut Context<Self>) {
        let ui = &mut self.running_tasks_ui;
        ui.open = !ui.open;
        ui.armed = None;
        if ui.open {
            ui.opens += 1;
        }
        cx.notify();
    }

    pub(super) fn close_running_tasks(&mut self, cx: &mut Context<Self>) {
        if self.running_tasks_ui.open {
            self.running_tasks_ui.open = false;
            self.running_tasks_ui.armed = None;
            cx.notify();
        }
    }

    fn open_task(&mut self, node: &TaskNode, window: &mut Window, cx: &mut Context<Self>) {
        let Some(sid) = self.active_session_id.clone() else { return };
        self.close_running_tasks(cx);
        let show_tab = |this: &mut Self, sub: Option<String>| {
            this.active_tab = Some(match sub {
                Some(sub) => {
                    this.closed_subagent_tabs.remove(&(sid.clone(), sub.clone()));
                    ActiveTab::Subagent(sub)
                }
                None => ActiveTab::Chat,
            });
        };
        match &node.kind {
            TaskKind::Subagent { .. } => show_tab(self, Some(node.id.clone())),
            TaskKind::Shell { .. } => {
                self.client.call("terminal.open.tab", "terminal.open", json!({ "sessionId": sid, "shellId": node.id }));
            }
            TaskKind::Ask { subagent_id } => {
                show_tab(self, subagent_id.clone());
                // As the old questions pill did: scroll to its card and give it the keyboard.
                *self.pending_scroll_section.borrow_mut() = Some(format!("a:{}", node.id));
                self.ask_focus_handle(&node.id, cx).focus(window, cx);
            }
        }
        cx.notify();
    }

    fn stop_task(&mut self, node: &TaskNode, cx: &mut Context<Self>) {
        let Some(sid) = self.active_session_id.clone() else { return };
        self.running_tasks_ui.armed = None;
        match &node.kind {
            TaskKind::Subagent { .. } => {
                self.client.call("subagent.close", "subagent.close", json!({ "sessionId": sid, "subagentId": node.id }))
            }
            TaskKind::Shell { .. } => self.client.call("tool.stop", "tool.stop", json!({ "sessionId": sid, "toolId": node.id })),
            TaskKind::Ask { .. } => self.client.call("ask.dismiss", "ask.dismiss", json!({ "sessionId": sid, "askId": node.id })),
        }
        cx.notify();
    }

    /// ■ on a row: straight away, or (with children running) armed for a second press.
    fn press_stop(&mut self, node: &TaskNode, cx: &mut Context<Self>) {
        let armed = self
            .running_tasks_ui
            .armed
            .as_ref()
            .is_some_and(|(id, at)| *id == node.id && at.elapsed() < CONFIRM_FOR);
        if node.descendants() == 0 || armed {
            self.stop_task(node, cx);
            return;
        }
        self.running_tasks_ui.armed = Some((node.id.clone(), Instant::now()));
        cx.notify();
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(CONFIRM_FOR).await;
            let _ = this.update(cx, |app, cx| {
                if app.running_tasks_ui.armed.as_ref().is_some_and(|(_, at)| at.elapsed() >= CONFIRM_FOR) {
                    app.running_tasks_ui.armed = None;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// The pill above the composer, with its card when open; None when nothing runs.
    pub(super) fn render_running_tasks(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let tasks = self.active_running_tasks();
        if tasks.is_empty() {
            return None;
        }
        let open = self.running_tasks_ui.open;
        // Questions need the user: the pill takes their accent and leads with them.
        let asking = tasks.question_count > 0;
        let accent = if asking { colors::ACCENT_BLUE() } else { colors::ACCENT_AMBER() };
        let cell = self.running_tasks_ui.pill_bounds.clone();
        let pill = div()
            .id("running-tasks-pill")
            .relative()
            .h(px(26.))
            .pl(px(11.))
            .pr(px(9.))
            .rounded_full()
            .flex()
            .items_center()
            .gap(px(7.))
            .cursor_pointer()
            .bg(if asking {
                mix(colors::BG_ELEVATED(), accent, if open { 0.20 } else { 0.12 })
            } else if open {
                mix(colors::BG_ELEVATED(), accent, 0.09)
            } else {
                colors::BG_ELEVATED()
            })
            .border_1()
            .border_color(if asking {
                tint(accent, if open { 0.60 } else { 0.42 })
            } else if open {
                tint(accent, 0.38)
            } else {
                colors::BORDER_STRONG()
            })
            .shadow(if asking { vec![glow_shadow(accent)] } else { float_shadow() })
            .text_size(px(11.5))
            .font_weight(FontWeight::MEDIUM)
            .text_color(if open || asking { colors::TEXT_PRIMARY() } else { colors::TEXT_SECONDARY() })
            .hover(move |s| {
                let (fill, edge) = if asking { (0.20, 0.60) } else { (0.09, 0.38) };
                s.bg(mix(colors::BG_ELEVATED(), accent, fill)).border_color(tint(accent, edge)).text_color(colors::TEXT_PRIMARY())
            })
            .child(canvas(move |b, _, _| cell.set(Some(b)), |_, _, _, _| {}).absolute().inset_0())
            .child(pulse_dot("running-tasks-pill-dot".into(), accent))
            .child(div().flex().items_center().children(tasks.parts().into_iter().enumerate().map(|(i, (question, text))| {
                div()
                    .flex()
                    .when(i > 0, |d| d.child(div().px(px(4.)).text_color(colors::TEXT_MUTED()).child("·")))
                    .child(div().when(question, |d| d.font_weight(FontWeight::SEMIBOLD).text_color(colors::ACCENT_BLUE())).child(text))
            })))
            .child(icon(if open { Icon::CaretDown } else { Icon::CaretUp }, 10.0, colors::TEXT_MUTED()))
            .on_click(cx.listener(|this, _ev: &ClickEvent, _w, cx| this.toggle_running_tasks(cx)));
        Some(
            div()
                .w_full()
                .max_w(px(CHAT_MAX_W + 40.))
                .flex()
                .justify_center()
                .child(pill)
                .children(open.then(|| self.render_running_tasks_card(&tasks, cx)).flatten())
                .into_any_element(),
        )
    }

    fn render_running_tasks_card(&self, tasks: &RunningTasks, cx: &mut Context<Self>) -> Option<AnyElement> {
        let pill = self.running_tasks_ui.pill_bounds.get()?;
        let card_w = self.composer_bounds.get().map(|b| f32::from(b.size.width).clamp(300., CARD_W)).unwrap_or(CARD_W);
        let left = pill.origin.x + pill.size.width / 2. - px(card_w / 2.);
        let bottom = pill.top() - px(8.);

        let mut body: Vec<AnyElement> = Vec::new();
        let groups: [(Option<&str>, &Vec<TaskNode>); 3] =
            [(Some("Questions"), &tasks.questions), (None, &tasks.subagents), (Some("Background commands"), &tasks.commands)];
        for (label, nodes) in groups {
            if nodes.is_empty() {
                continue;
            }
            let mut rows: Vec<AnyElement> = Vec::new();
            if let Some(label) = label {
                rows.push(
                    div()
                        .px(px(8.))
                        .pt(px(4.))
                        .pb(px(2.))
                        .text_size(px(11.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(colors::TEXT_MUTED())
                        .child(label)
                        .into_any_element(),
                );
            }
            for node in nodes {
                self.push_task_rows(node, 0, &mut rows, cx);
            }
            let first = body.is_empty();
            body.push(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(1.))
                    .when(!first, |d| d.pt(px(4.)).border_t_1().border_color(colors::BORDER_SUBTLE()))
                    .children(rows)
                    .into_any_element(),
            );
        }

        let card = div()
            .id("running-tasks-card")
            .occlude()
            .w(px(card_w))
            .max_h(px(CARD_MAX_H))
            .overflow_y_scroll()
            .p(px(6.))
            .rounded(px(scale::RADIUS_LG))
            .bg(colors::BG_POPOVER())
            .border_1()
            .border_color(colors::BORDER_STRONG())
            .shadow(float_shadow())
            .flex()
            .flex_col()
            .gap(px(4.))
            .child(rim_light(0.08))
            .children(body)
            .on_mouse_down_out(cx.listener(|this, ev: &MouseDownEvent, _w, cx| {
                // The pill toggles itself; anywhere else closes the card.
                if !this.running_tasks_ui.pill_bounds.get().is_some_and(|b| b.contains(&ev.position)) {
                    this.close_running_tasks(cx);
                }
            }));
        let card = if reduce_motion() {
            card.into_any_element()
        } else {
            card.with_animation(
                SharedString::from(format!("running-tasks-in-{}", self.running_tasks_ui.opens)),
                Animation::new(Duration::from_millis(160)),
                |el, t| {
                    let p = ease_out(t);
                    el.opacity(p).mt(px((1. - p) * 6.))
                },
            )
            .into_any_element()
        };
        Some(
            deferred(anchored().position(point(left, bottom)).anchor(Corner::BottomLeft).snap_to_window_with_margin(px(8.)).child(card))
                .with_priority(2)
                .into_any_element(),
        )
    }

    fn push_task_rows(&self, node: &TaskNode, depth: usize, out: &mut Vec<AnyElement>, cx: &mut Context<Self>) {
        out.push(self.render_task_row(node, depth, cx));
        for c in &node.children {
            self.push_task_rows(c, depth + 1, out, cx);
        }
    }

    fn render_task_row(&self, node: &TaskNode, depth: usize, cx: &mut Context<Self>) -> AnyElement {
        let key = match node.kind {
            TaskKind::Subagent { .. } => "sub",
            TaskKind::Shell { .. } => "sh",
            TaskKind::Ask { .. } => "ask",
        };
        let group: SharedString = format!("rt-{key}-{}", node.id).into();
        let children = node.descendants();
        let armed = self
            .running_tasks_ui
            .armed
            .as_ref()
            .is_some_and(|(id, at)| *id == node.id && at.elapsed() < CONFIRM_FOR);
        let (waiting, aside) = match &node.kind {
            TaskKind::Subagent { model, waiting } => (*waiting, model.clone()),
            TaskKind::Shell { owner, .. } => (false, owner.clone()),
            TaskKind::Ask { .. } => (true, None),
        };
        let shell = matches!(node.kind, TaskKind::Shell { .. });
        let elapsed = elapsed_secs_since_rfc3339(&node.started_at).map(format_elapsed).unwrap_or_default();

        // One thin line per level; the last one turns in to the row.
        let guides = (0..depth).map(|i| {
            let line = colors::BORDER_STRONG();
            div()
                .flex_shrink_0()
                .relative()
                .w(px(GUIDE_W))
                .h(px(30.))
                .mr(px(-2.))
                .child(div().absolute().left(px(3.)).top_0().bottom_0().w(px(1.)).bg(line))
                .when(i + 1 == depth, |d| d.child(div().absolute().left(px(3.)).top(px(15.)).w(px(7.)).h(px(1.)).bg(line)))
        });

        let open_node = node.clone();
        let stop_node = node.clone();
        let stop = div()
            .id(SharedString::from(format!("{group}-stop")))
            .flex_shrink_0()
            .h(px(22.))
            .min_w(px(22.))
            .px(px(if armed { 6. } else { 0. }))
            .rounded(px(scale::RADIUS))
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .text_size(px(11.))
            .font_weight(FontWeight::MEDIUM)
            .text_color(if armed { colors::ACCENT_RED() } else { colors::TEXT_SECONDARY() })
            .when(armed, |d| d.bg(tint(colors::ACCENT_RED(), 0.16)))
            .when(!armed, |d| d.invisible().group_hover(group.clone(), |s| s.visible()))
            .hover(|s| s.bg(tint(colors::ACCENT_RED(), 0.16)).text_color(colors::ACCENT_RED()))
            .child(if armed {
                format!("Stop {}?", children + 1).into_any_element()
            } else {
                icon(Icon::StopFill, 10.0, colors::TEXT_SECONDARY()).into_any_element()
            })
            .tooltip(tooltip(if matches!(node.kind, TaskKind::Ask { .. }) { "Dismiss" } else { "Stop" }, None))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |this, _ev: &ClickEvent, _w, cx| {
                cx.stop_propagation();
                this.press_stop(&stop_node, cx);
            }));

        div()
            .id(SharedString::from(format!("{group}-row")))
            .group(group.clone())
            .w_full()
            .h(px(30.))
            .pl(px(8.))
            .pr(px(4.))
            .rounded(px(scale::RADIUS_CARD))
            .flex()
            .items_center()
            .gap(px(8.))
            .cursor_pointer()
            .hover(|s| s.bg(colors::BG_HOVER()))
            .on_click(cx.listener(move |this, _ev: &ClickEvent, window, cx| this.open_task(&open_node, window, cx)))
            .children(guides)
            .child(status_mark(format!("{group}-mark").into(), waiting))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_color(colors::TEXT_PRIMARY())
                    .when(shell, |d| d.font_family(MONO_FONT).text_size(px(11.5)))
                    .when(!shell, |d| d.text_size(px(12.5)).font_weight(FontWeight::MEDIUM))
                    .child(node.title.clone()),
            )
            .children(aside.map(|a| div().flex_shrink_1().min_w_0().max_w(px(160.)).truncate().text_size(px(10.5)).text_color(colors::TEXT_MUTED()).child(a)))
            .when(matches!(node.kind, TaskKind::Subagent { waiting: true, .. }), |d| {
                d.child(
                    div()
                        .flex_shrink_0()
                        .px(px(6.))
                        .py(px(1.))
                        .rounded_full()
                        .bg(tint(colors::ACCENT_BLUE(), 0.14))
                        .text_size(px(10.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(colors::ACCENT_BLUE())
                        .child("waiting"),
                )
            })
            .child(div().flex_shrink_0().text_size(px(11.)).text_color(colors::TEXT_MUTED()).child(elapsed))
            .child(stop)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
use crate::theme::reduce_motion;
    use crate::protocol::AskQuestion;

    const T0: &str = "2026-12-08T01:00:00.000Z";

    fn detail(tools: Vec<ToolRunInfo>, subagents: Vec<SubagentDetail>, asks: Vec<AskInfo>) -> SessionDetail {
        let mut d: SessionDetail = serde_json::from_value(json!({
            "id": "s1", "title": "t", "createdAt": T0, "updatedAt": T0, "pinnedSections": [],
            "activeAgents": [], "delegateUnlocked": false, "runningTools": 0, "runningSubagents": 0,
            "activeTurn": false, "messages": [], "sections": [], "tools": [], "turns": [], "subagents": [],
            "hasInterruptedWork": false,
        }))
        .expect("minimal session detail");
        d.tools = tools;
        d.subagents = subagents;
        d.asks = asks;
        d
    }

    fn shell(id: &str, status: &str) -> ToolRunInfo {
        serde_json::from_value(json!({
            "id": id, "sessionId": "s1", "tool": "bash", "title": "Run bash command",
            "status": status, "command": format!("sleep {id}\nmore"), "startedAt": T0,
        }))
        .unwrap()
    }

    fn sub(id: &str, parent: Option<&str>, status: &str, tools: Vec<ToolRunInfo>) -> SubagentDetail {
        let mut s: SubagentDetail = serde_json::from_value(json!({
            "id": id, "sessionId": "s1", "title": format!("Task {id}"), "model": "openai/gpt-x",
            "prompt": "p", "status": status, "createdAt": T0,
        }))
        .unwrap();
        s.parent_subagent_id = parent.map(str::to_string);
        s.tools = tools;
        s
    }

    fn ask(id: &str, sub: Option<&str>, background: bool) -> AskInfo {
        let mut a: AskInfo = serde_json::from_value(json!({
            "id": id, "sessionId": "s1", "status": "pending", "background": background,
            "createdAt": T0, "path": "~/.chat/x.md",
            "questions": [],
        }))
        .unwrap();
        a.subagent_id = sub.map(str::to_string);
        a.questions = vec![serde_json::from_value::<AskQuestion>(json!({
            "question": format!("Q {id}?"), "header": "H", "options": [
                { "label": "a", "description": "" }, { "label": "b", "description": "" }
            ],
        }))
        .unwrap()];
        a
    }

    /// The tree as nested ids, for compact assertions.
    fn shape(nodes: &[TaskNode]) -> String {
        nodes
            .iter()
            .map(|n| if n.children.is_empty() { n.id.clone() } else { format!("{}[{}]", n.id, shape(&n.children)) })
            .collect::<Vec<_>>()
            .join(",")
    }

    #[test]
    fn empty_when_nothing_runs() {
        let t = build_running_tasks(&detail(vec![shell("a", "completed")], vec![sub("s", None, "completed", vec![])], vec![]));
        assert!(t.is_empty());
        assert_eq!(t.label(), "");
    }

    #[test]
    fn nests_subagents_and_their_shells() {
        let t = build_running_tasks(&detail(
            vec![shell("main1", "backgrounded"), shell("done", "completed")],
            vec![
                sub("p", None, "running", vec![shell("pTool", "backgrounded")]),
                sub("c", Some("p"), "running", vec![shell("cTool", "backgrounded"), shell("cOld", "failed")]),
                sub("g", Some("c"), "running", vec![]),
                sub("other", None, "running", vec![]),
            ],
            vec![],
        ));
        assert_eq!(shape(&t.subagents), "p[c[g,cTool],pTool],other");
        assert_eq!(shape(&t.commands), "main1");
        assert_eq!((t.subagent_count, t.command_count, t.question_count), (4, 3, 0));
        assert_eq!(t.label(), "4 subagents · 3 commands");
        assert_eq!(t.subagents[0].descendants(), 4);
        assert_eq!(t.commands[0].title, "sleep main1");
    }

    #[test]
    fn orphans_become_roots_and_leftover_shells_name_their_owner() {
        let t = build_running_tasks(&detail(
            vec![],
            vec![sub("gone", None, "completed", vec![shell("left", "backgrounded")]), sub("orphan", Some("gone"), "running", vec![])],
            vec![],
        ));
        assert_eq!(shape(&t.subagents), "orphan");
        assert_eq!(
            t.commands[0].kind,
            TaskKind::Shell { subagent_id: Some("gone".into()), owner: Some("Task gone".into()) }
        );
    }

    #[test]
    fn pending_questions_nest_mark_waiting_and_lead_the_summary() {
        let t = build_running_tasks(&detail(
            vec![shell("cmd", "backgrounded")],
            vec![sub("s", None, "running", vec![shell("sTool", "backgrounded")]), sub("quiet", None, "running", vec![])],
            vec![ask("a1", Some("s"), true), ask("a2", None, true), ask("a3", Some("quiet"), false)],
        ));
        // A subagent's questions come before its commands; foreground ones count too.
        assert_eq!(shape(&t.subagents), "s[a1,sTool],quiet[a3]");
        assert!(t.subagents.iter().all(|n| matches!(n.kind, TaskKind::Subagent { waiting: true, .. })));
        assert_eq!(shape(&t.questions), "a2");
        assert_eq!(t.questions[0].title, "Q a2?");
        assert_eq!((t.question_count, t.subagent_count, t.command_count), (3, 2, 2));
        assert_eq!(t.label(), "3 questions · 2 subagents · 2 commands");
        assert_eq!(t.parts().iter().map(|(q, _)| *q).collect::<Vec<_>>(), vec![true, false, false]);
    }

    #[test]
    fn only_questions_still_make_a_pill() {
        let t = build_running_tasks(&detail(vec![], vec![], vec![ask("q", None, false)]));
        assert!(!t.is_empty());
        assert_eq!(t.label(), "1 question");
        assert_eq!(shape(&t.questions), "q");
    }

    #[test]
    fn one_question_one_subagent_one_command() {
        let t = build_running_tasks(&detail(
            vec![shell("m", "backgrounded")],
            vec![sub("s", None, "running", vec![])],
            vec![ask("q", None, true)],
        ));
        assert_eq!(t.label(), "1 question · 1 subagent · 1 command");
    }

    #[test]
    fn parent_cycles_list_each_subagent_once() {
        let t = build_running_tasks(&detail(
            vec![],
            vec![sub("x", Some("y"), "running", vec![]), sub("y", Some("x"), "running", vec![]), sub("me", Some("me"), "running", vec![])],
            vec![],
        ));
        assert_eq!(shape(&t.subagents), "me,x[y]");
    }

    #[test]
    fn elapsed_reads_compactly() {
        assert_eq!(format_elapsed(42), "42s");
        assert_eq!(format_elapsed(18 * 60 + 5), "18m");
        assert_eq!(format_elapsed(7200), "2h");
        assert_eq!(format_elapsed(7500), "2h 5m");
    }

    #[test]
    fn now_round_trips_through_the_parser() {
        let now = now_rfc3339();
        let parsed = crate::util::parse_rfc3339(&now).expect("parses");
        let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
        assert!((parsed - secs).abs() <= 2, "{now}");
    }
}
