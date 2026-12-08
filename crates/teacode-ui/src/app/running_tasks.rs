//! Expandable "Running tasks" pill and hierarchical tree card above the composer.
//!
//! Shows live running subagents (nested by `parent_subagent_id`), backgrounded
//! shell commands (nested under their owning subagent when applicable, or
//! grouped under "Background commands"), and pending backgrounded `tc ask`
//! questions. Hidden completely when nothing is running.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui::{
    anchored, canvas, deferred, div, point, px, Animation, AnimationExt, AnyElement, Bounds,
    ClickEvent, Corner, FontWeight, InteractiveElement, IntoElement, MouseButton, MouseDownEvent,
    ParentElement, Pixels, Rgba, SharedString, StatefulInteractiveElement, Styled, Window,
};
use serde_json::json;

use super::*;
use crate::icons::{icon, Icon};
use crate::protocol::{AskInfo, AskStatus, SessionDetail, SubagentDetail, ToolRunInfo, ToolRunStatus};
use crate::theme::{colors, ease_out, float_shadow, mix, reduce_motion, rim_light, tint};
use crate::util::elapsed_secs_since_rfc3339;

const CARD_W: f32 = 520.0;
const CARD_MAX_H: f32 = 340.0;
const INDENT_PX: f32 = 18.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TaskStatus {
    Running,
    Waiting,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum TaskKind {
    Subagent {
        id: String,
        title: String,
        model_label: Option<String>,
        status: TaskStatus,
        started_at: String,
        /// Number of running descendants (child subagents, background shells, background asks).
        descendant_count: usize,
    },
    Shell {
        id: String,
        subagent_id: Option<String>,
        title: String,
        command: Option<String>,
        owner_label: Option<String>,
        started_at: String,
    },
    Ask {
        id: String,
        subagent_id: Option<String>,
        title: String,
        started_at: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TaskNode {
    pub kind: TaskKind,
    pub children: Vec<TaskNode>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct RunningTasksTree {
    pub subagent_roots: Vec<TaskNode>,
    pub background_commands: Vec<TaskNode>,
    pub background_asks: Vec<TaskNode>,
    pub subagent_count: usize,
    pub command_count: usize,
    pub ask_count: usize,
}

impl RunningTasksTree {
    pub(super) fn is_empty(&self) -> bool {
        self.subagent_count == 0 && self.command_count == 0 && self.ask_count == 0
    }

    pub(super) fn pill_label(&self) -> String {
        let mut parts: Vec<String> = Vec::new();
        if self.subagent_count > 0 {
            parts.push(if self.subagent_count == 1 {
                "1 subagent".to_string()
            } else {
                format!("{} subagents", self.subagent_count)
            });
        }
        if self.command_count > 0 {
            parts.push(if self.command_count == 1 {
                "1 command".to_string()
            } else {
                format!("{} commands", self.command_count)
            });
        }
        if self.ask_count > 0 {
            parts.push(if self.ask_count == 1 {
                "1 waiting".to_string()
            } else {
                format!("{} waiting", self.ask_count)
            });
        }
        parts.join(" \u{00b7} ")
    }
}

/// UI state kept on `TeaCodeApp`.
pub(super) struct RunningTasksUi {
    pub expanded: bool,
    pub confirm_stop_id: Option<String>,
    pub pill_bounds: Rc<std::cell::Cell<Option<Bounds<Pixels>>>>,
    pub opened_at: Instant,
}

impl Default for RunningTasksUi {
    fn default() -> Self {
        Self {
            expanded: false,
            confirm_stop_id: None,
            pill_bounds: Rc::default(),
            opened_at: Instant::now(),
        }
    }
}

pub(super) fn format_elapsed(secs: u64) -> String {
    if secs < 60 {
        format!("{secs}s")
    } else if secs < 3600 {
        format!("{}m", secs / 60)
    } else {
        let h = secs / 3600;
        let m = (secs % 3600) / 60;
        if m == 0 {
            format!("{h}h")
        } else {
            format!("{h}h {m}m")
        }
    }
}

fn short_model_label(sub: &SubagentDetail) -> Option<String> {
    let raw = sub
        .display_name
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| sub.model.rsplit('/').next())?;
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case(sub.title.trim()) {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn ask_label(ask: &AskInfo) -> String {
    if let Some(first) = ask.questions.first() {
        if !first.header.trim().is_empty() {
            return format!("{}: {}", first.header.trim(), first.question.trim());
        }
        if !first.question.trim().is_empty() {
            return first.question.trim().to_string();
        }
    }
    "Question waiting for answer".to_string()
}

fn is_background_shell(t: &ToolRunInfo) -> bool {
    t.status == ToolRunStatus::Backgrounded
}

fn is_background_ask(a: &AskInfo) -> bool {
    a.status == AskStatus::Pending && a.background
}

/// Builds the hierarchical tree of running tasks for a session.
pub(super) fn build_running_tasks_tree(
    detail: &SessionDetail,
    waiting_subagents: &HashSet<String>,
) -> RunningTasksTree {
    let running_subs: Vec<&SubagentDetail> = detail
        .subagents
        .iter()
        .filter(|s| s.status == "running")
        .collect();
    let running_sub_ids: HashSet<&str> = running_subs.iter().map(|s| s.id.as_str()).collect();
    let sub_by_id: HashMap<&str, &SubagentDetail> = running_subs
        .iter()
        .map(|s| (s.id.as_str(), *s))
        .collect();

    // Pending asks per subagent (for marking a subagent as Waiting, and for nesting background asks).
    let mut pending_ask_subs: HashSet<&str> = HashSet::new();
    let mut bg_asks_by_sub: HashMap<&str, Vec<&AskInfo>> = HashMap::new();
    let mut top_bg_asks: Vec<TaskNode> = Vec::new();
    let mut ask_count = 0usize;

    for ask in &detail.asks {
        if ask.status == AskStatus::Pending {
            if let Some(sub_id) = ask.subagent_id.as_deref() {
                pending_ask_subs.insert(sub_id);
            }
        }
        if !is_background_ask(ask) {
            continue;
        }
        ask_count += 1;
        if let Some(sub_id) = ask.subagent_id.as_deref() {
            if running_sub_ids.contains(sub_id) {
                bg_asks_by_sub.entry(sub_id).or_default().push(ask);
                continue;
            }
        }
        top_bg_asks.push(TaskNode {
            kind: TaskKind::Ask {
                id: ask.id.clone(),
                subagent_id: ask.subagent_id.clone(),
                title: ask_label(ask),
                started_at: ask.created_at.clone(),
            },
            children: Vec::new(),
        });
    }

    // Group child subagents by parent_subagent_id (only when parent is also running).
    let mut children_by_parent: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut root_ids: Vec<&str> = Vec::new();
    for sub in &running_subs {
        if let Some(parent_id) = sub.parent_subagent_id.as_deref() {
            if parent_id != sub.id && running_sub_ids.contains(parent_id) {
                children_by_parent.entry(parent_id).or_default().push(sub.id.as_str());
                continue;
            }
        }
        root_ids.push(sub.id.as_str());
    }

    let mut command_count = 0usize;
    let mut visited: HashSet<&str> = HashSet::new();

    #[allow(clippy::too_many_arguments)]
    fn build_sub_node<'a>(
        sub_id: &'a str,
        sub_by_id: &HashMap<&'a str, &'a SubagentDetail>,
        children_by_parent: &HashMap<&'a str, Vec<&'a str>>,
        bg_asks_by_sub: &HashMap<&'a str, Vec<&'a AskInfo>>,
        pending_ask_subs: &HashSet<&'a str>,
        waiting_subagents: &HashSet<String>,
        visited: &mut HashSet<&'a str>,
        command_count: &mut usize,
    ) -> Option<(TaskNode, usize)> {
        if !visited.insert(sub_id) {
            return None;
        }
        let sub = sub_by_id.get(sub_id)?;
        let mut children: Vec<TaskNode> = Vec::new();
        let mut descendants = 0usize;

        // Child subagents
        if let Some(child_ids) = children_by_parent.get(sub_id) {
            for &cid in child_ids {
                if let Some((child_node, child_desc)) = build_sub_node(
                    cid,
                    sub_by_id,
                    children_by_parent,
                    bg_asks_by_sub,
                    pending_ask_subs,
                    waiting_subagents,
                    visited,
                    command_count,
                ) {
                    descendants += 1 + child_desc;
                    children.push(child_node);
                }
            }
        }

        // Backgrounded shells belonging to this subagent
        for tool in sub.tools.iter().filter(|t| is_background_shell(t)) {
            *command_count += 1;
            descendants += 1;
            children.push(TaskNode {
                kind: TaskKind::Shell {
                    id: tool.id.clone(),
                    subagent_id: Some(sub.id.clone()),
                    title: tool.title.clone(),
                    command: tool.command.clone(),
                    owner_label: None,
                    started_at: tool.started_at.clone(),
                },
                children: Vec::new(),
            });
        }

        // Backgrounded pending asks belonging to this subagent
        if let Some(asks) = bg_asks_by_sub.get(sub_id) {
            for ask in asks {
                descendants += 1;
                children.push(TaskNode {
                    kind: TaskKind::Ask {
                        id: ask.id.clone(),
                        subagent_id: Some(sub.id.clone()),
                        title: ask_label(ask),
                        started_at: ask.created_at.clone(),
                    },
                    children: Vec::new(),
                });
            }
        }

        let status = if pending_ask_subs.contains(sub_id) || waiting_subagents.contains(sub_id) {
            TaskStatus::Waiting
        } else {
            TaskStatus::Running
        };

        let title = if sub.title.trim().is_empty() {
            sub.display_name
                .clone()
                .unwrap_or_else(|| sub.model.clone())
        } else {
            sub.title.clone()
        };

        Some((
            TaskNode {
                kind: TaskKind::Subagent {
                    id: sub.id.clone(),
                    title,
                    model_label: short_model_label(sub),
                    status,
                    started_at: sub.created_at.clone(),
                    descendant_count: descendants,
                },
                children,
            },
            descendants,
        ))
    }

    let mut subagent_roots: Vec<TaskNode> = Vec::new();
    for rid in root_ids {
        if let Some((node, _)) = build_sub_node(
            rid,
            &sub_by_id,
            &children_by_parent,
            &bg_asks_by_sub,
            &pending_ask_subs,
            waiting_subagents,
            &mut visited,
            &mut command_count,
        ) {
            subagent_roots.push(node);
        }
    }
    // Any remaining running subagents (e.g. from a cycle in parent_subagent_id)
    for sub in &running_subs {
        if !visited.contains(sub.id.as_str()) {
            if let Some((node, _)) = build_sub_node(
                sub.id.as_str(),
                &sub_by_id,
                &children_by_parent,
                &bg_asks_by_sub,
                &pending_ask_subs,
                waiting_subagents,
                &mut visited,
                &mut command_count,
            ) {
                subagent_roots.push(node);
            }
        }
    }

    // Backgrounded shells on the main session, plus any orphaned shells on finished subagents.
    let mut background_commands: Vec<TaskNode> = Vec::new();
    for tool in detail.tools.iter().filter(|t| is_background_shell(t)) {
        command_count += 1;
        background_commands.push(TaskNode {
            kind: TaskKind::Shell {
                id: tool.id.clone(),
                subagent_id: None,
                title: tool.title.clone(),
                command: tool.command.clone(),
                owner_label: None,
                started_at: tool.started_at.clone(),
            },
            children: Vec::new(),
        });
    }
    for sub in &detail.subagents {
        if running_sub_ids.contains(sub.id.as_str()) {
            continue;
        }
        let owner = if !sub.title.trim().is_empty() {
            sub.title.clone()
        } else {
            sub.display_name.clone().unwrap_or_else(|| sub.id.clone())
        };
        for tool in sub.tools.iter().filter(|t| is_background_shell(t)) {
            command_count += 1;
            background_commands.push(TaskNode {
                kind: TaskKind::Shell {
                    id: tool.id.clone(),
                    subagent_id: Some(sub.id.clone()),
                    title: tool.title.clone(),
                    command: tool.command.clone(),
                    owner_label: Some(owner.clone()),
                    started_at: tool.started_at.clone(),
                },
                children: Vec::new(),
            });
        }
    }

    RunningTasksTree {
        subagent_roots,
        background_commands,
        background_asks: top_bg_asks,
        subagent_count: running_subs.len(),
        command_count,
        ask_count,
    }
}

/// Small subtle spinner (rotates when motion is allowed, static ring/dot under reduce-motion).
fn task_spinner(id: SharedString, color: Rgba, waiting: bool) -> AnyElement {
    if waiting {
        return div()
            .size(px(14.0))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .child(div().size(px(7.0)).rounded_full().bg(colors::ACCENT_BLUE()))
            .into_any_element();
    }
    if reduce_motion() {
        return div()
            .size(px(14.0))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .child(div().size(px(7.0)).rounded_full().bg(color))
            .into_any_element();
    }
    div()
        .size(px(14.0))
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .child(
            div()
                .size(px(13.0))
                .flex()
                .items_center()
                .justify_center()
                .child(icon(Icon::ArrowClockwise, 12.5, color))
                .with_animation(
                    id,
                    Animation::new(Duration::from_millis(1200)).repeat(),
                    move |el, delta| el.opacity(0.65 + 0.35 * (delta * std::f32::consts::TAU).sin().abs()),
                ),
        )
        .into_any_element()
}

/// Tiny 2x3 dot-grid glyph like the mock-up's pill icon.
fn pill_grid_glyph(color: Rgba) -> AnyElement {
    let dot = |op: f32| div().size(px(2.0)).rounded_full().bg(tint(color, op));
    div()
        .flex()
        .flex_col()
        .gap(px(2.0))
        .child(div().flex().gap(px(2.0)).child(dot(0.95)).child(dot(0.55)).child(dot(0.85)))
        .child(div().flex().gap(px(2.0)).child(dot(0.55)).child(dot(0.95)).child(dot(0.55)))
        .child(div().flex().gap(px(2.0)).child(dot(0.85)).child(dot(0.55)).child(dot(0.95)))
        .into_any_element()
}

impl TeaCodeApp {
    pub(super) fn active_running_tasks_tree(&self) -> RunningTasksTree {
        let Some(detail) = self.active_detail() else {
            return RunningTasksTree::default();
        };
        let waiting_subs: HashSet<String> = self
            .pending_permissions
            .iter()
            .filter(|p| p.session_id == detail.id)
            .filter_map(|p| p.subagent_id.clone())
            .collect();
        build_running_tasks_tree(detail, &waiting_subs)
    }

    pub(super) fn has_running_tasks(&self) -> bool {
        !self.active_running_tasks_tree().is_empty()
    }

    pub(super) fn toggle_running_tasks(&mut self, cx: &mut Context<Self>) {
        if self.running_tasks_ui.expanded {
            self.running_tasks_ui.expanded = false;
            self.running_tasks_ui.confirm_stop_id = None;
        } else if self.has_running_tasks() {
            self.running_tasks_ui.expanded = true;
            self.running_tasks_ui.confirm_stop_id = None;
            self.running_tasks_ui.opened_at = Instant::now();
        }
        cx.notify();
    }

    pub(super) fn close_running_tasks(&mut self, cx: &mut Context<Self>) {
        if self.running_tasks_ui.expanded {
            self.running_tasks_ui.expanded = false;
            self.running_tasks_ui.confirm_stop_id = None;
            cx.notify();
        }
    }

    fn open_running_subagent(&mut self, subagent_id: String, cx: &mut Context<Self>) {
        if let Some(sid) = self.active_session_id.clone() {
            self.closed_subagent_tabs.remove(&(sid, subagent_id.clone()));
        }
        self.active_tab = Some(ActiveTab::Subagent(subagent_id));
        self.running_tasks_ui.expanded = false;
        self.running_tasks_ui.confirm_stop_id = None;
        cx.notify();
    }

    fn open_running_shell(&mut self, tool_id: String, cx: &mut Context<Self>) {
        if let Some(sid) = self.active_session_id.clone() {
            self.client.call(
                "terminal.open.tab",
                "terminal.open",
                json!({ "sessionId": sid, "shellId": tool_id }),
            );
        }
        self.running_tasks_ui.expanded = false;
        self.running_tasks_ui.confirm_stop_id = None;
        cx.notify();
    }

    fn open_running_ask(&mut self, ask_id: String, subagent_id: Option<String>, cx: &mut Context<Self>) {
        if let Some(sub_id) = subagent_id {
            if let Some(sid) = self.active_session_id.clone() {
                self.closed_subagent_tabs.remove(&(sid, sub_id.clone()));
            }
            self.active_tab = Some(ActiveTab::Subagent(sub_id));
        } else {
            self.active_tab = Some(ActiveTab::Chat);
        }
        *self.pending_scroll_section.borrow_mut() = Some(format!("a:{ask_id}"));
        self.running_tasks_ui.expanded = false;
        self.running_tasks_ui.confirm_stop_id = None;
        cx.notify();
    }

    fn stop_running_subagent(&mut self, subagent_id: String, cx: &mut Context<Self>) {
        if let Some(sid) = self.active_session_id.clone() {
            self.client.call(
                "subagent.close",
                "subagent.close",
                json!({ "sessionId": sid, "subagentId": subagent_id }),
            );
        }
        self.running_tasks_ui.confirm_stop_id = None;
        cx.notify();
    }

    fn stop_running_shell(&mut self, tool_id: String, subagent_id: Option<String>, cx: &mut Context<Self>) {
        if let Some(sid) = self.active_session_id.clone() {
            let mut params = json!({ "sessionId": sid, "toolId": tool_id });
            if let Some(sub) = subagent_id {
                params["subagentId"] = json!(sub);
            }
            self.client.call("tool.stop", "tool.stop", params);
        }
        cx.notify();
    }

    fn stop_running_ask(&mut self, ask_id: String, cx: &mut Context<Self>) {
        if let Some(sid) = self.active_session_id.clone() {
            self.client.call(
                "ask.dismiss",
                "ask.dismiss",
                json!({ "sessionId": sid, "askId": ask_id }),
            );
        }
        cx.notify();
    }

    /// The compact pill sitting centered above the composer. Returns `None` when nothing is running.
    pub(super) fn render_running_tasks_pill(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let tree = self.active_running_tasks_tree();
        if tree.is_empty() {
            return None;
        }
        let expanded = self.running_tasks_ui.expanded;
        let label = tree.pill_label();
        let accent = colors::ACCENT_AMBER();
        let cell = self.running_tasks_ui.pill_bounds.clone();

        Some(
            div()
                .w_full()
                .max_w(px(CHAT_MAX_W + 40.))
                .flex()
                .justify_center()
                .child(
                    div()
                        .id("running-tasks-pill")
                        .relative()
                        .h(px(26.0))
                        .px(px(11.0))
                        .rounded_full()
                        .flex()
                        .items_center()
                        .gap(px(7.0))
                        .cursor_pointer()
                        .bg(if expanded {
                            mix(colors::BG_ELEVATED(), accent, 0.10)
                        } else {
                            colors::BG_ELEVATED()
                        })
                        .border_1()
                        .border_color(if expanded {
                            tint(accent, 0.42)
                        } else {
                            colors::BORDER_STRONG()
                        })
                        .shadow(float_shadow())
                        .text_size(px(11.5))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(colors::TEXT_PRIMARY())
                        .hover(move |s| {
                            s.bg(mix(colors::BG_ELEVATED(), accent, 0.12))
                                .border_color(tint(accent, 0.45))
                        })
                        .child(
                            canvas(move |b, _, _| cell.set(Some(b)), |_, _, _, _| {})
                                .absolute()
                                .inset_0(),
                        )
                        .child(pill_grid_glyph(accent))
                        .child(label)
                        .child(icon(
                            if expanded { Icon::CaretUp } else { Icon::CaretDown },
                            10.0,
                            colors::TEXT_MUTED(),
                        ))
                        .on_click(cx.listener(|this, _ev: &ClickEvent, _w, cx| {
                            this.toggle_running_tasks(cx);
                        })),
                )
                .into_any_element(),
        )
    }

    /// Floating tree card anchored directly above the Running Tasks pill.
    pub(super) fn render_running_tasks_popover(
        &self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.running_tasks_ui.expanded {
            return None;
        }
        let tree = self.active_running_tasks_tree();
        if tree.is_empty() {
            return None;
        }

        let t = if reduce_motion() {
            1.0
        } else {
            (self.running_tasks_ui.opened_at.elapsed().as_secs_f32() / 0.14).min(1.0)
        };
        let presence = ease_out(t);
        if t < 1.0 {
            window.request_animation_frame();
        }

        let anchor_bounds = self
            .running_tasks_ui
            .pill_bounds
            .get()
            .or_else(|| self.composer_bounds.get())?;
        let card_w = self
            .composer_bounds
            .get()
            .map(|b| (f32::from(b.size.width)).min(CARD_W).max(320.0))
            .unwrap_or(CARD_W);
        let center_x = anchor_bounds.origin.x + anchor_bounds.size.width / 2.0;
        let left_x = (center_x - px(card_w / 2.0)).max(px(12.0));
        let bottom_y = anchor_bounds.top() - px(8.0);

        let mut rows: Vec<AnyElement> = Vec::new();
        for node in &tree.subagent_roots {
            self.push_task_node_rows(node, 0, &mut rows, cx);
        }

        if !tree.background_commands.is_empty() {
            if !rows.is_empty() {
                rows.push(
                    div()
                        .w_full()
                        .h(px(1.0))
                        .my(px(4.0))
                        .bg(colors::BORDER_SUBTLE())
                        .into_any_element(),
                );
            }
            rows.push(
                div()
                    .px(px(10.0))
                    .pt(px(4.0))
                    .pb(px(2.0))
                    .text_size(px(11.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(colors::TEXT_MUTED())
                    .child("Background commands")
                    .into_any_element(),
            );
            for node in &tree.background_commands {
                self.push_task_node_rows(node, 0, &mut rows, cx);
            }
        }

        if !tree.background_asks.is_empty() {
            if !rows.is_empty() {
                rows.push(
                    div()
                        .w_full()
                        .h(px(1.0))
                        .my(px(4.0))
                        .bg(colors::BORDER_SUBTLE())
                        .into_any_element(),
                );
            }
            rows.push(
                div()
                    .px(px(10.0))
                    .pt(px(4.0))
                    .pb(px(2.0))
                    .text_size(px(11.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(colors::TEXT_MUTED())
                    .child("Waiting for answer")
                    .into_any_element(),
            );
            for node in &tree.background_asks {
                self.push_task_node_rows(node, 0, &mut rows, cx);
            }
        }

        Some(
            deferred(
                div()
                    .id("running-tasks-backdrop")
                    .absolute()
                    .inset_0()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev: &MouseDownEvent, _w, cx| {
                            this.close_running_tasks(cx);
                        }),
                    )
                    .child(
                        anchored()
                            .position(point(left_x, bottom_y))
                            .anchor(Corner::BottomLeft)
                            .snap_to_window_with_margin(px(8.0))
                            .child(
                                div()
                                    .id("running-tasks-card")
                                    .relative()
                                    .top(px((1.0 - presence) * 6.0))
                                    .opacity(presence)
                                    .occlude()
                                    .w(px(card_w))
                                    .max_h(px(CARD_MAX_H))
                                    .overflow_y_scroll()
                                    .p(px(6.0))
                                    .rounded(px(12.0))
                                    .bg(colors::BG_POPOVER())
                                    .border_1()
                                    .border_color(colors::BORDER_STRONG())
                                    .shadow(float_shadow())
                                    .flex()
                                    .flex_col()
                                    .gap(px(2.0))
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|_this, _ev: &MouseDownEvent, _w, cx| {
                                            cx.stop_propagation();
                                        }),
                                    )
                                    .child(rim_light(0.08))
                                    .children(rows),
                            ),
                    ),
            )
            .with_priority(3)
            .into_any_element(),
        )
    }

    fn push_task_node_rows(
        &self,
        node: &TaskNode,
        depth: usize,
        out: &mut Vec<AnyElement>,
        cx: &mut Context<Self>,
    ) {
        out.push(self.render_task_row(node, depth, cx));
        for child in &node.children {
            self.push_task_node_rows(child, depth + 1, out, cx);
        }
    }

    fn render_task_row(
        &self,
        node: &TaskNode,
        depth: usize,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let indent = (depth as f32) * INDENT_PX;
        let guide = if depth > 0 {
            let mut guides = div()
                .flex()
                .flex_shrink_0()
                .h(px(28.0))
                .w(px(indent))
                .relative();
            for level in 0..depth {
                let x = (level as f32) * INDENT_PX + 7.0;
                guides = guides.child(
                    div()
                        .absolute()
                        .left(px(x))
                        .top_0()
                        .bottom_0()
                        .w(px(1.0))
                        .bg(colors::BORDER_SUBTLE()),
                );
            }
            let tick_x = ((depth - 1) as f32) * INDENT_PX + 7.0;
            guides = guides.child(
                div()
                    .absolute()
                    .left(px(tick_x))
                    .top(px(14.0))
                    .w(px(8.0))
                    .h(px(1.0))
                    .bg(colors::BORDER_SUBTLE()),
            );
            Some(guides.into_any_element())
        } else {
            None
        };

        match &node.kind {
            TaskKind::Subagent {
                id,
                title,
                model_label,
                status,
                started_at,
                descendant_count,
            } => {
                let sub_id = id.clone();
                let sub_id_stop = id.clone();
                let sub_id_confirm = id.clone();
                let desc_count = *descendant_count;
                let confirming = self.running_tasks_ui.confirm_stop_id.as_deref() == Some(id.as_str());
                let elapsed = elapsed_secs_since_rfc3339(started_at)
                    .map(format_elapsed)
                    .unwrap_or_default();
                let waiting = *status == TaskStatus::Waiting;
                let group_name: SharedString = format!("rt-sub-{id}").into();
                let row_id: SharedString = format!("rt-row-sub-{id}").into();
                let spin_id: SharedString = format!("rt-spin-sub-{id}").into();

                div()
                    .id(row_id)
                    .group(group_name.clone())
                    .w_full()
                    .min_h(px(32.0))
                    .px(px(8.0))
                    .py(px(4.0))
                    .rounded(px(8.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .cursor_pointer()
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .on_click(cx.listener(move |this, _ev: &ClickEvent, _w, cx| {
                        this.open_running_subagent(sub_id.clone(), cx);
                    }))
                    .children(guide)
                    .child(task_spinner(spin_id, colors::ACCENT_AMBER(), waiting))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(title.clone()),
                            )
                            .when_some(model_label.clone(), |d, m| {
                                d.child(
                                    div()
                                        .flex_shrink_0()
                                        .text_size(px(10.5))
                                        .text_color(colors::TEXT_MUTED())
                                        .child(m),
                                )
                            })
                            .when(waiting, |d| {
                                d.child(
                                    div()
                                        .flex_shrink_0()
                                        .px(px(5.0))
                                        .py(px(1.0))
                                        .rounded_full()
                                        .bg(tint(colors::ACCENT_BLUE(), 0.14))
                                        .text_size(px(10.0))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(colors::ACCENT_BLUE())
                                        .child("waiting"),
                                )
                            }),
                    )
                    .child(if confirming {
                        let prompt = if desc_count == 1 {
                            "Stop + 1 child?".to_string()
                        } else {
                            format!("Stop + {desc_count} children?")
                        };
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(4.0))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .child(
                                div()
                                    .text_size(px(10.5))
                                    .text_color(colors::TEXT_SECONDARY())
                                    .child(prompt),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("rt-confirm-yes-{id}")))
                                    .px(px(6.0))
                                    .py(px(2.0))
                                    .rounded(px(5.0))
                                    .bg(tint(colors::ACCENT_RED(), 0.18))
                                    .border_1()
                                    .border_color(tint(colors::ACCENT_RED(), 0.45))
                                    .text_size(px(10.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::ACCENT_RED())
                                    .cursor_pointer()
                                    .hover(|s| s.bg(tint(colors::ACCENT_RED(), 0.28)))
                                    .child("Stop")
                                    .on_click(cx.listener(move |this, _ev: &ClickEvent, _w, cx| {
                                        cx.stop_propagation();
                                        this.stop_running_subagent(sub_id_confirm.clone(), cx);
                                    })),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("rt-confirm-no-{id}")))
                                    .px(px(5.0))
                                    .py(px(2.0))
                                    .rounded(px(5.0))
                                    .text_size(px(10.5))
                                    .text_color(colors::TEXT_MUTED())
                                    .cursor_pointer()
                                    .hover(|s| s.bg(colors::BG_ELEVATED()).text_color(colors::TEXT_PRIMARY()))
                                    .child("Cancel")
                                    .on_click(cx.listener(|this, _ev: &ClickEvent, _w, cx| {
                                        cx.stop_propagation();
                                        this.running_tasks_ui.confirm_stop_id = None;
                                        cx.notify();
                                    })),
                            )
                            .into_any_element()
                    } else {
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .when(!elapsed.is_empty(), |d| {
                                d.child(
                                    div()
                                        .text_size(px(11.0))
                                        .text_color(colors::TEXT_MUTED())
                                        .child(elapsed),
                                )
                            })
                            .child(
                                div()
                                    .id(SharedString::from(format!("rt-stop-sub-{id}")))
                                    .size(px(22.0))
                                    .rounded(px(5.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .invisible()
                                    .group_hover(group_name, |s| s.visible())
                                    .hover(|s| s.bg(tint(colors::ACCENT_RED(), 0.16)))
                                    .child(icon(Icon::StopFill, 10.0, colors::TEXT_SECONDARY()))
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .on_click(cx.listener(move |this, _ev: &ClickEvent, _w, cx| {
                                        cx.stop_propagation();
                                        if desc_count > 0 {
                                            this.running_tasks_ui.confirm_stop_id = Some(sub_id_stop.clone());
                                            cx.notify();
                                        } else {
                                            this.stop_running_subagent(sub_id_stop.clone(), cx);
                                        }
                                    })),
                            )
                            .into_any_element()
                    })
                    .into_any_element()
            }
            TaskKind::Shell {
                id,
                subagent_id,
                title,
                command,
                owner_label,
                started_at,
            } => {
                let tool_id = id.clone();
                let tool_id_stop = id.clone();
                let sub_stop = subagent_id.clone();
                let display = command
                    .as_deref()
                    .map(|c| c.lines().next().unwrap_or(c).trim())
                    .filter(|c| !c.is_empty())
                    .unwrap_or(title.as_str())
                    .to_string();
                let elapsed = elapsed_secs_since_rfc3339(started_at)
                    .map(format_elapsed)
                    .unwrap_or_default();
                let group_name: SharedString = format!("rt-sh-{id}").into();
                let row_id: SharedString = format!("rt-row-sh-{id}").into();
                let spin_id: SharedString = format!("rt-spin-sh-{id}").into();

                div()
                    .id(row_id)
                    .group(group_name.clone())
                    .w_full()
                    .min_h(px(30.0))
                    .px(px(8.0))
                    .py(px(4.0))
                    .rounded(px(8.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .cursor_pointer()
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .on_click(cx.listener(move |this, _ev: &ClickEvent, _w, cx| {
                        this.open_running_shell(tool_id.clone(), cx);
                    }))
                    .children(guide)
                    .child(task_spinner(spin_id, colors::ACCENT_AMBER(), false))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .font_family("JetBrains Mono")
                                    .text_size(px(11.5))
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(display),
                            )
                            .when_some(owner_label.clone(), |d, owner| {
                                d.child(
                                    div()
                                        .flex_shrink_0()
                                        .text_size(px(10.5))
                                        .text_color(colors::TEXT_MUTED())
                                        .child(owner),
                                )
                            }),
                    )
                    .child(
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .when(!elapsed.is_empty(), |d| {
                                d.child(
                                    div()
                                        .text_size(px(11.0))
                                        .text_color(colors::TEXT_MUTED())
                                        .child(elapsed),
                                )
                            })
                            .child(
                                div()
                                    .id(SharedString::from(format!("rt-stop-sh-{id}")))
                                    .size(px(22.0))
                                    .rounded(px(5.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .invisible()
                                    .group_hover(group_name, |s| s.visible())
                                    .hover(|s| s.bg(tint(colors::ACCENT_RED(), 0.16)))
                                    .child(icon(Icon::StopFill, 10.0, colors::TEXT_SECONDARY()))
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .on_click(cx.listener(move |this, _ev: &ClickEvent, _w, cx| {
                                        cx.stop_propagation();
                                        this.stop_running_shell(tool_id_stop.clone(), sub_stop.clone(), cx);
                                    })),
                            ),
                    )
                    .into_any_element()
            }
            TaskKind::Ask {
                id,
                subagent_id,
                title,
                started_at,
            } => {
                let ask_id = id.clone();
                let ask_id_stop = id.clone();
                let sub_open = subagent_id.clone();
                let elapsed = elapsed_secs_since_rfc3339(started_at)
                    .map(format_elapsed)
                    .unwrap_or_default();
                let group_name: SharedString = format!("rt-ask-{id}").into();
                let row_id: SharedString = format!("rt-row-ask-{id}").into();
                let spin_id: SharedString = format!("rt-spin-ask-{id}").into();

                div()
                    .id(row_id)
                    .group(group_name.clone())
                    .w_full()
                    .min_h(px(30.0))
                    .px(px(8.0))
                    .py(px(4.0))
                    .rounded(px(8.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .cursor_pointer()
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .on_click(cx.listener(move |this, _ev: &ClickEvent, _w, cx| {
                        this.open_running_ask(ask_id.clone(), sub_open.clone(), cx);
                    }))
                    .children(guide)
                    .child(task_spinner(spin_id, colors::ACCENT_BLUE(), true))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(12.0))
                            .text_color(colors::TEXT_PRIMARY())
                            .child(title.clone()),
                    )
                    .child(
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .when(!elapsed.is_empty(), |d| {
                                d.child(
                                    div()
                                        .text_size(px(11.0))
                                        .text_color(colors::TEXT_MUTED())
                                        .child(elapsed),
                                )
                            })
                            .child(
                                div()
                                    .id(SharedString::from(format!("rt-stop-ask-{id}")))
                                    .size(px(22.0))
                                    .rounded(px(5.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .invisible()
                                    .group_hover(group_name, |s| s.visible())
                                    .hover(|s| s.bg(tint(colors::ACCENT_RED(), 0.16)))
                                    .child(icon(Icon::StopFill, 10.0, colors::TEXT_SECONDARY()))
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .on_click(cx.listener(move |this, _ev: &ClickEvent, _w, cx| {
                                        cx.stop_propagation();
                                        this.stop_running_ask(ask_id_stop.clone(), cx);
                                    })),
                            ),
                    )
                    .into_any_element()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{AskOption, AskQuestion};

    fn dummy_session() -> SessionDetail {
        SessionDetail {
            id: "s1".into(),
            title: "Test".into(),
            cwd: None,
            created_at: "2026-12-08T01:00:00Z".into(),
            updated_at: "2026-12-08T01:00:00Z".into(),
            pinned_sections: vec![],
            active_agents: vec![],
            delegate_unlocked: true,
            running_tools: 0,
            running_subagents: 0,
            active_turn: false,
            cache_stats: None,
            compactions: vec![],
            messages: vec![],
            sections: vec![],
            tools: vec![],
            turns: vec![],
            subagents: vec![],
            browsers: vec![],
            schedules: vec![],
            asks: vec![],
            has_interrupted_work: false,
            device: None,
        }
    }

    fn sub(id: &str, parent: Option<&str>, status: &str, title: &str) -> SubagentDetail {
        SubagentDetail {
            id: id.into(),
            session_id: "s1".into(),
            parent_subagent_id: parent.map(Into::into),
            title: title.into(),
            model: "anthropic/claude-sonnet".into(),
            display_name: Some("Sonnet".into()),
            effort: None,
            prompt: "do work".into(),
            status: status.into(),
            created_at: "2026-12-08T01:00:00Z".into(),
            finished_at: None,
            messages: vec![],
            sections: vec![],
            tools: vec![],
            turns: vec![],
        }
    }

    fn tool(id: &str, status: ToolRunStatus, command: &str) -> ToolRunInfo {
        ToolRunInfo {
            id: id.into(),
            session_id: "s1".into(),
            tool: "bash".into(),
            title: "bash".into(),
            status,
            command: Some(command.into()),
            log_path: None,
            image_path: None,
            media_path: None,
            media_kind: None,
            parent_tool_id: None,
            path: None,
            diff: None,
            added_lines: None,
            removed_lines: None,
            line_range: None,
            detail: None,
            exit_code: None,
            output: None,
            started_at: "2026-12-08T01:02:00Z".into(),
            finished_at: None,
        }
    }

    #[test]
    fn empty_when_nothing_running() {
        let mut s = dummy_session();
        s.subagents.push(sub("a", None, "completed", "Done"));
        s.tools.push(tool("t1", ToolRunStatus::Completed, "ls"));
        let tree = build_running_tasks_tree(&s, &HashSet::new());
        assert!(tree.is_empty());
        assert_eq!(tree.pill_label(), "");
    }

    #[test]
    fn builds_nested_subagents_and_background_shells() {
        let mut s = dummy_session();
        let mut parent = sub("p1", None, "running", "Refactor UI");
        parent.tools.push(tool("tp1", ToolRunStatus::Backgrounded, "cargo watch"));
        let mut child = sub("c1", Some("p1"), "running", "Check styles");
        child.tools.push(tool("tc1", ToolRunStatus::Backgrounded, "bun test --watch"));
        s.subagents.push(parent);
        s.subagents.push(child);
        s.tools.push(tool("tm1", ToolRunStatus::Backgrounded, "npm run dev"));

        let tree = build_running_tasks_tree(&s, &HashSet::new());
        assert_eq!(tree.subagent_count, 2);
        assert_eq!(tree.command_count, 3);
        assert_eq!(tree.pill_label(), "2 subagents \u{00b7} 3 commands");
        assert_eq!(tree.subagent_roots.len(), 1);
        assert_eq!(tree.background_commands.len(), 1);

        let root = &tree.subagent_roots[0];
        match &root.kind {
            TaskKind::Subagent { id, descendant_count, .. } => {
                assert_eq!(id, "p1");
                // c1 + tc1 + tp1 = 3 descendants
                assert_eq!(*descendant_count, 3);
            }
            _ => panic!("expected subagent root"),
        }
        assert_eq!(root.children.len(), 2); // c1 and tp1
    }

    #[test]
    fn promotes_orphaned_child_subagent_and_marks_waiting_on_ask() {
        let mut s = dummy_session();
        s.subagents.push(sub("p1", None, "completed", "Finished Parent"));
        s.subagents.push(sub("c1", Some("p1"), "running", "Still Going"));
        s.asks.push(AskInfo {
            id: "ask1".into(),
            session_id: "s1".into(),
            subagent_id: Some("c1".into()),
            questions: vec![AskQuestion {
                question: "Continue?".into(),
                header: "Confirm".into(),
                options: vec![
                    AskOption { label: "Yes".into(), description: "".into(), preview: None },
                    AskOption { label: "No".into(), description: "".into(), preview: None },
                ],
                multi_select: false,
            }],
            status: AskStatus::Pending,
            background: true,
            agent: None,
            created_at: "2026-12-08T01:03:00Z".into(),
            resolved_at: None,
            resolved_by: None,
            answers: None,
            notes: None,
            reason: None,
            path: "".into(),
        });

        let tree = build_running_tasks_tree(&s, &HashSet::new());
        assert_eq!(tree.subagent_roots.len(), 1);
        assert_eq!(tree.ask_count, 1);
        match &tree.subagent_roots[0].kind {
            TaskKind::Subagent { id, status, descendant_count, .. } => {
                assert_eq!(id, "c1");
                assert_eq!(*status, TaskStatus::Waiting);
                assert_eq!(*descendant_count, 1);
            }
            _ => panic!("expected promoted subagent"),
        }
    }

    #[test]
    fn handles_parent_cycles_without_infinite_loop() {
        let mut s = dummy_session();
        s.subagents.push(sub("a", Some("b"), "running", "A"));
        s.subagents.push(sub("b", Some("a"), "running", "B"));
        let tree = build_running_tasks_tree(&s, &HashSet::new());
        assert_eq!(tree.subagent_count, 2);
        assert_eq!(tree.subagent_roots.len(), 1);
        assert_eq!(tree.subagent_roots[0].children.len(), 1);
    }

    #[test]
    fn formats_elapsed_compactly() {
        assert_eq!(format_elapsed(0), "0s");
        assert_eq!(format_elapsed(45), "45s");
        assert_eq!(format_elapsed(60), "1m");
        assert_eq!(format_elapsed(1080), "18m");
        assert_eq!(format_elapsed(3600), "1h");
        assert_eq!(format_elapsed(4320), "1h 12m");
    }
}
