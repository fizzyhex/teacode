//! The app's colours: two schemes, both following the landscape of the hour (scene.rs).
//!
//! * [`Scheme::Lamplight`] keeps warm near-black surfaces and cream text all day; only the
//!   highlight takes the scene's light.
//! * [`Scheme::Adaptive`] gives the surfaces and the text a trace of the scene's hue as well.
//!
//! What means something never moves: the status [`pigment`]s and the [`code`] colours are the same in
//! both schemes at every hour. So anything drawn once and kept (highlighted code, diagrams,
//! logos) uses only those, and nothing kept has to be made again when the scene turns.
//!
//! The rest is read through `theme::colors`, thousands of times a frame, from one small table
//! ([`LIVE`]). A change eases that table along and has the window drawn again at each step; in
//! between and afterwards nothing here runs, but for a look at the clock every few seconds.

use std::sync::atomic::{AtomicU32, AtomicU8, Ordering::Relaxed};
use std::time::{Duration, Instant};

use gpui::{App, Global, Rgba, Task};
use serde::{Deserialize, Deserializer, Serialize};

use crate::localtime;
use crate::scene::Scene;

/// One scene handing over to the next, slow enough to go unnoticed; and picking a scheme.
const TURN: Duration = Duration::from_secs(60);
const CHOICE: Duration = Duration::from_millis(360);
/// The shortest wait between two steps of an ease (a timer runs over: this comes to about 60 a second).
const FRAME: Duration = Duration::from_millis(8);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Scheme {
    #[default]
    Lamplight,
    Adaptive,
}

impl Scheme {
    pub const ALL: [Scheme; 2] = [Scheme::Lamplight, Scheme::Adaptive];

    pub fn name(self) -> &'static str {
        match self {
            Scheme::Lamplight => "Lamplight",
            Scheme::Adaptive => "Adaptive",
        }
    }
}

/// A scheme this version doesn't know is the default one, without losing the other prefs beside it.
impl<'de> Deserialize<'de> for Scheme {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(match serde_json::Value::deserialize(d)?.as_str() {
            Some("adaptive") => Scheme::Adaptive,
            _ => Scheme::Lamplight,
        })
    }
}

/// The page, in every scheme at every hour: a scene's ground runs out into it.
pub const VOID: u32 = 0x050505;

/// Colours with a meaning of their own, mixed from the landscapes' inks.
pub mod pigment {
    pub const GREEN: u32 = 0x86ba78;
    pub const AMBER: u32 = 0xecc152;
    pub const BLUE: u32 = 0x7fabd6;
    pub const RED: u32 = 0xe8655f;
    pub const PURPLE: u32 = 0xb995d2;
    // More of them, for charts and diagrams that need to tell many things apart.
    pub const TEAL: u32 = 0x6fd0c2;
    pub const PERIWINKLE: u32 = 0xb3aff7;
    pub const ROSE: u32 = 0xe79ab4;
    pub const PEACH: u32 = 0xeba684;
}

/// Syntax colours, by the kinds of assets/highlight/palette.json.
pub mod code {
    use super::pigment;

    pub fn of(kind: &str) -> Option<u32> {
        Some(match kind {
            "comment" => 0x857b70,
            "keyword" => 0xdc96cf,
            "string" | "added" => 0x9dcb85,
            "number" => 0xecbc5e,
            "function" | "heading" => 0x78bbec,
            "type" => pigment::TEAL,
            "property" => pigment::PERIWINKLE,
            "punct" => 0xa0978b,
            "tag" | "removed" => 0xf07f6f,
            _ => return None,
        })
    }
}

/// Warm greys that hold in either scheme, for pictures that are drawn once and kept.
pub mod paper {
    pub const TEXT: u32 = 0xe8dfd0;
    pub const TEXT_SOFT: u32 = 0xaea599;
    pub const LINE: u32 = 0x7a7166;
    pub const EDGE: u32 = 0x5b534a;
    pub const EDGE_SOFT: u32 = 0x443e37;
    pub const RULE: u32 = 0x2c2723;
    pub const FILL_HIGH: u32 = 0x201c19;
    pub const FILL: u32 = 0x171412;
    pub const FILL_LOW: u32 = 0x100e0d;
    pub const GROUND: u32 = 0x0b0a09;
}

/// The surfaces and the text on them, darkest to lightest.
#[derive(Clone, Copy)]
struct Neutrals {
    surface: u32,
    elevated: u32,
    popover: u32,
    hover: u32,
    active: u32,
    muted: u32,
    secondary: u32,
    code: u32,
    primary: u32,
}

const LAMPLIGHT: Neutrals = Neutrals {
    surface: 0x0b0a09,
    elevated: 0x13110f,
    popover: 0x171412,
    hover: 0x1b1816,
    active: 0x23201d,
    muted: 0x7a7166,
    secondary: 0xaea599,
    code: 0xddd4c5,
    primary: 0xf3ebdd,
};

const fn adaptive(scene: Scene) -> Neutrals {
    match scene {
        // Rose, where the evening is copper.
        Scene::Dawn => Neutrals {
            surface: 0x0e0a0a,
            elevated: 0x171011,
            popover: 0x1b1314,
            hover: 0x201718,
            active: 0x2a1f20,
            muted: 0x83716f,
            secondary: 0xbba5a1,
            code: 0xe3d2cc,
            primary: 0xf8ece7,
        },
        Scene::Forest => Neutrals {
            surface: 0x090c0a,
            elevated: 0x0f1512,
            popover: 0x131a16,
            hover: 0x161e19,
            active: 0x1d2821,
            muted: 0x6e7e70,
            secondary: 0xa4b2a4,
            code: 0xd9dccb,
            primary: 0xf3f3e4,
        },
        Scene::Coast => Neutrals {
            surface: 0x080c0e,
            elevated: 0x0d1417,
            popover: 0x11191c,
            hover: 0x131d21,
            active: 0x19272c,
            muted: 0x657c83,
            secondary: 0x9db2b7,
            code: 0xd3dcd9,
            primary: 0xeef3ee,
        },
        Scene::Evening => Neutrals {
            surface: 0x0e0a09,
            elevated: 0x17100e,
            popover: 0x1b1411,
            hover: 0x201714,
            active: 0x2a1e1a,
            muted: 0x84705f,
            secondary: 0xb8a398,
            code: 0xe3d3c5,
            primary: 0xf8eee3,
        },
        Scene::Dusk => Neutrals {
            surface: 0x0a0b11,
            elevated: 0x10121b,
            popover: 0x141722,
            hover: 0x191b27,
            active: 0x212434,
            muted: 0x70769a,
            secondary: 0xa6abc4,
            code: 0xd5d7e4,
            primary: 0xeff0f8,
        },
        Scene::Night => Neutrals {
            surface: 0x0c0a11,
            elevated: 0x141019,
            popover: 0x18141f,
            hover: 0x1c1724,
            active: 0x251e30,
            muted: 0x7b7090,
            secondary: 0xada2bc,
            code: 0xdbd1e0,
            primary: 0xf3ecf4,
        },
    }
}

/// The light of each scene, which the highlight takes: kept clear of the status colours, the amber
/// of a warning above all.
const fn light(scene: Scene) -> u32 {
    match scene {
        Scene::Dawn => 0xffb5a3,    // first sun on cloud
        Scene::Forest => 0xc4d884,  // a leaf held against it
        Scene::Coast => 0x74cdbd,   // shallow water
        Scene::Evening => 0xff9456, // the sky over the roofs
        Scene::Dusk => 0xb6bff7,    // the moon's side of the mountain
        Scene::Night => 0xf0a3b9,   // the glow behind the ridge
    }
}

/// A colour that depends on the scheme and the hour.
#[derive(Clone, Copy)]
pub enum Ink {
    Surface,
    Elevated,
    Popover,
    Hover,
    Active,
    Muted,
    Secondary,
    Code,
    Primary,
    Light,
}

const INKS: usize = Ink::Light as usize + 1;

/// A value for each [`Ink`]: red, green and blue, 0..=1.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Look([[f32; 3]; INKS]);

impl Look {
    pub const fn of(scheme: Scheme, scene: Scene) -> Self {
        let n = match scheme {
            Scheme::Lamplight => LAMPLIGHT,
            Scheme::Adaptive => adaptive(scene),
        };
        let hexes = [n.surface, n.elevated, n.popover, n.hover, n.active, n.muted, n.secondary, n.code, n.primary, light(scene)];
        let mut inks = [[0.0; 3]; INKS];
        let mut i = 0;
        while i < INKS {
            let [_, r, g, b] = hexes[i].to_be_bytes();
            inks[i] = [r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0];
            i += 1;
        }
        Self(inks)
    }

    /// How a scheme looks now.
    pub fn now(scheme: Scheme) -> Self {
        Self::of(scheme, scene_now())
    }

    pub fn ink(&self, ink: Ink) -> Rgba {
        let [r, g, b] = self.0[ink as usize];
        Rgba { r, g, b, a: 1.0 }
    }

    fn toward(&self, to: &Self, t: f32) -> Self {
        let mut out = *self;
        for (ink, to) in out.0.iter_mut().zip(&to.0) {
            for (v, to) in ink.iter_mut().zip(to) {
                *v += (to - *v) * t;
            }
        }
        out
    }

    /// How many shades a screen can show between two looks: a step finer than one of them changes nothing.
    fn shades_to(&self, to: &Self) -> u32 {
        let most = self.0.iter().flatten().zip(to.0.iter().flatten()).map(|(a, b)| (a - b).abs()).fold(0.0, f32::max);
        (most * 255.0).ceil() as u32
    }
}

/// The colours in use. Written by the UI thread only; a read is three plain loads.
struct Live([[AtomicU32; 3]; INKS]);

static LIVE: Live = Live::new(Look::of(Scheme::Lamplight, Scene::Forest));

impl Live {
    const fn new(look: Look) -> Self {
        let mut inks = [const { [const { AtomicU32::new(0) }; 3] }; INKS];
        let mut i = 0;
        while i < INKS {
            let [r, g, b] = look.0[i];
            inks[i] = [AtomicU32::new(r.to_bits()), AtomicU32::new(g.to_bits()), AtomicU32::new(b.to_bits())];
            i += 1;
        }
        Self(inks)
    }

    #[inline(always)]
    fn ink(&self, ink: Ink) -> Rgba {
        let [r, g, b] = &self.0[ink as usize];
        let v = |c: &AtomicU32| f32::from_bits(c.load(Relaxed));
        Rgba { r: v(r), g: v(g), b: v(b), a: 1.0 }
    }

    fn look(&self) -> Look {
        Look(self.0.each_ref().map(|ink| ink.each_ref().map(|v| f32::from_bits(v.load(Relaxed)))))
    }

    fn set(&self, look: &Look) {
        for (ink, new) in self.0.iter().zip(&look.0) {
            for (v, new) in ink.iter().zip(new) {
                v.store(new.to_bits(), Relaxed);
            }
        }
    }
}

/// The colour in use for `ink`.
#[inline(always)]
pub fn live(ink: Ink) -> Rgba {
    LIVE.ink(ink)
}

/// The scheme and the scene in use, or being eased to.
static SCHEME: AtomicU8 = AtomicU8::new(Scheme::Lamplight as u8);
static SCENE: AtomicU8 = AtomicU8::new(Scene::Forest as u8);

pub fn scheme() -> Scheme {
    Scheme::ALL[SCHEME.load(Relaxed) as usize]
}

fn scene_now() -> Scene {
    Scene::at(localtime::civil_of_wall(localtime::now_wall()).3)
}

/// The ease under way; replacing it stops the one before.
#[derive(Default)]
struct Easing(Option<Task<()>>);

impl Global for Easing {}

/// Sets the colours before anything is drawn.
pub fn start(scheme: Scheme) {
    let scene = scene_now();
    SCHEME.store(scheme as u8, Relaxed);
    SCENE.store(scene as u8, Relaxed);
    LIVE.set(&Look::of(scheme, scene));
}

/// Follows the clock into the next scene. Called every few seconds by a timer that runs anyway (main.rs).
pub fn follow_clock(cx: &mut App) {
    let scene = scene_now();
    if SCENE.swap(scene as u8, Relaxed) != scene as u8 {
        ease_to(Look::of(scheme(), scene), TURN, cx);
    }
}

/// The user picked a scheme.
pub fn choose(new: Scheme, cx: &mut App) {
    if SCHEME.swap(new as u8, Relaxed) != new as u8 {
        let scene = scene_now();
        SCENE.store(scene as u8, Relaxed);
        ease_to(Look::of(new, scene), CHOICE, cx);
    }
}

/// Dev-only: an automation run has set the clock, and wants to see that hour now.
pub fn automation_jump(cx: &mut App) {
    start(scheme());
    cx.default_global::<Easing>().0 = None;
    cx.refresh_windows();
}

fn ease_to(to: Look, over: Duration, cx: &mut App) {
    let from = LIVE.look();
    let steps = from.shades_to(&to);
    if steps == 0 {
        cx.default_global::<Easing>().0 = None;
        return;
    }
    if crate::theme::reduce_motion() || cx.windows().is_empty() {
        cx.default_global::<Easing>().0 = None;
        LIVE.set(&to);
        // Views keep what they last drew: all of them have to be drawn again.
        cx.refresh_windows();
        return;
    }
    let every = (over / steps).max(FRAME);
    let started = Instant::now();
    let task = cx.spawn(async move |cx| loop {
        cx.background_executor().timer(every).await;
        let t = (started.elapsed().as_secs_f32() / over.as_secs_f32()).min(1.0);
        cx.update(|cx| {
            LIVE.set(&if t < 1.0 { from.toward(&to, t * t * (3.0 - 2.0 * t)) } else { to });
            cx.refresh_windows();
        });
        if t >= 1.0 {
            return;
        }
    });
    cx.default_global::<Easing>().0 = Some(task);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rgb(hex: u32) -> [f32; 3] {
        let [_, r, g, b] = hex.to_be_bytes();
        [r, g, b].map(|v| v as f32 / 255.0)
    }

    fn linear(c: [f32; 3]) -> [f32; 3] {
        c.map(|v| if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) })
    }

    /// WCAG contrast.
    fn contrast(a: [f32; 3], b: [f32; 3]) -> f32 {
        let l = |c| {
            let [r, g, b] = linear(c);
            0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05
        };
        let (a, b) = (l(a), l(b));
        a.max(b) / a.min(b)
    }

    /// How far apart two colours look: their distance in Oklab, in hundredths.
    fn apart(a: [f32; 3], b: [f32; 3]) -> f32 {
        let lab = |c| {
            let [r, g, b] = linear(c);
            let l = (0.412_221_46 * r + 0.536_332_55 * g + 0.051_445_995 * b).cbrt();
            let m = (0.211_903_5 * r + 0.680_699_5 * g + 0.107_396_96 * b).cbrt();
            let s = (0.088_302_46 * r + 0.281_718_85 * g + 0.629_978_7 * b).cbrt();
            [
                0.210_454_26 * l + 0.793_617_8 * m - 0.004_072_047 * s,
                1.977_998_5 * l - 2.428_592_2 * m + 0.450_593_7 * s,
                0.025_904_037 * l + 0.782_771_77 * m - 0.808_675_77 * s,
            ]
        };
        let (a, b) = (lab(a), lab(b));
        a.iter().zip(b).map(|(a, b)| (a - b).powi(2)).sum::<f32>().sqrt() * 100.0
    }

    fn all() -> impl Iterator<Item = (String, Look)> {
        Scheme::ALL.into_iter().flat_map(|scheme| Scene::ALL.map(|scene| (format!("{} {scene:?}", scheme.name()), Look::of(scheme, scene))))
    }

    /// Each surface with what it was before the schemes, when text was neutral grey.
    fn surfaces(look: &Look) -> [([f32; 3], u32); 6] {
        let ink = |i: Ink| look.0[i as usize];
        [
            (rgb(VOID), 0x050505),
            (ink(Ink::Surface), 0x0a0a0a),
            (ink(Ink::Elevated), 0x111111),
            (ink(Ink::Popover), 0x141416),
            (ink(Ink::Hover), 0x181818),
            (ink(Ink::Active), 0x1f1f1f),
        ]
    }

    #[test]
    fn text_reads_on_every_surface() {
        for (name, look) in all() {
            for (surface, was) in surfaces(&look) {
                // Small muted and secondary text: never harder to read than the greys it replaced.
                for (ink, old) in [(Ink::Muted, 0x63636e), (Ink::Secondary, 0xa1a1aa)] {
                    let (now, before) = (contrast(look.0[ink as usize], surface), contrast(rgb(old), rgb(was)));
                    assert!(now >= before, "{name}: ink {} on the surface that was {was:06x}: {now:.2}, was {before:.2}", ink as usize);
                }
                // The main text is cream rather than white, so a little under its 15 to 18.5; 7 is the strictest rule there is.
                assert!(contrast(look.0[Ink::Primary as usize], surface) >= 13.5, "{name}: primary on {was:06x}");
                assert!(contrast(look.0[Ink::Code as usize], surface) >= 10.0, "{name}: code on {was:06x}");
                assert!(contrast(look.0[Ink::Light as usize], surface) >= 7.0, "{name}: highlight on {was:06x}");
                for p in [pigment::GREEN, pigment::AMBER, pigment::BLUE, pigment::RED, pigment::PURPLE] {
                    assert!(contrast(rgb(p), surface) >= 4.5, "{name}: {p:06x} on {was:06x}");
                }
            }
            // Surfaces step up evenly in light, so a hover or a selection always shows.
            let lights = surfaces(&look).map(|(s, _)| contrast(s, [0.0; 3]));
            assert!(lights.windows(2).all(|w| w[1] > w[0] * 1.005), "{name}: {lights:?}");
        }
    }

    #[test]
    fn the_highlight_is_no_status() {
        // Evening orange beside the amber warning is what this is about.
        for scene in Scene::ALL {
            for p in [pigment::GREEN, pigment::AMBER, pigment::BLUE, pigment::RED, pigment::PURPLE] {
                let d = apart(rgb(light(scene)), rgb(p));
                assert!(d >= 7.4, "{scene:?} beside {p:06x}: {d:.1}");
            }
        }
        assert!(apart(rgb(light(Scene::Evening)), rgb(pigment::AMBER)) >= 11.0);
    }

    #[test]
    fn code_colours_differ_and_read() {
        let kinds = ["comment", "keyword", "string", "number", "function", "type", "property", "punct", "tag"];
        let colours = kinds.map(|k| rgb(code::of(k).unwrap()));
        for (i, a) in colours.iter().enumerate() {
            assert!(contrast(*a, rgb(LAMPLIGHT.elevated)) >= 4.0, "{}", kinds[i]);
            for (j, b) in colours.iter().enumerate().skip(i + 1) {
                assert!(apart(*a, *b) >= 7.5, "{} and {}: {:.1}", kinds[i], kinds[j], apart(*a, *b));
            }
        }
    }

    #[test]
    fn an_ease_runs_from_one_look_to_the_other() {
        let (from, to) = (Look::of(Scheme::Lamplight, Scene::Evening), Look::of(Scheme::Adaptive, Scene::Night));
        assert_eq!(from.toward(&to, 0.0), from);
        assert!(from.toward(&to, 1.0).shades_to(&to) <= 1);
        assert_eq!(from.shades_to(&from), 0);
        let steps = from.shades_to(&to);
        assert!((60..=140).contains(&steps), "{steps}");
        // Lamplight's surfaces hold still all day.
        let night = Look::of(Scheme::Lamplight, Scene::Night);
        assert_eq!(from.0[..Ink::Light as usize], night.0[..Ink::Light as usize]);
    }

    #[test]
    fn live_colours_are_what_was_set() {
        let look = Look::of(Scheme::Adaptive, Scene::Dusk);
        let live = Live::new(Look::of(Scheme::Lamplight, Scene::Dawn));
        live.set(&look);
        assert_eq!(live.look(), look);
        assert_eq!(live.ink(Ink::Light), gpui::rgb(light(Scene::Dusk)));
        assert_eq!(look.ink(Ink::Surface), gpui::rgb(0x0a0b11));
    }

    #[test]
    fn an_unknown_scheme_is_the_default() {
        let read = |s: &str| serde_json::from_str::<Scheme>(s).unwrap();
        assert_eq!(read("\"adaptive\""), Scheme::Adaptive);
        assert_eq!(read("\"lamplight\""), Scheme::Lamplight);
        assert_eq!(read("\"neon\""), Scheme::Lamplight);
        assert_eq!(read("7"), Scheme::Lamplight);
        for s in Scheme::ALL {
            assert_eq!(read(&serde_json::to_string(&s).unwrap()), s);
        }
    }
}
