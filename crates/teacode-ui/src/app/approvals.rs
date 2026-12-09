//! Approval modes on the desktop: the composer's mode chip, the `/approvals`
//! sheet (this session's mode, and the defaults: mode and reviewer per agent,
//! rules, the protected list) and the review marks on tool rows. The PWA's
//! ApprovalModeChip.tsx / ApprovalsSheet.tsx / Transcript.tsx match it.

use std::collections::HashSet;

use super::*;
use crate::protocol::{ApprovalMode, ApprovalsInfo, ClassifierCutoff, ReviewerConfig, ReviewerModel, ToolReview};

/// A menu hint that lives as long as the app (`MenuEntry` hints are `&'static str`): one leak per distinct text, e.g. "Ends 15 Jan 2027".
fn intern(text: &str) -> &'static str {
    use std::sync::{Mutex, OnceLock};
    static SEEN: OnceLock<Mutex<Vec<&'static str>>> = OnceLock::new();
    let mut seen = SEEN.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    if let Some(known) = seen.iter().find(|s| **s == text) {
        return known;
    }
    let leaked: &'static str = Box::leak(text.to_string().into_boxed_str());
    seen.push(leaked);
    leaked
}

pub(super) struct ApprovalsUiState {
    pub open: bool,
    pub opened_at: Instant,
    pub info: Option<ApprovalsInfo>,
    pub loading: bool,
    /// The daemon's default mode (hello, `approvals.updated`).
    pub default_mode: ApprovalMode,
    /// Denied tool rows the user opened or closed (the default: open while the turn runs).
    pub denied_toggled: HashSet<String>,
    pub protected_input: Entity<TextInput>,
    /// The composer chip's popover, where it opened.
    pub popover: Option<Point<Pixels>>,
    pub popover_at: Instant,
    /// Whose greyed model choice was clicked: an agent id, or `SESSION_NOTE` for this session's reviewer. Its note shows under it.
    pub model_note_for: Option<String>,
}

/// `model_note_for` for this session's reviewer (not an agent row).
const SESSION_NOTE: &str = "\u{0}session";

/// The mode's glyph (Phosphor, like the rest): an open lock, a shield with a star, a raised hand.
pub(super) fn mode_icon(mode: ApprovalMode) -> Icon {
    match mode {
        ApprovalMode::Unrestricted => Icon::LockOpen,
        ApprovalMode::Auto => Icon::ShieldStar,
        ApprovalMode::Manual => Icon::HandPalm,
    }
}

/// Quiet for the default; leaf when a reviewer decides; amber when everything waits for you.
pub(super) fn mode_color(mode: ApprovalMode) -> Rgba {
    match mode {
        ApprovalMode::Unrestricted => colors::TEXT_SECONDARY(),
        ApprovalMode::Auto => colors::ACCENT_LEAF(),
        ApprovalMode::Manual => colors::ACCENT_AMBER(),
    }
}

impl ApprovalsUiState {
    pub fn new(protected_input: Entity<TextInput>) -> Self {
        Self {
            open: false,
            opened_at: Instant::now(),
            info: None,
            loading: false,
            default_mode: ApprovalMode::Unrestricted,
            denied_toggled: HashSet::new(),
            protected_input,
            popover: None,
            popover_at: Instant::now(),
            model_note_for: None,
        }
    }
}

#[derive(Clone)]
pub(super) struct ApprovalsSnapshot {
    pub info: Option<ApprovalsInfo>,
    pub loading: bool,
}

/// A choice in one of the sheet's menus.
#[derive(Clone, Debug)]
pub(super) enum ApprovalsMenuAction {
    /// The default (`agent: None`) or an agent's mode; `None` clears an agent's back to the default.
    Mode { agent: Option<String>, mode: Option<ApprovalMode> },
    /// The global (`agent: None`), an agent's or this session's reviewer; `None` clears back to the level above.
    Reviewer { agent: Option<String>, session: bool, reviewer: Option<ReviewerConfig> },
    /// teacode's reviewer's rules: "teacode" or "claude-code".
    Rules(&'static str),
    /// A greyed model choice (the agent's own reviewer takes none): shows why under the row it came from.
    ExplainModel(String),
}

impl ApprovalsMenuAction {
    /// Greyed, yet clickable: it explains instead of choosing.
    pub(super) fn explains(&self) -> bool {
        matches!(self, ApprovalsMenuAction::ExplainModel(_))
    }
}

/// Models a reviewer can run on: rows teacode calls itself (not vendor agents, placeholders or roles).
pub(super) fn reviewer_models(models: &[ModelInfo]) -> Vec<&ModelInfo> {
    models
        .iter()
        .filter(|m| {
            !m.placeholder
                && m.role.is_none()
                && !matches!(m.transport.as_str(), "claude-code" | "codex-app-server" | "acp" | "agy-acp" | "remote")
        })
        .collect()
}

fn model_name(m: &ModelInfo) -> String {
    m.nickname.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| m.display_name.clone())
}

/// The reviewer a choice describes, as the sheet's menus label it.
pub(super) fn reviewer_choice_label(config: Option<&ReviewerConfig>, models: &[ModelInfo], inherit: &str) -> String {
    let Some(c) = config else { return inherit.to_string() };
    if let Some(m) = &c.model {
        return models
            .iter()
            .find(|x| x.provider == m.provider && x.id == m.id)
            .map(model_name)
            .unwrap_or_else(|| m.id.clone());
    }
    if c.engine == "teacode" { "Session model".into() } else { "Agent's own".into() }
}

impl TeaCodeApp {
    pub(super) fn open_approvals_sheet(&mut self, cx: &mut Context<Self>) {
        if !self.is_owner() {
            return;
        }
        self.context_menu = None;
        self.picker = None;
        self.remote_ui.open = false;
        self.devices_ui.open = false;
        self.mcp_ui.open = false;
        self.run_on_ui.open = false;
        self.approvals_ui.popover = None;
        self.approvals_ui.model_note_for = None;
        self.approvals_ui.open = true;
        self.approvals_ui.opened_at = Instant::now();
        self.load_approvals(cx);
    }

    pub(super) fn close_approvals_sheet(&mut self, cx: &mut Context<Self>) {
        self.approvals_ui.open = false;
        cx.notify();
    }

    fn approvals_session_param(&self) -> serde_json::Map<String, Value> {
        let mut p = serde_json::Map::new();
        if let Some(sid) = &self.active_session_id {
            p.insert("sessionId".into(), json!(sid));
        }
        p
    }

    pub(super) fn load_approvals(&mut self, cx: &mut Context<Self>) {
        self.approvals_ui.loading = self.approvals_ui.info.is_none();
        let params = Value::Object(self.approvals_session_param());
        self.client.call("approvals.get", "approvals.get", params);
        cx.notify();
    }

    /// This session's mode (an override over the default and the agent's).
    pub(super) fn set_session_approval_mode(&mut self, mode: ApprovalMode, cx: &mut Context<Self>) {
        let Some(sid) = self.active_session_id.clone() else {
            return self.set_default_approval_mode(mode, cx);
        };
        self.client.call("approvals.set", "approvals.set", json!({ "mode": mode.wire(), "sessionId": sid }));
        if let Some(s) = self.sessions.iter_mut().find(|s| s.id == sid) {
            s.approval_mode = (mode != ApprovalMode::Unrestricted).then_some(mode);
        }
        cx.notify();
    }

    pub(super) fn set_default_approval_mode(&mut self, mode: ApprovalMode, cx: &mut Context<Self>) {
        self.approvals_ui.default_mode = mode;
        self.approvals_enabled = mode != ApprovalMode::Unrestricted;
        self.client.call("approvals.set", "approvals.set", json!({ "mode": mode.wire() }));
        cx.notify();
    }

    /// "Make default": this session's mode becomes the default, and the session follows it.
    pub(super) fn make_session_mode_default(&mut self, mode: ApprovalMode, cx: &mut Context<Self>) {
        self.set_default_approval_mode(mode, cx);
        if let Some(sid) = self.active_session_id.clone() {
            self.client.call("approvals.set", "approvals.set", json!({ "mode": null, "sessionId": sid }));
        }
    }

    pub(super) fn allow_denied_tool(&mut self, session_id: &str, tool_id: &str, always: bool, cx: &mut Context<Self>) {
        let mut params = json!({ "sessionId": session_id, "toolId": tool_id });
        if always {
            params["always"] = json!(true);
        }
        self.client.call("approvals.allowDenied", "approvals.allowDenied", params);
        self.toast(if always { "Allowed for this session" } else { "Allowed once: the agent may run it again" }, false, cx);
    }

    pub(super) fn run_approvals_menu_action(&mut self, action: ApprovalsMenuAction, cx: &mut Context<Self>) {
        match action {
            ApprovalsMenuAction::Mode { agent: None, mode } => self.set_default_approval_mode(mode.unwrap_or_default(), cx),
            ApprovalsMenuAction::Mode { agent: Some(agent), mode } => {
                let mode = mode.map(|m| json!(m.wire())).unwrap_or(Value::Null);
                self.client.call("approvals.set", "approvals.set", json!({ "mode": mode, "agentId": agent }));
            }
            ApprovalsMenuAction::Reviewer { agent, session, reviewer } => {
                let mut params = serde_json::Map::new();
                params.insert("reviewer".into(), serde_json::to_value(&reviewer).unwrap_or(Value::Null));
                if let Some(a) = agent {
                    params.insert("agentId".into(), json!(a));
                }
                if session {
                    if let Some(sid) = &self.active_session_id {
                        params.insert("sessionId".into(), json!(sid));
                    }
                }
                self.client.call("approvals.configure", "approvals.configure", Value::Object(params));
            }
            ApprovalsMenuAction::Rules(rules) => {
                let mut reviewer = self.approvals_ui.info.as_ref().map(|i| i.config.reviewer.clone()).unwrap_or_default();
                reviewer.rules = Some(rules.to_string());
                self.client.call("approvals.configure", "approvals.configure", json!({ "reviewer": reviewer }));
            }
            ApprovalsMenuAction::ExplainModel(whose) => self.approvals_ui.model_note_for = Some(whose),
        }
        cx.notify();
    }

    fn set_protected_processes(&mut self, list: Vec<String>, cx: &mut Context<Self>) {
        self.client.call("approvals.configure", "approvals.configure", json!({ "protectedProcesses": list }));
        cx.notify();
    }

    pub(super) fn add_protected_process(&mut self, cx: &mut Context<Self>) {
        let value = self.approvals_ui.protected_input.read(cx).value().trim().to_string();
        if value.is_empty() {
            return;
        }
        let mut list = self.approvals_ui.info.as_ref().map(|i| i.config.protected_processes.clone()).unwrap_or_default();
        if !list.contains(&value) {
            list.push(value);
            self.set_protected_processes(list, cx);
        }
        self.approvals_ui.protected_input.update(cx, |i, cx| i.clear(cx));
    }

    pub(super) fn handle_approvals_response(&mut self, tag: &str, result: Result<Value, String>, cx: &mut Context<Self>) {
        match result {
            Ok(val) => {
                if tag == "approvals.allowDenied" {
                    return;
                }
                let Ok(info) = serde_json::from_value::<ApprovalsInfo>(val.clone()) else {
                    // An older daemon answers `approvals.set` with `{ enabled }`.
                    if let Some(enabled) = val.get("enabled").and_then(|v| v.as_bool()) {
                        self.approvals_enabled = enabled;
                    }
                    return;
                };
                self.approvals_enabled = info.enabled;
                self.approvals_ui.default_mode = info.config.mode;
                self.approvals_ui.loading = false;
                let wants_session = self.active_session_id.is_some();
                let missing_session = wants_session && info.session.is_none();
                let keep = self.approvals_ui.info.as_ref().and_then(|i| i.session.clone());
                self.approvals_ui.info = Some(ApprovalsInfo { session: info.session.or(keep), ..info });
                // A default or agent change answers without the session's part: fetch it.
                if missing_session && self.approvals_ui.open && tag != "approvals.get" {
                    let params = Value::Object(self.approvals_session_param());
                    self.client.call("approvals.get", "approvals.get", params);
                }
                cx.notify();
            }
            Err(err) => {
                self.approvals_ui.loading = false;
                self.toast(err, true, cx);
            }
        }
    }

    /// `approvals.updated`: the default changed, or one session's mode.
    pub(super) fn apply_approvals_updated(
        &mut self,
        enabled: bool,
        mode: Option<ApprovalMode>,
        session: Option<crate::protocol::ApprovalsSessionChange>,
        cx: &mut Context<Self>,
    ) {
        self.approvals_enabled = enabled;
        if let Some(m) = mode {
            self.approvals_ui.default_mode = m;
        }
        match session {
            Some(change) => {
                if let Some(s) = self.sessions.iter_mut().find(|s| s.id == change.id) {
                    s.approval_mode = (change.mode != ApprovalMode::Unrestricted).then_some(change.mode);
                }
            }
            // The default moved: every session that follows it changes.
            None => self.client.call("session.list", "session.list", json!({})),
        }
        if self.approvals_ui.open {
            let params = Value::Object(self.approvals_session_param());
            self.client.call("approvals.get", "approvals.get", params);
        }
        cx.notify();
    }

    /// The active session's mode (its summary carries it unless Unrestricted); the default before a session exists.
    pub(super) fn active_approval_mode(&self) -> ApprovalMode {
        match &self.active_session_id {
            Some(sid) => self.sessions.iter().find(|s| &s.id == sid).and_then(|s| s.approval_mode).unwrap_or_default(),
            None => self.approvals_ui.default_mode,
        }
    }

    /// The composer's mode button: one glyph per mode, shown in every mode
    /// (icon-only is small enough, and it keeps the setting findable).
    pub(super) fn render_approval_chip(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.is_owner() {
            return None;
        }
        let mode = self.active_approval_mode();
        let open = self.approvals_ui.popover.is_some();
        let fg = mode_color(mode);
        Some(
            div()
                .id("approval-mode-chip")
                .flex_shrink_0()
                .size(px(scale::CONTROL))
                .rounded(px(scale::RADIUS))
                .bg(if open { colors::BG_ACTIVE() } else { colors::BG_SURFACE() })
                .border_1()
                .border_color(if open { colors::BORDER_STRONG() } else { colors::BORDER_SUBTLE() })
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(|s| s.bg(colors::BG_HOVER()).border_color(colors::BORDER_STRONG()))
                .when(!open, |d| d.tooltip(tooltip(format!("Approvals: {}", mode.label()), None)))
                .on_click(cx.listener(|this, ev: &ClickEvent, _w, cx| {
                    if this.approvals_ui.popover.is_some() {
                        this.approvals_ui.popover = None;
                        cx.notify();
                    } else {
                        let pos = ev.position();
                        this.open_approvals_popover(point(pos.x, pos.y - px(16.)), cx);
                    }
                    cx.stop_propagation();
                }))
                .child(icon(mode_icon(mode), scale::ICON, fg))
                .into_any_element(),
        )
    }

    pub(super) fn open_approvals_popover(&mut self, anchor: Point<Pixels>, cx: &mut Context<Self>) {
        if !self.is_owner() {
            return;
        }
        self.context_menu = None;
        self.picker = None;
        self.approvals_ui.popover = Some(anchor);
        self.approvals_ui.popover_at = Instant::now();
        self.load_approvals(cx);
    }

    /// The chip's popover: the three modes, the reviewer and "Make default".
    pub(super) fn render_approvals_popover(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let anchor = self.approvals_ui.popover?;
        let presence = popover_open_presence(self.approvals_ui.popover_at, &self.motion_live);
        let body = match self.approvals_ui.info.as_ref().and_then(|i| i.session.as_ref().map(|s| (i, s))) {
            Some((info, sess)) => self.render_session_modes(info, sess, "approvals-pop", true, cx),
            None => {
                // No session yet: the default's three modes.
                let current = self.approvals_ui.default_mode;
                let mut rows = div().flex().flex_col().gap(px(2.0));
                for m in ApprovalMode::ALL {
                    rows = rows.child(self.mode_option_row("approvals-pop", m, m == current, true, cx, move |this, cx| {
                        this.set_default_approval_mode(m, cx)
                    }));
                }
                rows.into_any_element()
            }
        };
        Some(
            deferred(
                anchored()
                    .position(point(anchor.x - px(6.), self.above_composer(anchor.y)))
                    .anchor(Corner::BottomLeft)
                    .snap_to_window_with_margin(px(8.))
                    .child(
                        div()
                            .id("approvals-popover")
                            .occlude()
                            .relative()
                            .top(px((1.0 - presence) * 6.0))
                            .opacity(presence)
                            .w(px(300.))
                            .p(px(4.))
                            .rounded(px(scale::RADIUS_CARD))
                            .bg(colors::BG_ELEVATED())
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .shadow(float_shadow())
                            .on_mouse_down_out(cx.listener(|this, _ev, _w, cx| {
                                if this.context_menu.is_none() {
                                    this.approvals_ui.popover = None;
                                    cx.notify();
                                }
                            }))
                            .child(body),
                    ),
            )
            .with_priority(5)
            .into_any_element(),
        )
    }

    /// One of the three modes: label, blurb, a check on the current one.
    fn mode_option_row(
        &self,
        id_pfx: &str,
        m: ApprovalMode,
        selected: bool,
        live: bool,
        cx: &mut Context<Self>,
        pick: impl Fn(&mut Self, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        div()
            .id(SharedString::from(format!("{id_pfx}-mode-{}", m.wire())))
            .px(px(10.0))
            .py(px(7.0))
            .rounded(px(scale::RADIUS))
            .flex()
            .items_center()
            .gap(px(9.0))
            .when(selected, |d| d.bg(colors::BG_ACTIVE()))
            .when(live && !selected, |d| {
                d.cursor_pointer().hover(|s| s.bg(colors::BG_HOVER())).on_click(cx.listener(move |this, _ev, _w, cx| pick(this, cx)))
            })
            .child(icon(mode_icon(m), scale::ICON, mode_color(m)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(div().text_size(px(12.5)).text_color(colors::TEXT_PRIMARY()).child(m.label()))
                    .child(div().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(m.blurb())),
            )
            .when(selected, |d| d.child(icon(Icon::Check, scale::ICON, colors::ACCENT_LEAF())))
            .into_any_element()
    }

    /// This session's modes, its reviewer ("Change") and "Make default": the popover, and the sheet's top.
    fn render_session_modes(
        &self,
        info: &ApprovalsInfo,
        sess: &crate::protocol::SessionApprovals,
        id_pfx: &str,
        live: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let current = sess.effective_mode;
        let mut rows = div().flex().flex_col().gap(px(2.0));
        for m in ApprovalMode::ALL {
            rows = rows.child(self.mode_option_row(id_pfx, m, m == current, live, cx, move |this, cx| this.set_session_approval_mode(m, cx)));
        }
        let follows = sess.mode.is_none();
        let footer_line = |left: AnyElement, right: AnyElement| {
            div().px(px(10.0)).py(px(5.0)).flex().items_center().justify_between().gap(px(8.0)).text_size(px(11.5)).child(left).child(right).into_any_element()
        };
        let in_popover = id_pfx == "approvals-pop";
        let cutoff_tag = self.cutoff_tag(format!("{id_pfx}-session-cutoff"), SESSION_NOTE.to_string(), sess.classifier_cutoff.as_ref(), live, cx);
        rows.child(div().mx(px(6.0)).my(px(2.0)).h(px(1.0)).bg(colors::BORDER_SUBTLE()))
            .child(footer_line(
                div()
                    .min_w_0()
                    .flex()
                    .gap(px(4.0))
                    .child(div().text_color(colors::TEXT_MUTED()).child("Reviewer:"))
                    .child(div().truncate().text_color(colors::TEXT_SECONDARY()).child(sess.reviewer_label.clone()))
                    .into_any_element(),
                inline_action(SharedString::from(format!("{id_pfx}-session-reviewer")), "Change", ActionTone::Quiet)
                    .when(live, |d| {
                        d.on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                            if in_popover {
                                // The full settings: this session's reviewer and the defaults.
                                this.approvals_ui.popover = None;
                                this.open_approvals_sheet(cx);
                            } else {
                                this.open_reviewer_menu(ev.position(), None, true, cx);
                            }
                            cx.stop_propagation();
                        }))
                    })
                    .into_any_element(),
            ))
            .when_some(sess.reviewer_note.clone(), |d, note| {
                d.child(div().px(px(10.0)).pb(px(4.0)).text_size(px(11.0)).text_color(colors::ACCENT_AMBER()).child(note))
            })
            .when_some(cutoff_tag, |d, tag| d.child(div().px(px(10.0)).pb(px(4.0)).child(tag)))
            .when_some(self.model_note(info, SESSION_NOTE, Some(&sess.agent_id)), |d, note| {
                d.child(div().px(px(10.0)).pb(px(4.0)).text_size(px(11.0)).text_color(colors::TEXT_SECONDARY()).child(note))
            })
            .child(footer_line(
                div()
                    .text_color(colors::TEXT_MUTED())
                    .child(if follows { format!("Following the default ({})", info.config.mode.label()) } else { "Applies to this session".to_string() })
                    .into_any_element(),
                if follows {
                    div().into_any_element()
                } else {
                    inline_action(SharedString::from(format!("{id_pfx}-make-default")), "Make default", ActionTone::Quiet)
                        .when(live, |d| d.on_click(cx.listener(move |this, _ev, _w, cx| this.make_session_mode_default(current, cx))))
                        .into_any_element()
                },
            ))
            .into_any_element()
    }

    /// The note for a greyed model choice the user clicked, under `whose` (an agent row or this session).
    fn model_note(&self, info: &ApprovalsInfo, whose: &str, agent: Option<&String>) -> Option<String> {
        if self.approvals_ui.model_note_for.as_deref() != Some(whose) {
            return None;
        }
        let agent = info.agents.iter().find(|x| Some(&x.id) == agent)?;
        // Codex's guardian takes no model; Claude Code's classifier takes only Claude models once its own requests end.
        agent.model_note.clone().or_else(|| agent.classifier_cutoff.as_ref().map(|c| c.note.clone()).filter(|n| !n.is_empty()))
    }

    /// "Ends 15 Jan 2027", muted, where Claude Code's classifier runs on a non-Claude model; clicking it shows the technical note (`whose`, as for greyed models).
    fn cutoff_tag(&self, id: String, whose: String, cutoff: Option<&ClassifierCutoff>, live: bool, cx: &mut Context<Self>) -> Option<AnyElement> {
        let c = cutoff.filter(|c| c.in_use && !c.ended)?;
        Some(
            div()
                .id(SharedString::from(id))
                .text_size(px(11.0))
                .text_color(colors::TEXT_MUTED())
                .when(live, |d| {
                    d.cursor_pointer().hover(|s| s.text_color(colors::TEXT_SECONDARY())).tooltip(tooltip("Why it ends", None)).on_click(cx.listener(
                        move |this, _ev: &ClickEvent, _w, cx| {
                            let same = this.approvals_ui.model_note_for.as_deref() == Some(whose.as_str());
                            this.approvals_ui.model_note_for = if same { None } else { Some(whose.clone()) };
                            cx.notify();
                            cx.stop_propagation();
                        },
                    ))
                })
                .child(format!("Ends {}", c.label))
                .into_any_element(),
        )
    }

    pub(super) fn approvals_snapshot(&self) -> ApprovalsSnapshot {
        ApprovalsSnapshot { info: self.approvals_ui.info.clone(), loading: self.approvals_ui.loading }
    }

    pub(super) fn render_approvals_sheet(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.approvals_ui.open {
            return None;
        }
        let presence = popover_open_presence(self.approvals_ui.opened_at, &self.motion_live);
        Some(self.render_approvals_panel(&self.approvals_snapshot(), true, presence, cx))
    }

    pub(super) fn render_closing_approvals_sheet(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (snap, presence) = self.approvals_track.closing(&self.motion_live)?;
        Some(self.render_approvals_panel(snap, false, presence, cx))
    }

    /// A menu of options under the clicked control.
    fn approvals_menu(&mut self, pos: Point<Pixels>, options: Vec<(String, Option<String>, bool, ApprovalsMenuAction)>, cx: &mut Context<Self>) {
        let entries = options
            .into_iter()
            .map(|(label, hint, checked, action)| MenuEntry::Item {
                icon: None,
                label: label.into(),
                hint: hint.as_deref().map(intern),
                disabled: action.explains(),
                action: MenuAction::Approvals(action),
                danger: false,
                checked,
            })
            .collect();
        self.open_menu(pos, entries, None, cx);
    }

    /// The mode menu for the default (`agent: None`) or an agent.
    fn open_mode_menu(&mut self, pos: Point<Pixels>, agent: Option<String>, cx: &mut Context<Self>) {
        let Some(info) = &self.approvals_ui.info else { return };
        let current = match &agent {
            Some(a) => info.config.agent_modes.get(a).copied(),
            None => Some(info.config.mode),
        };
        let mut options = Vec::new();
        if agent.is_some() {
            options.push((format!("Same as default ({})", info.config.mode.label()), None, current.is_none(), ApprovalsMenuAction::Mode { agent: agent.clone(), mode: None }));
        }
        for m in ApprovalMode::ALL {
            options.push((m.label().to_string(), None, current == Some(m), ApprovalsMenuAction::Mode { agent: agent.clone(), mode: Some(m) }));
        }
        self.approvals_menu(pos, options, cx);
    }

    /// The reviewer menu for the global reviewer, an agent's, or this session's.
    fn open_reviewer_menu(&mut self, pos: Point<Pixels>, agent: Option<String>, session: bool, cx: &mut Context<Self>) {
        let Some(info) = &self.approvals_ui.info else { return };
        let own = match &agent {
            Some(a) => info.agents.iter().find(|x| &x.id == a).and_then(|x| x.own_reviewer.clone()),
            None => Some(String::new()),
        };
        // An own reviewer that takes no model (Codex): its model choices are greyed and explain why.
        let note_agent = if session { info.session.as_ref().map(|s| s.agent_id.clone()) } else { agent.clone() };
        let note_info = note_agent.as_ref().and_then(|a| info.agents.iter().find(|x| &x.id == a));
        let model_off = note_info.is_some_and(|x| x.model_note.is_some());
        // Claude Code's classifier: non-Claude models say when they end, and are greyed once they have.
        let cutoff = note_info.and_then(|x| x.classifier_cutoff.as_ref());
        let note_key = if session { SESSION_NOTE.to_string() } else { agent.clone().unwrap_or_default() };
        let current: Option<ReviewerConfig> = if session {
            info.session.as_ref().and_then(|s| s.reviewer.clone())
        } else {
            match &agent {
                Some(a) => info.config.agent_reviewers.get(a).cloned(),
                None => Some(info.config.reviewer.clone()),
            }
        };
        let rules = info.config.reviewer.rules.clone();
        let mk = |engine: &str, model: Option<ReviewerModel>| ReviewerConfig { engine: engine.into(), model, rules: rules.clone() };
        let is = |engine: &str, model: Option<&ReviewerModel>| {
            current.as_ref().is_some_and(|c| c.model.as_ref() == model && (model.is_some() || c.engine == engine))
        };
        let reviewer = |r: Option<ReviewerConfig>| ApprovalsMenuAction::Reviewer { agent: agent.clone(), session, reviewer: r };
        let mut options = Vec::new();
        if agent.is_some() || session {
            options.push(("Same as default".to_string(), None, current.is_none(), reviewer(None)));
        }
        if let Some(own) = &own {
            let label = if own.is_empty() { "Agent's own".to_string() } else { format!("Agent's own ({own})") };
            options.push((label, None, is("own", None), reviewer(Some(mk("own", None)))));
        }
        options.push(("teacode reviewer · session model".to_string(), None, is("teacode", None), reviewer(Some(mk("teacode", None)))));
        for m in reviewer_models(&self.models) {
            let rm = ReviewerModel { provider: m.provider.clone(), id: m.id.clone() };
            let checked = is("", Some(&rm));
            // A model keeps the agent's own reviewer when it has one (Claude's classifier on that model).
            let engine = if own.is_some() { "own" } else { "teacode" };
            let (label, hint, cutoff_off) = ClassifierCutoff::model_menu(cutoff, &model_name(m), &m.provider, &m.id);
            if model_off {
                options.push((format!("{} · not available", model_name(m)), None, false, ApprovalsMenuAction::ExplainModel(note_key.clone())));
            } else if cutoff_off {
                options.push((label, None, false, ApprovalsMenuAction::ExplainModel(note_key.clone())));
            } else {
                options.push((label, hint, checked, reviewer(Some(mk(engine, Some(rm))))));
            }
        }
        self.approvals_menu(pos, options, cx);
    }

    fn open_rules_menu(&mut self, pos: Point<Pixels>, cx: &mut Context<Self>) {
        let current = self.approvals_ui.info.as_ref().and_then(|i| i.config.reviewer.rules.clone()).unwrap_or_else(|| "teacode".into());
        let options = vec![
            ("teacode (compact)".to_string(), None, current == "teacode", ApprovalsMenuAction::Rules("teacode")),
            ("Claude Code's auto-mode rules".to_string(), None, current == "claude-code", ApprovalsMenuAction::Rules("claude-code")),
        ];
        self.approvals_menu(pos, options, cx);
    }

    fn render_approvals_panel(&self, snap: &ApprovalsSnapshot, live: bool, presence: f32, cx: &mut Context<Self>) -> AnyElement {
        let id_pfx = if live { "approvals" } else { "approvals-closing" };
        let header = sheet_header(
            id_pfx,
            icon(Icon::ShieldCheck, scale::ICON_LG, colors::ACCENT_LEAF()).into_any_element(),
            "Approvals",
            live,
            cx.listener(|this, _ev, _w, cx| this.close_approvals_sheet(cx)),
        );
        let Some(info) = &snap.info else {
            let body = div()
                .py(px(20.0))
                .flex()
                .justify_center()
                .text_size(px(12.0))
                .text_color(colors::TEXT_MUTED())
                .child(if snap.loading { "Loading…" } else { "Approval settings aren't available." })
                .into_any_element();
            return self.sheet_frame(id_pfx, live, presence, cx.listener(|this, _ev, _w, cx| this.close_approvals_sheet(cx)), vec![header, body]);
        };

        let mut sections: Vec<AnyElement> = Vec::new();

        // This session: the three modes, its reviewer, "Make default".
        if let Some(sess) = &info.session {
            let rows = div()
                .p(px(4.0))
                .rounded(px(scale::RADIUS_CARD))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(colors::BORDER_SUBTLE())
                .child(self.render_session_modes(info, sess, id_pfx, live, cx));
            sections.push(div().flex().flex_col().gap(px(6.0)).child(section_label("This session")).child(rows).into_any_element());
        }

        // The defaults (Settings → Approvals in the mockup).
        // `extra` sits under the sub line (an agent's "Ends 15 Jan 2027").
        let setting_row_with = |key: &str, title: String, sub: String, extra: Option<AnyElement>, control: AnyElement, indent: bool| {
            div()
                .id(SharedString::from(format!("{id_pfx}-row-{key}")))
                .w_full()
                .py(px(8.0))
                .when(indent, |d| d.pl(px(14.0)))
                .flex()
                .items_center()
                .gap(px(10.0))
                .border_b_1()
                .border_color(colors::BORDER_SUBTLE())
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .child(div().text_size(px(12.5)).text_color(colors::TEXT_PRIMARY()).child(title))
                        .child(div().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(sub))
                        .children(extra),
                )
                .child(control)
                .into_any_element()
        };
        let setting_row = |key: &str, title: String, sub: String, control: AnyElement, indent: bool| setting_row_with(key, title, sub, None, control, indent);
        let menu_button = |key: String, label: String| {
            div()
                .id(SharedString::from(format!("{id_pfx}-menu-{key}")))
                .flex_shrink_0()
                .h(px(scale::CONTROL_SM + 2.0))
                .px(px(9.0))
                .rounded(px(scale::RADIUS))
                .border_1()
                .border_color(colors::BORDER_STRONG())
                .flex()
                .items_center()
                .gap(px(5.0))
                .text_size(px(12.0))
                .text_color(colors::TEXT_PRIMARY())
                .when(live, |d| d.cursor_pointer().hover(|s| s.bg(colors::BG_HOVER())))
                .child(label)
                .child(icon(Icon::CaretDown, 10.0, colors::TEXT_MUTED()))
        };

        let models = &self.models;
        let mut defaults: Vec<AnyElement> = Vec::new();
        defaults.push(setting_row(
            "mode",
            "Default mode".into(),
            "New sessions start in this mode.".into(),
            menu_button("mode".into(), info.config.mode.label().into())
                .when(live, |d| {
                    d.on_click(cx.listener(|this, ev: &ClickEvent, _w, cx| {
                        this.open_mode_menu(ev.position(), None, cx);
                        cx.stop_propagation();
                    }))
                })
                .into_any_element(),
            false,
        ));
        defaults.push(setting_row(
            "reviewer",
            "Reviewer".into(),
            "Who decides in Auto review.".into(),
            menu_button("reviewer".into(), reviewer_choice_label(Some(&info.config.reviewer), models, "Agent's own"))
                .when(live, |d| {
                    d.on_click(cx.listener(|this, ev: &ClickEvent, _w, cx| {
                        this.open_reviewer_menu(ev.position(), None, false, cx);
                        cx.stop_propagation();
                    }))
                })
                .into_any_element(),
            false,
        ));
        for agent in &info.agents {
            let sub = match &agent.own_reviewer {
                Some(own) => own.clone(),
                None => "No own reviewer: uses teacode's reviewer".to_string(),
            };
            let mode_label = info.config.agent_modes.get(&agent.id).map(|m| m.label().to_string()).unwrap_or_else(|| "Default".into());
            let reviewer_label = reviewer_choice_label(info.config.agent_reviewers.get(&agent.id), models, "Default");
            let (a1, a2) = (agent.id.clone(), agent.id.clone());
            let controls = div()
                .flex()
                .items_center()
                .gap(px(6.0))
                .child(
                    menu_button(format!("mode-{}", agent.id), mode_label)
                        .when(live, |d| {
                            d.tooltip(tooltip("Mode", None)).on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                                this.open_mode_menu(ev.position(), Some(a1.clone()), cx);
                                cx.stop_propagation();
                            }))
                        }),
                )
                .child(
                    menu_button(format!("reviewer-{}", agent.id), reviewer_label)
                        .when(live, |d| {
                            d.tooltip(tooltip("Reviewer", None)).on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                                this.open_reviewer_menu(ev.position(), Some(a2.clone()), false, cx);
                                cx.stop_propagation();
                            }))
                        }),
                )
                .into_any_element();
            // "Ends 15 Jan 2027" where Claude Code's classifier is on a non-Claude model.
            let tag = self.cutoff_tag(format!("{id_pfx}-cutoff-{}", agent.id), agent.id.clone(), agent.classifier_cutoff.as_ref(), live, cx);
            defaults.push(setting_row_with(&format!("agent-{}", agent.id), agent.label.clone(), sub, tag, controls, true));
            // Why its own reviewer can't run as set up (amber), and a greyed model choice's reason once clicked.
            let notes = [
                (agent.note.clone(), "note", colors::ACCENT_AMBER()),
                (self.model_note(info, &agent.id, Some(&agent.id)), "model-note", colors::TEXT_SECONDARY()),
            ];
            for (note, key, color) in notes {
                let Some(note) = note else { continue };
                defaults.push(
                    div()
                        .id(SharedString::from(format!("{id_pfx}-{key}-{}", agent.id)))
                        .pl(px(14.0))
                        .py(px(6.0))
                        .border_b_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .text_size(px(11.0))
                        .text_color(color)
                        .child(note)
                        .into_any_element(),
                );
            }
        }
        let rules = info.config.reviewer.rules.clone().unwrap_or_else(|| "teacode".into());
        defaults.push(setting_row(
            "rules",
            "Rules".into(),
            "teacode's compact rules, or Claude Code's auto-mode rules.".into(),
            menu_button("rules".into(), if rules == "claude-code" { "Claude Code".into() } else { "teacode".into() })
                .when(live, |d| {
                    d.on_click(cx.listener(|this, ev: &ClickEvent, _w, cx| {
                        this.open_rules_menu(ev.position(), cx);
                        cx.stop_propagation();
                    }))
                })
                .into_any_element(),
            false,
        ));

        // The protected list: context for reviewers, not a block.
        let extra = info.config.protected_processes.clone();
        let mut protected = div()
            .w_full()
            .py(px(8.0))
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(div().text_size(px(12.5)).text_color(colors::TEXT_PRIMARY()).child("Protected processes"))
            .child(
                div()
                    .text_size(px(11.0))
                    .text_color(colors::TEXT_MUTED())
                    .child("Reviewers are told teacode depends on these: its daemon and model servers (found automatically), plus any you add."),
            );
        if !extra.is_empty() {
            let mut chips = div().flex().flex_wrap().gap(px(5.0));
            for p in &extra {
                let rest: Vec<String> = extra.iter().filter(|x| *x != p).cloned().collect();
                chips = chips.child(
                    div()
                        .id(SharedString::from(format!("{id_pfx}-prot-{p}")))
                        .h(px(22.0))
                        .pl(px(8.0))
                        .pr(px(4.0))
                        .rounded(px(scale::RADIUS))
                        .bg(colors::BG_SURFACE())
                        .border_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .font_family(MONO_FONT)
                        .text_size(px(11.0))
                        .text_color(colors::TEXT_SECONDARY())
                        .child(p.clone())
                        .child(
                            div()
                                .id(SharedString::from(format!("{id_pfx}-prot-x-{p}")))
                                .size(px(16.0))
                                .rounded(px(4.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .when(live, |d| {
                                    d.cursor_pointer()
                                        .hover(|s| s.bg(colors::BG_HOVER()))
                                        .tooltip(tooltip("Remove", None))
                                        .on_click(cx.listener(move |this, _ev, _w, cx| this.set_protected_processes(rest.clone(), cx)))
                                })
                                .child(icon(Icon::X, 10.0, colors::TEXT_MUTED())),
                        ),
                );
            }
            protected = protected.child(chips);
        }
        if live {
            protected = protected.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(div().flex_1().min_w_0().child(self.approvals_ui.protected_input.clone()))
                    .child(
                        inline_action(SharedString::from(format!("{id_pfx}-prot-add")), "Add", ActionTone::Secondary)
                            .on_click(cx.listener(|this, _ev, _w, cx| this.add_protected_process(cx))),
                    ),
            );
        }
        defaults.push(protected.into_any_element());

        sections.push(div().flex().flex_col().gap(px(2.0)).child(section_label("Defaults")).children(defaults).into_any_element());

        let body = div()
            .id(SharedString::from(format!("{id_pfx}-scroll")))
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .scroll_area(format!("{id_pfx}-scroll"))
            .flex()
            .flex_col()
            .gap(px(14.0))
            .children(sections)
            .into_any_element();
        self.sheet_frame(id_pfx, live, presence, cx.listener(|this, _ev, _w, cx| this.close_approvals_sheet(cx)), vec![header, body])
    }

    /// Whether a denied tool row shows its reason and buttons: open while its
    /// session's turn runs, then one row (a click flips either way).
    pub(super) fn denied_row_open(&self, session_id: &str, tool_id: &str) -> bool {
        let running = self.live_sessions.get(session_id).is_some_and(|l| l.streaming_active);
        running != self.approvals_ui.denied_toggled.contains(tool_id)
    }

    pub(super) fn toggle_denied_row(&mut self, tool_id: &str, cx: &mut Context<Self>) {
        if !self.approvals_ui.denied_toggled.remove(tool_id) {
            self.approvals_ui.denied_toggled.insert(tool_id.to_string());
        }
        cx.notify();
    }

    /// The reason, reviewer and Allow buttons under a denied tool row.
    pub(super) fn render_denied_detail(&self, session_id: &str, tool_id: &str, review: &ToolReview, cx: &mut Context<Self>) -> AnyElement {
        let _ = session_id;
        let can_allow = self.can_drive_principal();
        let (s1, t1, s2, t2) = (session_id.to_string(), tool_id.to_string(), session_id.to_string(), tool_id.to_string());
        div()
            .w_full()
            .min_w_0()
            .mt(px(2.0))
            .p(px(9.0))
            .rounded(px(6.0))
            .bg(colors::BG_VOID())
            .border_l_2()
            .border_color(colors::ACCENT_RED())
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(
                div()
                    .text_size(px(12.0))
                    .text_color(colors::TEXT_PRIMARY())
                    .child(format!("Reviewer: {}", review.reason.clone().unwrap_or_else(|| "denied without a reason.".into()))),
            )
            .child(div().text_size(px(10.5)).text_color(colors::TEXT_MUTED()).child(review.detail()))
            .when(can_allow, |d| {
                d.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .child(
                            inline_action(SharedString::from(format!("deny-once-{tool_id}")), "Allow once", ActionTone::Secondary).on_click(cx.listener(
                                move |this, _ev, _w, cx| {
                                    this.allow_denied_tool(&s1, &t1, false, cx);
                                    cx.stop_propagation();
                                },
                            )),
                        )
                        .child(
                            inline_action(SharedString::from(format!("deny-always-{tool_id}")), "Always allow this", ActionTone::Quiet).on_click(
                                cx.listener(move |this, _ev, _w, cx| {
                                    this.allow_denied_tool(&s2, &t2, true, cx);
                                    cx.stop_propagation();
                                }),
                            ),
                        ),
                )
            })
            .into_any_element()
    }
}
