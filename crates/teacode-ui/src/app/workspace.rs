//! The tiled workspace: tabs dragged beside each other become panes.
//!
//! Design notes
//! - Every pane is absolutely positioned from its layout rect, and each rect
//!   glides toward its target every frame. Any change (a split, a swap, a
//!   close, a session switch back) animates from where things *were*.
//! - While a tab is being dragged the workspace turns into a blueprint: the
//!   live panes dim and the layout you'd get by dropping *right here* is drawn
//!   on top of them, with the dragged tab's landing spot lit. Moving between
//!   zones morphs that blueprint, so the result is shown rather than described.
//! - On drop, the new pane starts exactly where its preview was, so the
//!   preview "becomes" the pane.

use super::*;
use crate::widgets::{drag_anchored, HoverDiv};
use crate::tiles::{zone_at, Divider, Frac, Layout, Zone};

/// Narrowest a pane may be squeezed by a split or a divider.
const MIN_PANE_PX: f32 = 260.0;
const MIN_ROW_PX: f32 = 150.0;
/// Pointer this close to the workspace's left/right edge adds a full-height column.
const EDGE_PX: f32 = 26.0;
/// Gap between floating tiles (half of it pads each tile).
const TILE_GAP: f32 = 6.0;
const PANE_OUT: Duration = Duration::from_millis(200);

pub(super) struct Tiling {
    pub layout: Layout<ActiveTab>,
    /// The pane that has focus: its tab is `active_tab`, the one the strip highlights.
    pub focus: ActiveTab,
    /// For a tab that took over a pane by being selected (tab key → the tab it
    /// replaced there). Dragging that tab out to a split puts the replaced tab
    /// back, so it tiles *beside* what you were just looking at.
    pub displaced: HashMap<String, ActiveTab>,
}

/// Per-conversation-pane scroll state, so two tiled chats scroll independently.
#[derive(Clone, Default)]
pub(super) struct ConvScroll {
    scroll: ChatScroll,
    bar: ScrollbarState,
    smooth: ScrollCtl,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum DropHint {
    Tile { target: ActiveTab, zone: Zone },
    /// Dragged back onto the tab strip: the pane folds away into a plain tab.
    Unsplit,
}

/// The payload of a tab being dragged (from the strip or a pane's grip).
#[derive(Clone)]
pub(super) struct DraggedTab {
    pub tab: ActiveTab,
    pub icon: Icon,
    pub color: Rgba,
    pub label: SharedString,
}

/// The chip that follows the pointer while a tab is dragged.
struct DraggedTabView {
    icon: Icon,
    color: Rgba,
    label: SharedString,
    born: Instant,
    /// Where the source was grabbed (see `drag_anchored`).
    grab: Point<Pixels>,
}

const CHIP_W: f32 = 184.0;
const CHIP_H: f32 = 34.0;

impl Render for DraggedTabView {
    fn render(&mut self, window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        // Lifts off the strip: a quick settle from a slightly taller, brighter chip.
        let t = if crate::theme::reduce_motion() { 1.0 } else { (self.born.elapsed().as_secs_f32() / 0.18).min(1.0) };
        let e = ease_out(t);
        if t < 1.0 {
            window.request_animation_frame();
        }
        // Keep the horizontal grab point (a tab lifts from exactly where you took
        // it) but clamp it inside the chip, and centre the pointer vertically,
        // whatever the source's size or how far the first move travelled.
        let anchor = point(
            self.grab.x.clamp(px(18.0), px(CHIP_W - 18.0)),
            px(CHIP_H / 2.0 - 2.0 * (1.0 - e)),
        );
        let chip = div()
            .h(px(CHIP_H))
            .w(px(CHIP_W))
            .px(px(12.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .rounded(px(8.0))
            .bg(colors::BG_POPOVER())
            .border_1()
            .border_color(tint(colors::ACCENT_LEAF(), 0.45 + 0.25 * (1.0 - e)))
            .shadow({
                let mut s = float_shadow();
                s.push(leaf_glow(0.16, 22.0, 0.0));
                s
            })
            .opacity(0.96)
            .text_size(px(12.5))
            .font_weight(FontWeight::MEDIUM)
            .text_color(colors::TEXT_PRIMARY())
            .child(icon(self.icon, 13.5, self.color))
            .child(div().flex_1().min_w_0().truncate().child(self.label.clone()));
        drag_anchored(self.grab, anchor, chip)
    }
}

/// Payload for dragging the line between two panes.
#[derive(Clone)]
pub(super) struct DividerDrag(Divider);

struct NoPreview;

impl Render for NoPreview {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
    }
}

/// Motion bookkeeping for the workspace, advanced once per frame.
#[derive(Default)]
pub(super) struct TileMotion {
    session: Option<String>,
    last: Option<Instant>,
    /// Displayed rect per pane key.
    rects: HashMap<String, Frac>,
    /// Where a freshly placed pane should start (its drop-preview rect).
    entering: HashMap<String, Frac>,
    /// Panes that just left, fading and shrinking out.
    closing: Vec<(Frac, Instant)>,
    /// Displayed blueprint rects while a tab is dragged.
    preview: HashMap<String, Frac>,
    preview_since: Option<Instant>,
}

pub(super) fn tab_key(tab: &ActiveTab) -> String {
    match tab {
        ActiveTab::Chat => "chat".into(),
        ActiveTab::Subagent(id) => format!("sub:{id}"),
        ActiveTab::Terminal(id) => format!("term:{id}"),
        ActiveTab::Browser(id) => format!("br:{id}"),
        ActiveTab::Doc(id) => format!("doc:{id}"),
        ActiveTab::Viewer(id) => format!("view:{id}"),
    }
}

fn is_conversation(tab: &ActiveTab) -> bool {
    matches!(tab, ActiveTab::Chat | ActiveTab::Subagent(_))
}

/// Exponential glide: frame-rate independent, settles in ~250 ms.
fn glide(cur: Frac, target: Frac, dt: f32) -> (Frac, bool) {
    let k = 1.0 - (-dt * 15.0).exp();
    let next = cur.lerp(target, k);
    if next.distance(target) < 0.0008 {
        (target, false)
    } else {
        (next, true)
    }
}

fn place(rect: Frac) -> HoverDiv {
    div()
        .absolute()
        .left(relative(rect.x))
        .top(relative(rect.y))
        .w(relative(rect.w))
        .h(relative(rect.h))
}

impl TeaCodeApp {
    fn session_key(&self) -> String {
        self.active_session_id.clone().unwrap_or_default()
    }

    pub(super) fn current_tiling(&self) -> Option<&Tiling> {
        self.tilings.get(&self.session_key())
    }

    /// Whether `tab` still exists for the active session.
    fn tab_alive(&self, tab: &ActiveTab) -> bool {
        let sid = self.session_key();
        match tab {
            ActiveTab::Chat => true,
            ActiveTab::Subagent(id) => {
                if self.closed_subagent_tabs.contains(&(sid.clone(), id.clone())) {
                    return false;
                }
                // Details may still be loading: keep the pane rather than flicker it away.
                self.active_detail().map_or(true, |d| d.subagents.iter().any(|s| &s.id == id))
            }
            ActiveTab::Terminal(id) => {
                self.terminals.iter().any(|t| &t.id == id && (t.session_id == sid || t.session_id.is_empty()))
            }
            ActiveTab::Browser(id) => {
                self.browsers.iter().any(|b| &b.id == id && (b.session_id == sid || b.session_id.is_empty()))
            }
            ActiveTab::Doc(id) => self.docs.iter().any(|d| &d.id == id && d.session_id == sid),
            ActiveTab::Viewer(id) => self.viewer_alive(id, &sid),
        }
    }

    /// Brings the session's layout in line with reality: panes whose tab was
    /// closed fold away, and a newly activated tab takes over the focused pane.
    pub(super) fn reconcile_tiles(&mut self) {
        let sid = self.session_key();
        let mut active = self.active_tab.clone().unwrap_or(ActiveTab::Chat);
        if !self.tab_alive(&active) {
            active = ActiveTab::Chat;
        }
        let mut tiling = self
            .tilings
            .remove(&sid)
            .unwrap_or_else(|| Tiling {
                layout: Layout::single(active.clone()),
                focus: active.clone(),
                displaced: HashMap::new(),
            });

        let dead: Vec<ActiveTab> = tiling.layout.tabs().filter(|t| !self.tab_alive(t)).cloned().collect();
        let was_split = tiling.layout.is_split();
        let mut heir: Option<ActiveTab> = None;
        for tab in &dead {
            if let Some((ci, ri)) = tiling.layout.remove(tab) {
                self.fold_pane(&sid, tab);
                if *tab == tiling.focus {
                    heir = tiling.layout.nearest(ci, ri).cloned();
                }
            }
        }
        if tiling.layout.columns.is_empty() {
            tiling.layout = Layout::single(active.clone());
        } else if !tiling.layout.contains(&active) {
            match heir {
                // The focused pane was closed: focus moves to its neighbour
                // instead of replacing it with some other background tab.
                Some(h) if was_split => active = h,
                _ => {
                    let into = if tiling.layout.contains(&tiling.focus) {
                        tiling.focus.clone()
                    } else {
                        tiling.layout.tabs().next().cloned().unwrap()
                    };
                    tiling.layout.replace(&into, active.clone());
                    // Chains: if `into` had itself displaced something, the
                    // most recent predecessor is the one that comes back.
                    tiling.displaced.insert(tab_key(&active), into);
                }
            }
        }
        let shown: Vec<String> = tiling.layout.tabs().map(tab_key).collect();
        tiling.displaced.retain(|k, _| shown.contains(k));
        tiling.focus = active.clone();
        self.active_tab = Some(active.clone());
        if is_conversation(&active) {
            self.composer_host = Some(active.clone());
        }
        if let ActiveTab::Terminal(id) = &active {
            self.terminal_host = Some(id.clone());
        }
        self.tilings.insert(sid, tiling);
        self.adopt_focus_scroll();
    }

    /// Points the shared chat scroll state at the focused conversation pane,
    /// so wheel, keyboard and jump-to-section act on the pane you're in.
    fn adopt_focus_scroll(&mut self) {
        let tab = match self.active_tab.clone() {
            Some(t) if is_conversation(&t) => t,
            _ => match self.composer_host.clone() {
                Some(t) => t,
                None => return,
            },
        };
        let state = self.conv_scroll_for(&tab);
        self.chat_scroll = state.scroll;
        self.chat_scrollbar = state.bar;
        self.chat_smooth = state.smooth;
    }

    fn conv_scroll_for(&mut self, tab: &ActiveTab) -> ConvScroll {
        let key = self.conv_key(tab);
        self.conv_scrolls.entry(key).or_default().clone()
    }

    /// Identifies conversation pane `tab` of the current session: keys its
    /// scroll state and cached rows.
    pub(super) fn conv_key(&self, tab: &ActiveTab) -> String {
        format!("{}/{}", self.session_key(), tab_key(tab))
    }

    /// Runs `f` with conversation pane `tab` drawn as if it were the active
    /// tab, with its own scroll state.
    pub(super) fn with_conv_pane<R>(&mut self, tab: &ActiveTab, f: impl FnOnce(&mut Self) -> R) -> R {
        let saved_tab = self.active_tab.replace(tab.clone());
        let state = self.conv_scroll_for(tab);
        let saved = ConvScroll {
            scroll: std::mem::replace(&mut self.chat_scroll, state.scroll),
            bar: std::mem::replace(&mut self.chat_scrollbar, state.bar),
            smooth: std::mem::replace(&mut self.chat_smooth, state.smooth),
        };
        let out = f(self);
        self.active_tab = saved_tab;
        self.chat_scroll = saved.scroll;
        self.chat_scrollbar = saved.bar;
        self.chat_smooth = saved.smooth;
        out
    }

    /// Starts a pane's fold-out animation from wherever it is drawn now.
    fn fold_pane(&mut self, sid: &str, tab: &ActiveTab) {
        let mut m = self.tile_motion.borrow_mut();
        if m.session.as_deref() == Some(sid) {
            if let Some(r) = m.rects.remove(&tab_key(tab)) {
                m.closing.push((r, Instant::now()));
            }
        }
    }

    fn tiling_mut(&mut self) -> Option<&mut Tiling> {
        let sid = self.session_key();
        self.tilings.get_mut(&sid)
    }

    pub(super) fn tab_is_tiled(&self, tab: &ActiveTab) -> bool {
        self.current_tiling().is_some_and(|t| t.layout.is_split() && t.layout.contains(tab))
    }

    /// Opens `tab` in a new pane to the right of the focused one (or focuses
    /// it if it is already on screen).
    pub(super) fn open_beside(&mut self, tab: ActiveTab, cx: &mut Context<Self>) {
        self.reconcile_tiles();
        let Some(tiling) = self.tiling_mut() else { return };
        if tiling.layout.contains(&tab) {
            self.active_tab = Some(tab);
            cx.notify();
            return;
        }
        let focus = tiling.focus.clone();
        let placed = tiling.layout.apply_drop(tab.clone(), &focus, Zone::Right)
            || tiling.layout.apply_drop(tab.clone(), &focus, Zone::Bottom);
        if placed {
            self.active_tab = Some(tab);
        } else {
            self.toast("No room for another pane — close one first", false, cx);
        }
        cx.notify();
    }

    /// Opens `tab` beside the conversation without moving focus (a code block's
    /// run terminal, for example).
    pub(super) fn show_beside_quietly(&mut self, tab: ActiveTab) {
        self.reconcile_tiles();
        let Some(tiling) = self.tiling_mut() else { return };
        if tiling.layout.contains(&tab) {
            return;
        }
        let anchor = tiling
            .layout
            .tabs()
            .find(|t| is_conversation(t))
            .cloned()
            .unwrap_or_else(|| tiling.focus.clone());
        tiling.layout.apply_drop(tab, &anchor, Zone::Right);
    }

    /// Folds a pane back into the strip; its tab stays open.
    pub(super) fn untile(&mut self, tab: ActiveTab, cx: &mut Context<Self>) {
        let sid = self.session_key();
        let Some(tiling) = self.tilings.get_mut(&sid) else { return };
        if !tiling.layout.is_split() {
            return;
        }
        let Some((ci, ri)) = tiling.layout.remove(&tab) else { return };
        let heir = tiling.layout.nearest(ci, ri).cloned();
        if tiling.focus == tab {
            if let Some(h) = heir {
                tiling.focus = h.clone();
                self.active_tab = Some(h);
            }
        }
        self.fold_pane(&sid, &tab);
        cx.notify();
    }

    /// Back to a single pane showing the focused tab.
    pub(super) fn reset_tiles(&mut self, cx: &mut Context<Self>) {
        let sid = self.session_key();
        let Some(tiling) = self.tilings.get(&sid) else { return };
        let others: Vec<ActiveTab> = tiling.layout.tabs().filter(|t| **t != tiling.focus).cloned().collect();
        let focus = tiling.focus.clone();
        for t in &others {
            self.fold_pane(&sid, t);
        }
        if let Some(tiling) = self.tilings.get_mut(&sid) {
            tiling.layout = Layout::single(focus);
        }
        cx.notify();
    }

    pub(super) fn equalize_tiles(&mut self, cx: &mut Context<Self>) {
        if let Some(t) = self.tiling_mut() {
            for c in &mut t.layout.columns {
                c.weight = 1.0;
                c.slots.iter_mut().for_each(|s| s.weight = 1.0);
            }
        }
        cx.notify();
    }

    /// Ctrl+\: tiles the next tab that isn't on screen beside the focused pane.
    pub(super) fn tile_next_tab(&mut self, cx: &mut Context<Self>) {
        let order = self.tab_order.borrow().clone();
        let next = self.current_tiling().and_then(|t| {
            let start = order.iter().position(|k| *k == tab_key(&t.focus)).unwrap_or(0);
            (1..=order.len())
                .map(|i| &order[(start + i) % order.len()])
                .filter_map(|k| self.tab_from_key(k))
                .find(|tab| !t.layout.contains(tab))
        });
        match next {
            Some(tab) => self.open_beside(tab, cx),
            None => self.toast("Every tab is already on screen — open another to tile it", false, cx),
        }
    }

    /// Moves focus to the neighbouring pane (Ctrl+Alt+Arrow).
    pub(super) fn focus_neighbour(&mut self, dx: i32, dy: i32, cx: &mut Context<Self>) {
        let Some(t) = self.current_tiling() else { return };
        let rects = t.layout.rects();
        let Some(cur) = rects.iter().find(|(tab, _)| *tab == t.focus).map(|(_, r)| *r) else { return };
        let (cx0, cy0) = (cur.x + cur.w / 2.0, cur.y + cur.h / 2.0);
        let best = rects
            .iter()
            .filter(|(tab, _)| *tab != t.focus)
            .filter_map(|(tab, r)| {
                let (x, y) = (r.x + r.w / 2.0, r.y + r.h / 2.0);
                let (ddx, ddy) = (x - cx0, y - cy0);
                let along = ddx * dx as f32 + ddy * dy as f32;
                (along > 0.01).then(|| (tab.clone(), along + (ddx * dy as f32 + ddy * dx as f32).abs() * 2.0))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1));
        if let Some((tab, _)) = best {
            self.active_tab = Some(tab);
            cx.notify();
        }
    }

    pub(super) fn tab_from_key(&self, key: &str) -> Option<ActiveTab> {
        let tab = if key == "chat" {
            ActiveTab::Chat
        } else if let Some(id) = key.strip_prefix("sub:") {
            ActiveTab::Subagent(id.into())
        } else if let Some(id) = key.strip_prefix("term:") {
            ActiveTab::Terminal(id.into())
        } else if let Some(id) = key.strip_prefix("br:") {
            ActiveTab::Browser(id.into())
        } else if let Some(id) = key.strip_prefix("doc:") {
            ActiveTab::Doc(id.into())
        } else if let Some(id) = key.strip_prefix("view:") {
            ActiveTab::Viewer(id.into())
        } else {
            return None;
        };
        self.tab_alive(&tab).then_some(tab)
    }

    /// Icon, icon colour and title for a tab, as the strip draws it.
    pub(super) fn tab_face(&self, tab: &ActiveTab, cx: &App) -> (Icon, Rgba, String) {
        let sid = self.session_key();
        match tab {
            ActiveTab::Chat => (
                Icon::ChatCircle,
                colors::TEXT_PRIMARY(),
                if sid.is_empty() { "Chat".into() } else { self.session_tab_title(&sid) },
            ),
            ActiveTab::Subagent(id) => (
                Icon::Sparkle,
                colors::ACCENT_BLUE(),
                self.active_detail()
                    .and_then(|d| d.subagents.iter().find(|s| &s.id == id))
                    .map(|s| s.title.clone())
                    .unwrap_or_else(|| "Subagent".into()),
            ),
            ActiveTab::Terminal(id) => (
                Icon::Terminal,
                colors::ACCENT_GREEN(),
                self.terminals.iter().find(|t| &t.id == id).map(|t| t.title.clone()).unwrap_or_else(|| "Terminal".into()),
            ),
            ActiveTab::Browser(id) => (
                Icon::Globe,
                colors::ACCENT_BLUE(),
                self.browsers.iter().find(|b| &b.id == id).map(|b| b.title.clone()).unwrap_or_else(|| "Browser".into()),
            ),
            ActiveTab::Doc(id) => self.doc_face(id, cx),
            ActiveTab::Viewer(id) => self.viewer_face(id),
        }
    }

    pub(super) fn dragged_tab(&self, tab: &ActiveTab, cx: &App) -> DraggedTab {
        let (icon, color, label) = self.tab_face(tab, cx);
        DraggedTab { tab: tab.clone(), icon, color, label: label.into() }
    }

    /// Makes a strip tab (or a pane grip) draggable into the workspace.
    pub(super) fn draggable(&self, el: StatefulHoverDiv, tab: &ActiveTab, cx: &mut Context<Self>) -> StatefulHoverDiv {
        let weak = cx.entity().downgrade();
        let lifted = self.dragging_tab.as_ref() == Some(tab);
        el.when(lifted, |d| d.opacity(0.35))
            .on_drag(self.dragged_tab(tab, cx), move |drag: &DraggedTab, grab, _window, cx: &mut App| {
                let tab = drag.tab.clone();
                let _ = weak.update(cx, |this, cx| {
                    this.dragging_tab = Some(tab);
                    this.drop_hint = None;
                    this.context_menu = None;
                    let mut m = this.tile_motion.borrow_mut();
                    m.preview.clear();
                    m.preview_since = Some(Instant::now());
                    drop(m);
                    cx.notify();
                });
                cx.new(|_| DraggedTabView {
                    icon: drag.icon,
                    color: drag.color,
                    label: drag.label.clone(),
                    born: Instant::now(),
                    grab,
                })
            })
    }

    /// Called every frame: forgets a drag that ended outside any drop target.
    pub(super) fn settle_drag_state(&mut self, cx: &mut Context<Self>) {
        if !cx.has_active_drag() {
            if self.dragging_tab.take().is_some() {
                self.drop_hint = None;
                let mut m = self.tile_motion.borrow_mut();
                m.preview.clear();
                m.preview_since = None;
            }
            self.divider_drag = None;
            self.queue_drag_item = None;
            self.queue_drop_slot = None;
        }
    }

    /// The drop the pointer at `p` (inside workspace bounds `b`) would make.
    fn hint_at(&self, tab: &ActiveTab, b: Bounds<Pixels>, p: Point<Pixels>) -> Option<DropHint> {
        let actual = &self.current_tiling()?.layout;
        let base = self.drag_base(tab)?;
        let layout = &base;
        // A drop counts only if the screen would actually change.
        let changes = |target: &ActiveTab, zone: Zone| {
            let mut probe = base.clone();
            probe.apply_drop(tab.clone(), target, zone) && !probe.same_screen(actual)
        };
        let (w, h) = (f32::from(b.size.width).max(1.0), f32::from(b.size.height).max(1.0));
        let (lx, ly) = (f32::from(p.x - b.origin.x), f32::from(p.y - b.origin.y));
        let (fx, fy) = (lx / w, ly / h);
        let edge = if lx < EDGE_PX {
            Some(Zone::EdgeLeft)
        } else if lx > w - EDGE_PX {
            Some(Zone::EdgeRight)
        } else {
            None
        };
        if let Some(zone) = edge {
            let target = layout.tabs().next()?.clone();
            if layout.is_split() && changes(&target, zone) {
                return Some(DropHint::Tile { target, zone });
            }
        }
        let (target, r) = layout
            .rects()
            .into_iter()
            .find(|(_, r)| fx >= r.x && fx <= r.x + r.w && fy >= r.y && fy <= r.y + r.h)?;
        let zone = zone_at((fx - r.x) / r.w, (fy - r.y) / r.h, r.w * w, r.h * h, MIN_PANE_PX);
        let zone = if zone == Zone::Top || zone == Zone::Bottom {
            if r.h * h >= MIN_ROW_PX * 2.0 { zone } else { Zone::Center }
        } else {
            zone
        };
        changes(&target, zone).then_some(DropHint::Tile { target, zone })
    }

    /// The layout a drag of `tab` acts on. If `tab` took over a pane just by
    /// being selected, that pane reverts to the tab it replaced, so dropping
    /// `tab` on a split spot tiles it alongside the previous tab rather than
    /// trying to move it onto itself.
    fn drag_base(&self, tab: &ActiveTab) -> Option<Layout<ActiveTab>> {
        let t = self.current_tiling()?;
        let mut layout = t.layout.clone();
        if let Some(prev) = t.displaced.get(&tab_key(tab)) {
            if !layout.contains(prev) && self.tab_alive(prev) {
                layout.replace(tab, prev.clone());
            }
        }
        Some(layout)
    }

    fn on_tab_drag_move(&mut self, ev: &DragMoveEvent<DraggedTab>, cx: &mut Context<Self>) {
        let tab = ev.drag(cx).tab.clone();
        let next = if ev.bounds.contains(&ev.event.position) {
            self.hint_at(&tab, ev.bounds, ev.event.position)
        } else if matches!(self.drop_hint, Some(DropHint::Tile { .. })) {
            None
        } else {
            return;
        };
        if next != self.drop_hint {
            self.drop_hint = next;
            cx.notify();
        }
    }

    fn on_tab_drop(&mut self, drag: &DraggedTab, cx: &mut Context<Self>) {
        let hint = self.drop_hint.take();
        let landing = self.tile_motion.borrow().preview.get(&tab_key(&drag.tab)).copied();
        self.dragging_tab = None;
        let sid = self.session_key();
        let base = self.drag_base(&drag.tab);
        let preview = self.tile_motion.borrow().preview.clone();
        if let (Some(DropHint::Tile { target, zone }), Some(base), Some(tiling)) =
            (hint, base, self.tilings.get_mut(&sid))
        {
            let already = base.contains(&drag.tab);
            let mut next = base;
            if next.apply_drop(drag.tab.clone(), &target, zone) {
                tiling.layout = next;
                tiling.displaced.remove(&tab_key(&drag.tab));
                if zone == Zone::Center && !already {
                    tiling.displaced.insert(tab_key(&drag.tab), target.clone());
                }
                // A replaced pane leaves the screen: let it fold out.
                let gone: Vec<ActiveTab> = std::iter::once(target.clone())
                    .filter(|t| zone == Zone::Center && !already && !tiling.layout.contains(t))
                    .collect();
                tiling.focus = drag.tab.clone();
                for t in gone {
                    self.fold_pane(&sid, &t);
                }
                {
                    // A pane coming back (the displaced tab) rises from its blueprint spot too.
                    let mut m = self.tile_motion.borrow_mut();
                    for (k, r) in preview {
                        if !m.rects.contains_key(&k) {
                            m.entering.insert(k, r);
                        }
                    }
                }
                if let Some(r) = landing {
                    let mut m = self.tile_motion.borrow_mut();
                    // A moved pane flies from its blueprint spot, not its old place.
                    m.rects.remove(&tab_key(&drag.tab));
                    m.entering.insert(tab_key(&drag.tab), r);
                }
                self.active_tab = Some(drag.tab.clone());
            }
        }
        let mut m = self.tile_motion.borrow_mut();
        m.preview.clear();
        m.preview_since = None;
        drop(m);
        cx.notify();
    }

    /// Hooks the tab strip up as the "fold back into a tab" target.
    pub(super) fn strip_drop_target(&self, el: HoverDiv, cx: &mut Context<Self>) -> HoverDiv {
        el.on_drag_move::<DraggedTab>(cx.listener(|this, ev: &DragMoveEvent<DraggedTab>, _w, cx| {
            let inside = ev.bounds.contains(&ev.event.position);
            let tab = ev.drag(cx).tab.clone();
            let next = if inside && this.tab_is_tiled(&tab) {
                Some(DropHint::Unsplit)
            } else if this.drop_hint == Some(DropHint::Unsplit) {
                None
            } else {
                return;
            };
            if next != this.drop_hint {
                this.drop_hint = next;
                cx.notify();
            }
        }))
        .on_drop(cx.listener(|this, drag: &DraggedTab, _w, cx| {
            let hint = this.drop_hint.take();
            this.dragging_tab = None;
            if hint == Some(DropHint::Unsplit) {
                this.untile(drag.tab.clone(), cx);
            } else if !this.current_tiling().is_some_and(|t| t.layout.contains(&drag.tab)) {
                // Dropping an off-screen tab on the strip simply shows it.
                this.active_tab = Some(drag.tab.clone());
            }
            let mut m = this.tile_motion.borrow_mut();
            m.preview.clear();
            m.preview_since = None;
            drop(m);
            cx.notify();
        }))
    }

    // -----------------------------------------------------------------------
    // Rendering
    // -----------------------------------------------------------------------

    pub(super) fn render_workspace(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let _span = crate::frame_stats::span("workspace build");
        self.selection.borrow_mut().begin_scope(WORKSPACE_SCOPE);
        let sid = self.session_key();
        let Some(tiling) = self.tilings.get(&sid) else {
            self.selection.borrow_mut().retain_panes(&[]);
            return div().flex_1().into_any_element();
        };
        let layout = tiling.layout.clone();
        let focus = tiling.focus.clone();
        let split = layout.is_split();
        let targets = layout.rects();

        // Who hosts the composer and the terminal input (each exists once).
        let composer_host = if is_conversation(&focus) {
            Some(focus.clone())
        } else {
            self.composer_host
                .clone()
                .filter(|t| layout.contains(t))
                .or_else(|| layout.tabs().find(|t| is_conversation(t)).cloned())
        };
        let term_host = match &focus {
            ActiveTab::Terminal(id) => Some(id.clone()),
            _ => self
                .terminal_host
                .clone()
                .filter(|id| layout.contains(&ActiveTab::Terminal(id.clone())))
                .or_else(|| {
                    layout.tabs().find_map(|t| match t {
                        ActiveTab::Terminal(id) => Some(id.clone()),
                        _ => None,
                    })
                }),
        };
        self.terminal_host = term_host.clone();

        // Advance motion.
        let snap = self.divider_drag.is_some();
        let (drawn, closing) = {
            let mut m = self.tile_motion.borrow_mut();
            let now = Instant::now();
            let dt = m.last.map_or(0.0, |l| (now - l).as_secs_f32()).min(0.05);
            m.last = Some(now);
            let fresh_session = m.session.as_deref() != Some(sid.as_str());
            if fresh_session {
                m.session = Some(sid.clone());
                m.rects.clear();
                m.entering.clear();
                m.closing.clear();
            }
            let mut moving = false;
            let mut drawn = Vec::with_capacity(targets.len());
            for (tab, target) in &targets {
                let key = tab_key(tab);
                let start = m.rects.get(&key).copied().or_else(|| m.entering.remove(&key));
                let (rect, live) = match start {
                    _ if snap || fresh_session => (*target, false),
                    Some(cur) => glide(cur, *target, dt),
                    None => (target.shrunk(0.94), true),
                };
                moving |= live;
                m.rects.insert(key, rect);
                drawn.push((tab.clone(), rect));
            }
            let live_keys: Vec<String> = targets.iter().map(|(t, _)| tab_key(t)).collect();
            m.rects.retain(|k, _| live_keys.contains(k));
            m.closing.retain(|(_, at)| at.elapsed() < PANE_OUT && !crate::theme::reduce_motion());
            moving |= !m.closing.is_empty();
            if moving {
                self.motion_live.set(true);
            }
            (drawn, m.closing.clone())
        };

        // Conversation panes on screen: the selection keeps their rows' text;
        // the cached rows of panes that are gone for good are dropped.
        let live_panes: Vec<SharedString> = drawn
            .iter()
            .filter(|(t, _)| is_conversation(t))
            .map(|(t, _)| SharedString::from(self.conv_key(t)))
            .collect();
        self.selection.borrow_mut().retain_panes(&live_panes);
        let conv_scrolls = &self.conv_scrolls;
        self.conv_models.borrow_mut().retain(|k, _| conv_scrolls.contains_key(k));

        let mut tiles: Vec<AnyElement> = Vec::with_capacity(drawn.len());
        for (tab, rect) in drawn {
            let content = self.render_tile_content(&tab, composer_host.as_ref() == Some(&tab), term_host.as_deref(), cx);
            let fade = self.entrance(&format!("tile:{sid}:{}", tab_key(&tab)), Duration::from_millis(240));
            tiles.push(self.tile_frame(&tab, content, rect, fade.unwrap_or(1.0), split, tab == focus, cx));
        }

        let folding = closing.into_iter().map(|(rect, at)| {
            let t = (at.elapsed().as_secs_f32() / PANE_OUT.as_secs_f32()).min(1.0);
            place(rect.shrunk(1.0 - 0.06 * ease_out(t)))
                .p(px(TILE_GAP / 2.0))
                .opacity((1.0 - t).powf(1.4))
                .child(
                    div()
                        .size_full()
                        .rounded(px(9.0))
                        .border_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .bg(colors::BG_SURFACE()),
                )
                .into_any_element()
        });

        let dividers: Vec<AnyElement> = if split && self.dragging_tab.is_none() {
            layout.dividers().into_iter().map(|(d, f)| self.render_divider(d, f, cx)).collect()
        } else {
            Vec::new()
        };

        let blueprint = self.render_blueprint(&layout, cx);

        div()
            .id("workspace")
            .relative()
            .flex_1()
            .min_w_0()
            .h_full()
            .when(split, |d| d.p(px(TILE_GAP / 2.0)))
            .child(
                div()
                    .relative()
                    .size_full()
                    .children(folding)
                    .children(tiles)
                    .children(dividers)
                    .children(blueprint),
            )
            .on_drag_move::<DraggedTab>(cx.listener(|this, ev: &DragMoveEvent<DraggedTab>, _w, cx| {
                this.on_tab_drag_move(ev, cx);
            }))
            .on_drop(cx.listener(|this, drag: &DraggedTab, _w, cx| this.on_tab_drop(drag, cx)))
            .on_drag_move::<DividerDrag>(cx.listener(|this, ev: &DragMoveEvent<DividerDrag>, _w, cx| {
                let d = ev.drag(cx).0;
                let b = ev.bounds;
                let (w, h) = (f32::from(b.size.width).max(1.0), f32::from(b.size.height).max(1.0));
                let p = ev.event.position;
                let at = match d {
                    Divider::Column(_) => f32::from(p.x - b.origin.x) / w,
                    Divider::Row { .. } => f32::from(p.y - b.origin.y) / h,
                };
                if let Some(t) = this.tiling_mut() {
                    t.layout.drag_divider(d, at, MIN_PANE_PX / w, MIN_ROW_PX / h);
                }
                this.divider_drag = Some(d);
                cx.notify();
            }))
            .into_any_element()
    }

    fn render_tile_content(
        &mut self,
        tab: &ActiveTab,
        hosts_composer: bool,
        term_host: Option<&str>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        match tab {
            ActiveTab::Chat | ActiveTab::Subagent(_) => {
                let (view, bar) = self.with_conv_pane(tab, |this| {
                    let view = this.render_conversation_view(cx);
                    let bar = hosts_composer.then(|| this.render_chat_bar(cx).into_any_element());
                    (view, bar)
                });
                div()
                    .size_full()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(div().flex_1().min_h_0().min_w_0().flex().child(view))
                    .children(bar)
                    .into_any_element()
            }
            ActiveTab::Terminal(tid) => match self.terminals.iter().find(|t| &t.id == tid) {
                Some(term) => {
                    let with_input = term_host == Some(tid.as_str());
                    self.render_terminal_pane(term, with_input, cx).into_any_element()
                }
                None => div().size_full().into_any_element(),
            },
            ActiveTab::Browser(bid) => {
                let bid = bid.clone();
                div().size_full().flex().child(self.render_browser_pane(&bid, cx)).into_any_element()
            }
            ActiveTab::Doc(id) => match self.doc(id) {
                Some(d) => d.view.clone().cached(StyleRefinement::default().size_full()).into_any_element(),
                None => div().size_full().into_any_element(),
            },
            ActiveTab::Viewer(id) => self.render_viewer_pane(id, cx),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn tile_frame(
        &self,
        tab: &ActiveTab,
        content: AnyElement,
        rect: Frac,
        fade: f32,
        split: bool,
        focused: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let key = tab_key(tab);
        let focus_tab = tab.clone();
        let inner = div()
            .id(SharedString::from(format!("tile-{key}")))
            .relative()
            .size_full()
            .flex()
            .overflow_hidden()
            .capture_any_mouse_down(cx.listener(move |this, _ev: &MouseDownEvent, _w, cx| {
                if this.active_tab.as_ref() != Some(&focus_tab) {
                    this.active_tab = Some(focus_tab.clone());
                    cx.notify();
                }
            }))
            .when(split, |d| {
                d.rounded(px(9.0))
                    .bg(tint(colors::BG_SURFACE(), 0.72))
                    .border_1()
                    .border_color(if focused { tint(colors::ACCENT_LEAF(), 0.30) } else { colors::BORDER_SUBTLE() })
                    .when(focused, |d| d.shadow(vec![leaf_glow(0.07, 22.0, 0.0)]))
            })
            .child(content);

        place(rect)
            .when(split, |d| d.p(px(TILE_GAP / 2.0)))
            .opacity(fade)
            .child(inner)
            .into_any_element()
    }

    fn render_divider(&self, d: Divider, f: Frac, cx: &mut Context<Self>) -> AnyElement {
        let id = match d {
            Divider::Column(i) => format!("div-c-{i}"),
            Divider::Row { col, i } => format!("div-r-{col}-{i}"),
        };
        let group = SharedString::from(format!("{id}-g"));
        let active = self.divider_drag == Some(d);
        let line_color = if active { tint(colors::ACCENT_LEAF(), 0.8) } else { tint(colors::ACCENT_LEAF(), 0.0) };
        let vertical = matches!(d, Divider::Column(_));
        let hit = div()
            .id(SharedString::from(id))
            .group(group.clone())
            .absolute()
            .when(vertical, |h| h.left(px(-5.0)).w(px(10.0)).top_0().bottom_0().cursor_col_resize())
            .when(!vertical, |h| h.top(px(-5.0)).h(px(10.0)).left_0().right_0().cursor_row_resize())
            .child(
                div()
                    .absolute()
                    .rounded_full()
                    .bg(line_color)
                    .when(active, |l| l.shadow(vec![leaf_glow(0.5, 10.0, 0.0)]))
                    .group_hover(group, |s| s.bg(tint(colors::ACCENT_LEAF(), 0.55)))
                    .when(vertical, |l| l.left(px(4.0)).w(px(2.0)).top(px(14.0)).bottom(px(14.0)))
                    .when(!vertical, |l| l.top(px(4.0)).h(px(2.0)).left(px(14.0)).right(px(14.0))),
            )
            .tooltip(tooltip("Drag to resize · double-click to even out", None))
            .on_drag(DividerDrag(d), |_, _, _, cx: &mut App| cx.new(|_| NoPreview))
            .on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                if ev.click_count() >= 2 {
                    if let Some(t) = this.tiling_mut() {
                        t.layout.equalize(d);
                    }
                    cx.notify();
                }
            }));
        let anchor = if vertical {
            div().absolute().left(relative(f.x)).top(relative(f.y)).h(relative(f.h)).w(px(0.0))
        } else {
            div().absolute().left(relative(f.x)).top(relative(f.y)).w(relative(f.w)).h(px(0.0))
        };
        anchor.child(hit).into_any_element()
    }

    /// While a tab is in flight: the layout a drop here would produce.
    fn render_blueprint(&self, layout: &Layout<ActiveTab>, cx: &mut Context<Self>) -> Option<AnyElement> {
        let tab = self.dragging_tab.clone()?;
        let mut predicted = layout.clone();
        let mut landing_from: Option<Frac> = None;
        match &self.drop_hint {
            Some(DropHint::Tile { target, zone }) => {
                if let Some(base) = self.drag_base(&tab) {
                    predicted = base;
                }
                landing_from = predicted.rect_of(target);
                if matches!(zone, Zone::EdgeLeft) {
                    landing_from = Some(Frac { x: 0.0, y: 0.0, w: 0.0, h: 1.0 });
                } else if matches!(zone, Zone::EdgeRight) {
                    landing_from = Some(Frac { x: 1.0, y: 0.0, w: 0.0, h: 1.0 });
                }
                predicted.apply_drop(tab.clone(), target, *zone);
            }
            Some(DropHint::Unsplit) => {
                predicted.remove(&tab);
            }
            None => {}
        }
        let hinted = self.drop_hint.is_some();

        let mut m = self.tile_motion.borrow_mut();
        let since = m.preview_since.get_or_insert_with(Instant::now).elapsed().as_secs_f32();
        let appear = if crate::theme::reduce_motion() { 1.0 } else { ease_out((since / 0.16).min(1.0)) };
        let dt = 1.0 / 60.0;
        let mut moving = appear < 1.0;
        let rects = predicted.rects();
        let keys: Vec<String> = rects.iter().map(|(t, _)| tab_key(t)).collect();
        m.preview.retain(|k, _| keys.contains(k));
        let mut boxes = Vec::with_capacity(rects.len());
        for (t, target) in rects {
            let key = tab_key(&t);
            let start = m
                .preview
                .get(&key)
                .copied()
                .or_else(|| m.rects.get(&key).copied())
                .or(landing_from)
                .unwrap_or(target.shrunk(0.9));
            let (r, live) = glide(start, target, dt * 1.4);
            moving |= live;
            m.preview.insert(key, r);
            boxes.push((t, r));
        }
        drop(m);
        if moving {
            self.motion_live.set(true);
        }

        let scrim = div().absolute().size_full().bg(rgba(0x00000000 | ((0.62 * appear * 255.0) as u32)));
        let boxes = boxes.into_iter().map(|(t, r)| {
            let (ic, color, label) = self.tab_face(&t, cx);
            let is_dragged = t == tab;
            let lit = is_dragged && hinted;
            let card = div()
                .size_full()
                .rounded(px(10.0))
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(8.0))
                .overflow_hidden()
                .when(lit, |c| {
                    // Opaque fill: a glow behind a translucent card washes it green.
                    c.bg(mix(colors::BG_ELEVATED(), colors::ACCENT_LEAF(), 0.06))
                        .border_1()
                        .border_color(tint(colors::ACCENT_LEAF(), 0.65))
                        .shadow(vec![leaf_glow(0.14, 18.0, 0.0)])
                })
                .when(!lit, |c| {
                    c.bg(tint(colors::BG_ELEVATED(), if is_dragged { 0.85 } else { 0.55 }))
                        .border_1()
                        .border_color(if is_dragged { colors::BORDER_STRONG() } else { tint(colors::TEXT_PRIMARY(), 0.10) })
                })
                .child(
                    div()
                        .size(px(if lit { 38.0 } else { 30.0 }))
                        .rounded(px(9.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .bg(if lit { tint(colors::ACCENT_LEAF(), 0.14) } else { tint(colors::BG_ACTIVE(), 0.9) })
                        .child(icon(ic, if lit { 18.0 } else { 15.0 }, if lit { colors::ACCENT_LEAF() } else { tint(color, 0.7) })),
                )
                .child(
                    div()
                        .max_w(relative(0.8))
                        .truncate()
                        .text_size(px(if lit { 13.0 } else { 12.0 }))
                        .font_weight(if lit { FontWeight::MEDIUM } else { FontWeight::NORMAL })
                        .text_color(if lit { colors::TEXT_PRIMARY() } else { colors::TEXT_MUTED() })
                        .child(label),
                );
            place(r).p(px(TILE_GAP / 2.0)).opacity(appear).child(card).into_any_element()
        });
        Some(div().absolute().size_full().child(scrim).children(boxes).into_any_element())
    }

    /// A live miniature of the layout, for the title bar's layout button.
    pub(super) fn layout_minimap(&self, w: f32, h: f32) -> impl IntoElement {
        let (rects, focus) = match self.current_tiling() {
            Some(t) => (t.layout.rects(), Some(t.focus.clone())),
            None => (vec![(ActiveTab::Chat, Frac::FULL)], None),
        };
        div().relative().w(px(w)).h(px(h)).children(rects.into_iter().map(move |(tab, r)| {
            let on = Some(&tab) == focus.as_ref();
            div()
                .absolute()
                .left(px(r.x * w))
                .top(px(r.y * h))
                .w(px(r.w * w))
                .h(px(r.h * h))
                .p(px(0.75))
                .child(
                    div()
                        .size_full()
                        .rounded(px(1.5))
                        .border_1()
                        .border_color(if on { tint(colors::ACCENT_LEAF(), 0.9) } else { colors::TEXT_MUTED() })
                        .when(on, |d| d.bg(tint(colors::ACCENT_LEAF(), 0.25))),
                )
        }))
    }
}
