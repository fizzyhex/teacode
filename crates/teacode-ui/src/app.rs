use std::collections::HashMap;
use std::sync::mpsc;
use std::time::Duration;

use gpui::prelude::FluentBuilder;
use gpui::{
    div, px, rgba, AppContext, ClipboardItem, Context, Entity, InteractiveElement, IntoElement,
    KeyDownEvent, ParentElement, Render, SharedString, StatefulInteractiveElement, Styled, Window,
};
use serde_json::json;

use crate::highlight::{color_for_highlight, highlight_code};
use crate::input::{TextInput, TextInputEvent};
use crate::markdown::{parse_markdown, InlineSpan, MdBlock};
use crate::protocol::{
    CacheStats, ChatSection, DaemonEvent, Mention, ModelInfo, ReasoningLevel, SessionDetail,
    SessionSummary, ToolRunInfo, UsageLimit, UserMessage,
};
use crate::rpc::{DaemonClient, RpcInbox};
use crate::theme::{backdrop_grid_and_noise, colors, pill_bg};

#[derive(Debug, Clone, PartialEq, Eq)]
enum ActiveTab {
    Chat,
    Terminal(String),
}

struct TerminalPane {
    id: String,
    title: String,
    buffer: String,
    exited: Option<i32>,
}

enum TimelineItem {
    User(UserMessage),
    Section(ChatSection),
}

impl TimelineItem {
    fn timestamp(&self) -> &str {
        match self {
            Self::User(u) => &u.timestamp,
            Self::Section(s) => &s.created_at,
        }
    }
}

pub struct TeaCodeApp {
    client: DaemonClient,
    connected: bool,
    status_error: Option<String>,
    toast_notice: Option<String>,

    models: Vec<ModelInfo>,
    usage_limits: Vec<UsageLimit>,

    sessions: Vec<SessionSummary>,
    active_session_id: Option<String>,
    active_detail: Option<SessionDetail>,

    // Live streaming buffers keyed by section_id
    streaming_sections: HashMap<String, String>,
    streaming_active: bool,
    active_thinking: String,
    last_cache_stats: Option<CacheStats>,

    // Tileable tabs & popout pinned sections
    active_tab: ActiveTab,
    tiled_terminal_id: Option<String>,
    terminals: Vec<TerminalPane>,
    popout_section_path: Option<String>,

    // Composer state
    search_input: Entity<TextInput>,
    chat_input: Entity<TextInput>,
    terminal_input: Entity<TextInput>,
    cwd_input: Entity<TextInput>,
    show_cwd_editor: bool,
    mention_overrides: HashMap<String, (String, ReasoningLevel)>,
}

impl TeaCodeApp {
    pub fn new(daemon_url: String, cx: &mut Context<Self>) -> Self {
        let (client, rx) = DaemonClient::spawn(daemon_url);

        let search_input = cx.new(|cx| TextInput::new("Search sessions (Ctrl+K)...", false, cx));
        let chat_input = cx.new(|cx| {
            TextInput::new(
                "Message agents... (@Claude, @Gemini · Shift+Enter for newline)",
                true,
                cx,
            )
        });
        let terminal_input = cx.new(|cx| TextInput::new("Type shell command + Enter...", false, cx));
        let cwd_input = cx.new(|cx| TextInput::new("Optional working directory...", false, cx));

        cx.subscribe(&search_input, |this, _input, ev, cx| match ev {
            TextInputEvent::Changed(q) | TextInputEvent::Submit(q) => {
                this.client
                    .call("session.list", "session.list", json!({ "query": q }));
                cx.notify();
            }
        })
        .detach();

        cx.subscribe(&chat_input, |this, input, ev, cx| match ev {
            TextInputEvent::Submit(text) => {
                let trimmed = text.trim().to_string();
                if !trimmed.is_empty() {
                    this.send_chat_message(trimmed, cx);
                    input.update(cx, |i, cx| i.clear(cx));
                }
            }
            TextInputEvent::Changed(_) => {
                cx.notify();
            }
        })
        .detach();

        cx.subscribe(&terminal_input, |this, input, ev, cx| {
            if let TextInputEvent::Submit(cmd) = ev {
                if let Some(tid) = this.current_terminal_id() {
                    this.client.call(
                        "terminal.input",
                        "terminal.input",
                        json!({ "terminalId": tid, "data": format!("{}\n", cmd) }),
                    );
                    input.update(cx, |i, cx| i.clear(cx));
                }
            }
        })
        .detach();

        cx.spawn(async move |this, cx| {
            Self::drain_inbox_loop(this, rx, cx).await;
        })
        .detach();

        Self {
            client,
            connected: false,
            status_error: None,
            toast_notice: None,
            models: Vec::new(),
            usage_limits: Vec::new(),
            sessions: Vec::new(),
            active_session_id: None,
            active_detail: None,
            streaming_sections: HashMap::new(),
            streaming_active: false,
            active_thinking: String::new(),
            last_cache_stats: None,
            active_tab: ActiveTab::Chat,
            tiled_terminal_id: None,
            terminals: Vec::new(),
            popout_section_path: None,
            search_input,
            chat_input,
            terminal_input,
            cwd_input,
            show_cwd_editor: false,
            mention_overrides: HashMap::new(),
        }
    }

    async fn drain_inbox_loop(
        this: gpui::WeakEntity<Self>,
        rx: mpsc::Receiver<RpcInbox>,
        cx: &mut gpui::AsyncApp,
    ) {
        loop {
            let mut batch = Vec::new();
            while let Ok(msg) = rx.try_recv() {
                batch.push(msg);
            }
            if !batch.is_empty() {
                let updated = this.update(cx, |app, cx| {
                    for msg in batch {
                        app.handle_inbox(msg, cx);
                    }
                    cx.notify();
                });
                if updated.is_err() {
                    break;
                }
            }
            cx.background_executor()
                .timer(Duration::from_millis(16))
                .await;
        }
    }

    fn on_global_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = ev.keystroke.key.as_str();
        let mods = ev.keystroke.modifiers;
        let cmd = mods.control || mods.platform;

        if cmd && key == "n" {
            self.create_session(cx);
            cx.notify();
        } else if cmd && key == "k" {
            let handle = self.search_input.read(cx).focus_handle.clone();
            handle.focus(window);
            cx.notify();
        } else if key == "escape" && self.streaming_active {
            if let Some(sid) = &self.active_session_id {
                self.client
                    .call("chat.stop", "chat.stop", json!({ "sessionId": sid }));
            }
        }
    }

    fn copy_with_toast(&mut self, text: String, label: &str, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(text));
        self.toast_notice = Some(format!("Copied {}", label));
        cx.notify();
        cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(1400))
                .await;
            let _ = this.update(cx, |app, cx| {
                app.toast_notice = None;
                cx.notify();
            });
        })
        .detach();
    }

    fn handle_inbox(&mut self, msg: RpcInbox, _cx: &mut Context<Self>) {
        match msg {
            RpcInbox::Connected => {
                self.connected = true;
                self.status_error = None;
                self.client.call("models.list", "models.list", json!({}));
                self.client.call("session.list", "session.list", json!({}));
            }
            RpcInbox::Disconnected(reason) => {
                self.connected = false;
                self.status_error = Some(reason);
            }
            RpcInbox::Response { tag, result } => match result {
                Ok(val) => match tag.as_str() {
                    "models.list" => {
                        if let Ok(models) = serde_json::from_value::<Vec<ModelInfo>>(val) {
                            let limits: Vec<UsageLimit> = models
                                .iter()
                                .filter_map(|m| m.usage_limits.as_ref())
                                .flatten()
                                .cloned()
                                .collect();
                            if !limits.is_empty() {
                                self.usage_limits = limits;
                            }
                            self.models = models;
                        }
                    }
                    "session.list" => {
                        if let Ok(list) = serde_json::from_value::<Vec<SessionSummary>>(val) {
                            self.sessions = list;
                            if self.active_session_id.is_none() {
                                if let Some(first) = self.sessions.first() {
                                    self.select_session(first.id.clone());
                                }
                            }
                        }
                    }
                    "session.create" => {
                        if let Ok(summary) = serde_json::from_value::<SessionSummary>(val) {
                            let id = summary.id.clone();
                            self.sessions.retain(|s| s.id != id);
                            self.sessions.insert(0, summary);
                            self.select_session(id);
                        }
                    }
                    "session.get" | "session.resume" => {
                        if let Ok(detail) = serde_json::from_value::<SessionDetail>(val) {
                            self.last_cache_stats = detail.cache_stats.clone();
                            self.popout_section_path = detail.pinned_sections.first().cloned();
                            self.active_detail = Some(detail);
                        }
                    }
                    "terminal.open" => {
                        if let Some(tid) = val.get("terminalId").and_then(|v| v.as_str()) {
                            let buf = val
                                .get("bufferedOutput")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            if !self.terminals.iter().any(|t| t.id == tid) {
                                self.terminals.push(TerminalPane {
                                    id: tid.to_string(),
                                    title: tid.to_string(),
                                    buffer: buf,
                                    exited: None,
                                });
                            }
                            self.tiled_terminal_id = Some(tid.to_string());
                        }
                    }
                    _ => {}
                },
                Err(err) => {
                    self.status_error = Some(err);
                }
            },
            RpcInbox::Event(ev) => self.handle_daemon_event(ev),
        }
    }

    fn handle_daemon_event(&mut self, ev: DaemonEvent) {
        match ev {
            DaemonEvent::SessionUpdated { session } => {
                if let Some(existing) = self.sessions.iter_mut().find(|s| s.id == session.id) {
                    *existing = session.clone();
                } else {
                    self.sessions.insert(0, session.clone());
                }
                if self.active_session_id.as_deref() == Some(session.id.as_str()) {
                    if let Some(detail) = &mut self.active_detail {
                        detail.title = session.title;
                        detail.cwd = session.cwd;
                        detail.pinned_sections = session.pinned_sections;
                        detail.active_agents = session.active_agents;
                        detail.running_tools = session.running_tools;
                        detail.running_subagents = session.running_subagents;
                    }
                }
            }
            DaemonEvent::UserMessage {
                session_id,
                message,
            } => {
                if self.active_session_id.as_deref() == Some(session_id.as_str()) {
                    if let Some(detail) = &mut self.active_detail {
                        if !detail.messages.iter().any(|m| m.id == message.id) {
                            detail.messages.push(message);
                        }
                    }
                }
            }
            DaemonEvent::TurnStarted { session_id, .. } => {
                if self.active_session_id.as_deref() == Some(session_id.as_str()) {
                    self.streaming_active = true;
                    self.active_thinking.clear();
                    self.status_error = None;
                }
            }
            DaemonEvent::ThinkingDelta {
                session_id, delta, ..
            } => {
                if self.active_session_id.as_deref() == Some(session_id.as_str()) {
                    self.active_thinking.push_str(&delta);
                }
            }
            DaemonEvent::SectionDelta {
                session_id,
                section_id,
                delta,
                ..
            } => {
                if self.active_session_id.as_deref() == Some(session_id.as_str()) {
                    self.streaming_sections
                        .entry(section_id)
                        .or_default()
                        .push_str(&delta);
                }
            }
            DaemonEvent::SectionUpdated {
                session_id,
                section,
            } => {
                if self.active_session_id.as_deref() == Some(session_id.as_str()) {
                    self.streaming_sections.remove(&section.id);
                    if let Some(detail) = &mut self.active_detail {
                        if let Some(existing) =
                            detail.sections.iter_mut().find(|s| s.path == section.path)
                        {
                            *existing = section;
                        } else {
                            detail.sections.push(section);
                        }
                    }
                }
            }
            DaemonEvent::SectionPinned {
                session_id,
                section_path,
                pinned,
            } => {
                if self.active_session_id.as_deref() == Some(session_id.as_str()) {
                    if pinned {
                        self.popout_section_path = Some(section_path.clone());
                    } else if self.popout_section_path.as_deref() == Some(section_path.as_str()) {
                        self.popout_section_path = None;
                    }
                }
            }
            DaemonEvent::ToolStarted {
                session_id, tool, ..
            }
            | DaemonEvent::ToolFinished {
                session_id, tool, ..
            } => {
                if self.active_session_id.as_deref() == Some(session_id.as_str()) {
                    if let Some(detail) = &mut self.active_detail {
                        if let Some(existing) = detail.tools.iter_mut().find(|t| t.id == tool.id) {
                            *existing = tool;
                        } else {
                            detail.tools.push(tool);
                        }
                    }
                }
            }
            DaemonEvent::TerminalData {
                terminal_id, data, ..
            } => {
                if let Some(term) = self.terminals.iter_mut().find(|t| t.id == terminal_id) {
                    term.buffer.push_str(&data);
                    if term.buffer.len() > 24_000 {
                        let drain_to = term.buffer.len() - 20_000;
                        term.buffer.drain(..drain_to);
                    }
                }
            }
            DaemonEvent::TerminalExit {
                terminal_id,
                exit_code,
                ..
            } => {
                if let Some(term) = self.terminals.iter_mut().find(|t| t.id == terminal_id) {
                    term.exited = exit_code;
                }
            }
            DaemonEvent::TurnFinished {
                session_id,
                cache_stats,
                usage_limits,
                error,
                subagent_id,
                ..
            } => {
                if self.active_session_id.as_deref() == Some(session_id.as_str())
                    && subagent_id.is_none()
                {
                    self.streaming_active = false;
                    self.streaming_sections.clear();
                    if let Some(stats) = cache_stats {
                        self.last_cache_stats = Some(stats);
                    }
                    if let Some(limits) = usage_limits {
                        if !limits.is_empty() {
                            self.usage_limits = limits;
                        }
                    }
                    if let Some(err) = error {
                        self.status_error = Some(err);
                    }
                }
            }
            _ => {}
        }
    }

    fn select_session(&mut self, id: String) {
        if let Some(prev) = &self.active_session_id {
            self.client.call(
                "session.unsubscribe",
                "session.unsubscribe",
                json!({ "id": prev }),
            );
        }
        self.active_session_id = Some(id.clone());
        self.streaming_sections.clear();
        self.streaming_active = false;
        self.active_tab = ActiveTab::Chat;
        self.client
            .call("session.subscribe", "session.subscribe", json!({ "id": id }));
        self.client
            .call("session.get", "session.get", json!({ "id": id }));
    }

    fn create_session(&mut self, cx: &mut Context<Self>) {
        let cwd = self.cwd_input.read(cx).value().trim().to_string();
        let params = if cwd.is_empty() {
            json!({})
        } else {
            json!({ "cwd": cwd })
        };
        self.client.call("session.create", "session.create", params);
    }

    fn current_terminal_id(&self) -> Option<String> {
        match &self.active_tab {
            ActiveTab::Terminal(id) => Some(id.clone()),
            ActiveTab::Chat => self.tiled_terminal_id.clone(),
        }
    }

    fn extract_mentions_from_input(&self, text: &str) -> Vec<Mention> {
        let mut out = Vec::new();
        for token in text.split_whitespace() {
            if let Some(raw) = token.strip_prefix('@') {
                let alias: String = raw
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                    .collect();
                if alias.is_empty() {
                    continue;
                }
                if out
                    .iter()
                    .any(|m: &Mention| m.agent.eq_ignore_ascii_case(&alias))
                {
                    continue;
                }
                let key = alias.to_lowercase();
                let (model, reasoning) = if let Some((m, r)) = self.mention_overrides.get(&key) {
                    (Some(m.clone()), Some(*r))
                } else if let Some(found) = self
                    .models
                    .iter()
                    .find(|m| m.agent_alias.eq_ignore_ascii_case(&alias))
                {
                    (Some(found.id.clone()), Some(found.default_reasoning))
                } else {
                    (None, None)
                };
                out.push(Mention {
                    agent: alias,
                    provider: None,
                    model,
                    reasoning,
                });
            }
        }
        out
    }

    fn send_chat_message(&mut self, text: String, cx: &mut Context<Self>) {
        let Some(session_id) = self.active_session_id.clone() else {
            self.create_session(cx);
            return;
        };
        let mentions = self.extract_mentions_from_input(&text);
        let cwd = self.cwd_input.read(cx).value().trim().to_string();
        let mut params = json!({
            "sessionId": session_id,
            "text": text,
            "mentions": mentions,
        });
        if !cwd.is_empty() {
            params["cwd"] = json!(cwd);
        }
        self.client.call("chat.send", "chat.send", params);
    }

    fn cycle_mention_model(&mut self, alias: &str) {
        let matching: Vec<&ModelInfo> = self
            .models
            .iter()
            .filter(|m| m.agent_alias.eq_ignore_ascii_case(alias))
            .collect();
        if matching.is_empty() {
            return;
        }
        let key = alias.to_lowercase();
        let current = self.mention_overrides.get(&key).cloned();
        let next_idx = current
            .as_ref()
            .and_then(|(id, _)| matching.iter().position(|m| &m.id == id))
            .map(|i| (i + 1) % matching.len())
            .unwrap_or(0);
        let chosen = matching[next_idx];
        let reasoning = current
            .map(|(_, r)| r)
            .unwrap_or(chosen.default_reasoning);
        self.mention_overrides
            .insert(key, (chosen.id.clone(), reasoning));
    }

    fn cycle_mention_reasoning(&mut self, alias: &str) {
        let key = alias.to_lowercase();
        let default_model = self
            .models
            .iter()
            .find(|m| m.agent_alias.eq_ignore_ascii_case(alias))
            .map(|m| (m.id.clone(), m.default_reasoning))
            .unwrap_or_else(|| (alias.to_string(), ReasoningLevel::Medium));
        let entry = self.mention_overrides.entry(key).or_insert(default_model);
        entry.1 = entry.1.next();
    }

    // -----------------------------------------------------------------------
    // Rendering Helpers
    // -----------------------------------------------------------------------

    fn render_sidebar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let active_id = self.active_session_id.clone();

        div()
            .w(px(248.0))
            .flex_shrink_0()
            .h_full()
            .flex()
            .flex_col()
            .bg(colors::BG_SURFACE())
            .border_r_1()
            .border_color(colors::BORDER_SUBTLE())
            .child(
                div()
                    .px(px(14.0))
                    .py(px(12.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .border_b_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .w(px(8.0))
                                    .h(px(8.0))
                                    .rounded_full()
                                    .bg(if self.connected {
                                        colors::ACCENT_GREEN()
                                    } else {
                                        colors::ACCENT_RED()
                                    }),
                            )
                            .child(
                                div()
                                    .text_size(px(14.0))
                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child("teacode"),
                            ),
                    )
                    .child(
                        div()
                            .id("new-session-btn")
                            .px(px(8.0))
                            .py(px(4.0))
                            .rounded(px(5.0))
                            .bg(colors::BG_ELEVATED())
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .border_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .text_size(px(12.0))
                            .text_color(colors::TEXT_PRIMARY())
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                this.create_session(cx);
                            }))
                            .child("+ New"),
                    ),
            )
            .child(
                div()
                    .px(px(10.0))
                    .py(px(8.0))
                    .w_full()
                    .min_w_0()
                    .child(self.search_input.clone()),
            )
            .child(
                div()
                    .id("session-list")
                    .flex_1()
                    .min_w_0()
                    .overflow_y_scroll()
                    .px(px(8.0))
                    .py(px(4.0))
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .children(self.sessions.iter().map(|s| {
                        let sid = s.id.clone();
                        let sid_del = s.id.clone();
                        let is_active = active_id.as_deref() == Some(s.id.as_str());
                        div()
                            .id(SharedString::from(format!("sess-{}", s.id)))
                            .w_full()
                            .min_w_0()
                            .px(px(10.0))
                            .py(px(8.0))
                            .rounded(px(6.0))
                            .cursor_pointer()
                            .bg(if is_active {
                                colors::BG_ACTIVE()
                            } else {
                                colors::BG_SURFACE()
                            })
                            .hover(|st| st.bg(colors::BG_HOVER()))
                            .border_1()
                            .border_color(if is_active {
                                colors::BORDER_STRONG()
                            } else {
                                rgba(0x00000000)
                            })
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                this.select_session(sid.clone());
                                cx.notify();
                            }))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .flex()
                                    .flex_col()
                                    .gap(px(2.0))
                                    .overflow_hidden()
                                    .child(
                                        div()
                                            .w_full()
                                            .min_w_0()
                                            .text_size(px(12.5))
                                            .text_color(colors::TEXT_PRIMARY())
                                            .child(s.title.clone()),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(10.5))
                                            .text_color(colors::TEXT_MUTED())
                                            .child(format!(
                                                "{}{}",
                                                s.id,
                                                if s.running_tools > 0 {
                                                    format!(" · {} running", s.running_tools)
                                                } else {
                                                    String::new()
                                                }
                                            )),
                                    ),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("del-{}", s.id)))
                                    .flex_shrink_0()
                                    .px(px(5.0))
                                    .py(px(2.0))
                                    .rounded(px(4.0))
                                    .text_size(px(11.0))
                                    .text_color(colors::TEXT_MUTED())
                                    .hover(|st| st.text_color(colors::ACCENT_RED()))
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.client.call(
                                            "session.delete",
                                            "session.delete",
                                            json!({ "id": sid_del }),
                                        );
                                        this.sessions.retain(|x| x.id != sid_del);
                                        if this.active_session_id.as_deref()
                                            == Some(sid_del.as_str())
                                        {
                                            this.active_session_id = None;
                                            this.active_detail = None;
                                        }
                                        cx.notify();
                                    }))
                                    .child("×"),
                            )
                    })),
            )
            .child(
                div()
                    .px(px(12.0))
                    .py(px(10.0))
                    .border_t_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        div()
                            .text_size(px(11.0))
                            .text_color(colors::TEXT_SECONDARY())
                            .child(format!("{} models detected", self.models.len())),
                    )
                    .children(self.usage_limits.iter().take(2).map(|u| {
                        div()
                            .text_size(px(10.5))
                            .text_color(colors::ACCENT_BLUE())
                            .child(format!(
                                "{} · {}% left",
                                u.label,
                                u.remaining_percent.map(|p| p.round() as i32).unwrap_or(100)
                            ))
                    })),
            )
    }

    fn render_markdown_blocks(
        &self,
        session_id: &str,
        section_path: &str,
        content: &str,
        is_streaming: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let blocks = parse_markdown(content, is_streaming);
        let sid_owned = session_id.to_string();
        let path_owned = section_path.to_string();

        div()
            .w_full()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(7.0))
            .children(blocks.into_iter().enumerate().map(move |(bidx, block)| match block {
                MdBlock::Heading { level, text } => {
                    let size = match level {
                        1 => px(17.0),
                        2 => px(15.0),
                        _ => px(13.5),
                    };
                    div()
                        .w_full()
                        .min_w_0()
                        .text_size(size)
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(colors::TEXT_PRIMARY())
                        .child(text)
                        .into_any_element()
                }
                MdBlock::Checkbox {
                    line_index,
                    checked,
                    spans,
                } => {
                    let sid = sid_owned.clone();
                    let spath = path_owned.clone();
                    let next_checked = !checked;
                    div()
                        .w_full()
                        .min_w_0()
                        .flex()
                        .items_start()
                        .gap(px(8.0))
                        .child(
                            div()
                                .id(SharedString::from(format!("cb-{}-{}", spath, line_index)))
                                .flex_shrink_0()
                                .mt(px(2.0))
                                .w(px(16.0))
                                .h(px(16.0))
                                .rounded(px(4.0))
                                .border_1()
                                .border_color(if checked {
                                    colors::ACCENT_GREEN()
                                } else {
                                    colors::BORDER_STRONG()
                                })
                                .bg(if checked {
                                    pill_bg(colors::ACCENT_GREEN())
                                } else {
                                    colors::BG_SURFACE()
                                })
                                .flex()
                                .items_center()
                                .justify_center()
                                .text_size(px(11.0))
                                .text_color(colors::ACCENT_GREEN())
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _ev, _w, _cx| {
                                    this.client.call(
                                        "section.toggleCheckbox",
                                        "section.toggleCheckbox",
                                        json!({
                                            "sessionId": sid,
                                            "sectionPath": spath,
                                            "line": line_index,
                                            "checked": next_checked,
                                        }),
                                    );
                                }))
                                .child(if checked { "✓" } else { "" }),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .child(self.render_inlines(&sid_owned, bidx, spans, cx)),
                        )
                        .into_any_element()
                }
                MdBlock::Bullet { spans } => div()
                    .w_full()
                    .min_w_0()
                    .flex()
                    .items_start()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_shrink_0()
                            .text_color(colors::TEXT_MUTED())
                            .child("•"),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(self.render_inlines(&sid_owned, bidx, spans, cx)),
                    )
                    .into_any_element(),
                MdBlock::CodeBlock { lang, code } => {
                    let highlighted = highlight_code(&lang, &code);
                    let code_for_copy = code.clone();
                    div()
                        .w_full()
                        .min_w_0()
                        .p(px(10.0))
                        .rounded(px(6.0))
                        .bg(colors::BG_VOID())
                        .border_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .flex()
                        .flex_col()
                        .gap(px(4.0))
                        .child(
                            div()
                                .w_full()
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .text_size(px(10.5))
                                        .text_color(colors::TEXT_MUTED())
                                        .child(if lang.is_empty() {
                                            "code".to_string()
                                        } else {
                                            lang
                                        }),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!(
                                            "copy-code-{}-{}",
                                            path_owned, bidx
                                        )))
                                        .px(px(6.0))
                                        .py(px(1.0))
                                        .rounded(px(4.0))
                                        .bg(colors::BG_ELEVATED())
                                        .hover(|s| s.bg(colors::BG_HOVER()))
                                        .text_size(px(10.5))
                                        .text_color(colors::TEXT_SECONDARY())
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            this.copy_with_toast(
                                                code_for_copy.clone(),
                                                "code block",
                                                cx,
                                            );
                                        }))
                                        .child("Copy"),
                                ),
                        )
                        .children(highlighted.into_iter().map(|line_spans| {
                            div()
                                .w_full()
                                .min_w_0()
                                .flex()
                                .flex_wrap()
                                .text_size(px(12.0))
                                .children(line_spans.into_iter().map(|sp| {
                                    div()
                                        .min_w_0()
                                        .text_color(color_for_highlight(sp.highlight_idx))
                                        .child(sp.text)
                                }))
                        }))
                        .into_any_element()
                }
                MdBlock::Paragraph { spans } => div()
                    .w_full()
                    .min_w_0()
                    .child(self.render_inlines(&sid_owned, bidx, spans, cx))
                    .into_any_element(),
                MdBlock::StreamingPending => div()
                    .text_size(px(13.0))
                    .text_color(colors::TEXT_MUTED())
                    .child("...")
                    .into_any_element(),
            }))
    }

    fn render_inlines(
        &self,
        session_id: &str,
        block_idx: usize,
        spans: Vec<InlineSpan>,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        // Fast path: pure text wraps natively at word boundaries inside a single div
        if spans.len() == 1 {
            if let InlineSpan::Text(t) = &spans[0] {
                return div()
                    .w_full()
                    .min_w_0()
                    .text_size(px(13.0))
                    .text_color(colors::TEXT_PRIMARY())
                    .child(t.clone())
                    .into_any_element();
            }
        }

        let sid = session_id.to_string();
        div()
            .w_full()
            .min_w_0()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(4.0))
            .text_size(px(13.0))
            .text_color(colors::TEXT_PRIMARY())
            .children(spans.into_iter().enumerate().map(move |(sidx, span)| match span {
                InlineSpan::Text(t) => div().min_w_0().child(t).into_any_element(),
                InlineSpan::Bold(t) => div()
                    .min_w_0()
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .child(t)
                    .into_any_element(),
                InlineSpan::Code(c) => div()
                    .min_w_0()
                    .px(px(5.0))
                    .py(px(1.0))
                    .rounded(px(4.0))
                    .bg(colors::BG_ACTIVE())
                    .text_size(px(12.0))
                    .text_color(colors::TEXT_SECONDARY())
                    .child(c)
                    .into_any_element(),
                InlineSpan::ScriptLink { label, script_path } => {
                    let s_id = sid.clone();
                    let script = script_path.clone();
                    div()
                        .id(SharedString::from(format!("sh-{}-{}", block_idx, sidx)))
                        .px(px(7.0))
                        .py(px(2.0))
                        .rounded(px(5.0))
                        .bg(pill_bg(colors::ACCENT_AMBER()))
                        .border_1()
                        .border_color(colors::ACCENT_AMBER())
                        .text_size(px(12.0))
                        .text_color(colors::ACCENT_AMBER())
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _ev, _w, _cx| {
                            this.client.call(
                                "action.runScript",
                                "action.runScript",
                                json!({ "sessionId": s_id, "scriptPath": script }),
                            );
                        }))
                        .child(format!("▶ {} ({})", label, script_path))
                        .into_any_element()
                }
                InlineSpan::QuotedReplyLink { label, reply_text } => {
                    let reply = reply_text.clone();
                    div()
                        .id(SharedString::from(format!("qr-{}-{}", block_idx, sidx)))
                        .px(px(7.0))
                        .py(px(2.0))
                        .rounded(px(5.0))
                        .bg(pill_bg(colors::ACCENT_BLUE()))
                        .border_1()
                        .border_color(colors::ACCENT_BLUE())
                        .text_size(px(12.0))
                        .text_color(colors::ACCENT_BLUE())
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                            this.send_chat_message(reply.clone(), cx);
                        }))
                        .child(format!("↩ {}", label))
                        .into_any_element()
                }
                InlineSpan::WebLink { label, url } => div()
                    .min_w_0()
                    .text_color(colors::ACCENT_BLUE())
                    .child(format!("{} ({})", label, url))
                    .into_any_element(),
                InlineSpan::StreamingPending => div()
                    .text_color(colors::TEXT_MUTED())
                    .child("...")
                    .into_any_element(),
            }))
            .into_any_element()
    }

    fn render_user_message_card(&self, msg: &UserMessage) -> impl IntoElement {
        div()
            .w_full()
            .min_w_0()
            .px(px(14.0))
            .py(px(10.0))
            .rounded(px(8.0))
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .flex()
            .flex_col()
            .gap(px(4.0))
            .child(
                div()
                    .text_size(px(10.5))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .text_color(colors::TEXT_MUTED())
                    .child("You"),
            )
            .child(
                div()
                    .w_full()
                    .min_w_0()
                    .text_size(px(13.0))
                    .text_color(colors::TEXT_PRIMARY())
                    .child(msg.text.clone()),
            )
    }

    fn render_section_card(
        &self,
        session_id: &str,
        section: &ChatSection,
        is_popout: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let sid = session_id.to_string();
        let path_for_pin = section.display_path.clone();
        let content_for_copy = section.content.clone();
        let is_pinned = self.popout_section_path.as_deref() == Some(section.display_path.as_str())
            || section.pinned;

        div()
            .w_full()
            .min_w_0()
            .p(px(14.0))
            .rounded(px(8.0))
            .bg(colors::BG_ELEVATED())
            .border_1()
            .border_color(if is_pinned {
                colors::BORDER_STRONG()
            } else {
                colors::BORDER_SUBTLE()
            })
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(
                div()
                    .w_full()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .min_w_0()
                                    .text_size(px(11.0))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(section.display_path.clone()),
                            )
                            .when_some(section.subagent_id.clone(), |d, sub| {
                                d.child(
                                    div()
                                        .px(px(6.0))
                                        .py(px(1.0))
                                        .rounded(px(4.0))
                                        .bg(pill_bg(colors::ACCENT_PURPLE()))
                                        .text_size(px(10.5))
                                        .text_color(colors::ACCENT_PURPLE())
                                        .child(format!("sub:{}", sub)),
                                )
                            }),
                    )
                    .child(
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .id(SharedString::from(format!(
                                        "copy-sec-{}-{}",
                                        if is_popout { "pop" } else { "main" },
                                        section.id
                                    )))
                                    .px(px(7.0))
                                    .py(px(2.0))
                                    .rounded(px(4.0))
                                    .bg(colors::BG_SURFACE())
                                    .hover(|s| s.bg(colors::BG_HOVER()))
                                    .border_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .text_size(px(11.0))
                                    .text_color(colors::TEXT_SECONDARY())
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.copy_with_toast(
                                            content_for_copy.clone(),
                                            "section",
                                            cx,
                                        );
                                    }))
                                    .child("Copy"),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!(
                                        "pin-{}-{}",
                                        if is_popout { "pop" } else { "main" },
                                        section.id
                                    )))
                                    .px(px(7.0))
                                    .py(px(2.0))
                                    .rounded(px(4.0))
                                    .bg(colors::BG_SURFACE())
                                    .hover(|s| s.bg(colors::BG_HOVER()))
                                    .border_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .text_size(px(11.0))
                                    .text_color(if is_pinned {
                                        colors::ACCENT_AMBER()
                                    } else {
                                        colors::TEXT_SECONDARY()
                                    })
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        if is_pinned {
                                            this.client.call(
                                                "section.unpin",
                                                "section.unpin",
                                                json!({
                                                    "sessionId": sid,
                                                    "sectionPath": path_for_pin
                                                }),
                                            );
                                            this.popout_section_path = None;
                                        } else {
                                            this.client.call(
                                                "section.pin",
                                                "section.pin",
                                                json!({
                                                    "sessionId": sid,
                                                    "sectionPath": path_for_pin
                                                }),
                                            );
                                            this.popout_section_path = Some(path_for_pin.clone());
                                        }
                                        cx.notify();
                                    }))
                                    .child(if is_pinned { "Unpin" } else { "Pop out" }),
                            ),
                    ),
            )
            .child(self.render_markdown_blocks(
                session_id,
                &section.path,
                &section.content,
                false,
                cx,
            ))
    }

    fn render_tool_strip(&self, tools: &[ToolRunInfo], cx: &mut Context<Self>) -> impl IntoElement {
        let sid = self.active_session_id.clone().unwrap_or_default();
        div()
            .w_full()
            .min_w_0()
            .flex()
            .flex_wrap()
            .gap(px(6.0))
            .children(tools.iter().rev().take(6).map(|t| {
                let tid = t.id.clone();
                let s_id = sid.clone();
                let color = match t.status.as_str() {
                    "running" | "backgrounded" => colors::ACCENT_AMBER(),
                    "completed" => colors::ACCENT_GREEN(),
                    _ => colors::ACCENT_RED(),
                };
                div()
                    .id(SharedString::from(format!("tool-{}", t.id)))
                    .px(px(8.0))
                    .py(px(4.0))
                    .rounded(px(5.0))
                    .bg(colors::BG_ELEVATED())
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .on_click(cx.listener(move |this, _ev, _w, _cx| {
                        this.client.call(
                            "terminal.open",
                            "terminal.open",
                            json!({ "sessionId": s_id, "shellId": tid }),
                        );
                    }))
                    .child(div().w(px(6.0)).h(px(6.0)).rounded_full().bg(color))
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(colors::TEXT_SECONDARY())
                            .child(format!("{} · {}", t.title, t.status)),
                    )
            }))
    }

    fn render_terminal_pane(&self, term: &TerminalPane, cx: &mut Context<Self>) -> impl IntoElement {
        let tid = term.id.clone();
        div()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .bg(colors::BG_VOID())
            .border_l_1()
            .border_color(colors::BORDER_SUBTLE())
            .child(
                div()
                    .px(px(12.0))
                    .py(px(8.0))
                    .border_b_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_size(px(12.0))
                            .text_color(colors::TEXT_PRIMARY())
                            .child(format!("Terminal · {}", term.title)),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("close-term-{}", term.id)))
                            .px(px(6.0))
                            .py(px(2.0))
                            .rounded(px(4.0))
                            .text_size(px(11.0))
                            .text_color(colors::TEXT_MUTED())
                            .hover(|s| s.text_color(colors::ACCENT_RED()))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                this.client.call(
                                    "terminal.close",
                                    "terminal.close",
                                    json!({ "terminalId": tid }),
                                );
                                this.terminals.retain(|t| t.id != tid);
                                if this.tiled_terminal_id.as_deref() == Some(tid.as_str()) {
                                    this.tiled_terminal_id = None;
                                }
                                if this.active_tab == ActiveTab::Terminal(tid.clone()) {
                                    this.active_tab = ActiveTab::Chat;
                                }
                                cx.notify();
                            }))
                            .child("Close"),
                    ),
            )
            .child(
                div()
                    .id(SharedString::from(format!("term-scroll-{}", term.id)))
                    .flex_1()
                    .min_w_0()
                    .overflow_y_scroll()
                    .p(px(12.0))
                    .text_size(px(12.0))
                    .text_color(colors::TEXT_SECONDARY())
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            .child(if term.buffer.is_empty() {
                                "Shell ready.".to_string()
                            } else {
                                term.buffer.clone()
                            }),
                    ),
            )
            .child(
                div()
                    .p(px(8.0))
                    .w_full()
                    .min_w_0()
                    .border_t_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .child(self.terminal_input.clone()),
            )
    }

    fn render_chat_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let draft = self.chat_input.read(cx).value().to_string();
        let mentions = self.extract_mentions_from_input(&draft);

        let trailing_at = draft
            .split_whitespace()
            .last()
            .and_then(|t| t.strip_prefix('@'))
            .map(|s| s.to_lowercase());

        let mut unique_aliases: Vec<String> = Vec::new();
        for m in &self.models {
            if !unique_aliases
                .iter()
                .any(|a| a.eq_ignore_ascii_case(&m.agent_alias))
            {
                unique_aliases.push(m.agent_alias.clone());
            }
        }
        let filtered_aliases: Vec<String> = match &trailing_at {
            Some(prefix) => unique_aliases
                .into_iter()
                .filter(|a| a.to_lowercase().starts_with(prefix))
                .collect(),
            None => Vec::new(),
        };

        div()
            .w_full()
            .min_w_0()
            .p(px(12.0))
            .border_t_1()
            .border_color(colors::BORDER_SUBTLE())
            .bg(colors::BG_SURFACE())
            .flex()
            .flex_col()
            .gap(px(8.0))
            .when(!filtered_aliases.is_empty(), |d| {
                d.child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap(px(6.0))
                        .children(filtered_aliases.into_iter().map(|alias| {
                            let insert = alias.clone();
                            div()
                                .id(SharedString::from(format!("ac-{}", alias)))
                                .px(px(8.0))
                                .py(px(3.0))
                                .rounded(px(5.0))
                                .bg(colors::BG_ELEVATED())
                                .hover(|s| s.bg(colors::BG_HOVER()))
                                .border_1()
                                .border_color(colors::BORDER_STRONG())
                                .text_size(px(12.0))
                                .text_color(colors::TEXT_PRIMARY())
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    this.chat_input.update(cx, |inp, cx| {
                                        inp.replace_trailing_mention(&insert, cx);
                                    });
                                    cx.notify();
                                }))
                                .child(format!("@{}", alias))
                        })),
                )
            })
            .child(
                div()
                    .w_full()
                    .min_w_0()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap(px(6.0))
                    .child(
                        div()
                            .id("toggle-cwd")
                            .px(px(7.0))
                            .py(px(2.0))
                            .rounded(px(4.0))
                            .bg(colors::BG_ELEVATED())
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .border_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .text_size(px(11.0))
                            .text_color(colors::TEXT_SECONDARY())
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                this.show_cwd_editor = !this.show_cwd_editor;
                                cx.notify();
                            }))
                            .child({
                                let cwd = self.cwd_input.read(cx).value().trim().to_string();
                                if cwd.is_empty() {
                                    "cwd: optional".to_string()
                                } else {
                                    format!("cwd: {}", cwd)
                                }
                            }),
                    )
                    .children(mentions.iter().map(|m| {
                        let a_model = m.agent.clone();
                        let a_reason = m.agent.clone();
                        let model_label = m.model.clone().unwrap_or_else(|| "auto".into());
                        let reason_label = m
                            .reasoning
                            .unwrap_or(ReasoningLevel::Medium)
                            .label();
                        div()
                            .flex()
                            .items_center()
                            .gap(px(4.0))
                            .px(px(7.0))
                            .py(px(2.0))
                            .rounded(px(5.0))
                            .bg(pill_bg(colors::ACCENT_BLUE()))
                            .border_1()
                            .border_color(colors::ACCENT_BLUE())
                            .text_size(px(11.0))
                            .child(
                                div()
                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                    .text_color(colors::ACCENT_BLUE())
                                    .child(format!("@{}", m.agent)),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("mdl-{}", m.agent)))
                                    .cursor_pointer()
                                    .text_color(colors::TEXT_PRIMARY())
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.cycle_mention_model(&a_model);
                                        cx.notify();
                                    }))
                                    .child(model_label),
                            )
                            .child(div().text_color(colors::TEXT_MUTED()).child("·"))
                            .child(
                                div()
                                    .id(SharedString::from(format!("rsn-{}", m.agent)))
                                    .cursor_pointer()
                                    .text_color(colors::ACCENT_AMBER())
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.cycle_mention_reasoning(&a_reason);
                                        cx.notify();
                                    }))
                                    .child(reason_label),
                            )
                    })),
            )
            .when(self.show_cwd_editor, |d| {
                d.child(self.cwd_input.clone())
            })
            .child(
                div()
                    .w_full()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(div().flex_1().min_w_0().child(self.chat_input.clone()))
                    .when(self.streaming_active, |d| {
                        d.child(
                            div()
                                .id("stop-btn")
                                .flex_shrink_0()
                                .px(px(12.0))
                                .py(px(7.0))
                                .rounded(px(6.0))
                                .bg(pill_bg(colors::ACCENT_RED()))
                                .border_1()
                                .border_color(colors::ACCENT_RED())
                                .text_size(px(12.5))
                                .text_color(colors::ACCENT_RED())
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _ev, _w, _cx| {
                                    if let Some(sid) = &this.active_session_id {
                                        this.client.call(
                                            "chat.stop",
                                            "chat.stop",
                                            json!({ "sessionId": sid }),
                                        );
                                    }
                                }))
                                .child("Stop"),
                        )
                    })
                    .child(
                        div()
                            .id("send-btn")
                            .flex_shrink_0()
                            .px(px(12.0))
                            .py(px(7.0))
                            .rounded(px(6.0))
                            .bg(colors::BG_ACTIVE())
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .text_size(px(12.5))
                            .text_color(colors::TEXT_PRIMARY())
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                let text = this.chat_input.read(cx).value().trim().to_string();
                                if !text.is_empty() {
                                    this.send_chat_message(text, cx);
                                    this.chat_input.update(cx, |i, cx| i.clear(cx));
                                }
                            }))
                            .child("Send"),
                    ),
            )
    }
}

impl Render for TeaCodeApp {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let session_id = self.active_session_id.clone().unwrap_or_default();
        let has_interrupted = self
            .active_detail
            .as_ref()
            .map(|d| d.has_interrupted_work)
            .unwrap_or(false);
        let sections = self
            .active_detail
            .as_ref()
            .map(|d| d.sections.clone())
            .unwrap_or_default();
        let user_messages = self
            .active_detail
            .as_ref()
            .map(|d| d.messages.clone())
            .unwrap_or_default();
        let tools = self
            .active_detail
            .as_ref()
            .map(|d| d.tools.clone())
            .unwrap_or_default();

        // Build chronological timeline interleaving user messages and agent Chat Sections
        let mut timeline: Vec<TimelineItem> = Vec::with_capacity(user_messages.len() + sections.len());
        for m in user_messages {
            timeline.push(TimelineItem::User(m));
        }
        for s in &sections {
            timeline.push(TimelineItem::Section(s.clone()));
        }
        timeline.sort_by(|a, b| a.timestamp().cmp(b.timestamp()));

        let popout_section = self.popout_section_path.as_ref().and_then(|p| {
            sections
                .iter()
                .find(|s| &s.display_path == p || &s.path == p)
                .cloned()
        });

        div()
            .relative()
            .size_full()
            .min_w_0()
            .bg(colors::BG_VOID())
            .text_color(colors::TEXT_PRIMARY())
            .on_key_down(cx.listener(Self::on_global_key_down))
            .flex()
            .child(backdrop_grid_and_noise())
            .child(self.render_sidebar(cx))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .flex()
                    .flex_col()
                    .overflow_hidden()
                    // Top Tab Bar
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            .px(px(14.0))
                            .py(px(9.0))
                            .border_b_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .bg(colors::BG_SURFACE())
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .child(
                                        div()
                                            .id("tab-chat")
                                            .px(px(10.0))
                                            .py(px(4.0))
                                            .rounded(px(5.0))
                                            .cursor_pointer()
                                            .bg(if self.active_tab == ActiveTab::Chat {
                                                colors::BG_ACTIVE()
                                            } else {
                                                colors::BG_SURFACE()
                                            })
                                            .text_size(px(12.0))
                                            .text_color(colors::TEXT_PRIMARY())
                                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                                this.active_tab = ActiveTab::Chat;
                                                cx.notify();
                                            }))
                                            .child("Agent Chat"),
                                    )
                                    .children(self.terminals.iter().map(|t| {
                                        let tid = t.id.clone();
                                        let is_active =
                                            self.active_tab == ActiveTab::Terminal(t.id.clone());
                                        div()
                                            .id(SharedString::from(format!("tab-{}", t.id)))
                                            .px(px(10.0))
                                            .py(px(4.0))
                                            .rounded(px(5.0))
                                            .cursor_pointer()
                                            .bg(if is_active {
                                                colors::BG_ACTIVE()
                                            } else {
                                                colors::BG_SURFACE()
                                            })
                                            .text_size(px(12.0))
                                            .text_color(colors::TEXT_SECONDARY())
                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.active_tab =
                                                    ActiveTab::Terminal(tid.clone());
                                                cx.notify();
                                            }))
                                            .child(format!(">_ {}", t.title))
                                    }))
                                    .child(
                                        div()
                                            .id("open-term-btn")
                                            .px(px(8.0))
                                            .py(px(4.0))
                                            .rounded(px(5.0))
                                            .bg(colors::BG_ELEVATED())
                                            .hover(|s| s.bg(colors::BG_HOVER()))
                                            .border_1()
                                            .border_color(colors::BORDER_SUBTLE())
                                            .text_size(px(11.5))
                                            .text_color(colors::TEXT_SECONDARY())
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _ev, _w, _cx| {
                                                if let Some(sid) = &this.active_session_id {
                                                    this.client.call(
                                                        "terminal.open",
                                                        "terminal.open",
                                                        json!({ "sessionId": sid }),
                                                    );
                                                }
                                            }))
                                            .child("+ Terminal"),
                                    ),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.0))
                                    .when_some(self.toast_notice.clone(), |d, notice| {
                                        d.child(
                                            div()
                                                .px(px(8.0))
                                                .py(px(2.0))
                                                .rounded(px(4.0))
                                                .bg(pill_bg(colors::ACCENT_BLUE()))
                                                .text_size(px(11.0))
                                                .text_color(colors::ACCENT_BLUE())
                                                .child(notice),
                                        )
                                    })
                                    .when(self.streaming_active, |d| {
                                        d.child(
                                            div()
                                                .px(px(8.0))
                                                .py(px(2.0))
                                                .rounded(px(4.0))
                                                .bg(pill_bg(colors::ACCENT_AMBER()))
                                                .text_size(px(11.0))
                                                .text_color(colors::ACCENT_AMBER())
                                                .child("Working..."),
                                        )
                                    })
                                    .when_some(self.last_cache_stats.clone(), |d, stats| {
                                        d.child(
                                            div()
                                                .px(px(8.0))
                                                .py(px(2.0))
                                                .rounded(px(4.0))
                                                .bg(pill_bg(colors::ACCENT_GREEN()))
                                                .text_size(px(11.0))
                                                .text_color(colors::ACCENT_GREEN())
                                                .child(format!(
                                                    "cache {}%",
                                                    (stats.cache_hit_rate * 100.0).round() as i32
                                                )),
                                        )
                                    })
                                    .when_some(self.status_error.clone(), |d, err| {
                                        d.child(
                                            div()
                                                .text_size(px(11.0))
                                                .text_color(colors::ACCENT_RED())
                                                .child(err),
                                        )
                                    }),
                            ),
                    )
                    // Main Tileable Split Area
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .w_full()
                            .flex()
                            .overflow_hidden()
                            .child(match &self.active_tab {
                                ActiveTab::Terminal(tid) => {
                                    if let Some(term) =
                                        self.terminals.iter().find(|t| &t.id == tid)
                                    {
                                        self.render_terminal_pane(term, cx).into_any_element()
                                    } else {
                                        div().flex_1().min_w_0().into_any_element()
                                    }
                                }
                                ActiveTab::Chat => {
                                    let sid_resume = session_id.clone();
                                    div()
                                        .id("chat-scroll")
                                        .flex_1()
                                        .min_w_0()
                                        .w_full()
                                        .h_full()
                                        .overflow_y_scroll()
                                        .p(px(18.0))
                                        .flex()
                                        .flex_col()
                                        .gap(px(12.0))
                                        .when(has_interrupted, |d| {
                                            d.child(
                                                div()
                                                    .w_full()
                                                    .px(px(12.0))
                                                    .py(px(8.0))
                                                    .rounded(px(6.0))
                                                    .bg(pill_bg(colors::ACCENT_AMBER()))
                                                    .border_1()
                                                    .border_color(colors::ACCENT_AMBER())
                                                    .flex()
                                                    .items_center()
                                                    .justify_between()
                                                    .child(
                                                        div()
                                                            .text_size(px(12.0))
                                                            .text_color(colors::ACCENT_AMBER())
                                                            .child("Interrupted work detected from a previous run."),
                                                    )
                                                    .child(
                                                        div()
                                                            .id("resume-btn")
                                                            .px(px(8.0))
                                                            .py(px(3.0))
                                                            .rounded(px(4.0))
                                                            .bg(colors::BG_SURFACE())
                                                            .text_size(px(11.5))
                                                            .text_color(colors::TEXT_PRIMARY())
                                                            .cursor_pointer()
                                                            .on_click(cx.listener(move |this, _ev, _w, _cx| {
                                                                this.client.call(
                                                                    "session.resume",
                                                                    "session.resume",
                                                                    json!({ "id": sid_resume }),
                                                                );
                                                            }))
                                                            .child("Resume"),
                                                    ),
                                            )
                                        })
                                        .when(!tools.is_empty(), |d| {
                                            d.child(self.render_tool_strip(&tools, cx))
                                        })
                                        .when(
                                            timeline.is_empty() && self.streaming_sections.is_empty(),
                                            |d| {
                                                d.child(
                                                    div()
                                                        .py(px(48.0))
                                                        .flex()
                                                        .flex_col()
                                                        .items_center()
                                                        .gap(px(8.0))
                                                        .child(
                                                            div()
                                                                .text_size(px(16.0))
                                                                .font_weight(gpui::FontWeight::MEDIUM)
                                                                .text_color(colors::TEXT_PRIMARY())
                                                                .child("teacode"),
                                                        )
                                                        .child(
                                                            div()
                                                                .text_size(px(12.5))
                                                                .text_color(colors::TEXT_MUTED())
                                                                .child("Type a message below or press Ctrl+N for a new session."),
                                                        ),
                                                )
                                            },
                                        )
                                        .children(timeline.iter().map(|item| match item {
                                            TimelineItem::User(msg) => {
                                                self.render_user_message_card(msg).into_any_element()
                                            }
                                            TimelineItem::Section(sec) => {
                                                self.render_section_card(&session_id, sec, false, cx)
                                                    .into_any_element()
                                            }
                                        }))
                                        .children(self.streaming_sections.iter().map(
                                            |(sec_id, buf)| {
                                                div()
                                                    .w_full()
                                                    .min_w_0()
                                                    .p(px(14.0))
                                                    .rounded(px(8.0))
                                                    .bg(colors::BG_ELEVATED())
                                                    .border_1()
                                                    .border_color(colors::BORDER_STRONG())
                                                    .flex()
                                                    .flex_col()
                                                    .gap(px(8.0))
                                                    .child(
                                                        div()
                                                            .text_size(px(11.0))
                                                            .text_color(colors::ACCENT_AMBER())
                                                            .child(format!("{} · streaming", sec_id)),
                                                    )
                                                    .child(self.render_markdown_blocks(
                                                        &session_id,
                                                        sec_id,
                                                        buf,
                                                        true,
                                                        cx,
                                                    ))
                                            },
                                        ))
                                        .into_any_element()
                                }
                            })
                            .when(self.active_tab == ActiveTab::Chat, |d| {
                                if let Some(tid) = &self.tiled_terminal_id {
                                    if let Some(term) =
                                        self.terminals.iter().find(|t| &t.id == tid)
                                    {
                                        return d.child(
                                            div()
                                                .w(px(380.0))
                                                .flex_shrink_0()
                                                .min_w_0()
                                                .h_full()
                                                .child(self.render_terminal_pane(term, cx)),
                                        );
                                    }
                                }
                                d
                            })
                            .when_some(popout_section, |d, sec| {
                                d.child(
                                    div()
                                        .id("popout-scroll")
                                        .w(px(340.0))
                                        .flex_shrink_0()
                                        .min_w_0()
                                        .h_full()
                                        .p(px(12.0))
                                        .bg(colors::BG_SURFACE())
                                        .border_l_1()
                                        .border_color(colors::BORDER_SUBTLE())
                                        .overflow_y_scroll()
                                        .child(self.render_section_card(
                                            &session_id,
                                            &sec,
                                            true,
                                            cx,
                                        )),
                                )
                            }),
                    )
                    .child(self.render_chat_bar(cx)),
            )
    }
}
