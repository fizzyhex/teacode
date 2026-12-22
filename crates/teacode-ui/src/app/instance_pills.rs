//! Subagent instance pills: `@agent:"sub-<id>"` (see `crate::mentions`) reads
//! `@Subagent #N`, numbered by spawn order among the session's subagents.
//! The `@` picker lists the session's instances in their own section; a
//! message that starts with one goes to that subagent (the daemon routes it),
//! so its tab comes forward.

use super::*;
use crate::mentions;

/// One subagent instance as the `@` picker offers it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct InstanceHit {
    pub id: String,
    /// `Subagent #N`
    pub label: String,
    pub title: String,
    pub running: bool,
}

/// The session's instances matching `query` (against the label and the
/// title), in spawn order.
pub(super) fn instance_hits(subagents: &[SubagentDetail], query: &str) -> Vec<InstanceHit> {
    let q = query.trim().to_lowercase();
    let pairs: Vec<(&str, &str)> = subagents.iter().map(|s| (s.id.as_str(), s.created_at.as_str())).collect();
    let mut ordered: Vec<&SubagentDetail> = subagents.iter().collect();
    ordered.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    ordered
        .into_iter()
        .map(|s| InstanceHit {
            id: s.id.clone(),
            label: mentions::instance_label(pairs.iter().copied(), &s.id),
            title: s.title.clone(),
            running: s.status == "running",
        })
        .filter(|h| q.is_empty() || h.label.to_lowercase().contains(&q) || h.title.to_lowercase().contains(&q))
        .collect()
}

/// The instance canonical `text` starts with (only whitespace before it), if any.
pub(super) fn leading_instance(text: &str) -> Option<String> {
    match mentions::scan_handles(text).into_iter().next()? {
        mentions::AnyHandle::Agent(t) if text[..t.range.start].trim().is_empty() => Some(t.subagent_id),
        _ => None,
    }
}

impl TeaCodeApp {
    /// A pill label for each instance handle, against the active session's subagents.
    pub(super) fn instance_labeler(&self) -> impl Fn(&str) -> String + 'static {
        self.instance_labeler_for(self.active_session_id.as_deref().unwrap_or_default())
    }

    /// `instance_labeler` for session `sid`.
    pub(super) fn instance_labeler_for(&self, sid: &str) -> impl Fn(&str) -> String + 'static {
        let subs: Vec<(String, String)> = self
            .session_details
            .get(sid)
            .map(|d| d.subagents.iter().map(|s| (s.id.clone(), s.created_at.clone())).collect())
            .unwrap_or_default();
        move |id| mentions::instance_label(subs.iter().map(|(i, c)| (i.as_str(), c.as_str())), id)
    }

    /// An instance's title, for its pill's tooltip.
    pub(super) fn instance_title(&self, subagent_id: &str) -> Option<String> {
        self.active_detail()?.subagents.iter().find(|s| s.id == subagent_id).map(|s| s.title.clone())
    }

    /// The `@` picker's Subagents section (Insert mode only).
    pub(super) fn picker_instances(&self, mode: &PickerMode, query: &str) -> Vec<InstanceHit> {
        if !matches!(mode, PickerMode::Insert { .. }) {
            return Vec::new();
        }
        self.active_detail().map(|d| instance_hits(&d.subagents, query)).unwrap_or_default()
    }

    pub(super) fn picker_instance_items(&self) -> Vec<InstanceHit> {
        match &self.picker {
            Some(p) => self.picker_instances(&p.mode, &p.query),
            None => Vec::new(),
        }
    }

    /// Puts the instance's pill where the `@query` was.
    pub(super) fn choose_instance(&mut self, hit: InstanceHit, window: &mut Window, cx: &mut Context<Self>) {
        let Some(picker) = self.picker.take() else { return };
        if let PickerMode::Insert { range } = picker.mode {
            let handle = mentions::format_agent_handle(&hit.id);
            self.composer_x.sticky_at = None;
            self.chat_input.update(cx, |i, cx| i.insert_pill(range, &handle, &hit.label, cx));
        }
        self.focus_composer(window, cx);
        cx.notify();
    }

    /// A message that starts with an instance pill goes to that subagent: show its tab.
    pub(super) fn follow_instance_send(&mut self, canonical: &str, cx: &mut Context<Self>) {
        let Some(id) = leading_instance(canonical) else { return };
        if self.active_subagent_id() == Some(id.as_str()) {
            return;
        }
        if !self.active_detail().is_some_and(|d| d.subagents.iter().any(|s| s.id == id)) {
            return;
        }
        if let Some(sid) = self.active_session_id.clone() {
            self.closed_subagent_tabs.remove(&(sid, id.clone()));
        }
        self.active_tab = Some(ActiveTab::Subagent(id));
        cx.notify();
    }

    /// The automation script's `tab <tab_id>` (`<session>:chat`, `<session>:sub:<id>`).
    pub(crate) fn automation_focus_tab(&mut self, tab_id: &str, cx: &mut Context<Self>) -> bool {
        self.focus_tab_by_id(tab_id, cx)
    }

    pub(super) fn render_instance_row(
        &self,
        hit: &InstanceHit,
        highlighted: bool,
        live: bool,
        id: SharedString,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let chosen = hit.clone();
        div()
            .id(id)
            .mx(px(4.))
            .px(px(8.))
            .py(px(6.))
            .rounded(px(6.))
            .when(highlighted, |d| d.bg(colors::BG_ACTIVE()))
            .flex()
            .items_center()
            .gap(px(8.))
            .when(live, |d| {
                d.cursor_pointer()
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .on_click(cx.listener(move |this, _ev, window, cx| this.choose_instance(chosen.clone(), window, cx)))
            })
            .child(div().w(px(15.)).flex().justify_center().child(icon(Icon::Sparkle, 14.0, colors::ACCENT_BLUE())))
            .child(div().flex_shrink_0().text_size(px(12.5)).text_color(colors::TEXT_PRIMARY()).child(hit.label.clone()))
            .child(div().flex_1().min_w_0().truncate().text_size(px(11.5)).text_color(colors::TEXT_MUTED()).child(hit.title.clone()))
            .when(hit.running, |d| d.child(div().size(px(5.)).rounded_full().bg(colors::ACCENT_GREEN())))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sub(id: &str, title: &str, created: &str, status: &str) -> SubagentDetail {
        serde_json::from_value(serde_json::json!({
            "id": id, "sessionId": "s", "title": title, "model": "p/m", "prompt": "p",
            "status": status, "createdAt": created,
        }))
        .unwrap()
    }

    #[test]
    fn instances_are_numbered_by_spawn_order_and_filtered() {
        let subs = vec![sub("bbb", "Review the parser", "2026-01-02", "completed"), sub("aaa", "Research caching", "2026-01-01", "running")];
        let all = instance_hits(&subs, "");
        assert_eq!(all.iter().map(|h| h.label.as_str()).collect::<Vec<_>>(), vec!["Subagent #1", "Subagent #2"]);
        assert_eq!(all[0].id, "aaa");
        assert!(all[0].running && !all[1].running);
        assert_eq!(instance_hits(&subs, "parser").iter().map(|h| h.id.as_str()).collect::<Vec<_>>(), vec!["bbb"]);
        assert_eq!(instance_hits(&subs, "#2")[0].id, "bbb");
        assert_eq!(instance_hits(&subs, "sub").len(), 2);
        assert!(instance_hits(&subs, "zzz").is_empty());
    }

    #[test]
    fn only_a_leading_instance_routes() {
        assert_eq!(leading_instance("  @agent:\"sub-aaa\" check this").as_deref(), Some("aaa"));
        assert_eq!(leading_instance("ask @agent:\"sub-aaa\" later"), None);
        assert_eq!(leading_instance("@model:\"p/m\" @agent:\"sub-aaa\" hi"), None);
        assert_eq!(leading_instance("plain"), None);
    }
}
