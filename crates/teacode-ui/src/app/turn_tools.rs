//! An ended turn's tool calls fold into its "Worked for …" line. The line
//! opens the turn, right after the message that started it and above the
//! model's reply; it counts the tool calls and opens them again, in place,
//! on a click. A running turn shows its tools live. Text, handovers,
//! delegations, media, asks, errors and tools still running in the
//! background always stay in view.
//!
//! Opening and folding are eased: the caret turns, and the rows fade while
//! they slide down from under the line (and back up under it), the line
//! staying put. The list is virtualised and measures each row once, so a
//! row can't grow by degrees; each row is clipped to its own box and wipes
//! in or out, and takes its full height at once (a fold keeps the rows in
//! the list until the fade is done).

use std::f32::consts::FRAC_PI_2;

use gpui::{radians, Transformation};

use super::*;

/// How long opening or folding takes.
const MOTION: Duration = Duration::from_millis(180);
/// How far a row slides while it fades.
const SLIDE: f32 = 16.0;

/// Which turns' tools the reader opened, by `session:turn`. Only for this
/// run of the app: every turn starts folded.
#[derive(Default)]
pub(super) struct TurnToolsUi {
    expanded: std::collections::HashSet<String>,
    /// When each turn's fold last moved, by `session:turn`: the clock of the
    /// caret and of the rows fading in or out.
    moved: HashMap<String, Instant>,
    /// Holds the "Worked for …" line where it was while its fold moves.
    hold: RefCell<Option<LineHold>>,
}

/// The view held still around a toggled line (see `hold_turn_line`).
struct LineHold {
    /// The conversation pane (`conv_key`) the line is in.
    pane: String,
    /// The scroll offset when the toggle happened (0 or negative).
    offset_y: Pixels,
    /// `ChatScroll::user_epoch` then: it moving means the reader scrolled.
    epoch: u64,
    until: Instant,
}

/// How long the view is held after a toggle: the fold's motion, the removal
/// of folded rows that follows it, and the list measuring what changed.
const HOLD: Duration = Duration::from_millis(MOTION.as_millis() as u64 + 300);

/// The scroll offset that keeps the line where it was: where it was, unless
/// the content no longer reaches that far (a fold shrank it), then the end.
pub(super) fn held_offset(wanted_y: f32, max_y: f32) -> f32 {
    wanted_y.min(0.0).max(-max_y.max(0.0))
}

/// Whether the hold gives way: its time is up, or the reader scrolled (the
/// scrollbar, a jump, or a smooth scroll from the wheel or a key).
pub(super) fn hold_released(expired: bool, epoch_moved: bool, smooth_scrolling: bool, dragging: bool) -> bool {
    expired || epoch_moved || smooth_scrolling || dragging
}

/// What the "Worked for …" line of an ended turn shows: how many tool calls
/// it folds (none: no toggle) and whether they are open.
#[derive(Clone, Copy, Default, Debug, PartialEq, serde::Serialize)]
pub(super) struct TurnTools {
    pub count: usize,
    pub expanded: bool,
}

/// The tool rows to leave out, and each ended turn's fold.
#[derive(Default, Debug)]
pub(super) struct TurnToolsPlan {
    pub hidden: std::collections::HashSet<String>,
    pub turns: HashMap<String, TurnTools>,
    /// The turn each foldable tool row belongs to (shown or not), by tool id.
    pub turn_of: HashMap<String, String>,
}

/// Whether an ended turn's tool row folds away. Handovers, delegations,
/// `tc switch` runs (a failed one shows its error), media and tools still
/// running or in the background stay.
pub(super) fn folds_away(t: &ToolRunInfo) -> bool {
    if matches!(t.status, ToolRunStatus::Running | ToolRunStatus::Backgrounded) {
        return false;
    }
    if matches!(t.tool.as_str(), "handover" | "delegate") {
        return false;
    }
    // A memory save or delete stays in view, so the owner can undo it.
    if t.memory_undo.is_some() {
        return false;
    }
    // A denied action stays in view as one row (Allow once is on it).
    if t.review.as_ref().is_some_and(|r| r.denied()) {
        return false;
    }
    if matches!(t.tool.as_str(), "bash" | "shell") && is_switch_command(t.command.as_deref()) {
        return false;
    }
    let set = |s: &Option<String>| s.as_deref().is_some_and(|s| !s.trim().is_empty());
    !(set(&t.media_path) || set(&t.image_path))
}

/// Folds the tool rows of every ended turn in `timeline` (sorted) that isn't
/// in `expanded` (turn ids), except those still fading out (`closing`). A
/// tool belongs to the ended turn whose span holds its start. `keep` keeps a
/// row that folds_away would fold (an image read, drawn as the image).
pub(super) fn plan_turn_tools(
    timeline: &[TimelineItem],
    expanded: impl Fn(&str) -> bool,
    closing: impl Fn(&str) -> bool,
    keep: impl Fn(&ToolRunInfo) -> bool,
) -> TurnToolsPlan {
    let ended: Vec<(&str, &str, &str)> = timeline
        .iter()
        .filter_map(|it| match it {
            TimelineItem::TurnFinished(t) => Some((t.id.as_str(), t.started_at.as_str(), t.finished_at.as_deref()?)),
            _ => None,
        })
        .collect();
    let mut plan = TurnToolsPlan::default();
    for (id, _, _) in &ended {
        plan.turns.insert(id.to_string(), TurnTools { count: 0, expanded: expanded(id) });
    }
    for it in timeline {
        let TimelineItem::Tool(t) = it else { continue };
        let at = t.started_at.as_str();
        let Some((turn, _, _)) = ended.iter().find(|(_, s, f)| *s <= at && at <= *f) else { continue };
        if !folds_away(t) || keep(t) {
            continue;
        }
        let fold = plan.turns.get_mut(*turn).expect("every ended turn has a fold");
        fold.count += 1;
        plan.turn_of.insert(t.id.clone(), turn.to_string());
        if !fold.expanded && !closing(turn) {
            plan.hidden.insert(t.id.clone());
        }
    }
    plan
}

/// How far an ended turn's fold has moved, 0 (folded) to 1 (open), eased,
/// and whether it is still moving.
fn fold_progress(expanded: bool, since: Option<Duration>, reduce_motion: bool) -> (f32, bool) {
    let settled = if expanded { 1.0 } else { 0.0 };
    match since {
        Some(d) if d < MOTION && !reduce_motion => {
            let t = ease_out(d.as_secs_f32() / MOTION.as_secs_f32());
            (if expanded { t } else { 1.0 - t }, true)
        }
        _ => (settled, false),
    }
}

impl TeaCodeApp {
    fn turn_tools_key(&self, turn_id: &str) -> String {
        format!("{}:{turn_id}", self.active_session_id.as_deref().unwrap_or_default())
    }

    pub(super) fn turn_tools_expanded(&self, turn_id: &str) -> bool {
        self.turn_tools.expanded.contains(&self.turn_tools_key(turn_id))
    }

    /// Whether `turn_id`'s tool rows are on their way out (folded just now,
    /// and still fading): they stay in the list until that is done.
    pub(super) fn turn_tools_closing(&self, turn_id: &str) -> bool {
        let key = self.turn_tools_key(turn_id);
        !self.turn_tools.expanded.contains(&key)
            && !crate::theme::reduce_motion()
            && self.turn_tools.moved.get(&key).is_some_and(|at| at.elapsed() < MOTION)
    }

    pub(super) fn toggle_turn_tools(&mut self, turn_id: &str, cx: &mut Context<Self>) {
        let key = self.turn_tools_key(turn_id);
        // The line stays where it is on screen: rows come and go below it, and
        // the chat stops following the bottom for this toggle.
        self.chat_smooth.cancel();
        let tab = self.active_tab.clone().unwrap_or(ActiveTab::Chat);
        *self.turn_tools.hold.borrow_mut() = Some(LineHold {
            pane: self.conv_key(&tab),
            offset_y: self.chat_scroll.offset().y,
            epoch: self.chat_scroll.user_epoch(),
            until: Instant::now() + HOLD,
        });
        let opening = !self.turn_tools.expanded.remove(&key);
        if opening {
            self.turn_tools.expanded.insert(key.clone());
        }
        self.turn_tools.moved.insert(key, Instant::now());
        self.details_rev += 1;
        cx.notify();
        if !opening && !crate::theme::reduce_motion() {
            // The rows fade out first; then they leave the list.
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(MOTION + Duration::from_millis(30)).await;
                let _ = this.update(cx, |app, cx| {
                    app.details_rev += 1;
                    cx.notify();
                });
            })
            .detach();
        }
    }

    /// Called every frame the conversation `pane` is drawn, with its rows
    /// already updated: while a toggled line's fold moves, puts the view back
    /// where it was, so the line stays at the same place on screen and only
    /// what lies below it moves. Returns whether the view is held, in which
    /// case the chat must not follow the bottom.
    ///
    /// Gives way as soon as the reader scrolls (the scrollbar, a jump, or a
    /// smooth scroll started by the wheel or a key): it watches for those
    /// rather than for the view moving, which its own correction (and the
    /// list measuring rows) causes.
    pub(super) fn hold_turn_line(&self, pane: &str) -> bool {
        let mut slot = self.turn_tools.hold.borrow_mut();
        let Some(hold) = slot.as_ref().filter(|h| h.pane == pane) else { return false };
        let released = hold_released(
            Instant::now() >= hold.until,
            self.chat_scroll.user_epoch() != hold.epoch,
            self.chat_smooth.target().is_some(),
            self.chat_scroll.list().is_scrollbar_dragging(),
        );
        if released {
            *slot = None;
            return false;
        }
        let want = px(held_offset(f32::from(hold.offset_y), f32::from(self.chat_scroll.max_offset().y)));
        if (self.chat_scroll.offset().y - want).abs() > px(0.5) {
            self.chat_scroll.hold_offset(point(px(0.), want));
        }
        self.motion_live.set(true);
        true
    }

    /// How open `turn_id`'s fold looks now, 0 to 1 (see `fold_progress`).
    /// Asks for frames while it moves.
    fn turn_tools_progress(&self, turn_id: &str) -> f32 {
        let key = self.turn_tools_key(turn_id);
        let expanded = self.turn_tools.expanded.contains(&key);
        let since = self.turn_tools.moved.get(&key).map(Instant::elapsed);
        let (p, moving) = fold_progress(expanded, since, crate::theme::reduce_motion());
        if moving {
            self.motion_live.set(true);
        }
        p
    }

    /// A tool row of an ended turn, fading and sliding in as the turn opens
    /// and out as it folds. Settled: the row as it is.
    pub(super) fn turn_tools_row(&self, turn_id: &str, el: AnyElement) -> AnyElement {
        let p = self.turn_tools_progress(turn_id);
        if p >= 1.0 {
            return el;
        }
        // The row is clipped to its own box and slides down from under its top
        // edge, so the rows seem to come out from under the line above them (the
        // line never moves); folding takes them back under.
        div()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .overflow_hidden()
            .child(div().relative().w_full().flex().flex_col().top(px((p - 1.0) * SLIDE)).opacity(p).child(el))
            .into_any_element()
    }

    /// An ended turn's line: "Worked for … ∙ 14 tool calls ∙ Burnt …", and a
    /// caret that opens or folds its tool calls when it folds any.
    pub(super) fn render_turn_finished_line(&self, turn: &TurnInfo, tools: TurnTools, cx: &mut Context<Self>) -> AnyElement {
        let duration_secs = turn
            .duration_ms
            .map(|ms| ms / 1000)
            .or_else(|| {
                let s = parse_rfc3339(&turn.started_at)?;
                let f = parse_rfc3339(turn.finished_at.as_deref()?)?;
                Some((f - s).max(0) as u64)
            })
            .unwrap_or(0);
        let text = crate::util::format_turn_subtext_with_tools(
            false,
            duration_secs,
            tools.count,
            turn.tokens_used,
            turn.usage_percent,
            turn.usage_label.as_deref(),
        );
        let line = div()
            .id(SharedString::from(format!("turn-subtext-{}", turn.id)))
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            // Closer to the reply it opens than to the message above.
            .mt(px(-6.0))
            .mb(px(-2.0))
            .px(px(2.0))
            .flex()
            .items_center()
            .gap(px(4.0))
            .text_size(px(11.5))
            .text_color(colors::TEXT_MUTED())
            .child(div().min_w_0().child(text));
        if tools.count == 0 {
            return line.into_any_element();
        }
        let turn_id = turn.id.clone();
        // › turning to ˅ as the fold opens.
        let angle = FRAC_PI_2 * self.turn_tools_progress(&turn.id);
        let caret = icon(Icon::CaretRight, 11.0, colors::TEXT_MUTED()).with_transformation(Transformation::rotate(radians(angle)));
        line.cursor_pointer()
            .hover(|s| s.text_color(colors::TEXT_SECONDARY()))
            .tooltip(tooltip(if tools.expanded { "Hide tool calls" } else { "Show tool calls" }, None))
            .child(caret)
            .on_click(cx.listener(move |this, _ev, _w, cx| this.toggle_turn_tools(&turn_id, cx)))
            .into_any_element()
    }

    /// Why a turn failed, where it ended: below what the model got to say.
    pub(super) fn render_turn_error(&self, turn_id: &str, error: &str) -> AnyElement {
        div()
            .id(SharedString::from(format!("turn-error-{turn_id}")))
            .w_full()
            .min_w_0()
            .px(px(2.0))
            .text_size(px(12.5))
            .text_color(colors::ACCENT_RED())
            .child(SharedString::from(format!("Turn failed: {}", error.trim())))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(id: &str, tool: &str, at: &str, over: serde_json::Value) -> TimelineItem {
        let mut v = serde_json::json!({
            "id": id, "sessionId": "s", "tool": tool, "title": id, "status": "completed",
            "command": null, "logPath": null, "exitCode": 0,
            "startedAt": format!("2026-01-01T00:00:{at}Z"), "finishedAt": null,
        });
        for (k, val) in over.as_object().unwrap() {
            v[k] = val.clone();
        }
        TimelineItem::Tool(serde_json::from_value(v).unwrap())
    }

    fn bash(id: &str, at: &str) -> TimelineItem {
        tool(id, "bash", at, serde_json::json!({ "command": "ls" }))
    }

    fn turn(id: &str, from: &str, to: Option<&str>) -> TurnInfo {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "startedAt": format!("2026-01-01T00:00:{from}Z"),
            "finishedAt": to.map(|t| format!("2026-01-01T00:00:{t}Z")),
        }))
        .unwrap()
    }

    fn hidden(plan: &TurnToolsPlan) -> Vec<String> {
        let mut v: Vec<String> = plan.hidden.iter().cloned().collect();
        v.sort();
        v
    }

    #[test]
    fn an_ended_turn_folds_its_tool_calls() {
        let tl = vec![
            bash("a", "01"),
            bash("b", "02"),
            tool("img", "read", "03", serde_json::json!({ "mediaPath": "shot.png" })),
            bash("c", "04"),
            TimelineItem::TurnFinished(turn("t1", "00", Some("05"))),
        ];
        let plan = plan_turn_tools(&tl, |_| false, |_| false, |_| false);
        assert_eq!(hidden(&plan), ["a", "b", "c"]);
        assert_eq!(plan.turns["t1"], TurnTools { count: 3, expanded: false });

        // Opened: counted, nothing hidden.
        let plan = plan_turn_tools(&tl, |id| id == "t1", |_| false, |_| false);
        assert!(plan.hidden.is_empty());
        assert_eq!(plan.turns["t1"], TurnTools { count: 3, expanded: true });

        // A row the caller keeps (an image read) isn't counted.
        let plan = plan_turn_tools(&tl, |_| false, |_| false, |t| t.id == "b");
        assert_eq!(hidden(&plan), ["a", "c"]);
        assert_eq!(plan.turns["t1"].count, 2);
    }

    #[test]
    fn a_memory_change_stays_in_view_to_undo_it() {
        let tl = vec![
            tool("m", "memory", "01", serde_json::json!({ "memoryUndo": { "id": "mem-1" } })),
            tool("u", "memory", "02", serde_json::json!({ "memoryUndo": { "id": "mem-2", "undone": true } })),
            tool("l", "memory", "03", serde_json::json!({})),
            TimelineItem::TurnFinished(turn("t1", "00", Some("04"))),
        ];
        let plan = plan_turn_tools(&tl, |_| false, |_| false, |_| false);
        assert_eq!(hidden(&plan), ["l"]);
    }

    #[test]
    fn a_denied_action_stays_as_one_row() {
        let denied = serde_json::json!({ "review": { "by": "teacode", "decision": "deny", "reason": "kills the daemon" } });
        let allowed = serde_json::json!({ "review": { "by": "teacode", "decision": "allow", "fastPath": "read-only" } });
        let TimelineItem::Tool(d) = tool("d", "bash", "01", denied) else { unreachable!() };
        let TimelineItem::Tool(a) = tool("a", "bash", "02", allowed) else { unreachable!() };
        assert!(!folds_away(&d));
        assert!(folds_away(&a));
        assert_eq!(a.review.unwrap().summary(), "Approved by teacode reviewer · read-only");
    }

    #[test]
    fn handoffs_and_live_tools_stay() {
        let tl = vec![
            bash("a", "01"),
            tool("sw", "bash", "02", serde_json::json!({ "command": "tc switch abcd2345" })),
            tool("h", "handover", "02", serde_json::json!({})),
            tool("d", "delegate", "03", serde_json::json!({})),
            tool("bg", "bash", "03", serde_json::json!({ "status": "backgrounded", "command": "npm run dev" })),
            tool("run", "bash", "04", serde_json::json!({ "status": "running" })),
            tool("f", "bash", "04", serde_json::json!({ "status": "failed", "exitCode": 1 })),
            TimelineItem::TurnFinished(turn("t1", "00", Some("05"))),
        ];
        let plan = plan_turn_tools(&tl, |_| false, |_| false, |_| false);
        assert_eq!(hidden(&plan), ["a", "f"]);
        assert_eq!(plan.turns["t1"].count, 2);
    }

    #[test]
    fn a_running_turn_and_tools_outside_turns_are_untouched() {
        let tl = vec![
            bash("old", "01"),
            TimelineItem::TurnFinished(turn("t1", "00", Some("02"))),
            bash("between", "03"),
            TimelineItem::TurnActive { id: "t2".into(), started_at: "2026-01-01T00:00:04Z".into() },
            bash("live", "05"),
        ];
        let plan = plan_turn_tools(&tl, |_| false, |_| false, |_| false);
        assert_eq!(hidden(&plan), ["old"]);
        assert_eq!(plan.turns.len(), 1);

        // A turn with no tool calls has nothing to open.
        let tl = vec![TimelineItem::TurnFinished(turn("t3", "00", Some("02")))];
        assert_eq!(plan_turn_tools(&tl, |_| false, |_| false, |_| false).turns["t3"].count, 0);
    }

    #[test]
    fn each_tool_goes_to_its_own_turn() {
        let tl = vec![
            bash("a", "01"),
            TimelineItem::TurnFinished(turn("t1", "00", Some("02"))),
            bash("b", "04"),
            bash("c", "05"),
            TimelineItem::TurnFinished(turn("t2", "03", Some("06"))),
        ];
        let plan = plan_turn_tools(&tl, |id| id == "t1", |_| false, |_| false);
        assert_eq!(hidden(&plan), ["b", "c"]);
        assert_eq!(plan.turns["t1"], TurnTools { count: 1, expanded: true });
        assert_eq!(plan.turns["t2"], TurnTools { count: 2, expanded: false });
    }

    fn user(id: &str, at: &str) -> TimelineItem {
        TimelineItem::User(
            serde_json::from_value(serde_json::json!({
                "id": id, "text": "hi", "mentions": [], "timestamp": format!("2026-01-01T00:00:{at}Z"),
            }))
            .unwrap(),
        )
    }

    fn section(id: &str, at: &str) -> TimelineItem {
        let at = format!("2026-01-01T00:00:{at}Z");
        TimelineItem::Section(
            serde_json::from_value(serde_json::json!({
                "id": id, "path": "p", "displayPath": "p", "content": "", "pinned": false,
                "agentId": null, "subagentId": null, "createdAt": at, "updatedAt": at,
            }))
            .unwrap(),
        )
    }

    fn label(it: &TimelineItem) -> String {
        match it {
            TimelineItem::User(u) => format!("user:{}", u.id),
            TimelineItem::Section(s) => format!("section:{}", s.id),
            TimelineItem::Tool(t) => format!("tool:{}", t.id),
            TimelineItem::TurnFinished(t) => format!("line:{}", t.id),
            TimelineItem::TurnFailed(t) => format!("error:{}", t.id),
            TimelineItem::TurnActive { id, .. } => format!("active:{id}"),
            _ => "other".into(),
        }
    }

    fn order(mut tl: Vec<TimelineItem>) -> Vec<String> {
        TimelineItem::sort(&mut tl);
        tl.iter().map(label).collect()
    }

    #[test]
    fn the_line_opens_the_turn_above_the_models_output() {
        // The user message, then the line, then what the model did, in order.
        let tl = vec![
            section("s2", "07"),
            bash("a", "03"),
            section("s1", "02"),
            TimelineItem::TurnFinished(turn("t1", "01", Some("09"))),
            user("u1", "00"),
        ];
        assert_eq!(order(tl), ["user:u1", "line:t1", "section:s1", "tool:a", "section:s2"]);

        // Output stamped the instant the turn began still comes after its line;
        // a running turn takes the same place its line will have.
        let tl = vec![bash("a", "01"), section("s1", "01"), TimelineItem::TurnFinished(turn("t1", "01", Some("09"))), user("u1", "00")];
        assert_eq!(order(tl), ["user:u1", "line:t1", "tool:a", "section:s1"]);
        let tl = vec![
            bash("a", "01"),
            TimelineItem::TurnActive { id: "t1".into(), started_at: "2026-01-01T00:00:01Z".into() },
            user("u1", "00"),
        ];
        assert_eq!(order(tl), ["user:u1", "active:t1", "tool:a"]);
    }

    #[test]
    fn a_turn_without_tool_calls_keeps_its_line_in_place() {
        let tl = vec![section("s1", "02"), TimelineItem::TurnFinished(turn("t1", "01", Some("03"))), user("u1", "00")];
        assert_eq!(order(tl), ["user:u1", "line:t1", "section:s1"]);
    }

    #[test]
    fn a_failed_turn_says_why_after_what_the_model_said() {
        let mut failed = turn("t1", "01", Some("09"));
        failed.error = Some("Rate limited".into());
        let tl = vec![
            TimelineItem::TurnFailed(failed.clone()),
            section("s1", "05"),
            TimelineItem::TurnFinished(failed),
            user("u1", "00"),
        ];
        assert_eq!(order(tl), ["user:u1", "line:t1", "section:s1", "error:t1"]);
    }

    #[test]
    fn each_folded_row_knows_its_turn_and_a_folding_turn_keeps_them() {
        let tl = vec![
            TimelineItem::TurnFinished(turn("t1", "00", Some("05"))),
            bash("a", "01"),
            tool("h", "handover", "02", serde_json::json!({})),
            bash("b", "03"),
        ];
        let plan = plan_turn_tools(&tl, |_| false, |_| false, |_| false);
        assert_eq!(hidden(&plan), ["a", "b"]);
        assert_eq!(plan.turn_of.get("a").map(String::as_str), Some("t1"));
        assert!(!plan.turn_of.contains_key("h"));

        // Folded just now: the rows stay, fading, until the fold is done.
        let plan = plan_turn_tools(&tl, |_| false, |id| id == "t1", |_| false);
        assert!(plan.hidden.is_empty());
        assert_eq!(plan.turns["t1"], TurnTools { count: 2, expanded: false });
    }

    #[test]
    fn the_held_view_keeps_the_line_in_place_and_stays_inside_the_content() {
        // Opening grows the content: the offset stays what it was.
        assert_eq!(held_offset(-300.0, 900.0), -300.0);
        assert_eq!(held_offset(0.0, 900.0), 0.0);
        // At the end of the chat, then folding: content shrank, so the end is as near as it gets.
        assert_eq!(held_offset(-300.0, 120.0), -120.0);
        assert_eq!(held_offset(-300.0, 0.0), 0.0);
        // Never positive (past the top), whatever the inputs.
        assert_eq!(held_offset(25.0, 100.0), 0.0);
        assert_eq!(held_offset(-10.0, -5.0), 0.0);
    }

    #[test]
    fn the_hold_gives_way_to_the_reader() {
        assert!(!hold_released(false, false, false, false));
        // Time up, a scrollbar or jump (the epoch moved), a wheel or key glide, a thumb drag.
        assert!(hold_released(true, false, false, false));
        assert!(hold_released(false, true, false, false));
        assert!(hold_released(false, false, true, false));
        assert!(hold_released(false, false, false, true));
        // It outlasts the fold's motion and the removal of folded rows after it.
        assert!(HOLD > MOTION + Duration::from_millis(30));
    }

    #[test]
    fn the_fold_eases_over_its_motion_and_snaps_with_reduced_motion() {
        let ms = Duration::from_millis;
        // Opening grows 0 to 1, folding shrinks 1 to 0, both eased and moving.
        assert_eq!(fold_progress(true, Some(ms(0)), false), (0.0, true));
        let (mid, moving) = fold_progress(true, Some(ms(60)), false);
        assert!(moving && mid > 0.3 && mid < 1.0, "{mid}");
        let (mid, moving) = fold_progress(false, Some(ms(60)), false);
        assert!(moving && mid > 0.0 && mid < 0.7, "{mid}");
        // Settled, or never moved: where it is.
        assert_eq!(fold_progress(true, Some(MOTION), false), (1.0, false));
        assert_eq!(fold_progress(false, Some(MOTION), false), (0.0, false));
        assert_eq!(fold_progress(true, None, false), (1.0, false));
        assert_eq!(fold_progress(false, None, false), (0.0, false));
        // Reduced motion: an instant toggle.
        assert_eq!(fold_progress(true, Some(ms(10)), true), (1.0, false));
        assert_eq!(fold_progress(false, Some(ms(10)), true), (0.0, false));
    }
}
