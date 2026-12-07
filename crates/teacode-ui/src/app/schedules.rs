//! Scheduled messages tray above the composer, schedule trigger popover,
//! and schedule / unread-message RPC helpers.

use std::time::{SystemTime, UNIX_EPOCH};

use super::*;
use crate::protocol::{
    AccessLevel, AuthorKind, ScheduleItemState, ScheduleState, ScheduleTrigger,
    ScheduledMessage, UserMessage,
};
use crate::util::{parse_rfc3339, unique_aliases};

/// Payload of a `turnEnd` scheduled message being dragged to reorder.
#[derive(Clone)]
pub(super) struct DraggedScheduleItem {
    pub session_id: String,
    pub subagent_id: Option<String>,
    pub item_id: String,
    pub from_index: usize,
    pub preview: SharedString,
}

/// Floating chip that follows the pointer while a scheduled message is dragged.
struct DraggedScheduleItemView {
    preview: SharedString,
    born: Instant,
    grab: Point<Pixels>,
}

const SCHIP_W: f32 = 240.0;
const SCHIP_H: f32 = 30.0;

impl Render for DraggedScheduleItemView {
    fn render(&mut self, window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let t = (self.born.elapsed().as_secs_f32() / 0.16).min(1.0);
        let e = ease_out(t);
        if t < 1.0 {
            window.request_animation_frame();
        }
        let anchor = point(
            self.grab.x.clamp(px(18.0), px(SCHIP_W - 18.0)),
            px(SCHIP_H / 2.0 - 2.0 * (1.0 - e)),
        );
        let chip = div()
            .h(px(SCHIP_H))
            .w(px(SCHIP_W))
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
            .child(icon(Icon::Stack, 12.0, colors::TEXT_MUTED()))
            .child(div().flex_1().min_w_0().truncate().child(self.preview.clone()));
        drag_anchored(self.grab, anchor, chip)
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(super) enum SchedulePopoverMode {
    Create,
    Edit {
        session_id: String,
        subagent_id: Option<String>,
        item_id: String,
        missed: bool,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ScheduleTriggerKind {
    TurnEnd,
    Delay,
    At,
    UsageReset,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum DelayUnit {
    Minutes,
    Hours,
}

#[derive(Clone)]
pub(super) struct SchedulePopover {
    pub opened_at: Instant,
    pub anchor: Point<Pixels>,
    pub mode: SchedulePopoverMode,
    pub kind: ScheduleTriggerKind,
    pub delay_unit: DelayUnit,
    pub usage_agent: Option<String>,
}

#[derive(Clone)]
pub(super) struct EditingScheduleItem {
    pub session_id: String,
    pub subagent_id: Option<String>,
    pub item_id: String,
}

#[derive(Clone)]
pub(super) struct EditingMessage {
    pub session_id: String,
    pub subagent_id: Option<String>,
    pub message_id: String,
}

/// Computes the target `schedule.move` index when dropping a `turnEnd` item originally at
/// `from_index` into insertion `slot` (`0..=len`). Returns `None` for a no-op.
pub(super) fn drop_slot_to_index(from_index: usize, slot: usize, len: usize) -> Option<usize> {
    if len <= 1 || slot == from_index || slot == from_index + 1 {
        return None;
    }
    let target = if slot > from_index { slot - 1 } else { slot };
    Some(target.min(len - 1))
}

/// Collapses multi-line scheduled text into a single display line.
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

pub(super) fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Converts unix seconds to `(year, month 1..=12, day 1..=31, hour 0..=23, min 0..=59, weekday 0=Sun..6=Sat)` in UTC.
fn civil_from_unix(unix_secs: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = unix_secs.div_euclid(86_400);
    let rem = unix_secs.rem_euclid(86_400);
    let hour = (rem / 3600) as u32;
    let min = ((rem % 3600) / 60) as u32;
    let weekday = (days + 4).rem_euclid(7) as u32;

    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32, hour, min, weekday)
}

pub(super) fn format_unix_rfc3339(unix_secs: i64) -> String {
    let (y, mo, d, h, mi, _) = civil_from_unix(unix_secs);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:00Z")
}

pub(super) fn format_unix_at_input(unix_secs: i64) -> String {
    let (y, mo, d, h, mi, _) = civil_from_unix(unix_secs);
    format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}")
}

/// Default future time for the "At…" field: +1 hour, rounded up to the next 5-minute mark.
pub(super) fn default_at_input(now_secs: i64) -> String {
    let target = ((now_secs + 3600 + 299) / 300) * 300;
    format_unix_at_input(target)
}

/// Parses user input for the "At…" field (`YYYY-MM-DD HH:MM`, `HH:MM`, or RFC3339) into RFC3339 UTC.
pub(super) fn parse_at_input(raw: &str, now_secs: i64) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if s.contains('T') {
        let ts = parse_rfc3339(s)?;
        return Some(format_unix_rfc3339(ts));
    }
    // `HH:MM` -> today (or tomorrow if already passed) in UTC.
    if s.len() == 5 && s.as_bytes().get(2) == Some(&b':') {
        let h: u32 = s.get(0..2)?.parse().ok()?;
        let mi: u32 = s.get(3..5)?.parse().ok()?;
        if h > 23 || mi > 59 {
            return None;
        }
        let (y, mo, d, _, _, _) = civil_from_unix(now_secs);
        let iso = format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:00Z");
        let ts = parse_rfc3339(&iso)?;
        let ts = if ts <= now_secs { ts + 86_400 } else { ts };
        return Some(format_unix_rfc3339(ts));
    }
    // `YYYY-MM-DD HH:MM`
    let parts: Vec<&str> = s.split_whitespace().collect();
    if parts.len() == 2 {
        let date = parts[0];
        let time = parts[1];
        if date.len() == 10 && time.len() == 5 {
            let y: i64 = date.get(0..4)?.parse().ok()?;
            let mo: u32 = date.get(5..7)?.parse().ok()?;
            let d: u32 = date.get(8..10)?.parse().ok()?;
            let h: u32 = time.get(0..2)?.parse().ok()?;
            let mi: u32 = time.get(3..5)?.parse().ok()?;
            if date.as_bytes().get(4) != Some(&b'-')
                || date.as_bytes().get(7) != Some(&b'-')
                || time.as_bytes().get(2) != Some(&b':')
                || !(1..=12).contains(&mo)
                || !(1..=31).contains(&d)
                || h > 23
                || mi > 59
            {
                return None;
            }
            let iso = format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:00Z");
            let ts = parse_rfc3339(&iso)?;
            return Some(format_unix_rfc3339(ts));
        }
    }
    None
}

/// Formats a compact trigger chip label such as `"After this turn"`, `"In 25 min"`,
/// `"Tue 09:00"`, or `"When usage resets"`.
pub(super) fn format_trigger_chip(
    trigger: &ScheduleTrigger,
    fire_at: Option<&str>,
    now_secs: i64,
) -> String {
    match trigger {
        ScheduleTrigger::TurnEnd => "After this turn".to_string(),
        ScheduleTrigger::Delay { minutes } => {
            if let Some(ts) = fire_at.and_then(parse_rfc3339) {
                let rem = ts - now_secs;
                if rem <= 60 {
                    return "In <1 min".to_string();
                }
                let rem_min = (rem + 30) / 60;
                return format_minutes_delay(rem_min as u32);
            }
            format_minutes_delay(*minutes)
        }
        ScheduleTrigger::At { at } => {
            let iso = fire_at.unwrap_or(at.as_str());
            if let Some(ts) = parse_rfc3339(iso) {
                let (_, _, _, h, mi, wd) = civil_from_unix(ts);
                const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
                let day = DAYS[wd as usize];
                format!("{day} {h:02}:{mi:02}")
            } else {
                iso.to_string()
            }
        }
        ScheduleTrigger::UsageReset { agent } => match agent.as_deref() {
            Some(a) if !a.is_empty() => format!("When {a} resets"),
            _ => "When usage resets".to_string(),
        },
    }
}

fn format_minutes_delay(minutes: u32) -> String {
    if minutes < 60 {
        format!("In {minutes} min")
    } else if minutes % 60 == 0 {
        format!("In {} hr", minutes / 60)
    } else {
        format!("In {}h {}m", minutes / 60, minutes % 60)
    }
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
    /// Active schedule state for the currently viewed conversation (main chat or subagent tab).
    pub(super) fn active_schedule(&self) -> Option<&ScheduleState> {
        let detail = self.active_detail()?;
        let sub = self.active_subagent_id();
        detail.schedules.iter().find(|s| s.subagent_id.as_deref() == sub)
    }

    pub(super) fn upsert_schedule(&mut self, session_id: &str, schedule: ScheduleState) {
        if let Some(detail) = details_mut!(self).get_mut(session_id) {
            let sub = schedule.subagent_id.clone();
            if schedule.items.is_empty() && !schedule.paused {
                detail.schedules.retain(|s| s.subagent_id != sub);
            } else if let Some(existing) = detail.schedules.iter_mut().find(|s| s.subagent_id == sub) {
                *existing = schedule;
            } else {
                detail.schedules.push(schedule);
            }
        }
        // Clear inline schedule edit if that item disappeared.
        if let Some(ed) = &self.editing_schedule_item {
            if ed.session_id == session_id {
                let still_exists = self
                    .session_details
                    .get(session_id)
                    .and_then(|d| d.schedules.iter().find(|s| s.subagent_id == ed.subagent_id))
                    .is_some_and(|s| s.items.iter().any(|it| it.id == ed.item_id));
                if !still_exists {
                    self.editing_schedule_item = None;
                }
            }
        }
    }

    pub(super) fn upsert_or_retract_message(
        &mut self,
        session_id: &str,
        subagent_id: Option<&str>,
        message_id: &str,
        message: Option<UserMessage>,
    ) {
        let should_clear_edit = match &message {
            None => true,
            Some(m) => !m.is_unread(),
        };
        if should_clear_edit {
            if let Some(ed) = &self.editing_message {
                if ed.session_id == session_id
                    && ed.subagent_id.as_deref() == subagent_id
                    && ed.message_id == message_id
                {
                    self.editing_message = None;
                }
            }
        }
        if let Some(detail) = details_mut!(self).get_mut(session_id) {
            let messages = match subagent_id {
                Some(sub_id) => match detail.subagents.iter_mut().find(|s| s.id == sub_id) {
                    Some(sub) => &mut sub.messages,
                    None => return,
                },
                None => &mut detail.messages,
            };
            match message {
                Some(updated) => {
                    if let Some(existing) = messages.iter_mut().find(|m| m.id == message_id) {
                        *existing = updated;
                    } else {
                        messages.push(updated);
                    }
                }
                None => {
                    messages.retain(|m| m.id != message_id);
                }
            }
        }
    }

    pub(super) fn can_manage_schedule_item(&self, item: &ScheduledMessage) -> bool {
        let Some(p) = &self.principal else {
            return true;
        };
        if p.kind == AuthorKind::Owner {
            return true;
        }
        match p.level {
            Some(AccessLevel::Drive) => true,
            Some(AccessLevel::Chat) => item.author.id == p.id,
            _ => false,
        }
    }

    pub(super) fn can_edit_schedule_text(&self, item: &ScheduledMessage) -> bool {
        let Some(p) = &self.principal else {
            return item.author.kind == AuthorKind::Owner;
        };
        if p.kind == AuthorKind::Owner {
            return item.author.kind == AuthorKind::Owner;
        }
        matches!(p.level, Some(AccessLevel::Chat | AccessLevel::Drive)) && item.author.id == p.id
    }

    pub(super) fn can_resume_schedule(&self) -> bool {
        let Some(p) = &self.principal else {
            return true;
        };
        p.kind == AuthorKind::Owner || p.level == Some(AccessLevel::Drive)
    }

    pub(super) fn can_manage_unread_message(&self, msg: &UserMessage) -> bool {
        if !msg.is_unread() {
            return false;
        }
        let Some(p) = &self.principal else {
            return true;
        };
        if p.kind == AuthorKind::Owner {
            return true;
        }
        match p.level {
            Some(AccessLevel::Drive) => true,
            Some(AccessLevel::Chat) => msg.author.as_ref().is_some_and(|a| a.id == p.id),
            _ => false,
        }
    }

    pub(super) fn is_own_unread_message(&self, msg: &UserMessage) -> bool {
        if !msg.is_unread() {
            return false;
        }
        let Some(p) = &self.principal else {
            return msg.author.as_ref().is_none_or(|a| a.kind == AuthorKind::Owner);
        };
        match &msg.author {
            Some(a) => a.id == p.id,
            None => p.kind == AuthorKind::Owner,
        }
    }

    // ---- Message RPC helpers (unread steers) --------------------------------

    pub(super) fn message_send_now(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        message_id: String,
    ) {
        let mut params = json!({
            "sessionId": session_id,
            "messageId": message_id,
        });
        if let Some(sub) = subagent_id {
            params["subagentId"] = json!(sub);
        }
        self.client.call("message.sendNow", "message.sendNow", params);
    }

    pub(super) fn message_edit(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        message_id: String,
        text: String,
    ) {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return;
        }
        let mut params = json!({
            "sessionId": session_id,
            "messageId": message_id,
            "text": trimmed,
        });
        if let Some(sub) = subagent_id {
            params["subagentId"] = json!(sub);
        }
        self.client.call("message.edit", "message.edit", params);
    }

    pub(super) fn message_retract(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        message_id: String,
    ) {
        let mut params = json!({
            "sessionId": session_id,
            "messageId": message_id,
        });
        if let Some(sub) = subagent_id {
            params["subagentId"] = json!(sub);
        }
        self.client.call("message.retract", "message.retract", params);
    }

    pub(super) fn begin_edit_unread_message(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        message_id: String,
        text: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.editing_message = Some(EditingMessage { session_id, subagent_id, message_id });
        self.message_edit_input.update(cx, |i, cx| i.set_value(&text, cx));
        let h = self.message_edit_input.read(cx).focus_handle.clone();
        h.focus(window, cx);
        cx.notify();
    }

    pub(super) fn commit_edit_unread_message(&mut self, cx: &mut Context<Self>) {
        let Some(ed) = self.editing_message.take() else {
            return;
        };
        let text = self.message_edit_input.read(cx).value().trim().to_string();
        if !text.is_empty() {
            self.message_edit(ed.session_id, ed.subagent_id, ed.message_id, text);
        }
        cx.notify();
    }

    pub(super) fn cancel_edit_unread_message(&mut self, cx: &mut Context<Self>) {
        if self.editing_message.take().is_some() {
            cx.notify();
        }
    }

    // ---- Schedule RPC helpers -----------------------------------------------

    pub(super) fn schedule_send_now(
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
        self.client.call("schedule.sendNow", "schedule.sendNow", params);
    }

    pub(super) fn schedule_remove(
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
        self.client.call("schedule.remove", "schedule.remove", params);
    }

    pub(super) fn schedule_move(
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
        self.client.call("schedule.move", "schedule.move", params);
    }

    pub(super) fn schedule_update_trigger(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        item_id: String,
        trigger: ScheduleTrigger,
    ) {
        let mut params = json!({
            "sessionId": session_id,
            "itemId": item_id,
            "trigger": trigger,
        });
        if let Some(sub) = subagent_id {
            params["subagentId"] = json!(sub);
        }
        self.client.call("schedule.update", "schedule.update", params);
    }

    pub(super) fn schedule_update_text(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        item_id: String,
        text: String,
    ) {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return;
        }
        let mut params = json!({
            "sessionId": session_id,
            "itemId": item_id,
            "text": trimmed,
        });
        if let Some(sub) = subagent_id {
            params["subagentId"] = json!(sub);
        }
        self.client.call("schedule.update", "schedule.update", params);
    }

    pub(super) fn schedule_resume(&mut self, session_id: String, subagent_id: Option<String>) {
        let mut params = json!({ "sessionId": session_id });
        if let Some(sub) = subagent_id {
            params["subagentId"] = json!(sub);
        }
        self.client.call("schedule.resume", "schedule.resume", params);
    }

    pub(super) fn begin_edit_schedule_text(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        item_id: String,
        text: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.editing_schedule_item = Some(EditingScheduleItem { session_id, subagent_id, item_id });
        self.schedule_edit_input.update(cx, |i, cx| i.set_value(&text, cx));
        let h = self.schedule_edit_input.read(cx).focus_handle.clone();
        h.focus(window, cx);
        cx.notify();
    }

    pub(super) fn commit_edit_schedule_text(&mut self, cx: &mut Context<Self>) {
        let Some(ed) = self.editing_schedule_item.take() else {
            return;
        };
        let text = self.schedule_edit_input.read(cx).value().trim().to_string();
        if !text.is_empty() {
            self.schedule_update_text(ed.session_id, ed.subagent_id, ed.item_id, text);
        }
        cx.notify();
    }

    pub(super) fn cancel_edit_schedule_text(&mut self, cx: &mut Context<Self>) {
        if self.editing_schedule_item.take().is_some() {
            cx.notify();
        }
    }

    // ---- Schedule popover ---------------------------------------------------

    fn default_active_agent_alias(&self) -> Option<String> {
        if let Some(detail) = self.active_detail() {
            if let Some(m) = detail.active_agents.first() {
                return Some(m.agent.clone());
            }
        }
        self.models.iter().find(|m| !m.placeholder).map(|m| m.agent_alias.clone())
    }

    fn usage_reset_hint_for(&self, agent: Option<&str>) -> Option<String> {
        let target = agent
            .map(str::to_string)
            .or_else(|| self.default_active_agent_alias())?;
        let model = self
            .models
            .iter()
            .find(|m| m.agent_alias.eq_ignore_ascii_case(&target))?;
        let resets_at = model
            .usage_limits
            .as_ref()
            .and_then(|ls| ls.iter().find_map(|l| l.resets_at.as_deref()))?;
        let ts = parse_rfc3339(resets_at)?;
        let (_, _, _, h, mi, wd) = civil_from_unix(ts);
        const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
        Some(format!("Resets {} {h:02}:{mi:02} UTC", DAYS[wd as usize]))
    }

    pub(super) fn open_schedule_popover_for_draft(
        &mut self,
        anchor: Option<Point<Pixels>>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let now = now_unix_secs();
        self.schedule_delay_input.update(cx, |i, cx| i.set_value("15", cx));
        self.schedule_at_input
            .update(cx, |i, cx| i.set_value(&default_at_input(now), cx));
        let anchor = anchor.unwrap_or_else(|| point(px(300.0), px(720.0)));
        self.schedule_popover = Some(SchedulePopover {
            opened_at: Instant::now(),
            anchor,
            mode: SchedulePopoverMode::Create,
            kind: ScheduleTriggerKind::TurnEnd,
            delay_unit: DelayUnit::Minutes,
            usage_agent: self.default_active_agent_alias(),
        });
        self.picker = None;
        self.macro_picker = None;
        self.command_picker = None;
        cx.notify();
    }

    pub(super) fn open_schedule_popover_for_edit(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        item: &ScheduledMessage,
        anchor: Point<Pixels>,
        cx: &mut Context<Self>,
    ) {
        let now = now_unix_secs();
        let (kind, delay_val, delay_unit, at_val, usage_agent) = match &item.trigger {
            ScheduleTrigger::TurnEnd => (
                ScheduleTriggerKind::TurnEnd,
                "15".to_string(),
                DelayUnit::Minutes,
                default_at_input(now),
                self.default_active_agent_alias(),
            ),
            ScheduleTrigger::Delay { minutes } => {
                let (val, unit) = if *minutes >= 60 && *minutes % 60 == 0 {
                    ((minutes / 60).to_string(), DelayUnit::Hours)
                } else {
                    (minutes.to_string(), DelayUnit::Minutes)
                };
                (
                    ScheduleTriggerKind::Delay,
                    val,
                    unit,
                    default_at_input(now),
                    self.default_active_agent_alias(),
                )
            }
            ScheduleTrigger::At { at } => {
                let formatted = parse_rfc3339(at)
                    .filter(|&ts| ts > now)
                    .map(format_unix_at_input)
                    .unwrap_or_else(|| default_at_input(now));
                (
                    ScheduleTriggerKind::At,
                    "15".to_string(),
                    DelayUnit::Minutes,
                    formatted,
                    self.default_active_agent_alias(),
                )
            }
            ScheduleTrigger::UsageReset { agent } => (
                ScheduleTriggerKind::UsageReset,
                "15".to_string(),
                DelayUnit::Minutes,
                default_at_input(now),
                agent.clone().or_else(|| self.default_active_agent_alias()),
            ),
        };
        self.schedule_delay_input.update(cx, |i, cx| i.set_value(&delay_val, cx));
        self.schedule_at_input.update(cx, |i, cx| i.set_value(&at_val, cx));
        self.schedule_popover = Some(SchedulePopover {
            opened_at: Instant::now(),
            anchor,
            mode: SchedulePopoverMode::Edit {
                session_id,
                subagent_id,
                item_id: item.id.clone(),
                missed: item.state == ScheduleItemState::Missed,
            },
            kind,
            delay_unit,
            usage_agent,
        });
        cx.notify();
    }

    pub(super) fn dismiss_schedule_popover(&mut self, cx: &mut Context<Self>) {
        if self.schedule_popover.take().is_some() {
            cx.notify();
        }
    }

    fn build_popover_trigger(&self, pop: &SchedulePopover, cx: &App) -> Result<ScheduleTrigger, &'static str> {
        match pop.kind {
            ScheduleTriggerKind::TurnEnd => Ok(ScheduleTrigger::TurnEnd),
            ScheduleTriggerKind::Delay => {
                let raw = self.schedule_delay_input.read(cx).value().trim().to_string();
                let n: u32 = raw.parse().map_err(|_| "Enter a positive number")?;
                if n == 0 {
                    return Err("Enter a positive number");
                }
                let minutes = match pop.delay_unit {
                    DelayUnit::Minutes => n,
                    DelayUnit::Hours => n.saturating_mul(60),
                };
                if minutes > 60 * 24 * 30 {
                    return Err("Maximum delay is 30 days");
                }
                Ok(ScheduleTrigger::Delay { minutes })
            }
            ScheduleTriggerKind::At => {
                let raw = self.schedule_at_input.read(cx).value().trim().to_string();
                let now = now_unix_secs();
                let iso = parse_at_input(&raw, now).ok_or("Use YYYY-MM-DD HH:MM or HH:MM")?;
                Ok(ScheduleTrigger::At { at: iso })
            }
            ScheduleTriggerKind::UsageReset => Ok(ScheduleTrigger::UsageReset {
                agent: pop.usage_agent.clone(),
            }),
        }
    }

    pub(super) fn confirm_schedule_popover(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(pop) = self.schedule_popover.clone() else {
            return;
        };
        let trigger = match self.build_popover_trigger(&pop, cx) {
            Ok(t) => t,
            Err(msg) => {
                self.toast(msg, true, cx);
                return;
            }
        };
        match pop.mode {
            SchedulePopoverMode::Create => {
                let text = self.chat_input.read(cx).value().trim().to_string();
                if text.is_empty() && self.pending_attachments.is_empty() {
                    self.toast("Write a message first", true, cx);
                    return;
                }
                if self.send_chat_message_with_schedule(text, Some(trigger), cx) {
                    self.chat_input.update(cx, |i, cx| i.clear(cx));
                    self.schedule_popover = None;
                    self.focus_composer(window, cx);
                }
            }
            SchedulePopoverMode::Edit { session_id, subagent_id, item_id, .. } => {
                self.schedule_update_trigger(session_id, subagent_id, item_id, trigger);
                self.schedule_popover = None;
                self.focus_composer(window, cx);
            }
        }
        cx.notify();
    }

    pub(super) fn render_schedule_popover(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let pop = self.schedule_popover.as_ref()?;
        let presence = popover_open_presence(pop.opened_at, &self.motion_live);
        Some(self.render_schedule_popover_panel(pop, true, presence, cx))
    }

    pub(super) fn render_closing_schedule_popover(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (pop, presence) = self.schedule_popover_track.closing(&self.motion_live)?;
        Some(self.render_schedule_popover_panel(&pop, false, presence, cx))
    }

    fn render_schedule_popover_panel(
        &self,
        pop: &SchedulePopover,
        live: bool,
        presence: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id_pfx = if live { "sched-pop" } else { "sched-pop-closing" };
        let title = match &pop.mode {
            SchedulePopoverMode::Create => "Schedule message",
            SchedulePopoverMode::Edit { missed: true, .. } => "Reschedule message",
            SchedulePopoverMode::Edit { missed: false, .. } => "Edit schedule",
        };
        let confirm_label = match &pop.mode {
            SchedulePopoverMode::Create => "Schedule",
            SchedulePopoverMode::Edit { missed: true, .. } => "Reschedule",
            SchedulePopoverMode::Edit { missed: false, .. } => "Save",
        };
        let draft_empty = matches!(pop.mode, SchedulePopoverMode::Create)
            && self.chat_input.read(cx).value().trim().is_empty()
            && self.pending_attachments.is_empty();
        let trigger_valid = self.build_popover_trigger(pop, cx);
        let can_confirm = !draft_empty && trigger_valid.is_ok();
        let aliases = unique_aliases(&self.models);
        let usage_hint = self.usage_reset_hint_for(pop.usage_agent.as_deref());

        let option_row = |kind: ScheduleTriggerKind,
                          icon_kind: Icon,
                          label: &'static str,
                          subtitle: &'static str,
                          cx: &mut Context<Self>| {
            let selected = pop.kind == kind;
            div()
                .id(SharedString::from(format!("{id_pfx}-opt-{label}")))
                .px(px(8.0))
                .py(px(6.0))
                .rounded(px(7.0))
                .border_1()
                .border_color(if selected {
                    tint(colors::ACCENT_LEAF(), 0.45)
                } else {
                    colors::BORDER_SUBTLE()
                })
                .bg(if selected {
                    tint(colors::ACCENT_LEAF(), 0.10)
                } else {
                    colors::BG_SURFACE()
                })
                .flex()
                .items_center()
                .gap(px(8.0))
                .when(live, |d| {
                    d.cursor_pointer()
                        .hover(|s| s.bg(colors::BG_HOVER()))
                        .on_click(cx.listener(move |this, _ev, window, cx| {
                            if let Some(p) = &mut this.schedule_popover {
                                p.kind = kind;
                                match kind {
                                    ScheduleTriggerKind::Delay => {
                                        let h = this.schedule_delay_input.read(cx).focus_handle.clone();
                                        h.focus(window, cx);
                                    }
                                    ScheduleTriggerKind::At => {
                                        let h = this.schedule_at_input.read(cx).focus_handle.clone();
                                        h.focus(window, cx);
                                    }
                                    _ => {}
                                }
                                cx.notify();
                            }
                        }))
                })
                .child(icon(
                    icon_kind,
                    13.5,
                    if selected {
                        colors::ACCENT_LEAF()
                    } else {
                        colors::TEXT_SECONDARY()
                    },
                ))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(1.0))
                        .child(
                            div()
                                .text_size(px(12.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(colors::TEXT_PRIMARY())
                                .child(label),
                        )
                        .child(
                            div()
                                .text_size(px(10.5))
                                .text_color(colors::TEXT_MUTED())
                                .child(subtitle),
                        ),
                )
        };

        let detail_section: Option<AnyElement> = match pop.kind {
            ScheduleTriggerKind::TurnEnd => None,
            ScheduleTriggerKind::Delay => {
                let presets: [(&'static str, &'static str, DelayUnit); 4] = [
                    ("15m", "15", DelayUnit::Minutes),
                    ("30m", "30", DelayUnit::Minutes),
                    ("1h", "1", DelayUnit::Hours),
                    ("2h", "2", DelayUnit::Hours),
                ];
                let preset_pills: Vec<AnyElement> = presets
                    .into_iter()
                    .map(|(lbl, val, unit)| {
                        div()
                            .id(SharedString::from(format!("{id_pfx}-preset-{lbl}")))
                            .px(px(7.0))
                            .py(px(2.5))
                            .rounded(px(5.0))
                            .bg(colors::BG_SURFACE())
                            .border_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .text_size(px(11.0))
                            .text_color(colors::TEXT_SECONDARY())
                            .when(live, |d| {
                                d.cursor_pointer()
                                    .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.schedule_delay_input.update(cx, |i, cx| i.set_value(val, cx));
                                        if let Some(p) = &mut this.schedule_popover {
                                            p.delay_unit = unit;
                                        }
                                        cx.notify();
                                    }))
                            })
                            .child(lbl)
                            .into_any_element()
                    })
                    .collect();

                Some(
                    div()
                        .pt(px(2.0))
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .child(
                                    div()
                                        .w(px(84.0))
                                        .px(px(8.0))
                                        .py(px(4.0))
                                        .rounded(px(6.0))
                                        .bg(colors::BG_SURFACE())
                                        .border_1()
                                        .border_color(colors::BORDER_STRONG())
                                        .child(self.schedule_delay_input.clone()),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .rounded(px(6.0))
                                        .bg(colors::BG_SURFACE())
                                        .border_1()
                                        .border_color(colors::BORDER_SUBTLE())
                                        .overflow_hidden()
                                        .child(
                                            div()
                                                .id(SharedString::from(format!("{id_pfx}-unit-min")))
                                                .px(px(8.0))
                                                .py(px(4.0))
                                                .text_size(px(11.5))
                                                .bg(if pop.delay_unit == DelayUnit::Minutes {
                                                    colors::BG_ACTIVE()
                                                } else {
                                                    colors::BG_SURFACE()
                                                })
                                                .text_color(if pop.delay_unit == DelayUnit::Minutes {
                                                    colors::TEXT_PRIMARY()
                                                } else {
                                                    colors::TEXT_MUTED()
                                                })
                                                .when(live, |d| {
                                                    d.cursor_pointer().on_click(cx.listener(|this, _ev, _w, cx| {
                                                        if let Some(p) = &mut this.schedule_popover {
                                                            p.delay_unit = DelayUnit::Minutes;
                                                            cx.notify();
                                                        }
                                                    }))
                                                })
                                                .child("min"),
                                        )
                                        .child(
                                            div()
                                                .id(SharedString::from(format!("{id_pfx}-unit-hr")))
                                                .px(px(8.0))
                                                .py(px(4.0))
                                                .text_size(px(11.5))
                                                .bg(if pop.delay_unit == DelayUnit::Hours {
                                                    colors::BG_ACTIVE()
                                                } else {
                                                    colors::BG_SURFACE()
                                                })
                                                .text_color(if pop.delay_unit == DelayUnit::Hours {
                                                    colors::TEXT_PRIMARY()
                                                } else {
                                                    colors::TEXT_MUTED()
                                                })
                                                .when(live, |d| {
                                                    d.cursor_pointer().on_click(cx.listener(|this, _ev, _w, cx| {
                                                        if let Some(p) = &mut this.schedule_popover {
                                                            p.delay_unit = DelayUnit::Hours;
                                                            cx.notify();
                                                        }
                                                    }))
                                                })
                                                .child("hr"),
                                        ),
                                ),
                        )
                        .child(div().flex().items_center().gap(px(5.0)).children(preset_pills))
                        .into_any_element(),
                )
            }
            ScheduleTriggerKind::At => Some(
                div()
                    .pt(px(2.0))
                    .flex()
                    .flex_col()
                    .gap(px(5.0))
                    .child(
                        div()
                            .w_full()
                            .px(px(8.0))
                            .py(px(4.0))
                            .rounded(px(6.0))
                            .bg(colors::BG_SURFACE())
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .child(self.schedule_at_input.clone()),
                    )
                    .child(
                        div()
                            .text_size(px(10.5))
                            .text_color(colors::TEXT_MUTED())
                            .child("UTC date and time (YYYY-MM-DD HH:MM or HH:MM)"),
                    )
                    .into_any_element(),
            ),
            ScheduleTriggerKind::UsageReset => {
                let agent_chips: Vec<AnyElement> = aliases
                    .into_iter()
                    .map(|alias| {
                        let selected = pop
                            .usage_agent
                            .as_deref()
                            .is_some_and(|a| a.eq_ignore_ascii_case(&alias));
                        let pick_alias = alias.clone();
                        div()
                            .id(SharedString::from(format!("{id_pfx}-agent-{alias}")))
                            .px(px(8.0))
                            .py(px(3.0))
                            .rounded(px(5.0))
                            .border_1()
                            .border_color(if selected {
                                tint(colors::ACCENT_LEAF(), 0.5)
                            } else {
                                colors::BORDER_SUBTLE()
                            })
                            .bg(if selected {
                                tint(colors::ACCENT_LEAF(), 0.14)
                            } else {
                                colors::BG_SURFACE()
                            })
                            .text_size(px(11.5))
                            .text_color(if selected {
                                colors::TEXT_PRIMARY()
                            } else {
                                colors::TEXT_SECONDARY()
                            })
                            .when(live, |d| {
                                d.cursor_pointer()
                                    .hover(|s| s.bg(colors::BG_HOVER()))
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        if let Some(p) = &mut this.schedule_popover {
                                            p.usage_agent = Some(pick_alias.clone());
                                            cx.notify();
                                        }
                                    }))
                            })
                            .child(alias)
                            .into_any_element()
                    })
                    .collect();

                Some(
                    div()
                        .pt(px(2.0))
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .when(!agent_chips.is_empty(), |d| {
                            d.child(div().flex().flex_wrap().gap(px(5.0)).children(agent_chips))
                        })
                        .child(
                            div()
                                .text_size(px(10.5))
                                .text_color(colors::TEXT_MUTED())
                                .child(
                                    usage_hint.unwrap_or_else(|| {
                                        "Fires when this agent's usage limit resets".to_string()
                                    }),
                                ),
                        )
                        .into_any_element(),
                )
            }
        };

        let footer_hint = if draft_empty {
            Some("Write a message first")
        } else {
            trigger_valid.err()
        };

        deferred(
            anchored()
                .position(point(pop.anchor.x - px(6.0), pop.anchor.y - px(8.0)))
                .anchor(Corner::BottomLeft)
                .snap_to_window_with_margin(px(10.0))
                .child(
                    div()
                        .id(if live { "schedule-popover" } else { "schedule-popover-closing" })
                        .relative()
                        .top(px((1.0 - presence) * 6.0))
                        .opacity(presence)
                        .when(live, |d| d.occlude())
                        .w(px(330.0))
                        .rounded(px(10.0))
                        .bg(colors::BG_POPOVER())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .shadow(popover_shadow(presence))
                        .flex()
                        .flex_col()
                        .overflow_hidden()
                        .child(rim_light(0.09))
                        .when(live, |d| {
                            d.on_mouse_down_out(cx.listener(|this, _ev, _w, cx| {
                                this.dismiss_schedule_popover(cx);
                            }))
                        })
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
                                        .text_size(px(12.5))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(colors::TEXT_PRIMARY())
                                        .child(title),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("{id_pfx}-close")))
                                        .size(px(20.0))
                                        .rounded(px(4.0))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .when(live, |d| {
                                            d.cursor_pointer()
                                                .hover(|s| s.bg(colors::BG_HOVER()))
                                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                                    this.dismiss_schedule_popover(cx);
                                                }))
                                        })
                                        .child(icon(Icon::X, 11.0, colors::TEXT_MUTED())),
                                ),
                        )
                        .child(
                            div()
                                .p(px(10.0))
                                .flex()
                                .flex_col()
                                .gap(px(5.0))
                                .child(option_row(
                                    ScheduleTriggerKind::TurnEnd,
                                    Icon::ArrowBendDownRight,
                                    "When this turn ends",
                                    "Runs in order after the current turn",
                                    cx,
                                ))
                                .child(option_row(
                                    ScheduleTriggerKind::Delay,
                                    Icon::Timer,
                                    "After…",
                                    "Send after a delay in minutes or hours",
                                    cx,
                                ))
                                .child(option_row(
                                    ScheduleTriggerKind::At,
                                    Icon::CalendarBlank,
                                    "At…",
                                    "Send at a specific date and time",
                                    cx,
                                ))
                                .child(option_row(
                                    ScheduleTriggerKind::UsageReset,
                                    Icon::BatteryCharging,
                                    "When usage resets",
                                    "Send once the agent's usage limit resets",
                                    cx,
                                ))
                                .children(detail_section),
                        )
                        .child(
                            div()
                                .px(px(10.0))
                                .py(px(8.0))
                                .border_t_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .truncate()
                                        .text_size(px(11.0))
                                        .text_color(colors::TEXT_MUTED())
                                        .children(footer_hint),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("{id_pfx}-cancel")))
                                        .px(px(9.0))
                                        .py(px(4.5))
                                        .rounded(px(6.0))
                                        .text_size(px(11.5))
                                        .text_color(colors::TEXT_SECONDARY())
                                        .when(live, |d| {
                                            d.cursor_pointer()
                                                .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
                                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                                    this.dismiss_schedule_popover(cx);
                                                }))
                                        })
                                        .child("Cancel"),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("{id_pfx}-confirm")))
                                        .px(px(10.0))
                                        .py(px(4.5))
                                        .rounded(px(6.0))
                                        .text_size(px(11.5))
                                        .font_weight(FontWeight::MEDIUM)
                                        .bg(if can_confirm {
                                            colors::TEXT_PRIMARY()
                                        } else {
                                            colors::BG_ACTIVE()
                                        })
                                        .text_color(if can_confirm {
                                            colors::BG_VOID()
                                        } else {
                                            colors::TEXT_MUTED()
                                        })
                                        .when(live && can_confirm, |d| {
                                            d.cursor_pointer()
                                                .hover(|s| s.bg(colors::ACCENT_LEAF()))
                                                .on_click(cx.listener(|this, _ev, window, cx| {
                                                    this.confirm_schedule_popover(window, cx);
                                                }))
                                        })
                                        .child(confirm_label),
                                ),
                        ),
                ),
        )
        .into_any_element()
    }

    // ---- Scheduled messages tray --------------------------------------------

    /// Compact stack of scheduled messages rendered directly above the composer.
    /// Hidden when empty and not paused.
    pub(super) fn render_schedule_tray(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let session_id = self.active_session_id.clone()?;
        let schedule = self.active_schedule()?;
        if schedule.items.is_empty() && !schedule.paused {
            return None;
        }
        let subagent_id = schedule.subagent_id.clone();
        let paused = schedule.paused;
        let can_resume = self.can_resume_schedule();
        let now_secs = now_unix_secs();

        // turnEnd items come first in run order; only those are drag-reorderable.
        let turn_end_count = schedule
            .items
            .iter()
            .take_while(|it| matches!(it.trigger, ScheduleTrigger::TurnEnd))
            .count();

        let dragged_from = self
            .queue_drag_item
            .as_deref()
            .and_then(|id| {
                schedule.items[..turn_end_count]
                    .iter()
                    .position(|it| it.id == id)
            });
        let active_slot = self.queue_drop_slot.filter(|&slot| {
            dragged_from.is_none_or(|from| drop_slot_to_index(from, slot, turn_end_count).is_some())
        });

        let rows: Vec<AnyElement> = schedule
            .items
            .iter()
            .enumerate()
            .map(|(ix, item)| {
                let is_turn_end = ix < turn_end_count && matches!(item.trigger, ScheduleTrigger::TurnEnd);
                let is_missed = item.state == ScheduleItemState::Missed;
                let preview = single_line_preview(&item.text);
                let display_text = if preview.is_empty() {
                    "(attachment)".to_string()
                } else {
                    preview
                };
                let chip_label = format_trigger_chip(&item.trigger, item.fire_at.as_deref(), now_secs);
                let guest_name =
                    (item.author.kind == AuthorKind::Guest).then(|| item.author.name.clone());
                let extras = item.attachment_count + item.file_count;
                let manageable = self.can_manage_schedule_item(item);
                let can_edit_text = self.can_edit_schedule_text(item);
                let is_editing = self.editing_schedule_item.as_ref().is_some_and(|e| {
                    e.session_id == session_id
                        && e.subagent_id == subagent_id
                        && e.item_id == item.id
                });

                if is_editing {
                    return div()
                        .id(SharedString::from(format!("sched-edit-row-{}", item.id)))
                        .w_full()
                        .min_w_0()
                        .px(px(6.0))
                        .py(px(4.0))
                        .rounded(px(6.0))
                        .bg(colors::BG_ELEVATED())
                        .border_1()
                        .border_color(tint(colors::ACCENT_LEAF(), 0.45))
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .child(div().flex_1().min_w_0().child(self.schedule_edit_input.clone()))
                        .child(
                            div()
                                .id(SharedString::from(format!("sched-edit-cancel-{}", item.id)))
                                .px(px(6.0))
                                .py(px(2.0))
                                .rounded(px(4.0))
                                .text_size(px(11.0))
                                .text_color(colors::TEXT_MUTED())
                                .cursor_pointer()
                                .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.cancel_edit_schedule_text(cx);
                                }))
                                .child("Cancel"),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("sched-edit-save-{}", item.id)))
                                .px(px(7.0))
                                .py(px(2.0))
                                .rounded(px(4.0))
                                .bg(tint(colors::ACCENT_LEAF(), 0.16))
                                .border_1()
                                .border_color(tint(colors::ACCENT_LEAF(), 0.4))
                                .text_size(px(11.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(colors::ACCENT_LEAF())
                                .cursor_pointer()
                                .hover(|s| s.bg(tint(colors::ACCENT_LEAF(), 0.26)))
                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.commit_edit_schedule_text(cx);
                                }))
                                .child("Save"),
                        )
                        .into_any_element();
                }

                let lifted = self.queue_drag_item.as_deref() == Some(item.id.as_str());
                let show_top_bar = is_turn_end && active_slot == Some(ix);
                let show_bottom_bar =
                    is_turn_end && ix + 1 == turn_end_count && active_slot == Some(turn_end_count);
                let row_group = SharedString::from(format!("srow-g-{}", item.id));

                let sid_now = session_id.clone();
                let sub_now = subagent_id.clone();
                let id_now = item.id.clone();

                let sid_now2 = session_id.clone();
                let sub_now2 = subagent_id.clone();
                let id_now2 = item.id.clone();

                let sid_trig = session_id.clone();
                let sub_trig = subagent_id.clone();
                let item_trig = item.clone();

                let sid_trig2 = session_id.clone();
                let sub_trig2 = subagent_id.clone();
                let item_trig2 = item.clone();

                let sid_edit = session_id.clone();
                let sub_edit = subagent_id.clone();
                let id_edit = item.id.clone();
                let text_edit = item.text.clone();

                let sid_rm = session_id.clone();
                let sub_rm = subagent_id.clone();
                let id_rm = item.id.clone();

                let sid_ctx = session_id.clone();
                let sub_ctx = subagent_id.clone();
                let item_ctx = item.clone();

                let drag_payload = DraggedScheduleItem {
                    session_id: session_id.clone(),
                    subagent_id: subagent_id.clone(),
                    item_id: item.id.clone(),
                    from_index: ix,
                    preview: SharedString::from(display_text.clone()),
                };
                let weak_drag = cx.entity().downgrade();

                div()
                    .id(SharedString::from(format!("sched-item-{}", item.id)))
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
                    .when(manageable && is_turn_end && turn_end_count > 1, |d| {
                        d.on_drag(
                            drag_payload,
                            move |drag: &DraggedScheduleItem, grab, _window, cx: &mut App| {
                                let id = drag.item_id.clone();
                                let _ = weak_drag.update(cx, |this, cx| {
                                    this.queue_drag_item = Some(id);
                                    cx.notify();
                                });
                                cx.new(|_| DraggedScheduleItemView {
                                    preview: drag.preview.clone(),
                                    born: Instant::now(),
                                    grab,
                                })
                            },
                        )
                    })
                    .when(is_turn_end, |d| {
                        d.on_drag_move::<DraggedScheduleItem>(cx.listener(
                            move |this, ev: &DragMoveEvent<DraggedScheduleItem>, _w, cx| {
                                if !ev.bounds.contains(&ev.event.position) {
                                    return;
                                }
                                let mid = ev.bounds.top() + ev.bounds.size.height * 0.5;
                                let slot = if ev.event.position.y < mid { ix } else { ix + 1 };
                                if this.queue_drop_slot != Some(slot) {
                                    this.queue_drop_slot = Some(slot);
                                    cx.notify();
                                }
                            },
                        ))
                        .on_drop::<DraggedScheduleItem>(cx.listener(
                            move |this, drag: &DraggedScheduleItem, _w, cx| {
                                let slot = this.queue_drop_slot.take().unwrap_or(ix);
                                this.queue_drag_item = None;
                                if let Some(target) =
                                    drop_slot_to_index(drag.from_index, slot, turn_end_count)
                                {
                                    this.schedule_move(
                                        drag.session_id.clone(),
                                        drag.subagent_id.clone(),
                                        drag.item_id.clone(),
                                        target,
                                    );
                                }
                                cx.notify();
                            },
                        ))
                    })
                    .when(manageable, |d| {
                        d.on_mouse_down(
                            MouseButton::Right,
                            cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                                let mut entries = vec![
                                    icon_item(
                                        Icon::PaperPlaneRightFill,
                                        "Send now",
                                        None,
                                        MenuAction::ScheduleSendNow {
                                            session_id: sid_ctx.clone(),
                                            subagent_id: sub_ctx.clone(),
                                            item_id: item_ctx.id.clone(),
                                        },
                                    ),
                                    icon_item(
                                        Icon::CalendarBlank,
                                        if is_missed { "Reschedule" } else { "Edit trigger" },
                                        None,
                                        MenuAction::ScheduleEditTrigger {
                                            session_id: sid_ctx.clone(),
                                            subagent_id: sub_ctx.clone(),
                                            item: item_ctx.clone(),
                                            anchor: ev.position,
                                        },
                                    ),
                                ];
                                if can_edit_text {
                                    entries.push(icon_item(
                                        Icon::PencilSimple,
                                        "Edit text",
                                        None,
                                        MenuAction::ScheduleEditText {
                                            session_id: sid_ctx.clone(),
                                            subagent_id: sub_ctx.clone(),
                                            item_id: item_ctx.id.clone(),
                                            text: item_ctx.text.clone(),
                                        },
                                    ));
                                }
                                if is_turn_end && turn_end_count > 1 {
                                    entries.push(MenuEntry::Separator);
                                    entries.push(disabled_if(
                                        icon_item(
                                            Icon::CaretUp,
                                            "Move up",
                                            None,
                                            MenuAction::ScheduleMove {
                                                session_id: sid_ctx.clone(),
                                                subagent_id: sub_ctx.clone(),
                                                item_id: item_ctx.id.clone(),
                                                index: ix.saturating_sub(1),
                                            },
                                        ),
                                        ix == 0,
                                    ));
                                    entries.push(disabled_if(
                                        icon_item(
                                            Icon::CaretDown,
                                            "Move down",
                                            None,
                                            MenuAction::ScheduleMove {
                                                session_id: sid_ctx.clone(),
                                                subagent_id: sub_ctx.clone(),
                                                item_id: item_ctx.id.clone(),
                                                index: (ix + 1).min(turn_end_count.saturating_sub(1)),
                                            },
                                        ),
                                        ix + 1 >= turn_end_count,
                                    ));
                                }
                                entries.push(MenuEntry::Separator);
                                entries.push(MenuEntry::Item {
                                    icon: Some(Icon::X),
                                    label: "Remove".into(),
                                    hint: None,
                                    action: MenuAction::ScheduleRemove {
                                        session_id: sid_ctx.clone(),
                                        subagent_id: sub_ctx.clone(),
                                        item_id: item_ctx.id.clone(),
                                    },
                                    disabled: false,
                                    danger: true,
                                });
                                this.open_menu(ev.position, entries, None, cx);
                                cx.stop_propagation();
                            }),
                        )
                    })
                    .when(show_top_bar, |d| d.child(insertion_bar(true)))
                    .when(show_bottom_bar, |d| d.child(insertion_bar(false)))
                    // Trigger chip (or Missed badge)
                    .child(
                        div()
                            .flex_shrink_0()
                            .px(px(6.0))
                            .py(px(1.5))
                            .rounded(px(4.5))
                            .bg(if is_missed {
                                tint(colors::ACCENT_AMBER(), 0.16)
                            } else {
                                colors::BG_ELEVATED()
                            })
                            .border_1()
                            .border_color(if is_missed {
                                tint(colors::ACCENT_AMBER(), 0.42)
                            } else {
                                colors::BORDER_SUBTLE()
                            })
                            .text_size(px(10.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(if is_missed {
                                colors::ACCENT_AMBER()
                            } else {
                                colors::TEXT_MUTED()
                            })
                            .child(if is_missed {
                                "Missed".to_string()
                            } else {
                                chip_label
                            }),
                    )
                    // Message preview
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
                    // Missed state explicit buttons
                    .when(is_missed && manageable, |d| {
                        d.child(
                            div()
                                .flex_shrink_0()
                                .flex()
                                .items_center()
                                .gap(px(4.0))
                                .child(
                                    div()
                                        .id(SharedString::from(format!("sched-miss-now-{}", item.id)))
                                        .px(px(7.0))
                                        .py(px(1.5))
                                        .rounded(px(4.5))
                                        .bg(tint(colors::ACCENT_LEAF(), 0.14))
                                        .border_1()
                                        .border_color(tint(colors::ACCENT_LEAF(), 0.38))
                                        .text_size(px(10.5))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(colors::ACCENT_LEAF())
                                        .cursor_pointer()
                                        .hover(|s| s.bg(tint(colors::ACCENT_LEAF(), 0.24)))
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            this.schedule_send_now(
                                                sid_now2.clone(),
                                                sub_now2.clone(),
                                                id_now2.clone(),
                                            );
                                            cx.stop_propagation();
                                        }))
                                        .child("Send now"),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("sched-miss-resched-{}", item.id)))
                                        .px(px(7.0))
                                        .py(px(1.5))
                                        .rounded(px(4.5))
                                        .bg(colors::BG_ELEVATED())
                                        .border_1()
                                        .border_color(colors::BORDER_SUBTLE())
                                        .text_size(px(10.5))
                                        .text_color(colors::TEXT_SECONDARY())
                                        .cursor_pointer()
                                        .hover(|s| s.bg(colors::BG_ACTIVE()).text_color(colors::TEXT_PRIMARY()))
                                        .on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                                            this.open_schedule_popover_for_edit(
                                                sid_trig2.clone(),
                                                sub_trig2.clone(),
                                                &item_trig2,
                                                ev.position(),
                                                cx,
                                            );
                                            cx.stop_propagation();
                                        }))
                                        .child("Reschedule"),
                                ),
                        )
                    })
                    // Hover actions for waiting items (or remove on missed)
                    .when(manageable && !is_missed, |d| {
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
                                        .id(SharedString::from(format!("sched-now-{}", item.id)))
                                        .size(px(22.0))
                                        .rounded(px(4.0))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .cursor_pointer()
                                        .hover(|s| s.bg(colors::BG_ACTIVE()))
                                        .tooltip(tooltip("Send now", None))
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            this.schedule_send_now(
                                                sid_now.clone(),
                                                sub_now.clone(),
                                                id_now.clone(),
                                            );
                                            cx.stop_propagation();
                                        }))
                                        .child(icon(Icon::PaperPlaneRightFill, 11.0, colors::ACCENT_LEAF())),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("sched-trig-{}", item.id)))
                                        .size(px(22.0))
                                        .rounded(px(4.0))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .cursor_pointer()
                                        .hover(|s| s.bg(colors::BG_ACTIVE()))
                                        .when(self.schedule_popover.is_none(), |d| d.tooltip(tooltip("Edit trigger", None)))
                                        .on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                                            this.open_schedule_popover_for_edit(
                                                sid_trig.clone(),
                                                sub_trig.clone(),
                                                &item_trig,
                                                ev.position(),
                                                cx,
                                            );
                                            cx.stop_propagation();
                                        }))
                                        .child(icon(Icon::CalendarBlank, 11.5, colors::TEXT_SECONDARY())),
                                )
                                .when(can_edit_text, |d| {
                                    d.child(
                                        div()
                                            .id(SharedString::from(format!("sched-edit-{}", item.id)))
                                            .size(px(22.0))
                                            .rounded(px(4.0))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .hover(|s| s.bg(colors::BG_ACTIVE()))
                                            .tooltip(tooltip("Edit text", None))
                                            .on_click(cx.listener(move |this, _ev, window, cx| {
                                                this.begin_edit_schedule_text(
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
                                })
                                .child(
                                    div()
                                        .id(SharedString::from(format!("sched-rm-{}", item.id)))
                                        .size(px(22.0))
                                        .rounded(px(4.0))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .cursor_pointer()
                                        .hover(|s| s.bg(colors::BG_ACTIVE()))
                                        .tooltip(tooltip("Remove", None))
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            this.schedule_remove(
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
        let total_count = schedule.items.len();
        let show_turn_end_paused = paused && turn_end_count > 0;
        let has_other_items = total_count > turn_end_count;

        let paused_controls = || -> AnyElement {
            let sid_r = sid_resume.clone();
            let sub_r = sub_resume.clone();
            div()
                .flex()
                .items_center()
                .gap(px(6.0))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .text_size(px(11.0))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(colors::ACCENT_AMBER())
                        .child(icon(Icon::Pause, 11.0, colors::ACCENT_AMBER()))
                        .child("Paused"),
                )
                .when(can_resume, |d| {
                    d.child(
                        div()
                            .id("schedule-resume-btn")
                            .px(px(7.5))
                            .py(px(2.0))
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
                                this.schedule_resume(sid_r.clone(), sub_r.clone());
                                cx.stop_propagation();
                            }))
                            .child("Resume"),
                    )
                })
                .into_any_element()
        };

        let (turn_end_rows, other_rows): (Vec<AnyElement>, Vec<AnyElement>) = {
            let mut all = rows;
            let rest = all.split_off(turn_end_count.min(all.len()));
            (all, rest)
        };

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
                .border_color(colors::BORDER_SUBTLE())
                .flex()
                .flex_col()
                .gap(px(2.0))
                .child(
                    div()
                        .w_full()
                        .px(px(6.0))
                        .py(px(2.5))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(8.0))
                        .child(
                            div()
                                .text_size(px(11.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(colors::TEXT_MUTED())
                                .child(if total_count == 0 {
                                    "Scheduled".to_string()
                                } else {
                                    format!("Scheduled · {total_count}")
                                }),
                        )
                        .when(paused && !has_other_items, |d| d.child(paused_controls())),
                )
                .when(!turn_end_rows.is_empty(), |d| {
                    if show_turn_end_paused && has_other_items {
                        d.child(
                            div()
                                .w_full()
                                .px(px(4.0))
                                .py(px(3.0))
                                .rounded(px(7.0))
                                .bg(tint(colors::ACCENT_AMBER(), 0.05))
                                .border_1()
                                .border_color(tint(colors::ACCENT_AMBER(), 0.22))
                                .flex()
                                .flex_col()
                                .gap(px(2.0))
                                .child(
                                    div()
                                        .w_full()
                                        .px(px(4.0))
                                        .py(px(1.5))
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .gap(px(8.0))
                                        .child(
                                            div()
                                                .text_size(px(10.5))
                                                .text_color(colors::TEXT_MUTED())
                                                .child(if turn_end_count == 1 {
                                                    "After this turn".to_string()
                                                } else {
                                                    format!("After this turn · {turn_end_count}")
                                                }),
                                        )
                                        .child(paused_controls()),
                                )
                                .children(turn_end_rows),
                        )
                    } else {
                        d.children(turn_end_rows)
                    }
                })
                .children(other_rows)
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
    fn drop_slot_maps_to_schedule_move_index() {
        assert_eq!(drop_slot_to_index(0, 0, 3), None);
        assert_eq!(drop_slot_to_index(0, 1, 3), None);
        assert_eq!(drop_slot_to_index(0, 2, 3), Some(1));
        assert_eq!(drop_slot_to_index(0, 3, 3), Some(2));
        assert_eq!(drop_slot_to_index(2, 0, 3), Some(0));
        assert_eq!(drop_slot_to_index(2, 1, 3), Some(1));
        assert_eq!(drop_slot_to_index(2, 2, 3), None);
        assert_eq!(drop_slot_to_index(2, 3, 3), None);
    }

    #[test]
    fn formats_trigger_chips_and_parses_at_inputs() {
        let now = parse_rfc3339("2026-12-06T12:00:00Z").unwrap();
        assert_eq!(
            format_trigger_chip(&ScheduleTrigger::TurnEnd, None, now),
            "After this turn"
        );
        assert_eq!(
            format_trigger_chip(
                &ScheduleTrigger::Delay { minutes: 25 },
                Some("2026-12-06T12:25:00Z"),
                now
            ),
            "In 25 min"
        );
        assert_eq!(
            format_trigger_chip(
                &ScheduleTrigger::At { at: "2026-12-08T09:00:00Z".into() },
                Some("2026-12-08T09:00:00Z"),
                now
            ),
            "Tue 09:00"
        );
        assert_eq!(
            format_trigger_chip(&ScheduleTrigger::UsageReset { agent: None }, None, now),
            "When usage resets"
        );
        assert_eq!(
            format_trigger_chip(
                &ScheduleTrigger::UsageReset { agent: Some("Claude".into()) },
                None,
                now
            ),
            "When Claude resets"
        );

        assert_eq!(
            parse_at_input("2026-12-08 09:00", now).as_deref(),
            Some("2026-12-08T09:00:00Z")
        );
        assert_eq!(
            parse_at_input("14:30", now).as_deref(),
            Some("2026-12-06T14:30:00Z")
        );
        // Earlier than now -> rolls to next day
        assert_eq!(
            parse_at_input("09:00", now).as_deref(),
            Some("2026-12-07T09:00:00Z")
        );
        assert!(parse_at_input("not-a-date", now).is_none());
    }
}
