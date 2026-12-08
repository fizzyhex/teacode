//! Code in the chat: highlighted code blocks (off the UI thread when big),
//! ```mermaid diagrams, and highlighted command lines and output on tool cards.
//!
//! Highlighting is Tree-sitter (crate::highlight); a block is coloured on the
//! spot when it is small and its language is warmed up, and otherwise shows
//! plain for the frame or two its colours take in the background.
//! Diagrams render to SVG in the background (crate::mermaid), cached by their
//! source, and fall back to their source as a code block when they can't be drawn.

use std::collections::HashSet;

use gpui::{HighlightStyle, Hsla, StyledText};

use super::*;
use crate::highlight::{canonical_lang, is_ready, sniff_output_lang, HighlightSpan};
use crate::mermaid::{render_mermaid_svg, MermaidError};
use crate::svg_anim::rasterize_svg_at;

/// Code up to this size is highlighted during render once its language is warm.
const SYNC_HIGHLIGHT_BYTES: usize = 8 * 1024;
/// Longest side of a rasterised diagram, in device pixels.
const MAX_DIAGRAM_PX: f32 = 4096.0;

type Highlighted = Rc<(String, Vec<(Range<usize>, SpanStyle)>)>;

pub(super) enum DiagramEntry {
    Loading,
    Ready { image: Arc<RenderImage>, width: f32, height: f32 },
    Failed(MermaidError),
}

/// Rendering state for code and diagrams, kept on the app.
#[derive(Default)]
pub(super) struct CodeRender {
    /// Highlights being computed in the background, by cache key.
    pending: RefCell<HashSet<u64>>,
    diagrams: RefCell<HashMap<u64, DiagramEntry>>,
    /// Diagrams (by block key) showing their source instead.
    showing_source: HashSet<String>,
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
        let cache_key = hash_of(&["mermaid", code]);
        let state = {
            let diagrams = self.code_render.diagrams.borrow();
            match diagrams.get(&cache_key) {
                Some(DiagramEntry::Ready { image, width, height }) => Some(Ok((image.clone(), *width, *height))),
                Some(DiagramEntry::Failed(e)) => Some(Err(e.clone())),
                Some(DiagramEntry::Loading) => None,
                None => {
                    drop(diagrams);
                    self.code_render.diagrams.borrow_mut().insert(cache_key, DiagramEntry::Loading);
                    let source = code.to_string();
                    cx.spawn(async move |this, cx| {
                        let entry = cx
                            .background_executor()
                            .spawn(async move {
                                let svg = match render_mermaid_svg(&source) {
                                    Ok(svg) => svg,
                                    Err(e) => return DiagramEntry::Failed(e),
                                };
                                let Some((w, h)) = svg_size(&svg) else {
                                    return DiagramEntry::Failed(MermaidError::Invalid("no size".into()));
                                };
                                // Twice the natural size (crisp on HiDPI), within a sane cap.
                                let target = (w.max(h) * 2.0).min(MAX_DIAGRAM_PX).max(1.0) as u32;
                                match rasterize_svg_at(svg.as_bytes(), target) {
                                    Some(image) => DiagramEntry::Ready { image, width: w, height: h },
                                    None => DiagramEntry::Failed(MermaidError::Invalid("rasterise failed".into())),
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

        let (image, width, height) = match state {
            Some(Ok(ready)) => ready,
            Some(Err(err)) => {
                // Can't draw it: the source as a code block, and a quiet word why.
                return div()
                    .w_full()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(self.render_code_block(session_id, key, group, "mermaid", code, cx))
                    .child(
                        div()
                            .px(px(2.0))
                            .flex()
                            .items_center()
                            .gap(px(5.0))
                            .text_size(px(11.0))
                            .text_color(colors::TEXT_MUTED())
                            .child(icon(Icon::Warning, 11.0, colors::TEXT_MUTED()))
                            .child(err.note()),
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
                    .child("Drawing diagram…")
                    .into_any_element();
            }
        };

        let showing_source = self.code_render.showing_source.contains(&key);
        let key_diag = key.clone();
        let key_src = key.clone();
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
            .child(seg(format!("mmd-diag-{key}"), "Diagram", !showing_source, false, key_diag))
            .child(seg(format!("mmd-src-btn-{key}"), "Source", showing_source, true, key_src));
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
            .child(div().font_family(MONO_FONT).text_size(px(10.5)).text_color(colors::TEXT_MUTED()).child("mermaid"))
            .child(
                div().flex().items_center().gap(px(6.0)).child(toggle).child(
                    icon_button(SharedString::from(format!("mmd-copy-{key}")), Icon::Copy, 13.0)
                        .tooltip(tooltip("Copy source", None))
                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                            this.copy_with_toast(code_for_copy.clone(), "diagram source", cx);
                        })),
                ),
            );
        let body: AnyElement = if showing_source {
            let st = SelectableText::new(&self.selection, key.clone(), group, code.replace('\r', ""));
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
            // Natural size, shrunk to the chat's width (never stretched).
            div()
                .w_full()
                .p(px(14.0))
                .flex()
                .justify_center()
                .child(
                    img(image)
                        .w(px(width))
                        .max_w_full()
                        .aspect_ratio(width / height)
                        .object_fit(ObjectFit::Contain),
                )
                .into_any_element()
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
}
