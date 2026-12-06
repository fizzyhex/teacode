//! Parameterised follow-up links: `[Label](Change the {fill|outline} to {*blue|red|@hex}.)`
//!
//! - `{a|b|c}`: interchangeable options; the first is the default unless one is marked `*`.
//! - `{@type}`: dynamic input (`hex`, `rgba`, `hex/@rgba`, `text`, `number`, `range(min,max)`,
//!   `file`, `date`, `time`). Inputs may also appear as options (`{red|@hex}`).
//!
//! Also hosts the colour helpers used for inline swatches and the picker.

use std::ops::Range;

#[derive(Debug, Clone, PartialEq)]
pub enum InputKind {
    /// Colour picker. `alpha` enables the opacity slider and `rgba()` output.
    Color { alpha: bool, prefer_rgba: bool },
    Text(String),
    Number,
    Range(f64, f64),
    File,
    Date,
    Time,
}

impl InputKind {
    pub fn placeholder(&self) -> String {
        match self {
            InputKind::Color { prefer_rgba: true, .. } => "colour".into(),
            InputKind::Color { .. } => "colour".into(),
            InputKind::Text(name) => name.clone(),
            InputKind::Number => "number".into(),
            InputKind::Range(lo, hi) => format!("{}–{}", fmt_num(*lo), fmt_num(*hi)),
            InputKind::File => "file".into(),
            InputKind::Date => "date".into(),
            InputKind::Time => "time".into(),
        }
    }

    /// Value an input starts with (empty = must be filled in by the user).
    pub fn initial_value(&self) -> String {
        match self {
            InputKind::Range(lo, hi) => fmt_num(((lo + hi) / 2.0).round()),
            _ => String::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ParamOption {
    Literal(String),
    Input(InputKind),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Param {
    pub options: Vec<ParamOption>,
    pub default: usize,
    /// Optional explicit default values from `{@type=default}` (parallel to `options`).
    pub initial_values: Vec<Option<String>>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Segment {
    Text(String),
    Param(Param),
}

/// True when a link target uses the `{…}` parameter syntax.
pub fn is_template(target: &str) -> bool {
    let Some(open) = target.find('{') else { return false };
    target[open..].contains('}')
}

pub fn parse_template(src: &str) -> Vec<Segment> {
    let mut out = Vec::new();
    let mut buf = String::new();
    let mut rest = src;
    while let Some(open) = rest.find('{') {
        let Some(close_rel) = rest[open..].find('}') else { break };
        let close = open + close_rel;
        buf.push_str(&rest[..open]);
        let inner = &rest[open + 1..close];
        if let Some(param) = parse_param(inner) {
            if !buf.is_empty() {
                out.push(Segment::Text(std::mem::take(&mut buf)));
            }
            out.push(Segment::Param(param));
        } else {
            buf.push_str(&rest[open..=close]);
        }
        rest = &rest[close + 1..];
    }
    buf.push_str(rest);
    if !buf.is_empty() {
        out.push(Segment::Text(buf));
    }
    out
}

fn parse_param(inner: &str) -> Option<Param> {
    let mut options = Vec::new();
    let mut initial_values = Vec::new();
    let mut default = None;
    for raw in inner.split('|') {
        let mut t = raw.trim();
        if t.is_empty() {
            continue;
        }
        if let Some(stripped) = t.strip_prefix('*') {
            t = stripped.trim();
            default.get_or_insert(options.len());
        }
        match t.strip_prefix('@') {
            Some(spec) => {
                let (kind_raw, init_val) = match spec.split_once('=') {
                    Some((k, v)) => (k, Some(v.trim().to_string())),
                    None => (spec, None),
                };
                options.push(ParamOption::Input(parse_kind(kind_raw)));
                initial_values.push(init_val);
            }
            None => {
                options.push(ParamOption::Literal(t.to_string()));
                initial_values.push(None);
            }
        }
    }
    if options.is_empty() {
        return None;
    }
    Some(Param {
        default: default.unwrap_or(0).min(options.len() - 1),
        options,
        initial_values,
    })
}

fn parse_kind(raw: &str) -> InputKind {
    let k = raw.trim().to_ascii_lowercase();
    // `hex/@rgba` and friends: any slash-joined colour spec.
    let parts: Vec<&str> = k.split('/').map(|p| p.trim().trim_start_matches('@')).collect();
    let is_color = |p: &str| matches!(p, "hex" | "rgba" | "rgb" | "color" | "colour" | "hsl");
    if parts.iter().all(|p| is_color(p)) {
        let alpha = parts.iter().any(|p| *p == "rgba");
        let prefer_rgba = parts.first() == Some(&"rgba") || parts.first() == Some(&"rgb");
        return InputKind::Color { alpha, prefer_rgba };
    }
    if let Some(args) = k.strip_prefix("range") {
        let nums: Vec<f64> = args
            .trim_matches(|c| c == '(' || c == ')' || c == ' ')
            .split(',')
            .filter_map(|n| n.trim().parse().ok())
            .collect();
        let (lo, hi) = match nums.as_slice() {
            [a, b, ..] => (a.min(*b), a.max(*b)),
            [b] => (0.0, *b),
            _ => (0.0, 100.0),
        };
        return InputKind::Range(lo, if hi > lo { hi } else { lo + 1.0 });
    }
    match k.as_str() {
        "number" | "int" | "integer" | "float" => InputKind::Number,
        "file" | "path" => InputKind::File,
        "date" => InputKind::Date,
        "time" => InputKind::Time,
        _ => InputKind::Text(if k.is_empty() { "text".into() } else { raw.trim().to_string() }),
    }
}

/// Live editing state for one parameter.
#[derive(Debug, Clone)]
pub struct ParamState {
    pub selected: usize,
    /// One value slot per option (only used by `Input` options).
    pub values: Vec<String>,
}

impl ParamState {
    pub fn new(p: &Param) -> Self {
        Self {
            selected: p.default,
            values: p
                .options
                .iter()
                .enumerate()
                .map(|(i, o)| match o {
                    ParamOption::Input(k) => p
                        .initial_values
                        .get(i)
                        .and_then(|v| v.clone())
                        .unwrap_or_else(|| k.initial_value()),
                    ParamOption::Literal(_) => String::new(),
                })
                .collect(),
        }
    }
}

/// Current display/resolved value of a parameter; `None` if an input is still empty
/// and did not declare an explicit default (`{@type=default}`).
pub fn param_value(p: &Param, st: &ParamState) -> Option<String> {
    match p.options.get(st.selected)? {
        ParamOption::Literal(s) => Some(s.clone()),
        ParamOption::Input(_) => {
            let v = st.values.get(st.selected)?.trim();
            if !v.is_empty() {
                Some(v.to_string())
            } else if p.initial_values.get(st.selected).is_some_and(|d| d.is_some()) {
                Some(String::new())
            } else {
                None
            }
        }
    }
}

/// Resolves the template to a prompt, or `None` while required inputs are empty.
pub fn resolve(segs: &[Segment], states: &[ParamState]) -> Option<String> {
    let mut out = String::new();
    let mut pi = 0;
    for s in segs {
        match s {
            Segment::Text(t) => out.push_str(t),
            Segment::Param(p) => {
                out.push_str(&param_value(p, states.get(pi)?)?);
                pi += 1;
            }
        }
    }
    Some(out.trim().to_string())
}

/// Splits a static shell-style argument string into tokens, respecting single/double quotes.
pub fn split_shell_tokens(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut has_token = false;
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) if c == q => {
                quote = None;
            }
            Some(_) => {
                cur.push(c);
                has_token = true;
            }
            None => match c {
                '"' | '\'' => {
                    quote = Some(c);
                    has_token = true;
                }
                c if c.is_ascii_whitespace() => {
                    if has_token {
                        out.push(std::mem::take(&mut cur));
                        has_token = false;
                    }
                }
                _ => {
                    cur.push(c);
                    has_token = true;
                }
            },
        }
    }
    if has_token {
        out.push(cur);
    }
    out
}

/// Resolves a parameterised script argument template into structured `argv` tokens.
/// Each parameter value is spliced atomically into the current token so spaces/quotes
/// inside `@text` values are never split or shell-interpreted.
pub fn resolve_args(segs: &[Segment], states: &[ParamState]) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut has_token = false;
    let mut quote: Option<char> = None;
    let mut pi = 0;

    for seg in segs {
        match seg {
            Segment::Text(t) => {
                for c in t.chars() {
                    match quote {
                        Some(q) if c == q => {
                            quote = None;
                        }
                        Some(_) => {
                            cur.push(c);
                            has_token = true;
                        }
                        None => match c {
                            '"' | '\'' => {
                                quote = Some(c);
                                has_token = true;
                            }
                            c if c.is_ascii_whitespace() => {
                                if has_token {
                                    out.push(std::mem::take(&mut cur));
                                    has_token = false;
                                }
                            }
                            _ => {
                                cur.push(c);
                                has_token = true;
                            }
                        },
                    }
                }
            }
            Segment::Param(p) => {
                let val = param_value(p, states.get(pi)?)?;
                cur.push_str(&val);
                has_token = true;
                pi += 1;
            }
        }
    }
    if has_token {
        out.push(cur);
    }
    Some(out)
}

/// Flat, human-readable version of a template using the defaults (for menus/copy).
pub fn default_text(src: &str) -> String {
    let segs = parse_template(src);
    let mut out = String::new();
    for s in &segs {
        match s {
            Segment::Text(t) => out.push_str(t),
            Segment::Param(p) => match &p.options[p.default] {
                ParamOption::Literal(l) => out.push_str(l),
                ParamOption::Input(k) => {
                    if let Some(Some(init)) = p.initial_values.get(p.default) {
                        if !init.is_empty() {
                            out.push_str(init);
                        } else {
                            out.push('{');
                            out.push_str(&k.placeholder());
                            out.push('}');
                        }
                    } else {
                        out.push('{');
                        out.push_str(&k.placeholder());
                        out.push('}');
                    }
                }
            },
        }
    }
    out.trim().to_string()
}

pub fn fmt_num(v: f64) -> String {
    if (v - v.round()).abs() < 1e-9 {
        format!("{}", v.round() as i64)
    } else {
        let s = format!("{v:.2}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

// ---------------------------------------------------------------------------
// Colour helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rgba8 {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: f32,
}

impl Rgba8 {
    pub fn to_u32(self) -> u32 {
        ((self.r as u32) << 24) | ((self.g as u32) << 16) | ((self.b as u32) << 8) | ((self.a.clamp(0., 1.) * 255.0).round() as u32)
    }

    pub fn hex(self) -> String {
        if self.a < 0.999 {
            format!("#{:02x}{:02x}{:02x}{:02x}", self.r, self.g, self.b, (self.a * 255.0).round() as u8)
        } else {
            format!("#{:02x}{:02x}{:02x}", self.r, self.g, self.b)
        }
    }

    pub fn rgba_css(self) -> String {
        if self.a < 0.999 {
            format!("rgba({}, {}, {}, {})", self.r, self.g, self.b, fmt_num((self.a as f64 * 100.0).round() / 100.0))
        } else {
            format!("rgb({}, {}, {})", self.r, self.g, self.b)
        }
    }

    pub fn hsl_css(self) -> String {
        let (h, s, l) = rgb_to_hsl(self.r, self.g, self.b);
        format!("hsl({}, {}%, {}%)", h.round() as i32, (s * 100.0).round() as i32, (l * 100.0).round() as i32)
    }
}

/// Maps common CSS colour names to an approximate `Rgba8` for swatch dots on
/// option pills like `{*blue|red|green|@hex}`.
pub fn named_color(s: &str) -> Option<Rgba8> {
    let rgb = match s.trim().to_ascii_lowercase().as_str() {
        "red" | "crimson" => (239, 68, 68),
        "orange" | "coral" => (249, 115, 22),
        "amber" | "gold" => (245, 158, 11),
        "yellow" => (234, 179, 8),
        "lime" => (132, 204, 22),
        "green" | "emerald" => (34, 197, 94),
        "teal" => (20, 184, 166),
        "cyan" | "aqua" => (6, 182, 212),
        "sky" => (14, 165, 233),
        "blue" | "azure" => (59, 130, 246),
        "indigo" => (99, 102, 241),
        "violet" | "purple" => (168, 85, 247),
        "magenta" | "fuchsia" => (217, 70, 239),
        "pink" | "rose" => (236, 72, 153),
        "white" => (255, 255, 255),
        "black" => (24, 24, 27),
        "gray" | "grey" | "slate" | "neutral" => (161, 161, 170),
        "brown" => (161, 98, 7),
        _ => return None,
    };
    Some(Rgba8 { r: rgb.0, g: rgb.1, b: rgb.2, a: 1.0 })
}

pub fn parse_color_or_name(s: &str) -> Option<Rgba8> {
    parse_color(s).or_else(|| named_color(s))
}

pub fn parse_color(s: &str) -> Option<Rgba8> {
    let t = s.trim();
    if let Some(h) = t.strip_prefix('#') {
        return parse_hex_digits(h);
    }
    let lower = t.to_ascii_lowercase();
    let (args, has_alpha_fn) = if let Some(a) = lower.strip_prefix("rgba(") {
        (a, true)
    } else if let Some(a) = lower.strip_prefix("rgb(") {
        (a, false)
    } else {
        return None;
    };
    let args = args.strip_suffix(')')?;
    let parts: Vec<&str> = args.split(|c| c == ',' || c == '/' || c == ' ').map(str::trim).filter(|p| !p.is_empty()).collect();
    if parts.len() < 3 || parts.len() > 4 {
        return None;
    }
    let chan = |p: &str| -> Option<u8> {
        if let Some(pct) = p.strip_suffix('%') {
            let v: f32 = pct.parse().ok()?;
            Some((v.clamp(0., 100.) * 2.55).round() as u8)
        } else {
            let v: f32 = p.parse().ok()?;
            (0.0..=255.0).contains(&v).then(|| v.round() as u8)
        }
    };
    let a = match parts.get(3) {
        Some(p) => {
            if let Some(pct) = p.strip_suffix('%') {
                pct.parse::<f32>().ok()? / 100.0
            } else {
                p.parse::<f32>().ok()?
            }
        }
        None => 1.0,
    };
    let _ = has_alpha_fn;
    Some(Rgba8 { r: chan(parts[0])?, g: chan(parts[1])?, b: chan(parts[2])?, a: a.clamp(0., 1.) })
}

fn parse_hex_digits(h: &str) -> Option<Rgba8> {
    if !h.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let d = |i: usize| u8::from_str_radix(&h[i..i + 1], 16).ok().map(|v| v * 17);
    let dd = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).ok();
    match h.len() {
        3 => Some(Rgba8 { r: d(0)?, g: d(1)?, b: d(2)?, a: 1.0 }),
        4 => Some(Rgba8 { r: d(0)?, g: d(1)?, b: d(2)?, a: d(3)? as f32 / 255.0 }),
        6 => Some(Rgba8 { r: dd(0)?, g: dd(2)?, b: dd(4)?, a: 1.0 }),
        8 => Some(Rgba8 { r: dd(0)?, g: dd(2)?, b: dd(4)?, a: dd(6)? as f32 / 255.0 }),
        _ => None,
    }
}

pub fn rgb_to_hsv(r: u8, g: u8, b: u8) -> (f32, f32, f32) {
    let (r, g, b) = (r as f32 / 255., g as f32 / 255., b as f32 / 255.);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let d = max - min;
    let h = if d == 0. {
        0.
    } else if max == r {
        60. * (((g - b) / d).rem_euclid(6.))
    } else if max == g {
        60. * ((b - r) / d + 2.)
    } else {
        60. * ((r - g) / d + 4.)
    };
    let s = if max == 0. { 0. } else { d / max };
    (h, s, max)
}

pub fn hsv_to_rgb(h: f32, s: f32, v: f32) -> (u8, u8, u8) {
    let h = h.rem_euclid(360.);
    let c = v * s;
    let x = c * (1. - ((h / 60.) % 2. - 1.).abs());
    let m = v - c;
    let (r, g, b) = match (h / 60.) as i32 {
        0 => (c, x, 0.),
        1 => (x, c, 0.),
        2 => (0., c, x),
        3 => (0., x, c),
        4 => (x, 0., c),
        _ => (c, 0., x),
    };
    let f = |v: f32| ((v + m) * 255.).round().clamp(0., 255.) as u8;
    (f(r), f(g), f(b))
}

fn rgb_to_hsl(r: u8, g: u8, b: u8) -> (f32, f32, f32) {
    let (r, g, b) = (r as f32 / 255., g as f32 / 255., b as f32 / 255.);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) / 2.;
    let d = max - min;
    if d == 0. {
        return (0., 0., l);
    }
    let s = d / (1. - (2. * l - 1.).abs());
    let (h, _, _) = rgb_to_hsv((r * 255.) as u8, (g * 255.) as u8, (b * 255.) as u8);
    (h, s, l)
}

/// Finds CSS colour literals (`#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`) in `text`.
/// Short `#abc` forms must contain a letter so issue refs like `#123` are ignored.
pub fn find_colors(text: &str) -> Vec<(Range<usize>, Rgba8)> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let prev_ok = i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'&' || bytes[i - 1] == b'_');
        if bytes[i] == b'#' && prev_ok {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j].is_ascii_hexdigit() {
                j += 1;
            }
            let n = j - i - 1;
            let next_ok = j >= bytes.len() || !(bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_');
            let has_letter = text[i + 1..j].chars().any(|c| c.is_ascii_alphabetic());
            let len_ok = matches!(n, 6 | 8) || (matches!(n, 3 | 4) && has_letter);
            if next_ok && len_ok {
                if let Some(c) = parse_hex_digits(&text[i + 1..j]) {
                    out.push((i..j, c));
                    i = j;
                    continue;
                }
            }
        }
        if prev_ok && (bytes[i] == b'r' || bytes[i] == b'R') {
            let lower = text[i..].get(..5).map(|s| s.to_ascii_lowercase());
            if lower.as_deref() == Some("rgba(") || lower.as_deref().is_some_and(|s| s.starts_with("rgb(")) {
                if let Some(close) = text[i..].find(')') {
                    if close < 40 {
                        if let Some(c) = parse_color(&text[i..i + close + 1]) {
                            out.push((i..i + close + 1, c));
                            i += close + 1;
                            continue;
                        }
                    }
                }
            }
        }
        i += text[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
    }
    out
}

/// Glyph inserted before colour literals in rendered (read-only) text.
/// Stripped again from copied text by `strip_swatches`.
pub const SWATCH: &str = "\u{25A0}\u{200A}";

/// Stands in for `-` inside chips in rendered (read-only) text, so a token
/// like `@response-00001.md` never wraps at its hyphen. Copied text gets `-` back.
pub const NB_HYPHEN: char = '\u{2011}';

pub fn strip_swatches(s: &str) -> String {
    s.replace(SWATCH, "").replace(NB_HYPHEN, "-")
}

/// Swaps each `-` inside `within` for [`NB_HYPHEN`], remapping `ranges` and `within`.
pub fn nobreak_hyphens<T: Clone>(
    text: &str,
    within: &[Range<usize>],
    ranges: &[(Range<usize>, T)],
) -> (String, Vec<(Range<usize>, T)>, Vec<Range<usize>>) {
    let hits: Vec<usize> = text
        .match_indices('-')
        .map(|(i, _)| i)
        .filter(|i| within.iter().any(|r| r.contains(i)))
        .collect();
    if hits.is_empty() {
        return (text.to_string(), ranges.to_vec(), within.to_vec());
    }
    let grow = NB_HYPHEN.len_utf8() - 1;
    let map = |p: usize| p + grow * hits.iter().filter(|&&h| h < p).count();
    let mut out = String::with_capacity(text.len() + grow * hits.len());
    let mut last = 0;
    for &h in &hits {
        out.push_str(&text[last..h]);
        out.push(NB_HYPHEN);
        last = h + 1;
    }
    out.push_str(&text[last..]);
    let remapped = ranges.iter().map(|(r, t)| (map(r.start)..map(r.end), t.clone())).collect();
    let within = within.iter().map(|r| map(r.start)..map(r.end)).collect();
    (out, remapped, within)
}

/// Inserts a swatch glyph before every colour literal, remapping existing
/// style ranges. Returns the new text, the remapped ranges, and for each swatch
/// the (new) range covering glyph + literal along with the colour.
pub fn insert_swatches<T: Clone>(
    text: &str,
    ranges: &[(Range<usize>, T)],
    skip: &[Range<usize>],
) -> (String, Vec<(Range<usize>, T)>, Vec<(Range<usize>, usize, Rgba8)>) {
    let found: Vec<(Range<usize>, Rgba8)> = find_colors(text)
        .into_iter()
        .filter(|(r, _)| !skip.iter().any(|s| s.start < r.end && r.start < s.end))
        .collect();
    if found.is_empty() {
        return (text.to_string(), ranges.to_vec(), Vec::new());
    }
    let w = SWATCH.len();
    let starts: Vec<usize> = found.iter().map(|(r, _)| r.start).collect();
    let map_start = |p: usize| p + w * starts.iter().filter(|&&s| s <= p).count();
    let map_end = |p: usize| p + w * starts.iter().filter(|&&s| s < p).count();
    let mut out = String::with_capacity(text.len() + w * found.len());
    let mut last = 0;
    for (r, _) in &found {
        out.push_str(&text[last..r.start]);
        out.push_str(SWATCH);
        last = r.start;
    }
    out.push_str(&text[last..]);
    let remapped = ranges.iter().map(|(r, t)| (map_start(r.start)..map_end(r.end), t.clone())).collect();
    let swatches = found
        .iter()
        .map(|(r, c)| {
            let ns = map_start(r.start) - w;
            (ns..map_end(r.end), w, *c)
        })
        .collect();
    (out, remapped, swatches)
}

// ---------------------------------------------------------------------------
// Calendar helpers (no chrono dependency)
// ---------------------------------------------------------------------------

pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = m as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Days since the Unix epoch for "today" in local-ish (UTC) time.
pub fn today_days() -> i64 {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    secs.div_euclid(86_400)
}

/// 0 = Monday.
pub fn weekday(days: i64) -> u32 {
    ((days + 3).rem_euclid(7)) as u32
}

pub fn days_in_month(y: i64, m: u32) -> u32 {
    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    (days_from_civil(ny, nm, 1) - days_from_civil(y, m, 1)) as u32
}

pub fn format_date(days: i64) -> String {
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

pub fn parse_date(s: &str) -> Option<i64> {
    let mut it = s.trim().split('-');
    let y: i64 = it.next()?.parse().ok()?;
    let m: u32 = it.next()?.parse().ok()?;
    let d: u32 = it.next()?.parse().ok()?;
    ((1..=12).contains(&m) && d >= 1 && d <= days_in_month(y, m)).then(|| days_from_civil(y, m, d))
}

pub const MONTHS: [&str; 12] = [
    "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December",
];

pub fn parse_time(s: &str) -> Option<(u32, u32)> {
    let (h, m) = s.trim().split_once(':')?;
    let (h, m): (u32, u32) = (h.trim().parse().ok()?, m.trim().parse().ok()?);
    (h < 24 && m < 60).then_some((h, m))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_options_defaults_and_inputs() {
        let segs = parse_template("Change the {fill|outline} to {*blue|red|green|@hex/@rgba}.");
        assert_eq!(segs.len(), 5);
        let Segment::Param(p) = &segs[3] else { panic!() };
        assert_eq!(p.default, 0);
        assert_eq!(p.options[3], ParamOption::Input(InputKind::Color { alpha: true, prefer_rgba: false }));
        let states: Vec<ParamState> = segs
            .iter()
            .filter_map(|s| if let Segment::Param(p) = s { Some(ParamState::new(p)) } else { None })
            .collect();
        assert_eq!(resolve(&segs, &states).as_deref(), Some("Change the fill to blue."));
    }

    #[test]
    fn star_marks_default_and_range_parses() {
        let segs = parse_template("Pick {a|*b} at {@range(0,100)}%");
        let Segment::Param(p) = &segs[1] else { panic!() };
        assert_eq!(p.default, 1);
        let Segment::Param(r) = &segs[3] else { panic!() };
        assert_eq!(r.options[0], ParamOption::Input(InputKind::Range(0., 100.)));
        assert_eq!(default_text("Set {@text} to {x|*y}"), "Set {text} to y");
    }

    #[test]
    fn empty_input_blocks_resolution() {
        let segs = parse_template("Title {@text}");
        let Segment::Param(p) = &segs[1] else { panic!() };
        let mut st = vec![ParamState::new(p)];
        assert_eq!(resolve(&segs, &st), None);
        st[0].values[0] = "Hello".into();
        assert_eq!(resolve(&segs, &st).as_deref(), Some("Title Hello"));
    }

    #[test]
    fn resolves_script_args_atomically_without_splitting_param_spaces() {
        let segs = parse_template("--title {@text} --dur {@range(1,10)}s --plaque {*OPEN|CLOSED}");
        let mut states: Vec<ParamState> = segs
            .iter()
            .filter_map(|s| if let Segment::Param(p) = s { Some(ParamState::new(p)) } else { None })
            .collect();
        assert_eq!(resolve_args(&segs, &states), None);
        states[0].values[0] = "Joe's \"Best\" Café".into();
        states[1].values[0] = "6.2".into();
        states[2].selected = 1;
        assert_eq!(
            resolve_args(&segs, &states),
            Some(vec![
                "--title".into(),
                "Joe's \"Best\" Café".into(),
                "--dur".into(),
                "6.2s".into(),
                "--plaque".into(),
                "CLOSED".into(),
            ])
        );
    }

    #[test]
    fn parses_and_prefills_typed_input_defaults() {
        let segs = parse_template(
            "--top-line {@text=} --title {@text=THE GOLDEN OAK} --angle {@range(0,25)=5.5} --color {@hex=#f7d06b}",
        );
        let states: Vec<ParamState> = segs
            .iter()
            .filter_map(|s| if let Segment::Param(p) = s { Some(ParamState::new(p)) } else { None })
            .collect();
        assert_eq!(
            resolve_args(&segs, &states),
            Some(vec![
                "--top-line".into(),
                "".into(),
                "--title".into(),
                "THE GOLDEN OAK".into(),
                "--angle".into(),
                "5.5".into(),
                "--color".into(),
                "#f7d06b".into(),
            ])
        );
        assert_eq!(
            default_text("Set title to {@text=THE GOLDEN OAK}"),
            "Set title to THE GOLDEN OAK"
        );
    }

    #[test]
    fn finds_colours_and_skips_issue_refs() {
        let found = find_colors("Use #3b82f6, #fff or rgba(0, 0, 0, 0.5) — not #123 or a#bad");
        let lits: Vec<String> = found.iter().map(|(r, _)| r.clone()).map(|r| "Use #3b82f6, #fff or rgba(0, 0, 0, 0.5) — not #123 or a#bad"[r].to_string()).collect();
        assert_eq!(lits, vec!["#3b82f6", "#fff", "rgba(0, 0, 0, 0.5)"]);
        assert_eq!(found[2].1.a, 0.5);
    }

    #[test]
    fn swatch_insertion_remaps_ranges() {
        let text = "a `#ff0000` b";
        let code = 3..10; // "#ff0000"
        let (out, ranges, sw) = insert_swatches(text, &[(code, ())], &[]);
        assert_eq!(&out[ranges[0].0.clone()], "#ff0000");
        assert_eq!(&out[sw[0].0.clone()], format!("{SWATCH}#ff0000"));
        assert_eq!(strip_swatches(&out), text);

        let t = "a-b @x-y.md c-d";
        let (out, r, within) = nobreak_hyphens(t, &[4..11], &[(4..11, ())]);
        assert_eq!(out, "a-b @x\u{2011}y.md c-d");
        assert_eq!(&out[r[0].0.clone()], "@x\u{2011}y.md");
        assert_eq!(within, vec![r[0].0.clone()]);
        assert_eq!(strip_swatches(&out), t);
    }

    #[test]
    fn calendar_roundtrip() {
        let d = days_from_civil(2026, 12, 6);
        assert_eq!(civil_from_days(d), (2026, 12, 6));
        assert_eq!(weekday(d), 6); // Sunday
        assert_eq!(days_in_month(2028, 2), 29);
        assert_eq!(parse_date("2026-12-06"), Some(d));
    }
}
