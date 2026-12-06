//! Pure helpers with no GPUI dependency.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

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

// ---------------------------------------------------------------------------
// Working directory helpers, autocomplete, and persisted CWD history
// ---------------------------------------------------------------------------

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

pub fn expand_tilde(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        if let Some(h) = home_dir() {
            return h;
        }
    } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        if let Some(h) = home_dir() {
            return h.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

/// Canonical comparison key for deduplicating working directory paths.
pub fn normalize_cwd_key(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    if cfg!(windows) {
        s = s.replace('/', "\\");
    }
    while s.len() > 1 && (s.ends_with('/') || s.ends_with('\\')) {
        // Keep drive roots like "C:\"
        if s.len() == 3 && s.as_bytes()[1] == b':' {
            break;
        }
        s.pop();
    }
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

/// Short display label for a working directory (e.g. `E:\Dev\GitHub\teacode` -> `teacode`).
pub fn cwd_folder_label(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "~" {
        return "~".to_string();
    }
    if let Some(h) = home_dir() {
        if normalize_cwd_key(trimmed) == normalize_cwd_key(&h.to_string_lossy()) {
            return "~".to_string();
        }
    }
    let mut cleaned = trimmed.to_string();
    while cleaned.len() > 1 && (cleaned.ends_with('/') || cleaned.ends_with('\\')) {
        if cleaned.len() == 3 && cleaned.as_bytes()[1] == b':' {
            break;
        }
        cleaned.pop();
    }
    if cleaned == "/" || (cleaned.len() == 3 && cleaned.as_bytes()[1] == b':') {
        return cleaned;
    }
    cleaned
        .rsplit(|c| c == '/' || c == '\\')
        .find(|seg| !seg.is_empty())
        .unwrap_or(&cleaned)
        .to_string()
}

/// Lists matching subdirectories on disk for path autocomplete.
pub fn complete_directories(query: &str, limit: usize) -> Vec<String> {
    let trimmed = query.trim();
    if trimmed.is_empty() || limit == 0 {
        return Vec::new();
    }

    let expanded = expand_tilde(trimmed);
    let expanded_str = expanded.to_string_lossy();
    let ends_with_sep = trimmed.ends_with('/') || trimmed.ends_with('\\') || trimmed == "~";

    let (parent, prefix) = if ends_with_sep {
        (expanded.clone(), String::new())
    } else if let Some(pos) = expanded_str.rfind(|c| c == '/' || c == '\\') {
        let dir_part = if pos == 0 {
            &expanded_str[..1]
        } else if pos == 2 && expanded_str.as_bytes().get(1) == Some(&b':') {
            &expanded_str[..3]
        } else {
            &expanded_str[..pos]
        };
        (PathBuf::from(dir_part), expanded_str[pos + 1..].to_string())
    } else {
        return Vec::new();
    };

    let Ok(entries) = std::fs::read_dir(&parent) else {
        return Vec::new();
    };

    let prefix_lower = prefix.to_lowercase();
    let show_hidden = prefix.starts_with('.');
    let mut matches: Vec<(String, PathBuf)> = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        let is_dir = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) || path.is_dir();
        if !is_dir {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        if !prefix_lower.is_empty() && !name.to_lowercase().starts_with(&prefix_lower) {
            continue;
        }
        matches.push((name.to_lowercase(), path));
    }

    matches.sort_by(|a, b| a.0.cmp(&b.0));
    matches
        .into_iter()
        .take(limit)
        .map(|(_, p)| p.to_string_lossy().to_string())
        .collect()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CwdHistory {
    #[serde(default)]
    pub recent: Vec<String>,
    #[serde(default)]
    pub dismissed: Vec<String>,
}

impl CwdHistory {
    pub fn storage_path() -> Option<PathBuf> {
        let chat_root = std::env::var_os("TEACODE_CHAT_DIR")
            .map(PathBuf::from)
            .or_else(|| home_dir().map(|h| h.join(".chat")))?;
        Some(chat_root.join("cwd-history.json"))
    }

    pub fn load() -> Self {
        let Some(path) = Self::storage_path() else {
            return Self::default();
        };
        std::fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    pub fn save(&self) {
        let Some(path) = Self::storage_path() else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(self) {
            let _ = std::fs::write(path, json);
        }
    }

    pub fn record(&mut self, cwd: &str) {
        let trimmed = cwd.trim();
        if trimmed.is_empty() || trimmed == "~" {
            return;
        }
        let key = normalize_cwd_key(trimmed);
        self.dismissed.retain(|d| normalize_cwd_key(d) != key);
        self.recent.retain(|r| normalize_cwd_key(r) != key);
        self.recent.insert(0, trimmed.to_string());
        self.recent.truncate(50);
    }

    pub fn remove(&mut self, cwd: &str) {
        let key = normalize_cwd_key(cwd);
        self.recent.retain(|r| normalize_cwd_key(r) != key);
        if !self.dismissed.iter().any(|d| normalize_cwd_key(d) == key) {
            self.dismissed.push(key);
        }
    }

    pub fn suggestions(&self, session_cwds: &[String], query: &str) -> Vec<String> {
        let q = query.trim().to_lowercase();
        let mut seen: Vec<String> = Vec::new();
        let mut combined: Vec<String> = Vec::new();

        for raw in self.recent.iter().chain(session_cwds.iter()) {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed == "~" {
                continue;
            }
            let key = normalize_cwd_key(trimmed);
            if self.dismissed.iter().any(|d| normalize_cwd_key(d) == key) {
                continue;
            }
            if seen.iter().any(|s| s == &key) {
                continue;
            }
            seen.push(key);
            combined.push(trimmed.to_string());
        }

        if q.is_empty() {
            return combined;
        }

        let mut scored: Vec<(u8, usize, String)> = combined
            .into_iter()
            .enumerate()
            .filter_map(|(ix, path)| {
                let label = cwd_folder_label(&path).to_lowercase();
                let full = path.to_lowercase();
                let score = if label.starts_with(&q) {
                    0
                } else if label.contains(&q) {
                    1
                } else if full.contains(&q) {
                    2
                } else {
                    return None;
                };
                Some((score, ix, path))
            })
            .collect();
        scored.sort_by_key(|(s, ix, _)| (*s, *ix));
        scored.into_iter().map(|(_, _, p)| p).collect()
    }
}

pub fn ensure_trailing_sep(path: &str) -> String {
    if path.ends_with('/') || path.ends_with('\\') {
        path.to_string()
    } else if cfg!(windows) {
        format!("{path}\\")
    } else {
        format!("{path}/")
    }
}

pub fn is_existing_dir(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let p = expand_tilde(trimmed);
    Path::new(&p).is_dir()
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
            supported_reasoning_levels: Vec::new(),
            supports_prompt_cache: true,
            input_modalities: Vec::new(),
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

    #[test]
    fn formats_cwd_folder_labels() {
        assert_eq!(cwd_folder_label(""), "~");
        assert_eq!(cwd_folder_label("~"), "~");
        assert_eq!(cwd_folder_label(r"E:\Dev\GitHub\teacode"), "teacode");
        assert_eq!(cwd_folder_label(r"E:\Dev\GitHub\teacode\"), "teacode");
        assert_eq!(cwd_folder_label("/home/alice/projects/app/"), "app");
        assert_eq!(cwd_folder_label("/"), "/");
    }

    #[test]
    fn cwd_history_records_dedupes_and_removes() {
        let mut h = CwdHistory::default();
        h.record(r"E:\Dev\GitHub\teacode");
        h.record(r"E:\Dev\GitHub\other");
        let sessions = vec![r"E:\Dev\GitHub\teacode\".to_string(), r"E:\Dev\GitHub\third".to_string()];
        let all = h.suggestions(&sessions, "");
        assert_eq!(all.len(), 3);
        assert_eq!(cwd_folder_label(&all[0]), "other");
        assert_eq!(cwd_folder_label(&all[1]), "teacode");
        assert_eq!(cwd_folder_label(&all[2]), "third");

        h.remove(r"E:\Dev\GitHub\third");
        let after = h.suggestions(&sessions, "");
        assert_eq!(after.len(), 2);
        assert!(!after.iter().any(|p| p.contains("third")));

        // Re-recording a previously removed path un-dismisses it
        h.record(r"E:\Dev\GitHub\third");
        let restored = h.suggestions(&sessions, "thi");
        assert_eq!(restored.len(), 1);
    }

    #[test]
    fn completes_existing_directories() {
        let root = std::env::temp_dir().join(format!("teacode-cwd-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("alpha")).unwrap();
        std::fs::create_dir_all(root.join("alpine")).unwrap();
        std::fs::create_dir_all(root.join("beta")).unwrap();
        std::fs::write(root.join("almanac.txt"), "file").unwrap();

        let query = format!("{}{}al", root.to_string_lossy(), std::path::MAIN_SEPARATOR);
        let hits = complete_directories(&query, 10);
        assert_eq!(hits.len(), 2);
        assert!(hits[0].ends_with("alpha"));
        assert!(hits[1].ends_with("alpine"));

        let _ = std::fs::remove_dir_all(&root);
    }
}
