//! An ```svg block drawn while it is still being written (app/rich_code.rs): the markup so far,
//! completed (crate::svg_block::complete_partial_svg), and what each new drawing adds fading in
//! over the one before. The PWA's counterpart is packages/pwa/src/lib/svgStream.ts.
//!
//! Drawings are rasterised off the UI thread by the same sandboxed usvg/resvg as a finished
//! block (no scripts, no files or URLs opened for an `href`), at most one at a time and no more
//! often than [`THROTTLE`]: a chunk that adds nothing whole draws nothing. Each lands as two
//! images: the whole drawing, and only the pixels it changed. The changed pixels fade in over the
//! drawing before (so nothing already there flashes), and once faded the whole drawing takes its
//! place. Kept by block key, so the picture carries on from streaming to closed without a re-draw.

use std::collections::VecDeque;

use super::*;
use crate::svg_anim::{changed_pixels, rasterize_untrusted_rgba, rgba_image};
use crate::svg_block;

/// How long what a drawing adds takes to fade in.
const FADE: Duration = Duration::from_millis(360);
/// At most one drawing this often.
const THROTTLE: Duration = Duration::from_millis(140);
/// Blocks kept drawing at once; the oldest goes first.
const MAX_STREAMS: usize = 8;
/// Longest side of a drawing, in device pixels (as a finished block's).
const MAX_PX: f32 = 4096.0;

/// A drawing fading in: the pixels it changed, over the drawings before it.
struct Layer {
    full: Arc<RenderImage>,
    changed: Arc<RenderImage>,
    start: Instant,
}

/// The newest drawing: its markup (by hash), and its pixels, to tell what the next one changes.
struct Newest {
    hash: u64,
    svg: Arc<String>,
    base_px: u32,
    width: u32,
    height: u32,
    rgba: Arc<Vec<u8>>,
}

#[derive(Default)]
pub(super) struct SvgStream {
    /// The size it is shown at, from the root's start tag (which holds as it grows).
    size: Option<(f32, f32)>,
    /// Shown in full, under the layers.
    base: Option<Arc<RenderImage>>,
    layers: VecDeque<Layer>,
    newest: Option<Newest>,
    /// The markup to draw next.
    wanted: Option<(u64, String)>,
    /// Markup that could not be drawn.
    failed: Option<u64>,
    busy: bool,
    last_start: Option<Instant>,
    timer: bool,
    touched: Option<Instant>,
}

/// What a block's stream shows now.
pub(super) struct StreamShown {
    /// Bottom first, each with its opacity.
    pub layers: Vec<(Arc<RenderImage>, f32)>,
    pub size: (f32, f32),
    pub svg: Arc<String>,
    pub base_px: u32,
}

pub(super) enum StreamView {
    /// Nothing drawn yet.
    Waiting,
    Shown(StreamShown),
    /// The final markup is drawn and done fading: the block's entry, for the cache.
    Settled(rich_code::DiagramEntry),
}

/// What a drawing came back as, from the background.
struct Drawn {
    size: (f32, f32),
    newest: Newest,
    full: Arc<RenderImage>,
    changed: Arc<RenderImage>,
}

fn ease_out(t: f32) -> f32 {
    1.0 - (1.0 - t.clamp(0.0, 1.0)).powi(3)
}

fn hash_str(s: &str) -> u64 {
    let mut h = DefaultHasher::new();
    s.hash(&mut h);
    h.finish()
}

/// Draws `svg`, and what it changed from `before` (the drawing before it), off the UI thread.
fn draw(hash: u64, svg: String, before: Option<(u32, u32, Arc<Vec<u8>>)>) -> Option<Drawn> {
    let (w, h) = svg_block::shown_size(&svg)?;
    let target = (w.max(h) * 2.0).min(MAX_PX).max(1.0) as u32;
    let (pw, ph, rgba) = rasterize_untrusted_rgba(svg.as_bytes(), target)?;
    let changed = match &before {
        Some((bw, bh, old)) if *bw == pw && *bh == ph => changed_pixels(old, &rgba),
        _ => rgba.clone(),
    };
    let full = rgba_image(pw, ph, rgba.clone())?;
    let changed = rgba_image(pw, ph, changed)?;
    let newest = Newest { hash, svg: Arc::new(svg), base_px: target, width: pw, height: ph, rgba: Arc::new(rgba) };
    Some(Drawn { size: (w, h), newest, full, changed })
}

impl TeaCodeApp {
    /// Block `key`'s stream, fed the `markup` it should show now (completed and namespaced; `None`
    /// when what has come can't be made whole, and the last good drawing stands). `fin`: this is
    /// its final markup, so once drawn and faded it settles.
    pub(super) fn svg_stream_view(&self, key: &str, markup: Option<&str>, fin: bool, cx: &mut Context<Self>) -> StreamView {
        let now = Instant::now();
        let mut retired = Vec::new();
        let view = {
            let mut streams = self.code_render.streams.borrow_mut();
            if !streams.contains_key(key) && streams.len() >= MAX_STREAMS {
                if let Some(oldest) = streams.iter().min_by_key(|(_, s)| s.touched).map(|(k, _)| k.clone()) {
                    if let Some(gone) = streams.remove(&oldest) {
                        retired.extend(gone.base);
                        retired.extend(gone.layers.into_iter().flat_map(|l| [l.full, l.changed]));
                    }
                }
            }
            let s = streams.entry(key.to_string()).or_default();
            s.touched = Some(now);
            let hash = markup.map(hash_str);
            if let (Some(h), Some(m)) = (hash, markup) {
                let drawn = s.newest.as_ref().is_some_and(|n| n.hash == h);
                let queued = s.wanted.as_ref().is_some_and(|(w, _)| *w == h);
                if !drawn && !queued && s.failed != Some(h) {
                    s.wanted = Some((h, m.to_string()));
                }
            }
            // Layers done fading become the drawing underneath.
            while s.layers.front().is_some_and(|l| now.duration_since(l.start) >= FADE) {
                let l = s.layers.pop_front().unwrap();
                retired.extend(s.base.replace(l.full));
                retired.push(l.changed);
            }
            let idle = !s.busy && s.wanted.is_none() && s.layers.is_empty();
            let view = match (&s.newest, s.size, &s.base) {
                (Some(n), Some((width, height)), Some(base)) if fin && idle && Some(n.hash) == hash => StreamView::Settled(rich_code::DiagramEntry::Ready {
                    image: base.clone(),
                    width,
                    height,
                    svg: n.svg.clone(),
                    base_px: n.base_px,
                    untrusted: true,
                }),
                _ if fin && idle && hash.is_some() && s.failed == hash => {
                    retired.extend(s.base.take());
                    StreamView::Settled(rich_code::DiagramEntry::Failed(rich_code::SVG_NOTE.into()))
                }
                (Some(n), Some(size), _) => {
                    let mut layers: Vec<(Arc<RenderImage>, f32)> = s.base.iter().map(|b| (b.clone(), 1.0)).collect();
                    for l in &s.layers {
                        let t = now.duration_since(l.start).as_secs_f32() / FADE.as_secs_f32();
                        layers.push((l.changed.clone(), ease_out(t)));
                    }
                    StreamView::Shown(StreamShown { layers, size, svg: n.svg.clone(), base_px: n.base_px })
                }
                _ => StreamView::Waiting,
            };
            if matches!(view, StreamView::Settled(_)) {
                // The cache has it from here.
                streams.remove(key);
            }
            view
        };
        if !retired.is_empty() {
            // Out of the GPU's atlas, once this frame (which no longer draws them) is done.
            cx.spawn(async move |_, cx| {
                cx.update(|cx| {
                    for image in retired {
                        cx.drop_image(image, None);
                    }
                })
            })
            .detach();
        }
        self.svg_stream_pump(key, cx);
        view
    }

    /// Starts the next drawing of block `key` when it has one waiting and may (one at a time, throttled).
    fn svg_stream_pump(&self, key: &str, cx: &mut Context<Self>) {
        let job = {
            let mut streams = self.code_render.streams.borrow_mut();
            let Some(s) = streams.get_mut(key) else { return };
            if s.busy || s.wanted.is_none() {
                return;
            }
            let wait = s.last_start.map_or(Duration::ZERO, |t| THROTTLE.saturating_sub(t.elapsed()));
            if !wait.is_zero() {
                if !s.timer {
                    s.timer = true;
                    let key = key.to_string();
                    cx.spawn(async move |this, cx| {
                        cx.background_executor().timer(wait).await;
                        let _ = this.update(cx, |app, cx| {
                            if let Some(s) = app.code_render.streams.borrow_mut().get_mut(&key) {
                                s.timer = false;
                            }
                            app.svg_stream_pump(&key, cx);
                        });
                    })
                    .detach();
                }
                return;
            }
            let (hash, svg) = s.wanted.take().expect("checked above");
            s.busy = true;
            s.last_start = Some(Instant::now());
            let before = s.newest.as_ref().map(|n| (n.width, n.height, n.rgba.clone()));
            (hash, svg, before)
        };
        let key = key.to_string();
        cx.spawn(async move |this, cx| {
            let (hash, svg, before) = job;
            let drawn = cx.background_executor().spawn(async move { draw(hash, svg, before) }).await;
            let _ = this.update(cx, |app, cx| {
                if let Some(s) = app.code_render.streams.borrow_mut().get_mut(&key) {
                    s.busy = false;
                    match drawn {
                        Some(d) => {
                            s.size.get_or_insert(d.size);
                            s.failed = None;
                            s.newest = Some(d.newest);
                            s.layers.push_back(Layer { full: d.full, changed: d.changed, start: Instant::now() });
                        }
                        // The last good drawing stands.
                        None => s.failed = Some(hash),
                    }
                }
                app.svg_stream_pump(&key, cx);
                cx.notify();
            });
        })
        .detach();
    }
}
