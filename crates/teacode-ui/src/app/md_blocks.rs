//! Markdown lists and tables in the chat (crate::markdown parses them).
//!
//! List items indent by depth; ordered items show their number (from the
//! list's start number), bullets change shape with depth. Tables size each
//! column to its widest cell (up to a cap, past which cells wrap), keep column
//! alignment from the delimiter row, and scroll sideways when wider than the
//! chat.

use super::*;
use crate::markdown::{ListMarker, TableAlign};

/// Indent per list level.
const LIST_INDENT: f32 = 22.0;
/// A table column never gets narrower or wider than this; wider cells wrap.
const COL_MIN: f32 = 44.0;
const COL_MAX: f32 = 340.0;
/// Rough width of one character of chat text, for sizing columns.
const CHAR_W: f32 = 7.4;
const CELL_PAD_X: f32 = 10.0;
const CELL_PAD_Y: f32 = 6.0;

/// Width of each column, from the longest cell in it.
pub(super) fn column_widths(header: &[Vec<InlineSpan>], rows: &[Vec<Vec<InlineSpan>>]) -> Vec<f32> {
    // A chip (a mention in a sent message) is set in heavier type, with padding: room for two more characters.
    let len = |spans: &[InlineSpan]| {
        let chips = spans.iter().filter(|s| matches!(s, InlineSpan::Pill(_))).count() as f32;
        rich_from_inlines(spans).0.chars().count() as f32 + 2.0 * chips
    };
    (0..header.len())
        .map(|c| {
            let longest = std::iter::once(&header[c]).chain(rows.iter().filter_map(|r| r.get(c))).map(|s| len(s)).fold(0.0, f32::max);
            (longest * CHAR_W + CELL_PAD_X * 2.0).clamp(COL_MIN, COL_MAX)
        })
        .collect()
}

impl TeaCodeApp {
    /// One list item: its marker (bullet or number) and text, indented by depth.
    pub(super) fn render_list_item(
        &self,
        key: String,
        group: u8,
        depth: u8,
        marker: ListMarker,
        spans: &[InlineSpan],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let marker_el = match marker {
            ListMarker::Number(n) => div()
                .flex_shrink_0()
                .min_w(px(16.0))
                .h(px(21.0))
                .flex()
                .items_center()
                .justify_end()
                .text_color(colors::TEXT_SECONDARY())
                .child(format!("{n}."))
                .into_any_element(),
            ListMarker::Bullet => {
                let dot = div().size(px(5.0));
                let dot = match depth {
                    0 => dot.rounded_full().bg(colors::TEXT_SECONDARY()),
                    1 => dot.rounded_full().border_1().border_color(colors::TEXT_SECONDARY()),
                    _ => dot.size(px(4.0)).bg(colors::TEXT_MUTED()),
                };
                div()
                    .flex_shrink_0()
                    .w(px(16.0))
                    .h(px(21.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(dot)
                    .into_any_element()
            }
        };
        div()
            .w_full()
            .min_w_0()
            .pl(px(depth as f32 * LIST_INDENT))
            .flex()
            .items_start()
            .gap(px(9.0))
            .child(marker_el)
            .child(div().flex_1().min_w_0().child(self.rich_text(key, group, spans, cx)))
            .into_any_element()
    }

    /// A GFM table: a header row, then the body rows, in a bordered card that
    /// scrolls sideways when wider than the chat.
    pub(super) fn render_md_table(
        &self,
        key: String,
        group: u8,
        align: &[TableAlign],
        header: &[Vec<InlineSpan>],
        rows: &[Vec<Vec<InlineSpan>>],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let widths = column_widths(header, rows);
        let row_el = |this: &Self, r: usize, cells: &[Vec<InlineSpan>], is_header: bool, cx: &mut Context<Self>| {
            let mut row = div()
                .flex()
                .flex_none()
                .items_stretch()
                .when(r > 0, |d| d.border_t_1().border_color(colors::BORDER_SUBTLE()))
                .when(is_header, |d| d.bg(colors::BG_ELEVATED()).font_weight(FontWeight::SEMIBOLD));
            for (c, spans) in cells.iter().enumerate() {
                let a = align.get(c).copied().unwrap_or(TableAlign::None);
                let text = this.rich_text(format!("{key}:r{r}c{c}"), group, spans, cx);
                row = row.child(
                    div()
                        .w(px(widths[c]))
                        .flex_none()
                        .px(px(CELL_PAD_X))
                        .py(px(CELL_PAD_Y))
                        .when(c > 0, |d| d.border_l_1().border_color(colors::BORDER_SUBTLE()))
                        .flex()
                        .map(|d| match a {
                            TableAlign::Right => d.justify_end(),
                            TableAlign::Center => d.justify_center(),
                            _ => d.justify_start(),
                        })
                        .child(div().flex_none().max_w_full().child(text)),
                );
            }
            row.into_any_element()
        };
        let mut body = div().flex().flex_col().flex_none();
        body = body.child(row_el(self, 0, header, true, cx));
        for (i, cells) in rows.iter().enumerate() {
            body = body.child(row_el(self, i + 1, cells, false, cx));
        }
        div()
            .w_full()
            .min_w_0()
            .my(px(2.0))
            .flex()
            .child(
                div()
                    .id(SharedString::from(format!("table-scroll-{key}")))
                    .max_w_full()
                    .overflow_x_scroll()
                    .rounded(px(scale::RADIUS))
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .bg(colors::BG_SURFACE())
                    .child(body),
            )
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn columns_fit_their_widest_cell_within_bounds() {
        let t = |s: &str| vec![InlineSpan::Text(s.into())];
        let header = vec![t("a"), t("Name"), t(&"x".repeat(200))];
        let rows = vec![vec![t("1"), t("a much longer cell"), t("y")]];
        let w = column_widths(&header, &rows);
        assert_eq!(w[0], COL_MIN);
        assert!((w[1] - ("a much longer cell".len() as f32 * CHAR_W + CELL_PAD_X * 2.0)).abs() < 0.01);
        assert_eq!(w[2], COL_MAX);
    }
}
