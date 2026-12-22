//! Message chrome ported from the PWA: the floating icon bar below a chat
//! message (copy, retract, edit, send now, open in tab), the delivery ticks
//! beside a user message's time, and the sidebar's "New session" row.
//!
//! The latest message's bar is docked in the room kept at the end of the
//! chat (see `render_docked_bar`), and an unread steer you can act on lays
//! its bar out below it, so their actions are always one click away. Every
//! other message shows it on hover, floating over what follows (drawn last,
//! clipped to the chat) so rows don't jump. The docked bar's room is there
//! whether or not a bar is in it, so the bar moving on to a new reply never
//! moves the chat.

use gpui::{ContentMask, Element, GlobalElementId, InspectorElementId, LayoutId};

use super::reply_groups::{ReplyGroup, Seg};
use super::*;
use crate::protocol::UserMessage;
use crate::widgets::HoverDiv;

/// How long an armed Retract waits for its second click.
const RETRACT_CONFIRM: Duration = Duration::from_secs(3);
/// How long Copy shows its check.
const COPIED_FOR: Duration = Duration::from_millis(1500);
/// How long a floating bar outlives the pointer leaving its message.
const HOVER_GRACE: Duration = Duration::from_millis(250);

const BAR_BUTTON: f32 = 22.0;
const BAR_GLYPH: f32 = 12.5;
/// Space between a message and the bar below it.
const BAR_GAP: f32 = 6.0;
/// The room a bar takes below its message: the gap, the buttons, the strip's
/// padding (3px a side) and border (1px a side).
pub(super) const BAR_SLOT: f32 = BAR_GAP + BAR_BUTTON + 2.0 * 3.0 + 2.0;

#[derive(Default)]
pub(super) struct MessageActionsState {
    /// The message row under the pointer, by row key.
    hover_row: Option<SharedString>,
    /// The row whose floating bar is under the pointer (the bar sits outside
    /// the row's bounds, so hovering it must keep it shown).
    hover_bar: Option<SharedString>,
    /// Bumped on every row hover change (see `set_row_hover`).
    hover_gen: u64,
    /// The latest message of the pane drawn now, when its bar is docked at
    /// the end of the chat (see `render_conv_row`).
    pub(super) latest: Option<SharedString>,
    /// Message whose Retract was clicked once, and when.
    retract_armed: Option<(String, Instant)>,
    /// Row whose Copy was clicked, and when.
    copied: Option<(SharedString, Instant)>,
    /// Message whose ticks are hovered / were clicked open.
    ticks_hover: Option<String>,
    ticks_pinned: Option<String>,
    /// The sidebar's "New session" row is under the pointer.
    new_session_hover: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tone {
    Default,
    Leaf,
    Danger,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Align {
    Left,
    Right,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BarMode {
    Hidden,
    /// Part of the layout, below the message.
    InFlow,
    /// Over the next row, while the message or the bar is hovered.
    Floating,
}

/// One round glyph button of the bar.
fn bar_button(id: impl Into<gpui::ElementId>, glyph: Icon, tone: Tone) -> StatefulHoverDiv {
    let (fg, hover_bg) = match tone {
        Tone::Default => (colors::TEXT_SECONDARY(), colors::BG_HOVER()),
        Tone::Leaf => (colors::ACCENT_LEAF(), tint(colors::ACCENT_LEAF(), 0.14)),
        Tone::Danger => (tint(colors::ACCENT_RED(), 0.82), pill_bg(colors::ACCENT_RED())),
    };
    div()
        .id(id)
        .flex_shrink_0()
        .size(px(BAR_BUTTON))
        .rounded_full()
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(hover_bg))
        .active(|s| s.opacity(0.7))
        .child(icon(glyph, BAR_GLYPH, fg))
}

/// The pill the buttons sit in.
fn bar_strip(buttons: Vec<AnyElement>) -> AnyElement {
    div()
        .flex()
        .items_center()
        .gap(px(2.0))
        .p(px(3.0))
        .rounded_full()
        .bg(colors::BG_POPOVER())
        .border_1()
        .border_color(colors::BORDER_SUBTLE())
        .shadow(popover_shadow(0.55))
        .children(buttons)
        .into_any_element()
}

impl TeaCodeApp {
    fn bar_mode(&self, row_key: &SharedString, always: bool) -> BarMode {
        let st = &self.msg_actions;
        if always {
            BarMode::InFlow
        } else if st.latest.as_ref() == Some(row_key) {
            // Docked at the end of the chat instead.
            BarMode::Hidden
        } else if st.hover_row.as_ref() == Some(row_key) || st.hover_bar.as_ref() == Some(row_key) {
            BarMode::Floating
        } else {
            BarMode::Hidden
        }
    }

    fn set_row_hover(&mut self, key: &SharedString, hovered: bool, cx: &mut Context<Self>) {
        let st = &mut self.msg_actions;
        let before = (st.hover_row.clone(), st.hover_bar.clone());
        if hovered {
            st.hover_row = Some(key.clone());
            if st.hover_bar.as_ref().is_some_and(|b| b != key) {
                st.hover_bar = None;
            }
            st.hover_gen += 1;
        } else if st.hover_row.as_ref() == Some(key) {
            // Kept a moment, so a pointer heading for the bar on a diagonal
            // (through the gap beside it) still finds it there.
            st.hover_gen += 1;
            let gen = st.hover_gen;
            let key = key.clone();
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(HOVER_GRACE).await;
                let _ = this.update(cx, |app, cx| {
                    let st = &mut app.msg_actions;
                    if st.hover_gen == gen && st.hover_row.as_ref() == Some(&key) {
                        st.hover_row = None;
                        cx.notify();
                    }
                });
            })
            .detach();
        }
        if before != (st.hover_row.clone(), st.hover_bar.clone()) {
            cx.notify();
        }
    }

    fn set_bar_hover(&mut self, key: &SharedString, hovered: bool, cx: &mut Context<Self>) {
        let st = &mut self.msg_actions;
        if hovered {
            st.hover_bar = Some(key.clone());
        } else if st.hover_bar.as_ref() == Some(key) {
            st.hover_bar = None;
        }
        cx.notify();
    }

    /// Forgets hover after an action that hides or moves the bar: the
    /// pointer may never send the bar its leave.
    fn clear_bar_hover(&mut self) {
        self.msg_actions.hover_row = None;
        self.msg_actions.hover_bar = None;
    }

    fn is_copied(&self, row_key: &SharedString) -> bool {
        self.msg_actions
            .copied
            .as_ref()
            .is_some_and(|(k, at)| k == row_key && at.elapsed() < COPIED_FOR)
    }

    fn mark_copied(&mut self, row_key: SharedString, cx: &mut Context<Self>) {
        let at = Instant::now();
        self.msg_actions.copied = Some((row_key, at));
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(COPIED_FOR).await;
            let _ = this.update(cx, |app, cx| {
                if app.msg_actions.copied.as_ref().is_some_and(|(_, t)| *t == at) {
                    app.msg_actions.copied = None;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn is_retract_armed(&self, message_id: &str) -> bool {
        self.msg_actions
            .retract_armed
            .as_ref()
            .is_some_and(|(id, at)| id == message_id && at.elapsed() < RETRACT_CONFIRM)
    }

    /// First click arms Retract, a second within `RETRACT_CONFIRM` retracts.
    fn tap_retract(&mut self, sid: String, sub: Option<String>, message_id: String, cx: &mut Context<Self>) {
        if self.is_retract_armed(&message_id) {
            self.msg_actions.retract_armed = None;
            self.clear_bar_hover();
            self.message_retract(sid, sub, message_id);
            cx.notify();
            return;
        }
        let at = Instant::now();
        self.msg_actions.retract_armed = Some((message_id, at));
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(RETRACT_CONFIRM).await;
            let _ = this.update(cx, |app, cx| {
                if app.msg_actions.retract_armed.as_ref().is_some_and(|(_, t)| *t == at) {
                    app.msg_actions.retract_armed = None;
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    /// Lays `body` (a message, right- or left-aligned) out with its action
    /// bar, as `bar_mode` says. `body` must be `relative()` for the floating
    /// bar to sit below it.
    fn with_action_bar(
        &self,
        row_key: SharedString,
        align: Align,
        mode: BarMode,
        body: HoverDiv,
        buttons: Vec<AnyElement>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        self.with_action_bar_of(row_key.clone(), row_key, align, mode, body, buttons, cx)
    }

    /// `with_action_bar` for one row of a message drawn over several
    /// (reply_groups.rs): the row reports hover as itself, the bar as the
    /// message's (`bar_key`).
    #[allow(clippy::too_many_arguments)]
    fn with_action_bar_of(
        &self,
        row_key: SharedString,
        bar_key: SharedString,
        align: Align,
        mode: BarMode,
        body: HoverDiv,
        buttons: Vec<AnyElement>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let key_row = row_key.clone();
        let body = match mode {
            BarMode::Floating => {
                let key_bar = bar_key;
                let holder = div()
                    .id(SharedString::from(format!("msg-bar-float-{row_key}")))
                    .absolute()
                    .top(relative(1.0))
                    .when(align == Align::Right, |d| d.right_0())
                    .when(align == Align::Left, |d| d.left_0())
                    // The gap is part of the hover target, so moving down
                    // from the message onto the bar never drops the hover.
                    .pt(px(4.0))
                    .occlude()
                    .on_hover(cx.listener(move |this, hovered: &bool, _w, cx| {
                        this.set_bar_hover(&key_bar, *hovered, cx);
                    }))
                    .child(bar_strip(buttons));
                (body.child(ChatOverlay::new(holder)), None)
            }
            BarMode::InFlow => (body, Some(buttons)),
            BarMode::Hidden => (body, None),
        };
        let (body, in_flow) = body;
        let row = div()
            .w_full()
            .min_w_0()
            .flex()
            .when(align == Align::Right, |d| d.justify_end())
            .child(body);
        div()
            .id(SharedString::from(format!("msg-row-{row_key}")))
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .on_hover(cx.listener(move |this, hovered: &bool, _w, cx| {
                this.set_row_hover(&key_row, *hovered, cx);
            }))
            .child(row)
            .when_some(in_flow, |d, buttons| {
                d.child(
                    div()
                        .w_full()
                        .pt(px(BAR_GAP))
                        .flex()
                        .when(align == Align::Right, |d| d.justify_end())
                        .child(bar_strip(buttons)),
                )
            })
            .into_any_element()
    }

    /// A user message bubble (`bubble`, already built) with its bar.
    pub(super) fn wrap_user_message(
        &self,
        msg: &UserMessage,
        editing: bool,
        bubble: HoverDiv,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let row_key: SharedString = format!("u:{}", msg.id).into();
        let mode = if editing { BarMode::Hidden } else { self.bar_mode(&row_key, self.user_bar_in_flow(msg)) };
        let buttons = if mode == BarMode::Hidden { Vec::new() } else { self.user_bar_buttons(msg, cx) };
        self.with_action_bar(row_key, Align::Right, mode, bubble, buttons, cx)
    }

    /// An unread message you can still act on keeps its bar below it.
    fn user_bar_in_flow(&self, msg: &UserMessage) -> bool {
        self.can_manage_unread_message(msg) || self.is_own_unread_message(msg)
    }

    fn user_bar_buttons(&self, msg: &UserMessage, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let row_key: SharedString = format!("u:{}", msg.id).into();
        let can_send_now = self.can_manage_unread_message(msg) && msg.can_send_now();
        let is_own_unread = self.is_own_unread_message(msg);
        let sid = self.active_session_id.clone();
        let sub = self.active_subagent_id().map(str::to_string);
        let id = msg.id.clone();
        let text = msg.text.clone();
        let copied = self.is_copied(&row_key);
        let armed = self.is_retract_armed(&id);
        let weak_key = row_key.clone();
        {
            let mut out: Vec<AnyElement> = Vec::new();
            let key_copy = weak_key.clone();
            let text_copy = text.clone();
            out.push(
                bar_button(
                    SharedString::from(format!("msg-copy-{id}")),
                    if copied { Icon::Check } else { Icon::Copy },
                    if copied { Tone::Leaf } else { Tone::Default },
                )
                .tooltip(tooltip(if copied { "Copied" } else { "Copy" }, None))
                .on_click(cx.listener(move |this, _ev, _w, cx| {
                    // The check on the button says it was copied; no toast as well.
                    cx.write_to_clipboard(ClipboardItem::new_string(text_copy.clone()));
                    this.mark_copied(key_copy.clone(), cx);
                    cx.stop_propagation();
                }))
                .into_any_element(),
            );
            if let Some(sid) = sid.clone().filter(|_| is_own_unread) {
                let (sid_r, sub_r, id_r) = (sid.clone(), sub.clone(), id.clone());
                let retract = cx.listener(move |this, _ev: &ClickEvent, _w, cx| {
                    this.tap_retract(sid_r.clone(), sub_r.clone(), id_r.clone(), cx);
                    cx.stop_propagation();
                });
                out.push(if armed {
                    // Armed: says what the next click does, in the danger tone.
                    div()
                        .id(SharedString::from(format!("msg-retract-{id}")))
                        .flex_shrink_0()
                        .h(px(BAR_BUTTON))
                        .pl(px(7.0))
                        .pr(px(9.0))
                        .rounded_full()
                        .flex()
                        .items_center()
                        .gap(px(5.0))
                        .cursor_pointer()
                        .bg(pill_bg(colors::ACCENT_RED()))
                        .hover(|s| s.bg(tint(colors::ACCENT_RED(), 0.24)))
                        .active(|s| s.opacity(0.7))
                        .text_size(px(11.5))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(colors::ACCENT_RED())
                        .child(icon(Icon::Trash, BAR_GLYPH, colors::ACCENT_RED()))
                        .child("Click again to retract")
                        .on_click(retract)
                        .into_any_element()
                } else {
                    bar_button(SharedString::from(format!("msg-retract-{id}")), Icon::Trash, Tone::Danger)
                        .tooltip(tooltip("Retract", None))
                        .on_click(retract)
                        .into_any_element()
                });
                let (sid_e, sub_e, id_e, text_e) = (sid, sub.clone(), id.clone(), text.clone());
                out.push(
                    bar_button(SharedString::from(format!("msg-edit-{id}")), Icon::PencilSimple, Tone::Default)
                        .tooltip(tooltip("Edit", None))
                        .on_click(cx.listener(move |this, _ev, window, cx| {
                            this.clear_bar_hover();
                            this.begin_edit_unread_message(
                                sid_e.clone(),
                                sub_e.clone(),
                                id_e.clone(),
                                text_e.clone(),
                                window,
                                cx,
                            );
                            cx.stop_propagation();
                        }))
                        .into_any_element(),
                );
            }
            // The action the bar is about sits last, at the bubble's edge.
            if let Some(sid) = sid.clone().filter(|_| can_send_now) {
                let (sub_n, id_n) = (sub.clone(), id.clone());
                out.push(
                    bar_button(SharedString::from(format!("msg-send-now-{id}")), Icon::PaperPlaneRightFill, Tone::Leaf)
                        .tooltip(tooltip("Send now", None))
                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                            this.message_send_now(sid.clone(), sub_n.clone(), id_n.clone());
                            cx.stop_propagation();
                        }))
                        .into_any_element(),
                );
            }
            out
        }
    }

    /// The bar of a message (reply_groups.rs): shown while any of its rows
    /// or the bar is hovered, unless it is docked at the end of the chat.
    fn reply_bar_mode(&self, group: &ReplyGroup) -> BarMode {
        let st = &self.msg_actions;
        if st.latest.as_ref() == Some(&group.key) {
            BarMode::Hidden
        } else if st.hover_bar.as_ref() == Some(&group.key) || st.hover_row.as_ref().is_some_and(|k| group.rows.contains(k)) {
            BarMode::Floating
        } else {
            BarMode::Hidden
        }
    }

    /// A row of a message (`body`, already built) with the message's bar
    /// below its last row; a row that is in no message, as a reply on its own.
    fn reply_row_with_bar(&self, row_key: &SharedString, seg: &Seg, body: AnyElement, cx: &mut Context<Self>) -> AnyElement {
        let group = &seg.group;
        let mode = if seg.place.last { self.reply_bar_mode(group) } else { BarMode::Hidden };
        let buttons = if mode == BarMode::Hidden { Vec::new() } else { self.reply_bar_buttons(group, cx) };
        let body = div().relative().w_full().min_w_0().child(body);
        self.with_action_bar_of(row_key.clone(), group.key.clone(), Align::Left, mode, body, buttons, cx)
    }

    /// A reply row (`card`, already built): part of its message's card, and
    /// eased in only when it starts one (a reply joining a card just appears there).
    pub(super) fn reply_row(&self, key: &SharedString, seg: Option<&Seg>, card: AnyElement, cx: &mut Context<Self>) -> AnyElement {
        let Some(seg) = seg else { return self.enter_item(key, card) };
        let el = self.reply_row_with_bar(key, seg, card, cx);
        if seg.place.first {
            self.enter_item(key, el)
        } else {
            el
        }
    }

    /// A step row (a tool call, a picture, thinking, the waiting dots): inside
    /// its message's card when it has one, else on its own, eased in if `enter`.
    pub(super) fn reply_step_row(&self, key: &SharedString, seg: Option<&Seg>, el: AnyElement, enter: bool, cx: &mut Context<Self>) -> AnyElement {
        match seg {
            Some(seg) => {
                let el = self.reply_step(seg.place, el);
                self.reply_row_with_bar(key, seg, el, cx)
            }
            None if enter => self.enter_item(key, el),
            None => el,
        }
    }

    /// A message's bar: Copy gives all its replies; "Open in tab" is there
    /// when only one of them has a file (each opens from its own menu too).
    fn reply_bar_buttons(&self, group: &Rc<ReplyGroup>, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let key = group.key.clone();
        let copied = self.is_copied(&key);
        let mut out = vec![{
            let group_copy = group.clone();
            bar_button(
                SharedString::from(format!("sec-copy-{key}")),
                if copied { Icon::Check } else { Icon::Copy },
                if copied { Tone::Leaf } else { Tone::Default },
            )
            .tooltip(tooltip(if copied { "Copied" } else { "Copy" }, None))
            .on_click(cx.listener(move |this, _ev, _w, cx| {
                let text = this.reply_text(&group_copy);
                cx.write_to_clipboard(ClipboardItem::new_string(text));
                this.mark_copied(key.clone(), cx);
                cx.stop_propagation();
            }))
            .into_any_element()
        }];
        if let Some(path) = group.file.clone() {
            let is_pinned = self.section_doc(&path).is_some();
            out.push(
                div()
                    .id(SharedString::from(format!("sec-pin-{}", group.key)))
                    .flex_shrink_0()
                    .size(px(BAR_BUTTON))
                    .rounded_full()
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .active(|s| s.opacity(0.7))
                    .child(icon(
                        if is_pinned { Icon::PushPinFill } else { Icon::PushPin },
                        BAR_GLYPH,
                        if is_pinned { colors::ACCENT_AMBER() } else { colors::TEXT_SECONDARY() },
                    ))
                    .tooltip(tooltip(if is_pinned { "Close tab" } else { "Open in tab" }, None))
                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                        this.set_pinned(path.clone(), !is_pinned, cx);
                        cx.stop_propagation();
                        cx.notify();
                    }))
                    .into_any_element(),
            );
        }
        out
    }

    /// The latest message's bar, docked in the room the end of the chat
    /// keeps for it (`BAR_SLOT` of `row`'s bottom pad), or `None` when that
    /// message keeps its bar below it.
    pub(super) fn render_docked_bar(&self, row: &ConvRow, seg: Option<&Seg>, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (align, buttons) = match (row, seg) {
            (ConvRow::User(msg), _) if !self.user_bar_in_flow(msg) => (Align::Right, self.user_bar_buttons(msg, cx)),
            (ConvRow::Section(_), Some(seg)) => (Align::Left, self.reply_bar_buttons(&seg.group, cx)),
            _ => return None,
        };
        Some(
            div()
                .w_full()
                .pt(px(BAR_GAP))
                .flex()
                .when(align == Align::Right, |d| d.justify_end())
                .child(bar_strip(buttons))
                .into_any_element(),
        )
    }

    /// Delivery ticks for the time line of a user message: one muted tick
    /// while unread, two muted ticks while queued (the agent has it and reads
    /// it at its next step), two leaf ticks once read. Hover shows when, a click
    /// pins that open until the next click elsewhere.
    pub(super) fn delivery_ticks(&self, msg: &UserMessage, cx: &mut Context<Self>) -> AnyElement {
        let unread = msg.is_unread();
        let sent = clock_local(&msg.timestamp);
        let read = msg.read_at.as_deref().map(clock_local).filter(|s| !s.is_empty());
        let queued = msg.is_queued();
        let (primary, secondary) = if queued { queued_lines(&sent) } else { delivery_lines(unread, &sent, read.as_deref(), msg.no_follow_up) };
        let st = &self.msg_actions;
        let open = st.ticks_pinned.as_deref() == Some(msg.id.as_str()) || st.ticks_hover.as_deref() == Some(msg.id.as_str());
        let color = if unread || queued { colors::TEXT_MUTED() } else { tint(colors::ACCENT_LEAF(), 0.85) };
        let (id_hover, id_click, id_out) = (msg.id.clone(), msg.id.clone(), msg.id.clone());
        div()
            .relative()
            .flex()
            .items_center()
            .child(
                div()
                    .id(SharedString::from(format!("msg-ticks-{}", msg.id)))
                    .w(px(18.0))
                    .h(px(16.0))
                    .rounded(px(scale::RADIUS_SM))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .child(icon(if unread { Icon::Check } else { Icon::Checks }, 13.0, color))
                    .on_hover(cx.listener(move |this, hovered: &bool, _w, cx| {
                        let st = &mut this.msg_actions;
                        if *hovered {
                            st.ticks_hover = Some(id_hover.clone());
                        } else if st.ticks_hover.as_deref() == Some(id_hover.as_str()) {
                            st.ticks_hover = None;
                        }
                        cx.notify();
                    }))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                        let st = &mut this.msg_actions;
                        st.ticks_pinned = if st.ticks_pinned.as_deref() == Some(id_click.as_str()) {
                            None
                        } else {
                            Some(id_click.clone())
                        };
                        cx.stop_propagation();
                        cx.notify();
                    }))
                    .on_mouse_down_out(cx.listener(move |this, _ev, _w, cx| {
                        if this.msg_actions.ticks_pinned.as_deref() == Some(id_out.as_str()) {
                            this.msg_actions.ticks_pinned = None;
                            cx.notify();
                        }
                    })),
            )
            .when(open, |d| {
                d.child(
                    deferred(
                        div()
                            .absolute()
                            .bottom(px(22.0))
                            .left(px(-6.0))
                            .px(px(9.0))
                            .py(px(5.0))
                            .rounded(px(scale::RADIUS))
                            .bg(colors::BG_POPOVER())
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .shadow(float_shadow())
                            .flex()
                            .flex_col()
                            .gap(px(1.0))
                            .whitespace_nowrap()
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(primary),
                            )
                            .when_some(secondary, |d, s| {
                                d.child(div().text_size(px(10.5)).text_color(colors::TEXT_MUTED()).child(s))
                            }),
                    )
                    .with_priority(2),
                )
            })
            .into_any_element()
    }

    /// Run on… shows while the New session row is pointed at, and stays while its picker is open.
    pub(super) fn sync_run_on_button(&mut self, row_shown: bool) {
        // A row that went away while pointed at never says the pointer left.
        self.msg_actions.new_session_hover &= row_shown;
        let on = self.msg_actions.new_session_hover || self.run_on_ui.open;
        self.run_on_ui.button.set(on);
    }

    /// The first row of the sessions list: starts a new session. Same box
    /// as a session row (an invisible two-line stack sets the height).
    pub(super) fn render_new_session_row(&self, cx: &mut Context<Self>) -> AnyElement {
        let fg = if self.msg_actions.new_session_hover { colors::TEXT_SECONDARY() } else { colors::TEXT_MUTED() };
        let (run_on, fading) = self.run_on_ui.button.sample();
        if fading {
            self.motion_live.set(true);
        }
        div()
            .id("new-session-row")
            .relative()
            .w_full()
            .min_w_0()
            .px(px(10.0))
            .py(px(7.0))
            .rounded(px(scale::RADIUS))
            .cursor_pointer()
            .hover(|st| st.bg(colors::BG_HOVER()))
            // The row already says what it does; the tip adds only the key.
            .tooltip(tooltip("Ctrl+N", None))
            .on_click(cx.listener(|this, _ev, _w, cx| {
                this.create_session(cx);
                cx.notify();
            }))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(1.0))
                    .text_color(gpui::transparent_black())
                    .child(div().text_size(px(12.5)).child("\u{a0}"))
                    .child(div().text_size(px(10.5)).child("\u{a0}")),
            )
            // Glyph and label brighten together. Held as state: a hover style
            // can't recolour text, which is shaped before hover is known.
            .on_hover(cx.listener(|this, hovered: &bool, _w, cx| {
                this.msg_actions.new_session_hover = *hovered;
                cx.notify();
            }))
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .px(px(10.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(6.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .text_size(px(12.5))
                            .text_color(fg)
                            .child(icon(Icon::Plus, 13.0, fg))
                            .child("New session"),
                    )
                    .when(run_on > 0.0 && !self.linked_peers().is_empty(), |d| {
                        d.child(
                            div()
                                .id("new-session-run-on")
                                .opacity(run_on)
                                .px(px(6.0))
                                .py(px(2.0))
                                .rounded(px(scale::RADIUS_SM))
                                .bg(colors::BG_ELEVATED())
                                .border_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .hover(|s| {
                                    s.bg(colors::BG_ACTIVE())
                                        .border_color(colors::BORDER_STRONG())
                                        .text_color(colors::TEXT_PRIMARY())
                                })
                                .flex()
                                .items_center()
                                .gap(px(4.0))
                                .text_size(px(10.5))
                                .text_color(colors::TEXT_SECONDARY())
                                .tooltip(tooltip("Choose device & folder", None))
                                .on_mouse_down(MouseButton::Left, |_ev, _w, cx| {
                                    cx.stop_propagation();
                                })
                                .on_click(cx.listener(|this, _ev, window, cx| {
                                    cx.stop_propagation();
                                    this.open_run_on_picker(None, window, cx);
                                }))
                                .child(icon(Icon::Link, 10.0, colors::ACCENT_LEAF()))
                                .child("Run on…"),
                        )
                    }),
            )
            .into_any_element()
    }
}

/// The marker's tooltip and the popover's note for a message sent without follow-up.
pub(crate) const NO_FOLLOW_UP_LABEL: &str = "Sent without follow-up";

/// The popover's two lines: what happened last, then the step before it.
/// A message sent without follow-up says what it waits for, and keeps saying
/// how it was sent once read.
pub(crate) fn delivery_lines(unread: bool, sent: &str, read: Option<&str>, no_follow_up: bool) -> (String, Option<String>) {
    let sent = (!sent.is_empty()).then_some(sent);
    if no_follow_up {
        let how = Some(match sent {
            Some(s) => format!("{NO_FOLLOW_UP_LABEL} at {s}"),
            None => NO_FOLLOW_UP_LABEL.to_string(),
        });
        if unread {
            return ("Waiting for the next turn".into(), how);
        }
        return (read.or(sent).map_or_else(|| "Read".into(), |r| format!("Read {r}")), how);
    }
    if unread {
        ("Unread".into(), sent.map(|s| format!("Delivered {s}")))
    } else {
        match (read, sent) {
            (Some(r), Some(s)) => (format!("Read {r}"), Some(format!("Sent {s}"))),
            (Some(r), None) => (format!("Read {r}"), None),
            (None, Some(s)) => (format!("Read {s}"), None),
            (None, None) => ("Read".into(), None),
        }
    }
}

/// The popover's lines for a queued message (see `DeliveryState::Queued`).
pub(crate) fn queued_lines(sent: &str) -> (String, Option<String>) {
    let next = "The agent reads it at its next step";
    ("Queued".into(), Some(if sent.is_empty() { next.to_string() } else { format!("{next} · Sent {sent}") }))
}

/// Paints its child after the rest of the window, like `deferred`, but
/// keeps the content mask it was placed under: a bar floating below a
/// message draws over the next row yet stays inside the chat.
struct ChatOverlay {
    child: Option<AnyElement>,
}

impl ChatOverlay {
    fn new(child: impl IntoElement) -> Self {
        Self { child: Some(child.into_any_element()) }
    }
}

impl Element for ChatOverlay {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<gpui::ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        (self.child.as_mut().expect("laid out once").request_layout(window, cx), ())
    }

    fn prepaint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _request_layout: &mut (),
        window: &mut Window,
        _cx: &mut App,
    ) {
        if let Some(child) = self.child.take() {
            let mask: ContentMask<Pixels> = window.content_mask();
            // A bar that would hang below the chat's edge (its message is the
            // last thing in view) is lifted to sit just inside it.
            let overflow = (bounds.bottom() - mask.bounds.bottom()).max(px(0.));
            let offset = window.element_offset() - point(px(0.), overflow);
            window.defer_draw(child, offset, 1, Some(mask));
        }
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        _bounds: Bounds<Pixels>,
        _request_layout: &mut (),
        _prepaint: &mut (),
        _window: &mut Window,
        _cx: &mut App,
    ) {
    }
}

#[cfg(test)]
mod tests {
    use super::{delivery_lines, queued_lines};

    #[test]
    fn queued_popover_lines() {
        assert_eq!(queued_lines("10:18"), ("Queued".into(), Some("The agent reads it at its next step · Sent 10:18".into())));
        assert_eq!(queued_lines(""), ("Queued".into(), Some("The agent reads it at its next step".into())));
    }

    #[test]
    fn delivery_popover_lines() {
        assert_eq!(delivery_lines(true, "10:22", None, false), ("Unread".into(), Some("Delivered 10:22".into())));
        assert_eq!(delivery_lines(false, "10:18", Some("10:20"), false), ("Read 10:20".into(), Some("Sent 10:18".into())));
        // A message that started a turn was read when sent.
        assert_eq!(delivery_lines(false, "10:18", None, false), ("Read 10:18".into(), None));
        assert_eq!(delivery_lines(true, "", None, false), ("Unread".into(), None));
    }

    #[test]
    fn delivery_lines_for_messages_sent_without_follow_up() {
        assert_eq!(
            delivery_lines(true, "10:18", None, true),
            ("Waiting for the next turn".into(), Some("Sent without follow-up at 10:18".into()))
        );
        assert_eq!(
            delivery_lines(false, "10:18", Some("10:20"), true),
            ("Read 10:20".into(), Some("Sent without follow-up at 10:18".into()))
        );
        assert_eq!(delivery_lines(true, "", None, true), ("Waiting for the next turn".into(), Some("Sent without follow-up".into())));
    }
}
