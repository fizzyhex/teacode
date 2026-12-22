//! Ctrl+F: a small find pill over the conversation. Matches are found in the
//! text the conversation's blocks registered with the selection model (every
//! row is measured, so the whole conversation, not only what's on screen),
//! painted by the blocks themselves (crate::find), and the current one is
//! scrolled into view. Enter / Shift+Enter step, Esc closes.

use super::*;
use crate::find::FindState;
use crate::input::TextInputEvent;

/// Selections longer than this aren't taken as the query.
const MAX_SEED: usize = 200;

#[derive(Default)]
pub(super) struct FinderUi {
    input: Option<Entity<TextInput>>,
    /// A reveal is scheduled for after the frame.
    reveal_queued: std::cell::Cell<bool>,
}

impl TeaCodeApp {
    pub(super) fn finder_open(&self) -> bool {
        self.selection.borrow().find.is_some()
    }

    fn finder_input(&mut self, cx: &mut Context<Self>) -> Entity<TextInput> {
        if let Some(input) = &self.finder.input {
            return input.clone();
        }
        let input = cx.new(|cx| TextInput::new("Find", false, cx).bare());
        cx.subscribe(&input, |this, _input, ev, cx| {
            if let TextInputEvent::Changed(q) = ev {
                this.set_find_query(q.clone(), cx);
            }
        })
        .detach();
        self.finder.input = Some(input.clone());
        input
    }

    /// Opens the finder on the conversation in front, seeded with the selection.
    pub(super) fn open_finder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let tab = self.active_tab.clone().unwrap_or(ActiveTab::Chat);
        // Only a conversation, and one with something to find in it.
        if !matches!(tab, ActiveTab::Chat | ActiveTab::Subagent(_)) || (tab == ActiveTab::Chat && self.home.on()) {
            return;
        }
        let input = self.finder_input(cx);
        let seed = self
            .selection
            .borrow()
            .selected_text()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && !s.contains('\n') && s.len() <= MAX_SEED);
        let pane = SharedString::from(self.conv_key(&tab));
        {
            let mut m = self.selection.borrow_mut();
            let prev = m.find.take();
            let mut state = FindState::default();
            state.pane = pane;
            if let Some(p) = prev {
                state.case_sensitive = p.case_sensitive;
            }
            m.find = Some(state);
        }
        if let Some(seed) = seed {
            input.update(cx, |i, cx| i.set_value(&seed, cx));
        }
        let query = input.read(cx).value().to_string();
        self.set_find_query(query, cx);
        let handle = input.read(cx).focus_handle.clone();
        handle.focus(window, cx);
        input.update(cx, |i, cx| i.select_all(cx));
        cx.notify();
    }

    pub(super) fn close_finder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.selection.borrow_mut().find = None;
        self.focus_handle.focus(window, cx);
        cx.notify();
    }

    fn set_find_query(&mut self, query: String, cx: &mut Context<Self>) {
        {
            let mut m = self.selection.borrow_mut();
            let Some(f) = m.find.as_mut() else { return };
            f.query = query;
            f.signature = 0;
            f.current = None;
            f.from_view = true;
        }
        self.refresh_find_matches();
        if let Some(f) = self.selection.borrow_mut().find.as_mut() {
            f.reveal = 4;
        }
        cx.notify();
    }

    pub(super) fn find_step(&mut self, forward: bool, cx: &mut Context<Self>) {
        if let Some(f) = self.selection.borrow_mut().find.as_mut() {
            f.step(forward);
            f.reveal = 4;
        }
        cx.notify();
    }

    fn toggle_find_case(&mut self, cx: &mut Context<Self>) {
        if let Some(f) = self.selection.borrow_mut().find.as_mut() {
            f.case_sensitive = !f.case_sensitive;
            f.signature = 0;
            f.reveal = 4;
        }
        self.refresh_find_matches();
        cx.notify();
    }

    /// Searches again when the query or the conversation's text changed.
    fn refresh_find_matches(&self) {
        let mut m = self.selection.borrow_mut();
        let Some((pane, query, case)) = m.find.as_ref().map(|f| (f.pane.clone(), f.query.clone(), f.case_sensitive)) else {
            return;
        };
        let sig = m.find_signature(&pane, GROUP_CHAT) ^ 1;
        if m.find.as_ref().is_some_and(|f| f.signature == sig) {
            return;
        }
        let matches = if query.is_empty() { Vec::new() } else { m.find_matches(&pane, GROUP_CHAT, &query, case) };
        if let Some(f) = m.find.as_mut() {
            f.signature = sig;
            f.set_matches(matches);
        }
    }

    /// While the conversation pane `pane_key` is drawn: keep the matches
    /// current and bring the current one into view.
    pub(super) fn sync_finder(&self, pane_key: &str, model: &ConvModel, cx: &mut Context<Self>) {
        if !self.selection.borrow().find.as_ref().is_some_and(|f| f.pane.as_ref() == pane_key) {
            return;
        }
        self.refresh_find_matches();
        let mut m = self.selection.borrow_mut();
        // A new query starts at the first match from the top of the view down.
        if m.find.as_ref().is_some_and(|f| f.from_view) {
            let top = self.chat_scroll.list().logical_scroll_top().item_ix;
            let row_ix = |key: &str| m.block_place(key).and_then(|(row, _)| model.keys.iter().position(|k| *k == row));
            let first = m.find.as_ref().and_then(|f| f.matches.iter().position(|mm| row_ix(&mm.key).is_some_and(|ix| ix >= top)));
            if let Some(f) = m.find.as_mut() {
                f.from_view = false;
                if let Some(ix) = first {
                    f.set_current(ix);
                }
            }
        }
        let wants_reveal = m.find.as_ref().is_some_and(|f| f.reveal > 0);
        drop(m);
        if wants_reveal && !self.finder.reveal_queued.replace(true) {
            // After this frame is painted, when the blocks know where their lines are.
            let me = cx.entity().downgrade();
            cx.defer(move |cx| {
                let _ = me.update(cx, |this, cx| {
                    this.finder.reveal_queued.set(false);
                    this.reveal_find_match(cx);
                });
            });
        }
    }

    /// Scrolls the active conversation so the current match is in view: its
    /// row first when it wasn't painted, then the line itself.
    fn reveal_find_match(&mut self, cx: &mut Context<Self>) {
        let tab = self.active_tab.clone().unwrap_or(ActiveTab::Chat);
        let pane_key = self.conv_key(&tab);
        let Some(model) = self.conv_models.borrow().get(&pane_key).cloned() else { return };
        let mut m = self.selection.borrow_mut();
        let Some(f) = m.find.as_ref().filter(|f| f.pane.as_ref() == pane_key && f.reveal > 0) else { return };
        let Some(cur) = f.current.and_then(|c| f.matches.get(c)).cloned() else {
            if let Some(f) = m.find.as_mut() {
                f.reveal = 0;
            }
            return;
        };
        let Some((row, lines)) = m.block_place(&cur.key) else { return };
        let Some(ix) = model.keys.iter().position(|k| *k == row) else { return };
        let list = self.chat_scroll.list();
        let viewport = list.viewport_bounds();
        let mut done = false;
        match lines {
            Some(lines) => {
                let top = lines.position_for_index(cur.range.start).y;
                let bottom = top + lines.line_height;
                if top >= viewport.top() + px(24.) && bottom <= viewport.bottom() - px(48.) {
                    done = true;
                } else if let Some(item) = list.bounds_for_item(ix) {
                    let in_item = (top - item.top() - viewport.size.height * 0.35).max(px(0.));
                    self.chat_smooth.cancel();
                    list.scroll_to(ListOffset { item_ix: ix, offset_in_item: in_item });
                }
            }
            // Not painted last frame: bring its row in first, then refine.
            None => {
                self.chat_smooth.cancel();
                list.scroll_to(ListOffset { item_ix: ix, offset_in_item: px(0.) });
            }
        }
        if let Some(f) = m.find.as_mut() {
            f.reveal = if done { 0 } else { f.reveal - 1 };
        }
        drop(m);
        if !done {
            cx.notify();
        }
    }

    /// The find pill, top right of conversation pane `pane_key` (when it's the one searched).
    pub(super) fn render_find_bar(&self, pane_key: &str, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (counter, case, has_matches, has_query) = {
            let m = self.selection.borrow();
            let f = m.find.as_ref().filter(|f| f.pane.as_ref() == pane_key)?;
            (f.counter(), f.case_sensitive, !f.matches.is_empty(), !f.query.is_empty())
        };
        let input = self.finder.input.clone()?;
        let nav = |id: &'static str, glyph: Icon, forward: bool, tip: &'static str, hint: &'static str| {
            div()
                .id(id)
                .size(px(24.))
                .flex()
                .items_center()
                .justify_center()
                .rounded_full()
                .when(has_matches, |d| d.cursor_pointer().hover(|s| s.bg(colors::BG_HOVER())))
                .child(icon(glyph, scale::ICON_SM, if has_matches { colors::TEXT_SECONDARY() } else { colors::TEXT_MUTED() }))
                .tooltip(tooltip(tip, Some(hint)))
                .on_click(cx.listener(move |this, _ev, _w, cx| this.find_step(forward, cx)))
        };
        let no_match = has_query && !has_matches;
        Some(
            div()
                .id("find-bar")
                .absolute()
                .top(px(10.))
                .right(px(18.))
                .h(px(34.))
                .pl(px(12.))
                .pr(px(5.))
                .flex()
                .items_center()
                .gap(px(5.))
                .rounded_full()
                .bg(colors::BG_POPOVER())
                .border_1()
                .border_color(if no_match { tint(colors::ACCENT_RED(), 0.38) } else { colors::BORDER_STRONG() })
                .shadow(float_shadow())
                .overflow_hidden()
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .child(rim_light(0.10))
                .child(icon(
                    Icon::MagnifyingGlass,
                    scale::ICON_SM,
                    if no_match {
                        colors::ACCENT_RED()
                    } else if has_query {
                        colors::TEXT_SECONDARY()
                    } else {
                        colors::TEXT_MUTED()
                    },
                ))
                .child(div().w(px(164.)).child(input))
                .child(
                    div()
                        .min_w(px(36.))
                        .font_family(MONO_FONT)
                        .text_size(px(11.))
                        .text_color(if no_match { colors::ACCENT_RED() } else { colors::TEXT_MUTED() })
                        .flex()
                        .justify_end()
                        .child(counter),
                )
                .child(div().w(px(1.)).h(px(14.)).mx(px(2.)).bg(colors::BORDER_SUBTLE()))
                .child(
                    div()
                        .id("find-case")
                        .h(px(22.))
                        .px(px(6.))
                        .flex()
                        .items_center()
                        .rounded(px(scale::RADIUS))
                        .border_1()
                        .border_color(if case { tint(colors::ACCENT_BLUE(), 0.38) } else { gpui::rgba(0x00000000) })
                        .font_family(MONO_FONT)
                        .text_size(px(10.5))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(if case { colors::ACCENT_BLUE() } else { colors::TEXT_MUTED() })
                        .when(case, |d| d.bg(pill_bg(colors::ACCENT_BLUE())))
                        .cursor_pointer()
                        .hover(|s| s.bg(if case { tint(colors::ACCENT_BLUE(), 0.2) } else { colors::BG_HOVER() }).text_color(if case { colors::ACCENT_BLUE() } else { colors::TEXT_PRIMARY() }))
                        .tooltip(tooltip("Match case", None))
                        .child("Aa")
                        .on_click(cx.listener(|this, _ev, _w, cx| this.toggle_find_case(cx))),
                )
                .child(nav("find-prev", Icon::CaretUp, false, "Previous match", "Shift+Enter"))
                .child(nav("find-next", Icon::CaretDown, true, "Next match", "Enter"))
                .child(
                    div()
                        .id("find-close")
                        .size(px(24.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded_full()
                        .cursor_pointer()
                        .hover(|s| s.bg(colors::BG_HOVER()))
                        .child(icon(Icon::X, scale::ICON_SM, colors::TEXT_MUTED()))
                        .tooltip(tooltip("Close", Some("Esc")))
                        .on_click(cx.listener(|this, _ev, window, cx| this.close_finder(window, cx))),
                )
                .into_any_element(),
        )
    }

    /// Enter / Shift+Enter / Esc while the find field has focus. True when handled.
    pub(super) fn finder_key(&mut self, key: &str, shift: bool, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(input) = self.finder.input.clone() else { return false };
        if !self.finder_open() || !input.read(cx).focus_handle.is_focused(window) {
            return false;
        }
        match key {
            "escape" => self.close_finder(window, cx),
            "enter" => self.find_step(!shift, cx),
            _ => return false,
        }
        true
    }
}
