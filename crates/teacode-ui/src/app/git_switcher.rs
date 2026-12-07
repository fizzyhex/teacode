//! The branch / worktree switcher beside the working-directory chip.
//!
//! It only shows when the session's working directory is inside a git
//! repository. The popover lists the repository's worktrees and local
//! branches, and turns whatever you type into "new worktree" / "new branch"
//! actions, so spinning up an isolated checkout for the agent is: open, type a
//! name, Enter. All git work happens in the daemon (`git.*` RPCs).

use super::*;
use crate::protocol::{GitBranch, GitStatus, GitWorktree};
use crate::util::{relative_from, sanitize_branch_name};

pub(super) struct GitPicker {
    pub anchor: Point<Pixels>,
    pub highlighted: usize,
    /// A worktree whose remove button was clicked once and awaits a second click.
    pub confirm_remove: Option<String>,
}

#[derive(Clone)]
pub(super) enum GitEntry {
    /// Add a worktree (a separate folder) for this branch and move the session there.
    NewWorktree { branch: String, exists: bool },
    /// Create the branch and check it out in the current folder.
    NewBranch(String),
    Worktree(GitWorktree),
    Branch(GitBranch),
}

impl GitEntry {
    fn selectable(&self) -> bool {
        !matches!(self, GitEntry::Worktree(w) if w.is_current)
    }
}

fn matches_query(hay: &str, q: &str) -> bool {
    q.is_empty() || hay.to_lowercase().contains(&q.to_lowercase())
}

fn short_path(p: &str) -> String {
    let home = dirs_home();
    match home {
        Some(h) if p.to_lowercase().starts_with(&h.to_lowercase()) => format!("~{}", &p[h.len()..]),
        _ => p.to_string(),
    }
}

/// A worktree path as people think of it: relative to the folder holding the
/// main checkout (`acme-web.worktrees/feat-x`), else shortened with `~`.
fn worktree_label(path: &str, main_root: Option<&str>) -> String {
    if let Some(parent) = main_root.and_then(|m| Path::new(m).parent()) {
        if let Ok(rel) = Path::new(path).strip_prefix(parent) {
            let rel = rel.to_string_lossy().to_string();
            if !rel.is_empty() {
                return rel;
            }
        }
    }
    short_path(path)
}

fn dirs_home() -> Option<String> {
    std::env::var("USERPROFILE").ok().or_else(|| std::env::var("HOME").ok()).filter(|h| !h.is_empty())
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

impl TeaCodeApp {
    // -----------------------------------------------------------------------
    // State
    // -----------------------------------------------------------------------

    /// The repo status for the active working directory, if it is a repo.
    pub(super) fn active_git(&self) -> Option<&GitStatus> {
        let st = self.git_status.as_ref()?;
        let want = self.active_cwd.as_deref().map(normalize_cwd_key);
        let have = st.cwd.as_deref().map(normalize_cwd_key);
        (st.is_repo && want == have).then_some(st)
    }

    /// Ask the daemon about the active directory. `force` re-asks even when the
    /// directory has not changed (after a turn, or when the popover opens).
    pub(super) fn refresh_git_status(&mut self, force: bool) {
        if !self.connected {
            return;
        }
        let key = self.active_cwd.as_deref().map(normalize_cwd_key).unwrap_or_default();
        if !force && self.git_status_key.as_deref() == Some(key.as_str()) {
            return;
        }
        self.git_status_key = Some(key);
        self.client.call("git.status", "git.status", json!({ "cwd": self.active_cwd }));
    }

    pub(super) fn handle_git_response(&mut self, tag: &str, result: Result<serde_json::Value, String>, cx: &mut Context<Self>) {
        let was_busy = self.git_busy.take();
        let val = match result {
            Ok(v) => v,
            Err(e) => {
                if tag != "git.status" {
                    let what = was_busy.unwrap_or_else(|| "Git".into());
                    self.toast(format!("{what} failed: {e}"), true, cx);
                    self.refresh_git_status(true);
                }
                cx.notify();
                return;
            }
        };
        match tag {
            "git.createWorktree" => {
                let path = val.get("path").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                let branch = val.get("branch").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                if path.is_empty() {
                    return;
                }
                // Keep the agent in the same subfolder it was in, when the new checkout has it.
                let prefix = self.active_git().map(|g| g.prefix.clone()).unwrap_or_default();
                let target = if prefix.is_empty() {
                    path.clone()
                } else {
                    let p = Path::new(&path).join(prefix.trim_end_matches('/'));
                    if p.is_dir() { p.to_string_lossy().to_string() } else { path.clone() }
                };
                self.git_picker = None;
                self.apply_cwd(Some(target), cx);
                self.toast(format!("Worktree ready on {branch}"), false, cx);
            }
            _ => {
                if let Ok(st) = serde_json::from_value::<GitStatus>(val) {
                    let same = st.cwd.as_deref().map(normalize_cwd_key) == self.active_cwd.as_deref().map(normalize_cwd_key);
                    if same {
                        if tag == "git.switch" || tag == "git.createBranch" {
                            if let Some(b) = &st.branch {
                                self.toast(format!("Switched to {b}"), false, cx);
                            }
                            self.git_picker = None;
                        } else if tag == "git.removeWorktree" {
                            self.toast("Worktree removed", false, cx);
                        }
                        self.git_status = Some(st);
                        if self.git_picker.is_some() {
                            let n = self.git_picker_entries(cx).len();
                            if let Some(p) = &mut self.git_picker {
                                p.highlighted = p.highlighted.min(n.saturating_sub(1));
                            }
                        }
                    }
                }
            }
        }
        cx.notify();
    }

    pub(super) fn open_git_picker(&mut self, anchor: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        self.picker = None;
        self.context_menu = None;
        self.cwd_picker = None;
        self.git_input.update(cx, |i, cx| i.clear(cx));
        self.git_picker = Some(GitPicker { anchor, highlighted: 0, confirm_remove: None });
        self.reset_git_highlight(cx);
        self.refresh_git_status(true);
        let h = self.git_input.read(cx).focus_handle.clone();
        h.focus(window, cx);
        cx.notify();
    }

    pub(super) fn close_git_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.git_picker = None;
        self.focus_composer(window, cx);
        cx.notify();
    }

    /// Rows of the popover, in display (and keyboard) order.
    pub(super) fn git_picker_entries(&self, cx: &Context<Self>) -> Vec<GitEntry> {
        let Some(st) = self.active_git() else { return Vec::new() };
        let raw = self.git_input.read(cx).value().trim().to_string();
        let name = sanitize_branch_name(&raw);
        let mut out = Vec::new();

        if !name.is_empty() {
            let existing = st.branches.iter().find(|b| b.name == name);
            let checked_out = existing.is_some_and(|b| b.worktree_path.is_some());
            if !checked_out {
                out.push(GitEntry::NewWorktree { branch: name.clone(), exists: existing.is_some() });
            }
            if existing.is_none() {
                out.push(GitEntry::NewBranch(name.clone()));
            }
        }

        let mut wts: Vec<&GitWorktree> = st
            .worktrees
            .iter()
            .filter(|w| matches_query(w.branch.as_deref().unwrap_or(""), &raw) || matches_query(&w.path, &raw))
            .collect();
        // Current first, then main, then the rest in git's order.
        wts.sort_by_key(|w| (!w.is_current, !w.is_main));
        out.extend(wts.into_iter().cloned().map(GitEntry::Worktree));

        out.extend(
            st.branches
                .iter()
                .filter(|b| b.worktree_path.is_none() && matches_query(&b.name, &raw))
                .take(40)
                .cloned()
                .map(GitEntry::Branch),
        );
        out
    }

    fn agent_busy_guard(&mut self, cx: &mut Context<Self>) -> bool {
        if self.is_active_streaming() {
            self.toast("The agent is working in this folder — stop it first, or use a new worktree", true, cx);
            return true;
        }
        false
    }

    fn git_call(&mut self, method: &str, busy: &str, params: serde_json::Value, cx: &mut Context<Self>) {
        if self.git_busy.is_some() {
            return;
        }
        self.git_busy = Some(busy.to_string());
        self.client.call(method, method, params);
        cx.notify();
    }

    pub(super) fn activate_git_entry(&mut self, entry: GitEntry, in_worktree: bool, window: &mut Window, cx: &mut Context<Self>) {
        let cwd = self.active_cwd.clone();
        match entry {
            GitEntry::NewWorktree { branch, .. } => {
                self.git_call(
                    "git.createWorktree",
                    "Creating worktree",
                    json!({ "cwd": cwd, "branch": branch }),
                    cx,
                );
            }
            GitEntry::NewBranch(branch) => {
                if in_worktree {
                    return self.activate_git_entry(GitEntry::NewWorktree { branch, exists: false }, false, window, cx);
                }
                if self.agent_busy_guard(cx) {
                    return;
                }
                self.git_call("git.createBranch", "Creating branch", json!({ "cwd": cwd, "branch": branch }), cx);
            }
            GitEntry::Worktree(wt) => {
                if wt.is_current {
                    return;
                }
                let prefix = self.active_git().map(|g| g.prefix.clone()).unwrap_or_default();
                let sub = Path::new(&wt.path).join(prefix.trim_end_matches('/'));
                let target = if !prefix.is_empty() && sub.is_dir() { sub.to_string_lossy().to_string() } else { wt.path.clone() };
                self.git_picker = None;
                self.apply_cwd(Some(target), cx);
                self.focus_composer(window, cx);
            }
            GitEntry::Branch(b) => {
                if in_worktree {
                    self.git_call(
                        "git.createWorktree",
                        "Creating worktree",
                        json!({ "cwd": cwd, "branch": b.name }),
                        cx,
                    );
                    return;
                }
                if self.agent_busy_guard(cx) {
                    return;
                }
                self.git_call("git.switch", "Switching branch", json!({ "cwd": cwd, "branch": b.name }), cx);
            }
        }
    }

    fn remove_worktree(&mut self, path: String, cx: &mut Context<Self>) {
        if let Some(p) = &mut self.git_picker {
            p.confirm_remove = None;
        }
        let cwd = self.active_cwd.clone();
        self.git_call("git.removeWorktree", "Removing worktree", json!({ "cwd": cwd, "path": path }), cx);
    }

    /// Keyboard handling while the popover is open. Returns true when handled.
    pub(super) fn git_picker_key(&mut self, key: &str, ctrl: bool, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.git_picker.is_none() {
            return false;
        }
        let entries = self.git_picker_entries(cx);
        let count = entries.len();
        let step = |from: usize, fwd: bool| -> usize {
            let mut i = from;
            for _ in 0..count {
                i = if fwd { (i + 1) % count } else { (i + count - 1) % count };
                if entries[i].selectable() {
                    return i;
                }
            }
            from
        };
        match key {
            "up" if count > 0 => {
                let hi = self.git_picker.as_ref().map(|p| p.highlighted).unwrap_or(0);
                let next = step(hi, false);
                if let Some(p) = &mut self.git_picker {
                    p.highlighted = next;
                    p.confirm_remove = None;
                }
            }
            "down" if count > 0 => {
                let hi = self.git_picker.as_ref().map(|p| p.highlighted).unwrap_or(0);
                let next = step(hi, true);
                if let Some(p) = &mut self.git_picker {
                    p.highlighted = next;
                    p.confirm_remove = None;
                }
            }
            "enter" => {
                let hi = self.git_picker.as_ref().map(|p| p.highlighted).unwrap_or(0);
                let hi = if entries.get(hi).is_some_and(|e| e.selectable()) { hi } else { step(hi, true) };
                if let Some(entry) = entries.get(hi).cloned().filter(|e| e.selectable()) {
                    self.activate_git_entry(entry, ctrl, window, cx);
                }
            }
            "escape" => self.close_git_picker(window, cx),
            _ => return false,
        }
        cx.notify();
        true
    }

    /// Keeps the highlight on a selectable row as the list changes under typing.
    pub(super) fn reset_git_highlight(&mut self, cx: &mut Context<Self>) {
        let first = self.git_picker_entries(cx).iter().position(|e| e.selectable()).unwrap_or(0);
        if let Some(p) = &mut self.git_picker {
            p.highlighted = first;
            p.confirm_remove = None;
        }
    }

    // -----------------------------------------------------------------------
    // Composer chip
    // -----------------------------------------------------------------------

    pub(super) fn render_git_chip(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let st = self.active_git()?;
        let open = self.git_picker.is_some();
        let label = match &st.branch {
            Some(b) => b.clone(),
            None if st.head.is_empty() => "no commits".into(),
            None => format!("detached @ {}", st.head),
        };
        let mut tip = match &st.branch {
            Some(b) => format!("On branch {b}"),
            None => format!("Detached HEAD at {}", st.head),
        };
        if st.is_linked_worktree {
            tip.push_str(&format!(" · worktree {}", short_path(st.root.as_deref().unwrap_or(""))));
        }
        if st.dirty > 0 {
            tip.push_str(&format!(" · {} changed file{}", st.dirty, if st.dirty == 1 { "" } else { "s" }));
        }
        if st.ahead > 0 || st.behind > 0 {
            tip.push_str(&format!(" · ↑{} ↓{}", st.ahead, st.behind));
        }
        tip.push_str(" — Click to switch branch or start a worktree");
        let accent = if st.is_linked_worktree { colors::ACCENT_PURPLE() } else { colors::ACCENT_GREEN() };
        let busy = self.git_busy.is_some();

        Some(
            div()
                .id("toggle-git")
                .flex_shrink_0()
                .h(px(28.0))
                .max_w(px(240.0))
                .px(px(8.0))
                .flex()
                .items_center()
                .gap(px(5.0))
                .rounded(px(6.0))
                .bg(if open { colors::BG_ACTIVE() } else { colors::BG_SURFACE() })
                .border_1()
                .border_color(if open { colors::BORDER_STRONG() } else { colors::BORDER_SUBTLE() })
                .cursor_pointer()
                .hover(|s| s.border_color(colors::BORDER_STRONG()).text_color(colors::TEXT_PRIMARY()))
                .text_size(px(12.0))
                .text_color(colors::TEXT_PRIMARY())
                .when(!open, |d| d.tooltip(tooltip(tip, None)))
                .on_click(cx.listener(|this, ev: &ClickEvent, window, cx| {
                    if this.git_picker.is_some() {
                        this.close_git_picker(window, cx);
                    } else {
                        let p = ev.position();
                        this.open_git_picker(point(p.x, p.y - px(16.)), window, cx);
                    }
                }))
                .child(icon(Icon::GitBranch, 13.0, accent))
                .child(div().min_w_0().truncate().child(label))
                .when(st.is_linked_worktree, |d| {
                    d.child(
                        div()
                            .flex_shrink_0()
                            .px(px(5.))
                            .rounded(px(4.))
                            .bg(pill_bg(colors::ACCENT_PURPLE()))
                            .text_size(px(10.))
                            .text_color(colors::ACCENT_PURPLE())
                            .child("worktree"),
                    )
                })
                .when(st.dirty > 0, |d| {
                    d.child(div().flex_shrink_0().size(px(6.)).rounded_full().bg(colors::ACCENT_AMBER()))
                })
                .when(busy, |d| d.opacity(0.6))
                .into_any_element(),
        )
    }

    // -----------------------------------------------------------------------
    // Popover
    // -----------------------------------------------------------------------

    fn git_section_header(label: &'static str, first: bool) -> AnyElement {
        div()
            .flex_shrink_0()
            .px(px(12.))
            .pt(px(if first { 4. } else { 10. }))
            .pb(px(3.))
            .text_size(px(10.))
            .text_color(colors::TEXT_MUTED())
            .child(label)
            .into_any_element()
    }

    pub(super) fn render_git_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let picker = self.git_picker.as_ref()?;
        let st = self.active_git()?.clone();
        let entries = self.git_picker_entries(cx);
        let raw = self.git_input.read(cx).value().trim().to_string();
        let typed_name = sanitize_branch_name(&raw);
        let base_label = st.branch.clone().unwrap_or_else(|| st.head.clone());
        let busy = self.git_busy.clone();
        let streaming = self.is_active_streaming();
        let repo_name = st
            .main_root
            .as_deref()
            .and_then(|p| Path::new(p).file_name())
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();

        let mut rows: Vec<AnyElement> = Vec::new();
        let mut last_kind = "";
        for (pos, entry) in entries.iter().enumerate() {
            let kind = match entry {
                GitEntry::NewWorktree { .. } | GitEntry::NewBranch(_) => "create",
                GitEntry::Worktree(_) => "worktrees",
                GitEntry::Branch(_) => "branches",
            };
            if kind != last_kind {
                let first = last_kind.is_empty();
                match kind {
                    "create" => rows.push(Self::git_section_header("CREATE", first)),
                    "worktrees" => rows.push(Self::git_section_header("WORKTREES", first)),
                    _ => rows.push(Self::git_section_header("BRANCHES", first)),
                }
                last_kind = kind;
            }
            let highlighted = pos == picker.highlighted;
            let entry_for_click = entry.clone();
            let group = SharedString::from(format!("git-row-{pos}"));

            let (lead, title, subtitle, accent): (Icon, String, String, Rgba) = match entry {
                GitEntry::NewWorktree { branch, exists } => (
                    Icon::Plus,
                    if *exists { format!("Open {branch} in a new worktree") } else { format!("New worktree {branch}") },
                    if *exists {
                        "Separate folder on the existing branch; the agent moves there".into()
                    } else {
                        format!("Branch from {base_label} in a separate folder; the agent moves there")
                    },
                    colors::ACCENT_PURPLE(),
                ),
                GitEntry::NewBranch(branch) => (
                    Icon::GitBranch,
                    format!("New branch {branch} here"),
                    format!("Branch from {base_label} and switch this folder to it"),
                    colors::ACCENT_GREEN(),
                ),
                GitEntry::Worktree(w) => (
                    Icon::Folder,
                    w.branch.clone().unwrap_or_else(|| format!("detached @ {}", w.head)),
                    worktree_label(&w.path, st.main_root.as_deref()),
                    if w.is_current { colors::ACCENT_BLUE() } else { colors::TEXT_SECONDARY() },
                ),
                GitEntry::Branch(b) => {
                    let age = if b.committed_at > 0 { relative_from(unix_now() - b.committed_at) } else { String::new() };
                    let sub = match (b.subject.is_empty(), age.is_empty()) {
                        (false, false) => format!("{} · {age}", b.subject),
                        (false, true) => b.subject.clone(),
                        _ => age,
                    };
                    (Icon::GitBranch, b.name.clone(), sub, colors::TEXT_SECONDARY())
                }
            };

            let selectable = entry.selectable();
            let mut row = div()
                .id(SharedString::from(format!("git-pick-{pos}")))
                .group(group.clone())
                .flex_shrink_0()
                .mx(px(4.))
                .px(px(8.))
                .py(px(6.))
                .rounded(px(6.))
                .flex()
                .items_center()
                .gap(px(9.))
                .when(highlighted && selectable, |d| d.bg(colors::BG_ACTIVE()))
                .when(selectable, |d| d.cursor_pointer().hover(|s| s.bg(colors::BG_HOVER())))
                .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                    let ctrl = ev.modifiers().control || ev.modifiers().platform;
                    this.activate_git_entry(entry_for_click.clone(), ctrl, window, cx);
                }));

            let lead_box = div()
                .flex_shrink_0()
                .size(px(24.))
                .rounded(px(6.))
                .flex()
                .items_center()
                .justify_center()
                .when(kind == "create", |d| d.bg(pill_bg(accent)).border_1().border_color(tint(accent, 0.35)))
                .child(icon(lead, 13.0, accent));
            row = row.child(lead_box).child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(1.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .min_w_0()
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(title),
                            )
                            .when_some(
                                match entry {
                                    GitEntry::Worktree(w) if w.is_main => Some(("main", colors::TEXT_MUTED())),
                                    GitEntry::Worktree(w) if w.locked => Some(("locked", colors::ACCENT_AMBER())),
                                    GitEntry::Worktree(w) if w.prunable => Some(("missing", colors::ACCENT_RED())),
                                    _ => None,
                                },
                                |d, (tag, c)| {
                                    d.child(
                                        div()
                                            .flex_shrink_0()
                                            .px(px(5.))
                                            .rounded(px(4.))
                                            .border_1()
                                            .border_color(tint(c, 0.4))
                                            .text_size(px(9.5))
                                            .text_color(c)
                                            .child(tag),
                                    )
                                },
                            ),
                    )
                    .when(!subtitle.is_empty(), |d| {
                        d.child(
                            div()
                                .truncate()
                                .when(matches!(entry, GitEntry::Worktree(_)), |d| d.font_family(MONO_FONT))
                                .text_size(px(10.5))
                                .text_color(colors::TEXT_MUTED())
                                .child(subtitle),
                        )
                    }),
            );

            // Trailing affordances.
            match entry {
                GitEntry::Worktree(w) if w.is_current => {
                    row = row.child(
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(4.))
                            .text_size(px(10.5))
                            .text_color(colors::ACCENT_GREEN())
                            .child(icon(Icon::Check, 12.0, colors::ACCENT_GREEN()))
                            .child("current"),
                    );
                }
                GitEntry::Worktree(w) if !w.is_main && !w.locked => {
                    let path = w.path.clone();
                    let confirming = picker.confirm_remove.as_deref() == Some(w.path.as_str());
                    row = row.child(if confirming {
                        div()
                            .id(SharedString::from(format!("git-rm-{pos}")))
                            .flex_shrink_0()
                            .px(px(7.))
                            .py(px(2.))
                            .rounded(px(5.))
                            .bg(pill_bg(colors::ACCENT_RED()))
                            .border_1()
                            .border_color(tint(colors::ACCENT_RED(), 0.5))
                            .text_size(px(11.))
                            .text_color(colors::ACCENT_RED())
                            .cursor_pointer()
                            .hover(|s| s.border_color(colors::ACCENT_RED()))
                            .tooltip(tooltip("Deletes the folder; the branch is kept", None))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                cx.stop_propagation();
                                this.remove_worktree(path.clone(), cx);
                            }))
                            .child("Remove")
                            .into_any_element()
                    } else {
                        div()
                            .id(SharedString::from(format!("git-rm-{pos}")))
                            .flex_shrink_0()
                            .size(px(22.))
                            .rounded(px(5.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .opacity(0.0)
                            .group_hover(group.clone(), |s| s.opacity(1.0))
                            .hover(|s| s.bg(colors::BG_ACTIVE()))
                            .cursor_pointer()
                            .tooltip(tooltip("Remove worktree", None))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                cx.stop_propagation();
                                if let Some(p) = &mut this.git_picker {
                                    p.confirm_remove = Some(path.clone());
                                }
                                cx.notify();
                            }))
                            .child(icon(Icon::Trash, 12.0, colors::TEXT_MUTED()))
                            .into_any_element()
                    });
                }
                GitEntry::Branch(b) => {
                    let b = b.clone();
                    row = row.child(
                        div()
                            .id(SharedString::from(format!("git-wt-{pos}")))
                            .flex_shrink_0()
                            .h(px(22.))
                            .px(px(6.))
                            .rounded(px(5.))
                            .flex()
                            .items_center()
                            .gap(px(4.))
                            .opacity(if highlighted { 1.0 } else { 0.0 })
                            .group_hover(group.clone(), |s| s.opacity(1.0))
                            .border_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .hover(|s| s.bg(colors::BG_ACTIVE()).border_color(colors::BORDER_STRONG()))
                            .text_size(px(10.5))
                            .text_color(colors::TEXT_SECONDARY())
                            .cursor_pointer()
                            .tooltip(tooltip("Check out in a new worktree", Some("Ctrl+Enter")))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(cx.listener(move |this, _ev, window, cx| {
                                cx.stop_propagation();
                                this.activate_git_entry(GitEntry::Branch(b.clone()), true, window, cx);
                            }))
                            .child(icon(Icon::Plus, 10.0, colors::ACCENT_PURPLE()))
                            .child("Worktree"),
                    );
                }
                GitEntry::NewWorktree { .. } if highlighted => {
                    row = row.child(div().flex_shrink_0().text_size(px(10.5)).text_color(colors::TEXT_MUTED()).child("Enter"));
                }
                _ => {}
            }
            rows.push(row.into_any_element());
        }

        if entries.is_empty() || (!raw.is_empty() && typed_name.is_empty()) {
            rows.push(
                div()
                    .px(px(12.))
                    .py(px(14.))
                    .text_size(px(12.))
                    .text_color(colors::TEXT_MUTED())
                    .child(if raw.is_empty() {
                        "No branches yet".to_string()
                    } else if typed_name.is_empty() {
                        format!("“{raw}” can’t be used as a branch name")
                    } else {
                        format!("Nothing matches “{raw}”")
                    })
                    .into_any_element(),
            );
        }

        // Status strip: where the agent is working right now.
        let mut facts: Vec<AnyElement> = Vec::new();
        if !st.head.is_empty() {
            facts.push(div().font_family(MONO_FONT).child(st.head.clone()).into_any_element());
        }
        facts.push(if st.dirty > 0 {
            div()
                .flex()
                .items_center()
                .gap(px(4.))
                .text_color(colors::ACCENT_AMBER())
                .child(div().size(px(6.)).rounded_full().bg(colors::ACCENT_AMBER()))
                .child(format!("{} changed", st.dirty))
                .into_any_element()
        } else {
            div().text_color(colors::ACCENT_GREEN()).child("clean").into_any_element()
        });
        if st.upstream.is_some() && (st.ahead > 0 || st.behind > 0) {
            facts.push(div().child(format!("↑{} ↓{}", st.ahead, st.behind)).into_any_element());
        }
        let mut fact_row = div().flex().items_center().gap(px(8.)).text_size(px(10.5)).text_color(colors::TEXT_MUTED());
        for (i, f) in facts.into_iter().enumerate() {
            if i > 0 {
                fact_row = fact_row.child(div().child("·"));
            }
            fact_row = fact_row.child(f);
        }

        let footer_hint = if streaming {
            "Agent running — new worktrees keep it undisturbed"
        } else {
            "Ctrl+Enter new worktree"
        };

        Some(
            deferred(
                anchored()
                    .position(point(picker.anchor.x - px(6.), picker.anchor.y - px(6.)))
                    .anchor(Corner::BottomLeft)
                    .snap_to_window_with_margin(px(8.))
                    .child(
                        div()
                            .id("git-picker")
                            .occlude()
                            .w(px(440.))
                            .rounded(px(10.))
                            .bg(colors::BG_POPOVER())
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .shadow_lg()
                            .flex()
                            .flex_col()
                            .overflow_hidden()
                            .on_mouse_down_out(cx.listener(|this, _ev, _w, cx| {
                                this.git_picker = None;
                                cx.notify();
                            }))
                            // Header: repo + current branch.
                            .child(
                                div()
                                    .px(px(12.))
                                    .pt(px(10.))
                                    .pb(px(8.))
                                    .flex()
                                    .flex_col()
                                    .gap(px(4.))
                                    .border_b_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .justify_between()
                                            .gap(px(8.))
                                            .child(
                                                div()
                                                    .min_w_0()
                                                    .flex()
                                                    .items_center()
                                                    .gap(px(6.))
                                                    .text_size(px(12.))
                                                    .child(icon(
                                                        Icon::GitBranch,
                                                        13.0,
                                                        if st.is_linked_worktree { colors::ACCENT_PURPLE() } else { colors::ACCENT_GREEN() },
                                                    ))
                                                    .child(
                                                        div()
                                                            .flex_shrink_0()
                                                            .text_color(colors::TEXT_SECONDARY())
                                                            .child(repo_name),
                                                    )
                                                    .child(div().text_color(colors::TEXT_MUTED()).child("/"))
                                                    .child(
                                                        div()
                                                            .min_w_0()
                                                            .truncate()
                                                            .font_weight(FontWeight::SEMIBOLD)
                                                            .text_color(colors::TEXT_PRIMARY())
                                                            .child(base_label.clone()),
                                                    ),
                                            )
                                            .child(match &busy {
                                                Some(label) => div()
                                                    .flex_shrink_0()
                                                    .text_size(px(11.))
                                                    .text_color(colors::ACCENT_BLUE())
                                                    .child(format!("{label}…"))
                                                    .into_any_element(),
                                                None => icon_button("git-refresh".into(), Icon::ArrowClockwise, 12.0)
                                                    .tooltip(tooltip("Refresh", None))
                                                    .on_click(cx.listener(|this, _ev, _w, cx| {
                                                        this.refresh_git_status(true);
                                                        cx.notify();
                                                    }))
                                                    .into_any_element(),
                                            }),
                                    )
                                    .child(fact_row),
                            )
                            // Name / filter input.
                            .child(
                                div()
                                    .px(px(10.))
                                    .py(px(8.))
                                    .border_b_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .child(icon(Icon::MagnifyingGlass, 12.0, colors::TEXT_MUTED()))
                                    .child(div().flex_1().min_w_0().child(self.git_input.clone()))
                                    .when(!raw.is_empty() && typed_name != raw, |d| {
                                        d.child(
                                            div()
                                                .flex_shrink_0()
                                                .max_w(px(160.))
                                                .truncate()
                                                .font_family(MONO_FONT)
                                                .text_size(px(10.5))
                                                .text_color(colors::TEXT_MUTED())
                                                .child(format!("→ {typed_name}")),
                                        )
                                    }),
                            )
                            .child(
                                div()
                                    .id("git-picker-list")
                                    .max_h(px(320.))
                                    .overflow_y_scroll()
                                    .py(px(4.))
                                    .flex()
                                    .flex_col()
                                    .gap(px(1.))
                                    .children(rows),
                            )
                            .child(
                                div()
                                    .px(px(10.))
                                    .py(px(6.))
                                    .border_t_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .text_size(px(10.5))
                                    .text_color(if streaming { colors::ACCENT_AMBER() } else { colors::TEXT_MUTED() })
                                    .child(footer_hint),
                            ),
                    ),
            )
            .with_priority(2)
            .into_any_element(),
        )
    }
}
