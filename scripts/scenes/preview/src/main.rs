//! Previews scenes as the app composes them (keep in step with crates/teacode-ui/src/scene.rs):
//! each top-level group is sliced to cover the pane, anchored to the bottom, with `left` and
//! `right` pinned to the pane's edges and yielding a little in narrow ones; the foot fades into
//! the page. A mock greeting and composer go on top, because the art has to look good around those.
//!
//!   scene-preview <scene.svg> <out-dir> [--bare] [--size WxH]...

use resvg::{tiny_skia, usvg};
use std::{path::Path, time::Instant};

const ART: (f32, f32) = (2400.0, 1350.0);
/// Below this visible width the framing groups slide off their edges, by this share of what's missing.
const ROOMY_W: f32 = 1700.0;
const YIELD: f32 = 0.28;
/// Where the art starts fading into the page, as a share of the pane's height, and the page's colour.
const FADE_FROM: f32 = 0.74;
const PAGE: f32 = 5.0;
const GROUPS: [&str; 7] = ["sky", "celestial", "far", "mid", "left", "right", "ground"];
const GREETING: [(&str, &str); 6] = [
    ("dawn", "Morning, early bird."),
    ("forest", "Good morning."),
    ("coast", "Hey, what’s it today?"),
    ("evening", "Evenin’."),
    ("dusk", "Keep dreaming."),
    ("night", "What’s up, night owl?"),
];

/// The generator writes every top-level group's tags at the start of a line and nothing else there.
fn group<'a>(svg: &'a str, id: &str) -> Option<&'a str> {
    let start = svg.find(&format!("\n<g id=\"{id}\""))? + 1;
    let end = svg[start..].find("\n</g>")? + start + 5;
    Some(&svg[start..end])
}

fn compose(svg: &str, opts: &usvg::Options, w: u32, h: u32) -> (tiny_skia::Pixmap, Vec<(String, f64)>) {
    let defs_end = svg.find("</defs>").map(|i| i + 7).expect("shared <defs>");
    let head = &svg[..defs_end];
    let mut pixmap = tiny_skia::Pixmap::new(w, h).unwrap();
    let (pw, ph) = (w as f32, h as f32);
    let scale = (pw / ART.0).max(ph / ART.1);
    let spare = pw - ART.0 * scale; // zero or negative: how much of the width is cut
    let slide = (ROOMY_W - pw / scale).max(0.0) * YIELD * scale;
    let mut times = vec![];
    for id in GROUPS {
        let Some(body) = group(svg, id) else { continue };
        let tree = usvg::Tree::from_str(&format!("{head}{body}</svg>"), opts).expect(id);
        let x = match id {
            "left" => -slide,
            "right" => spare + slide,
            _ => spare / 2.0,
        };
        let at = Instant::now();
        let t = tiny_skia::Transform::from_row(scale, 0.0, 0.0, scale, x, ph - ART.1 * scale);
        resvg::render(&tree, t, &mut pixmap.as_mut());
        times.push((id.to_string(), at.elapsed().as_secs_f64() * 1e3));
    }
    (pixmap, times)
}

fn fade(pixmap: &mut tiny_skia::Pixmap) {
    let (w, h) = (pixmap.width() as usize * 4, pixmap.height() as f32);
    for (y, row) in pixmap.data_mut().chunks_exact_mut(w).enumerate() {
        let t = ((1.0 - (y as f32 + 0.5) / h) / (1.0 - FADE_FROM)).clamp(0.0, 1.0);
        let keep = t * t * (3.0 - 2.0 * t);
        for px in row.chunks_exact_mut(4) {
            for c in &mut px[..3] {
                *c = (*c as f32 * keep + PAGE * (1.0 - keep)).round() as u8;
            }
        }
    }
}

fn mock(name: &str, w: f32, h: f32) -> String {
    let scale = (w / ART.0).max(h / ART.1);
    let top = h - (ART.1 - 640.0) * scale;
    let cw = (900.0 * scale).max(700.0).min(w - 48.0);
    let x = (w - cw) / 2.0;
    let mid = w / 2.0;
    let text = GREETING.iter().find(|g| g.0 == name).map_or("Hello!", |g| g.1);
    let (g, m, line) = (top - 64.0, top + 34.0, top + 92.0);
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" font-family="Segoe UI">
<text x="{mid}" y="{g}" fill="#F3EBDD" font-size="34" font-weight="600" text-anchor="middle">{text}</text>
<rect x="{x}" y="{top}" width="{cw}" height="136" rx="12" fill="#0d0f10" fill-opacity=".94" stroke="#fff" stroke-opacity=".14"/>
<text x="{}" y="{m}" fill="#8b8b92" font-size="15">Message…</text>
<text x="{}" y="{}" fill="#c9c9cf" font-size="14">+   @   Gemini Neon  med</text></svg>"##,
        x + 18.0,
        x + 18.0,
        line + 18.0
    )
}

fn main() {
    let mut args = std::env::args().skip(1);
    let (file, out) = (args.next().expect("scene.svg"), args.next().expect("out dir"));
    let (mut bare, mut sizes) = (false, vec![]);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--bare" => bare = true,
            "--size" => {
                let v = args.next().expect("WxH");
                let (w, h) = v.split_once('x').expect("WxH");
                sizes.push((w.parse().unwrap(), h.parse().unwrap()));
            }
            _ => panic!("unknown option {a}"),
        }
    }
    if sizes.is_empty() {
        sizes = vec![(1500, 950), (900, 1000), (2200, 1100)];
    }
    let svg = std::fs::read_to_string(&file).unwrap();
    let name = Path::new(&file).file_stem().unwrap().to_string_lossy().to_string();
    let mut opts = usvg::Options::default();
    opts.fontdb_mut().load_system_fonts();
    for (w, h) in sizes {
        let (mut pixmap, _) = compose(&svg, &opts, w, h);
        fade(&mut pixmap);
        if !bare {
            let tree = usvg::Tree::from_str(&mock(&name, w as f32, h as f32), &opts).unwrap();
            resvg::render(&tree, Default::default(), &mut pixmap.as_mut());
        }
        let path = Path::new(&out).join(format!("{name}-{w}.png"));
        pixmap.save_png(&path).unwrap();
        println!("{}", path.display());
    }
    let mut best: Option<(f64, Vec<(String, f64)>)> = None;
    for _ in 0..5 {
        let (_, t) = compose(&svg, &opts, 2560, 1440);
        let sum = t.iter().map(|t| t.1).sum();
        if best.as_ref().map_or(true, |b| sum < b.0) {
            best = Some((sum, t));
        }
    }
    let (sum, t) = best.unwrap();
    let parts: Vec<_> = t.iter().map(|(id, ms)| format!("{id} {ms:.0}")).collect();
    println!("{name}: {} KB, 2560x1440 in {sum:.0} ms ({})", svg.len() / 1024, parts.join(", "));
}
