//! The landscapes behind a new session, one for each part of the day.
//!
//! Each is an authored SVG (`assets/scenes/<name>.svg`, drawn on 2400x1350) whose top-level
//! groups are placed on their own, so one drawing suits any pane: everything is scaled to cover
//! the pane and stands on its bottom edge, `left` keeps to the pane's left edge, `right` to its
//! right edge, and the rest stay centred.
//!
//! It is drawn as two pictures (off the UI thread, by app/home.rs): the back (sky and distance)
//! and the land in front of it, which rises and sinks with the composer standing on it. Both are
//! dithered down to a small palette of the scene's own colours, in square dots of
//! [`DOT`] pixels. The land's edge is hard, so it can move over the sky dot by dot without its
//! pattern changing, and it ends in the page's own colour, so the page carries on below it.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};

use gpui::RenderImage;
use image::{Frame, ImageBuffer};
use resvg::tiny_skia::{Pixmap, Transform};
use resvg::usvg;
use smallvec::SmallVec;

include!(concat!(env!("OUT_DIR"), "/scenes.rs"));

/// The size the scenes are drawn on.
const ART_W: f32 = 2400.0;
const ART_H: f32 = 1350.0;
/// A dot of the dither, in logical pixels.
pub const DOT: f32 = 2.0;
/// The groups that make the land; the rest are the back.
const LAND: [&str; 3] = ["left", "right", "ground"];
/// Over how many logical pixels the ground darkens to the page's colour, from its skyline down.
const DARKENS_OVER: f32 = 58.0;
/// Below this many art units of visible width, the framing groups start to move apart.
const ROOMY_W: f32 = 1700.0;
/// How much of the missing width each framing group gives up by sliding off its own edge.
const YIELD: f32 = 0.28;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scene {
    Dawn,
    Forest,
    Coast,
    Evening,
    Dusk,
    Night,
}

impl Scene {
    #[cfg(test)]
    pub const ALL: [Scene; 6] = [Scene::Dawn, Scene::Forest, Scene::Coast, Scene::Evening, Scene::Dusk, Scene::Night];

    /// The scene for an hour of the local day (0..=23).
    pub fn at(hour: u32) -> Self {
        match hour {
            5..=7 => Scene::Dawn,
            8..=11 => Scene::Forest,
            12..=16 => Scene::Coast,
            17..=19 => Scene::Evening,
            20..=22 => Scene::Dusk,
            _ => Scene::Night,
        }
    }

    /// The current one, by the clock the home view shows.
    pub fn now() -> Self {
        Self::at(crate::localtime::civil_of_wall(crate::localtime::now_wall()).3)
    }

    fn name(self) -> &'static str {
        match self {
            Scene::Dawn => "dawn",
            Scene::Forest => "forest",
            Scene::Coast => "coast",
            Scene::Evening => "evening",
            Scene::Dusk => "dusk",
            Scene::Night => "night",
        }
    }

    fn svg(self) -> Option<Cow<'static, [u8]>> {
        // Dev-only: an automation run may read the art from a folder, to look at it without a rebuild.
        if std::env::var_os("TEACODE_AUTOMATION").is_some() {
            if let Some(dir) = std::env::var_os("TEACODE_AUTOMATION_SCENES") {
                let path = std::path::Path::new(&dir).join(format!("{}.svg", self.name()));
                return std::fs::read(path).ok().map(Cow::Owned);
            }
        }
        SCENE_SVGS[self as usize].map(Cow::Borrowed)
    }

    /// The scene for a pane of `width` x `height` device pixels at a scale factor; `words` is the
    /// width the composer takes up in its middle. Takes a moment: call it off the UI thread.
    /// `None` when there is no such art.
    pub fn draw(self, width: u32, height: u32, scale: f32, words: u32) -> Option<Drawn> {
        let svg = self.svg()?;
        let svg = std::str::from_utf8(&svg).ok()?;
        let dot = dot_px(scale);
        let (w, h) = (width.div_ceil(dot), height.div_ceil(dot));
        let (back, land, palette) = std::thread::scope(|s| {
            let back = s.spawn(|| rasterise(svg, w, h, |g| !LAND.contains(&g)));
            let palette = s.spawn(|| self.palette(svg));
            (back.join().ok().flatten(), rasterise(svg, w, h, |g| LAND.contains(&g)), palette.join().ok().flatten())
        });
        let (mut back, mut land, palette) = (back?, land?, palette?);
        dither(&mut back, w, &palette, |_| 0.0);
        harden(&mut land, w);
        let skyline = skyline(&land, w, words.div_ceil(dot).min(w));
        let over = (DARKENS_OVER * scale / dot as f32).min((h - skyline) as f32 * 0.8).max(1.0);
        dither(&mut land, w, &palette, |y| (y as f32 + 1.0 - skyline as f32) / over);
        Some(Drawn { back: enlarge(&back, w, dot)?, land: enlarge(&land, w, dot)?, skyline: skyline * dot, dot })
    }

    /// The scene's colours, worked out once: they are the same whatever the pane's size.
    fn palette(self, svg: &str) -> Option<Arc<Palette>> {
        static KEPT: [OnceLock<Option<Arc<Palette>>>; 6] = [const { OnceLock::new() }; 6];
        KEPT[self as usize]
            .get_or_init(|| Palette::picked(svg).or_else(|| rasterise(svg, 480, 270, |_| true).map(|px| Palette::of(&px))).map(Arc::new))
            .clone()
    }
}

/// A dot in device pixels.
pub fn dot_px(scale: f32) -> u32 {
    ((DOT * scale).round() as u32).max(1)
}

/// A scene drawn for one pane size.
pub struct Drawn {
    pub back: Arc<RenderImage>,
    pub land: Arc<RenderImage>,
    /// How far down the land (in device pixels) the ground is closed right across the composer's
    /// width: no sky shows below it.
    pub skyline: u32,
    /// A dot, in device pixels.
    pub dot: u32,
}

/// Where the art's groups go in a pane: one scale for all, and an x offset each.
#[derive(Debug, PartialEq)]
struct Placing {
    scale: f32,
    top: f32,
    left: f32,
    middle: f32,
    right: f32,
}

fn place(width: f32, height: f32) -> Placing {
    let scale = (width / ART_W).max(height / ART_H);
    // In a narrow pane the two framing groups would meet in the middle, under the words.
    let slide = (ROOMY_W - width / scale).max(0.0) * YIELD * scale;
    Placing {
        scale,
        top: height - ART_H * scale,
        left: -slide,
        middle: (width - ART_W * scale) / 2.0,
        right: width - ART_W * scale + slide,
    }
}

/// The art with those of its groups that are `wanted` placed for a pane, as an SVG of the pane's size.
fn compose(svg: &str, width: u32, height: u32, wanted: impl Fn(&str) -> bool) -> Option<String> {
    let doc = roxmltree::Document::parse(svg).ok()?;
    let p = place(width as f32, height as f32);
    let mut out = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="{width}" height="{height}" viewBox="0 0 {width} {height}">"#
    );
    for node in doc.root_element().children().filter(roxmltree::Node::is_element) {
        let source = &svg[node.range()];
        if node.tag_name().name() != "g" {
            // Shared definitions.
            out.push_str(source);
            continue;
        }
        let id = node.attribute("id").unwrap_or_default();
        if !wanted(id) {
            continue;
        }
        let x = match id {
            "left" => p.left,
            "right" => p.right,
            _ => p.middle,
        };
        out.push_str(&format!(r#"<g transform="matrix({s} 0 0 {s} {x} {y})">{source}</g>"#, s = p.scale, y = p.top));
    }
    out.push_str("</svg>");
    Some(out)
}

/// Premultiplied RGBA.
fn rasterise(svg: &str, width: u32, height: u32, wanted: impl Fn(&str) -> bool) -> Option<Vec<u8>> {
    let tree = usvg::Tree::from_str(&compose(svg, width, height, wanted)?, &usvg::Options::default()).ok()?;
    let mut pixmap = Pixmap::new(width, height)?;
    resvg::render(&tree, Transform::identity(), &mut pixmap.as_mut());
    Some(pixmap.take())
}

/// Red, green and blue, 0..=1.
type Rgb = [f32; 3];

/// The page under the home view (`colors::BG_VOID`), and what the ground darkens to.
const PAGE: [u8; 3] = [0x05, 0x05, 0x05];

fn rgb(c: [u8; 3]) -> Rgb {
    c.map(|v| v as f32 / 255.0)
}

/// How unlike two colours are.
fn unlike(a: Rgb, b: Rgb) -> f32 {
    let [r, g, b] = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    r * r * 0.3 + g * g * 0.5 + b * b * 0.2
}

fn nearest(among: &[Rgb], to: Rgb) -> usize {
    let mut best = (0, f32::MAX);
    for (i, c) in among.iter().enumerate() {
        let d = unlike(*c, to);
        if d < best.1 {
            best = (i, d);
        }
    }
    best.0
}

/// The few colours a scene is drawn in, the page's among them.
struct Palette(Vec<Rgb>);

impl Palette {
    /// The illustrator's own, from the art's `data-palette` ("#rrggbb #rrggbb …").
    fn picked(svg: &str) -> Option<Self> {
        let doc = roxmltree::Document::parse(svg).ok()?;
        let mut colours: Vec<Rgb> = vec![rgb(PAGE)];
        for word in doc.root_element().attribute("data-palette")?.split_whitespace() {
            let hex = u32::from_str_radix(word.strip_prefix('#')?, 16).ok()?;
            let [_, r, g, b] = hex.to_be_bytes();
            colours.push(rgb([r, g, b]));
        }
        (colours.len() > 2).then_some(Self(colours))
    }

    /// For art without one: colours taken from a drawing of the whole scene (opaque RGBA), as far
    /// apart as possible, then each settled among those nearest to it.
    fn of(pixels: &[u8]) -> Self {
        const TAKEN: usize = 20;
        // Near colours together, each weighing by how much of the picture it covers, but not in
        // proportion: a small sun matters too.
        let mut counts: BTreeMap<[u8; 3], u32> = BTreeMap::new();
        for px in pixels.chunks_exact(4) {
            *counts.entry([px[0] >> 2, px[1] >> 2, px[2] >> 2]).or_default() += 1;
        }
        let colours: Vec<(Rgb, f32)> =
            counts.iter().filter(|(_, n)| **n >= 4).map(|(c, n)| (c.map(|v| (v as f32 * 4.0 + 1.5) / 255.0), (*n as f32).sqrt())).collect();
        let mut picked = vec![rgb(PAGE)];
        while picked.len() <= TAKEN.min(colours.len()) {
            let far = |c: &(Rgb, f32)| unlike(c.0, picked[nearest(&picked, c.0)]) * c.1;
            let Some(next) = colours.iter().max_by(|a, b| far(a).total_cmp(&far(b))) else { break };
            picked.push(next.0);
        }
        for _ in 0..12 {
            let mut sums = vec![([0.0_f32; 3], 0.0_f32); picked.len()];
            for (c, weight) in &colours {
                let sum = &mut sums[nearest(&picked, *c)];
                sum.0 = std::array::from_fn(|i| sum.0[i] + c[i] * weight);
                sum.1 += weight;
            }
            // The first is the page's own and stays.
            for (colour, (sum, weight)) in picked.iter_mut().zip(sums).skip(1).filter(|(_, s)| s.1 > 0.0) {
                *colour = sum.map(|v| v / weight);
            }
        }
        Self(picked)
    }

    fn nearest(&self, to: Rgb) -> [u8; 3] {
        self.0[nearest(&self.0, to)].map(|v| (v * 255.0).round() as u8)
    }
}

/// The 8x8 Bayer matrix at a dot, 0..1: thresholds spread as evenly as they can be.
fn bayer(x: u32, y: u32) -> f32 {
    let mut v = 0;
    for bit in 0..3 {
        let (x, y) = (x >> bit & 1, y >> bit & 1);
        v = v << 2 | (x ^ y) << 1 | y;
    }
    (v as f32 + 0.5) / 64.0
}

/// Gives soft edges a side, dot by dot: a dot of the land is there or it isn't. A little of the
/// dither in it keeps mist and foliage from turning into flat cut-outs.
fn harden(pixels: &mut [u8], width: u32) {
    for (i, px) in pixels.chunks_exact_mut(4).enumerate() {
        let a = px[3] as f32 / 255.0;
        if a <= 0.0 {
            continue;
        }
        let there = (a - 0.5) * 2.4 + 0.5 > bayer(i as u32 % width, i as u32 / width);
        for c in &mut px[..3] {
            *c = if there { (*c as f32 / a).min(255.0) as u8 } else { 0 };
        }
        px[3] = if there { 255 } else { 0 };
    }
}

/// The row from which the ground is closed all across the middle `words` dots.
fn skyline(land: &[u8], width: u32, words: u32) -> u32 {
    let height = land.len() as u32 / 4 / width;
    let from = (width - words) / 2;
    let open = |y: u32| (from..from + words).any(|x| land[((y * width + x) * 4 + 3) as usize] == 0);
    // Art without a closed ground: the lowest rows count as one.
    (0..height).rev().find(|&y| open(y)).map_or(0, |y| y + 1).min(height * 19 / 20)
}

/// Draws opaque pixels in the palette's colours, `darker` (0..=1, by row) of the way to the page's.
fn dither(pixels: &mut [u8], width: u32, palette: &Palette, darker: impl Fn(u32) -> f32 + Sync) {
    /// How far the dither spreads a colour over its neighbours in the palette.
    const SPREAD: f32 = 0.085;
    let height = pixels.len() / 4 / width as usize;
    let rows = height.div_ceil(std::thread::available_parallelism().map_or(1, |n| n.get().min(8))).max(1);
    let page = rgb(PAGE);
    std::thread::scope(|s| {
        for (part, band) in pixels.chunks_mut(rows * width as usize * 4).enumerate() {
            let darker = &darker;
            s.spawn(move || {
                for (i, px) in band.chunks_exact_mut(4).enumerate() {
                    if px[3] == 0 {
                        continue;
                    }
                    let (x, y) = (i as u32 % width, (part * rows) as u32 + i as u32 / width);
                    let k = darker(y).clamp(0.0, 1.0);
                    let k = k * k * (3.0 - 2.0 * k);
                    // Nothing to spread once it is the page's colour.
                    let spread = (bayer(x, y) - 0.5) * SPREAD * (1.0 - k * k);
                    let c = rgb([px[0], px[1], px[2]]);
                    let c: Rgb = std::array::from_fn(|i| c[i] + (page[i] - c[i]) * k + spread);
                    px[..3].copy_from_slice(&palette.nearest(c));
                }
            });
        }
    });
}

/// Every dot as a square of device pixels, in the BGRA GPUI takes.
fn enlarge(dots: &[u8], width: u32, dot: u32) -> Option<Arc<RenderImage>> {
    let height = dots.len() as u32 / 4 / width;
    let mut out = Vec::with_capacity(dots.len() * (dot * dot) as usize);
    for row in dots.chunks_exact(width as usize * 4) {
        let start = out.len();
        for px in row.chunks_exact(4) {
            for _ in 0..dot {
                out.extend_from_slice(&[px[2], px[1], px[0], px[3]]);
            }
        }
        let end = out.len();
        for _ in 1..dot {
            out.extend_from_within(start..end);
        }
    }
    let buffer = ImageBuffer::from_raw(width * dot, height * dot, out)?;
    Some(Arc::new(RenderImage::new(SmallVec::from_elem(Frame::new(buffer), 1))))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ART: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2400 1350">
        <defs><linearGradient id="s"><stop offset="0" stop-color="#0000ff"/><stop offset="1" stop-color="#0000ff"/></linearGradient></defs>
        <g id="sky"><rect width="2400" height="1350" fill="url(#s)"/></g>
        <g id="left"><rect width="100" height="1350" fill="#ff0000"/></g>
        <g id="right"><rect x="2300" width="100" height="1350" fill="#00ff00"/></g>
    </svg>"##;

    #[test]
    fn every_hour_has_its_scene() {
        let hours: Vec<Scene> = (0..24).map(Scene::at).collect();
        assert_eq!(hours[4], Scene::Night);
        assert_eq!((hours[5], hours[7]), (Scene::Dawn, Scene::Dawn));
        assert_eq!((hours[8], hours[11]), (Scene::Forest, Scene::Forest));
        assert_eq!((hours[12], hours[16]), (Scene::Coast, Scene::Coast));
        assert_eq!((hours[17], hours[19]), (Scene::Evening, Scene::Evening));
        assert_eq!((hours[20], hours[22]), (Scene::Dusk, Scene::Dusk));
        assert_eq!((hours[23], hours[0]), (Scene::Night, Scene::Night));
    }

    #[test]
    fn the_art_covers_any_pane_and_stands_on_its_bottom() {
        for (w, h) in [(1100.0, 820.0), (2300.0, 900.0), (420.0, 1300.0), (720.0, 440.0)] {
            let p = place(w, h);
            assert!(ART_W * p.scale >= w - 0.01 && ART_H * p.scale >= h - 0.01);
            assert!((p.top + ART_H * p.scale - h).abs() < 0.01);
            assert!(p.middle <= 0.01 && p.middle + ART_W * p.scale >= w - 0.01);
        }
        // Roomy: the framing groups sit on the pane's own edges. Narrow: they slide apart.
        let wide = place(1600.0, 900.0);
        assert_eq!((wide.left, wide.right), (0.0, 0.0));
        let narrow = place(420.0, 900.0);
        assert!(narrow.left < 0.0 && narrow.right + ART_W * narrow.scale > 420.0);
    }

    #[test]
    fn groups_keep_to_their_edges() {
        let (w, h) = (300u32, 200u32);
        let px = rasterise(ART, w, h, |_| true).unwrap();
        let at = |x: u32, y: u32| {
            let i = ((y * w + x) * 4) as usize;
            [px[i], px[i + 1], px[i + 2], px[i + 3]]
        };
        assert_eq!(at(2, 20), [255, 0, 0, 255]);
        assert_eq!(at(w - 3, 20), [0, 255, 0, 255]);
        assert_eq!(at(w / 2, 20), [0, 0, 255, 255]);
    }

    #[test]
    fn the_dither_spreads_evenly() {
        let mut all: Vec<f32> = (0..64).map(|i| bayer(i % 8, i / 8)).collect();
        assert!((all.iter().sum::<f32>() / 64.0 - 0.5).abs() < 1e-6);
        all.sort_by(f32::total_cmp);
        all.dedup();
        assert_eq!(all.len(), 64);
    }

    #[test]
    fn the_illustrators_palette_is_used_as_it_is() {
        let art = ART.replacen("<svg", r##"<svg data-palette="#050505 #1b3156 #ffc9b3""##, 1);
        let palette = Palette::picked(&art).unwrap();
        assert_eq!(palette.nearest(rgb([0x20, 0x30, 0x50])), [0x1b, 0x31, 0x56]);
        assert_eq!(palette.nearest(rgb([0xff, 0xff, 0xff])), [0xff, 0xc9, 0xb3]);
        assert_eq!(palette.nearest(rgb([0, 0, 0])), PAGE);
        // None, or one that can't be read: worked out instead.
        assert!(Palette::picked(ART).is_none());
        assert!(Palette::picked(&art.replace("#1b3156", "navy")).is_none());
    }

    #[test]
    fn art_without_a_palette_gets_one_of_its_own() {
        // A dark sky over darker ground, with a small sun.
        let (w, h) = (160u32, 120u32);
        let mut px: Vec<u8> = (0..w * h)
            .flat_map(|i| {
                let (x, y) = (i % w, i / w);
                let v = (y / 6) as u8;
                if (x as i32 - 80).pow(2) + (y as i32 - 60).pow(2) < 40 {
                    [255, 200, 90, 255]
                } else if y < 60 {
                    [20 + v, 12 + v / 2, 60 + v, 255]
                } else {
                    [v + 4, v + 4, v + 4, 255]
                }
            })
            .collect();
        let palette = Palette::of(&px);
        assert!(palette.0.len() <= 21 && palette.0[0] == rgb(PAGE));
        assert_eq!(palette.0, Palette::of(&px).0, "the same every time");
        dither(&mut px, w, &palette, |_| 0.0);
        // The sun is still the sun.
        let i = ((60 * w + 80) * 4) as usize;
        assert!(px[i] > 230 && px[i + 2] < 130, "{:?}", &px[i..i + 3]);
    }

    #[test]
    fn the_land_is_hard_edged_and_ends_in_the_page() {
        // Ground from row 60 on, but for a gap down to row 80, with a soft edge.
        let (w, h) = (64u32, 100u32);
        let mut px = Vec::new();
        for y in 0..h {
            for x in 0..w {
                let a = if y < 60 || (x == 30 && y < 80) { 0 } else if y == 60 { 128 } else { 255u32 };
                px.extend([(90 * a / 255) as u8, (60 * a / 255) as u8, (40 * a / 255) as u8, a as u8]);
            }
        }
        harden(&mut px, w);
        assert!(px.chunks_exact(4).all(|p| p[3] == 0 || p[3] == 255));
        assert_eq!(skyline(&px, w, 40), 80);
        // The gap is outside narrower words.
        assert!((60..=61).contains(&skyline(&px, w, 2)));
        let palette = Palette::of(&px);
        dither(&mut px, w, &palette, |y| (y as f32 - 80.0) / 15.0);
        assert!(px[((w * (h - 1)) * 4) as usize..].chunks_exact(4).all(|p| p[..3] == PAGE));
    }

    #[test]
    fn the_ground_is_the_pages_colour() {
        let page = crate::theme::colors::BG_VOID();
        assert_eq!([page.r, page.g, page.b].map(|c| (c * 255.0).round() as u8), PAGE);
    }

    #[test]
    fn dots_become_squares() {
        let image = enlarge(&[1, 2, 3, 255, 4, 5, 6, 0], 2, 3).unwrap();
        assert_eq!((image.size(0).width.0, image.size(0).height.0), (6, 3));
        let px = image.as_bytes(0).unwrap();
        assert_eq!(px[..4], [3, 2, 1, 255]);
        assert_eq!(px[8..16], [3, 2, 1, 255, 6, 5, 4, 0]);
        assert_eq!(px[24..36], px[..12]);
    }

    /// The art that is compiled in has to draw, with every group in the contract's vocabulary.
    #[test]
    fn the_scenes_draw() {
        for scene in Scene::ALL {
            let Some(svg) = SCENE_SVGS[scene as usize] else { continue };
            let text = std::str::from_utf8(svg).unwrap();
            let doc = roxmltree::Document::parse(text).unwrap();
            let root = doc.root_element();
            assert_eq!(root.attribute("viewBox"), Some("0 0 2400 1350"), "{scene:?}");
            for g in root.children().filter(|n| n.is_element() && n.tag_name().name() == "g") {
                let id = g.attribute("id").unwrap_or_default();
                assert!(["sky", "celestial", "far", "mid", "left", "right", "ground"].contains(&id), "{scene:?}: group {id:?}");
            }
            let sky = rasterise(text, 550, 410, |g| !LAND.contains(&g)).unwrap_or_else(|| panic!("{scene:?} doesn't draw"));
            assert!(sky.chunks_exact(4).take(550 * 100).all(|p| p[3] == 255), "{scene:?} leaves holes");
            // In a few colours it still looks the same from afar: the dark ones keep their hue.
            let palette = Palette::picked(text).unwrap_or_else(|| panic!("{scene:?} has no palette"));
            let mut dots = sky.clone();
            dither(&mut dots, 550, &palette, |_| 0.0);
            let mean = |px: &[u8]| -> Rgb {
                let part = &px[..550 * 200 * 4];
                std::array::from_fn(|c| part.chunks_exact(4).map(|p| p[c] as f32 / 255.0).sum::<f32>() / (550.0 * 200.0))
            };
            let (was, is) = (mean(&sky), mean(&dots));
            assert!((0..3).all(|c| (was[c] - is[c]).abs() < 0.025), "{scene:?} changes colour: {was:?} to {is:?}");
            // The ground closes right across, above the pane's bottom, whatever the pane.
            for (w, h) in [(550, 410), (230, 410), (1200, 500), (360, 220)] {
                let mut land = rasterise(text, w, h, |g| LAND.contains(&g)).unwrap();
                harden(&mut land, w);
                let line = skyline(&land, w, 396.min(w)) as f32 / h as f32;
                assert!((0.4..0.94).contains(&line), "{scene:?} at {w}x{h}: its ground closes at {line}");
            }
        }
    }
}
