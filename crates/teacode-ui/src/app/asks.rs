//! Agents' multiple-choice questions (`tc ask`): a card inline in the
//! transcript, and a pill on the composer while one waits.
//!
//! Pending, the card shows one question at a time behind header tabs: its
//! options (radio or checkbox), "Other" with a text field, optional notes,
//! Dismiss and Next/Submit. Single-select questions with previews show the
//! focused option's preview in a monospace pane beside the list. Keys, while
//! the card has focus: arrows move, space/enter pick, number keys pick
//! directly, left/right switch questions. Answered or dismissed, the card
//! folds to a one-line summary that expands to the answers.

use super::*;
use crate::protocol::{AskInfo, AskQuestion, AskStatus};

/// One question's choices so far. "Other"'s text and the notes live in their
/// text inputs (see `AsksUi`).
#[derive(Clone, Default, Hash)]
pub(super) struct AskDraft {
    pub selected: Vec<String>,
    pub other_on: bool,
    pub notes_on: bool,
}

/// UI state for ask cards, kept on `TeaCodeApp`, keyed by ask id.
#[derive(Default)]
pub(super) struct AsksUi {
    /// The question each card shows.
    tab: HashMap<String, usize>,
    drafts: HashMap<(String, usize), AskDraft>,
    /// The option the keyboard is on, per question ("Other" is the last).
    focus: HashMap<(String, usize), usize>,
    other_inputs: HashMap<(String, usize), Entity<TextInput>>,
    notes_inputs: HashMap<(String, usize), Entity<TextInput>>,
    /// Answered cards opened to show their answers.
    expanded: std::collections::HashSet<String>,
    /// Answers or dismissals on their way to the daemon.
    busy: std::collections::HashSet<String>,
    focus_handles: RefCell<HashMap<String, FocusHandle>>,
}

/// Whether a question shows previews beside its options (single-select, any
/// option with a preview). Multi-select shows the focused one's under it.
pub(super) fn has_side_preview(q: &AskQuestion) -> bool {
    !q.multi_select && q.options.iter().any(|o| o.preview.is_some())
}

/// Splits an answer into the option labels picked and the "Other" text.
pub(super) fn answer_parts<'a>(q: &AskQuestion, values: &'a [String]) -> (Vec<&'a str>, Option<&'a str>) {
    let mut labels = Vec::new();
    let mut other = None;
    for v in values {
        if q.options.iter().any(|o| &o.label == v) {
            labels.push(v.as_str());
        } else {
            other = Some(v.as_str());
        }
    }
    (labels, other)
}

/// The folded card's line: `Header: answer · Header: answer`.
pub(super) fn ask_summary(ask: &AskInfo) -> String {
    if ask.status == AskStatus::Dismissed {
        return "Dismissed without an answer".into();
    }
    ask.questions
        .iter()
        .map(|q| {
            let values = ask.answers.as_ref().and_then(|a| a.get(&q.question)).map(Vec::as_slice).unwrap_or(&[]);
            let (labels, other) = answer_parts(q, values);
            let mut parts: Vec<String> = labels.iter().map(|l| l.to_string()).collect();
            if let Some(o) = other {
                parts.push(format!("\u{201c}{o}\u{201d}"));
            }
            format!("{}: {}", q.header, if parts.is_empty() { "-".into() } else { parts.join(", ") })
        })
        .collect::<Vec<_>>()
        .join(" \u{b7} ")
}

/// Picks option `label`: single-select keeps one pick and turns "Other"
/// off; multi-select toggles it.
pub(super) fn pick_option(q: &AskQuestion, draft: &mut AskDraft, label: &str) {
    if q.multi_select {
        if let Some(i) = draft.selected.iter().position(|s| s == label) {
            draft.selected.remove(i);
        } else {
            draft.selected.push(label.to_string());
        }
    } else {
        draft.selected = vec![label.to_string()];
        draft.other_on = false;
    }
}

/// Picks "Other": single-select drops the option picked; multi-select toggles it.
pub(super) fn toggle_other(q: &AskQuestion, draft: &mut AskDraft) {
    if q.multi_select {
        draft.other_on = !draft.other_on;
    } else {
        draft.selected.clear();
        draft.other_on = true;
    }
}

fn draft_answered(draft: Option<&AskDraft>, other_text: &str) -> bool {
    draft.is_some_and(|d| !d.selected.is_empty() || (d.other_on && !other_text.trim().is_empty()))
}

fn ask_title(ask: &AskInfo) -> String {
    let who = ask.agent.as_deref().unwrap_or("The agent");
    match ask.questions.len() {
        1 => format!("{who} has a question"),
        n => format!("{who} has {n} questions"),
    }
}

const ASK_ACCENT: fn() -> Rgba = colors::ACCENT_BLUE;
const PREVIEW_W: f32 = 300.0;

impl TeaCodeApp {
    // ---- Data --------------------------------------------------------------

    /// The open session's asks for the conversation shown (the session's own,
    /// or the active subagent's).
    pub(super) fn active_asks(&self) -> Vec<&AskInfo> {
        let sub = self.active_subagent_id();
        self.active_detail()
            .map(|d| d.asks.iter().filter(|a| a.subagent_id.as_deref() == sub).collect())
            .unwrap_or_default()
    }

    pub(super) fn upsert_ask(&mut self, session_id: &str, ask: AskInfo) {
        if ask.status != AskStatus::Pending {
            self.asks_ui.busy.remove(&ask.id);
        }
        if let Some(detail) = details_mut!(self).get_mut(session_id) {
            match detail.asks.iter_mut().find(|a| a.id == ask.id) {
                Some(existing) => *existing = ask,
                None => detail.asks.push(ask),
            }
        }
    }

    /// A fingerprint of a card's UI state, for its row's signature.
    pub(super) fn ask_ui_signature(&self, ask: &AskInfo) -> u64 {
        let ui = &self.asks_ui;
        let mut h = DefaultHasher::new();
        ui.tab.get(&ask.id).hash(&mut h);
        ui.expanded.contains(&ask.id).hash(&mut h);
        ui.busy.contains(&ask.id).hash(&mut h);
        for qi in 0..ask.questions.len() {
            let k = (ask.id.clone(), qi);
            ui.drafts.get(&k).hash(&mut h);
            ui.focus.get(&k).hash(&mut h);
        }
        h.finish()
    }

    fn ask_focus_handle(&self, ask_id: &str, cx: &mut Context<Self>) -> FocusHandle {
        self.asks_ui
            .focus_handles
            .borrow_mut()
            .entry(ask_id.to_string())
            .or_insert_with(|| cx.focus_handle())
            .clone()
    }

    fn find_ask(&self, session_id: &str, ask_id: &str) -> Option<&AskInfo> {
        self.session_details.get(session_id)?.asks.iter().find(|a| a.id == ask_id)
    }

    fn ask_text(input: Option<&Entity<TextInput>>, cx: &App) -> String {
        input.map(|i| i.read(cx).value().trim().to_string()).unwrap_or_default()
    }

    fn ask_answered(&self, ask_id: &str, qi: usize, cx: &App) -> bool {
        let k = (ask_id.to_string(), qi);
        draft_answered(self.asks_ui.drafts.get(&k), &Self::ask_text(self.asks_ui.other_inputs.get(&k), cx))
    }

    // ---- Actions -----------------------------------------------------------

    /// Changes card state: rows are rebuilt and re-measured.
    fn ask_changed(&mut self, cx: &mut Context<Self>) {
        self.details_rev += 1;
        cx.notify();
    }

    fn ask_text_input(&mut self, notes: bool, ask_id: &str, qi: usize, session_id: &str, cx: &mut Context<Self>) -> Entity<TextInput> {
        let k = (ask_id.to_string(), qi);
        let map = if notes { &self.asks_ui.notes_inputs } else { &self.asks_ui.other_inputs };
        if let Some(input) = map.get(&k) {
            return input.clone();
        }
        let placeholder = if notes { "Notes for the agent (optional)" } else { "Your answer" };
        let input = cx.new(|cx| TextInput::new(placeholder, false, cx).with_field_height());
        let (sid, aid) = (session_id.to_string(), ask_id.to_string());
        cx.subscribe(&input, move |this, _input, ev, cx| match ev {
            TextInputEvent::Changed(_) => this.ask_changed(cx),
            TextInputEvent::Submit(_) => {
                if this.ask_answered(&aid, qi, cx) {
                    this.ask_advance(&sid, &aid, cx);
                }
            }
            _ => {}
        })
        .detach();
        let map = if notes { &mut self.asks_ui.notes_inputs } else { &mut self.asks_ui.other_inputs };
        map.insert(k, input.clone());
        input
    }

    /// Picks option `ix` of the shown question (`options.len()` is "Other").
    fn ask_choose(&mut self, session_id: &str, ask_id: &str, ix: usize, window: &mut Window, cx: &mut Context<Self>) {
        if self.asks_ui.busy.contains(ask_id) || !self.can_chat_in(session_id) {
            return;
        }
        let Some(ask) = self.find_ask(session_id, ask_id) else { return };
        let qi = self.asks_ui.tab.get(ask_id).copied().unwrap_or(0);
        let Some(q) = ask.questions.get(qi).cloned() else { return };
        let k = (ask_id.to_string(), qi);
        self.asks_ui.focus.insert(k.clone(), ix);
        let draft = self.asks_ui.drafts.entry(k).or_default();
        if ix >= q.options.len() {
            toggle_other(&q, draft);
            if draft.other_on {
                let input = self.ask_text_input(false, ask_id, qi, session_id, cx);
                let handle = input.read(cx).focus_handle.clone();
                handle.focus(window, cx);
                self.ask_changed(cx);
                return;
            }
        } else {
            pick_option(&q, draft, &q.options[ix].label);
        }
        self.ask_focus_handle(ask_id, cx).focus(window, cx);
        self.ask_changed(cx);
    }

    fn ask_set_tab(&mut self, ask_id: &str, tab: usize, cx: &mut Context<Self>) {
        self.asks_ui.tab.insert(ask_id.to_string(), tab);
        self.ask_changed(cx);
    }

    /// Next question, or Submit on the last one when every question has an answer.
    fn ask_advance(&mut self, session_id: &str, ask_id: &str, cx: &mut Context<Self>) {
        let Some(n) = self.find_ask(session_id, ask_id).map(|a| a.questions.len()) else { return };
        let tab = self.asks_ui.tab.get(ask_id).copied().unwrap_or(0);
        let first_open = (0..n).find(|&i| !self.ask_answered(ask_id, i, cx));
        if tab + 1 < n {
            self.ask_set_tab(ask_id, tab + 1, cx);
        } else if let Some(i) = first_open {
            self.ask_set_tab(ask_id, i, cx);
        } else {
            self.ask_submit(session_id, ask_id, cx);
        }
    }

    fn ask_submit(&mut self, session_id: &str, ask_id: &str, cx: &mut Context<Self>) {
        let Some(ask) = self.find_ask(session_id, ask_id).cloned() else { return };
        if self.asks_ui.busy.contains(ask_id) || !(0..ask.questions.len()).all(|i| self.ask_answered(ask_id, i, cx)) {
            return;
        }
        let mut answers = serde_json::Map::new();
        let mut notes = serde_json::Map::new();
        for (qi, q) in ask.questions.iter().enumerate() {
            let k = (ask_id.to_string(), qi);
            let draft = self.asks_ui.drafts.get(&k).cloned().unwrap_or_default();
            let mut values = draft.selected.clone();
            let other = Self::ask_text(self.asks_ui.other_inputs.get(&k), cx);
            if draft.other_on && !other.is_empty() {
                values.push(other);
            }
            answers.insert(q.question.clone(), json!(values));
            let note = Self::ask_text(self.asks_ui.notes_inputs.get(&k), cx);
            if draft.notes_on && !note.is_empty() {
                notes.insert(q.question.clone(), json!(note));
            }
        }
        let mut params = json!({ "sessionId": session_id, "askId": ask_id, "answers": answers });
        if !notes.is_empty() {
            params["notes"] = Value::Object(notes);
        }
        self.asks_ui.busy.insert(ask_id.to_string());
        self.client.call(format!("ask.answer:{ask_id}"), "ask.answer", params);
        self.ask_changed(cx);
    }

    fn ask_dismiss(&mut self, session_id: &str, ask_id: &str, cx: &mut Context<Self>) {
        if !self.asks_ui.busy.insert(ask_id.to_string()) {
            return;
        }
        self.client.call(format!("ask.dismiss:{ask_id}"), "ask.dismiss", json!({ "sessionId": session_id, "askId": ask_id }));
        self.ask_changed(cx);
    }

    pub(super) fn handle_ask_response(&mut self, tag: &str, result: Result<Value, String>, cx: &mut Context<Self>) {
        let ask_id = tag.split_once(':').map(|(_, id)| id).unwrap_or("");
        match result {
            Ok(val) => {
                if let Ok(ask) = serde_json::from_value::<AskInfo>(val) {
                    let sid = ask.session_id.clone();
                    self.upsert_ask(&sid, ask);
                }
            }
            Err(err) => {
                self.toast(format!("Couldn't send the answer: {err}"), true, cx);
            }
        }
        self.asks_ui.busy.remove(ask_id);
        self.ask_changed(cx);
    }

    fn ask_key_down(&mut self, session_id: &str, ask_id: &str, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        // Keys typed into "Other" or the notes stay there.
        if !self.ask_focus_handle(ask_id, cx).is_focused(window) {
            return;
        }
        let Some(ask) = self.find_ask(session_id, ask_id) else { return };
        let n = ask.questions.len();
        let tab = self.asks_ui.tab.get(ask_id).copied().unwrap_or(0).min(n.saturating_sub(1));
        let Some(q) = ask.questions.get(tab) else { return };
        let count = q.options.len() + 1;
        let k = (ask_id.to_string(), tab);
        let selected_ix = self
            .asks_ui
            .drafts
            .get(&k)
            .and_then(|d| q.options.iter().position(|o| d.selected.contains(&o.label)));
        let focus = self.asks_ui.focus.get(&k).copied().or(selected_ix).unwrap_or(0);
        let ks = &ev.keystroke;
        if ks.modifiers.control || ks.modifiers.alt || ks.modifiers.platform {
            return;
        }
        match ks.key.as_str() {
            "down" | "up" => {
                let next = if ks.key == "down" { (focus + 1) % count } else { (focus + count - 1) % count };
                self.asks_ui.focus.insert(k, next);
                self.ask_changed(cx);
            }
            "right" if tab + 1 < n => self.ask_set_tab(ask_id, tab + 1, cx),
            "left" if tab > 0 => self.ask_set_tab(ask_id, tab - 1, cx),
            "space" => self.ask_choose(session_id, ask_id, focus, window, cx),
            "enter" => {
                if self.ask_answered(ask_id, tab, cx) {
                    self.ask_advance(session_id, ask_id, cx);
                } else {
                    self.ask_choose(session_id, ask_id, focus, window, cx);
                }
            }
            d if d.len() == 1 && d.as_bytes()[0].is_ascii_digit() && d != "0" => {
                let ix = (d.as_bytes()[0] - b'1') as usize;
                if ix < count {
                    self.ask_choose(session_id, ask_id, ix, window, cx);
                }
            }
            _ => return,
        }
        cx.stop_propagation();
    }

    /// Whether this client may answer in the session (guests need chat access).
    fn can_chat_in(&self, _session_id: &str) -> bool {
        self.can_chat_principal()
    }

    // ---- Rendering ---------------------------------------------------------

    pub(super) fn render_ask_card(&self, session_id: &str, ask: &AskInfo, cx: &mut Context<Self>) -> AnyElement {
        if ask.status == AskStatus::Pending {
            self.render_pending_ask(session_id, ask, cx)
        } else {
            self.render_resolved_ask(ask, cx)
        }
    }

    fn render_pending_ask(&self, session_id: &str, ask: &AskInfo, cx: &mut Context<Self>) -> AnyElement {
        let ui = &self.asks_ui;
        let n = ask.questions.len();
        let tab = ui.tab.get(&ask.id).copied().unwrap_or(0).min(n.saturating_sub(1));
        let Some(q) = ask.questions.get(tab) else { return div().into_any_element() };
        let k = (ask.id.clone(), tab);
        let draft = ui.drafts.get(&k).cloned().unwrap_or_default();
        let busy = ui.busy.contains(&ask.id);
        let interactive = !busy && self.can_chat_in(session_id);
        let selected_ix = q.options.iter().position(|o| draft.selected.contains(&o.label));
        let focus = ui.focus.get(&k).copied().or(selected_ix).unwrap_or(0);
        let side = has_side_preview(q);
        let last = tab + 1 == n;
        let answered: Vec<bool> = (0..n).map(|i| self.ask_answered(&ask.id, i, cx)).collect();
        let complete = answered.iter().all(|a| *a);
        let handle = self.ask_focus_handle(&ask.id, cx);
        let accent = ASK_ACCENT();

        let header = div()
            .flex()
            .items_center()
            .gap(px(10.))
            .child(
                div()
                    .size(px(26.))
                    .flex_shrink_0()
                    .rounded(px(7.))
                    .bg(tint(accent, 0.12))
                    .border_1()
                    .border_color(tint(accent, 0.28))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(icon(Icon::Question, 14.0, accent)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(1.))
                    .child(
                        div()
                            .truncate()
                            .text_size(px(13.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(colors::TEXT_PRIMARY())
                            .child(ask_title(ask)),
                    )
                    .when(ask.background, |d| {
                        d.child(div().text_size(px(11.)).text_color(colors::TEXT_MUTED()).child("Kept working while you decide"))
                    }),
            );

        let tabs = (n > 1).then(|| {
            div().flex().flex_wrap().gap(px(5.)).children(ask.questions.iter().enumerate().map(|(i, x)| {
                let on = i == tab;
                let aid = ask.id.clone();
                div()
                    .id(SharedString::from(format!("ask-tab-{}-{i}", ask.id)))
                    .h(px(scale::CONTROL_SM))
                    .px(px(10.))
                    .rounded_full()
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .cursor_pointer()
                    .text_size(px(11.5))
                    .font_weight(FontWeight::MEDIUM)
                    .border_1()
                    .when(on, |d| d.bg(tint(accent, 0.14)).border_color(tint(accent, 0.45)).text_color(colors::TEXT_PRIMARY()))
                    .when(!on, |d| {
                        d.bg(colors::BG_SURFACE())
                            .border_color(colors::BORDER_SUBTLE())
                            .text_color(colors::TEXT_SECONDARY())
                            .hover(|s| s.bg(colors::BG_HOVER()).border_color(colors::BORDER_STRONG()).text_color(colors::TEXT_PRIMARY()))
                    })
                    .when(answered[i], |d| d.child(icon(Icon::Check, 11.0, colors::ACCENT_GREEN())))
                    .child(x.header.clone())
                    .on_click(cx.listener(move |this, _e: &ClickEvent, _w, cx| this.ask_set_tab(&aid, i, cx)))
            }))
        });

        let question = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(7.))
            .when(n == 1, |d| d.child(header_chip(&q.header)))
            .child(
                div()
                    .text_size(px(13.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(colors::TEXT_PRIMARY())
                    .child(q.question.clone()),
            )
            .when(q.multi_select, |d| d.child(div().text_size(px(11.)).text_color(colors::TEXT_MUTED()).child("Pick any")));

        let mut options: Vec<AnyElement> = Vec::new();
        for (i, o) in q.options.iter().enumerate() {
            let on = draft.selected.contains(&o.label);
            let preview = (!side && i == focus).then(|| o.preview.clone()).flatten();
            options.push(self.render_ask_option(session_id, ask, i, &o.label, Some(&o.description), on, i == focus, q.multi_select, interactive, cx));
            if let Some(p) = preview {
                options.push(preview_pane(&p, false).into_any_element());
            }
        }
        let other_ix = q.options.len();
        options.push(self.render_ask_option(session_id, ask, other_ix, "Other", None, draft.other_on, focus == other_ix, q.multi_select, interactive, cx));
        if draft.other_on {
            if let Some(input) = ui.other_inputs.get(&k) {
                options.push(div().pl(px(28.)).child(input.clone()).into_any_element());
            }
        }

        let body = div()
            .flex()
            .gap(px(10.))
            .items_start()
            .child(div().flex_1().min_w_0().flex().flex_col().gap(px(4.)).children(options))
            .when(side, |d| {
                let text = q.options.get(focus).and_then(|o| o.preview.clone());
                d.child(match text {
                    Some(t) => preview_pane(&t, true).into_any_element(),
                    None => div()
                        .w(px(PREVIEW_W))
                        .flex_shrink_0()
                        .p(px(10.))
                        .rounded(px(scale::RADIUS_CARD))
                        .bg(colors::BG_SURFACE())
                        .border_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .text_size(px(11.))
                        .text_color(colors::TEXT_MUTED())
                        .child("No preview")
                        .into_any_element(),
                })
            });

        let notes = draft.notes_on.then(|| ui.notes_inputs.get(&k).cloned()).flatten();

        let actions = if self.can_chat_in(session_id) {
            let (sid, aid) = (session_id.to_string(), ask.id.clone());
            let dismiss = providers::button(format!("ask-dismiss-{}", ask.id), None, "Dismiss", false, accent)
                .when(!busy, |b| b.on_click(cx.listener(move |this, _e: &ClickEvent, _w, cx| this.ask_dismiss(&sid, &aid, cx))));
            let notes_btn = (!draft.notes_on).then(|| {
                let (sid, aid) = (session_id.to_string(), ask.id.clone());
                div()
                    .id(SharedString::from(format!("ask-notes-{}", ask.id)))
                    .px(px(6.))
                    .h(px(scale::CONTROL))
                    .flex()
                    .items_center()
                    .cursor_pointer()
                    .text_size(px(12.))
                    .text_color(colors::TEXT_SECONDARY())
                    .hover(|s| s.text_color(colors::TEXT_PRIMARY()))
                    .child("Add notes")
                    .on_click(cx.listener(move |this, _e: &ClickEvent, window, cx| {
                        this.asks_ui.drafts.entry((aid.clone(), tab)).or_default().notes_on = true;
                        let input = this.ask_text_input(true, &aid, tab, &sid, cx);
                        let h = input.read(cx).focus_handle.clone();
                        h.focus(window, cx);
                        this.ask_changed(cx);
                    }))
            });
            let ready = if last || complete { complete } else { answered[tab] };
            let (sid, aid) = (session_id.to_string(), ask.id.clone());
            let primary = providers::button(
                format!("ask-submit-{}", ask.id),
                None,
                if last || complete { "Submit" } else { "Next" },
                ready && !busy,
                colors::ACCENT_GREEN(),
            )
            .when(!(ready && !busy), |b| b.opacity(0.5).cursor_default())
            .when(ready && !busy, |b| {
                b.on_click(cx.listener(move |this, _e: &ClickEvent, _w, cx| {
                    if last || this.find_ask(&sid, &aid).is_some_and(|a| (0..a.questions.len()).all(|i| this.ask_answered(&aid, i, cx))) {
                        this.ask_submit(&sid, &aid, cx);
                    } else {
                        this.ask_advance(&sid, &aid, cx);
                    }
                }))
            });
            div()
                .flex()
                .items_center()
                .gap(px(6.))
                .child(dismiss)
                .children(notes_btn)
                .child(div().flex_1())
                .when(busy, |d| d.child(div().text_size(px(11.)).text_color(colors::TEXT_MUTED()).child("Sending…")))
                .child(primary)
                .into_any_element()
        } else {
            div().text_size(px(11.)).text_color(colors::TEXT_MUTED()).child("Waiting for an answer").into_any_element()
        };

        let (sid, aid) = (session_id.to_string(), ask.id.clone());
        div()
            .id(SharedString::from(format!("ask-card-{}", ask.id)))
            .relative()
            .overflow_hidden()
            .track_focus(&handle)
            .key_context("AskCard")
            .on_key_down(cx.listener(move |this, ev: &KeyDownEvent, window, cx| this.ask_key_down(&sid, &aid, ev, window, cx)))
            .w_full()
            .min_w_0()
            .p(px(14.))
            .rounded(px(scale::RADIUS_LG))
            .bg(colors::BG_ELEVATED())
            .border_1()
            .border_color(tint(accent, 0.34))
            .shadow(float_shadow())
            .flex()
            .flex_col()
            .gap(px(11.))
            .child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .right_0()
                    .h(px(56.))
                    .bg(gpui::linear_gradient(
                        180.,
                        gpui::linear_color_stop(tint(accent, 0.065), 0.),
                        gpui::linear_color_stop(tint(accent, 0.0), 1.),
                    )),
            )
            .child(rim_light(0.11))
            .child(header)
            .children(tabs)
            .child(question)
            .child(body)
            .children(notes)
            .child(actions)
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_ask_option(
        &self,
        session_id: &str,
        ask: &AskInfo,
        ix: usize,
        label: &str,
        description: Option<&str>,
        on: bool,
        focused: bool,
        multi: bool,
        interactive: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let accent = ASK_ACCENT();
        let mark = if multi {
            div()
                .size(px(14.))
                .flex_shrink_0()
                .rounded(px(3.))
                .border_1()
                .flex()
                .items_center()
                .justify_center()
                .when(on, |d| d.bg(accent).border_color(accent).child(icon(Icon::Check, 10.0, colors::BG_VOID())))
                .when(!on, |d| d.border_color(colors::BORDER_STRONG()))
        } else {
            div()
                .size(px(14.))
                .flex_shrink_0()
                .rounded_full()
                .border_1()
                .flex()
                .items_center()
                .justify_center()
                .when(on, |d| d.border_color(accent).child(div().size(px(6.)).rounded_full().bg(accent)))
                .when(!on, |d| d.border_color(colors::BORDER_STRONG()))
        };
        let (sid, aid) = (session_id.to_string(), ask.id.clone());
        div()
            .id(SharedString::from(format!("ask-opt-{}-{ix}", ask.id)))
            .w_full()
            .min_w_0()
            .px(px(10.))
            .py(px(8.))
            .rounded(px(scale::RADIUS_CARD))
            .border_1()
            .flex()
            .items_start()
            .gap(px(9.))
            .when(on, |d| d.bg(tint(accent, 0.10)).border_color(tint(accent, 0.45)))
            .when(!on && focused, |d| d.bg(colors::BG_HOVER()).border_color(colors::BORDER_STRONG()))
            .when(!on && !focused, |d| d.bg(colors::BG_SURFACE()).border_color(colors::BORDER_SUBTLE()))
            .when(interactive, |d| {
                d.cursor_pointer()
                    .hover(|s| s.bg(if on { tint(accent, 0.14) } else { colors::BG_HOVER() }).border_color(if on { tint(accent, 0.55) } else { colors::BORDER_STRONG() }))
                    .on_click(cx.listener(move |this, _e: &ClickEvent, window, cx| this.ask_choose(&sid, &aid, ix, window, cx)))
            })
            .child(
                div()
                    .size(px(18.))
                    .mt(px(1.))
                    .flex_shrink_0()
                    .rounded(px(scale::RADIUS_SM))
                    .border_1()
                    .border_color(if on { tint(accent, 0.35) } else { colors::BORDER_SUBTLE() })
                    .bg(if on { tint(accent, 0.14) } else { colors::BG_ELEVATED() })
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(10.))
                    .font_family(MONO_FONT)
                    .text_color(if on { accent } else { colors::TEXT_MUTED() })
                    .child((ix + 1).to_string()),
            )
            .child(div().mt(px(3.)).child(mark))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .child(
                        div()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(colors::TEXT_PRIMARY())
                            .child(label.to_string()),
                    )
                    .when_some(description.filter(|d| !d.trim().is_empty()), |d, desc| {
                        d.child(div().text_size(px(11.5)).line_height(px(16.)).text_color(colors::TEXT_SECONDARY()).child(desc.to_string()))
                    }),
            )
            .into_any_element()
    }

    fn render_resolved_ask(&self, ask: &AskInfo, cx: &mut Context<Self>) -> AnyElement {
        let answered = ask.status == AskStatus::Answered;
        let open = self.asks_ui.expanded.contains(&ask.id);
        let aid = ask.id.clone();
        let summary = div()
            .id(SharedString::from(format!("ask-summary-{}", ask.id)))
            .w_full()
            .min_w_0()
            .px(px(11.))
            .py(px(8.))
            .flex()
            .items_center()
            .gap(px(9.))
            .cursor_pointer()
            .rounded(px(scale::RADIUS_CARD))
            .hover(|s| s.bg(colors::BG_HOVER()))
            .child(
                div()
                    .size(px(18.))
                    .flex_shrink_0()
                    .rounded_full()
                    .bg(if answered { tint(colors::ACCENT_GREEN(), 0.14) } else { colors::BG_ACTIVE() })
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(if answered {
                        icon(Icon::Check, 11.0, colors::ACCENT_GREEN())
                    } else {
                        icon(Icon::X, 11.0, colors::TEXT_MUTED())
                    }),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(12.))
                    .text_color(colors::TEXT_SECONDARY())
                    .child(ask_summary(ask)),
            )
            .child(icon(if open { Icon::CaretUp } else { Icon::CaretDown }, 11.0, colors::TEXT_MUTED()))
            .on_click(cx.listener(move |this, _e: &ClickEvent, _w, cx| {
                if !this.asks_ui.expanded.remove(&aid) {
                    this.asks_ui.expanded.insert(aid.clone());
                }
                this.ask_changed(cx);
            }));

        let detail = open.then(|| {
            div()
                .mx(px(12.))
                .pt(px(10.))
                .pb(px(11.))
                .border_t_1()
                .border_color(colors::BORDER_SUBTLE())
                .flex()
                .flex_col()
                .gap(px(10.))
                .children(ask.questions.iter().map(|q| {
                    let values = ask.answers.as_ref().and_then(|a| a.get(&q.question)).map(Vec::as_slice).unwrap_or(&[]);
                    let (labels, other) = answer_parts(q, values);
                    let note = ask.notes.as_ref().and_then(|n| n.get(&q.question)).cloned();
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(4.))
                        .child(
                            div()
                                .flex()
                                .flex_wrap()
                                .items_center()
                                .gap(px(7.))
                                .child(header_chip(&q.header))
                                .child(div().text_size(px(12.)).text_color(colors::TEXT_PRIMARY()).child(q.question.clone())),
                        )
                        .when(answered, |d| {
                            d.children(labels.iter().map(|l| answer_line(l.to_string())))
                                .children(other.map(|o| answer_line(format!("Other: \u{201c}{o}\u{201d}"))))
                        })
                        .when_some(note, |d, n| {
                            d.child(
                                div()
                                    .ml(px(14.))
                                    .pl(px(8.))
                                    .border_l_2()
                                    .border_color(colors::BORDER_STRONG())
                                    .text_size(px(11.5))
                                    .text_color(colors::TEXT_SECONDARY())
                                    .child(n),
                            )
                        })
                }))
                .when_some(ask.resolved_by.clone(), |d, by| {
                    d.child(
                        div()
                            .text_size(px(10.5))
                            .text_color(colors::TEXT_MUTED())
                            .child(format!("{} by {by}", if answered { "Answered" } else { "Dismissed" })),
                    )
                })
        });

        div()
            .id(SharedString::from(format!("ask-card-{}", ask.id)))
            .w_full()
            .min_w_0()
            .rounded(px(10.))
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .bg(colors::BG_SURFACE())
            .flex()
            .flex_col()
            .child(summary)
            .children(detail)
            .into_any_element()
    }

    /// On the composer: a compact pill while a question waits, which scrolls
    /// to its card and gives it the keyboard.
    pub(super) fn render_ask_pill(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        self.active_session_id.as_ref()?;
        let pending: Vec<&AskInfo> = self.active_asks().into_iter().filter(|a| a.status == AskStatus::Pending).collect();
        let first = pending.first()?.id.clone();
        let count: usize = pending.iter().map(|a| a.questions.len()).sum();
        let label = if count == 1 { "A question is waiting".to_string() } else { format!("{count} questions waiting") };
        let accent = ASK_ACCENT();
        Some(
            div()
                .w_full()
                .max_w(px(CHAT_MAX_W + 40.))
                .flex()
                .child(
                    div()
                        .id("ask-pending-pill")
                        .h(px(26.))
                        .px(px(11.))
                        .rounded_full()
                        .flex()
                        .items_center()
                        .gap(px(7.))
                        .cursor_pointer()
                        .bg(mix(colors::BG_ELEVATED(), accent, 0.12))
                        .border_1()
                        .border_color(tint(accent, 0.42))
                        .shadow(vec![gpui::BoxShadow {
                            color: tint(accent, 0.16).into(),
                            offset: point(px(0.), px(2.)),
                            blur_radius: px(12.),
                            spread_radius: px(0.),
                            inset: false,
                        }])
                        .text_size(px(11.5))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(colors::TEXT_PRIMARY())
                        .hover(|s| s.bg(mix(colors::BG_ELEVATED(), accent, 0.20)).border_color(tint(accent, 0.6)))
                        .child(div().size(px(6.)).rounded_full().bg(accent))
                        .child(label)
                        .on_click(cx.listener(move |this, _e: &ClickEvent, window, cx| {
                            *this.pending_scroll_section.borrow_mut() = Some(format!("a:{first}"));
                            this.ask_focus_handle(&first, cx).focus(window, cx);
                            cx.notify();
                        })),
                )
                .into_any_element(),
        )
    }
}

fn header_chip(text: &str) -> impl IntoElement {
    div()
        .flex_shrink_0()
        .px(px(7.))
        .py(px(1.5))
        .rounded_full()
        .bg(tint(ASK_ACCENT(), 0.12))
        .border_1()
        .border_color(tint(ASK_ACCENT(), 0.28))
        .text_size(px(10.5))
        .font_weight(FontWeight::MEDIUM)
        .text_color(ASK_ACCENT())
        .child(text.to_string())
}

fn answer_line(text: String) -> impl IntoElement {
    div()
        .flex()
        .items_center()
        .gap(px(6.))
        .pl(px(14.))
        .text_size(px(12.))
        .text_color(colors::TEXT_PRIMARY())
        .child(icon(Icon::Check, 11.0, colors::ACCENT_GREEN()))
        .child(text)
}

/// An option's preview: monospace, beside the options (`side`) or under the focused one.
fn preview_pane(text: &str, side: bool) -> impl IntoElement {
    div()
        .when(side, |d| d.w(px(PREVIEW_W)).flex_shrink_0())
        .when(!side, |d| d.ml(px(28.)))
        .min_w_0()
        .rounded(px(scale::RADIUS_CARD))
        .bg(colors::BG_VOID())
        .border_1()
        .border_color(colors::BORDER_SUBTLE())
        .overflow_hidden()
        .flex()
        .flex_col()
        .child(
            div()
                .px(px(10.))
                .py(px(4.))
                .bg(colors::BG_SURFACE())
                .border_b_1()
                .border_color(colors::BORDER_SUBTLE())
                .font_family(MONO_FONT)
                .text_size(px(9.5))
                .text_color(colors::TEXT_MUTED())
                .child("PREVIEW"),
        )
        .child(
            div()
                .p(px(10.))
                .font_family(MONO_FONT)
                .text_size(px(11.))
                .line_height(px(16.))
                .text_color(colors::TEXT_SECONDARY())
                .flex()
                .flex_col()
                .children(text.lines().map(|l| div().whitespace_nowrap().child(if l.is_empty() { " ".to_string() } else { l.to_string() }))),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::AskOption;

    fn q(multi: bool, preview: bool) -> AskQuestion {
        AskQuestion {
            question: "Which database?".into(),
            header: "Database".into(),
            multi_select: multi,
            options: vec![
                AskOption { label: "SQLite".into(), description: "File".into(), preview: preview.then(|| "db".into()) },
                AskOption { label: "Postgres".into(), description: "Server".into(), preview: None },
            ],
        }
    }

    #[test]
    fn picks_follow_single_and_multi_select() {
        let single = q(false, false);
        let mut d = AskDraft::default();
        pick_option(&single, &mut d, "SQLite");
        pick_option(&single, &mut d, "Postgres");
        assert_eq!(d.selected, vec!["Postgres"]);
        toggle_other(&single, &mut d);
        assert!(d.selected.is_empty() && d.other_on);
        assert!(!draft_answered(Some(&d), " "));
        assert!(draft_answered(Some(&d), "MySQL"));

        let multi = q(true, false);
        let mut m = AskDraft::default();
        pick_option(&multi, &mut m, "SQLite");
        pick_option(&multi, &mut m, "Postgres");
        pick_option(&multi, &mut m, "SQLite");
        toggle_other(&multi, &mut m);
        assert_eq!(m.selected, vec!["Postgres"]);
        assert!(m.other_on);
    }

    #[test]
    fn summary_and_side_preview_rule() {
        let question = q(false, true);
        let mut answers = std::collections::BTreeMap::new();
        answers.insert("Which database?".to_string(), vec!["SQLite".to_string(), "x".to_string()]);
        let ask = AskInfo {
            id: "abcd23".into(),
            session_id: "s1".into(),
            subagent_id: None,
            questions: vec![question.clone()],
            status: AskStatus::Answered,
            background: false,
            agent: None,
            created_at: "2026-01-01T00:00:00Z".into(),
            resolved_at: None,
            resolved_by: None,
            answers: Some(answers),
            notes: None,
            reason: None,
            path: "ask-abcd23.md".into(),
        };
        assert_eq!(ask_summary(&ask), "Database: SQLite, \u{201c}x\u{201d}");
        assert_eq!(ask_summary(&AskInfo { status: AskStatus::Dismissed, ..ask }), "Dismissed without an answer");
        assert!(has_side_preview(&question));
        assert!(!has_side_preview(&q(true, true)));
        assert!(!has_side_preview(&q(false, false)));
    }
}
