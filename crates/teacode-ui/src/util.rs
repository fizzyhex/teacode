//! Pure helpers with no GPUI dependency.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::protocol::{ModelInfo, ReasoningLevel};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PickerEntry {
    pub model_ix: usize,
    /// `Some(lvl)` for a compact reasoning-variant row, `None` for the base model row.
    pub reasoning: Option<ReasoningLevel>,
    pub kind: PickerRowKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PickerRowKind {
    #[default]
    Model,
    /// One row for a vendor agent's models on one device; `model_ix` is the
    /// model Enter picks (the agent's default).
    Group { count: usize, expanded: bool },
    /// A model listed under its expanded group.
    Child,
}

/// Transports of vendor agents (Claude Code, Codex, ACP agents such as
/// OpenCode, Antigravity), which list many models behind one agent.
const AGENT_TRANSPORTS: [&str; 4] = ["acp", "claude-code", "codex-app-server", "agy-acp"];

/// `remote:<deviceId>:<provider>` -> `<provider>`; anything else unchanged.
pub fn base_provider(provider: &str) -> &str {
    match provider.strip_prefix("remote:") {
        Some(rest) => rest.split_once(':').map(|(_, p)| p).unwrap_or(rest),
        None => provider,
    }
}

/// The picker group a model folds into: one per vendor agent per device.
/// Plain API models (pi-ai, OpenAI-compatible, remote-stream) have none.
pub fn agent_group_key(m: &ModelInfo) -> Option<String> {
    let agent = m.runs_on.as_deref() == Some("remote-session") || AGENT_TRANSPORTS.contains(&m.transport.as_str());
    if !agent || m.placeholder || m.role.is_some() {
        return None;
    }
    let device = m.device.as_ref().map(|d| d.id.as_str()).unwrap_or("local");
    Some(format!("{device}|{}", m.provider))
}

/// Folds each vendor agent with two or more listed models into one group row,
/// placed where its first model was. The `expanded` group (or, when
/// `auto_expand_single`, the only group there is) lists its models beneath it.
pub fn group_agent_entries(
    models: &[ModelInfo],
    entries: Vec<PickerEntry>,
    expanded: Option<&str>,
    auto_expand_single: bool,
) -> Vec<PickerEntry> {
    let keys: Vec<Option<String>> = entries.iter().map(|e| agent_group_key(&models[e.model_ix])).collect();
    let mut members: Vec<(String, Vec<usize>)> = Vec::new();
    for (e, key) in entries.iter().zip(&keys) {
        let Some(key) = key else { continue };
        match members.iter_mut().find(|(k, _)| k == key) {
            Some((_, ixs)) => {
                if !ixs.contains(&e.model_ix) {
                    ixs.push(e.model_ix);
                }
            }
            None => members.push((key.clone(), vec![e.model_ix])),
        }
    }
    members.retain(|(_, ixs)| ixs.len() >= 2);
    let expanded: Option<String> = expanded
        .map(str::to_string)
        .or_else(|| (auto_expand_single && members.len() == 1).then(|| members[0].0.clone()));

    let mut out = Vec::with_capacity(entries.len());
    let mut placed: Vec<&str> = Vec::new();
    for (i, key) in keys.iter().enumerate() {
        let Some((key, ixs)) = key.as_deref().and_then(|k| members.iter().find(|(m, _)| m == k)) else {
            out.push(entries[i]);
            continue;
        };
        if placed.contains(&key.as_str()) {
            continue;
        }
        placed.push(key);
        let default_ix = ixs
            .iter()
            .copied()
            .find(|&ix| models[ix].id.eq_ignore_ascii_case("default"))
            .unwrap_or(ixs[0]);
        let open = expanded.as_deref() == Some(key.as_str());
        out.push(PickerEntry {
            model_ix: default_ix,
            reasoning: None,
            kind: PickerRowKind::Group { count: ixs.len(), expanded: open },
        });
        if open {
            out.extend(
                entries
                    .iter()
                    .zip(&keys)
                    .filter(|(_, k)| k.as_deref() == Some(key.as_str()))
                    .map(|(e, _)| PickerEntry { kind: PickerRowKind::Child, ..*e }),
            );
        }
    }
    out
}

/// Parses a reasoning tier token (exact or unambiguous prefix when `allow_prefix` is true).
pub fn match_reasoning_token(token: &str, allow_prefix: bool) -> Vec<ReasoningLevel> {
    let t = token.trim().to_lowercase();
    if t.is_empty() {
        return Vec::new();
    }
    let exact = match t.as_str() {
        "none" | "off" => Some(ReasoningLevel::None),
        "low" | "lo" => Some(ReasoningLevel::Low),
        "med" | "medium" => Some(ReasoningLevel::Medium),
        "high" | "hi" => Some(ReasoningLevel::High),
        "xhigh" | "xh" | "max" => Some(ReasoningLevel::Xhigh),
        _ => None,
    };
    if let Some(lvl) = exact {
        return vec![lvl];
    }
    if !allow_prefix {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (lvl, aliases) in [
        (ReasoningLevel::None, ["off", "none"].as_slice()),
        (ReasoningLevel::Low, ["low"].as_slice()),
        (ReasoningLevel::Medium, ["medium", "med"].as_slice()),
        (ReasoningLevel::High, ["high"].as_slice()),
        (ReasoningLevel::Xhigh, ["xhigh", "max"].as_slice()),
    ] {
        if aliases.iter().any(|a| a.starts_with(&t)) {
            out.push(lvl);
        }
    }
    out
}

/// Builds picker entries for `query`.
/// - Empty query (or `expand_variants == false`): 1 collapsed row per matching model.
/// - Query with model + reasoning filter (e.g. `sonnet low`, `sonnet-high`): direct variant rows
///   matching both, so Enter picks that exact tier immediately.
/// - Query with model only (e.g. `sonnet`): base model row followed by compact variant sub-rows
///   for each supported reasoning level.
pub fn search_picker_entries(
    models: &[ModelInfo],
    query: &str,
    expand_variants: bool,
) -> Vec<PickerEntry> {
    let trimmed = query.trim();
    if trimmed.is_empty() || !expand_variants {
        return filter_models(models, trimmed)
            .into_iter()
            .map(|model_ix| PickerEntry { model_ix, reasoning: None, kind: PickerRowKind::Model })
            .collect();
    }

    let raw_tokens: Vec<&str> = trimmed
        .split(|c: char| c.is_whitespace() || matches!(c, '-' | ':' | '/'))
        .filter(|s| !s.is_empty())
        .collect();

    // Check if the trailing token specifies a reasoning tier (e.g. "sonnet low", "sonnet-h", "xhigh").
    let (model_tokens, tier_filter): (&[&str], Vec<ReasoningLevel>) = if raw_tokens.len() >= 2 {
        let last = raw_tokens[raw_tokens.len() - 1];
        let matched = match_reasoning_token(last, true);
        if !matched.is_empty() {
            (&raw_tokens[..raw_tokens.len() - 1], matched)
        } else {
            (&raw_tokens[..], Vec::new())
        }
    } else if raw_tokens.len() == 1 {
        let exact = match_reasoning_token(raw_tokens[0], false);
        if !exact.is_empty() {
            (&[], exact)
        } else {
            (&raw_tokens[..], Vec::new())
        }
    } else {
        (&[], Vec::new())
    };

    // Match models against all model_tokens (every token must match somewhere in alias/name/id/provider).
    let matching_models: Vec<usize> = if model_tokens.is_empty() {
        (0..models.len()).collect()
    } else if model_tokens.len() == 1 {
        filter_models(models, model_tokens[0])
    } else {
        let mut scored: Vec<(u8, usize)> = models
            .iter()
            .enumerate()
            .filter_map(|(i, m)| {
                let hay = format!(
                    "{} {} {} {} {}",
                    m.nickname.as_deref().unwrap_or("").to_lowercase(),
                    m.agent_alias.to_lowercase(),
                    m.display_name.to_lowercase(),
                    m.id.to_lowercase(),
                    m.provider.to_lowercase()
                );
                let toks: Vec<String> = model_tokens.iter().map(|t| t.to_lowercase()).collect();
                if !toks.iter().all(|t| hay.contains(t.as_str())) {
                    return None;
                }
                let first = &toks[0];
                let score = if m.agent_alias.to_lowercase().starts_with(first) {
                    0
                } else if m.display_name.to_lowercase().starts_with(first)
                    || m.id.to_lowercase().starts_with(first)
                {
                    1
                } else {
                    2
                };
                Some((score, i))
            })
            .collect();
        scored.sort();
        scored.into_iter().map(|(_, i)| i).collect()
    };

    let mut out = Vec::new();
    if !tier_filter.is_empty() {
        for model_ix in matching_models {
            let levels = models[model_ix].reasoning_levels();
            for lvl in levels {
                if tier_filter.contains(&lvl) {
                    out.push(PickerEntry { model_ix, reasoning: Some(lvl), kind: PickerRowKind::Model });
                }
            }
        }
        return out;
    }

    for model_ix in matching_models {
        out.push(PickerEntry { model_ix, reasoning: None, kind: PickerRowKind::Model });
        let levels = models[model_ix].reasoning_levels();
        if levels.len() >= 2 {
            for lvl in levels {
                out.push(PickerEntry { model_ix, reasoning: Some(lvl), kind: PickerRowKind::Model });
            }
        }
    }
    out
}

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
            let nick = m.nickname.as_deref().unwrap_or("").to_lowercase();
            let score = if alias.starts_with(&q) || (!nick.is_empty() && nick.starts_with(&q)) {
                0
            } else if name.starts_with(&q) || id.starts_with(&q) || nick.contains(&q) {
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

pub fn format_burnt_tokens(n: u64) -> String {
    if n >= 1_000_000 {
        let v = n as f64 / 1_000_000.0;
        if (v * 10.0).round() as u64 % 10 == 0 {
            format!("{}m", v.round() as u64)
        } else {
            format!("{v:.1}m")
        }
    } else if n >= 10_000 {
        format!("{}k", (n as f64 / 1_000.0).round() as u64)
    } else if n >= 1_000 {
        let v = n as f64 / 1_000.0;
        if (v * 10.0).round() as u64 % 10 == 0 {
            format!("{}k", v.round() as u64)
        } else {
            format!("{v:.1}k")
        }
    } else {
        n.to_string()
    }
}

pub fn format_turn_duration(secs: u64) -> String {
    if secs < 60 {
        if secs == 1 {
            "1 second".to_string()
        } else {
            format!("{secs} seconds")
        }
    } else if secs < 3600 {
        let m = secs / 60;
        let s = secs % 60;
        let m_unit = if m == 1 { "minute" } else { "minutes" };
        if s == 0 {
            format!("{m} {m_unit}")
        } else {
            let s_unit = if s == 1 { "second" } else { "seconds" };
            format!("{m} {m_unit} {s} {s_unit}")
        }
    } else {
        let h = secs / 3600;
        let m = (secs % 3600) / 60;
        let h_unit = if h == 1 { "hour" } else { "hours" };
        if m == 0 {
            format!("{h} {h_unit}")
        } else {
            let m_unit = if m == 1 { "minute" } else { "minutes" };
            format!("{h} {h_unit} {m} {m_unit}")
        }
    }
}

pub fn format_usage_percent(pct: f64) -> String {
    if pct < 0.1 {
        "<0.1%".to_string()
    } else if (pct * 10.0).round() as u64 % 10 == 0 {
        format!("{}%", pct.round() as u64)
    } else {
        format!("{pct:.1}%")
    }
}

pub fn format_turn_subtext(
    active: bool,
    duration_secs: u64,
    tokens_used: Option<u64>,
    usage_percent: Option<f64>,
    usage_label: Option<&str>,
) -> String {
    format_turn_subtext_with_tools(active, duration_secs, 0, tokens_used, usage_percent, usage_label)
}

/// The turn line with how many tool calls an ended turn folds ("14 tool calls"), when any.
pub fn format_turn_subtext_with_tools(
    active: bool,
    duration_secs: u64,
    tool_calls: usize,
    tokens_used: Option<u64>,
    usage_percent: Option<f64>,
    usage_label: Option<&str>,
) -> String {
    let verb = if active { "Working" } else { "Worked" };
    let dur = if !active && duration_secs == 0 {
        "<1 second".to_string()
    } else {
        format_turn_duration(duration_secs)
    };
    let mut parts = vec![format!("{verb} for {dur}")];
    match tool_calls {
        0 => {}
        1 => parts.push("1 tool call".to_string()),
        n => parts.push(format!("{n} tool calls")),
    }
    if let Some(tokens) = tokens_used.filter(|&t| t > 0) {
        parts.push(format!("Burnt {} tokens", format_burnt_tokens(tokens)));
    }
    if let (Some(pct), Some(label)) = (
        usage_percent.filter(|&p| p.is_finite() && p > 0.0),
        usage_label.map(str::trim).filter(|s| !s.is_empty()),
    ) {
        parts.push(format!("{} of your {} usage", format_usage_percent(pct), label));
    }
    parts.join(" ∙ ")
}

pub fn elapsed_secs_since_rfc3339(iso: &str) -> Option<u64> {
    let start = parse_rfc3339(iso)?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() as i64;
    Some((now - start).max(0) as u64)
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

/// A message timestamp as the user's local wall-clock `HH:MM` (empty when it doesn't parse).
pub fn clock_local(iso: &str) -> String {
    match parse_rfc3339(iso) {
        Some(t) => clock_of_wall(crate::localtime::to_local_wall(t)),
        None => String::new(),
    }
}

/// `HH:MM` of a wall time (local seconds encoded as if UTC).
fn clock_of_wall(wall: i64) -> String {
    let (_, _, _, h, m, _) = crate::localtime::civil_of_wall(wall);
    format!("{h:02}:{m:02}")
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

/// Whether `folder` is inside the system temp folder (`%TEMP%`, `$TMPDIR`): somewhere a
/// script or test put a session, not a place to start new ones in.
pub fn is_temp_folder(folder: &str) -> bool {
    is_inside(folder, &std::env::temp_dir())
}

/// `folder` is `root` or below it (separators and, on Windows, case ignored).
pub fn is_inside(folder: &str, root: &std::path::Path) -> bool {
    let norm = |s: &str| {
        let s = s.replace('\\', "/").trim_end_matches('/').to_string();
        if cfg!(windows) {
            s.to_lowercase()
        } else {
            s
        }
    };
    let (f, r) = (norm(folder), norm(&root.to_string_lossy()));
    !r.is_empty() && (f == r || f.starts_with(&format!("{r}/")))
}

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/// Where the client keeps one of its own small state files: in teacode's home
/// (`TEACODE_HOME`, else `~/.teacode`), never in the daemon's chat folder,
/// where every entry is read as a session. A copy left in the chat folder by
/// an older build is moved over the first time it is asked for.
pub fn ui_state_file(name: &str) -> Option<PathBuf> {
    let dir = crate::rpc::teacode_home()?;
    let path = dir.join(name);
    let legacy = std::env::var_os("TEACODE_CHAT_DIR")
        .map(PathBuf::from)
        .or_else(|| home_dir().map(|h| h.join(".chat")))
        .map(|chat| chat.join(name));
    if let Some(old) = legacy.filter(|old| old.is_file() && *old != path) {
        let _ = std::fs::create_dir_all(&dir);
        if path.exists() || std::fs::rename(&old, &path).is_err() {
            if !path.exists() {
                let _ = std::fs::copy(&old, &path);
            }
            let _ = std::fs::remove_file(&old);
        }
    }
    Some(path)
}

/// `path` with the home folder written as `~`.
pub fn tilde_path(path: &Path) -> String {
    let s = path.to_string_lossy().replace('\\', "/");
    if let Some(home) = home_dir() {
        let h = home.to_string_lossy().replace('\\', "/");
        if let Some(rest) = s.strip_prefix(&h) {
            return format!("~{rest}");
        }
    }
    s
}

/// Whether a path names something that isn't a plain file on this machine: a
/// network share (`\\host\share`, `//host/share`, `/\host\share`, which
/// Windows reads as a share too), a device or verbatim path (`\\.\pipe\x`,
/// `\\?\…`) or an NT object path (`\??\…`). Such a path is never looked up on
/// disk or handed to the shell: merely asking whether `\\host\share\x`
/// exists makes Windows connect to `host` and offer it the user's
/// credentials. Backslashes count as slashes, as in the protocol's
/// `fileLinkPath`.
pub fn is_non_local_path(raw: &str) -> bool {
    let t = raw.trim();
    let n = t.replace('\\', "/");
    if n.starts_with("//") || n.starts_with("/??/") {
        return true;
    }
    is_non_local(Path::new(t)) || is_non_local(Path::new(&n))
}

/// `is_non_local_path` for a parsed path: one whose prefix is anything but
/// a plain drive letter (UNC, verbatim, device), or whose text starts `//`.
pub fn is_non_local(p: &Path) -> bool {
    use std::path::{Component, Prefix};
    if let Some(Component::Prefix(pre)) = p.components().next() {
        // UNC, VerbatimUNC, DeviceNS, Verbatim and VerbatimDisk all count.
        if !matches!(pre.kind(), Prefix::Disk(_)) {
            return true;
        }
    }
    let s = p.to_string_lossy().replace('\\', "/");
    s.starts_with("//") || s.starts_with("/??/")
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

/// Label for a session's pending default folder: its last two segments
/// (`~/teacode/ab12cd34` -> `teacode/ab12cd34`), so it reads as a place under the sessions root.
pub fn pending_folder_label(raw: &str) -> String {
    let normalized = raw.trim().replace('\\', "/");
    let segments: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty() && *s != "~").collect();
    match segments.len() {
        0 => "~".to_string(),
        1 => segments[0].to_string(),
        n => format!("{}/{}", segments[n - 2], segments[n - 1]),
    }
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
        ui_state_file("cwd-history.json")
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

/// Turns free text into something `git check-ref-format --branch` accepts:
/// whitespace becomes `-`, forbidden characters and sequences are dropped.
/// "Fix login page!" becomes "Fix-login-page!". Returns "" when nothing is left.
pub fn sanitize_branch_name(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for c in raw.trim().chars() {
        if c.is_whitespace() {
            if !out.ends_with('-') {
                out.push('-');
            }
        } else if c.is_control() || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\') {
            continue;
        } else {
            out.push(c);
        }
    }
    loop {
        let before = out.len();
        out = out.replace("..", ".").replace("//", "/").replace("@{", "{").replace("/.", "/");
        if out.len() == before {
            break;
        }
    }
    let mut parts: Vec<String> = out
        .split('/')
        .map(|p| p.trim_start_matches(['.', '-']).trim_end_matches(['.', '-']).to_string())
        .map(|p| p.strip_suffix(".lock").map(str::to_string).unwrap_or(p))
        .filter(|p| !p.is_empty())
        .collect();
    if parts.len() == 1 && parts[0] == "@" {
        parts.clear();
    }
    parts.join("/")
}

#[cfg(test)]
mod temp_folder_tests {
    use super::is_inside;

    #[test]
    fn a_folder_under_temp_is_inside_and_a_lookalike_is_not() {
        let root = std::path::Path::new("/tmp/scratch");
        assert!(is_inside("/tmp/scratch/smoke-driver/ws-li-e", root));
        assert!(is_inside("/tmp/scratch/", root));
        assert!(!is_inside("/tmp/scratchpad/x", root));
        assert!(!is_inside("/home/me/teacode/2026-12-09-fish", root));
        #[cfg(windows)]
        assert!(is_inside(r"c:\users\simul\appdata\local\temp\smoke-driver", std::path::Path::new(r"C:\Users\simul\AppData\Local\Temp")));
    }
}

#[cfg(test)]
mod tests {
    // Parsing only: none of these is ever looked up on disk.
    #[test]
    fn network_and_device_paths_are_not_local() {
        use super::is_non_local_path as nl;
        for p in [
            "/\\localhost\\s\\x",
            "\\\\localhost\\s",
            "//localhost/s",
            "\\/localhost/s",
            "\\\\?\\UNC\\localhost\\s",
            "\\\\?\\C:\\x",
            "\\\\.\\pipe\\x",
            "//./pipe/x",
            "\\??\\C:\\x",
            "/??/C:/x",
            "  \\\\localhost\\s  ",
        ] {
            assert!(nl(p), "{p}");
        }
        for p in ["C:\\x\\a.txt", "C:/x", "/etc/hosts", "./a", "../b", "src/lib.rs", "~/notes", "a\\b.txt", "\\temp\\a"] {
            assert!(!nl(p), "{p}");
        }
    }

    #[test]
    fn sanitize_branch_name_cases() {
        use super::sanitize_branch_name as b;
        assert_eq!(b("feat/login"), "feat/login");
        assert_eq!(b("  Fix login page  "), "Fix-login-page");
        assert_eq!(b("a  b"), "a-b");
        assert_eq!(b("x..y"), "x.y");
        assert_eq!(b("/lead//trail/"), "lead/trail");
        assert_eq!(b(".hidden/-dash/name.lock"), "hidden/dash/name");
        assert_eq!(b("what? *now*: ~^["), "what-now");
        assert_eq!(b("@"), "");
        assert_eq!(b("   "), "");
    }

    use super::*;
    use crate::protocol::ReasoningLevel;

    fn m(id: &str, alias: &str, name: &str) -> ModelInfo {
        ModelInfo {
            role: None,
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
            placeholder: false,
            description: None,
            provider_label: None,
            device: None,
            runs_on: None,
            nickname: None,
            stock: false,
            prose: false,
            behaviors: Vec::new(),
            is_default: false,
            adapters: Vec::new(),
            server_state: None,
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
    fn searches_and_expands_reasoning_variants() {
        let mut sonnet = m("claude-sonnet-5-5", "Claude", "Claude Sonnet 5.5");
        sonnet.supported_reasoning_levels =
            vec![ReasoningLevel::Low, ReasoningLevel::Medium, ReasoningLevel::High];

        let mut neon = m("gemini-4-neon", "Gemini", "Gemini 4 Neon");
        neon.supported_reasoning_levels = vec![
            ReasoningLevel::Low,
            ReasoningLevel::Medium,
            ReasoningLevel::High,
            ReasoningLevel::Xhigh,
        ];

        let mut orch = m("gemini-pro-orchestrator", "Gemini", "Orchestrator (Carbon)");
        orch.supports_reasoning = false;
        orch.default_reasoning = ReasoningLevel::None;

        let models = vec![sonnet, neon, orch];

        // Empty query stays collapsed (1 row per model)
        let empty = search_picker_entries(&models, "", true);
        assert_eq!(empty.len(), 3);
        assert!(empty.iter().all(|e| e.reasoning.is_none()));

        // Model-only query expands compact variant sub-rows under the base model
        let by_model = search_picker_entries(&models, "sonnet", true);
        assert_eq!(
            by_model,
            vec![
                PickerEntry { model_ix: 0, reasoning: None, kind: PickerRowKind::Model },
                PickerEntry { model_ix: 0, reasoning: Some(ReasoningLevel::Low), kind: PickerRowKind::Model },
                PickerEntry { model_ix: 0, reasoning: Some(ReasoningLevel::Medium), kind: PickerRowKind::Model },
                PickerEntry { model_ix: 0, reasoning: Some(ReasoningLevel::High), kind: PickerRowKind::Model },
            ]
        );

        // Model + tier query narrows straight to the matching variant at index 0
        assert_eq!(
            search_picker_entries(&models, "sonnet low", true),
            vec![PickerEntry { model_ix: 0, reasoning: Some(ReasoningLevel::Low), kind: PickerRowKind::Model }]
        );
        assert_eq!(
            search_picker_entries(&models, "sonnet-h", true),
            vec![PickerEntry { model_ix: 0, reasoning: Some(ReasoningLevel::High), kind: PickerRowKind::Model }]
        );

        // Tier-only query matches only models supporting that tier
        assert_eq!(
            search_picker_entries(&models, "xhigh", true),
            vec![PickerEntry { model_ix: 1, reasoning: Some(ReasoningLevel::Xhigh), kind: PickerRowKind::Model }]
        );

        // Non-reasoning model has no sub-rows
        assert_eq!(
            search_picker_entries(&models, "orchestrator", true),
            vec![PickerEntry { model_ix: 2, reasoning: None, kind: PickerRowKind::Model }]
        );
    }

    #[test]
    fn folds_each_vendor_agent_into_one_row_per_device() {
        let agent = |id: &str, provider: &str, device: Option<&str>| {
            let mut x = m(id, "Agent", id);
            x.supports_reasoning = false;
            x.provider = provider.into();
            match device {
                Some(dev) => {
                    x.transport = "remote".into();
                    x.runs_on = Some("remote-session".into());
                    x.device = Some(crate::protocol::DeviceRef { id: dev.into(), name: dev.into() });
                }
                None => x.transport = "claude-code".into(),
            }
            x
        };
        let mut ollama = m("qwen", "Qwen", "Qwen");
        ollama.runs_on = Some("remote-stream".into());
        let models = vec![
            agent("sonnet", "claude-code", None),
            agent("default", "claude-code", None),
            ollama,
            agent("default", "remote:sim:opencode", Some("sim")),
            agent("gpt", "remote:sim:opencode", Some("sim")),
            agent("solo", "remote:sim:codex", Some("sim")),
        ];
        let flat = search_picker_entries(&models, "", false);
        let kinds = |v: &[PickerEntry]| v.iter().map(|e| (e.model_ix, e.kind)).collect::<Vec<_>>();
        use PickerRowKind::*;

        // Collapsed: the agent's "default" model stands for its group; API models and
        // one-model agents stay plain rows.
        let grouped = group_agent_entries(&models, flat.clone(), None, false);
        assert_eq!(
            kinds(&grouped),
            vec![(1, Group { count: 2, expanded: false }), (2, Model), (3, Group { count: 2, expanded: false }), (5, Model)]
        );

        // Expanded: its models follow it in list order.
        let open = group_agent_entries(&models, flat.clone(), Some("sim|remote:sim:opencode"), false);
        assert_eq!(
            kinds(&open),
            vec![
                (1, Group { count: 2, expanded: false }),
                (2, Model),
                (3, Group { count: 2, expanded: true }),
                (3, Child),
                (4, Child),
                (5, Model),
            ]
        );

        // A search that finds one agent's models opens it.
        let found = search_picker_entries(&models, "gpt", false);
        assert_eq!(kinds(&group_agent_entries(&models, found, None, true)), vec![(4, Model)]);
        let sim = search_picker_entries(&models, "remote:sim:opencode", false);
        assert_eq!(
            kinds(&group_agent_entries(&models, sim, None, true)),
            vec![(3, Group { count: 2, expanded: true }), (3, Child), (4, Child)]
        );
        assert_eq!(base_provider("remote:sim:claude-code"), "claude-code");
        assert_eq!(base_provider("anthropic"), "anthropic");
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
    fn clock_shows_the_local_wall_time() {
        use crate::localtime::test_offset::with;
        let iso = "2026-12-08T22:41:09.250Z";
        with(0, || assert_eq!(clock_local(iso), "22:41"));
        with(3600, || assert_eq!(clock_local(iso), "23:41")); // CET
        with(2 * 3600, || assert_eq!(clock_local(iso), "00:41")); // next day, still just HH:MM
        with(-5 * 3600, || assert_eq!(clock_local(iso), "17:41"));
        with(5 * 3600 + 1800, || assert_eq!(clock_local(iso), "04:11")); // India: half-hour zone
        // An explicit offset in the stamp names the same instant.
        with(3600, || assert_eq!(clock_local("2026-12-08T23:41:09+01:00"), "23:41"));
        with(0, || assert_eq!(clock_local("not a time"), ""));
        with(0, || assert_eq!(clock_local(""), ""));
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
    fn formats_pending_folder_labels() {
        assert_eq!(pending_folder_label("~/teacode/ab12cd34"), "teacode/ab12cd34");
        assert_eq!(pending_folder_label(r"C:\Users\me\teacode\ab12cd34"), "teacode/ab12cd34");
        assert_eq!(pending_folder_label("/srv/sessions/x/"), "sessions/x");
        assert_eq!(pending_folder_label("~/ab12cd34"), "ab12cd34");
        assert_eq!(pending_folder_label("~"), "~");
        assert_eq!(pending_folder_label(""), "~");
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

    #[test]
    fn formats_turn_subtext_variants() {
        assert_eq!(
            format_turn_subtext(false, 14, Some(300_000), Some(0.3), Some("Gemini")),
            "Worked for 14 seconds ∙ Burnt 300k tokens ∙ 0.3% of your Gemini usage"
        );
        assert_eq!(
            format_turn_subtext(true, 1, None, None, None),
            "Working for 1 second"
        );
        assert_eq!(
            format_turn_subtext(true, 0, Some(0), Some(0.0), Some("Gemini")),
            "Working for 0 seconds"
        );
        assert_eq!(
            format_turn_subtext(false, 0, Some(1_500), None, None),
            "Worked for <1 second ∙ Burnt 1.5k tokens"
        );
        assert_eq!(
            format_turn_subtext(false, 125, Some(1_200_000), Some(2.0), Some("5-hour")),
            "Worked for 2 minutes 5 seconds ∙ Burnt 1.2m tokens ∙ 2% of your 5-hour usage"
        );
        assert_eq!(
            format_turn_subtext_with_tools(false, 120, 14, Some(42_000), None, None),
            "Worked for 2 minutes ∙ 14 tool calls ∙ Burnt 42k tokens"
        );
        assert_eq!(format_turn_subtext_with_tools(false, 3, 1, None, None, None), "Worked for 3 seconds ∙ 1 tool call");
    }
}
