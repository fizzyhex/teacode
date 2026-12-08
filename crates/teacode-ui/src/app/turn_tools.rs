//! An ended turn's tool calls fold into its "Worked for …" line: the line
//! counts them and opens them again, in place, on a click. A running turn
//! shows its tools live. Text, handovers, delegations, media, asks, errors
//! and tools still running in the background always stay in view.

use super::*;

/// Which turns' tools the reader opened, by `session:turn`. Only for this
/// run of the app: every turn starts folded.
#[derive(Default)]
pub(super) struct TurnToolsUi {
    expanded: std::collections::HashSet<String>,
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
    if matches!(t.tool.as_str(), "bash" | "shell") && is_switch_command(t.command.as_deref()) {
        return false;
    }
    let set = |s: &Option<String>| s.as_deref().is_some_and(|s| !s.trim().is_empty());
    !(set(&t.media_path) || set(&t.image_path))
}

/// Folds the tool rows of every ended turn in `timeline` (sorted) that isn't
/// in `expanded` (turn ids). A tool belongs to the ended turn whose span
/// holds its start. `keep` keeps a row that folds_away would fold (an image
/// read, drawn as the image).
pub(super) fn plan_turn_tools(
    timeline: &[TimelineItem],
    expanded: impl Fn(&str) -> bool,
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
        if !fold.expanded {
            plan.hidden.insert(t.id.clone());
        }
    }
    plan
}

impl TeaCodeApp {
    fn turn_tools_key(&self, turn_id: &str) -> String {
        format!("{}:{turn_id}", self.active_session_id.as_deref().unwrap_or_default())
    }

    pub(super) fn turn_tools_expanded(&self, turn_id: &str) -> bool {
        self.turn_tools.expanded.contains(&self.turn_tools_key(turn_id))
    }

    pub(super) fn toggle_turn_tools(&mut self, turn_id: &str, cx: &mut Context<Self>) {
        let key = self.turn_tools_key(turn_id);
        if !self.turn_tools.expanded.remove(&key) {
            self.turn_tools.expanded.insert(key);
        }
        self.details_rev += 1;
        cx.notify();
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
            .my(px(-4.0))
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
        let caret = if tools.expanded { Icon::CaretDown } else { Icon::CaretRight };
        line.cursor_pointer()
            .hover(|s| s.text_color(colors::TEXT_SECONDARY()))
            .tooltip(tooltip(if tools.expanded { "Hide tool calls" } else { "Show tool calls" }, None))
            .child(icon(caret, 11.0, colors::TEXT_MUTED()))
            .on_click(cx.listener(move |this, _ev, _w, cx| this.toggle_turn_tools(&turn_id, cx)))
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
        let plan = plan_turn_tools(&tl, |_| false, |_| false);
        assert_eq!(hidden(&plan), ["a", "b", "c"]);
        assert_eq!(plan.turns["t1"], TurnTools { count: 3, expanded: false });

        // Opened: counted, nothing hidden.
        let plan = plan_turn_tools(&tl, |id| id == "t1", |_| false);
        assert!(plan.hidden.is_empty());
        assert_eq!(plan.turns["t1"], TurnTools { count: 3, expanded: true });

        // A row the caller keeps (an image read) isn't counted.
        let plan = plan_turn_tools(&tl, |_| false, |t| t.id == "b");
        assert_eq!(hidden(&plan), ["a", "c"]);
        assert_eq!(plan.turns["t1"].count, 2);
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
        let plan = plan_turn_tools(&tl, |_| false, |_| false);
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
        let plan = plan_turn_tools(&tl, |_| false, |_| false);
        assert_eq!(hidden(&plan), ["old"]);
        assert_eq!(plan.turns.len(), 1);

        // A turn with no tool calls has nothing to open.
        let tl = vec![TimelineItem::TurnFinished(turn("t3", "00", Some("02")))];
        assert_eq!(plan_turn_tools(&tl, |_| false, |_| false).turns["t3"].count, 0);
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
        let plan = plan_turn_tools(&tl, |id| id == "t1", |_| false);
        assert_eq!(hidden(&plan), ["b", "c"]);
        assert_eq!(plan.turns["t1"], TurnTools { count: 1, expanded: true });
        assert_eq!(plan.turns["t2"], TurnTools { count: 2, expanded: false });
    }
}
