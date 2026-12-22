//! The home view: what a session shows until its first message. A landscape for the time of day
//! (scene.rs), the clock, a greeting, and the composer near the middle (home_stage.rs). The
//! first prompt sends the composer down to its usual place and the conversation takes over.

use std::collections::HashMap;

use gpui::Task;

use super::home_page::Page;
use super::home_stage::{self, Change, HeroFn, HeroRect, HomeFit, Stage, StageMemo};
use super::reflection::Past;
use super::*;
use crate::localtime::{self, ClockFormat};
use crate::scene::{Drawn, Scene};
use crate::theme::Fade;

/// Between a resize and drawing the scene again for the new size; the old image is scaled meanwhile.
const REDRAW_AFTER: Duration = Duration::from_millis(180);
/// A scene appearing, one taking over from another as the hour turns, and one redrawn for a new size.
const SCENE_IN: Duration = Duration::from_millis(700);
const SCENE_TURN: Duration = Duration::from_millis(1600);
const SCENE_REDRAW: Duration = Duration::from_millis(160);
/// How long the composer's box takes to close around an emptied draft as it flies.
const COLLAPSE: Duration = Duration::from_millis(420);

const HELLOS: [&str; 3] = ["Hello!", "Keep dreaming.", "Hey, what’s it today?"];

/// What a session is greeted with, settled when it is first shown.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Greeting {
    /// Prefer the one for the time of day (it follows the scene if the hour turns).
    of_the_hour: bool,
    /// Which of [`HELLOS`] otherwise, or when the hour has none of its own.
    hello: usize,
}

/// The greeting that belongs to a part of the day; the afternoon has none.
fn greeting_of(scene: Scene) -> Option<&'static str> {
    Some(match scene {
        Scene::Dawn => "Morning, early bird.",
        Scene::Forest => "Good morning.",
        Scene::Coast => return None,
        Scene::Evening | Scene::Dusk => "Evenin’.",
        Scene::Night => "What’s up, night owl?",
    })
}

impl Greeting {
    /// About half the time the one for the hour, else any of the others, never the last one again.
    fn pick(seed: u64, last: Option<Greeting>) -> Self {
        // splitmix64: neighbouring seeds land far apart.
        let mut z = seed.wrapping_add(0x9e37_79b9_7f4a_7c15);
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^= z >> 31;
        let hello = match last {
            None => (z >> 8) as usize % HELLOS.len(),
            Some(l) => (l.hello + 1 + (z >> 8) as usize % (HELLOS.len() - 1)) % HELLOS.len(),
        };
        Greeting { of_the_hour: z & 1 == 0, hello }
    }

    fn text(self, scene: Scene) -> &'static str {
        greeting_of(scene).filter(|_| self.of_the_hour).unwrap_or(HELLOS[self.hello])
    }
}

/// The id of a first prompt shown before the daemon has given it one.
pub(super) const ON_ITS_WAY: &str = "on-its-way";

/// A scene drawn for one pane size.
struct Shot {
    drawn: Drawn,
    scene: Scene,
    /// The size it was asked for, in device pixels.
    size: (u32, u32),
    since: Instant,
    fade: Duration,
}

/// A first prompt on its way to the daemon, kept in case it can't be sent.
struct Sending {
    session: String,
    text: String,
    /// When it was sent, as the daemon writes times.
    at: String,
    /// Sent with no connection: it waits in the client (rpc.rs) and goes once there is one, so
    /// the connection failing again doesn't bring it back.
    held: bool,
    attachments: Vec<PendingAttachment>,
    files: Vec<FileMention>,
}

pub(super) struct HomeUi {
    /// The home view is showing (or would, were the chat pane on screen), and for which session.
    on: bool,
    session: String,
    change: Change,
    /// The session list has arrived, so having no sessions means there are none.
    pub listed: bool,
    sending: Option<Sending>,
    /// Enter was pressed with no session open: send once the new one exists (the value: without follow-up).
    pub send_when_created: Option<bool>,
    greetings: HashMap<String, Greeting>,
    last_greeting: Option<Greeting>,
    /// Dev-only: an automation run's own greeting.
    pub automation_greeting: Option<String>,
    memo: StageMemo,
    /// The scene's light and the greeting's.
    light: Fade,
    words: Fade,
    /// How much the composer stands on bare ground, without its box; as long as its flight.
    bare: Fade,
    /// The scene last asked for and its size in device pixels.
    asked: Option<(Scene, u32, u32)>,
    drawing: Option<Task<()>>,
    /// The images on screen: one, or two while the newer fades in over the older.
    shots: Vec<Shot>,
    /// Wakes the clock at each minute while the home view shows.
    clock: Option<Task<()>>,
    /// The composer's height when its draft was sent from here, and when.
    collapse: Option<(f32, Instant)>,
    /// How far the page is scrolled, and what moves it.
    page: Page,
    pub scroll: crate::scroll::ScrollCtl,
    scrollbar: ScrollbarState,
    /// The pointer is at the pane's right edge, where the scrollbar is.
    at_bar: bool,
    /// The draft and whether the composer had the focus, as of the last frame: when either
    /// changes the page goes back to its top.
    draft: (String, usize),
    focused: bool,
    /// What is below the hero.
    pub past: Past,
}

impl Default for HomeUi {
    fn default() -> Self {
        Self {
            on: false,
            session: String::new(),
            change: Change::Cut,
            listed: false,
            sending: None,
            send_when_created: None,
            greetings: HashMap::new(),
            last_greeting: None,
            automation_greeting: None,
            memo: StageMemo::default(),
            light: Fade::new(Duration::from_millis(500), Duration::from_millis(520)),
            words: Fade::new(Duration::from_millis(700), Duration::from_millis(260)),
            bare: Fade::new(Duration::from_millis(500), Duration::from_millis(520)),
            asked: None,
            drawing: None,
            shots: Vec::new(),
            clock: None,
            collapse: None,
            page: Page::default(),
            scroll: Default::default(),
            scrollbar: Default::default(),
            at_bar: false,
            draft: Default::default(),
            focused: false,
            past: Past::default(),
        }
    }
}

impl HomeUi {
    pub fn on(&self) -> bool {
        self.on
    }

    /// There is a connection again: a prompt that waited for it is on its way.
    pub fn connected(&mut self) {
        if let Some(s) = &mut self.sending {
            s.held = false;
        }
    }

    pub fn sending_in(&self, session: Option<&str>) -> bool {
        self.sending.as_ref().is_some_and(|s| Some(s.session.as_str()) == session)
    }

    /// Back to the top of the page, gliding.
    pub fn to_top(&self) {
        if self.page.at() > 0.0 {
            self.scroll.glide_to(px(0.0));
        }
    }

    /// How much of the scene's light is on: panes let it through by this much.
    pub fn light(&self) -> f32 {
        self.light.sample().0
    }
}

/// The scene is asked for in the pane's own device pixels.
fn pixel_size(hero: &HeroRect, scale: f32) -> (u32, u32) {
    let px = |v: Pixels| (f32::from(v) * scale).round().max(1.0) as u32;
    (px(hero.hero.size.width), px(hero.hero.size.height))
}

/// Where a picture of `size` device pixels goes in the hero: over all of it, in the middle and on
/// its bottom edge, on whole device pixels so its dots stay crisp. One drawn for another size is
/// used meanwhile: as it is where it is large enough, else enlarged (the second value).
fn cover(size: (u32, u32), hero: Bounds<Pixels>, scale: f32) -> (Point<Pixels>, f32) {
    let (w, h) = (size.0 as f32 / scale, size.1 as f32 / scale);
    let (hw, hh) = (f32::from(hero.size.width), f32::from(hero.size.height));
    let within = 1.0 / scale;
    let k = if hw - w <= within && hh - h <= within { 1.0 } else { (hw / w).max(hh / h) };
    let on_pixel = |v: f32| px((v * scale).round() / scale);
    // Of the right size to a pixel, it starts at the hero's own corner.
    let slack = |room: f32, share: f32| if room.abs() <= within { 0.0 } else { room * share };
    let at = point(
        on_pixel(f32::from(hero.left()) + slack(hw - w * k, 0.5)),
        on_pixel(f32::from(hero.top()) + slack(hh - h * k, 1.0)),
    );
    (at, k)
}

impl TeaCodeApp {
    // ---- State ------------------------------------------------------------------------------

    /// Whether the active session has nothing in it yet. A session still being loaded counts as
    /// a conversation: opening one must not flash the home view first.
    fn wants_home(&self) -> bool {
        let Some(id) = self.active_session_id.as_deref() else {
            // No sessions at all, or no way to them.
            return (self.home.listed && self.sessions.is_empty()) || self.auth_error.is_some() || self.daemon_startup_issue.is_some();
        };
        if self.home.sending.as_ref().is_some_and(|s| s.session == id) || self.is_session_streaming(id) {
            return false;
        }
        match self.session_details.get(id) {
            Some(d) => {
                d.messages.is_empty()
                    && d.sections.is_empty()
                    && d.tools.is_empty()
                    && d.turns.is_empty()
                    && d.subagents.is_empty()
                    && d.asks.is_empty()
                    && !d.active_turn
                    && !d.has_interrupted_work
            }
            None => self.newly_created_sessions.contains(id),
        }
    }

    /// Brings the home view in line with the app. Once a frame, before anything is built.
    pub(super) fn sync_home(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // The first message has landed: nothing to give back any more, and the row that showed it
        // meanwhile becomes the message's own, carrying on with its entrance.
        let landed = self.home.sending.as_ref().and_then(|s| {
            let first = self.session_details.get(&s.session)?.messages.first()?;
            Some((s.session.clone(), first.id.clone()))
        });
        if let Some((session, id)) = landed {
            self.home.sending = None;
            let mut seen = self.entrance_seen.borrow_mut();
            if let Some(since) = seen.remove(&format!("item:{session}:u:{ON_ITS_WAY}")) {
                seen.insert(format!("item:{session}:u:{id}"), since);
            }
        }
        let session = self.active_session_id.clone().unwrap_or_default();
        let on = self.wants_home();
        let shown = self.current_tiling().is_some_and(|t| t.layout.contains(&ActiveTab::Chat));
        let input = self.chat_input.read(cx);
        let focused = input.focus_handle.is_focused(window);
        let attached = self.pending_attachments.len();
        let typed = on && (input.value() != self.home.draft.0 || attached != self.home.draft.1);
        if typed {
            self.home.draft = (input.value().to_string(), attached);
        }
        let h = &mut self.home;
        // The page is back at its top for whoever turns to the composer.
        if on && h.on && (typed || (focused && !h.focused)) {
            h.to_top();
        }
        h.focused = focused;
        let came = on && (!h.on || session != h.session);
        if came {
            if h.on {
                h.to_top();
            } else {
                h.scroll.cancel();
                h.page.reset();
            }
        }
        if on != h.on || session != h.session {
            // Only the session being started (or a new one) moves the composer; an existing one is simply there.
            h.change = if on || session == h.session || h.sending_in(Some(&session)) { Change::Fly } else { Change::Cut };
            if h.session.is_empty() {
                // The session made for a draft typed with none open keeps its greeting.
                if let Some(g) = h.greetings.remove("") {
                    h.greetings.insert(session.clone(), g);
                }
            }
            h.on = on;
            h.session = session;
        }
        if !shown {
            h.memo.forget();
        }
        h.light.set(on && shown);
        h.words.set(on && shown);
        h.bare.set(on);
        let (light, moving) = h.light.sample();
        self.sync_past(came, on && shown, window, cx);
        let h = &mut self.home;
        if moving || h.words.sample().1 || h.bare.sample().1 {
            self.motion_live.set(true);
        }
        if on && shown {
            self.start_home_clock(cx);
            self.ask_for_scene(window.scale_factor(), cx);
        } else {
            self.home.clock = None;
            if light <= 0.001 && self.home.asked.is_some() {
                // Off screen: nothing of it stays in memory.
                self.home.asked = None;
                self.home.drawing = None;
                self.rest_past(window, cx);
                for shot in self.home.shots.drain(..) {
                    cx.drop_image(shot.drawn.back, Some(window));
                    cx.drop_image(shot.drawn.land, Some(window));
                }
            }
        }
        self.settle_shots(window, cx);
    }

    /// Redraws at each full minute, so the clock and the scene follow the time.
    fn start_home_clock(&mut self, cx: &mut Context<Self>) {
        if self.home.clock.is_some() {
            return;
        }
        self.home.clock = Some(cx.spawn(async move |this, cx| loop {
            let left = 60 - localtime::now_wall().rem_euclid(60) as u64;
            // A little past it, so it never wakes just before; at most a minute, so a changed clock is caught up with.
            cx.background_executor().timer(Duration::from_millis(left * 1000 + 30)).await;
            if this.update(cx, |_, cx| cx.notify()).is_err() {
                return;
            }
        }));
    }

    /// Has the scene for this hour and pane size drawn, off the UI thread.
    fn ask_for_scene(&mut self, scale: f32, cx: &mut Context<Self>) {
        let Some(hero) = self.home.memo.hero.get() else { return };
        let scene = Scene::now();
        let (w, h) = pixel_size(&hero, scale);
        let want = (scene, w, h);
        let words = (home_stage::HOME_W * scale) as u32;
        if self.home.asked == Some(want) {
            return;
        }
        // Another size of the scene already up waits for the resizing to stop.
        let resized = self.home.shots.last().is_some_and(|s| s.scene == scene);
        self.home.asked = Some(want);
        self.home.drawing = Some(cx.spawn(async move |this, cx| {
            if resized {
                cx.background_executor().timer(REDRAW_AFTER).await;
            }
            let drawn = cx.background_executor().spawn(async move { scene.draw(w, h, scale, words) }).await;
            let _ = this.update(cx, |this, cx| {
                if this.home.asked != Some(want) {
                    return;
                }
                let Some(drawn) = drawn else { return };
                let fade = match this.home.shots.last() {
                    Some(s) if s.scene == scene => SCENE_REDRAW,
                    Some(_) => SCENE_TURN,
                    None => SCENE_IN,
                };
                this.home.shots.push(Shot { drawn, scene, size: (w, h), since: Instant::now(), fade });
                cx.notify();
            });
        }));
    }

    /// Lets go of images a newer one has fully covered.
    fn settle_shots(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let still = crate::theme::reduce_motion();
        let covered = self.home.shots.iter().rposition(|s| still || s.since.elapsed() >= s.fade).unwrap_or(0);
        for shot in self.home.shots.drain(..covered) {
            cx.drop_image(shot.drawn.back, Some(window));
            cx.drop_image(shot.drawn.land, Some(window));
        }
        if !still && self.home.shots.last().is_some_and(|s| s.since.elapsed() < s.fade) {
            self.motion_live.set(true);
        }
    }

    // ---- The first prompt -------------------------------------------------------------------

    /// A prompt is on its way in the home view's session: the conversation takes over now, not
    /// when the daemon has answered.
    pub(super) fn home_sending(&mut self, session: &str, text: &str, attachments: Vec<PendingAttachment>, files: Vec<FileMention>) {
        // (With no session open, the one just made for this prompt takes the home view over.)
        if !self.home.on || !(self.home.session == session || self.home.session.is_empty()) {
            return;
        }
        self.home.sending = Some(Sending { session: session.into(), text: text.into(), at: now_iso_utc(), held: !self.connected, attachments, files });
        self.home.collapse = self.composer_bounds.get().map(|b| (f32::from(b.size.height), Instant::now()));
    }

    /// It couldn't be sent (`session`: only that one's, `None`: the connection went with it). The home
    /// view comes back with the prompt in the composer, unless something else was typed since.
    pub(super) fn home_send_failed(&mut self, session: Option<&str>, cx: &mut Context<Self>) {
        self.home.send_when_created = None;
        if self.home.sending.as_ref().is_none_or(|s| session.map_or(s.held, |id| id != s.session)) {
            return;
        }
        let Some(sent) = self.home.sending.take() else { return };
        self.home.collapse = None;
        if self.session_details.get(&sent.session).is_some_and(|d| !d.messages.is_empty()) {
            return;
        }
        if !self.is_active(&sent.session) {
            self.drafts.insert(sent.session.clone(), sent.text);
            self.draft_attachments.insert(sent.session.clone(), sent.attachments);
            self.draft_file_mentions.insert(sent.session, sent.files);
            return;
        }
        if !self.chat_input.read(cx).value().trim().is_empty() || !self.pending_attachments.is_empty() {
            return;
        }
        self.pending_attachments = sent.attachments;
        self.draft_file_mentions.insert(sent.session.clone(), sent.files);
        self.restore_file_mentions(&sent.session, cx);
        let names: Vec<String> = self.pending_attachments.iter().map(|a| a.name.clone()).collect();
        let label = self.pill_labeler();
        let instance = self.instance_labeler_for(&sent.session);
        let device = self.device_labeler();
        self.chat_input.update(cx, |i, cx| {
            i.set_media_tokens(names);
            i.set_canonical(&sent.text, label, instance, device, cx);
        });
        cx.notify();
    }

    /// The first prompt as a message, from the moment it is sent until the daemon's own arrives.
    pub(super) fn home_echo(&self) -> Option<UserMessage> {
        let s = self.home.sending.as_ref().filter(|s| self.is_active(&s.session))?;
        let path = |a: &PendingAttachment| a.source_path.as_ref().unwrap_or(&a.preview_path).to_string_lossy().into_owned();
        Some(UserMessage {
            id: ON_ITS_WAY.into(),
            text: s.text.clone(),
            mentions: Vec::new(),
            attachments: s
                .attachments
                .iter()
                .map(|a| MediaAttachment {
                    id: a.id.clone(),
                    name: a.name.clone(),
                    kind: a.kind,
                    mime_type: a.mime_type.clone(),
                    path: path(a),
                    display_path: path(a),
                    size_bytes: a.size_bytes,
                    original_filename: a.original_filename.clone(),
                })
                .collect(),
            files: s.files.iter().map(|m| crate::protocol::FileRef { label: m.label.clone(), path: m.path.to_string_lossy().into_owned() }).collect(),
            timestamp: s.at.clone(),
            sender: None,
            author: None,
            delivery: None,
            read_at: None,
            steered: false,
            no_follow_up: false,
            devices: Vec::new(),
        })
    }

    /// How much of its box the composer has (0..=1): none on the home view, where its words stand
    /// on the ground itself. The box appears around them as they fly down.
    pub(super) fn composer_box(&self) -> f32 {
        1.0 - self.home.bare.sample().0
    }

    /// The least height of the composer's box: it closes around the emptied draft as it flies,
    /// instead of snapping shut.
    pub(super) fn composer_collapse(&self) -> Option<f32> {
        let (from, at) = self.home.collapse?;
        let t = at.elapsed().as_secs_f32() / COLLAPSE.as_secs_f32();
        if t >= 1.0 || self.home.on || crate::theme::reduce_motion() {
            return None;
        }
        self.motion_live.set(true);
        Some(from * (1.0 - ease_out(t)))
    }

    // ---- Drawing ----------------------------------------------------------------------------

    /// The scene, painted by the root over its backdrop grid, which it takes the place of: fine
    /// lines over a dither only blur both. Everything is painted solid and a veil of the page's
    /// colour over it does the fading, as two see-through layers would let the bright horizon
    /// shine through the land; the grid comes back with the veil.
    pub(super) fn render_scene(&self) -> Option<AnyElement> {
        let light = self.home.light();
        if light <= 0.001 || self.home.shots.is_empty() {
            return None;
        }
        let still = crate::theme::reduce_motion();
        let shots = &self.home.shots;
        let come = |s: &Shot| if still { 1.0 } else { ease_out((s.since.elapsed().as_secs_f32() / s.fade.as_secs_f32()).min(1.0)) };
        let veil = 1.0 - light * come(&shots[0]);
        let memo = self.home.memo.hero.clone();
        let layer = |opacity: f32, paint: Box<dyn FnOnce(HeroRect, Bounds<Pixels>, &mut Window)>| {
            let memo = memo.clone();
            let draw = move |root: Bounds<Pixels>, _: (), window: &mut Window, _: &mut App| {
                if let Some(h) = memo.get() {
                    paint(h, root, window);
                }
            };
            div().absolute().inset_0().opacity(opacity).child(canvas(|_, _, _| {}, draw).size_full()).into_any_element()
        };
        let picture = |shot: &Shot, land: bool| {
            let (image, size) = (if land { &shot.drawn.land } else { &shot.drawn.back }.clone(), shot.size);
            let (skyline, dot) = (shot.drawn.skyline as f32, shot.drawn.dot as f32);
            Box::new(move |h: HeroRect, _: Bounds<Pixels>, window: &mut Window| {
                let scale = window.scale_factor();
                let (mut at, k) = cover(size, h.hero, scale);
                at.y += h.far;
                if land {
                    // By whole dots, so the land's keep in step with the sky's.
                    let step = dot * k / scale;
                    let rise = f32::from(at.y - h.land) + skyline * k / scale;
                    at.y -= px((rise / step).round() * step);
                }
                let drawn = image.size(0);
                let whole = Bounds::new(at, gpui::size(px(drawn.width.0 as f32 * k / scale), px(drawn.height.0 as f32 * k / scale)));
                if whole.intersects(&h.pane) {
                    let _ = window.paint_image(whole.intersect(&h.pane), whole, h.radius.into(), image, 0, false);
                }
            })
        };
        let mut layers = Vec::with_capacity(shots.len() * 2 + 2);
        for (i, shot) in shots.iter().enumerate() {
            layers.push(layer(if i == 0 { 1.0 } else { come(shot) }, picture(shot, false)));
        }
        // Under the land's own picture it goes on as the page.
        layers.push(layer(
            1.0,
            Box::new(|h, _, window| {
                let ground = Bounds::from_corners(point(h.pane.left(), h.land.max(h.pane.top())), h.pane.bottom_right());
                window.paint_quad(gpui::fill(ground, colors::BG_VOID()).corner_radii(h.radius));
            }),
        ));
        for (i, shot) in shots.iter().enumerate() {
            // The old hour's land goes as the new one's comes; the same land drawn anew just covers it.
            let going = shots.get(i + 1).filter(|next| next.scene != shot.scene).map_or(1.0, |next| 1.0 - come(next));
            layers.push(layer(going * if i == 0 { 1.0 } else { come(shot) }, picture(shot, true)));
        }
        if veil > 0.001 {
            layers.push(layer(
                1.0,
                Box::new(move |h, root, window| {
                    window.paint_quad(gpui::fill(h.pane, tint(colors::BG_VOID(), veil)).corner_radii(h.radius));
                    window.with_content_mask(Some(gpui::ContentMask { bounds: h.pane, ..Default::default() }), |window| {
                        crate::theme::paint_backdrop_grid(root, veil, window);
                    });
                }),
            ));
        }
        Some(div().absolute().inset_0().children(layers).into_any_element())
    }

    /// The conversation pane: the conversation and its composer, or the home view.
    pub(super) fn render_stage(&mut self, tab: &ActiveTab, hosts_composer: bool, split: bool, cx: &mut Context<Self>) -> AnyElement {
        let home = *tab == ActiveTab::Chat && self.home.on;
        let (words, _) = self.home.words.sample();
        let hero = (*tab == ActiveTab::Chat && words > 0.001).then(|| self.home_words(words));
        let (talk, bar) = self.with_conv_pane(tab, |this| {
            let talk = (!home).then(|| this.render_conversation_view(cx));
            let bar = hosts_composer.then(|| this.render_chat_bar(cx));
            (talk, bar)
        });
        let (above, composer) = match bar {
            Some((above, composer)) => (above, Some(composer)),
            None => (None, None),
        };
        let below = (*tab == ActiveTab::Chat && words > 0.001).then(|| self.render_past(words, cx)).flatten();
        let page = self.home.page.clone();
        let stage = Stage {
            session: self.active_session_id.clone().unwrap_or_default(),
            home,
            change: self.home.change,
            page: page.clone(),
            talk,
            hero,
            below,
            above,
            composer,
            radius: px(if split { 9.0 } else { 0.0 }),
            // A subagent's pane has its own place for the composer, and no home view.
            memo: if *tab == ActiveTab::Chat { self.home.memo.clone() } else { StageMemo::default() },
            app: cx.entity_id(),
        };
        if !home {
            return stage.into_any_element();
        }
        // The scrollbar is there for whoever has scrolled, or reaches for it.
        let bar = if self.home.at_bar { 1.0 } else { (page.at() / 60.0).min(1.0) };
        div()
            .relative()
            .size_full()
            .child(stage)
            // After the stage, so it sees each wheel event before it.
            .child(crate::scroll::hook(page.clone(), &self.home.scroll).with_pixels())
            .child(
                div()
                    .id("home-scrollbar")
                    .absolute()
                    .top_0()
                    .right_0()
                    .w(px(12.0))
                    .h_full()
                    .opacity(bar)
                    .on_hover(cx.listener(|this, over: &bool, _, cx| {
                        this.home.at_bar = *over;
                        cx.notify();
                    }))
                    .child(scrollbar(page, self.home.scrollbar.clone())),
            )
            .into_any_element()
    }

    /// The clock and the greeting, `words` (0..=1) of the way in.
    fn home_words(&mut self, words: f32) -> HeroFn {
        let wall = localtime::now_wall();
        let scene = Scene::now();
        let format = ClockFormat::system();
        let (time, date) = (format.time(wall), format.date(wall));
        let session = self.home.session.clone();
        let greeting = match self.home.greetings.get(&session) {
            Some(g) => *g,
            None => {
                let seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos() as u64);
                let g = Greeting::pick(seed, self.home.last_greeting);
                self.home.last_greeting = Some(g);
                self.home.greetings.insert(session.clone(), g);
                g
            }
        };
        let text = match &self.home.automation_greeting {
            Some(t) => SharedString::from(t.clone()),
            None => greeting.text(scene).into(),
        };
        // Drifts up into place; another greeting (the hour turned) fades in where the last one was.
        let arriving = self.home.on;
        let rise = if arriving { (1.0 - words) * 10.0 } else { -(1.0 - words) * 8.0 };
        let fresh = if arriving { self.entrance(&format!("greeting:{session}:{text}"), Duration::from_millis(700)).unwrap_or(1.0) } else { 1.0 };
        let line = |h: f32| div().h(px(h)).line_height(px(h)).whitespace_nowrap();
        Box::new(move |fit: HomeFit, pane_w: f32| {
            div()
                .relative()
                .w_full()
                .top(px(rise))
                .opacity(words)
                .flex()
                .flex_col()
                .items_center()
                .when(fit.clock_shown > 0.0, |d| {
                    d.child(
                        line(home_stage::CLOCK_H)
                            .mb(px(home_stage::CLOCK_GAP))
                            .opacity(fit.clock_shown)
                            .flex()
                            .gap(px(12.0))
                            .text_size(px(13.0))
                            .text_color(tint(colors::TEXT_PRIMARY(), 0.72))
                            .child(date)
                            .child(div().text_color(colors::TEXT_PRIMARY()).font_weight(FontWeight::MEDIUM).child(time)),
                    )
                })
                .child(
                    line(home_stage::GREETING_H)
                        .opacity(fit.greeting_shown * fresh)
                        // Smaller between the sides of a narrow scene, which stand close.
                        .text_size(px(if pane_w < 600.0 { 22.0 } else { 27.0 }))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(colors::TEXT_PRIMARY())
                        .child(text),
                )
                .into_any_element()
        })
    }

    /// Dev-only: `clock <HH:MM[:SS]> [greeting…]` in an automation script.
    pub(crate) fn automation_clock(&mut self, at: &str, greeting: &str, cx: &mut Context<Self>) -> bool {
        self.home.automation_greeting = (!greeting.is_empty()).then(|| greeting.to_string());
        self.home.clock = None;
        cx.notify();
        localtime::automation_set_clock(at)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn greetings_mix_the_hours_own_with_the_rest() {
        let picks: Vec<Greeting> = (0..4000).map(|s| Greeting::pick(s, None)).collect();
        let hour = picks.iter().filter(|g| g.of_the_hour).count();
        assert!((1800..2200).contains(&hour), "{hour} of 4000 were the hour's own");
        for hello in 0..HELLOS.len() {
            assert!(picks.iter().any(|g| g.hello == hello));
            // Never the same general one twice running.
            let last = Some(Greeting { of_the_hour: false, hello });
            assert!((0..500).all(|s| Greeting::pick(s, last).hello != hello));
        }
    }

    #[test]
    fn the_hours_own_greeting_follows_the_scene() {
        let own = Greeting { of_the_hour: true, hello: 1 };
        let at = |hour| own.text(Scene::at(hour));
        assert_eq!(at(6), "Morning, early bird.");
        assert_eq!(at(9), "Good morning.");
        assert_eq!((at(18), at(21)), ("Evenin’.", "Evenin’."));
        assert_eq!((at(23), at(3)), ("What’s up, night owl?", "What’s up, night owl?"));
        // The afternoon has none of its own.
        assert_eq!(at(14), "Keep dreaming.");
        assert_eq!(Greeting { of_the_hour: false, hello: 0 }.text(Scene::Night), "Hello!");
        // Typographic apostrophes throughout.
        assert!((0..24).all(|h| !at(h).contains('\'')) && HELLOS.iter().all(|t| !t.contains('\'')));
    }

    #[test]
    fn a_picture_covers_the_hero_from_the_bottom() {
        let hero = Bounds::new(point(px(260.0), px(40.0)), gpui::size(px(1000.0), px(800.0)));
        // Drawn for this size, or to a pixel: at its corner, as it is.
        assert_eq!(cover((1500, 1200), hero, 1.5), (hero.origin, 1.0));
        assert_eq!(cover((1501, 1200), hero, 1.5), (hero.origin, 1.0));
        // Larger (the window shrank): not scaled, cut at the top and both sides.
        let (at, k) = cover((1200, 900), hero, 1.0);
        assert_eq!((at, k), (point(px(160.0), px(-60.0)), 1.0));
        // Too small: enlarged to cover.
        let (at, k) = cover((900, 500), hero, 1.0);
        assert!(at.x <= hero.left() && at.y <= hero.top() && k >= 1.6);
        assert!((f32::from(at.y) + 500.0 * k - f32::from(hero.bottom())).abs() < 1.0);
    }
}
