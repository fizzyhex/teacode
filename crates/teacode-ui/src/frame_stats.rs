//! Dev-only timing. Set `TEACODE_FRAME_STATS=1` and teacode prints to stderr:
//!
//! * once a second, how long its frames took from the start of the app's
//!   render to the end of its paint (CPU time on the UI thread; not GPU or
//!   present time);
//! * `[startup] <milestone>: <ms>` the first time each startup milestone is
//!   reached, counted from the process's creation;
//! * `[perf] {json}` for each section an automation script marks with
//!   `perf <label>` … `perfend`: frame CPU time and the time between frames.
//!
//! `scripts/perf/ui-bench.ts` drives all three.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use gpui::{canvas, IntoElement, Styled};

struct Section {
    label: String,
    started: Instant,
    frames: Vec<Duration>,
    gaps: Vec<Duration>,
    last: Option<Instant>,
    /// Time inside each `span`, and how often it ran.
    spans: BTreeMap<&'static str, (Duration, u32, Duration)>,
}

/// Times the scope it lives in, for the running section (see `span`).
pub struct Span(Option<(&'static str, Instant)>);

/// Adds the time until the returned guard drops to `name` in the running section. Spans nest:
/// an outer span's time includes its inner ones'. Costs one check when frame stats are off.
#[must_use]
pub fn span(name: &'static str) -> Span {
    Span(enabled().then(|| (name, Instant::now())))
}

impl Drop for Span {
    fn drop(&mut self) {
        let Some((name, started)) = self.0.take() else { return };
        let took = started.elapsed();
        SECTION.with(|s| {
            if let Some(s) = s.borrow_mut().as_mut() {
                let e = s.spans.entry(name).or_default();
                *e = (e.0 + took, e.1 + 1, e.2.max(took));
            }
        });
    }
}

thread_local! {
    static FRAME_START: Cell<Option<Instant>> = const { Cell::new(None) };
    static WINDOW: RefCell<(Instant, Vec<Duration>)> = RefCell::new((Instant::now(), Vec::new()));
    static SECTION: RefCell<Option<Section>> = const { RefCell::new(None) };
    /// Milestones reached once the next frame is painted.
    static NEXT_FRAME: RefCell<Vec<&'static str>> = const { RefCell::new(Vec::new()) };
}

static REACHED: Mutex<Vec<&'static str>> = Mutex::new(Vec::new());

pub fn enabled() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("TEACODE_FRAME_STATS").is_some_and(|v| v != "0"))
}

/// Milliseconds since this process was created (Windows), else since the first call.
fn since_start_ms() -> f64 {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::FILETIME;
        use windows::Win32::System::SystemInformation::GetSystemTimePreciseAsFileTime;
        use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
        let ticks = |t: FILETIME| ((t.dwHighDateTime as u64) << 32) | t.dwLowDateTime as u64;
        let (mut created, mut a, mut b, mut c) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        if unsafe { GetProcessTimes(GetCurrentProcess(), &mut created, &mut a, &mut b, &mut c) }.is_ok() {
            let now = unsafe { GetSystemTimePreciseAsFileTime() };
            return ticks(now).saturating_sub(ticks(created)) as f64 / 10_000.0;
        }
    }
    static FIRST: OnceLock<Instant> = OnceLock::new();
    ms(FIRST.get_or_init(Instant::now).elapsed())
}

/// Prints a startup milestone the first time it is reached.
pub fn milestone(name: &'static str) {
    if !enabled() {
        return;
    }
    let mut reached = REACHED.lock().unwrap_or_else(|e| e.into_inner());
    if !reached.contains(&name) {
        reached.push(name);
        eprintln!("[startup] {name}: {:.1}", since_start_ms());
    }
}

/// A milestone reached when the next frame has been painted: what just changed is on screen.
pub fn milestone_next_frame(name: &'static str) {
    if enabled() {
        NEXT_FRAME.with(|n| n.borrow_mut().push(name));
    }
}

pub fn reached(name: &str) -> bool {
    REACHED.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|r| *r == name)
}

/// Starts a measured section (ending any running one).
pub fn begin_section(label: &str) {
    end_section();
    SECTION.with(|s| {
        *s.borrow_mut() =
            Some(Section { label: label.to_string(), started: Instant::now(), frames: Vec::new(), gaps: Vec::new(), last: None, spans: BTreeMap::new() })
    });
}

/// Ends the measured section and prints its numbers.
pub fn end_section() {
    let Some(mut s) = SECTION.with(|s| s.borrow_mut().take()) else { return };
    let secs = s.started.elapsed().as_secs_f64();
    s.frames.sort();
    s.gaps.sort();
    let at = |v: &[Duration], q: f64| if v.is_empty() { 0.0 } else { ms(v[((v.len() as f64 * q) as usize).min(v.len() - 1)]) };
    let over = |limit: f64| s.frames.iter().filter(|d| ms(**d) > limit).count();
    eprintln!(
        "[perf] {}",
        serde_json::json!({
            "label": s.label,
            "secs": secs,
            "frames": s.frames.len(),
            "fps": s.frames.len() as f64 / secs,
            "cpu": { "p50": at(&s.frames, 0.5), "p95": at(&s.frames, 0.95), "p99": at(&s.frames, 0.99), "max": at(&s.frames, 1.0) },
            "gap": { "p50": at(&s.gaps, 0.5), "p95": at(&s.gaps, 0.95), "p99": at(&s.gaps, 0.99), "max": at(&s.gaps, 1.0) },
            "over4ms": over(4.17),
            "over8ms": over(8.33),
            "over16ms": over(16.67),
            "spans": s.spans.iter().map(|(k, (total, n, max))| (k.to_string(), serde_json::json!({ "ms": ms(*total), "n": n, "max": ms(*max) }))).collect::<serde_json::Map<_, _>>(),
        })
    );
}

/// Marks the start of a frame: call first thing in the root view's render.
pub fn begin_frame() {
    let now = Instant::now();
    FRAME_START.with(|s| s.set(Some(now)));
    SECTION.with(|s| {
        if let Some(s) = s.borrow_mut().as_mut() {
            if let Some(last) = s.last.replace(now) {
                s.gaps.push(now - last);
            }
        }
    });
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

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn record(frame: Duration) {
    milestone("first frame");
    for name in NEXT_FRAME.with(|n| std::mem::take(&mut *n.borrow_mut())) {
        milestone(name);
    }
    SECTION.with(|s| {
        if let Some(s) = s.borrow_mut().as_mut() {
            s.frames.push(frame);
        }
    });
    WINDOW.with(|w| {
        let (since, frames) = &mut *w.borrow_mut();
        frames.push(frame);
        if since.elapsed() < Duration::from_secs(1) {
            return;
        }
        frames.sort();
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
