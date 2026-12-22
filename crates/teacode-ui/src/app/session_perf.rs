//! The model profile's Performance section: how one model has run in the open
//! session. A collapsible header (its open state is remembered across runs),
//! a bar per turn of decode speed, and a few rows that only appear when they
//! have something to say. Mirrors `packages/pwa/src/lib/session-perf.ts` and
//! `components/ModelPerf.tsx` (keep them in step).

use std::sync::atomic::{AtomicU8, Ordering};

use super::*;
use crate::protocol::{ContextUsage, TurnInfo, TurnPerf, UsageLimit};

/// Most bars the chart draws; past it, turns share bars.
pub(super) const MAX_BARS: usize = 60;
const CHART_H: f32 = 44.0;
const OPEN_FILE: &str = "model-profile.json";

#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct PerfSummary {
    pub turns: usize,
    pub tool_calls: u64,
    pub failed_turns: usize,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    /// Some turns' tokens weren't fully recorded, so the counts are "at least".
    pub tokens_partial: bool,
    /// Decode tok/s per turn, oldest first; None where a turn has no figure.
    pub series: Vec<Option<f64>>,
    pub current: Option<f64>,
    pub median: Option<f64>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    /// All speeds are the server's own figures.
    pub server_reported: bool,
    pub ttft_median_ms: Option<f64>,
    pub prefill_median_tps: Option<f64>,
    pub avg_turn_ms: Option<f64>,
    /// Prompt-cache share of input tokens, 0..1, when any came from the cache.
    pub cache_share: Option<f64>,
    /// Drafted tokens the model kept, 0..1.
    pub draft_rate: Option<f64>,
    pub cost_usd: Option<f64>,
}

/// Codex turns from before whole turns were counted recorded only their last
/// call, so their tokens, and speeds worked out from them, say nothing.
fn undercounted(key: &str, p: &TurnPerf) -> bool {
    let provider = key.split('/').next().unwrap_or_default();
    provider.rsplit(':').next() == Some("codex") && !p.whole_turn
}

/// The summary for `provider/model`'s finished main-session turns; None without any.
pub(super) fn session_perf(turns: &[TurnInfo], key: &str) -> Option<PerfSummary> {
    let mine: Vec<&TurnInfo> =
        turns.iter().filter(|t| t.subagent_id.is_none() && t.model.as_deref() == Some(key) && t.finished_at.is_some()).collect();
    if mine.is_empty() {
        return None;
    }
    let mut s = PerfSummary { turns: mine.len(), ..Default::default() };
    let (mut ttfts, mut prefills, mut durations) = (Vec::new(), Vec::new(), Vec::new());
    let (mut draft, mut accepted, mut cost, mut server, mut speeds) = (0.0, 0.0, 0.0, 0usize, 0usize);
    for t in mine {
        if t.error.is_some() {
            s.failed_turns += 1;
        }
        if let Some(d) = t.duration_ms.filter(|d| *d > 0) {
            durations.push(d as f64);
        }
        let skip = t.perf.as_ref().is_some_and(|p| undercounted(key, p));
        let tps = t.perf.as_ref().filter(|_| !skip).and_then(|p| p.decode_tps).filter(|v| *v > 0.0);
        s.series.push(tps);
        let Some(p) = &t.perf else { continue };
        s.tool_calls += p.tool_calls as u64;
        if skip {
            s.tokens_partial = true;
        } else {
            s.input_tokens += p.input_tokens as u64;
            s.output_tokens += p.output_tokens as u64;
            s.cache_read_tokens += p.cache_read_tokens as u64;
            s.cache_write_tokens += p.cache_write_tokens as u64;
        }
        if tps.is_some() {
            speeds += 1;
            if p.decode_source.as_deref() == Some("server") {
                server += 1;
            }
        }
        if let Some(v) = p.ttft_ms {
            ttfts.push(v);
        }
        if let Some(v) = p.prefill_tps.filter(|v| !skip && *v > 0.0) {
            prefills.push(v);
        }
        if let Some(d) = p.draft_tokens.filter(|d| *d > 0.0) {
            draft += d;
            accepted += p.draft_accepted.unwrap_or(0.0);
        }
        if let Some(c) = p.cost_usd.filter(|c| *c > 0.0) {
            cost += c;
        }
    }
    let values: Vec<f64> = s.series.iter().flatten().copied().collect();
    if let Some(&last) = values.last() {
        s.current = Some(last);
        s.median = Some(median(&values));
        s.min = values.iter().copied().reduce(f64::min);
        s.max = values.iter().copied().reduce(f64::max);
        s.server_reported = server == speeds;
    }
    if !ttfts.is_empty() {
        s.ttft_median_ms = Some(median(&ttfts));
    }
    if !prefills.is_empty() {
        s.prefill_median_tps = Some(median(&prefills));
    }
    if !durations.is_empty() {
        s.avg_turn_ms = Some(durations.iter().sum::<f64>() / durations.len() as f64);
    }
    let prompt_in = s.input_tokens + s.cache_read_tokens + s.cache_write_tokens;
    if s.cache_read_tokens > 0 && prompt_in > 0 {
        s.cache_share = Some(s.cache_read_tokens as f64 / prompt_in as f64);
    }
    if draft > 0.0 {
        s.draft_rate = Some(accepted / draft);
    }
    if cost > 0.0 {
        s.cost_usd = Some(cost);
    }
    Some(s)
}

pub(super) fn median(values: &[f64]) -> f64 {
    let mut v = values.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let mid = v.len() / 2;
    if v.len() % 2 == 1 { v[mid] } else { (v[mid - 1] + v[mid]) / 2.0 }
}

/// At most `max` bars: consecutive turns share a bar (their mean), oldest
/// first. A bar whose turns all lack a figure stays a gap (None).
pub(super) fn downsample(series: &[Option<f64>], max: usize) -> Vec<Option<f64>> {
    if series.len() <= max || max == 0 {
        return series.to_vec();
    }
    (0..max)
        .map(|b| {
            let from = b * series.len() / max;
            let to = (b + 1) * series.len() / max;
            let vals: Vec<f64> = series[from..to].iter().flatten().copied().collect();
            (!vals.is_empty()).then(|| vals.iter().sum::<f64>() / vals.len() as f64)
        })
        .collect()
}

/// The chart's y-range: `lo` is the speed at the floor (0 when the scale
/// starts at zero), `hi` the speed at the ceiling.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct ChartScale {
    pub lo: f64,
    pub hi: f64,
}

impl ChartScale {
    /// Where `v` sits, 0 (floor) to 1 (ceiling).
    pub fn fraction(&self, v: f64) -> f64 {
        ((v - self.lo) / (self.hi - self.lo)).clamp(0.0, 1.0)
    }
}

/// Zooms to the bars' min-max (plus the median) so a 250-320 tok/s swing is
/// readable, with headroom above and a floor below the lowest bar so it never
/// shrinks to nothing. When the values barely differ (all equal, a single turn,
/// under 2% spread) zooming would only magnify noise, so the scale starts at
/// zero. Mirrors `chartScale` in session-perf.ts.
pub(super) fn chart_scale(bars: &[Option<f64>], median: Option<f64>) -> ChartScale {
    let vals: Vec<f64> = bars.iter().flatten().copied().chain(median).collect();
    if vals.is_empty() {
        return ChartScale { lo: 0.0, hi: 1.0 };
    }
    let min = vals.iter().copied().fold(f64::INFINITY, f64::min);
    let max = vals.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    if max <= 0.0 {
        return ChartScale { lo: 0.0, hi: 1.0 };
    }
    let span = max - min;
    if span <= max * 0.02 {
        return ChartScale { lo: 0.0, hi: max * 1.08 };
    }
    ChartScale { lo: (min - span * 0.25).max(0.0), hi: max + span * 0.08 }
}

/// The section's one-line summary beside its title.
pub(super) fn perf_headline(s: &PerfSummary) -> String {
    let turns = if s.turns == 1 { "1 turn".to_string() } else { format!("{} turns", s.turns) };
    match s.current {
        Some(v) => format!("{} tok/s · {turns}", format_tps(v)),
        None => turns,
    }
}

fn group_thousands(n: u64) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

pub(super) fn format_tps(v: f64) -> String {
    if v < 10.0 { fixed1(v) } else { group_thousands(v.round() as u64) }
}

/// One decimal, halves rounded up as the PWA's toFixed does for these values.
fn fixed1(v: f64) -> String {
    format!("{:.1}", (v * 10.0).round() / 10.0)
}

fn trim1(v: f64) -> String {
    let s = fixed1(v);
    s.strip_suffix(".0").map(str::to_string).unwrap_or(s)
}

pub(super) fn format_count(n: u64) -> String {
    if n >= 1_000_000 {
        format!("{}M", trim1(n as f64 / 1_000_000.0))
    } else if n >= 10_000 {
        format!("{}k", n / 1000)
    } else if n >= 1_000 {
        format!("{}k", trim1(n as f64 / 1000.0))
    } else {
        n.to_string()
    }
}

pub(super) fn format_ms(ms: f64) -> String {
    if ms < 1000.0 {
        return format!("{} ms", ms.round() as u64);
    }
    let s = ms / 1000.0;
    if s < 60.0 {
        return if s < 10.0 { format!("{} s", fixed1(s)) } else { format!("{} s", s.round() as u64) };
    }
    let m = (s / 60.0).floor();
    let rest = (s - m * 60.0).round() as u64;
    if rest > 0 { format!("{}m {rest}s", m as u64) } else { format!("{}m", m as u64) }
}

pub(super) fn format_usd(v: f64) -> String {
    if v < 0.01 {
        "< $0.01".into()
    } else if v < 100.0 {
        format!("${v:.2}")
    } else {
        format!("${}", group_thousands(v.round() as u64))
    }
}

pub(super) fn format_percent(v: f64) -> String {
    format!("{}%", (v * 100.0).round() as i64)
}

/// "18k of 32k · compacts at 24k", when the usage is this model's.
pub(super) fn context_line(usage: Option<&ContextUsage>, key: &str) -> Option<String> {
    let u = usage.filter(|u| u.model.as_deref() == Some(key) && u.context_window > 0)?;
    let used = format!("{} of {}", format_count(u.used_tokens), format_count(u.context_window));
    Some(match u.auto_compact_at.filter(|a| *a > 0) {
        Some(at) => format!("{used} · compacts at {}", format_count(at)),
        None => used,
    })
}

/// A provider's reported limit, e.g. "5-hour · 42% left".
pub(super) fn limit_line(limits: Option<&[UsageLimit]>) -> Option<String> {
    let l = limits?.iter().find(|l| l.remaining_percent.is_some() || (l.used.is_some() && l.limit.is_some_and(|x| x > 0.0)))?;
    let left = match (l.remaining_percent, l.used, l.limit) {
        (Some(p), _, _) => p,
        (None, Some(u), Some(lim)) if lim > 0.0 => (100.0 - u / lim * 100.0).max(0.0),
        _ => return None,
    };
    Some(format!("{} · {}% left", l.label, left.round() as i64))
}

/// Remembered open/closed state: 0 not read yet, 1 closed, 2 open.
static OPEN: AtomicU8 = AtomicU8::new(0);

/// The saved state's open flag; collapsed unless the user opened it.
fn perf_open_from(saved: Option<&Value>) -> bool {
    saved.and_then(|v| v.get("performanceOpen")).and_then(Value::as_bool).unwrap_or(false)
}

pub(super) fn perf_open() -> bool {
    match OPEN.load(Ordering::Relaxed) {
        0 => {
            let saved = crate::util::ui_state_file(OPEN_FILE).and_then(|p| std::fs::read_to_string(p).ok()).and_then(|s| serde_json::from_str::<Value>(&s).ok());
            let open = perf_open_from(saved.as_ref());
            OPEN.store(if open { 2 } else { 1 }, Ordering::Relaxed);
            open
        }
        v => v == 2,
    }
}

fn set_perf_open(open: bool) {
    OPEN.store(if open { 2 } else { 1 }, Ordering::Relaxed);
    if let Some(path) = crate::util::ui_state_file(OPEN_FILE) {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(path, json!({ "performanceOpen": open }).to_string());
    }
}

impl TeaCodeApp {
    /// The Performance section for the profile card's model, or None when it has no turns here.
    pub(super) fn render_perf_section(&self, provider: &str, model: &str, limits: Option<&[UsageLimit]>, width: f32, cx: &mut Context<Self>) -> Option<AnyElement> {
        let detail = self.active_detail()?;
        let key = format!("{provider}/{model}");
        let s = session_perf(&detail.turns, &key)?;
        let open = perf_open();

        let head = div()
            .id("profile-perf-head")
            .flex()
            .items_center()
            .gap(px(7.))
            .h(px(scale::CONTROL))
            .mx(px(-6.))
            .px(px(6.))
            .rounded(px(scale::RADIUS))
            .cursor_pointer()
            .hover(|d| d.bg(colors::BG_HOVER()))
            .on_click(cx.listener(|_this, _ev, _w, cx| {
                set_perf_open(!perf_open());
                cx.stop_propagation();
                cx.notify();
            }))
            .child(icon(Icon::Gauge, 13.0, colors::ACCENT_LEAF()))
            .child(div().text_size(px(12.)).font_weight(FontWeight::SEMIBOLD).text_color(colors::TEXT_PRIMARY()).child("Performance"))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .justify_end()
                    .child(div().truncate().font_family(MONO_FONT).text_size(px(11.)).text_color(colors::TEXT_MUTED()).child(perf_headline(&s))),
            )
            .child(icon(if open { Icon::CaretUp } else { Icon::CaretDown }, 11.0, colors::TEXT_MUTED()));

        let mut section = div().mt(px(1.)).pt(px(6.)).border_t_1().border_color(colors::BORDER_SUBTLE()).flex().flex_col().child(head);
        if !open {
            return Some(section.into_any_element());
        }

        let label = |t: &'static str| div().w(px(76.)).flex_shrink_0().text_size(px(11.)).text_color(colors::TEXT_MUTED()).child(t);
        let row = |t: &'static str, v: String| {
            div()
                .flex()
                .items_baseline()
                .gap(px(8.))
                .min_w_0()
                .child(label(t))
                .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(colors::TEXT_SECONDARY()).child(v))
                .into_any_element()
        };

        let mut body = div().pt(px(8.)).flex().flex_col().gap(px(10.));
        if let Some(current) = s.current {
            body = body.child(self.perf_graph(&s, current, width));
        }
        let mut rows: Vec<AnyElement> = Vec::new();
        // The header already counts turns: the rows carry what it doesn't.
        if s.tool_calls > 0 {
            rows.push(row("Tool calls", s.tool_calls.to_string()));
        }
        if s.failed_turns > 0 {
            rows.push(row("Failed", if s.failed_turns == 1 { "1 turn".into() } else { format!("{} turns", s.failed_turns) }));
        }
        if let Some(v) = s.ttft_median_ms {
            rows.push(row("First token", format!("{} median", format_ms(v))));
        }
        if let Some(v) = s.prefill_median_tps {
            rows.push(row("Prefill", format!("{} tok/s", format_tps(v))));
        }
        if let Some(v) = s.draft_rate {
            rows.push(row("Drafts", format!("{} accepted", format_percent(v))));
        }
        if s.input_tokens + s.output_tokens + s.cache_read_tokens > 0 {
            let mut t = vec![
                format!("{} in", format_count(s.input_tokens + s.cache_read_tokens + s.cache_write_tokens)),
                format!("{} out", format_count(s.output_tokens)),
            ];
            if let Some(c) = s.cache_share {
                t.push(format!("{} cached", format_percent(c)));
            }
            rows.push(row("Tokens", format!("{}{}", if s.tokens_partial { "at least " } else { "" }, t.join(" · "))));
        }
        if let Some(c) = context_line(self.context_ui.usage.get(&detail.id), &key) {
            rows.push(row("Context", c));
        }
        if let Some(v) = s.avg_turn_ms {
            rows.push(row("Avg turn", format_ms(v)));
        }
        if let Some(v) = s.cost_usd {
            rows.push(row("Cost", format_usd(v)));
        }
        if let Some(l) = limit_line(limits) {
            rows.push(row("Limit", l));
        }
        body = body.child(div().flex().flex_col().gap(px(7.)).children(rows));
        section = section.child(body);
        Some(section.into_any_element())
    }

    /// The speed line and its bars: one per turn (or per few, past MAX_BARS),
    /// newest in the accent, over a faint median line.
    fn perf_graph(&self, s: &PerfSummary, current: f64, width: f32) -> AnyElement {
        let inner = (width - 22.0).max(40.0);
        let bars = downsample(&s.series, MAX_BARS);
        let n = bars.len().max(1);
        let scale = chart_scale(&bars, s.median);
        let slot = (inner / n as f32).min(14.0);
        let gap = if slot >= 6.0 { 2.0 } else { 1.0 };
        let w = (slot - gap).max(1.0);
        let last = bars.iter().rposition(Option::is_some);
        let height = |v: f64| (scale.fraction(v) as f32 * CHART_H).max(2.0);

        let mut chart = div().relative().w_full().h(px(CHART_H)).flex().items_end();
        if let (Some(m), true) = (s.median, n > 1) {
            chart = chart.child(div().absolute().left_0().right_0().bottom(px(height(m))).h(px(1.)).bg(tint(colors::TEXT_SECONDARY(), 0.22)));
        }
        for (i, v) in bars.iter().enumerate() {
            let bar = match v {
                Some(v) => {
                    let now = Some(i) == last;
                    div()
                        .w(px(w))
                        .h(px(height(*v)))
                        .rounded_t(px((w / 2.0).min(1.5)))
                        .bg(if now { colors::ACCENT_LEAF() } else { tint(colors::TEXT_MUTED(), 0.55) })
                }
                None => div().w(px(w)).h(px(1.5)).bg(colors::BORDER_STRONG()),
            };
            chart = chart.child(bar.mr(px(gap)));
        }

        let values = s.series.iter().flatten().count();
        let mut speed = div()
            .flex()
            .items_baseline()
            .gap(px(5.))
            .font_family(MONO_FONT)
            .child(div().text_size(px(17.)).font_weight(FontWeight::SEMIBOLD).text_color(colors::ACCENT_LEAF()).child(format_tps(current)))
            .child(div().text_size(px(11.)).text_color(colors::TEXT_MUTED()).child("tok/s"));
        if let (true, Some(m), Some(lo), Some(hi)) = (values > 1, s.median, s.min, s.max) {
            speed = speed.child(
                div()
                    .ml_auto()
                    .text_size(px(11.))
                    .text_color(colors::TEXT_MUTED())
                    .child(format!("median {} · {}–{}", format_tps(m), format_tps(lo), format_tps(hi))),
            );
        }
        let how = if s.server_reported { "Reported by the server" } else { "Measured from the stream: first token to last" };
        let how = if scale.lo > 0.0 { format!("{how}. Chart scale starts at {} tok/s", format_tps(scale.lo)) } else { how.to_string() };
        div()
            .id("profile-perf-graph")
            .flex()
            .flex_col()
            .gap(px(6.))
            .px(px(10.))
            .pt(px(9.))
            .pb(px(8.))
            .rounded(px(scale::RADIUS_CARD))
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .tooltip(tooltip(how, None))
            .child(speed)
            .child(chart)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const KEY: &str = "strata/qwen";

    fn perf(f: impl FnOnce(&mut TurnPerf)) -> Option<TurnPerf> {
        let mut p = TurnPerf { steps: 1.0, input_tokens: 100.0, output_tokens: 50.0, ..Default::default() };
        f(&mut p);
        Some(p)
    }

    fn turn(i: usize, perf: Option<TurnPerf>) -> TurnInfo {
        let mut t: TurnInfo = serde_json::from_value(json!({
            "id": format!("t{i}"),
            "startedAt": format!("2026-01-01T00:{i:02}:00Z"),
            "finishedAt": format!("2026-01-01T00:{i:02}:30Z"),
            "durationMs": 30000,
            "model": KEY,
        }))
        .unwrap();
        t.perf = perf;
        t
    }

    #[test]
    fn none_without_this_models_finished_turns() {
        assert!(session_perf(&[], KEY).is_none());
        let mut other = turn(1, perf(|_| {}));
        other.model = Some("openai/gpt".into());
        let mut sub = turn(2, perf(|_| {}));
        sub.subagent_id = Some("s1".into());
        let mut open = turn(3, perf(|_| {}));
        open.finished_at = None;
        assert!(session_perf(&[other, sub, open], KEY).is_none());
    }

    #[test]
    fn one_turn_reads_alone() {
        let s = session_perf(&[turn(1, perf(|p| { p.decode_tps = Some(212.4); p.decode_source = Some("server".into()); p.tool_calls = 3.0; }))], KEY).unwrap();
        assert_eq!((s.turns, s.tool_calls, s.current, s.median), (1, 3, Some(212.4), Some(212.4)));
        assert!(s.server_reported);
        assert_eq!(perf_headline(&s), "212 tok/s · 1 turn");
    }

    #[test]
    fn sums_gaps_and_spread_match_the_pwa() {
        let mut failed = turn(4, perf(|p| p.ttft_ms = Some(600.0)));
        failed.error = Some("boom".into());
        let mut other = turn(6, perf(|p| p.decode_tps = Some(9999.0)));
        other.model = Some("other/x".into());
        let turns = vec![
            turn(1, perf(|p| { p.decode_tps = Some(100.0); p.ttft_ms = Some(400.0); p.tool_calls = 2.0; p.cache_read_tokens = 300.0; })),
            turn(2, None),
            turn(3, perf(|p| { p.decode_tps = Some(300.0); p.ttft_ms = Some(200.0); p.prefill_tps = Some(3000.0); p.draft_tokens = Some(100.0); p.draft_accepted = Some(60.0); })),
            failed,
            turn(5, perf(|p| { p.decode_tps = Some(200.0); p.decode_source = Some("client".into()); p.draft_tokens = Some(100.0); p.draft_accepted = Some(80.0); p.cost_usd = Some(0.25); })),
            other,
        ];
        let s = session_perf(&turns, KEY).unwrap();
        assert_eq!(s.turns, 5);
        assert_eq!(s.failed_turns, 1);
        assert_eq!(s.tool_calls, 2);
        assert_eq!(s.series, vec![Some(100.0), None, Some(300.0), None, Some(200.0)]);
        assert_eq!((s.current, s.median, s.min, s.max), (Some(200.0), Some(200.0), Some(100.0), Some(300.0)));
        assert!(!s.server_reported);
        assert_eq!(s.ttft_median_ms, Some(400.0));
        assert_eq!(s.prefill_median_tps, Some(3000.0));
        assert!((s.draft_rate.unwrap() - 0.7).abs() < 1e-9);
        assert_eq!(s.cost_usd, Some(0.25));
        assert_eq!(s.output_tokens, 200);
        assert!((s.cache_share.unwrap() - 300.0 / 700.0).abs() < 1e-9);
        assert_eq!(s.avg_turn_ms, Some(30000.0));
    }

    #[test]
    fn codex_turns_from_before_whole_turns_were_counted_give_no_tokens() {
        const CODEX: &str = "mac:codex/gpt";
        let codex = |i, whole| {
            let mut t = turn(i, perf(|p| { p.whole_turn = whole; p.tool_calls = 2.0; p.decode_tps = Some(40.0); }));
            t.model = Some(CODEX.into());
            t
        };
        let old = session_perf(&[codex(1, false)], CODEX).unwrap();
        assert_eq!((old.turns, old.tool_calls, old.input_tokens, old.output_tokens, old.current), (1, 2, 0, 0, None));
        let mixed = session_perf(&[codex(1, false), codex(2, true)], CODEX).unwrap();
        assert_eq!((mixed.output_tokens, mixed.tokens_partial, mixed.current), (50, true, Some(40.0)));
        assert!(!session_perf(&[codex(2, true)], CODEX).unwrap().tokens_partial);
        assert!(!session_perf(&[turn(1, perf(|_| {}))], KEY).unwrap().tokens_partial);
    }

    #[test]
    fn rows_without_data_stay_out() {
        let s = session_perf(&[turn(1, perf(|_| {})), turn(2, perf(|_| {}))], KEY).unwrap();
        assert!(s.cost_usd.is_none() && s.cache_share.is_none() && s.draft_rate.is_none() && s.current.is_none());
        assert_eq!(perf_headline(&s), "2 turns");
    }

    #[test]
    fn downsampling() {
        assert_eq!(downsample(&[Some(1.0), None, Some(3.0)], 60), vec![Some(1.0), None, Some(3.0)]);
        let series: Vec<Option<f64>> = (1..=200).map(|i| Some(i as f64)).collect();
        let out = downsample(&series, 50);
        assert_eq!(out.len(), 50);
        assert_eq!(out[0], Some(2.5));
        assert_eq!(out[49], Some(198.5));
        assert_eq!(downsample(&[Some(10.0), None, None, None, Some(20.0), None], 3), vec![Some(10.0), None, Some(20.0)]);
        assert_eq!(downsample(&[Some(1.0); 7], 3), vec![Some(1.0); 3]);
    }

    #[test]
    fn chart_zooms_to_the_range() {
        let sc = chart_scale(&[Some(250.0), Some(320.0), Some(280.0), Some(300.0)], Some(290.0));
        assert!((sc.lo - 232.5).abs() < 1e-9 && (sc.hi - 325.6).abs() < 1e-9);
        assert!(sc.fraction(250.0) > 0.15);
        assert!(sc.fraction(320.0) > 0.9 && sc.fraction(320.0) < 1.0);
        // the floor never goes below zero
        let low = chart_scale(&[Some(5.0), Some(100.0)], Some(50.0));
        assert_eq!(low.lo, 0.0);
        assert!(low.fraction(5.0) > 0.0);
    }

    #[test]
    fn chart_starts_at_zero_when_values_barely_differ() {
        for bars in [vec![Some(200.0); 3], vec![Some(212.4)], vec![Some(300.0), Some(303.0)]] {
            let sc = chart_scale(&bars, bars[0]);
            assert_eq!(sc.lo, 0.0);
            assert!(sc.fraction(bars[0].unwrap()) > 0.9);
        }
    }

    #[test]
    fn chart_skips_gaps_and_clamps() {
        assert_eq!(chart_scale(&[None, Some(250.0), None, Some(320.0)], Some(285.0)), chart_scale(&[Some(250.0), Some(320.0)], Some(285.0)));
        assert_eq!(chart_scale(&[None, None], None), ChartScale { lo: 0.0, hi: 1.0 });
        assert_eq!(chart_scale(&[], None), ChartScale { lo: 0.0, hi: 1.0 });
        let sc = chart_scale(&[Some(270.0), Some(280.0)], Some(300.0));
        assert!(sc.fraction(300.0) < 1.0 && sc.fraction(300.0) > 0.9);
        assert_eq!((sc.fraction(1000.0), sc.fraction(-5.0)), (1.0, 0.0));
    }

    #[test]
    fn performance_starts_collapsed_by_default() {
        // No saved state: the section opens closed.
        assert!(!perf_open_from(None));
        assert!(perf_open_from(Some(&json!({ "performanceOpen": true }))));
        assert!(!perf_open_from(Some(&json!({ "performanceOpen": false }))));
        assert!(!perf_open_from(Some(&json!({}))));
    }

    #[test]
    fn formatting_matches_the_pwa() {
        assert_eq!(median(&[3.0, 1.0, 2.0]), 2.0);
        assert_eq!(median(&[4.0, 1.0, 3.0, 2.0]), 2.5);
        assert_eq!(format_tps(7.25), "7.3");
        assert_eq!(format_tps(1234.4), "1,234");
        assert_eq!(format_count(950), "950");
        assert_eq!(format_count(1500), "1.5k");
        assert_eq!(format_count(182_400), "182k");
        assert_eq!(format_count(1_200_000), "1.2M");
        assert_eq!(format_ms(420.0), "420 ms");
        assert_eq!(format_ms(4200.0), "4.2 s");
        assert_eq!(format_ms(42_000.0), "42 s");
        assert_eq!(format_ms(190_000.0), "3m 10s");
        assert_eq!(format_usd(0.004), "< $0.01");
        assert_eq!(format_usd(1.5), "$1.50");
    }

    #[test]
    fn context_and_limit_lines() {
        let usage: ContextUsage = serde_json::from_value(json!({
            "sessionId": "s", "model": KEY, "contextWindow": 32768, "usedTokens": 18000, "autoCompactAt": 24576, "source": "provider"
        }))
        .unwrap();
        assert_eq!(context_line(Some(&usage), KEY).as_deref(), Some("18k of 32k · compacts at 24k"));
        assert_eq!(context_line(Some(&usage), "other/x"), None);
        assert_eq!(context_line(None, KEY), None);
        let limits = vec![UsageLimit { label: "5-hour".into(), used: None, limit: None, remaining_percent: Some(58.0), resets_at: None }];
        assert_eq!(limit_line(Some(&limits)).as_deref(), Some("5-hour · 58% left"));
        let used = vec![UsageLimit { label: "Monthly".into(), used: Some(25.0), limit: Some(100.0), remaining_percent: None, resets_at: None }];
        assert_eq!(limit_line(Some(&used)).as_deref(), Some("Monthly · 75% left"));
        assert_eq!(limit_line(None), None);
    }
}
