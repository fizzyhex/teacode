//! Where the parts of a conversation pane go: the conversation, the composer and, in a session
//! nobody has written in yet, the greeting over it.
//!
//! The composer is one element throughout. In a conversation it stands at the pane's bottom; on
//! the home view it stands near the middle, and when that changes it flies from one place to the
//! other. The place it is going to is worked out from what it measures in this very frame, and
//! the flight is an offset from there that dies away, so it always lands exactly, whatever grows,
//! shrinks or is resized on the way.
//!
//! The home view is one page (home_page.rs): a hero as tall as the pane (scene, greeting,
//! composer), and what comes below it.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::Instant;

use gpui::{
    point, px, size, AnyElement, App, AvailableSpace, Bounds, Element, ElementId, EntityId, GlobalElementId, InspectorElementId,
    ContentMask, LayoutId, Pixels, Style, Window,
};

use super::home_page::{Below, BelowView, Page};

/// Where the composer and the cards over it start on the home view while there is little in them,
/// as a share of the pane's height.
const REST: f32 = 0.6;
/// About the composer's height with one line in it; what is beyond it counts as grown.
const ONE_LINE: f32 = 112.0;
/// How much of what it grows by goes up; the rest goes down.
const GROWS_UP: f32 = 0.6;
/// This share of the pane stays sky, as long as there is room under it.
const SKY: f32 = 0.24;
/// Kept free under the composer on the home view, when it has grown that far.
const BOTTOM_AIR: f32 = 10.0;
/// How far over the skyline the greeting stands, as a share of the sky at rest: in the calm part,
/// over the horizon.
const OVER_LAND: f32 = 0.47;
/// Bare ground between the skyline and the composer.
const GROUND: f32 = 12.0;
/// Kept free under the greeting for the trees on the skyline.
const TREES: f32 = 40.0;
/// Kept free over the greeting.
const TOP_AIR: f32 = 22.0;
/// The composer's width on the home view, its side padding included; a conversation's is wider.
pub(super) const HOME_W: f32 = 760.0 + 32.0;
/// The greeting's line, the clock's line and the gap between them.
pub(super) const GREETING_H: f32 = 36.0;
pub(super) const CLOCK_H: f32 = 20.0;
pub(super) const CLOCK_GAP: f32 = 8.0;
/// Over how many pixels of missing room the clock, then the greeting, fade away.
const YIELD_OVER: f32 = 18.0;
/// How fast the composer flies (a critically damped spring's angular frequency, 1/s).
const FLIGHT: f32 = 9.5;
/// On the home view everything follows the composer's changes of height a little quicker.
const FOLLOW: f32 = 16.0;

/// How much slower than the land the far layers of the scene move as the page is scrolled.
const FAR: f32 = 0.08;

/// How far the page is drawn scrolled: in whole dots of the scene (`dot`, in logical pixels), so
/// that it and the land's edge stay in step with the words on it. A glide's end is finer than that
/// once the scene is out of view.
fn on_dots(at: f32, pane_h: f32, dot: f32, scale: f32) -> f32 {
    let step = if at < pane_h { dot } else { 1.0 / scale };
    (at / step).round() * step
}

/// The home view's layout for one frame, from the pane's top.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) struct HomeFit {
    /// The composer's top.
    pub composer: f32,
    /// The greeting's bottom.
    pub greeting: f32,
    /// How much of the greeting and of the clock over it there is room for (0..=1).
    pub greeting_shown: f32,
    pub clock_shown: f32,
}

/// The greeting's bottom, over a skyline at `start`. It rises as the land does, step for step, so
/// what grows on the land never reaches it; without the room for that, as far down as the trees allow.
fn greeting_over(start: f32, pane_h: f32) -> f32 {
    (start - pane_h * REST * OVER_LAND).max((TOP_AIR + CLOCK_H + CLOCK_GAP + GREETING_H).min(start - TREES))
}

/// Lays out the home view. A growing prompt, and the cards over it (`above`), take room both
/// upwards, where the land rises with them, and downwards, until they near the pane's bottom or
/// the last of the sky. The greeting stays over them; first the clock and then the greeting give
/// way when that gets too tight.
pub(super) fn home_fit(pane_h: f32, above: f32, composer: f32) -> HomeFit {
    let all = above + composer;
    let lowest = pane_h - all - BOTTOM_AIR;
    let start = (pane_h * REST - (all - ONE_LINE).max(0.0) * GROWS_UP).max(pane_h * SKY).min(lowest);
    // Taller than the pane: the composer's own bottom stays in view, as in a conversation.
    let top = (start + above).max(0.0).min((pane_h - composer).max(0.0));
    let greeting = greeting_over(top - above, pane_h);
    let shown = |needs: f32| ((greeting - TOP_AIR / 2.0 - needs) / YIELD_OVER + 1.0).clamp(0.0, 1.0);
    HomeFit { composer: top, greeting, greeting_shown: shown(GREETING_H), clock_shown: shown(GREETING_H + CLOCK_GAP + CLOCK_H) }
}

/// A value on its way to a target: an offset from it that dies away as a critically damped
/// spring does. Turned round halfway, it carries its speed over, so nothing jerks.
#[derive(Clone, Copy, Debug)]
struct Glide {
    target: f32,
    offset: f32,
    speed: f32,
    at: Instant,
    pace: f32,
}

impl Glide {
    fn resting(target: f32, now: Instant) -> Self {
        Self { target, offset: 0.0, speed: 0.0, at: now, pace: 1.0 }
    }

    /// The offset left and its speed.
    fn sample(&self, now: Instant) -> (f32, f32) {
        let t = now.saturating_duration_since(self.at).as_secs_f32();
        let k = self.speed + self.pace * self.offset;
        let fall = (-self.pace * t).exp();
        ((self.offset + k * t) * fall, (self.speed - self.pace * k * t) * fall)
    }

    fn moving(&self, now: Instant) -> bool {
        let (d, v) = self.sample(now);
        d.abs() > 0.25 || v.abs() > 4.0
    }

    fn value(&self, now: Instant) -> f32 {
        if self.moving(now) { self.target + self.sample(now).0 } else { self.target }
    }

    /// Heads for `target` from wherever it is now.
    fn head_for(&mut self, target: f32, pace: f32, now: Instant) {
        let (offset, speed) = if self.moving(now) { self.sample(now) } else { (0.0, 0.0) };
        *self = Self { target, offset: self.target + offset - target, speed, at: now, pace };
    }

    /// The target itself moved (the composer grew, the pane was resized): keep to it.
    fn follow(&mut self, target: f32) {
        self.target = target;
    }

    /// The next frame's target on the home view: a change is eased into, unless it comes from the
    /// pane being resized or things are to be `still`.
    fn settle(&mut self, target: f32, turned: bool, still: bool, resized: bool, now: Instant) {
        if self.target.is_nan() || still {
            *self = Self::resting(target, now);
        } else if turned {
            self.head_for(target, FLIGHT, now);
        } else if resized {
            self.follow(target);
        } else if (self.target - target).abs() > 0.5 {
            // One that is already flying keeps its pace.
            let pace = if self.moving(now) { self.pace } else { FOLLOW };
            self.head_for(target, pace, now);
        }
    }
}

/// Where things were on the last frame.
struct Placed {
    /// Which session, and whether as the home view.
    session: String,
    home: bool,
    pane_h: f32,
    /// The composer's top and its width.
    top: Glide,
    width: Glide,
    /// Where the land's skyline is: over the composer and its cards. Without one (a session that
    /// was simply opened) the scene fades where it stood.
    land: Option<Glide>,
    /// The greeting's bottom.
    greeting: Glide,
    /// How far the hero is scrolled. When a conversation takes over it glides back down, and the
    /// composer with it.
    page: Glide,
    /// The home view's last layout: the greeting fades out where it was.
    fit: HomeFit,
}

/// The home view on screen, for the scene behind it (painted by the root, under the grid).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct HeroRect {
    /// The pane.
    pub pane: Bounds<Pixels>,
    /// The hero: as big as the pane, moved up as the page is scrolled.
    pub hero: Bounds<Pixels>,
    /// How far the scene's far layers are behind it.
    pub far: Pixels,
    /// The land's skyline.
    pub land: Pixels,
    pub radius: Pixels,
}

/// What the stage remembers between frames; shared with the app.
#[derive(Clone, Default)]
pub(super) struct StageMemo {
    placed: Rc<RefCell<Option<Placed>>>,
    pub hero: Rc<Cell<Option<HeroRect>>>,
}

impl StageMemo {
    /// The conversation pane left the screen: when it is back, everything is in place already.
    pub fn forget(&self) {
        *self.placed.borrow_mut() = None;
    }
}

/// How a session's change between home and conversation is shown.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Change {
    /// The composer flies.
    Fly,
    /// It is simply there (another session was opened).
    Cut,
}

/// Draws the greeting block for the room there is, in a pane this wide.
pub(super) type HeroFn = Box<dyn FnOnce(HomeFit, f32) -> AnyElement>;

pub(super) struct Stage {
    pub session: String,
    pub home: bool,
    pub change: Change,
    pub page: Page,
    /// The conversation; left out while the home view stands still.
    pub talk: Option<AnyElement>,
    /// Drawn over it while any of it shows.
    pub hero: Option<HeroFn>,
    /// The rest of the home page, for as long as any of it shows.
    pub below: Option<Box<dyn Below>>,
    /// The cards over the composer.
    pub above: Option<AnyElement>,
    pub composer: Option<AnyElement>,
    pub radius: Pixels,
    pub memo: StageMemo,
    /// Told when the hero changes size, so the scene is drawn again for it.
    pub app: EntityId,
}

/// The greeting and what is below, built once their room is known.
pub(super) struct Built {
    hero: Option<AnyElement>,
    below: Option<AnyElement>,
    /// Scrolled up, the page ends at the pane's edge; else the composer's shadow may cross it.
    clip: Option<ContentMask<Pixels>>,
}

impl Element for Stage {
    type RequestLayoutState = ();
    type PrepaintState = Built;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, ()) {
        let mut style = Style::default();
        style.size = size(gpui::relative(1.0).into(), gpui::relative(1.0).into());
        style.flex_grow = 1.0;
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        let now = Instant::now();
        let (pane_w, pane_h) = (f32::from(bounds.size.width), f32::from(bounds.size.height));
        let still = crate::theme::reduce_motion();
        let mut memo = self.memo.placed.borrow_mut();

        // The width first: the composer's height depends on it.
        let width = if self.home { pane_w.min(HOME_W) } else { pane_w };
        let was = memo.take().filter(|p| self.change == Change::Fly || (p.session == self.session && p.home == self.home));
        let turned = was.as_ref().is_some_and(|p| p.home != self.home);
        let mut placed = was.unwrap_or_else(|| Placed {
            session: String::new(),
            home: self.home,
            pane_h,
            top: Glide::resting(f32::NAN, now),
            land: None,
            width: Glide::resting(width, now),
            greeting: Glide::resting(f32::NAN, now),
            page: Glide::resting(0.0, now),
            fit: HomeFit::default(),
        });
        if turned && !still {
            placed.width.head_for(width, FLIGHT, now);
        } else if still {
            placed.width = Glide::resting(width, now);
        } else {
            placed.width.follow(width);
        }
        // Whole pixels, so the composer's text and borders stay crisp and still on the way.
        let drawn_w = placed.width.value(now).clamp(0.0, pane_w).round();
        let room = size(AvailableSpace::Definite(px(drawn_w)), AvailableSpace::MinContent);
        let above_h = self.above.as_mut().map_or(0.0, |el| f32::from(el.layout_as_root(room, window, cx).height));
        let composer_h = self.composer.as_mut().map_or(0.0, |el| f32::from(el.layout_as_root(room, window, cx).height));

        // Then where it goes.
        let docked = pane_h - composer_h;
        if self.home {
            let resized = (placed.pane_h - pane_h).abs() > 0.5;
            let fit = home_fit(pane_h, above_h, composer_h);
            placed.fit = fit;
            placed.top.settle(fit.composer, turned, still, resized, now);
            // It comes up from where the composer stood.
            placed.land.get_or_insert(Glide::resting(if turned { docked - above_h } else { f32::NAN }, now)).settle(
                fit.composer - above_h,
                turned,
                still,
                resized,
                now,
            );
            // The greeting keeps its place when it leaves; while it stays it drifts after the composer.
            placed.greeting.settle(fit.greeting, false, still || turned || placed.session != self.session, resized, now);
        } else {
            if placed.top.target.is_nan() || still {
                placed.top = Glide::resting(docked, now);
            } else if turned {
                placed.top.head_for(docked, FLIGHT, now);
            } else {
                placed.top.follow(docked);
            }
            if let Some(land) = &mut placed.land {
                if turned && !still {
                    land.head_for(docked - above_h, FLIGHT, now);
                } else if !still {
                    land.follow(docked - above_h);
                }
            }
        }
        placed.pane_h = pane_h;
        // The page's scroll moves all of it.
        let below_h = self.below.as_ref().map_or(0.0, |b| b.height(pane_w));
        if self.home || below_h > 0.0 {
            self.page.lay(bounds, below_h);
        }
        let scale = window.scale_factor();
        let at = on_dots(self.page.at(), pane_h, crate::scene::dot_px(scale) as f32 / scale, scale);
        if self.home {
            placed.page = Glide::resting(at, now);
        } else if still {
            placed.page = Glide::resting(0.0, now);
        } else if turned {
            // From far down the page the composer comes in from just over the pane.
            placed.page = Glide::resting(at.min(placed.top.value(now) + composer_h), now);
            placed.page.head_for(0.0, FLIGHT, now);
        }
        let scrolled = placed.page.value(now);
        let y = (placed.top.value(now).min(docked) - scrolled).round();
        placed.home = self.home;
        placed.session = self.session.clone();
        if [&placed.top, &placed.width, &placed.greeting, &placed.page].iter().any(|g| g.moving(now)) || placed.land.is_some_and(|l| l.moving(now)) {
            window.request_animation_frame();
        }

        // The conversation has its final size from the first frame of a flight.
        if let Some(talk) = &mut self.talk {
            let h = px((docked - above_h).max(0.0));
            talk.layout_as_root(size(AvailableSpace::Definite(bounds.size.width), AvailableSpace::Definite(h)), window, cx);
            talk.prepaint_at(bounds.origin, window, cx);
        }
        let clip = (scrolled > 0.0).then_some(ContentMask { bounds });
        let view = BelowView { pane_w, pane_h, at, room: pane_h - placed.top.value(now) - composer_h };
        let below = self.below.take().filter(|_| self.home || placed.fit != HomeFit::default()).map(|below| {
            let mut el = below.draw(view, window, cx);
            window.with_content_mask(Some(ContentMask { bounds }), |window| {
                el.layout_as_root(size(AvailableSpace::Definite(bounds.size.width), AvailableSpace::Definite(bounds.size.height)), window, cx);
                el.prepaint_at(bounds.origin, window, cx);
            });
            el
        });
        let greeting = placed.greeting;
        let hero = self.hero.take().filter(|_| !greeting.target.is_nan()).map(|draw| {
            let mut el = draw(placed.fit, pane_w);
            let h = f32::from(el.layout_as_root(size(AvailableSpace::Definite(bounds.size.width), AvailableSpace::MinContent), window, cx).height);
            window.with_content_mask(clip.clone(), |window| {
                el.prepaint_at(bounds.origin + point(px(0.0), px((greeting.value(now) - scrolled - h).round())), window, cx);
            });
            el
        });
        let x = ((pane_w - drawn_w) / 2.0).round();
        window.with_content_mask(clip.clone(), |window| {
            if let Some(above) = &mut self.above {
                above.prepaint_at(bounds.origin + point(px(x), px(y - above_h)), window, cx);
            }
            if let Some(composer) = &mut self.composer {
                composer.prepaint_at(bounds.origin + point(px(x), px(y)), window, cx);
            }
        });
        let land = placed.land.map(|l| bounds.top() + px(l.value(now) - scrolled - GROUND));
        *memo = Some(placed);

        let hero_at = |pane: Bounds<Pixels>| pane - point(px(0.0), px(scrolled));
        let far = px(on_dots(scrolled * FAR, pane_h, crate::scene::dot_px(scale) as f32 / scale, scale));
        if let Some(land) = land.filter(|_| !self.home) {
            // On its way down with the composer, while the scene fades.
            self.memo.hero.set(self.memo.hero.get().map(|h| HeroRect { land, hero: hero_at(h.pane), far, ..h }));
        } else if let Some(land) = land {
            let rect = HeroRect { pane: bounds, hero: hero_at(bounds), far, land, radius: self.radius };
            let before = self.memo.hero.replace(Some(rect));
            if before.map(|b| b.hero.size) != Some(rect.hero.size) {
                let app = self.app;
                window.defer(cx, move |_, cx| cx.notify(app));
            }
        }
        Built { hero, below, clip }
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        built: &mut Built,
        window: &mut Window,
        cx: &mut App,
    ) {
        if let Some(talk) = &mut self.talk {
            talk.paint(window, cx);
        }
        if let Some(below) = &mut built.below {
            window.with_content_mask(Some(ContentMask { bounds }), |window| below.paint(window, cx));
        }
        window.with_content_mask(built.clip.take(), |window| {
            for el in [&mut built.hero, &mut self.above, &mut self.composer] {
                if let Some(el) = el {
                    el.paint(window, cx);
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// A one-line composer with its padding, and one at its tallest.
    const LINE: f32 = 112.0;
    const FULL: f32 = 300.0;

    #[test]
    fn a_short_prompt_sits_in_the_lower_middle_under_the_greeting() {
        for pane in [560.0, 700.0, 820.0, 1000.0, 1400.0] {
            let f = home_fit(pane, 0.0, LINE);
            assert_eq!(f.composer, pane * REST);
            assert_eq!((f.greeting_shown, f.clock_shown), (1.0, 1.0));
            assert!(f.greeting < f.composer && f.greeting > pane * 0.2);
        }
    }

    #[test]
    fn a_growing_prompt_rises_and_leaves_some_sky() {
        for pane in [560.0, 820.0, 1400.0] {
            let mut last = home_fit(pane, 0.0, LINE);
            for h in (LINE as i32..=540).step_by(20) {
                let f = home_fit(pane, 0.0, h as f32);
                assert!(f.composer <= last.composer, "it never moves down as it grows");
                assert!(last.composer - f.composer <= 20.01, "nor up by more than it grew");
                assert!(f.composer + h as f32 <= pane - BOTTOM_AIR + 0.01);
                assert!(f.greeting_shown >= f.clock_shown, "the clock gives way first");
                assert!(f.composer >= pane * SKY - 0.01 || (f.composer + h as f32 - (pane - BOTTOM_AIR)).abs() < 0.01);
                last = f;
            }
        }
        // The greeting gives way when there is no room for it any more.
        assert_eq!(home_fit(560.0, 0.0, 540.0).greeting_shown, 0.0);
    }

    #[test]
    fn cards_take_room_as_a_long_prompt_does() {
        let f = home_fit(820.0, 200.0, LINE);
        assert!((f.composer - 200.0 - home_fit(820.0, 0.0, LINE + 200.0).composer).abs() < 0.01);
        assert!(f.composer - 200.0 >= f.greeting);
        // No room for both: the composer stays in the pane and the greeting goes.
        let f = home_fit(440.0, 300.0, LINE);
        assert!(f.composer + LINE <= 440.0);
        assert_eq!(f.greeting_shown, 0.0);
    }

    #[test]
    fn a_composer_taller_than_the_pane_keeps_its_bottom_in_view() {
        assert_eq!(home_fit(280.0, 0.0, FULL).composer, 0.0);
        let f = home_fit(305.0, 0.0, FULL);
        assert!(f.composer >= 0.0 && f.composer + FULL <= 305.0);
    }

    #[test]
    fn a_flight_starts_where_it_was_and_lands_on_the_target() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let mut g = Glide::resting(390.0, t0);
        g.head_for(708.0, FLIGHT, t0);
        assert!((g.value(t0) - 390.0).abs() < 0.01);
        let path: Vec<f32> = (0..=1500).step_by(8).map(|ms| g.value(at(ms))).collect();
        assert!(path.windows(2).all(|w| w[1] >= w[0] - 0.01), "it never turns back");
        assert!(path.iter().all(|y| *y <= 708.01), "nor overshoots");
        assert_eq!(g.value(at(1500)), 708.0);
        // The target may move on the way (the composer shrinks): it still lands on it.
        g.follow(720.0);
        assert_eq!(g.value(at(1500)), 720.0);
    }

    #[test]
    fn growing_is_eased_and_resizing_is_not() {
        let t0 = Instant::now();
        let mut g = Glide::resting(500.0, t0);
        g.settle(480.0, false, false, false, t0);
        assert!((g.value(t0) - 500.0).abs() < 0.01);
        assert_eq!(g.value(t0 + Duration::from_secs(1)), 480.0);
        g.settle(700.0, false, false, true, t0 + Duration::from_secs(1));
        assert_eq!(g.value(t0 + Duration::from_secs(1)), 700.0);
        g.settle(600.0, false, true, false, t0);
        assert_eq!(g.value(t0), 600.0);
    }

    #[test]
    fn a_flight_turned_round_keeps_its_place_and_speed() {
        let t0 = Instant::now();
        let mut g = Glide::resting(390.0, t0);
        g.head_for(708.0, FLIGHT, t0);
        let mid = t0 + Duration::from_millis(150);
        let (y, v) = (g.value(mid), g.sample(mid).1);
        g.head_for(390.0, FLIGHT, mid);
        assert!((g.value(mid) - y).abs() < 0.01);
        assert!((g.sample(mid).1 - v).abs() < 0.01);
        assert_eq!(g.value(mid + Duration::from_secs(2)), 390.0);
    }
}
