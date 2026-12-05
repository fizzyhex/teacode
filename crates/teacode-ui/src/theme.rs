use gpui::{
    canvas, hsla, linear_color_stop, linear_gradient, point, px, size, Bounds, IntoElement,
    PaintQuad, Pixels, Rgba, Styled, Window,
};

pub mod colors {
    use gpui::{rgb, rgba, Rgba};

    pub const BG_VOID: fn() -> Rgba = || rgb(0x050505);
    pub const BG_SURFACE: fn() -> Rgba = || rgb(0x0a0a0a);
    pub const BG_ELEVATED: fn() -> Rgba = || rgb(0x111111);
    pub const BG_HOVER: fn() -> Rgba = || rgb(0x181818);
    pub const BG_ACTIVE: fn() -> Rgba = || rgb(0x1f1f1f);

    pub const BORDER_SUBTLE: fn() -> Rgba = || rgba(0xffffff12);
    pub const BORDER_STRONG: fn() -> Rgba = || rgba(0xffffff24);

    pub const TEXT_PRIMARY: fn() -> Rgba = || rgb(0xf4f4f5);
    pub const TEXT_SECONDARY: fn() -> Rgba = || rgb(0xa1a1aa);
    pub const TEXT_MUTED: fn() -> Rgba = || rgb(0x63636e);

    pub const ACCENT_GREEN: fn() -> Rgba = || rgb(0x34d399);
    pub const ACCENT_AMBER: fn() -> Rgba = || rgb(0xfbbf24);
    pub const ACCENT_BLUE: fn() -> Rgba = || rgb(0x60a5fa);
    pub const ACCENT_RED: fn() -> Rgba = || rgb(0xf87171);
    pub const ACCENT_PURPLE: fn() -> Rgba = || rgb(0xc084fc);

    pub const SELECTION: fn() -> Rgba = || rgba(0x3b82f666);
    pub const BG_POPOVER: fn() -> Rgba = || rgb(0x141416);
}

#[cfg(target_os = "windows")]
pub const MONO_FONT: &str = "Consolas";
#[cfg(target_os = "macos")]
pub const MONO_FONT: &str = "Menlo";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub const MONO_FONT: &str = "DejaVu Sans Mono";

/// Same hue as `color` at an arbitrary alpha (for tinted fills and borders).
pub fn tint(color: Rgba, a: f32) -> Rgba {
    Rgba { a, ..color }
}

/// Renders a subtle hairline grid and ultra-fine monochrome grain dots over the
/// black backdrop without hurting 120fps scrolling performance.
pub fn backdrop_grid_and_noise() -> impl IntoElement {
    canvas(
        |_bounds, _window, _cx| {},
        |bounds: Bounds<Pixels>, _, window: &mut Window, _cx| {
            let step = 32.0_f32;
            let grid_color = hsla(0.0, 0.0, 1.0, 0.025);
            let width = f32::from(bounds.size.width);
            let height = f32::from(bounds.size.height);
            let origin_x = f32::from(bounds.origin.x);
            let origin_y = f32::from(bounds.origin.y);

            // Vertical hairline grid
            let mut x = 0.0_f32;
            while x < width {
                window.paint_quad(PaintQuad {
                    bounds: Bounds::new(
                        point(px(origin_x + x), px(origin_y)),
                        size(px(1.0), bounds.size.height),
                    ),
                    corner_radii: Default::default(),
                    background: grid_color.into(),
                    border_widths: Default::default(),
                    border_color: gpui::transparent_black(),
                    border_style: Default::default(),
                });
                x += step;
            }

            // Horizontal hairline grid
            let mut y = 0.0_f32;
            while y < height {
                window.paint_quad(PaintQuad {
                    bounds: Bounds::new(
                        point(px(origin_x), px(origin_y + y)),
                        size(bounds.size.width, px(1.0)),
                    ),
                    corner_radii: Default::default(),
                    background: grid_color.into(),
                    border_widths: Default::default(),
                    border_color: gpui::transparent_black(),
                    border_style: Default::default(),
                });
                y += step;
            }

            // Deterministic sparse monochrome micro-noise speckles
            let noise_color = hsla(0.0, 0.0, 1.0, 0.022);
            let mut seed: u32 = 0x9e37_79b9;
            let count = ((width * height) / 14_000.0).min(180.0) as usize;
            for _ in 0..count {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let nx = (seed & 0xffff) as f32 / 65535.0 * width;
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let ny = (seed & 0xffff) as f32 / 65535.0 * height;
                window.paint_quad(PaintQuad {
                    bounds: Bounds::new(
                        point(px(origin_x + nx), px(origin_y + ny)),
                        size(px(1.5), px(1.5)),
                    ),
                    corner_radii: Default::default(),
                    background: noise_color.into(),
                    border_widths: Default::default(),
                    border_color: gpui::transparent_black(),
                    border_style: Default::default(),
                });
            }
        },
    )
    .absolute()
    .size_full()
}

/// Renders a soft vertical fade-to-void with subtle monochrome grain along the
/// bottom edge of the chat scroll viewport so scrolling content dissolves
/// gracefully as it approaches the top of the chat bar. Click-through (no hitbox).
pub fn chat_bottom_fade() -> impl IntoElement {
    canvas(
        |_bounds, _window, _cx| {},
        |bounds: Bounds<Pixels>, _, window: &mut Window, _cx| {
            let width = f32::from(bounds.size.width);
            let height = f32::from(bounds.size.height);
            if width <= 0.0 || height <= 0.0 {
                return;
            }
            let origin_x = f32::from(bounds.origin.x);
            let origin_y = f32::from(bounds.origin.y);

            // Soft full-height veil + stronger lower-half ease-in toward BG_VOID
            let upper_fade = linear_gradient(
                180.0,
                linear_color_stop(tint(colors::BG_VOID(), 0.0), 0.0),
                linear_color_stop(tint(colors::BG_VOID(), 0.72), 1.0),
            );
            window.paint_quad(PaintQuad {
                bounds,
                corner_radii: Default::default(),
                background: upper_fade,
                border_widths: Default::default(),
                border_color: gpui::transparent_black(),
                border_style: Default::default(),
            });

            let lower_h = height * 0.58;
            let lower_bounds = Bounds::new(
                point(px(origin_x), px(origin_y + height - lower_h)),
                size(bounds.size.width, px(lower_h)),
            );
            let lower_fade = linear_gradient(
                180.0,
                linear_color_stop(tint(colors::BG_VOID(), 0.0), 0.0),
                linear_color_stop(colors::BG_VOID(), 1.0),
            );
            window.paint_quad(PaintQuad {
                bounds: lower_bounds,
                corner_radii: Default::default(),
                background: lower_fade,
                border_widths: Default::default(),
                border_color: gpui::transparent_black(),
                border_style: Default::default(),
            });

            // Subtle deterministic monochrome grain that thickens gently toward the chatbar
            let mut seed: u32 = 0x517c_c1b7;
            let count = ((width * height) / 420.0).clamp(48.0, 260.0) as usize;
            for _ in 0..count {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let nx = (seed & 0xffff) as f32 / 65535.0 * width;
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                // Bias vertical distribution toward the bottom of the fade
                let u = (seed & 0xffff) as f32 / 65535.0;
                let t = u.sqrt();
                let ny = t * height;
                let alpha = 0.036 * t;
                window.paint_quad(PaintQuad {
                    bounds: Bounds::new(
                        point(px(origin_x + nx), px(origin_y + ny)),
                        size(px(1.5), px(1.5)),
                    ),
                    corner_radii: Default::default(),
                    background: hsla(0.0, 0.0, 1.0, alpha).into(),
                    border_widths: Default::default(),
                    border_color: gpui::transparent_black(),
                    border_style: Default::default(),
                });
            }
        },
    )
    .absolute()
    .left_0()
    .right_0()
    .bottom_0()
    .h(px(44.0))
}

pub fn pill_bg(color: Rgba) -> Rgba {
    Rgba {
        r: color.r,
        g: color.g,
        b: color.b,
        a: 0.14,
    }
}
