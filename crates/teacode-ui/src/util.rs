//! Pure helpers with no GPUI dependency.

use std::time::{SystemTime, UNIX_EPOCH};

use crate::protocol::ModelInfo;

/// Indices into `models` matching `query`, best first: alias prefix, then
/// name/id prefix, then substring anywhere. An empty query keeps model order.
pub fn filter_models(models: &[ModelInfo], query: &str) -> Vec<usize> {
    let q = query.trim().to_lowercase();
    let mut scored: Vec<(u8, usize)> = models
        .iter()
        .enumerate()
        .filter_map(|(i, m)| {
            if q.is_empty() {
                return Some((0, i));
            }
            let alias = m.agent_alias.to_lowercase();
            let name = m.display_name.to_lowercase();
            let id = m.id.to_lowercase();
            let provider = m.provider.to_lowercase();
            let score = if alias.starts_with(&q) {
                0
            } else if name.starts_with(&q) || id.starts_with(&q) {
                1
            } else if name.contains(&q) || id.contains(&q) || alias.contains(&q) || provider.contains(&q) {
                2
            } else {
                return None;
            };
            Some((score, i))
        })
        .collect();
    scored.sort();
    scored.into_iter().map(|(_, i)| i).collect()
}

/// Unique agent aliases in model order.
pub fn unique_aliases(models: &[ModelInfo]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for m in models {
        if !out.iter().any(|a| a.eq_ignore_ascii_case(&m.agent_alias)) {
            out.push(m.agent_alias.clone());
        }
    }
    out
}

pub fn format_tokens(n: u64) -> String {
    if n >= 1_000_000 {
        let v = n as f64 / 1_000_000.0;
        if v.fract() == 0.0 { format!("{}M", v as u64) } else { format!("{v:.1}M") }
    } else if n >= 1_000 {
        format!("{}K", n / 1_000)
    } else {
        n.to_string()
    }
}

/// Parses `YYYY-MM-DDTHH:MM:SS[.fff](Z|±HH:MM)` into unix seconds.
pub fn parse_rfc3339(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 {
        return None;
    }
    let num = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (h, mi, se) = (num(11..13)?, num(14..16)?, num(17..19)?);
    // Days from civil (Howard Hinnant).
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (mo + if mo > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let mut t = days * 86400 + h * 3600 + mi * 60 + se;
    let rest = &s[19..];
    let tz = rest.trim_start_matches(|c: char| c == '.' || c.is_ascii_digit());
    if let Some(sign) = tz.chars().next().filter(|c| *c == '+' || *c == '-') {
        let oh = tz.get(1..3)?.parse::<i64>().ok()?;
        let om = tz.get(4..6).and_then(|m| m.parse::<i64>().ok()).unwrap_or(0);
        let off = oh * 3600 + om * 60;
        t -= if sign == '+' { off } else { -off };
    }
    Some(t)
}

pub fn relative_time(iso: &str) -> String {
    let Some(t) = parse_rfc3339(iso) else { return String::new() };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(t);
    relative_from(now - t)
}

pub fn relative_from(secs: i64) -> String {
    match secs {
        s if s < 45 => "just now".into(),
        s if s < 3600 => format!("{}m ago", (s + 30) / 60),
        s if s < 86_400 => format!("{}h ago", s / 3600),
        s if s < 7 * 86_400 => format!("{}d ago", s / 86_400),
        s => format!("{}w ago", s / (7 * 86_400)),
    }
}

/// Local wall-clock `HH:MM` is not available without a tz database, so
/// message timestamps show UTC `HH:MM`.
pub fn clock_utc(iso: &str) -> String {
    iso.get(11..16).unwrap_or("").to_string()
}

/// Strips ANSI CSI/OSC escape sequences and carriage returns from terminal output.
pub fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\u{1b}' => match it.peek() {
                Some('[') => {
                    it.next();
                    for c in it.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    it.next();
                    while let Some(c) = it.next() {
                        if c == '\u{7}' {
                            break;
                        }
                        if c == '\u{1b}' && it.peek() == Some(&'\\') {
                            it.next();
                            break;
                        }
                    }
                }
                _ => {
                    it.next();
                }
            },
            '\r' => {}
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ReasoningLevel;

    fn m(id: &str, alias: &str, name: &str) -> ModelInfo {
        ModelInfo {
            id: id.into(),
            provider: "p".into(),
            transport: "pi-ai".into(),
            display_name: name.into(),
            agent_alias: alias.into(),
            context_window: 1,
            max_output_tokens: None,
            supports_reasoning: true,
            default_reasoning: ReasoningLevel::Medium,
            supports_prompt_cache: true,
            usage_limits: None,
        }
    }

    #[test]
    fn filters_and_ranks_models() {
        let models = vec![
            m("gpt-6", "GPT", "GPT-6"),
            m("claude-opus", "Claude", "Claude Opus"),
            m("claude-haiku", "Claude", "Claude Haiku"),
        ];
        assert_eq!(filter_models(&models, ""), vec![0, 1, 2]);
        assert_eq!(filter_models(&models, "cl"), vec![1, 2]);
        assert_eq!(filter_models(&models, "haiku"), vec![2]);
        assert_eq!(filter_models(&models, "zzz"), Vec::<usize>::new());
        assert_eq!(unique_aliases(&models), vec!["GPT", "Claude"]);
    }

    #[test]
    fn parses_timestamps_and_formats_relative() {
        assert_eq!(parse_rfc3339("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_rfc3339("2026-12-05T17:01:30.123Z"), Some(1_796_490_090));
        assert_eq!(parse_rfc3339("2026-12-05T18:01:30+01:00"), Some(1_796_490_090));
        assert_eq!(relative_from(10), "just now");
        assert_eq!(relative_from(600), "10m ago");
        assert_eq!(relative_from(7200), "2h ago");
        assert_eq!(format_tokens(1_000_000), "1M");
        assert_eq!(format_tokens(200_000), "200K");
    }

    #[test]
    fn strips_ansi_sequences() {
        assert_eq!(strip_ansi("\u{1b}[31mred\u{1b}[0m\r\n"), "red\n");
        assert_eq!(strip_ansi("\u{1b}]0;title\u{7}ok"), "ok");
    }
}
