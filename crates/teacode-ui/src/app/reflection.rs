//! Below the home view's hero, for whoever scrolls: recent pictures (pocket.rs), then a timeline
//! of what was done (timeline.rs). Someone who doesn't sees the pictures' tops and no more.
//!
//! All of it comes from the daemon, asked once the home view has settled so it is never in the
//! way of anything, and only for the owner. What can't be had is left out without a word.

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;

use gpui::Task;

use super::home_page::{Below, BelowView};
use super::home_stage::HOME_W;
use super::pocket;
use super::timeline::{Laid, Picture, Row, Timeline, TimelinePage};
use super::*;
use crate::localtime::{self, ClockFormat};
use crate::palette::{pigment, Ink, Look, Scheme};
use crate::scene::Scene;
use crate::theme::Fade;
use crate::thumbs::{self, Made, Want};

/// The home view is left alone this long before anything is asked for.
const SETTLED: Duration = Duration::from_millis(900);
const PAGE: usize = 30;
/// More of the timeline is asked for when its end is this many panes away.
const AHEAD: f32 = 2.0;
/// Only after this long does waiting for more show.
const SLOW: Duration = Duration::from_millis(1200);
/// Small pictures kept, at most.
const KEPT: usize = 160;
/// A small picture's fade when it is ready.
const THUMB_IN: Duration = Duration::from_millis(260);

/// The timeline's line runs under the middle of the composer's "+".
const LINE_X: f32 = 9.0 + scale::CONTROL / 2.0;
const TEXT_X: f32 = LINE_X + 22.0;
const DOT: f32 = 7.0;
const THUMB_W: f32 = 72.0;
/// What is under the last row.
const FOOT: f32 = 72.0;
/// Without pictures the first day looks out over the pane's edge instead.
const DAY_PEEK: f32 = 38.0;

/// A recent picture that can be shown, and its shape.
#[derive(Clone)]
struct Photo {
    picture: Picture,
    shape: f32,
}

/// Small pictures ready to draw. Drawing asks for one; what isn't there is made and comes later.
#[derive(Default)]
struct Shelf {
    /// None: it can't be made.
    made: HashMap<Want, (Option<Made>, Instant)>,
    /// In the order they came, oldest first.
    order: VecDeque<Want>,
    /// What the last frame missed.
    missing: Vec<Want>,
}

impl Shelf {
    /// The picture and how far it has faded in.
    fn get(&mut self, want: &Want) -> Option<(Made, f32)> {
        match self.made.get(want) {
            Some((made, since)) => {
                let t = if crate::theme::reduce_motion() { 1.0 } else { (since.elapsed().as_secs_f32() / THUMB_IN.as_secs_f32()).min(1.0) };
                made.clone().map(|m| (m, ease_out(t)))
            }
            None => {
                if !self.missing.contains(want) {
                    self.missing.push(want.clone());
                }
                None
            }
        }
    }

    /// Whether it was tried, however that went.
    fn tried(&self, want: &Want) -> bool {
        self.made.contains_key(want)
    }

    fn put(&mut self, want: Want, made: Option<Made>) -> Vec<Made> {
        // (The few loose ones over the timeline stay.)
        if want.loose.is_none() {
            self.order.push_back(want.clone());
        }
        self.made.insert(want, (made, Instant::now()));
        let over = self.order.len().saturating_sub(KEPT);
        self.order.drain(..over).filter_map(|w| self.made.remove(&w)?.0).collect()
    }

    fn clear(&mut self) -> Vec<Made> {
        self.order.clear();
        self.missing.clear();
        self.made.drain().filter_map(|(_, (made, _))| made).collect()
    }
}

fn let_go(made: Vec<Made>, window: &mut Window, cx: &mut App) {
    for m in made {
        cx.drop_image(m.full, Some(window));
        if let Some(dim) = m.dim {
            cx.drop_image(dim, Some(window));
        }
    }
}

pub(super) struct Past {
    /// Fresh data is wanted as soon as the home view has settled and there is a connection.
    settling: Option<Task<()>>,
    due: bool,
    /// Which asking an answer belongs to.
    asked: u32,
    /// More is on its way, since when.
    more: Option<Instant>,
    slow: Option<Task<()>>,
    timeline: Rc<Timeline>,
    photos: Rc<Vec<Photo>>,
    checking: [Option<Task<()>>; 2],
    shelf: Rc<RefCell<Shelf>>,
    making: Option<Task<()>>,
    /// Small pictures that others took the place of.
    gone: Vec<Made>,
    shown: Fade,
    /// The pictures come up out of the pocket.
    up: Fade,
    hovered: Option<usize>,
    lifts: [Fade; pocket::MOST],
}

impl Default for Past {
    fn default() -> Self {
        Self {
            settling: None,
            due: false,
            asked: 0,
            more: None,
            slow: None,
            timeline: Rc::default(),
            photos: Rc::default(),
            checking: [None, None],
            shelf: Rc::default(),
            making: None,
            gone: Vec::new(),
            shown: Fade::new(Duration::from_millis(700), Duration::from_millis(200)),
            up: Fade::new(Duration::from_millis(900), Duration::from_millis(200)),
            hovered: None,
            lifts: std::array::from_fn(|_| Fade::new(Duration::from_millis(220), Duration::from_millis(320))),
        }
    }
}

fn hundredths(scale: f32) -> u32 {
    (scale * 100.0).round() as u32
}

fn photo_want(photo: &Photo, i: usize, scale: f32) -> Want {
    Want {
        path: photo.picture.path.clone(),
        w: (pocket::TALL * photo.shape * scale).round() as u32,
        h: (pocket::TALL * scale).round() as u32,
        radius: (5.0 * scale).round() as u32,
        loose: Some(pocket::tilt(i)),
        scale: hundredths(scale),
    }
}

fn thumb_want(picture: &Picture, scale: f32) -> Want {
    Want {
        path: picture.path.clone(),
        w: (THUMB_W * scale).round() as u32,
        h: (super::timeline::THUMB_H * scale).round() as u32,
        radius: (5.0 * scale).round() as u32,
        loose: None,
        scale: hundredths(scale),
    }
}

/// Pictures the app can show itself, and that are on this device: another one's aren't here.
fn at_hand(picture: &Picture) -> bool {
    crate::media::detect_media_from_path(&picture.path).is_some_and(|(kind, _)| kind == MediaKind::Image) && picture.path.is_file()
}

/// A session's dot: the light of the scene its first hour had, in the landscapes' own inks.
fn dot_color(scene: Scene) -> Rgba {
    match scene {
        Scene::Dawn | Scene::Evening => Look::of(Scheme::Adaptive, scene).ink(Ink::Light),
        Scene::Forest => gpui::rgb(pigment::AMBER),
        Scene::Coast => gpui::rgb(pigment::TEAL),
        Scene::Dusk => gpui::rgb(pigment::ROSE),
        Scene::Night => gpui::rgb(pigment::PURPLE),
    }
}

impl TeaCodeApp {
    /// Keeps the page's data and its fades going. Once a frame, from `sync_home`; `came` when the
    /// home view has just come up for a session, `on` while it shows.
    pub(super) fn sync_past(&mut self, came: bool, on: bool, window: &mut Window, cx: &mut Context<Self>) {
        let past = &mut self.home.past;
        if came {
            past.settling = Some(cx.spawn(async move |this, cx| {
                cx.background_executor().timer(SETTLED).await;
                let _ = this.update(cx, |this, cx| {
                    this.home.past.due = true;
                    cx.notify();
                });
            }));
        } else if !on {
            past.settling = None;
            past.due = false;
        }
        if on && past.due && self.connected && self.is_owner() {
            let past = &mut self.home.past;
            past.due = false;
            past.asked += 1;
            past.more = None;
            let n = past.asked;
            self.client.call(&format!("reflection.timeline:{n}"), "reflection.timeline", json!({ "limit": PAGE }));
            self.client.call(&format!("reflection.pictures:{n}"), "reflection.pictures", json!({ "limit": pocket::MOST + 3 }));
        }
        let guest = !self.is_owner();
        let past = &mut self.home.past;
        if guest && !(past.timeline.rows.is_empty() && past.photos.is_empty()) {
            past.timeline = Rc::default();
            past.photos = Rc::default();
        }
        if on && past.timeline.outdated(localtime::now_wall()) {
            Rc::make_mut(&mut past.timeline).lay_out(localtime::now_wall(), &ClockFormat::system());
        }
        let scale = window.scale_factor();
        let ready = !past.photos.is_empty() && {
            let mut shelf = past.shelf.borrow_mut();
            // All of them first, so they come up together.
            let missing: Vec<Want> = past.photos.iter().enumerate().map(|(i, p)| photo_want(p, i, scale)).filter(|w| !shelf.tried(w)).collect();
            let ready = missing.is_empty();
            if on && !ready {
                shelf.missing = missing;
            }
            ready
        };
        past.up.set(on && ready);
        past.shown.set(on && !past.timeline.rows.is_empty());
        let mut moving = past.up.sample().1 || past.shown.sample().1;
        for (i, lift) in past.lifts.iter_mut().enumerate() {
            lift.set(past.hovered == Some(i));
            moving |= lift.sample().1;
        }
        if moving {
            self.motion_live.set(true);
        }
        let past = &mut self.home.past;
        let_go(std::mem::take(&mut past.gone), window, cx);
        if on {
            self.make_small_pictures(cx);
        }
    }

    /// The home view is out of sight: its small pictures needn't stay in memory.
    pub(super) fn rest_past(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let past = &mut self.home.past;
        past.making = None;
        past.hovered = None;
        let made = past.shelf.borrow_mut().clear();
        let_go(made, window, cx);
    }

    /// Makes what drawing missed, one after the other, off the UI thread.
    fn make_small_pictures(&mut self, cx: &mut Context<Self>) {
        let past = &mut self.home.past;
        if past.making.is_some() || past.shelf.borrow().missing.is_empty() {
            return;
        }
        past.making = Some(cx.spawn(async move |this, cx| loop {
            // Always one the latest frame asked for: those scrolled past are skipped.
            let next = this.update(cx, |this, _| {
                let past = &mut this.home.past;
                let next = {
                    let mut shelf = past.shelf.borrow_mut();
                    let missing = std::mem::take(&mut shelf.missing);
                    let mut left = missing.into_iter().filter(|w| !shelf.made.contains_key(w));
                    let next = left.next();
                    let left: Vec<Want> = left.collect();
                    shelf.missing = left;
                    next
                };
                if next.is_none() {
                    past.making = None;
                }
                next
            });
            let Ok(Some(want)) = next else { return };
            let job = want.clone();
            let made = cx.background_executor().spawn(async move { thumbs::make(&job) }).await;
            let kept = this.update(cx, |this, cx| {
                let past = &mut this.home.past;
                let over = past.shelf.borrow_mut().put(want, made);
                past.gone.extend(over);
                cx.notify();
            });
            if kept.is_err() {
                return;
            }
        }));
    }

    pub(super) fn handle_reflection_response(&mut self, tag: &str, result: Result<Value, String>, cx: &mut Context<Self>) {
        let mut parts = tag.split(':');
        let (what, asked, more) = (parts.next(), parts.next().and_then(|n| n.parse::<u32>().ok()), parts.next().is_some());
        if asked != Some(self.home.past.asked) {
            return;
        }
        // A daemon from before there was a timeline, or no luck: it stays as it is.
        let Ok(value) = result else { return };
        if what == Some("reflection.pictures") {
            self.home.past.checking[0] = Some(cx.spawn(async move |this, cx| {
                let look = async move {
                    let pictures: Vec<Picture> = value.get("pictures").cloned().and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default();
                    let shaped = |picture: Picture| {
                        let shape = pocket::shape(at_hand(&picture).then(|| thumbs::aspect(&picture.path))??);
                        Some(Photo { picture, shape })
                    };
                    pictures.into_iter().filter_map(shaped).take(pocket::MOST).collect::<Vec<_>>()
                };
                let photos = cx.background_executor().spawn(look).await;
                let _ = this.update(cx, |this, cx| {
                    let past = &mut this.home.past;
                    let same = past.photos.iter().map(|p| &p.picture.path).eq(photos.iter().map(|p| &p.picture.path));
                    if !same {
                        past.up = Fade::new(Duration::from_millis(900), Duration::from_millis(200));
                    }
                    past.photos = Rc::new(photos);
                    cx.notify();
                });
            }));
            return;
        }
        self.home.past.checking[1] = Some(cx.spawn(async move |this, cx| {
            let read = async move {
                let mut page: TimelinePage = serde_json::from_value(value).ok()?;
                for s in &mut page.sessions {
                    s.pictures.retain(at_hand);
                }
                Some(page)
            };
            let Some(page) = cx.background_executor().spawn(read).await else { return };
            let _ = this.update(cx, |this, cx| {
                let past = &mut this.home.past;
                let timeline = Rc::make_mut(&mut past.timeline);
                if more {
                    past.more = None;
                    timeline.extend(page);
                } else {
                    timeline.refresh(page);
                }
                timeline.lay_out(localtime::now_wall(), &ClockFormat::system());
                cx.notify();
            });
        }));
    }

    fn more_of_the_past(&mut self, cx: &mut Context<Self>) {
        let past = &mut self.home.past;
        let Some(before) = past.timeline.next_before.clone().filter(|_| past.more.is_none() && self.connected) else { return };
        past.more = Some(Instant::now());
        past.slow = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(SLOW).await;
            let _ = this.update(cx, |_, cx| cx.notify());
        }));
        let tag = format!("reflection.timeline:{}:more", past.asked);
        self.client.call(&tag, "reflection.timeline", json!({ "limit": PAGE, "before": before }));
    }

    pub(super) fn past_session_gone(&mut self, id: &str) {
        let past = &mut self.home.past;
        if past.timeline.sessions.iter().any(|s| s.id == id) {
            let timeline = Rc::make_mut(&mut past.timeline);
            timeline.forget(id);
            timeline.lay_out(localtime::now_wall(), &ClockFormat::system());
        }
    }

    fn open_past_picture(&mut self, picture: &Picture, cx: &mut Context<Self>) {
        let title = picture.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        self.open_image_lightbox(picture.path.clone(), title, None, cx);
        if let Some(lb) = &mut self.lightbox {
            lb.session = Some((picture.session_id.clone(), picture.session_title.clone())).filter(|(id, _)| !id.is_empty());
        }
    }

    /// The page below the hero as it is now, `light` (0..=1) of the way in.
    pub(super) fn render_past(&self, light: f32, cx: &mut Context<Self>) -> Option<Box<dyn Below>> {
        let past = &self.home.past;
        if past.timeline.rows.is_empty() && past.photos.is_empty() {
            return None;
        }
        Some(Box::new(PastPage {
            app: cx.entity(),
            timeline: past.timeline.clone(),
            photos: past.photos.clone(),
            shelf: past.shelf.clone(),
            light,
            shown: past.shown.sample().0,
            up: past.up.sample().0,
            lifts: past.lifts.each_ref().map(|l| l.sample().0),
            slow: past.more.is_some_and(|since| since.elapsed() >= SLOW),
        }))
    }
}

struct PastPage {
    app: Entity<TeaCodeApp>,
    timeline: Rc<Timeline>,
    photos: Rc<Vec<Photo>>,
    shelf: Rc<RefCell<Shelf>>,
    light: f32,
    shown: f32,
    up: f32,
    lifts: [f32; pocket::MOST],
    slow: bool,
}

/// The composer's own width and where it starts, in a pane this wide.
fn column(pane_w: f32) -> (f32, f32) {
    let w = (pane_w.min(HOME_W) - 32.0).max(0.0);
    (((pane_w - w) / 2.0).round(), w)
}

impl PastPage {
    fn shapes(&self) -> Vec<f32> {
        self.photos.iter().map(|p| p.shape).collect()
    }

    /// An image over `area`, on whole device pixels.
    fn image(made: &Arc<RenderImage>, opacity: f32) -> AnyElement {
        let image = made.clone();
        let paint = move |b: Bounds<Pixels>, _: (), window: &mut Window, _: &mut App| {
            let scale = window.scale_factor();
            let on = |v: Pixels| px((f32::from(v) * scale).round() / scale);
            let at = Bounds::new(point(on(b.left()), on(b.top())), b.size);
            let _ = window.paint_image(at, at, Default::default(), image, 0, false);
        };
        div().absolute().inset_0().opacity(opacity).child(canvas(|_, _, _| {}, paint).size_full()).into_any_element()
    }

    fn photos(&self, view: &BelowView, scale: f32) -> Vec<AnyElement> {
        let (left, wide) = column(view.pane_w);
        let shapes = self.shapes();
        let risen = pocket::risen(view.at);
        // As they come and go they move in and out of the pocket; from the row they only fade.
        let spots = |i: usize| {
            let late = i as f32 * 0.09;
            let up = ((self.up * (1.0 + late) - late).max(0.0) * self.light).clamp(0.0, 1.0);
            pocket::spots(&shapes, wide, pocket::peek(view.room) * up, risen)[i]
        };
        let mut shelf = self.shelf.borrow_mut();
        let mut out = Vec::new();
        let mut captions = Vec::new();
        for (i, photo) in self.photos.iter().enumerate() {
            let spot = spots(i);
            let lift = self.lifts[i];
            let x = left + wide / 2.0 + spot.x - spot.w / 2.0;
            let y = view.pane_h - view.at + spot.y - spot.h / 2.0 - lift * (10.0 - 5.0 * risen);
            if y > view.pane_h + 20.0 || y + spot.h < -40.0 {
                continue;
            }
            let Some((made, _)) = shelf.get(&photo_want(photo, i, scale)) else { continue };
            // The picture as made is larger than its face by the room for corners and shadow.
            let k = spot.h / pocket::TALL / scale;
            let (w, h) = (made.size.0 as f32 * k, made.size.1 as f32 * k);
            let opacity = if risen > 0.0 { self.up * self.light } else { 1.0 };
            let lit = lift.max(risen);
            let app = self.app.clone();
            let picture = photo.picture.clone();
            let title = photo.picture.session_title.clone();
            out.push(
                div()
                    .id(("past-photo", i))
                    .absolute()
                    .left(px(x))
                    .top(px(y))
                    .w(px(spot.w))
                    .h(px(spot.h))
                    .cursor_pointer()
                    .on_hover({
                        let app = app.clone();
                        move |over, _, cx| {
                            app.update(cx, |this, cx| {
                                let past = &mut this.home.past;
                                if *over {
                                    past.hovered = Some(i);
                                } else if past.hovered == Some(i) {
                                    past.hovered = None;
                                }
                                cx.notify();
                            })
                        }
                    })
                    .on_click(move |_, _, cx| app.update(cx, |this, cx| this.open_past_picture(&picture, cx)))
                    .child(
                        div()
                            .absolute()
                            .left(px((spot.w - w) / 2.0))
                            .top(px((spot.h - h) / 2.0))
                            .w(px(w))
                            .h(px(h))
                            .children(made.dim.as_ref().filter(|_| lit < 1.0).map(|dim| Self::image(dim, opacity)))
                            .when(lit > 0.0, |d| d.child(Self::image(&made.full, lit * opacity))),
                    )
                    .into_any_element(),
            );
            let told = lift * risen * opacity;
            if told > 0.01 && !title.is_empty() {
                let w = spot.w.max(180.0);
                captions.push(
                    div()
                        .absolute()
                        .left(px((x + spot.w / 2.0 - w / 2.0).clamp(left, left + wide - w)))
                        .top(px(view.pane_h - view.at + spot.y + spot.h / 2.0 + 12.0))
                        .w(px(w))
                        .truncate()
                        .text_align(gpui::TextAlign::Center)
                        .text_size(px(11.5))
                        .line_height(px(16.0))
                        .text_color(tint(colors::TEXT_SECONDARY(), told))
                        .child(title)
                        .into_any_element(),
                );
            }
        }
        out.extend(captions);
        out
    }

    fn row(&self, laid: &Laid, last: bool, wide: f32, time_w: f32, scale: f32) -> AnyElement {
        let sessions = &self.timeline.sessions;
        let words = div().absolute().left(px(TEXT_X)).right_0().top(px(laid.air)).h(px(laid.h - laid.air)).min_w_0();
        let under = px(time_w);
        let rule = tint(colors::TEXT_MUTED(), 0.26);
        let mut dot = None;
        // The line starts at the first day's middle, and runs out under the last row.
        let first = laid.top <= 0.0;
        let from = if first { laid.air + 16.0 } else { 0.0 };
        let line = div().absolute().left(px(LINE_X - 0.5)).top(px(from)).w(px(1.0)).h(px(laid.h - from));
        let line = if last {
            line.bg(gpui::linear_gradient(180.0, gpui::linear_color_stop(rule, 0.3), gpui::linear_color_stop(tint(rule, 0.0), 1.0)))
        } else if first {
            line.bg(gpui::linear_gradient(180.0, gpui::linear_color_stop(tint(rule, 0.0), 0.0), gpui::linear_color_stop(rule, 1.0)))
        } else {
            line.bg(rule)
        };
        let content = match &laid.row {
            Row::Day { label, total } => words
                .flex()
                .items_baseline()
                .justify_between()
                .gap(px(16.0))
                .line_height(px(24.0))
                .child(div().flex_shrink_0().text_size(px(15.0)).font_weight(FontWeight::MEDIUM).text_color(colors::TEXT_PRIMARY()).child(label.clone()))
                .child(div().min_w_0().truncate().text_size(px(12.0)).text_color(colors::TEXT_MUTED()).child(total.clone()))
                .into_any_element(),
            Row::Session { ix, start, scene, facts } => {
                let s = &sessions[*ix];
                // A ring of the page's own black sets it off from the line.
                dot = Some(
                    div()
                        .absolute()
                        .left(px(LINE_X - DOT / 2.0 - 3.0))
                        .top(px(laid.air + 10.5 - DOT / 2.0 - 3.0))
                        .size(px(DOT + 6.0))
                        .rounded_full()
                        .bg(colors::BG_VOID())
                        .p(px(3.0))
                        .child(div().size(px(DOT)).rounded_full().bg(dot_color(*scene))),
                );
                let (app, id) = (self.app.clone(), s.id.clone());
                let title = if s.title.is_empty() { "Untitled".to_string() } else { s.title.clone() };
                words
                    .id(SharedString::from(format!("past-{}", s.id)))
                    .group("past-session")
                    .cursor_pointer()
                    .on_click(move |_, _, cx| {
                        app.update(cx, |this, cx| {
                            this.select_session(id.clone(), cx);
                            cx.notify();
                        })
                    })
                    .child(
                        div()
                            .flex()
                            .line_height(px(21.0))
                            .child(div().w(under).flex_shrink_0().text_size(px(12.0)).text_color(colors::TEXT_MUTED()).child(start.clone()))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(13.5))
                                    .text_color(mix(colors::TEXT_SECONDARY(), colors::TEXT_PRIMARY(), 0.62))
                                    .group_hover("past-session", |s| s.text_color(colors::TEXT_PRIMARY()))
                                    .child(title),
                            ),
                    )
                    .when(!facts.is_empty(), |d| {
                        d.child(div().ml(under).truncate().line_height(px(18.0)).text_size(px(12.0)).text_color(colors::TEXT_MUTED()).child(facts.clone()))
                    })
                    .into_any_element()
            }
            Row::Commit { ix, commit } => {
                let c = &sessions[*ix].commits[*commit];
                let count = |sign: &str, n: Option<u64>| n.filter(|n| *n > 0).map(|n| format!("{sign}{n}"));
                let changed: Vec<String> = [count("+", c.additions), count("−", c.deletions)].into_iter().flatten().collect();
                let quiet = || div().flex_shrink_0().font_family(MONO_FONT).text_size(px(11.0)).text_color(tint(colors::TEXT_MUTED(), 0.85));
                words
                    .pl(under)
                    .flex()
                    .items_baseline()
                    .gap(px(10.0))
                    .line_height(px(22.0))
                    .child(div().min_w_0().truncate().text_size(px(12.5)).text_color(colors::TEXT_SECONDARY()).child(c.subject.clone()))
                    .child(quiet().child(c.hash.chars().take(7).collect::<String>()))
                    .when(!changed.is_empty(), |d| d.child(quiet().child(changed.join(" "))))
                    .into_any_element()
            }
            Row::More { ix, hidden } => {
                let (app, id) = (self.app.clone(), sessions[*ix].id.clone());
                let label = if *hidden > 0 { format!("{hidden} more") } else { "Fewer".to_string() };
                words
                    .pl(under)
                    .flex()
                    .child(
                        div()
                            .id(SharedString::from(format!("past-more-{id}")))
                            .cursor_pointer()
                            .line_height(px(22.0))
                            .text_size(px(12.0))
                            .text_color(colors::TEXT_MUTED())
                            .hover(|s| s.text_color(colors::TEXT_PRIMARY()))
                            .on_click(move |_, _, cx| {
                                app.update(cx, |this, cx| {
                                    let timeline = Rc::make_mut(&mut this.home.past.timeline);
                                    timeline.toggle(&id);
                                    timeline.lay_out(localtime::now_wall(), &ClockFormat::system());
                                    cx.notify();
                                })
                            })
                            .child(label),
                    )
                    .into_any_element()
            }
            Row::Pictures { ix } => {
                let fits = (((wide - TEXT_X - time_w + 8.0) / (THUMB_W + 8.0)) as usize).max(1);
                let mut shelf = self.shelf.borrow_mut();
                let thumbs = sessions[*ix].pictures.iter().take(fits).enumerate().filter_map(|(n, picture)| {
                    let want = thumb_want(picture, scale);
                    let frame = div().id(SharedString::from(format!("past-thumb-{}-{n}", sessions[*ix].id))).relative().flex_shrink_0().w(px(THUMB_W)).h_full();
                    let Some((made, seen)) = shelf.get(&want) else {
                        // One that can't be made takes no room.
                        return (!shelf.tried(&want)).then(|| frame.into_any_element());
                    };
                    let (app, picture) = (self.app.clone(), picture.clone());
                    Some(
                        frame
                            .cursor_pointer()
                            .opacity(0.8 * seen)
                            .hover(|s| s.opacity(1.0))
                            .on_click(move |_, _, cx| app.update(cx, |this, cx| this.open_past_picture(&picture, cx)))
                            .child(Self::image(&made.full, 1.0))
                            .into_any_element(),
                    )
                });
                words.pl(under).flex().gap(px(8.0)).children(thumbs.collect::<Vec<_>>()).into_any_element()
            }
        };
        div().relative().w_full().h(px(laid.h)).child(line).children(dot).child(content).into_any_element()
    }
}

impl Below for PastPage {
    fn height(&self, pane_w: f32) -> f32 {
        let pictures = pocket::height(&self.shapes(), column(pane_w).1);
        pictures + if self.timeline.rows.is_empty() { 0.0 } else { self.timeline.height + FOOT }
    }

    fn draw(self: Box<Self>, view: BelowView, window: &mut Window, cx: &mut App) -> AnyElement {
        let scale = window.scale_factor();
        let (left, wide) = column(view.pane_w);
        // What the last frame missed may be scrolled past by now.
        self.shelf.borrow_mut().missing.retain(|w| w.loose.is_some());
        let photos = self.photos(&view, scale);
        let rows = &self.timeline.rows;
        let pictures = pocket::height(&self.shapes(), wide);
        // The page is as long either way: the room it gains here is under the last row.
        let peek = if self.photos.is_empty() { (view.room - 30.0).clamp(0.0, DAY_PEEK) } else { 0.0 };
        let top = view.pane_h - view.at + pictures - peek;
        let seen = self.timeline.between(-top, view.pane_h - top);
        let light = self.shown * self.light * if peek > 0.0 { 0.55 + 0.45 * (view.at / 90.0).min(1.0) } else { 1.0 };
        let timeline = (!seen.is_empty() && light > 0.001).then(|| {
            // A 12-hour clock takes more room.
            let time_w = if ClockFormat::system().time(0).chars().count() > 5 { 70.0 } else { 54.0 };
            let first = rows[seen.start].top;
            div()
                .absolute()
                .left(px(left))
                .top(px(top + first))
                .w(px(wide))
                .opacity(light)
                .children(seen.clone().map(|i| self.row(&rows[i], i + 1 == rows.len(), wide, time_w, scale)))
        });
        let end = top + self.timeline.height;
        if self.timeline.next_before.is_some() && end < view.pane_h * (1.0 + AHEAD) && view.at > 0.0 {
            let app = self.app.clone();
            window.defer(cx, move |_, cx| app.update(cx, |this, cx| this.more_of_the_past(cx)));
        }
        if !self.shelf.borrow().missing.is_empty() {
            let app = self.app.clone();
            window.defer(cx, move |_, cx| app.update(cx, |this, cx| this.make_small_pictures(cx)));
        }
        let waiting = (self.slow && end < view.pane_h).then(|| {
            div().absolute().left(px(left + TEXT_X)).top(px(end + 14.0)).text_size(px(12.0)).text_color(tint(colors::TEXT_MUTED(), light)).child("…")
        });
        div().relative().size_full().children(photos).children(timeline).children(waiting).into_any_element()
    }
}
