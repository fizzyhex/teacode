//! Chat queue and steering tray above the composer, plus queue RPC helpers.

use super::*;
use crate::protocol::{AuthorKind, QueueMode, QueueState, QueuedMessage};

/// Payload of a queued message being dragged to reorder.
#[derive(Clone)]
pub(super) struct DraggedQueueItem {
    pub session_id: String,
    pub subagent_id: Option<String>,
    pub item_id: String,
    pub from_index: usize,
    pub preview: SharedString,
    pub mode: QueueMode,
}

/// Floating chip that follows the pointer while a queued message is dragged.
struct DraggedQueueItemView {
    preview: SharedString,
    mode: QueueMode,
    born: Instant,
    grab: Point<Pixels>,
}

const QCHIP_W: f32 = 240.0;
const QCHIP_H: f32 = 30.0;

impl Render for DraggedQueueItemView {
    fn render(&mut self, window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let t = (self.born.elapsed().as_secs_f32() / 0.16).min(1.0);
        let e = ease_out(t);
        if t < 1.0 {
            window.request_animation_frame();
        }
        let anchor = point(
            self.grab.x.clamp(px(18.0), px(QCHIP_W - 18.0)),
            px(QCHIP_H / 2.0 - 2.0 * (1.0 - e)),
        );
        let is_steer = self.mode == QueueMode::Steer;
        let chip = div()
            .h(px(QCHIP_H))
            .w(px(QCHIP_W))
            .px(px(10.0))
            .flex()
            .items_center()
            .gap(px(7.0))
            .rounded(px(7.0))
            .bg(colors::BG_POPOVER())
            .border_1()
            .border_color(tint(colors::ACCENT_LEAF(), 0.45 + 0.25 * (1.0 - e)))
            .shadow({
                let mut s = float_shadow();
                s.push(leaf_glow(0.14, 18.0, 0.0));
                s
            })
            .opacity(0.96)
            .text_size(px(12.0))
            .text_color(colors::TEXT_PRIMARY())
            .child(icon(
                if is_steer { Icon::ArrowBendDownRight } else { Icon::Stack },
                12.0,
                if is_steer { colors::ACCENT_AMBER() } else { colors::TEXT_MUTED() },
            ))
            .child(div().flex_1().min_w_0().truncate().child(self.preview.clone()));
        drag_anchored(self.grab, anchor, chip)
    }
}

/// Computes the target `queue.move` index when dropping an item originally at
/// `from_index` into insertion `slot` (`0..=len`). Returns `None` for a no-op.
pub(super) fn drop_slot_to_index(from_index: usize, slot: usize, len: usize) -> Option<usize> {
    if len <= 1 || slot == from_index || slot == from_index + 1 {
        return None;
    }
    let target = if slot > from_index { slot - 1 } else { slot };
    Some(target.min(len - 1))
}

/// Collapses multi-line queued text into a single display line.
pub(super) fn single_line_preview(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(160));
    let mut prev_ws = false;
    for ch in text.trim().chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    out
}

fn insertion_bar(top: bool) -> AnyElement {
    let base = div()
        .absolute()
        .left(px(6.0))
        .right(px(6.0))
        .h(px(2.0))
        .rounded_full()
        .bg(tint(colors::ACCENT_LEAF(), 0.9))
        .shadow(vec![leaf_glow(0.45, 8.0, 0.0)]);
    if top {
        base.top(px(-1.0)).into_any_element()
    } else {
        base.bottom(px(-1.0)).into_any_element()
    }
}

impl TeaCodeApp {
    /// Active queue for the currently viewed conversation (main chat or subagent tab).
    pub(super) fn active_queue(&self) -> Option<&QueueState> {
        let detail = self.active_detail()?;
        let sub = self.active_subagent_id();
        detail.queues.iter().find(|q| q.subagent_id.as_deref() == sub)
    }

    /// True if the active conversation is busy or has a non-empty/paused queue.
    pub(super) fn active_will_queue(&self) -> bool {
        if self.is_active_streaming() {
            return true;
        }
        self.active_queue()
            .is_some_and(|q| q.paused || !q.items.is_empty())
    }

    pub(super) fn upsert_queue(&mut self, session_id: &str, queue: QueueState) {
        if let Some(detail) = details_mut!(self).get_mut(session_id) {
            let sub = queue.subagent_id.clone();
            if queue.items.is_empty() && !queue.paused {
                detail.queues.retain(|q| q.subagent_id != sub);
            } else if let Some(existing) = detail.queues.iter_mut().find(|q| q.subagent_id == sub) {
                *existing = queue;
            } else {
                detail.queues.push(queue);
            }
        }
    }

    fn can_manage_queue_item(&self, item: &QueuedMessage) -> bool {
        let Some(p) = &self.principal else {
            return true;
        };
        if p.kind == AuthorKind::Owner {
            return true;
        }
        match p.level {
            Some(crate::protocol::AccessLevel::Drive) => true,
            Some(crate::protocol::AccessLevel::Chat) => item.author.id == p.id,
            _ => false,
        }
    }

    fn can_resume_queue(&self) -> bool {
        let Some(p) = &self.principal else {
            return true;
        };
        p.kind == AuthorKind::Owner || p.level == Some(crate::protocol::AccessLevel::Drive)
    }

    pub(super) fn queue_toggle_mode(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        item_id: String,
        current: QueueMode,
    ) {
        let mut params = json!({
            "sessionId": session_id,
            "itemId": item_id,
            "mode": current.toggled().as_str(),
        });
        if let Some(sub) = subagent_id {
            params["subagentId"] = json!(sub);
        }
        self.client.call("queue.update", "queue.update", params);
    }

    pub(super) fn queue_remove(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        item_id: String,
    ) {
        let mut params = json!({
            "sessionId": session_id,
            "itemId": item_id,
        });
        if let Some(sub) = subagent_id {
            params["subagentId"] = json!(sub);
        }
        self.client.call("queue.remove", "queue.remove", params);
    }

    pub(super) fn queue_move(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        item_id: String,
        index: usize,
    ) {
        let mut params = json!({
            "sessionId": session_id,
            "itemId": item_id,
            "index": index,
        });
        if let Some(sub) = subagent_id {
            params["subagentId"] = json!(sub);
        }
        self.client.call("queue.move", "queue.move", params);
    }

    pub(super) fn queue_edit(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        item_id: String,
        text: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.chat_input.update(cx, |i, cx| i.set_value(&text, cx));
        self.focus_composer(window, cx);
        self.queue_remove(session_id, subagent_id, item_id);
    }

    pub(super) fn queue_resume(&mut self, session_id: String, subagent_id: Option<String>) {
        let mut params = json!({ "sessionId": session_id });
        if let Some(sub) = subagent_id {
            params["subagentId"] = json!(sub);
        }
        self.client.call("queue.resume", "queue.resume", params);
    }

    /// Compact, subordinate stack of queued/steering messages rendered directly
    /// above the composer.
    pub(super) fn render_queue_tray(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let session_id = self.active_session_id.clone()?;
        let queue = self.active_queue()?;
        if queue.items.is_empty() && !queue.paused {
            return None;
        }
        let subagent_id = queue.subagent_id.clone();
        let paused = queue.paused;
        let can_resume = self.can_resume_queue();
        let total = queue.items.len();
        let dragged_from = self
            .queue_drag_item
            .as_deref()
            .and_then(|id| queue.items.iter().position(|it| it.id == id));
        let active_slot = self.queue_drop_slot.filter(|&slot| {
            dragged_from.is_none_or(|from| drop_slot_to_index(from, slot, total).is_some())
        });

        let rows: Vec<AnyElement> = queue
            .items
            .iter()
            .enumerate()
            .map(|(ix, item)| {
                let is_steer = item.mode == QueueMode::Steer;
                let preview = single_line_preview(&item.text);
                let display_text = if preview.is_empty() {
                    "(attachment)".to_string()
                } else {
                    preview
                };
                let guest_name = (item.author.kind == AuthorKind::Guest).then(|| item.author.name.clone());
                let extras = item.attachment_count + item.file_count;
                let editable = self.can_manage_queue_item(item);
                let lifted = self.queue_drag_item.as_deref() == Some(item.id.as_str());
                let show_top_bar = active_slot == Some(ix);
                let show_bottom_bar = ix + 1 == total && active_slot == Some(total);
                let row_group = SharedString::from(format!("qrow-g-{}", item.id));

                let sid_toggle = session_id.clone();
                let sub_toggle = subagent_id.clone();
                let id_toggle = item.id.clone();
                let mode_toggle = item.mode;

                let sid_edit = session_id.clone();
                let sub_edit = subagent_id.clone();
                let id_edit = item.id.clone();
                let text_edit = item.text.clone();

                let sid_rm = session_id.clone();
                let sub_rm = subagent_id.clone();
                let id_rm = item.id.clone();

                let sid_ctx = session_id.clone();
                let sub_ctx = subagent_id.clone();
                let id_ctx = item.id.clone();
                let text_ctx = item.text.clone();
                let mode_ctx = item.mode;

                let drag_payload = DraggedQueueItem {
                    session_id: session_id.clone(),
                    subagent_id: subagent_id.clone(),
                    item_id: item.id.clone(),
                    from_index: ix,
                    preview: SharedString::from(display_text.clone()),
                    mode: item.mode,
                };
                let weak_drag = cx.entity().downgrade();

                div()
                    .id(SharedString::from(format!("queue-item-{}", item.id)))
                    .group(row_group.clone())
                    .relative()
                    .w_full()
                    .min_w_0()
                    .h(px(28.0))
                    .px(px(6.0))
                    .rounded(px(6.0))
                    .flex()
                    .items_center()
                    .gap(px(7.0))
                    .when(lifted, |d| d.opacity(0.35))
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .when(editable && total > 1, |d| {
                        d.on_drag(drag_payload, move |drag: &DraggedQueueItem, grab, _window, cx: &mut App| {
                            let id = drag.item_id.clone();
                            let _ = weak_drag.update(cx, |this, cx| {
                                this.queue_drag_item = Some(id);
                                cx.notify();
                            });
                            cx.new(|_| DraggedQueueItemView {
                                preview: drag.preview.clone(),
                                mode: drag.mode,
                                born: Instant::now(),
                                grab,
                            })
                        })
                    })
                    .on_drag_move::<DraggedQueueItem>(cx.listener(move |this, ev: &DragMoveEvent<DraggedQueueItem>, _w, cx| {
                        if !ev.bounds.contains(&ev.event.position) {
                            return;
                        }
                        let mid = ev.bounds.top() + ev.bounds.size.height * 0.5;
                        let slot = if ev.event.position.y < mid { ix } else { ix + 1 };
                        if this.queue_drop_slot != Some(slot) {
                            this.queue_drop_slot = Some(slot);
                            cx.notify();
                        }
                    }))
                    .on_drop::<DraggedQueueItem>(cx.listener(move |this, drag: &DraggedQueueItem, _w, cx| {
                        let slot = this.queue_drop_slot.take().unwrap_or(ix);
                        this.queue_drag_item = None;
                        if let Some(target) = drop_slot_to_index(drag.from_index, slot, total) {
                            this.queue_move(
                                drag.session_id.clone(),
                                drag.subagent_id.clone(),
                                drag.item_id.clone(),
                                target,
                            );
                        }
                        cx.notify();
                    }))
                    .when(editable, |d| {
                        d.on_mouse_down(
                            MouseButton::Right,
                            cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                                let switch_label = if mode_ctx == QueueMode::Steer {
                                    "Switch to queue"
                                } else {
                                    "Switch to steer"
                                };
                                let switch_icon = if mode_ctx == QueueMode::Steer {
                                    Icon::Stack
                                } else {
                                    Icon::ArrowBendDownRight
                                };
                                let entries = vec![
                                    icon_item(
                                        switch_icon,
                                        switch_label,
                                        None,
                                        MenuAction::QueueToggleMode {
                                            session_id: sid_ctx.clone(),
                                            subagent_id: sub_ctx.clone(),
                                            item_id: id_ctx.clone(),
                                            mode: mode_ctx,
                                        },
                                    ),
                                    icon_item(
                                        Icon::PencilSimple,
                                        "Edit",
                                        None,
                                        MenuAction::QueueEdit {
                                            session_id: sid_ctx.clone(),
                                            subagent_id: sub_ctx.clone(),
                                            item_id: id_ctx.clone(),
                                            text: text_ctx.clone(),
                                        },
                                    ),
                                    MenuEntry::Separator,
                                    disabled_if(
                                        icon_item(
                                            Icon::CaretUp,
                                            "Move up",
                                            None,
                                            MenuAction::QueueMove {
                                                session_id: sid_ctx.clone(),
                                                subagent_id: sub_ctx.clone(),
                                                item_id: id_ctx.clone(),
                                                index: ix.saturating_sub(1),
                                            },
                                        ),
                                        ix == 0,
                                    ),
                                    disabled_if(
                                        icon_item(
                                            Icon::CaretDown,
                                            "Move down",
                                            None,
                                            MenuAction::QueueMove {
                                                session_id: sid_ctx.clone(),
                                                subagent_id: sub_ctx.clone(),
                                                item_id: id_ctx.clone(),
                                                index: (ix + 1).min(total.saturating_sub(1)),
                                            },
                                        ),
                                        ix + 1 >= total,
                                    ),
                                    MenuEntry::Separator,
                                    MenuEntry::Item {
                                        icon: Some(Icon::X),
                                        label: "Remove".into(),
                                        hint: None,
                                        action: MenuAction::QueueRemove {
                                            session_id: sid_ctx.clone(),
                                            subagent_id: sub_ctx.clone(),
                                            item_id: id_ctx.clone(),
                                        },
                                        disabled: false,
                                        danger: true,
                                    },
                                ];
                                this.open_menu(ev.position, entries, None, cx);
                                cx.stop_propagation();
                            }),
                        )
                    })
                    .when(show_top_bar, |d| d.child(insertion_bar(true)))
                    .when(show_bottom_bar, |d| d.child(insertion_bar(false)))
                    .child(
                        div()
                            .id(SharedString::from(format!("q-glyph-{}", item.id)))
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .tooltip(tooltip(
                                if is_steer { "Steers the current turn" } else { "Queued for next turn" },
                                None,
                            ))
                            .child(icon(
                                if is_steer { Icon::ArrowBendDownRight } else { Icon::Stack },
                                12.0,
                                if is_steer { colors::ACCENT_AMBER() } else { colors::TEXT_MUTED() },
                            )),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(12.0))
                            .text_color(colors::TEXT_SECONDARY())
                            .child(display_text),
                    )
                    .when(extras > 0, |d| {
                        d.child(
                            div()
                                .flex_shrink_0()
                                .flex()
                                .items_center()
                                .gap(px(3.0))
                                .text_size(px(11.0))
                                .text_color(colors::TEXT_MUTED())
                                .child(icon(Icon::Paperclip, 11.0, colors::TEXT_MUTED()))
                                .child(extras.to_string()),
                        )
                    })
                    .when_some(guest_name, |d, name| {
                        d.child(
                            div()
                                .flex_shrink_0()
                                .text_size(px(11.0))
                                .text_color(colors::TEXT_MUTED())
                                .child(name),
                        )
                    })
                    .when(editable, |d| {
                        d.child(
                            div()
                                .flex_shrink_0()
                                .flex()
                                .items_center()
                                .gap(px(2.0))
                                .opacity(0.0)
                                .group_hover(row_group, |s| s.opacity(1.0))
                                .child(
                                    div()
                                        .id(SharedString::from(format!("q-mode-{}", item.id)))
                                        .size(px(22.0))
                                        .rounded(px(4.0))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .cursor_pointer()
                                        .hover(|s| s.bg(colors::BG_ACTIVE()))
                                        .tooltip(tooltip(
                                            if is_steer { "Switch to queue" } else { "Switch to steer" },
                                            None,
                                        ))
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            this.queue_toggle_mode(
                                                sid_toggle.clone(),
                                                sub_toggle.clone(),
                                                id_toggle.clone(),
                                                mode_toggle,
                                            );
                                            cx.stop_propagation();
                                        }))
                                        .child(icon(
                                            if is_steer { Icon::Stack } else { Icon::ArrowBendDownRight },
                                            11.5,
                                            if is_steer { colors::TEXT_SECONDARY() } else { colors::ACCENT_AMBER() },
                                        )),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("q-edit-{}", item.id)))
                                        .size(px(22.0))
                                        .rounded(px(4.0))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .cursor_pointer()
                                        .hover(|s| s.bg(colors::BG_ACTIVE()))
                                        .tooltip(tooltip("Edit", None))
                                        .on_click(cx.listener(move |this, _ev, window, cx| {
                                            this.queue_edit(
                                                sid_edit.clone(),
                                                sub_edit.clone(),
                                                id_edit.clone(),
                                                text_edit.clone(),
                                                window,
                                                cx,
                                            );
                                            cx.stop_propagation();
                                        }))
                                        .child(icon(Icon::PencilSimple, 11.5, colors::TEXT_SECONDARY())),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("q-rm-{}", item.id)))
                                        .size(px(22.0))
                                        .rounded(px(4.0))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .cursor_pointer()
                                        .hover(|s| s.bg(colors::BG_ACTIVE()))
                                        .tooltip(tooltip("Remove", None))
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            this.queue_remove(
                                                sid_rm.clone(),
                                                sub_rm.clone(),
                                                id_rm.clone(),
                                            );
                                            cx.stop_propagation();
                                        }))
                                        .child(icon(Icon::X, 11.5, colors::TEXT_MUTED())),
                                ),
                        )
                    })
                    .into_any_element()
            })
            .collect();

        let sid_resume = session_id.clone();
        let sub_resume = subagent_id.clone();

        Some(
            div()
                .w_full()
                .max_w(px(CHAT_MAX_W + 40.))
                .min_w_0()
                .px(px(6.0))
                .py(px(5.0))
                .rounded(px(10.0))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(if paused {
                    tint(colors::ACCENT_AMBER(), 0.32)
                } else {
                    colors::BORDER_SUBTLE()
                })
                .flex()
                .flex_col()
                .gap(px(2.0))
                .when(paused, |d| {
                    d.child(
                        div()
                            .w_full()
                            .px(px(6.0))
                            .py(px(3.0))
                            .flex()
                            .items_center()
                            .gap(px(7.0))
                            .child(icon(Icon::Pause, 12.0, colors::ACCENT_AMBER()))
                            .child(
                                div()
                                    .flex_1()
                                    .text_size(px(11.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::TEXT_SECONDARY())
                                    .child(if total == 0 {
                                        "Queue paused".to_string()
                                    } else {
                                        format!("Queue paused · {total}")
                                    }),
                            )
                            .when(can_resume, |d| {
                                d.child(
                                    div()
                                        .id("queue-resume-btn")
                                        .px(px(8.0))
                                        .py(px(2.5))
                                        .rounded(px(5.0))
                                        .bg(tint(colors::ACCENT_LEAF(), 0.14))
                                        .border_1()
                                        .border_color(tint(colors::ACCENT_LEAF(), 0.35))
                                        .text_size(px(11.0))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(colors::ACCENT_LEAF())
                                        .cursor_pointer()
                                        .hover(|s| s.bg(tint(colors::ACCENT_LEAF(), 0.24)))
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            this.queue_resume(sid_resume.clone(), sub_resume.clone());
                                            cx.stop_propagation();
                                        }))
                                        .child("Resume"),
                                )
                            }),
                    )
                })
                .children(rows)
                .into_any_element(),
        )
    }

    /// Calm, persistent sign-in error bar shown above the composer while auth fails.
    pub(super) fn render_auth_banner(&self) -> Option<AnyElement> {
        let hint = self.auth_error.as_ref()?;
        Some(
            div()
                .w_full()
                .max_w(px(CHAT_MAX_W + 40.))
                .min_w_0()
                .px(px(12.0))
                .py(px(8.0))
                .rounded(px(10.0))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(tint(colors::ACCENT_RED(), 0.32))
                .flex()
                .items_center()
                .gap(px(9.0))
                .child(icon(Icon::Warning, 14.0, colors::ACCENT_RED()))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .child(
                            div()
                                .text_size(px(12.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(colors::TEXT_PRIMARY())
                                .child("Can't sign in to the daemon"),
                        )
                        .child(
                            div()
                                .text_size(px(12.0))
                                .text_color(colors::TEXT_MUTED())
                                .child("·"),
                        )
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_size(px(12.0))
                                .text_color(colors::TEXT_SECONDARY())
                                .child(hint.clone()),
                        ),
                )
                .child(
                    div()
                        .flex_shrink_0()
                        .text_size(px(11.0))
                        .text_color(colors::TEXT_MUTED())
                        .child("Retrying"),
                )
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drop_slot_maps_to_queue_move_index() {
        // 3 items: [0, 1, 2]
        assert_eq!(drop_slot_to_index(0, 0, 3), None);
        assert_eq!(drop_slot_to_index(0, 1, 3), None);
        assert_eq!(drop_slot_to_index(0, 2, 3), Some(1));
        assert_eq!(drop_slot_to_index(0, 3, 3), Some(2));
        assert_eq!(drop_slot_to_index(2, 0, 3), Some(0));
        assert_eq!(drop_slot_to_index(2, 1, 3), Some(1));
        assert_eq!(drop_slot_to_index(2, 2, 3), None);
        assert_eq!(drop_slot_to_index(2, 3, 3), None);
    }
}
