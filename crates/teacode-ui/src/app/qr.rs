//! Native QR code renderer painted directly as crisp GPUI quads.
//!
//! Encodes a payload using the `qrcode` crate, merges horizontal runs of dark
//! modules per row to avoid subpixel seams, and draws them inside a light quiet
//! zone sized for phone cameras.

use std::sync::Arc;

use gpui::{
    canvas, div, point, px, rgb, size, AnyElement, Bounds, IntoElement, PaintQuad, ParentElement,
    Pixels, Styled, Window,
};
use qrcode::{Color, EcLevel, QrCode};

/// Quiet zone width on each side in QR modules (standard minimum is 4).
const QUIET_ZONE_MODULES: usize = 4;

/// A single horizontal run of dark modules on row `y`, spanning `[x_start, x_end)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DarkRun {
    pub y: usize,
    pub x_start: usize,
    pub x_end: usize,
}

/// Precomputed QR matrix and horizontal dark-module runs ready for painting.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct QrMatrix {
    /// Side length of the QR matrix in modules (excluding the quiet zone).
    pub width: usize,
    /// Horizontal runs of dark modules in matrix coordinates (0..width).
    pub runs: Vec<DarkRun>,
}

impl QrMatrix {
    /// Encodes `data` into a QR matrix with medium error correction (falling
    /// back to low if the payload is unusually long).
    pub fn encode(data: &str) -> Option<Self> {
        let code = QrCode::with_error_correction_level(data.as_bytes(), EcLevel::M)
            .or_else(|_| QrCode::with_error_correction_level(data.as_bytes(), EcLevel::L))
            .ok()?;
        let width = code.width();
        let colors = code.to_colors();
        let mut runs = Vec::new();
        for y in 0..width {
            let row = &colors[y * width..(y + 1) * width];
            let mut x = 0;
            while x < width {
                if row[x] == Color::Dark {
                    let start = x;
                    while x < width && row[x] == Color::Dark {
                        x += 1;
                    }
                    runs.push(DarkRun {
                        y,
                        x_start: start,
                        x_end: x,
                    });
                } else {
                    x += 1;
                }
            }
        }
        Some(Self { width, runs })
    }

    /// Total side length in modules including the quiet zone on both sides.
    pub fn total_modules(&self) -> usize {
        self.width + QUIET_ZONE_MODULES * 2
    }
}

/// Renders a scannable QR code for `data` inside a rounded light quiet zone of
/// `size_px × size_px`. Returns `None` if `data` cannot be encoded.
pub(crate) fn render_qr(data: &str, size_px: f32) -> Option<AnyElement> {
    let matrix = Arc::new(QrMatrix::encode(data)?);
    Some(render_qr_matrix(matrix, size_px))
}

/// Renders a pre-encoded `QrMatrix` inside a rounded light quiet zone.
pub(crate) fn render_qr_matrix(matrix: Arc<QrMatrix>, size_px: f32) -> AnyElement {
    let light_bg = rgb(0xfafafa);
    let dark_fg = rgb(0x09090b);

    div()
        .size(px(size_px))
        .flex_shrink_0()
        .rounded(px(8.0))
        .bg(light_bg)
        .overflow_hidden()
        .child(
            canvas(
                |_bounds, _window, _cx| {},
                move |bounds: Bounds<Pixels>, _, window: &mut Window, _cx| {
                    let side = f32::from(bounds.size.width).min(f32::from(bounds.size.height));
                    let total = matrix.total_modules() as f32;
                    if side <= 0.0 || total <= 0.0 {
                        return;
                    }
                    // Snap module size so the grid is centered and crisp.
                    let cell = side / total;
                    let origin_x = f32::from(bounds.origin.x);
                    let origin_y = f32::from(bounds.origin.y);
                    let qz = QUIET_ZONE_MODULES as f32;

                    for run in &matrix.runs {
                        let x0 = (origin_x + (qz + run.x_start as f32) * cell).round();
                        let x1 = (origin_x + (qz + run.x_end as f32) * cell).round();
                        let y0 = (origin_y + (qz + run.y as f32) * cell).round();
                        let y1 = (origin_y + (qz + (run.y + 1) as f32) * cell).round();
                        window.paint_quad(PaintQuad {
                            bounds: Bounds::new(
                                point(px(x0), px(y0)),
                                size(px((x1 - x0).max(1.0)), px((y1 - y0).max(1.0))),
                            ),
                            corner_radii: Default::default(),
                            background: dark_fg.into(),
                            border_widths: Default::default(),
                            border_color: gpui::transparent_black(),
                            border_style: Default::default(),
                        });
                    }
                },
            )
            .size_full(),
        )
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_tailnet_serve_and_pair_urls() {
        let serve = QrMatrix::encode("https://workstation.tail1234.ts.net").expect("serve QR");
        assert!(serve.width >= 21);
        assert_eq!(serve.total_modules(), serve.width + QUIET_ZONE_MODULES * 2);
        assert!(!serve.runs.is_empty());

        let pair = QrMatrix::encode("https://workstation.tail1234.ts.net#pair=ABCD-EFGH")
            .expect("pair QR");
        assert!(pair.width >= 21);
        assert!(!pair.runs.is_empty());

        let invite = QrMatrix::encode(
            "https://workstation.tail1234.ts.net:8443#invite=0123456789abcdef0123456789abcdef",
        )
        .expect("invite QR");
        assert!(invite.width >= 21);
        assert!(!invite.runs.is_empty());
    }

    #[test]
    fn dark_runs_are_in_bounds_and_non_overlapping() {
        let qr = QrMatrix::encode("https://example.ts.net").expect("qr");
        let mut prev: Option<DarkRun> = None;
        for &run in &qr.runs {
            assert!(run.y < qr.width);
            assert!(run.x_start < run.x_end);
            assert!(run.x_end <= qr.width);
            if let Some(p) = prev {
                if p.y == run.y {
                    assert!(p.x_end < run.x_start, "adjacent runs should have been merged");
                } else {
                    assert!(p.y < run.y);
                }
            }
            prev = Some(run);
        }
    }
}
