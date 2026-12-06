//! Dev-only frame timing. Set `TEACODE_FRAME_STATS=1` and teacode prints, once
//! a second, how long its frames took from the start of the app's render to
//! the end of its paint (CPU time on the UI thread; not GPU or present time).

use std::cell::{Cell, RefCell};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use gpui::{canvas, IntoElement, Styled};

thread_local! {
    static FRAME_START: Cell<Option<Instant>> = const { Cell::new(None) };
    static WINDOW: RefCell<(Instant, Vec<Duration>)> = RefCell::new((Instant::now(), Vec::new()));
}

pub fn enabled() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("TEACODE_FRAME_STATS").is_some_and(|v| v != "0"))
}

/// Marks the start of a frame: call first thing in the root view's render.
pub fn begin_frame() {
    FRAME_START.with(|s| s.set(Some(Instant::now())));
}

/// An empty element that ends the frame's timing when painted: make it the
/// root view's last child.
pub fn end_of_frame() -> impl IntoElement {
    canvas(
        |_, _, _| {},
        |_, _, _, _| {
            if let Some(start) = FRAME_START.with(|s| s.take()) {
                record(start.elapsed());
            }
        },
    )
    .size_0()
}

fn record(frame: Duration) {
    WINDOW.with(|w| {
        let (since, frames) = &mut *w.borrow_mut();
        frames.push(frame);
        if since.elapsed() < Duration::from_secs(1) {
            return;
        }
        frames.sort();
        let ms = |d: Duration| d.as_secs_f64() * 1000.0;
        let n = frames.len();
        let avg = frames.iter().map(|d| ms(*d)).sum::<f64>() / n as f64;
        eprintln!(
            "[frames] {n:>4}/s  avg {avg:6.2} ms  p50 {:6.2}  p95 {:6.2}  max {:6.2}",
            ms(frames[n / 2]),
            ms(frames[(n * 95 / 100).min(n - 1)]),
            ms(frames[n - 1]),
        );
        frames.clear();
        *since = Instant::now();
    });
}
