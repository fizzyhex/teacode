//! Static and SMIL-animated SVG rasterization into GPUI `RenderImage`s.
//!
//! - Option A (primary): static SVGs rasterized via GPUI's built-in `SvgRenderer` (`resvg`).
//! - Option B (layered): SVGs containing SMIL `<animate>` / `<animateTransform>` / `<set>`
//!   elements are sampled across one loop period into a multi-frame `gpui::RenderImage`
//!   so GPUI's native animated-image path plays them smoothly on the GPU.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use gpui::RenderImage;
use image::{Delay, Frame, ImageBuffer, Rgba};
use resvg::tiny_skia::{Pixmap, Transform};
use resvg::usvg;
use roxmltree::{Document, Node};
use smallvec::SmallVec;

const TARGET_FPS: f64 = 24.0;
const MIN_FRAMES: usize = 8;
const MAX_FRAMES: usize = 72;
const MAX_LOOP_SECS: f64 = 12.0;
const SVG_SCALE_2X: f32 = 2.0;

fn build_options(sandboxed: bool) -> usvg::Options<'static> {
    static FONT_DB: LazyLock<Arc<usvg::fontdb::Database>> = LazyLock::new(|| {
        let mut db = usvg::fontdb::Database::new();
        db.load_system_fonts();
        Arc::new(db)
    });
    let default_font_resolver = usvg::FontResolver::default_font_selector();
    let select_font = Box::new(
        move |font: &usvg::Font, db: &mut Arc<usvg::fontdb::Database>| {
            if db.is_empty() {
                *db = FONT_DB.clone();
            }
            default_font_resolver(font, db)
        },
    );
    let mut options = usvg::Options {
        font_resolver: usvg::FontResolver {
            select_font,
            select_fallback: usvg::FontResolver::default_fallback_selector(),
        },
        ..Default::default()
    };
    if sandboxed {
        // An `<image href>` naming a file or a URL is never opened: only embedded `data:` images are drawn.
        options.image_href_resolver.resolve_string = Box::new(|_, _| None);
    }
    options
}

fn usvg_options() -> &'static usvg::Options<'static> {
    static OPTIONS: LazyLock<usvg::Options<'static>> = LazyLock::new(|| build_options(false));
    &OPTIONS
}

/// For SVG written by someone else (a code block in the chat). usvg runs no scripts and
/// fetches nothing; this also stops it reading local files named by an `href`.
fn sandboxed_options() -> &'static usvg::Options<'static> {
    static OPTIONS: LazyLock<usvg::Options<'static>> = LazyLock::new(|| build_options(true));
    &OPTIONS
}

fn render_svg_pixmap(svg_bytes: &[u8], scale: f32) -> Option<Pixmap> {
    render_svg_pixmap_with(svg_bytes, scale, usvg_options())
}

fn render_svg_pixmap_with(svg_bytes: &[u8], scale: f32, options: &usvg::Options) -> Option<Pixmap> {
    let tree = usvg::Tree::from_data(svg_bytes, options).ok()?;
    let size = tree.size();
    let w = (size.width() * scale).round().max(1.0) as u32;
    let h = (size.height() * scale).round().max(1.0) as u32;
    let mut pixmap = Pixmap::new(w, h)?;
    resvg::render(&tree, Transform::from_scale(scale, scale), &mut pixmap.as_mut());
    Some(pixmap)
}

/// Fast check for whether SVG markup contains SMIL animation tags.
pub fn has_smil_animation(svg: &str) -> bool {
    svg.contains("<animate") || svg.contains("<set ") || svg.contains("<set>")
}

/// Converts a premultiplied RGBA pixel (from `tiny_skia::Pixmap`) to straight BGRA
/// matching GPUI's `RenderImage` expectations.
fn swap_rgba_pa_to_bgra(pixel: &mut [u8]) {
    pixel.swap(0, 2);
    let alpha = pixel[3];
    if alpha > 0 && alpha < 255 {
        let a = alpha as f32 / 255.0;
        pixel[0] = ((pixel[0] as f32 / a).min(255.0)) as u8;
        pixel[1] = ((pixel[1] as f32 / a).min(255.0)) as u8;
        pixel[2] = ((pixel[2] as f32 / a).min(255.0)) as u8;
    }
}

fn pixmap_to_bgra_buffer(
    width: u32,
    height: u32,
    mut bytes: Vec<u8>,
) -> Option<ImageBuffer<Rgba<u8>, Vec<u8>>> {
    for pixel in bytes.chunks_exact_mut(4) {
        swap_rgba_pa_to_bgra(pixel);
    }
    ImageBuffer::from_raw(width, height, bytes)
}

/// Rasterizes a static SVG string/bytes into a full-color GPUI `RenderImage` at 2x scale.
pub fn rasterize_static_svg(svg_bytes: &[u8]) -> Option<Arc<RenderImage>> {
    let pixmap = render_svg_pixmap(svg_bytes, SVG_SCALE_2X)?;
    let buffer = pixmap_to_bgra_buffer(pixmap.width(), pixmap.height(), pixmap.take())?;
    let image = RenderImage::new(SmallVec::from_elem(Frame::new(buffer), 1));
    Some(Arc::new(image))
}

/// Rasterizes an SVG at `scale` device pixels per SVG unit (an SVG sized in
/// logical pixels, drawn crisp at the window's scale factor).
pub fn rasterize_svg_scaled(svg_bytes: &[u8], scale: f32) -> Option<Arc<RenderImage>> {
    let pixmap = render_svg_pixmap(svg_bytes, scale)?;
    let buffer = pixmap_to_bgra_buffer(pixmap.width(), pixmap.height(), pixmap.take())?;
    Some(Arc::new(RenderImage::new(SmallVec::from_elem(Frame::new(buffer), 1))))
}

/// Rasterizes an SVG so its longer side is `target_px` pixels (for crisp icons and logos).
pub fn rasterize_svg_at(svg_bytes: &[u8], target_px: u32) -> Option<Arc<RenderImage>> {
    rasterize_at(svg_bytes, target_px, false)
}

/// Like [`rasterize_svg_at`], but desaturated to greyscale (Rec. 709 luma, alpha
/// kept): the "out of focus" form of a full-colour mark.
pub fn rasterize_svg_at_grey(svg_bytes: &[u8], target_px: u32) -> Option<Arc<RenderImage>> {
    rasterize_at(svg_bytes, target_px, true)
}

/// The size usvg gives an untrusted SVG (its width and height, else its viewBox, else 100x100),
/// or `None` when it doesn't parse or has no area: the same parse the picture is drawn from.
pub fn sandboxed_svg_size(svg_bytes: &[u8]) -> Option<(f32, f32)> {
    let tree = usvg::Tree::from_data(svg_bytes, sandboxed_options()).ok()?;
    let (w, h) = (tree.size().width(), tree.size().height());
    (w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0).then_some((w, h))
}

/// [`rasterize_svg_at`] for an SVG that isn't ours (see [`sandboxed_options`]).
pub fn rasterize_untrusted_svg_at(svg_bytes: &[u8], target_px: u32) -> Option<Arc<RenderImage>> {
    rasterize_with(svg_bytes, target_px, false, sandboxed_options())
}

/// [`rasterize_untrusted_svg_at`]'s pixels, before they become an image: the width, the height
/// and premultiplied RGBA. With [`changed_pixels`] and [`rgba_image`], a drawing can be laid over
/// the one before showing only what is new in it.
pub fn rasterize_untrusted_rgba(svg_bytes: &[u8], target_px: u32) -> Option<(u32, u32, Vec<u8>)> {
    let options = sandboxed_options();
    let tree = usvg::Tree::from_data(svg_bytes, options).ok()?;
    let longest = tree.size().width().max(tree.size().height());
    if longest <= 0.0 {
        return None;
    }
    let pixmap = render_svg_pixmap_with(svg_bytes, target_px as f32 / longest, options)?;
    let (w, h) = (pixmap.width(), pixmap.height());
    Some((w, h, pixmap.take()))
}

/// `new`'s pixels where they differ from `old`'s, clear everywhere else (both premultiplied RGBA
/// of one size): what a drawing adds to the one before it.
pub fn changed_pixels(old: &[u8], new: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; new.len()];
    for ((o, n), d) in old.chunks_exact(4).zip(new.chunks_exact(4)).zip(out.chunks_exact_mut(4)) {
        if o != n {
            d.copy_from_slice(n);
        }
    }
    out
}

/// Premultiplied RGBA pixels (as [`rasterize_untrusted_rgba`] gives them) as an image.
pub fn rgba_image(width: u32, height: u32, premultiplied: Vec<u8>) -> Option<Arc<RenderImage>> {
    let buffer = pixmap_to_bgra_buffer(width, height, premultiplied)?;
    Some(Arc::new(RenderImage::new(SmallVec::from_elem(Frame::new(buffer), 1))))
}

fn rasterize_at(svg_bytes: &[u8], target_px: u32, grey: bool) -> Option<Arc<RenderImage>> {
    rasterize_with(svg_bytes, target_px, grey, usvg_options())
}

fn rasterize_with(svg_bytes: &[u8], target_px: u32, grey: bool, options: &usvg::Options) -> Option<Arc<RenderImage>> {
    let tree = usvg::Tree::from_data(svg_bytes, options).ok()?;
    let longest = tree.size().width().max(tree.size().height());
    if longest <= 0.0 {
        return None;
    }
    let pixmap = render_svg_pixmap_with(svg_bytes, target_px as f32 / longest, options)?;
    let (w, h) = (pixmap.width(), pixmap.height());
    let mut bytes = pixmap.take();
    if grey {
        greyscale_premultiplied(&mut bytes);
    }
    let buffer = pixmap_to_bgra_buffer(w, h, bytes)?;
    Some(Arc::new(RenderImage::new(SmallVec::from_elem(Frame::new(buffer), 1))))
}

/// Replaces each premultiplied RGBA pixel's colour with its luma. Luma of
/// premultiplied channels never exceeds alpha, so the result stays valid.
fn greyscale_premultiplied(bytes: &mut [u8]) {
    for px in bytes.chunks_exact_mut(4) {
        let luma = 0.2126 * px[0] as f32 + 0.7152 * px[1] as f32 + 0.0722 * px[2] as f32;
        let l = luma.round().min(px[3] as f32) as u8;
        px[0] = l;
        px[1] = l;
        px[2] = l;
    }
}

/// Fast Stage-1 preview for SMIL-animated SVGs: renders only frame 0 (~15ms)
/// so live edits / slider drags update immediately before the full loop bakes.
pub fn rasterize_smil_first_frame(svg_text: &str) -> Option<Arc<RenderImage>> {
    let doc = match Document::parse(svg_text) {
        Ok(d) => d,
        Err(_) => return rasterize_static_svg(svg_text.as_bytes()),
    };
    let frame0_xml = render_smil_frame_xml(&doc, 0.0);
    let probe = render_svg_pixmap(frame0_xml.as_bytes(), 1.0)?;
    let max_dim = probe.width().max(probe.height());
    let pixmap = if max_dim <= 420 {
        render_svg_pixmap(frame0_xml.as_bytes(), SVG_SCALE_2X).unwrap_or(probe)
    } else {
        probe
    };
    let buffer = pixmap_to_bgra_buffer(pixmap.width(), pixmap.height(), pixmap.take())?;
    let image = RenderImage::new(SmallVec::from_elem(Frame::new(buffer), 1));
    Some(Arc::new(image))
}

/// Rasterizes a SMIL-animated SVG into a multi-frame GPUI `RenderImage`.
/// Falls back to `rasterize_static_svg` if no playable SMIL animations are found.
pub fn rasterize_smil_svg(svg_text: &str) -> Option<Arc<RenderImage>> {
    let never = AtomicBool::new(false);
    rasterize_smil_svg_cancellable(svg_text, &never)
}

/// Parallel, cancellable multi-frame SMIL rasterizer.
/// Uses `std::thread::scope` across available CPU cores and aborts early if
/// `cancelled` is set (e.g. when a newer live-edit arrives for the same file).
pub fn rasterize_smil_svg_cancellable(
    svg_text: &str,
    cancelled: &AtomicBool,
) -> Option<Arc<RenderImage>> {
    if cancelled.load(Ordering::Relaxed) {
        return None;
    }
    let doc = match Document::parse(svg_text) {
        Ok(d) => d,
        Err(_) => return rasterize_static_svg(svg_text.as_bytes()),
    };

    let loop_dur = compute_loop_duration(&doc);
    if loop_dur <= 0.0 {
        return rasterize_static_svg(svg_text.as_bytes());
    }

    let frame_count = ((loop_dur * TARGET_FPS).round() as usize).clamp(MIN_FRAMES, MAX_FRAMES);
    let frame_dt = loop_dur / frame_count as f64;
    let delay = Delay::from_saturating_duration(Duration::from_secs_f64(frame_dt));

    // Probe frame 0 dimensions to pick a memory-safe scale factor.
    let frame0_xml = render_smil_frame_xml(&doc, 0.0);
    if cancelled.load(Ordering::Relaxed) {
        return None;
    }
    let probe = render_svg_pixmap(frame0_xml.as_bytes(), 1.0)?;
    let max_dim = probe.width().max(probe.height());
    let scale = if max_dim <= 420 { SVG_SCALE_2X } else { 1.0 };

    let mut frame_xmls: Vec<String> = Vec::with_capacity(frame_count);
    frame_xmls.push(frame0_xml);
    for idx in 1..frame_count {
        if cancelled.load(Ordering::Relaxed) {
            return None;
        }
        let t = idx as f64 * frame_dt;
        frame_xmls.push(render_smil_frame_xml(&doc, t));
    }

    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2)
        .clamp(1, 8)
        .min(frame_count);

    let chunk_size = (frame_count + workers - 1) / workers;
    let rendered_chunks: Vec<Vec<Option<Frame>>> = std::thread::scope(|scope| {
        let handles: Vec<_> = frame_xmls
            .chunks(chunk_size)
            .map(|chunk| {
                scope.spawn(move || {
                    let mut out = Vec::with_capacity(chunk.len());
                    for xml in chunk {
                        if cancelled.load(Ordering::Relaxed) {
                            return out;
                        }
                        let frame = render_svg_pixmap(xml.as_bytes(), scale).and_then(|pixmap| {
                            pixmap_to_bgra_buffer(pixmap.width(), pixmap.height(), pixmap.take())
                                .map(|buf| Frame::from_parts(buf, 0, 0, delay))
                        });
                        out.push(frame);
                    }
                    out
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_default())
            .collect()
    });

    if cancelled.load(Ordering::Relaxed) {
        return None;
    }

    let mut frames: SmallVec<[Frame; 1]> = SmallVec::with_capacity(frame_count);
    for chunk in rendered_chunks {
        for f in chunk.into_iter().flatten() {
            frames.push(f);
        }
    }

    if frames.is_empty() {
        return rasterize_static_svg(svg_text.as_bytes());
    }

    let image = RenderImage::new(frames);
    Some(Arc::new(image))
}

/// Parses SMIL clock values such as `"4s"`, `"500ms"`, `"1.5s"`, `"0.2min"`, or `"2"`.
pub fn parse_smil_duration(raw: &str) -> Option<f64> {
    let s = raw.trim();
    if s.is_empty() || s.eq_ignore_ascii_case("indefinite") {
        return None;
    }
    if let Some(ms) = s.strip_suffix("ms") {
        let v: f64 = ms.trim().parse().ok()?;
        return (v > 0.0).then_some(v / 1000.0);
    }
    if let Some(min) = s.strip_suffix("min") {
        let v: f64 = min.trim().parse().ok()?;
        return (v > 0.0).then_some(v * 60.0);
    }
    if let Some(hr) = s.strip_suffix('h') {
        let v: f64 = hr.trim().parse().ok()?;
        return (v > 0.0).then_some(v * 3600.0);
    }
    let num = s.strip_suffix('s').unwrap_or(s).trim();
    let v: f64 = num.parse().ok()?;
    (v > 0.0).then_some(v)
}

fn parse_smil_begin(raw: Option<&str>) -> f64 {
    let Some(s) = raw else {
        return 0.0;
    };
    let first = s.split(';').next().unwrap_or(s).trim();
    if let Some(rest) = first.strip_prefix('-') {
        return -parse_smil_duration(rest).unwrap_or(0.0);
    }
    parse_smil_duration(first).unwrap_or(0.0)
}

fn compute_loop_duration(doc: &Document) -> f64 {
    let mut max_dur = 0.0_f64;
    for node in doc.descendants() {
        if !node.is_element() {
            continue;
        }
        let tag = node.tag_name().name();
        if matches!(tag, "animate" | "animateTransform" | "set") {
            if let Some(dur) = node.attribute("dur").and_then(parse_smil_duration) {
                if dur > max_dur {
                    max_dur = dur;
                }
            }
        }
    }
    max_dur.min(MAX_LOOP_SECS)
}

fn evaluate_smil_node(node: Node, time_s: f64) -> Option<(String, String)> {
    let tag = node.tag_name().name();
    let attr_name = node.attribute("attributeName")?.trim();
    if attr_name.is_empty() {
        return None;
    }

    if tag == "set" {
        let to = node.attribute("to")?.trim();
        let begin = parse_smil_begin(node.attribute("begin"));
        let dur = node.attribute("dur").and_then(parse_smil_duration);
        let active = time_s >= begin && dur.map_or(true, |d| time_s <= begin + d);
        return active.then(|| (attr_name.to_string(), to.to_string()));
    }

    let dur = node.attribute("dur").and_then(parse_smil_duration)?;
    let begin = parse_smil_begin(node.attribute("begin"));
    let repeat_indefinite = node
        .attribute("repeatCount")
        .is_some_and(|r| r.trim().eq_ignore_ascii_case("indefinite"));
    let repeat_count: f64 = if repeat_indefinite {
        f64::INFINITY
    } else {
        node.attribute("repeatCount")
            .and_then(|r| r.trim().parse::<f64>().ok())
            .unwrap_or(1.0)
    };

    let elapsed = time_s - begin;
    let progress = if elapsed < 0.0 {
        if repeat_indefinite {
            ((elapsed % dur) + dur) % dur / dur
        } else {
            0.0
        }
    } else if repeat_indefinite {
        (elapsed % dur) / dur
    } else {
        let total = dur * repeat_count;
        if elapsed >= total {
            1.0
        } else {
            (elapsed % dur) / dur
        }
    };

    let discrete = node
        .attribute("calcMode")
        .is_some_and(|m| m.trim().eq_ignore_ascii_case("discrete"));

    let keyframes: Vec<&str> = if let Some(values) = node.attribute("values") {
        values
            .split(';')
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .collect()
    } else if let (Some(from), Some(to)) = (node.attribute("from"), node.attribute("to")) {
        vec![from.trim(), to.trim()]
    } else if let Some(to) = node.attribute("to") {
        vec![to.trim()]
    } else {
        return None;
    };

    if keyframes.is_empty() {
        return None;
    }

    let raw_val = if keyframes.len() == 1 {
        keyframes[0].to_string()
    } else if discrete {
        let idx = ((progress * keyframes.len() as f64).floor() as usize).min(keyframes.len() - 1);
        keyframes[idx].to_string()
    } else {
        let segs = (keyframes.len() - 1) as f64;
        let scaled = (progress * segs).clamp(0.0, segs);
        let idx = (scaled.floor() as usize).min(keyframes.len() - 2);
        let frac = scaled - idx as f64;
        interpolate_attr_value(keyframes[idx], keyframes[idx + 1], frac)
    };

    if tag == "animateTransform" {
        let kind = node.attribute("type").unwrap_or("translate").trim();
        let formatted = format!("{kind}({raw_val})");
        Some((attr_name.to_string(), formatted))
    } else {
        Some((attr_name.to_string(), raw_val))
    }
}

/// Interpolates numeric values, coordinate/point lists, or `#rgb`/`#rrggbb` hex colors.
pub fn interpolate_attr_value(a: &str, b: &str, t: f64) -> String {
    if t <= 0.0 {
        return a.to_string();
    }
    if t >= 1.0 {
        return b.to_string();
    }
    if let (Some(ca), Some(cb)) = (parse_hex_color(a), parse_hex_color(b)) {
        let lerp_u8 = |x: u8, y: u8| ((x as f64 + (y as f64 - x as f64) * t).round().clamp(0.0, 255.0)) as u8;
        return format!(
            "#{:02x}{:02x}{:02x}",
            lerp_u8(ca.0, cb.0),
            lerp_u8(ca.1, cb.1),
            lerp_u8(ca.2, cb.2)
        );
    }

    // Tokenize numbers while preserving separators (spaces, commas, units).
    let nums_a = extract_number_spans(a);
    let nums_b = extract_number_spans(b);
    if !nums_a.is_empty() && nums_a.len() == nums_b.len() {
        let mut out = String::with_capacity(a.len() + 8);
        let mut cursor = 0usize;
        for ((start, end, va), (_, _, vb)) in nums_a.iter().zip(nums_b.iter()) {
            out.push_str(&a[cursor..*start]);
            let v = va + (vb - va) * t;
            format_compact_f64(&mut out, v);
            cursor = *end;
        }
        out.push_str(&a[cursor..]);
        return out;
    }

    if t < 0.5 {
        a.to_string()
    } else {
        b.to_string()
    }
}

fn format_compact_f64(out: &mut String, v: f64) {
    let rounded = (v * 100.0).round() / 100.0;
    if (rounded.fract()).abs() < 1e-6 {
        out.push_str(&(rounded as i64).to_string());
    } else {
        let s = format!("{rounded:.2}");
        out.push_str(s.trim_end_matches('0').trim_end_matches('.'));
    }
}

fn parse_hex_color(raw: &str) -> Option<(u8, u8, u8)> {
    let hex = raw.trim().strip_prefix('#')?;
    match hex.len() {
        3 => {
            let r = u8::from_str_radix(&hex[0..1], 16).ok()? * 17;
            let g = u8::from_str_radix(&hex[1..2], 16).ok()? * 17;
            let b = u8::from_str_radix(&hex[2..3], 16).ok()? * 17;
            Some((r, g, b))
        }
        6 => {
            let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
            let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
            let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
            Some((r, g, b))
        }
        _ => None,
    }
}

fn extract_number_spans(s: &str) -> Vec<(usize, usize, f64)> {
    let bytes = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        let is_start = b.is_ascii_digit()
            || ((b == b'-' || b == b'+')
                && bytes
                    .get(i + 1)
                    .is_some_and(|n| n.is_ascii_digit() || *n == b'.'))
            || (b == b'.' && bytes.get(i + 1).is_some_and(|n| n.is_ascii_digit()));
        if !is_start {
            i += 1;
            continue;
        }
        let start = i;
        if b == b'-' || b == b'+' {
            i += 1;
        }
        let mut seen_dot = false;
        while i < bytes.len() {
            let c = bytes[i];
            if c.is_ascii_digit() {
                i += 1;
            } else if c == b'.' && !seen_dot {
                seen_dot = true;
                i += 1;
            } else {
                break;
            }
        }
        if let Ok(val) = s[start..i].parse::<f64>() {
            out.push((start, i, val));
        }
    }
    out
}

/// Rebuilds the SVG document at `time_s`, applying evaluated SMIL attributes and
/// omitting `<animate>` / `<animateTransform>` / `<set>` child elements.
pub fn render_smil_frame_xml(doc: &Document, time_s: f64) -> String {
    let mut out = String::with_capacity(doc.input_text().len());
    write_node(doc.root_element(), time_s, &mut out);
    out
}

fn write_node(node: Node, time_s: f64, out: &mut String) {
    match node.node_type() {
        roxmltree::NodeType::Element => {
            let tag = node.tag_name().name();
            if matches!(tag, "animate" | "animateTransform" | "set") {
                return;
            }

            // Evaluate any direct SMIL animation children for this element.
            let mut overrides: HashMap<String, String> = HashMap::new();
            let mut extra_transforms: Vec<String> = Vec::new();
            for child in node.children() {
                if !child.is_element() {
                    continue;
                }
                let ctag = child.tag_name().name();
                if matches!(ctag, "animate" | "animateTransform" | "set") {
                    if let Some((attr, val)) = evaluate_smil_node(child, time_s) {
                        if ctag == "animateTransform" && attr == "transform" {
                            extra_transforms.push(val);
                        } else {
                            overrides.insert(attr, val);
                        }
                    }
                }
            }

            out.push('<');
            out.push_str(tag);

            // Emit xmlns on root <svg> so usvg always recognizes the SVG namespace.
            if tag == "svg" {
                let mut has_xmlns = false;
                for ns in node.namespaces() {
                    if ns.name().is_none() && ns.uri() == "http://www.w3.org/2000/svg" {
                        has_xmlns = true;
                        out.push_str(" xmlns=\"http://www.w3.org/2000/svg\"");
                    } else if let Some(prefix) = ns.name() {
                        out.push_str(" xmlns:");
                        out.push_str(prefix);
                        out.push_str("=\"");
                        push_xml_escaped(out, ns.uri());
                        out.push('"');
                    }
                }
                if !has_xmlns {
                    out.push_str(" xmlns=\"http://www.w3.org/2000/svg\"");
                }
            }

            let mut emitted_transform = false;
            for attr in node.attributes() {
                let name = attr.name();
                let mut val = overrides
                    .remove(name)
                    .unwrap_or_else(|| attr.value().to_string());
                if name == "transform" && !extra_transforms.is_empty() {
                    emitted_transform = true;
                    val = format!("{} {}", val, extra_transforms.join(" "));
                }
                out.push(' ');
                if let Some(ns) = attr.namespace() {
                    if ns == "http://www.w3.org/1999/xlink" {
                        out.push_str("xlink:");
                    }
                }
                out.push_str(name);
                out.push_str("=\"");
                push_xml_escaped(out, &val);
                out.push('"');
            }

            if !extra_transforms.is_empty() && !emitted_transform {
                out.push_str(" transform=\"");
                push_xml_escaped(out, &extra_transforms.join(" "));
                out.push('"');
            }

            for (name, val) in overrides {
                out.push(' ');
                out.push_str(&name);
                out.push_str("=\"");
                push_xml_escaped(out, &val);
                out.push('"');
            }

            let has_rendered_children = node.children().any(|c| {
                !c.is_element()
                    || !matches!(c.tag_name().name(), "animate" | "animateTransform" | "set")
            });

            if !has_rendered_children {
                out.push_str("/>");
            } else {
                out.push('>');
                for child in node.children() {
                    write_node(child, time_s, out);
                }
                out.push_str("</");
                out.push_str(tag);
                out.push('>');
            }
        }
        roxmltree::NodeType::Text => {
            if let Some(text) = node.text() {
                push_xml_escaped(out, text);
            }
        }
        _ => {}
    }
}

fn push_xml_escaped(out: &mut String, s: &str) {
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base64(bytes: &[u8]) -> String {
        const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::new();
        for c in bytes.chunks(3) {
            let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
            for i in 0..4 {
                if i <= c.len() {
                    out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
                } else {
                    out.push('=');
                }
            }
        }
        out
    }

    /// The alpha at the middle of a drawing of `svg`.
    fn centre_alpha(svg: &str, options: &usvg::Options) -> u8 {
        let pm = render_svg_pixmap_with(svg.as_bytes(), 1.0, options).expect("draws");
        pm.pixel(pm.width() / 2, pm.height() / 2).unwrap().alpha()
    }

    #[test]
    fn untrusted_svg_draws_data_images_but_opens_no_file_or_url() {
        let dir = std::env::temp_dir();
        let file = dir.join("teacode-svg-sandbox-probe.png");
        let png = image::RgbaImage::from_pixel(8, 8, image::Rgba([255, 0, 0, 255]));
        png.save(&file).unwrap();
        let mut encoded = Vec::new();
        png.write_to(&mut std::io::Cursor::new(&mut encoded), image::ImageFormat::Png).unwrap();

        let wrap = |href: &str| {
            format!("<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" width=\"20\" height=\"20\"><image width=\"20\" height=\"20\" xlink:href=\"{href}\"/></svg>")
        };
        let by_path = wrap(&file.to_string_lossy().replace('\\', "/"));
        let by_url = wrap("https://example.com/x.png");
        let by_data = wrap(&format!("data:image/png;base64,{}", base64(&encoded)));

        // The ordinary options would read the file; the sandboxed ones leave it be.
        assert_eq!(centre_alpha(&by_path, usvg_options()), 255, "control: the file is readable");
        assert_eq!(centre_alpha(&by_path, sandboxed_options()), 0);
        assert_eq!(centre_alpha(&by_url, sandboxed_options()), 0);
        assert_eq!(centre_alpha(&by_data, sandboxed_options()), 255, "an embedded image is drawn");
        let _ = std::fs::remove_file(file);
    }

    #[test]
    fn parses_smil_durations() {
        assert_eq!(parse_smil_duration("4s"), Some(4.0));
        assert_eq!(parse_smil_duration("500ms"), Some(0.5));
        assert_eq!(parse_smil_duration("1.5s"), Some(1.5));
        assert_eq!(parse_smil_duration("indefinite"), None);
    }

    #[test]
    fn interpolates_points_and_colors() {
        assert_eq!(interpolate_attr_value("0,10 20,30", "10,20 40,50", 0.5), "5,15 30,40");
        assert_eq!(interpolate_attr_value("#000000", "#ffffff", 0.5), "#808080");
    }

    #[test]
    fn renders_smil_points_and_transform_frames() {
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
            <polygon points="0,0 10,0 10,10">
                <animate attributeName="points" dur="2s" repeatCount="indefinite" values="0,0 10,0 10,10;20,20 30,20 30,30"/>
            </polygon>
            <rect width="10" height="10">
                <animateTransform attributeName="transform" type="rotate" from="0 50 50" to="360 50 50" dur="2s" repeatCount="indefinite"/>
            </rect>
        </svg>"#;
        let doc = Document::parse(svg).unwrap();
        let mid = render_smil_frame_xml(&doc, 1.0);
        assert!(!mid.contains("<animate"));
        assert!(mid.contains("points=\"10,10 20,10 20,20\""), "got: {mid}");
        assert!(mid.contains("transform=\"rotate(180 50 50)\""), "got: {mid}");
    }

    #[test]
    fn rasterizes_smil_svg_into_multiframe_render_image() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">
            <rect width="40" height="40" fill="#111"/>
            <polygon fill="#e74c3c" fill-opacity=".55" stroke="#fff" stroke-width="1" points="5,5 35,5 35,35 5,35">
                <animate attributeName="points" dur="1s" repeatCount="indefinite" values="5,5 35,5 35,35 5,35;10,10 30,10 30,30 10,30;5,5 35,5 35,35 5,35"/>
            </polygon>
        </svg>"##;
        assert!(has_smil_animation(svg));
        let rendered = rasterize_smil_svg(svg).expect("should rasterize SMIL SVG");
        assert!(rendered.frame_count() >= MIN_FRAMES, "frame_count={}", rendered.frame_count());
        assert!(Duration::from(rendered.delay(0)) > Duration::ZERO);
    }

    #[test]
    fn rasterizes_polygon_without_static_points_attribute() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300" width="300" height="300">
            <rect width="300" height="300" fill="#111"/>
            <polygon fill="#ff6b6b" fill-opacity=".55" stroke="#fff" stroke-width="2" stroke-linejoin="round">
                <animate attributeName="points" dur="6s" repeatCount="indefinite" values="80.0,131.8 80.0,52.7 80.0,168.2 80.0,247.3;150.0,36.3 249.0,92.2 249.0,207.8 150.0,151.9;80.0,131.8 80.0,52.7 80.0,168.2 80.0,247.3"/>
            </polygon>
        </svg>"##;
        assert!(has_smil_animation(svg));
        let rendered = rasterize_smil_svg(svg).expect("should rasterize SMIL polygon without static points");
        assert_eq!(rendered.frame_count(), MAX_FRAMES);
        assert!(Duration::from(rendered.delay(0)) > Duration::ZERO);
    }
}
