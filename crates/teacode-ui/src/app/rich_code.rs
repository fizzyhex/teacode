//! Code in the chat: highlighted code blocks (off the UI thread when big),
//! ```mermaid diagrams, ```svg images, and highlighted command lines and output on tool cards.
//!
//! Highlighting is Tree-sitter (crate::highlight); a block is coloured on the
//! spot when it is small and its language is warmed up, and otherwise shows
//! plain for the frame or two its colours take in the background.
//! Diagrams render to SVG in the background (crate::mermaid), cached by their
//! source, and fall back to their source as a code block when they can't be drawn.
//! An ```svg block has the same frame, header and zoom around the picture usvg draws
//! from its own code (crate::svg_block), with its highlighted source a tab away.

use std::cell::Cell;
use std::collections::HashSet;
use std::time::Duration;

use gpui::{HighlightStyle, Hsla, PinchEvent, StyledText};

use super::*;
use crate::diagram_zoom::{
    can_pan, clamp_view, layout_for, pan_by, percent, raster_target, step_zoom, toggle_zoom, wheel_factor, zoom_about, Layout, View,
    FIT, MAX_ZOOM, MIN_ZOOM,
};
use crate::highlight::{canonical_lang, is_ready, sniff_output_lang, HighlightSpan};
use crate::markdown::SvgPhase;
use crate::mermaid::{render_mermaid_svg, MermaidError};
use crate::svg_anim::{rasterize_svg_at, rasterize_untrusted_svg_at};
use crate::svg_block;

/// Code up to this size is highlighted during render once its language is warm.
const SYNC_HIGHLIGHT_BYTES: usize = 8 * 1024;
/// Longest side of a rasterised diagram, in device pixels.
const MAX_DIAGRAM_PX: f32 = 4096.0;
/// How long a zoom holds still before the diagram is drawn again, sharper.
const SHARP_DEBOUNCE: Duration = Duration::from_millis(160);
/// The frame's width until it has been measured (a first frame's guess).
const DEFAULT_FRAME_WIDTH: f32 = 640.0;

/// What a drawn block is: a mermaid diagram, or an SVG written out in a fence.
#[derive(Clone, Copy)]
enum Drawn<'a> {
    Mermaid,
    /// The fence's label (`svg`, `xml`, `html`).
    Svg(&'a str),
}

/// A zoom change: by a factor, a step, back to fit, or the double-click toggle.
#[derive(Clone, Copy)]
enum ZoomTo {
    Factor(f32),
    Step(i32),
    Fit,
    Toggle,
}

/// Under a block that couldn't be drawn as an image: one quiet line.
pub(super) const SVG_NOTE: &str = "Couldn't draw this image";
/// One square of the checkerboard behind an SVG, in logical pixels.
const CHECKER_TILE: f32 = 8.0;

/// A faint checkerboard over `bounds` (the picture's box), only where it is on screen: a
/// zoomed-in picture is far bigger than its frame, and its hidden squares aren't painted.
fn paint_checker(bounds: Bounds<Pixels>, window: &mut Window) {
    let visible = bounds.intersect(&window.content_mask().bounds);
    if visible.size.width <= px(0.0) || visible.size.height <= px(0.0) {
        return;
    }
    let tile = CHECKER_TILE;
    let (ox, oy) = (f32::from(bounds.left()), f32::from(bounds.top()));
    let first = |from: Pixels, origin: f32| ((f32::from(from) - origin) / tile).floor().max(0.0) as i32;
    let (c0, c1) = (first(visible.left(), ox), first(visible.right(), ox));
    let (r0, r1) = (first(visible.top(), oy), first(visible.bottom(), oy));
    let light = gpui::rgba(0xffffff0b);
    for row in r0..=r1 {
        for col in c0..=c1 {
            if (row + col) % 2 == 0 {
                continue;
            }
            let square = Bounds::new(gpui::point(px(ox + col as f32 * tile), px(oy + row as f32 * tile)), gpui::size(px(tile), px(tile)));
            let square = square.intersect(&visible);
            if square.size.width > px(0.0) && square.size.height > px(0.0) {
                window.paint_quad(gpui::fill(square, light));
            }
        }
    }
}

type Highlighted =Rc<(String, Vec<(Range<usize>, SpanStyle)>)>;

/// What a frame shows: one drawing, or (an SVG being written) drawings stacked, each with its opacity.
enum FrameLayers {
    Still(Arc<RenderImage>),
    Fading(Vec<(Arc<RenderImage>, f32)>),
}

pub(super) enum DiagramEntry {
    Loading,
    /// `svg` is kept to draw it again, sharper, when it is zoomed in past `base_px` (the longest side of `image`).
    /// `untrusted`: SVG someone wrote, drawn again without opening the files its hrefs name.
    Ready { image: Arc<RenderImage>, width: f32, height: f32, svg: Arc<String>, base_px: u32, untrusted: bool },
    /// Why it stays source: one short line.
    Failed(String),
}

/// Rendering state for code and diagrams, kept on the app.
#[derive(Default)]
pub(super) struct CodeRender {
    /// Highlights being computed in the background, by cache key.
    pending: RefCell<HashSet<u64>>,
    diagrams: RefCell<HashMap<u64, DiagramEntry>>,
    /// Diagrams (by block key) showing their source instead.
    showing_source: HashSet<String>,
    /// Diagrams (by block key) zoomed or panned; the rest are at fit.
    views: HashMap<String, View>,
    /// Each diagram frame's bounds as last painted, by block key.
    frames: Rc<RefCell<HashMap<String, Bounds<Pixels>>>>,
    /// The width of the frame painted last: the guess for one not yet measured.
    last_frame_width: Rc<Cell<f32>>,
    /// A pan under way: the block and where the pointer was last.
    drag: Option<(String, Point<Pixels>)>,
    /// A diagram (by cache key) drawn again for its zoom: the longest side, and the bitmap.
    sharp: RefCell<HashMap<u64, (u32, Arc<RenderImage>)>>,
    /// The size each diagram is waiting to be drawn at, so only the last request of a zoom goes ahead.
    sharp_wanted: RefCell<HashMap<u64, u32>>,
    /// SVG blocks drawn as they are written (app/svg_stream.rs), by block key.
    pub(super) streams: RefCell<HashMap<String, svg_stream::SvgStream>>,
}

fn hash_of(parts: &[&str]) -> u64 {
    let mut h = DefaultHasher::new();
    for p in parts {
        p.hash(&mut h);
    }
    h.finish()
}

/// The joined text of highlighted lines and its colour spans.
fn spans_from_lines(lines: &[Vec<HighlightSpan>]) -> (String, Vec<(Range<usize>, Hsla)>) {
    let mut text = String::new();
    let mut spans = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if i > 0 {
            text.push('\n');
        }
        for sp in line {
            let s = text.len();
            text.push_str(&sp.text);
            if sp.highlight_idx.is_some() && !sp.text.is_empty() {
                spans.push((s..text.len(), color_for_highlight(sp.highlight_idx).into()));
            }
        }
    }
    (text, spans)
}

fn to_highlighted(lines: &[Vec<HighlightSpan>]) -> Highlighted {
    let (text, spans) = spans_from_lines(lines);
    let spans = spans
        .into_iter()
        .map(|(r, color)| (r, SpanStyle { color: Some(color), ..Default::default() }))
        .collect();
    Rc::new((text, spans))
}

/// Natural size of an SVG (its width/height, else its viewBox).
fn svg_size(svg: &str) -> Option<(f32, f32)> {
    let doc = roxmltree::Document::parse(svg).ok()?;
    let root = doc.root_element();
    let num = |n: &str| root.attribute(n).and_then(|v| v.trim_end_matches("px").parse::<f32>().ok());
    match (num("width"), num("height")) {
        (Some(w), Some(h)) if w > 0.0 && h > 0.0 => Some((w, h)),
        _ => {
            let vb: Vec<f32> = root.attribute("viewBox")?.split_whitespace().filter_map(|v| v.parse().ok()).collect();
            (vb.len() == 4 && vb[2] > 0.0 && vb[3] > 0.0).then(|| (vb[2], vb[3]))
        }
    }
}

impl TeaCodeApp {
    /// `code` highlighted as `lang`, from the cache. Small code in a warm
    /// language is done now; anything else shows plain until the background
    /// pass lands (and repaints).
    pub(super) fn highlighted(&self, lang: &str, code: &str, cx: &mut Context<Self>) -> Highlighted {
        let key = hash_of(&[lang, code]);
        if let Some(hit) = self.hl_cache.borrow().get(&key) {
            return hit.clone();
        }
        let plain = || Rc::new((code.replace('\r', ""), Vec::new()));
        if canonical_lang(lang).is_none() || code.len() > crate::highlight::MAX_HIGHLIGHT_BYTES {
            return plain();
        }
        if code.len() <= SYNC_HIGHLIGHT_BYTES && is_ready(lang) {
            let hl = to_highlighted(&highlight_code(lang, code));
            self.store_highlight(key, hl.clone());
            return hl;
        }
        if self.code_render.pending.borrow_mut().insert(key) {
            let (lang, code) = (lang.to_string(), code.to_string());
            cx.spawn(async move |this, cx| {
                let lines = cx.background_executor().spawn(async move { highlight_code(&lang, &code) }).await;
                let _ = this.update(cx, |app, cx| {
                    app.code_render.pending.borrow_mut().remove(&key);
                    app.store_highlight(key, to_highlighted(&lines));
                    cx.notify();
                });
            })
            .detach();
        }
        plain()
    }

    fn store_highlight(&self, key: u64, hl: Highlighted) {
        let mut cache = self.hl_cache.borrow_mut();
        if cache.len() > 256 {
            cache.clear();
        }
        cache.insert(key, hl);
    }

    /// Non-selectable highlighted text (inside clickable cards).
    fn styled_code(&self, lang: &str, text: &str, cx: &mut Context<Self>) -> StyledText {
        let hl = self.highlighted(lang, text, cx);
        let highlights = hl
            .1
            .iter()
            .filter_map(|(r, s)| s.color.map(|c| (r.clone(), HighlightStyle { color: Some(c), ..Default::default() })))
            .collect::<Vec<_>>();
        StyledText::new(hl.0.clone()).with_highlights(highlights)
    }

    /// A tool card's command line, highlighted as shell.
    pub(super) fn render_command_line(&self, cmd: String, cx: &mut Context<Self>) -> AnyElement {
        div()
            .w_full()
            .min_w_0()
            .flex()
            .items_baseline()
            .gap(px(5.0))
            .font_family(MONO_FONT)
            .text_size(px(11.5))
            .child(div().flex_shrink_0().text_color(colors::TEXT_MUTED()).child("$"))
            .child(div().flex_1().min_w_0().truncate().text_color(colors::TEXT_SECONDARY()).child(self.styled_code("bash", &cmd, cx)))
            .into_any_element()
    }

    /// The tail of a running tool's output, coloured when the whole output is
    /// clearly JSON or a diff.
    pub(super) fn render_tool_output(&self, command: Option<&str>, full: &str, tail: String, cx: &mut Context<Self>) -> AnyElement {
        let lang = sniff_output_lang(command, full);
        let body: AnyElement = match lang {
            Some(lang) => self.styled_code(lang, &tail, cx).into_any_element(),
            None => tail.into_any_element(),
        };
        div()
            .w_full()
            .min_w_0()
            .px(px(12.0))
            .py(px(8.0))
            .rounded(px(scale::RADIUS_CARD))
            .bg(colors::BG_VOID())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .font_family(MONO_FONT)
            .text_size(px(11.5))
            .line_height(px(17.5))
            .text_color(colors::TEXT_SECONDARY())
            .child(body)
            .into_any_element()
    }

    /// A ```mermaid block: the diagram, or its source when asked or when it can't be drawn.
    pub(super) fn render_mermaid_block(&self, session_id: &str, key: String, group: u8, code: &str, cx: &mut Context<Self>) -> AnyElement {
        self.render_drawn_block(session_id, key, group, Drawn::Mermaid, code, SvgPhase::Closed, cx)
    }

    /// An ```svg fence (or an `xml` / `html` one holding an `<svg>`): the picture, or its source when asked or when it
    /// can't be drawn. One still being written is drawn as far as it has come (app/svg_stream.rs); one its reply left
    /// open is drawn completed.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn render_svg_block(&self, session_id: &str, key: String, group: u8, lang: &str, code: &str, phase: SvgPhase, cx: &mut Context<Self>) -> AnyElement {
        self.render_drawn_block(session_id, key, group, Drawn::Svg(lang), code, phase, cx)
    }

    /// A block drawn from its source, in a frame with a Diagram/Image | Source toggle, copy and zoom.
    #[allow(clippy::too_many_arguments)]
    fn render_drawn_block(&self, session_id: &str, key: String, group: u8, kind: Drawn<'_>, code: &str, phase: SvgPhase, cx: &mut Context<Self>) -> AnyElement {
        // What an SVG is drawn from: its code, or (while it is written, or when it was cut off) as much as has come, completed.
        let markup = match (kind, phase) {
            (Drawn::Mermaid, _) => None,
            (Drawn::Svg(_), SvgPhase::Closed) => Some(svg_block::with_namespaces(code).into_owned()),
            (Drawn::Svg(_), _) => svg_block::complete_partial_svg(code).map(|p| svg_block::with_namespaces(&p.svg).into_owned()),
        };
        let (cache_key, untrusted) = match kind {
            Drawn::Mermaid => (hash_of(&["mermaid", code]), false),
            Drawn::Svg(_) => (hash_of(&["svg", markup.as_deref().unwrap_or(code)]), true),
        };
        // Drawn as a stream while it is written, and after, until its final picture has faded in.
        let mut streamed = None;
        if matches!(kind, Drawn::Svg(_)) && (phase == SvgPhase::Streaming || self.code_render.streams.borrow().contains_key(&key)) {
            match self.svg_stream_view(&key, markup.as_deref(), phase != SvgPhase::Streaming, cx) {
                svg_stream::StreamView::Shown(shown) => streamed = Some(shown),
                svg_stream::StreamView::Settled(entry) => {
                    self.code_render.diagrams.borrow_mut().insert(cache_key, entry);
                }
                svg_stream::StreamView::Waiting => {}
            }
        }
        let state = if let Some(shown) = streamed {
            Some(Ok((FrameLayers::Fading(shown.layers), shown.size.0, shown.size.1, shown.svg, shown.base_px, true)))
        } else if phase == SvgPhase::Streaming {
            // Nothing drawn yet (its root's start tag is still coming): the quiet placeholder, never the code.
            None
        } else if matches!(kind, Drawn::Svg(_)) && markup.is_none() {
            Some(Err(SVG_NOTE.to_string()))
        } else {
            let diagrams = self.code_render.diagrams.borrow();
            match diagrams.get(&cache_key) {
                Some(DiagramEntry::Ready { image, width, height, svg, base_px, untrusted }) => {
                    Some(Ok((FrameLayers::Still(image.clone()), *width, *height, svg.clone(), *base_px, *untrusted)))
                }
                Some(DiagramEntry::Failed(e)) => Some(Err(e.clone())),
                Some(DiagramEntry::Loading) => None,
                None => {
                    drop(diagrams);
                    self.code_render.diagrams.borrow_mut().insert(cache_key, DiagramEntry::Loading);
                    let source = markup.clone().unwrap_or_else(|| code.to_string());
                    cx.spawn(async move |this, cx| {
                        let entry = cx
                            .background_executor()
                            .spawn(async move {
                                let (svg, w, h) = if untrusted {
                                    let Some((w, h)) = svg_block::shown_size(&source) else {
                                        return DiagramEntry::Failed(SVG_NOTE.into());
                                    };
                                    (source, w, h)
                                } else {
                                    let svg = match render_mermaid_svg(&source) {
                                        Ok(svg) => svg,
                                        Err(e) => return DiagramEntry::Failed(e.note()),
                                    };
                                    let Some((w, h)) = svg_size(&svg) else {
                                        return DiagramEntry::Failed(MermaidError::Invalid("no size".into()).note());
                                    };
                                    (svg, w, h)
                                };
                                // Twice the natural size (crisp on HiDPI), within a sane cap. Zooming in
                                // past that draws it again, larger (see `render_diagram_frame`).
                                let target = (w.max(h) * 2.0).min(MAX_DIAGRAM_PX).max(1.0) as u32;
                                let drawn = if untrusted { rasterize_untrusted_svg_at(svg.as_bytes(), target) } else { rasterize_svg_at(svg.as_bytes(), target) };
                                match drawn {
                                    Some(image) => DiagramEntry::Ready { image, width: w, height: h, svg: Arc::new(svg), base_px: target, untrusted },
                                    None if untrusted => DiagramEntry::Failed(SVG_NOTE.into()),
                                    None => DiagramEntry::Failed(MermaidError::Invalid("rasterise failed".into()).note()),
                                }
                            })
                            .await;
                        let _ = this.update(cx, |app, cx| {
                            let mut d = app.code_render.diagrams.borrow_mut();
                            if d.len() > 64 {
                                d.retain(|_, e| matches!(e, DiagramEntry::Loading));
                            }
                            d.insert(cache_key, entry);
                            cx.notify();
                        });
                    })
                    .detach();
                    None
                }
            }
        };

        let (image, width, height, svg, base_px, untrusted) = match state {
            Some(Ok(ready)) => ready,
            Some(Err(note)) => {
                // Can't draw it: the source as a code block, and a quiet word why.
                let label = match kind {
                    Drawn::Mermaid => "mermaid",
                    Drawn::Svg(lang) => lang,
                };
                return div()
                    .w_full()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(self.render_code_block(session_id, key, group, label, code, cx))
                    .child(
                        div()
                            .px(px(2.0))
                            .flex()
                            .items_center()
                            .gap(px(5.0))
                            .text_size(px(11.0))
                            .text_color(colors::TEXT_MUTED())
                            .child(icon(Icon::Warning, 11.0, colors::TEXT_MUTED()))
                            .child(note),
                    )
                    .into_any_element();
            }
            None => {
                return div()
                    .w_full()
                    .h(px(64.0))
                    .rounded(px(7.0))
                    .bg(colors::BG_VOID())
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_MUTED())
                    .child(match kind {
                        Drawn::Mermaid => "Drawing diagram…",
                        Drawn::Svg(_) => "Drawing image…",
                    })
                    .into_any_element();
            }
        };

        let showing_source = self.code_render.showing_source.contains(&key);
        let key_diag = key.clone();
        let key_src = key.clone();
        let layout = self.mermaid_layout(&key, width, height);
        let view = clamp_view(self.mermaid_view(&key), &layout);
        let seg = |id: String, label: &'static str, active: bool, to_source: bool, k: String| {
            div()
                .id(SharedString::from(id))
                .h(px(20.0))
                .px(px(8.0))
                .rounded(px(scale::RADIUS_SM))
                .flex()
                .items_center()
                .text_size(px(10.5))
                .font_weight(if active { FontWeight::MEDIUM } else { FontWeight::NORMAL })
                .when(active, |d| {
                    d.bg(colors::BG_ELEVATED())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .text_color(colors::TEXT_PRIMARY())
                })
                .when(!active, |d| {
                    d.text_color(colors::TEXT_MUTED())
                        .cursor_pointer()
                        .hover(|s| s.text_color(colors::TEXT_SECONDARY()))
                })
                .child(label)
                .on_click(cx.listener(move |this, _ev, _w, cx| {
                    if to_source {
                        this.code_render.showing_source.insert(k.clone());
                    } else {
                        this.code_render.showing_source.remove(&k);
                    }
                    cx.notify();
                }))
        };
        let toggle = div()
            .p(px(2.0))
            .rounded(px(scale::RADIUS))
            .bg(colors::BG_VOID())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .flex()
            .items_center()
            .gap(px(2.0))
            .child(seg(
                format!("mmd-diag-{key}"),
                match kind {
                    Drawn::Mermaid => "Diagram",
                    Drawn::Svg(_) => "Image",
                },
                !showing_source,
                false,
                key_diag,
            ))
            .child(seg(format!("mmd-src-btn-{key}"), "Source", showing_source, true, key_src));
        let zoom_controls = (!showing_source).then(|| self.render_zoom_controls(&key, layout, view, cx));
        let code_for_copy = code.to_string();
        let header = div()
            .w_full()
            .px(px(12.0))
            .py(px(5.0))
            .flex()
            .items_center()
            .justify_between()
            .bg(colors::BG_SURFACE())
            .border_b_1()
            .border_color(colors::BORDER_SUBTLE())
            .child(
                div().font_family(MONO_FONT).text_size(px(10.5)).text_color(colors::TEXT_MUTED()).child(match kind {
                    Drawn::Mermaid => "mermaid".to_string(),
                    Drawn::Svg(lang) => lang.to_string(),
                }),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .children(zoom_controls)
                    .child(toggle)
                    .child(
                        icon_button(SharedString::from(format!("mmd-copy-{key}")), Icon::Copy, 13.0)
                            .tooltip(tooltip("Copy source", None))
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                this.copy_with_toast(code_for_copy.clone(), if untrusted { "SVG source" } else { "diagram source" }, cx);
                            })),
                    ),
            );
        let body: AnyElement = if showing_source {
            // An SVG's source is coloured as the markup it is; a diagram's stays plain.
            let st = match kind {
                Drawn::Svg(lang) => {
                    let hl = self.highlighted(lang, code, cx);
                    SelectableText::new(&self.selection, key.clone(), group, hl.0.clone()).spans(hl.1.clone())
                }
                Drawn::Mermaid => SelectableText::new(&self.selection, key.clone(), group, code.replace('\r', "")),
            };
            div()
                .id(SharedString::from(format!("mmd-src-{key}")))
                .w_full()
                .overflow_x_scroll()
                .px(px(13.0))
                .py(px(11.0))
                .font_family(MONO_FONT)
                .text_size(px(12.5))
                .line_height(px(19.5))
                .text_color(colors::TEXT_PRIMARY())
                .whitespace_nowrap()
                .child(div().flex().child(div().flex_none().child(st)))
                .into_any_element()
        } else {
            self.render_diagram_frame(&key, cache_key, image, svg, base_px, untrusted, (width, height), layout, view, cx)
        };
        div()
            .relative()
            .w_full()
            .min_w_0()
            .rounded(px(scale::RADIUS_CARD))
            .bg(colors::BG_VOID())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .overflow_hidden()
            .child(rim_light(0.05))
            .child(header)
            .child(body)
            .into_any_element()
    }

    /// The zoom view of block `key` (fit until it is changed; kept for the session, in memory only).
    fn mermaid_view(&self, key: &str) -> View {
        self.code_render.views.get(key).copied().unwrap_or(FIT)
    }

    /// Where block `key`'s diagram sits in its frame at fit. Before the frame has been
    /// measured, the last frame's width stands in (the chat column is one width).
    fn mermaid_layout(&self, key: &str, width: f32, height: f32) -> Layout {
        let measured = self.code_render.frames.borrow().get(key).map(|b| f32::from(b.size.width));
        let last = self.code_render.last_frame_width.get();
        let frame_width = measured.unwrap_or(if last > 0.0 { last } else { DEFAULT_FRAME_WIDTH });
        layout_for(width, height, frame_width)
    }

    fn set_mermaid_view(&mut self, key: &str, view: View) {
        if view.is_fit() {
            self.code_render.views.remove(key);
        } else {
            if self.code_render.views.len() > 300 && !self.code_render.views.contains_key(key) {
                self.code_render.views.clear();
            }
            self.code_render.views.insert(key.to_string(), view);
        }
    }

    /// Changes block `key`'s zoom, about `at` (a window position) when given, else its centre.
    fn zoom_mermaid(&mut self, key: &str, layout: Layout, to: ZoomTo, at: Option<Point<Pixels>>, cx: &mut Context<Self>) {
        let view = clamp_view(self.mermaid_view(key), &layout);
        let (px, py) = at
            .and_then(|p| {
                let b = *self.code_render.frames.borrow().get(key)?;
                let centre = b.center();
                Some((f32::from(p.x - centre.x), f32::from(p.y - centre.y)))
            })
            .unwrap_or((0.0, 0.0));
        let next = match to {
            ZoomTo::Factor(f) => zoom_about(view, view.zoom * f, px, py, &layout),
            ZoomTo::Step(dir) => zoom_about(view, step_zoom(view.zoom, dir), px, py, &layout),
            ZoomTo::Fit => FIT,
            ZoomTo::Toggle => toggle_zoom(view, px, py, &layout),
        };
        if next != view {
            self.set_mermaid_view(key, next);
            cx.notify();
        }
    }

    /// Zoom out, the level (click to reset to fit), zoom in, fit: quiet, beside the Source/Diagram toggle.
    fn render_zoom_controls(&self, key: &str, layout: Layout, view: View, cx: &mut Context<Self>) -> AnyElement {
        let at_min = view.zoom <= MIN_ZOOM + 1e-4;
        let at_max = view.zoom >= MAX_ZOOM - 1e-4;
        let button = |name: &str, which: Icon, tip: &'static str, disabled: bool, to: ZoomTo| {
            let k = key.to_string();
            let b = icon_button(SharedString::from(format!("mmd-{name}-{key}")), which, 13.0).tooltip(tooltip(tip, None));
            if disabled {
                b.opacity(0.35).cursor_default()
            } else {
                b.on_click(cx.listener(move |this, _ev, _w, cx| this.zoom_mermaid(&k, layout, to, None, cx)))
            }
        };
        let out = button("zout", Icon::Minus, "Zoom out", at_min, ZoomTo::Step(-1));
        let zin = button("zin", Icon::Plus, "Zoom in", at_max, ZoomTo::Step(1));
        let fit = button("zfit", Icon::ArrowsInSimple, "Fit", view.is_fit(), ZoomTo::Fit);
        let k = key.to_string();
        let readout = div()
            .id(SharedString::from(format!("mmd-zread-{key}")))
            .min_w(px(38.0))
            .h(px(24.0))
            .rounded(px(5.0))
            .flex()
            .items_center()
            .justify_center()
            .font_family(MONO_FONT)
            .text_size(px(10.5))
            .text_color(colors::TEXT_MUTED())
            .cursor_pointer()
            .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
            .tooltip(tooltip("Reset to fit", None))
            .child(format!("{}%", percent(view.zoom)))
            .on_click(cx.listener(move |this, _ev, _w, cx| this.zoom_mermaid(&k, layout, ZoomTo::Fit, None, cx)));
        div().flex().items_center().child(out).child(readout).child(zin).child(fit).into_any_element()
    }

    /// The diagram in its frame: clipped, zoomed with Ctrl+scroll (or a trackpad pinch) about the
    /// cursor, panned by dragging, double-click for 200% and back. Plain scroll goes to the chat.
    /// The picture is the SVG drawn again at the zoom (debounced), not a stretched bitmap.
    #[allow(clippy::too_many_arguments)]
    fn render_diagram_frame(
        &self,
        key: &str,
        cache_key: u64,
        image: FrameLayers,
        svg: Arc<String>,
        base_px: u32,
        untrusted: bool,
        (width, height): (f32, f32),
        layout: Layout,
        view: View,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (shown_w, shown_h) = (layout.width * view.zoom, layout.height * view.zoom);
        let left = layout.frame_width / 2.0 - shown_w / 2.0 + view.x;
        let top = layout.frame_height / 2.0 - shown_h / 2.0 + view.y;

        // An SVG being written: its drawings as they are (it is drawn again often enough), fading in.
        let image = match image {
            FrameLayers::Still(image) => image,
            FrameLayers::Fading(layers) => {
                let fading = layers.iter().any(|(_, t)| *t < 1.0);
                let stack = layers.into_iter().map(|(image, t)| {
                    div().absolute().inset_0().opacity(t).child(img(image).size_full().object_fit(ObjectFit::Fill)).into_any_element()
                });
                // Painted again each frame until the fades are done.
                let ticker = fading.then(|| canvas(|_, window, _| window.request_animation_frame(), |_, _, _, _| {}).absolute().inset_0().into_any_element());
                return self.diagram_frame_shell(key, layout, view, (shown_w, shown_h, left, top), untrusted, stack.collect(), ticker, cx);
            }
        };

        // Sharp at this zoom: the bitmap it has if it is big enough, else the SVG drawn again.
        let needed = shown_w.max(shown_h) * 2.0;
        let aspect = width.max(height) / width.min(height).max(1.0);
        let sharp = self.code_render.sharp.borrow().get(&cache_key).cloned();
        let have_px = sharp.as_ref().map_or(base_px, |(px, _)| (*px).max(base_px));
        match raster_target(needed, have_px, aspect) {
            Some(want) => {
                if self.code_render.sharp_wanted.borrow_mut().insert(cache_key, want) != Some(want) {
                    cx.spawn(async move |this, cx| {
                        cx.background_executor().timer(SHARP_DEBOUNCE).await;
                        let current = this.update(cx, |app, _| app.code_render.sharp_wanted.borrow().get(&cache_key) == Some(&want));
                        if !matches!(current, Ok(true)) {
                            return;
                        }
                        let drawn = cx
                            .background_executor()
                            .spawn(async move {
                                if untrusted {
                                    rasterize_untrusted_svg_at(svg.as_bytes(), want)
                                } else {
                                    rasterize_svg_at(svg.as_bytes(), want)
                                }
                            })
                            .await;
                        let _ = this.update(cx, |app, cx| {
                            if let Some(image) = drawn {
                                let mut sharp = app.code_render.sharp.borrow_mut();
                                if sharp.len() > 8 {
                                    sharp.clear();
                                }
                                if sharp.get(&cache_key).map_or(true, |(px, _)| *px < want) {
                                    sharp.insert(cache_key, (want, image));
                                }
                                cx.notify();
                            }
                        });
                    })
                    .detach();
                }
            }
            None if needed <= base_px as f32 => {
                // Back to a size the first drawing covers: let the big one go.
                if sharp.is_some() {
                    self.code_render.sharp.borrow_mut().remove(&cache_key);
                }
                self.code_render.sharp_wanted.borrow_mut().remove(&cache_key);
            }
            None => {}
        }
        let picture = match sharp {
            Some((px, big)) if px > base_px => big,
            _ => image,
        };
        let picture = img(picture).size_full().object_fit(ObjectFit::Fill).into_any_element();
        self.diagram_frame_shell(key, layout, view, (shown_w, shown_h, left, top), untrusted, vec![picture], None, cx)
    }

    /// The frame around a diagram's `pictures` (stacked, at the zoom's box): its gestures and its measuring.
    #[allow(clippy::too_many_arguments)]
    fn diagram_frame_shell(
        &self,
        key: &str,
        layout: Layout,
        view: View,
        (shown_w, shown_h, left, top): (f32, f32, f32, f32),
        untrusted: bool,
        pictures: Vec<AnyElement>,
        extra: Option<AnyElement>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let measure = {
            let frames = self.code_render.frames.clone();
            let last_width = self.code_render.last_frame_width.clone();
            let k = key.to_string();
            let entity = cx.entity_id();
            canvas(
                move |bounds, window, cx| {
                    let mut frames = frames.borrow_mut();
                    if frames.len() > 256 {
                        frames.clear();
                    }
                    let grew = frames.get(&k).map_or(true, |old| (f32::from(old.size.width) - f32::from(bounds.size.width)).abs() > 0.5);
                    frames.insert(k.clone(), bounds);
                    last_width.set(f32::from(bounds.size.width));
                    if grew {
                        // The layout above used the width from before: go round again with this one.
                        window.defer(cx, move |_, cx| cx.notify(entity));
                    }
                },
                |_, _, _, _| {},
            )
            .absolute()
            .inset_0()
        };

        let panning = self.code_render.drag.as_ref().is_some_and(|(k, _)| k == key);
        let pannable = can_pan(view, &layout);
        let (k_scroll, k_pinch, k_down, k_move, k_up, k_out) = (key.to_string(), key.to_string(), key.to_string(), key.to_string(), key.to_string(), key.to_string());
        div()
            .id(SharedString::from(format!("mmd-frame-{key}")))
            .relative()
            .w_full()
            .h(px(layout.frame_height))
            .overflow_hidden()
            .when(pannable && panning, |d| d.cursor_grabbing())
            .when(pannable && !panning, |d| d.cursor_grab())
            .child(measure)
            .children(extra)
            .child(
                div()
                    .absolute()
                    .left(px(left))
                    .top(px(top))
                    .w(px(shown_w))
                    .h(px(shown_h))
                    // Behind a picture that may be transparent, so it shows on the dark page.
                    .when(untrusted, |d| d.child(canvas(|_, _, _| {}, |bounds, _, window, _| paint_checker(bounds, window)).absolute().inset_0()))
                    .children(pictures),
            )
            .on_scroll(cx.listener(move |this, ev: &ScrollEvent, _w, cx| {
                if !ev.modifiers.control {
                    return; // plain scroll is the chat's
                }
                // One wheel notch is three lines; as the browser's deltaY, down is positive.
                let up = match ev.delta {
                    ScrollDelta::Lines(p) => p.y * (100.0 / 3.0),
                    ScrollDelta::Pixels(p) => f32::from(p.y),
                };
                this.zoom_mermaid(&k_scroll, layout, ZoomTo::Factor(wheel_factor(-up)), Some(ev.position), cx);
                cx.stop_propagation();
            }))
            .on_pinch(cx.listener(move |this, ev: &PinchEvent, _w, cx| {
                this.zoom_mermaid(&k_pinch, layout, ZoomTo::Factor((1.0 + ev.delta).max(0.1)), Some(ev.position), cx);
                cx.stop_propagation();
            }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                    if ev.click_count >= 2 {
                        this.code_render.drag = None;
                        this.zoom_mermaid(&k_down, layout, ZoomTo::Toggle, Some(ev.position), cx);
                    } else {
                        this.code_render.drag = Some((k_down.clone(), ev.position));
                    }
                }),
            )
            .on_mouse_move(cx.listener(move |this, ev: &MouseMoveEvent, _w, cx| {
                let Some((k, last)) = this.code_render.drag.clone() else { return };
                if k != k_move {
                    return;
                }
                if ev.pressed_button != Some(MouseButton::Left) {
                    this.code_render.drag = None;
                    cx.notify();
                    return;
                }
                this.code_render.drag = Some((k, ev.position));
                let view = clamp_view(this.mermaid_view(&k_move), &layout);
                let next = pan_by(view, f32::from(ev.position.x - last.x), f32::from(ev.position.y - last.y), &layout);
                if next != view {
                    this.set_mermaid_view(&k_move, next);
                    cx.notify();
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(move |this, _ev: &MouseUpEvent, _w, cx| {
                    if this.code_render.drag.as_ref().is_some_and(|(k, _)| *k == k_up) {
                        this.code_render.drag = None;
                        cx.notify();
                    }
                }),
            )
            .on_mouse_up_out(
                MouseButton::Left,
                cx.listener(move |this, _ev: &MouseUpEvent, _w, cx| {
                    if this.code_render.drag.as_ref().is_some_and(|(k, _)| *k == k_out) {
                        this.code_render.drag = None;
                        cx.notify();
                    }
                }),
            )
            .into_any_element()
    }
}
