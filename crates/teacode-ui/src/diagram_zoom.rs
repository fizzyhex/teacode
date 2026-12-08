//! The maths behind zooming a mermaid diagram (app/rich_code.rs).
//! Mirrors the PWA's packages/pwa/src/lib/diagramZoom.ts: keep them in step.
//!
//! A diagram sits in a frame. At "fit" (zoom 1) it is drawn at its natural size,
//! shrunk to the frame's width and to a sensible height, never stretched. Zoom is
//! relative to that fit, so 100% always means "fits". A view's `x` and `y` say
//! how far the diagram's centre sits from the frame's centre, in pixels.

pub const MIN_ZOOM: f32 = 0.25;
pub const MAX_ZOOM: f32 = 4.0;
/// One + or - press.
pub const ZOOM_STEP: f32 = 1.25;
/// Where a double-click goes from fit.
pub const DOUBLE_ZOOM: f32 = 2.0;
/// Room around the diagram inside its frame, per side.
pub const FRAME_PAD: f32 = 14.0;
/// The tallest a diagram is drawn at fit (the frame adds its padding).
pub const FIT_MAX_HEIGHT: f32 = 400.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct View {
    pub zoom: f32,
    pub x: f32,
    pub y: f32,
}

pub const FIT: View = View { zoom: 1.0, x: 0.0, y: 0.0 };

impl Default for View {
    fn default() -> Self {
        FIT
    }
}

impl View {
    pub fn is_fit(&self) -> bool {
        *self == FIT
    }
}

/// How the diagram sits in its frame at fit.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Layout {
    /// The diagram's size at fit.
    pub width: f32,
    pub height: f32,
    /// The frame's size.
    pub frame_width: f32,
    pub frame_height: f32,
}

pub fn clamp_zoom(zoom: f32) -> f32 {
    if !zoom.is_finite() {
        return 1.0;
    }
    zoom.clamp(MIN_ZOOM, MAX_ZOOM)
}

/// Near enough to fit that it should read (and behave) as exactly fit.
fn snap_to_fit(zoom: f32) -> f32 {
    if (zoom - 1.0).abs() < 0.02 {
        1.0
    } else {
        zoom
    }
}

/// One step in (+1) or out (-1) from `zoom`, clamped to the allowed range.
pub fn step_zoom(zoom: f32, dir: i32) -> f32 {
    snap_to_fit(clamp_zoom(zoom * ZOOM_STEP.powi(dir.signum())))
}

/// The factor a scroll of `delta_y` pixels asks for, positive meaning scrolling
/// down (zoom out), as in the browser: a mouse notch (100px) is one step, a
/// trackpad's finer motion is finer.
pub fn wheel_factor(delta_y: f32) -> f32 {
    ZOOM_STEP.powf(-(delta_y / 100.0).clamp(-1.5, 1.5))
}

/// The 25%..400% label.
pub fn percent(zoom: f32) -> u32 {
    (zoom * 100.0).round().max(0.0) as u32
}

/// The scale (of the natural size) that fits a diagram in a frame `frame_width` wide.
pub fn fit_scale(width: f32, height: f32, frame_width: f32) -> f32 {
    if !(width > 0.0) || !(height > 0.0) {
        return 1.0;
    }
    let room = (frame_width - 2.0 * FRAME_PAD).max(1.0);
    (room / width).min(FIT_MAX_HEIGHT / height).min(1.0)
}

pub fn layout_for(width: f32, height: f32, frame_width: f32) -> Layout {
    let s = fit_scale(width, height, frame_width);
    let (w, h) = (width * s, height * s);
    Layout { width: w, height: h, frame_width, frame_height: (h + 2.0 * FRAME_PAD).ceil() }
}

/// How far the diagram's centre may sit from the frame's centre, on one axis.
fn reach(shown: f32, frame: f32) -> f32 {
    ((shown + 2.0 * FRAME_PAD - frame) / 2.0).max(0.0)
}

fn clamp_axis(offset: f32, shown: f32, frame: f32) -> f32 {
    let r = reach(shown, frame);
    offset.clamp(-r, r)
}

/// Keeps `view` inside what can be seen: a diagram smaller than its frame stays centred.
pub fn clamp_view(view: View, layout: &Layout) -> View {
    let zoom = clamp_zoom(view.zoom);
    View {
        zoom,
        x: clamp_axis(view.x, layout.width * zoom, layout.frame_width),
        y: clamp_axis(view.y, layout.height * zoom, layout.frame_height),
    }
}

/// Whether the diagram overflows its frame, so a drag can pan it.
pub fn can_pan(view: View, layout: &Layout) -> bool {
    reach(layout.width * view.zoom, layout.frame_width) > 0.5 || reach(layout.height * view.zoom, layout.frame_height) > 0.5
}

/// `view` at `zoom`, with the point under (px, py) staying put. The point is in
/// pixels from the frame's centre.
pub fn zoom_about(view: View, zoom: f32, px: f32, py: f32, layout: &Layout) -> View {
    let next = snap_to_fit(clamp_zoom(zoom));
    let k = next / view.zoom;
    clamp_view(View { zoom: next, x: px - (px - view.x) * k, y: py - (py - view.y) * k }, layout)
}

/// The view a double-click at (px, py) goes to: 200% from fit, and back to fit from anywhere else.
pub fn toggle_zoom(view: View, px: f32, py: f32, layout: &Layout) -> View {
    if view.zoom == 1.0 {
        zoom_about(view, DOUBLE_ZOOM, px, py, layout)
    } else {
        FIT
    }
}

/// Longest side, in pixels, of a re-rasterised diagram.
const MAX_RASTER_PX: f32 = 8192.0;
/// The most pixels a re-rasterised diagram may have (4 bytes each in memory).
const MAX_RASTER_AREA: f32 = 24_000_000.0;
/// Re-rasterising happens in steps of this, so a slow zoom does not redo it every frame.
const RASTER_STEP: f32 = 512.0;

/// The longest side to re-rasterise a diagram at so it stays sharp when it is
/// shown `needed_px` device pixels long, or None when the `have_px` it already
/// has is enough. `aspect` is its long side over its short.
pub fn raster_target(needed_px: f32, have_px: u32, aspect: f32) -> Option<u32> {
    let cap = MAX_RASTER_PX.min((MAX_RASTER_AREA * aspect.max(1.0)).sqrt());
    let want = ((needed_px / RASTER_STEP).ceil() * RASTER_STEP).min(cap).floor();
    (want > have_px as f32 + 0.5).then_some(want as u32)
}

/// Moves the view by (dx, dy) pixels, within bounds.
pub fn pan_by(view: View, dx: f32, dy: f32, layout: &Layout) -> View {
    clamp_view(View { zoom: view.zoom, x: view.x + dx, y: view.y + dy }, layout)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wide() -> Layout {
        // A 400x200 diagram in a 500px frame: it fits at its own size.
        layout_for(400.0, 200.0, 500.0)
    }

    fn near(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-3
    }

    #[test]
    fn zoom_clamps_to_25_to_400_percent() {
        assert_eq!(clamp_zoom(0.01), MIN_ZOOM);
        assert_eq!(clamp_zoom(40.0), MAX_ZOOM);
        assert_eq!(clamp_zoom(1.7), 1.7);
        assert_eq!(clamp_zoom(f32::NAN), 1.0);
    }

    #[test]
    fn steps_are_one_and_a_quarter_and_stop_at_the_ends() {
        assert!(near(step_zoom(1.0, 1), 1.25));
        assert!(near(step_zoom(1.0, -1), 0.8));
        assert_eq!(step_zoom(MAX_ZOOM, 1), MAX_ZOOM);
        assert_eq!(step_zoom(MIN_ZOOM, -1), MIN_ZOOM);
        let mut z = 1.0;
        for _ in 0..20 {
            z = step_zoom(z, 1);
        }
        assert_eq!(z, MAX_ZOOM);
        for _ in 0..20 {
            z = step_zoom(z, -1);
        }
        assert_eq!(z, MIN_ZOOM);
    }

    #[test]
    fn stepping_out_and_back_lands_on_exactly_fit() {
        assert_eq!(step_zoom(step_zoom(1.0, 1), -1), 1.0);
        assert_eq!(step_zoom(step_zoom(step_zoom(step_zoom(1.0, 1), 1), -1), -1), 1.0);
        assert_ne!(step_zoom(step_zoom(step_zoom(1.0, -1), -1), 1), 1.0);
    }

    #[test]
    fn a_mouse_notch_is_one_step_and_a_pinch_is_finer() {
        assert!(near(wheel_factor(-100.0), 1.25));
        assert!(near(wheel_factor(100.0), 0.8));
        assert!(wheel_factor(-3.0) > 1.0 && wheel_factor(-3.0) < 1.01);
        assert!(near(wheel_factor(-100000.0), 1.25f32.powf(1.5)));
    }

    #[test]
    fn percent_reads_whole_numbers() {
        assert_eq!(percent(1.0), 100);
        assert_eq!(percent(1.5625), 156);
        assert_eq!(percent(0.25), 25);
    }

    #[test]
    fn a_diagram_that_fits_is_not_stretched() {
        let l = wide();
        assert_eq!((l.width, l.height), (400.0, 200.0));
        assert_eq!(l.frame_height, 200.0 + 2.0 * FRAME_PAD);
    }

    #[test]
    fn a_wide_diagram_shrinks_to_the_frame_and_a_tall_one_to_the_height_cap() {
        let l = layout_for(1000.0, 500.0, 500.0);
        assert!(near(l.width, 500.0 - 2.0 * FRAME_PAD));
        assert!(near(l.height / l.width, 0.5));
        let t = layout_for(300.0, 1600.0, 800.0);
        assert!(near(t.height, FIT_MAX_HEIGHT));
        assert_eq!(t.frame_height, FIT_MAX_HEIGHT + 2.0 * FRAME_PAD);
        assert!(layout_for(300.0, 100.0, 0.0).width > 0.0);
    }

    #[test]
    fn zooming_about_a_point_keeps_it_under_the_cursor() {
        let l = wide();
        let view = View { zoom: 1.5, x: 20.0, y: -10.0 };
        let (px, py) = (60.0, 25.0);
        let next = zoom_about(view, 2.5, px, py, &l);
        assert!(near((px - view.x) / view.zoom, (px - next.x) / next.zoom));
        assert!(near((py - view.y) / view.zoom, (py - next.y) / next.zoom));
    }

    #[test]
    fn zooming_about_the_centre_only_scales() {
        assert_eq!(zoom_about(FIT, 2.0, 0.0, 0.0, &wide()), View { zoom: 2.0, x: 0.0, y: 0.0 });
    }

    #[test]
    fn zooming_in_off_centre_pulls_that_point_toward_the_cursor() {
        let next = zoom_about(FIT, 2.0, 150.0, 60.0, &wide());
        assert_eq!(next, View { zoom: 2.0, x: -150.0, y: -60.0 });
    }

    #[test]
    fn zoom_never_leaves_its_range_and_fit_snaps_back_to_centre() {
        let l = wide();
        assert_eq!(zoom_about(FIT, 99.0, 10.0, 10.0, &l).zoom, MAX_ZOOM);
        assert_eq!(zoom_about(FIT, 0.001, 10.0, 10.0, &l).zoom, MIN_ZOOM);
        assert_eq!(zoom_about(View { zoom: 2.0, x: -150.0, y: -60.0 }, 1.0, 150.0, 60.0, &l), FIT);
    }

    #[test]
    fn rasters_are_redone_in_steps_and_only_when_more_pixels_are_needed() {
        assert_eq!(raster_target(900.0, 800, 2.0), Some(1024));
        assert_eq!(raster_target(1000.0, 1024, 2.0), None);
        assert_eq!(raster_target(1100.0, 1024, 2.0), Some(1536));
        assert_eq!(raster_target(300.0, 800, 2.0), None);
    }

    #[test]
    fn rasters_stay_within_the_size_and_memory_caps() {
        assert_eq!(raster_target(50_000.0, 1024, 1.0), Some(4898));
        assert_eq!(raster_target(50_000.0, 1024, 4.0), Some(8192));
        assert_eq!(raster_target(50_000.0, 8192, 8.0), None);
    }

    #[test]
    fn a_diagram_that_fits_cannot_be_panned() {
        let l = wide();
        assert!(!can_pan(FIT, &l));
        assert_eq!(pan_by(FIT, 50.0, 50.0, &l), FIT);
    }

    #[test]
    fn zoomed_in_it_pans_up_to_its_edges_plus_the_padding() {
        let l = wide();
        let z = View { zoom: 2.0, x: 0.0, y: 0.0 };
        assert!(can_pan(z, &l));
        let far = pan_by(z, 9999.0, -9999.0, &l);
        // 800 shown + 28 padding - 500 frame, half of it each way.
        assert_eq!(far.x, 164.0);
        assert_eq!(far.y, -(400.0 + 2.0 * FRAME_PAD - l.frame_height) / 2.0);
    }

    #[test]
    fn zooming_out_re_centres_a_diagram_that_now_fits() {
        let v = clamp_view(View { zoom: 0.5, x: 200.0, y: 90.0 }, &wide());
        assert_eq!(v, View { zoom: 0.5, x: 0.0, y: 0.0 });
    }

    #[test]
    fn double_click_goes_to_200_percent_about_the_point_and_back() {
        let l = wide();
        let up = toggle_zoom(FIT, 40.0, 10.0, &l);
        assert_eq!((up.zoom, up.x), (2.0, -40.0));
        assert_eq!(toggle_zoom(up, 0.0, 0.0, &l), FIT);
        assert_eq!(toggle_zoom(View { zoom: 3.0, x: 10.0, y: 5.0 }, 0.0, 0.0, &l), FIT);
        assert_eq!(toggle_zoom(View { zoom: 0.5, x: 0.0, y: 0.0 }, 0.0, 0.0, &l), FIT);
    }
}
