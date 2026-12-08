//! `@` model mentions as stable handles: the Rust port of
//! `packages/protocol/src/mentions.ts` (same semantics; offsets here are
//! UTF-8 byte offsets where the TypeScript uses UTF-16 code units).
//!
//! A message names a model with a handle that holds its provider and model id,
//! so renaming a model (or giving it a nickname) never breaks an old message:
//!
//! ```text
//! @model:"claude-code/opus"            Opus 5.5 (Claude Code)
//! @model:"ollama/qwen3:9b#high"        at a reasoning level
//! @model:"remote:dev-1:ollama/qwen3"   a linked device's model
//! ```
//!
//! The composer shows a handle as an atomic pill with the model's label (its
//! nickname, else its display name, plus ` · <device>` for a linked device's
//! model). Its text holds the label; a side table of [`Pill`]s maps it back to
//! handles when sending ([`to_display`] / [`to_canonical`]).
//!
//! A message can also name a subagent instance (`@agent:"sub-<id>"`, shown as
//! `@Subagent #1`) or one of the user's devices (`@device:"<deviceId>"`, shown
//! as `@coi-sim`). A device mention never picks who answers.

use std::ops::Range;

use crate::protocol::{Mention, ModelInfo, ReasoningLevel};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelHandle {
    pub provider: String,
    pub model: String,
    pub reasoning: Option<ReasoningLevel>,
}

impl ModelHandle {
    pub fn of(m: &ModelInfo, reasoning: Option<ReasoningLevel>) -> Self {
        Self { provider: m.provider.clone(), model: m.id.clone(), reasoning }
    }
}

/// `@model:"`
pub const MODEL_HANDLE_PREFIX: &str = "@model:\"";

fn reasoning_from(s: &str) -> Option<ReasoningLevel> {
    Some(match s {
        "none" => ReasoningLevel::None,
        "low" => ReasoningLevel::Low,
        "medium" => ReasoningLevel::Medium,
        "high" => ReasoningLevel::High,
        "xhigh" => ReasoningLevel::Xhigh,
        _ => return None,
    })
}

fn reasoning_str(r: ReasoningLevel) -> &'static str {
    match r {
        ReasoningLevel::None => "none",
        ReasoningLevel::Low => "low",
        ReasoningLevel::Medium => "medium",
        ReasoningLevel::High => "high",
        ReasoningLevel::Xhigh => "xhigh",
    }
}

// Characters escaped as %XX: a provider can't hold "/", neither part '"', '#', '%' or whitespace.
fn enc(s: &str, slash: bool) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if c == '%' || c == '"' || c == '#' || (slash && c == '/') || c.is_whitespace() {
            let mut buf = [0u8; 4];
            for b in c.encode_utf8(&mut buf).bytes() {
                out.push_str(&format!("%{b:02X}"));
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// `decodeURIComponent`: `%XX` UTF-8 escapes; a malformed one is `None`.
fn dec(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The handle text for a model (`@model:"<provider>/<id>[#<reasoning>]"`).
pub fn format_model_handle(h: &ModelHandle) -> String {
    let level = h.reasoning.map(|r| format!("#{}", reasoning_str(r))).unwrap_or_default();
    format!("{MODEL_HANDLE_PREFIX}{}/{}{level}\"", enc(&h.provider, true), enc(&h.model, false))
}

/// Parses the inside of a handle's quotes (`claude-code/opus#high`).
fn parse_body(body: &str) -> Option<ModelHandle> {
    let slash = body.find('/')?;
    if slash == 0 {
        return None;
    }
    let mut rest = &body[slash + 1..];
    let mut reasoning = None;
    if let Some(hash) = rest.rfind('#') {
        reasoning = Some(reasoning_from(&rest[hash + 1..])?);
        rest = &rest[..hash];
    }
    let provider = dec(&body[..slash]).filter(|s| !s.is_empty())?;
    let model = dec(rest).filter(|s| !s.is_empty())?;
    Some(ModelHandle { provider, model, reasoning })
}

/// Parses a whole handle token (`@model:"…"`).
pub fn parse_model_handle(token: &str) -> Option<ModelHandle> {
    let body = token.strip_prefix(MODEL_HANDLE_PREFIX)?.strip_suffix('"')?;
    if body.is_empty() || body.contains(|c: char| c == '"' || c.is_whitespace()) {
        return None;
    }
    parse_body(body)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandleToken {
    pub range: Range<usize>,
    pub handle: ModelHandle,
}

/// Every handle in `text`, in order. A handle starts the text or follows whitespace or `(`.
pub fn scan_model_handles(text: &str) -> Vec<HandleToken> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(pos) = text[from..].find(MODEL_HANDLE_PREFIX) {
        let start = from + pos;
        let body_start = start + MODEL_HANDLE_PREFIX.len();
        let body_len: usize = text[body_start..].chars().take_while(|c| *c != '"' && !c.is_whitespace()).map(char::len_utf8).sum();
        let close = body_start + body_len;
        if body_len == 0 || !text[close..].starts_with('"') {
            from = start + 1;
            continue;
        }
        let end = close + 1;
        from = end;
        if text[..start].chars().next_back().is_some_and(|c| !(c.is_whitespace() || c == '(')) {
            continue;
        }
        if let Some(handle) = parse_body(&text[body_start..close]) {
            out.push(HandleToken { range: start..end, handle });
        }
    }
    out
}

/// Same provider and model (reasoning aside).
#[allow(dead_code)]
pub fn same_model(a: &ModelHandle, b: &ModelHandle) -> bool {
    a.provider == b.provider && a.model == b.model
}

/// The model a handle names, if it's in `models`.
pub fn model_for_handle<'a>(models: &'a [ModelInfo], h: &ModelHandle) -> Option<&'a ModelInfo> {
    models.iter().find(|m| m.provider == h.provider && m.id == h.model)
}

/// A model's name in pills and headers: its nickname, else its display name.
pub fn model_label(m: &ModelInfo) -> String {
    match m.nickname.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
        Some(n) => n.to_string(),
        None => m.display_name.clone(),
    }
}

/// The separator between a pill's model label and its device.
pub const DEVICE_SEP: &str = " · ";

/// What a pill reads (without the `@`): `Opus 5.5`, `Qwen 9B · coi-sim`.
pub fn pill_label(m: &ModelInfo) -> String {
    let label = model_label(m);
    match &m.device {
        Some(d) => format!("{label}{DEVICE_SEP}{}", d.name),
        None => label,
    }
}

/// A pill's label for a handle whose model isn't listed (gone, or on an offline device).
pub fn fallback_handle_label(h: &ModelHandle) -> String {
    h.model.split('/').filter(|s| !s.is_empty()).next_back().unwrap_or(&h.model).to_string()
}

/// Pill label for a handle against a model list.
pub fn handle_label(models: &[ModelInfo], h: &ModelHandle) -> String {
    model_for_handle(models, h).map(pill_label).unwrap_or_else(|| fallback_handle_label(h))
}

/// The mention that sends to a handle's model (the PWA's `mentionFor`).
pub fn mention_for_handle(models: &[ModelInfo], h: &ModelHandle) -> Mention {
    match model_for_handle(models, h) {
        Some(m) => Mention {
            agent: m.agent_alias.clone(),
            provider: Some(m.provider.clone()),
            model: Some(m.id.clone()),
            reasoning: m.supports_reasoning.then(|| m.clamp_reasoning(h.reasoning.unwrap_or(m.default_reasoning))),
        },
        None => Mention { agent: fallback_handle_label(h), provider: Some(h.provider.clone()), model: Some(h.model.clone()), reasoning: h.reasoning },
    }
}

/// The handles canonical `text` starts with (only whitespace, or a `,`/`:`
/// right after a handle, before each): they pick who answers.
pub fn leading_handles(text: &str) -> Vec<ModelHandle> {
    let mut out = Vec::new();
    let mut pos = 0;
    for t in scan_model_handles(text) {
        if !text[pos..t.range.start].chars().all(char::is_whitespace) {
            break;
        }
        let rest = &text[t.range.end..];
        let punct = usize::from(rest.starts_with(',') || rest.starts_with(':'));
        pos = t.range.end + punct;
        out.push(t.handle);
    }
    out
}

// ---------------------------------------------------------------------------
// Subagent instances (`@agent:"sub-<id>"`)
// ---------------------------------------------------------------------------

pub const AGENT_HANDLE_PREFIX: &str = "@agent:\"";
const SUB_PREFIX: &str = "@agent:\"sub-";

fn is_subagent_id_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// The handle for one of the session's subagents (`@agent:"sub-<id>"`).
pub fn format_agent_handle(subagent_id: &str) -> String {
    format!("{SUB_PREFIX}{subagent_id}\"")
}

/// The subagent id a whole handle token (`@agent:"sub-…"`) names.
pub fn parse_agent_handle(token: &str) -> Option<String> {
    let id = token.strip_prefix(SUB_PREFIX)?.strip_suffix('"')?;
    (!id.is_empty() && id.chars().all(is_subagent_id_char)).then(|| id.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentHandleToken {
    pub range: Range<usize>,
    pub subagent_id: String,
}

/// Every instance handle in `text`, in order (placed like model handles).
pub fn scan_agent_handles(text: &str) -> Vec<AgentHandleToken> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(pos) = text[from..].find(SUB_PREFIX) {
        let start = from + pos;
        let id_start = start + SUB_PREFIX.len();
        let id_len: usize = text[id_start..].chars().take_while(|c| is_subagent_id_char(*c)).map(char::len_utf8).sum();
        let close = id_start + id_len;
        if id_len == 0 || !text[close..].starts_with('"') {
            from = start + 1;
            continue;
        }
        let end = close + 1;
        from = end;
        if text[..start].chars().next_back().is_some_and(|c| !(c.is_whitespace() || c == '(')) {
            continue;
        }
        out.push(AgentHandleToken { range: start..end, subagent_id: text[id_start..close].to_string() });
    }
    out
}

// ---------------------------------------------------------------------------
// Devices (`@device:"<deviceId>"`)
// ---------------------------------------------------------------------------

pub const DEVICE_HANDLE_PREFIX: &str = "@device:\"";

/// Device ids are SafeIds: `[A-Za-z0-9_-]{1,64}` (`dev-…`, `ts-…`).
fn is_device_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.chars().all(is_subagent_id_char)
}

/// The handle for a device (`@device:"<deviceId>"`).
pub fn format_device_handle(device_id: &str) -> String {
    format!("{DEVICE_HANDLE_PREFIX}{device_id}\"")
}

/// The device id a whole handle token (`@device:"…"`) names.
pub fn parse_device_handle(token: &str) -> Option<String> {
    let id = token.strip_prefix(DEVICE_HANDLE_PREFIX)?.strip_suffix('"')?;
    is_device_id(id).then(|| id.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceHandleToken {
    pub range: Range<usize>,
    pub device_id: String,
}

/// Every device handle in `text`, in order (placed like model handles).
pub fn scan_device_handles(text: &str) -> Vec<DeviceHandleToken> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(pos) = text[from..].find(DEVICE_HANDLE_PREFIX) {
        let start = from + pos;
        let id_start = start + DEVICE_HANDLE_PREFIX.len();
        let id_len: usize = text[id_start..].chars().take_while(|c| is_subagent_id_char(*c)).map(char::len_utf8).sum();
        let close = id_start + id_len;
        if id_len == 0 || id_len > 64 || !text[close..].starts_with('"') {
            from = start + 1;
            continue;
        }
        let end = close + 1;
        from = end;
        if text[..start].chars().next_back().is_some_and(|c| !(c.is_whitespace() || c == '(')) {
            continue;
        }
        out.push(DeviceHandleToken { range: start..end, device_id: text[id_start..close].to_string() });
    }
    out
}

/// The device ids `text` names, each once, in order of first mention.
#[allow(dead_code)]
pub fn mentioned_devices(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for t in scan_device_handles(text) {
        if !out.contains(&t.device_id) {
            out.push(t.device_id);
        }
    }
    out
}

/// A device pill's label when the device isn't known (any more): its id.
pub fn fallback_device_label(device_id: &str) -> String {
    device_id.to_string()
}

/// A device pill's label: its name in `devices` (`(id, name)` pairs), else its id.
pub fn device_label<'a>(devices: impl IntoIterator<Item = (&'a str, &'a str)>, device_id: &str) -> String {
    devices
        .into_iter()
        .find(|(id, name)| *id == device_id && !name.is_empty())
        .map(|(_, name)| name.to_string())
        .unwrap_or_else(|| fallback_device_label(device_id))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnyHandle {
    Model(HandleToken),
    Agent(AgentHandleToken),
    Device(DeviceHandleToken),
}

impl AnyHandle {
    pub fn range(&self) -> Range<usize> {
        match self {
            AnyHandle::Model(t) => t.range.clone(),
            AnyHandle::Agent(t) => t.range.clone(),
            AnyHandle::Device(t) => t.range.clone(),
        }
    }
}

/// Model, instance and device handles together, in text order.
pub fn scan_handles(text: &str) -> Vec<AnyHandle> {
    let mut all: Vec<AnyHandle> = scan_model_handles(text).into_iter().map(AnyHandle::Model).collect();
    all.extend(scan_agent_handles(text).into_iter().map(AnyHandle::Agent));
    all.extend(scan_device_handles(text).into_iter().map(AnyHandle::Device));
    all.sort_by_key(|t| t.range().start);
    all
}

/// An instance's pill label: `Subagent #<n>`, numbered from 1 in spawn order
/// (`created_at`) among the session's subagents; `Subagent` when it isn't listed.
pub fn instance_label<'a>(subagents: impl IntoIterator<Item = (&'a str, &'a str)>, subagent_id: &str) -> String {
    let mut ordered: Vec<(&str, &str)> = subagents.into_iter().collect();
    ordered.sort_by(|a, b| a.1.cmp(b.1));
    match ordered.iter().position(|(id, _)| *id == subagent_id) {
        Some(ix) => format!("Subagent #{}", ix + 1),
        None => "Subagent".to_string(),
    }
}

// ---------------------------------------------------------------------------
// Display text (labels) <-> canonical text (handles)
// ---------------------------------------------------------------------------

/// An atomic pill in display text: `@<label>` at `start..end`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pill {
    pub start: usize,
    pub end: usize,
    /// The handle it stands for (`@model:"…"`).
    pub handle: String,
}

impl Pill {
    pub fn range(&self) -> Range<usize> {
        self.start..self.end
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DisplayText {
    pub text: String,
    pub pills: Vec<Pill>,
}

/// Canonical text → what an editor shows (`@Opus 5.5`) plus the pills over it.
/// Instance handles read `@Subagent`; see `to_display_with` to number them.
#[allow(dead_code)]
pub fn to_display(text: &str, label_for: impl Fn(&ModelHandle) -> String) -> DisplayText {
    to_display_with(text, label_for, |_| "Subagent".to_string())
}

/// `to_display` with labels for instance handles too (`@Subagent #1`);
/// device handles read their id (see [`to_display_all`]).
#[allow(dead_code)]
pub fn to_display_with(
    text: &str,
    label_for: impl Fn(&ModelHandle) -> String,
    instance_label_for: impl Fn(&str) -> String,
) -> DisplayText {
    to_display_all(text, label_for, instance_label_for, fallback_device_label)
}

/// `to_display` with labels for instance and device handles (`@coi-sim`).
pub fn to_display_all(
    text: &str,
    label_for: impl Fn(&ModelHandle) -> String,
    instance_label_for: impl Fn(&str) -> String,
    device_label_for: impl Fn(&str) -> String,
) -> DisplayText {
    let mut pills = Vec::new();
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for t in scan_handles(text) {
        out.push_str(&text[at..t.range().start]);
        let shown = match &t {
            AnyHandle::Model(m) => format!("@{}", label_for(&m.handle)),
            AnyHandle::Agent(a) => format!("@{}", instance_label_for(&a.subagent_id)),
            AnyHandle::Device(d) => format!("@{}", device_label_for(&d.device_id)),
        };
        pills.push(Pill { start: out.len(), end: out.len() + shown.len(), handle: text[t.range()].to_string() });
        out.push_str(&shown);
        at = t.range().end;
    }
    out.push_str(&text[at..]);
    DisplayText { text: out, pills }
}

/// Display text + pills → the canonical text to send or save (each pill back to its handle).
pub fn to_canonical(text: &str, pills: &[Pill]) -> String {
    let mut sorted: Vec<&Pill> = pills.iter().collect();
    sorted.sort_by_key(|p| p.start);
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for p in sorted {
        if p.start < at || p.end > text.len() || !text.is_char_boundary(p.start) || !text.is_char_boundary(p.end) {
            continue;
        }
        out.push_str(&text[at..p.start]);
        out.push_str(&p.handle);
        at = p.end;
    }
    out.push_str(&text[at..]);
    out
}

/// Inserts a pill for `handle` (shown as `@label`) over `start..end`, plus a space after it.
pub fn insert_pill(d: &DisplayText, start: usize, end: usize, handle: &str, label: &str) -> (DisplayText, usize) {
    let shown = format!("@{label}");
    let after = &d.text[end..];
    let pad = if after.starts_with(' ') { "" } else { " " };
    let text = format!("{}{shown}{pad}{after}", &d.text[..start]);
    let delta = (shown.len() + pad.len()) as isize - (end - start) as isize;
    let mut pills: Vec<Pill> = d
        .pills
        .iter()
        .filter(|p| p.end <= start || p.start >= end)
        .map(|p| if p.start >= end { shift(p, delta) } else { p.clone() })
        .collect();
    pills.push(Pill { start, end: start + shown.len(), handle: handle.to_string() });
    pills.sort_by_key(|p| p.start);
    (DisplayText { text, pills }, start + shown.len() + 1)
}

fn shift(p: &Pill, delta: isize) -> Pill {
    Pill { start: (p.start as isize + delta) as usize, end: (p.end as isize + delta) as usize, handle: p.handle.clone() }
}

/// The pill `ix` sits strictly inside, if any.
pub fn pill_around(pills: &[Pill], ix: usize) -> Option<&Pill> {
    pills.iter().find(|p| ix > p.start && ix < p.end)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Edge {
    Start,
    End,
}

/// Moves `ix` out of any pill, toward `prefer` (default the nearer edge).
pub fn snap_out_of_pill(pills: &[Pill], ix: usize, prefer: Option<Edge>) -> usize {
    let Some(p) = pill_around(pills, ix) else { return ix };
    match prefer {
        Some(Edge::Start) => p.start,
        Some(Edge::End) => p.end,
        None => {
            if ix - p.start <= p.end - ix {
                p.start
            } else {
                p.end
            }
        }
    }
}

/// Widens an edit range so it never cuts a pill: any pill it touches inside is
/// taken whole. An empty range inside a pill moves to the pill's end.
pub fn widen_to_pills(pills: &[Pill], start: usize, end: usize) -> Range<usize> {
    if start == end {
        return match pill_around(pills, start) {
            Some(p) => p.end..p.end,
            None => start..end,
        };
    }
    let (mut s, mut e) = (start, end);
    for p in pills {
        if p.end > s && p.start < e {
            s = s.min(p.start);
            e = e.max(p.end);
        }
    }
    s..e
}

/// The range a backspace (or `forward` delete) removes when it lands on a pill edge.
pub fn pill_delete_range(pills: &[Pill], cursor: usize, forward: bool) -> Option<Range<usize>> {
    pills
        .iter()
        .find(|x| (if forward { x.start == cursor } else { x.end == cursor }) || (cursor > x.start && cursor < x.end))
        .map(Pill::range)
}

/// Applies a replacement of `start..end` by `insert` to display text, keeping
/// pills atomic (a cut pill goes whole; typing inside one lands after it).
pub fn replace_display(d: &DisplayText, start: usize, end: usize, insert: &str) -> (DisplayText, usize) {
    let r = widen_to_pills(&d.pills, start, end);
    let text = format!("{}{insert}{}", &d.text[..r.start], &d.text[r.end..]);
    let delta = insert.len() as isize - r.len() as isize;
    let pills = d
        .pills
        .iter()
        .filter(|p| p.end <= r.start || p.start >= r.end)
        .map(|p| if p.start >= r.end { shift(p, delta) } else { p.clone() })
        .collect();
    (DisplayText { text, pills }, r.start + insert.len())
}

/// For editors that only report the new value: works out what changed between
/// `prev.text` and `next` (using the caret after the edit to place it) and
/// keeps pills atomic, as [`replace_display`] does. (The desktop editor
/// sees every edit, so only the PWA's textarea needs it; kept for parity.)
#[allow(dead_code)]
pub fn reconcile_pills(prev: &DisplayText, next: &str, caret_after: Option<usize>) -> (DisplayText, usize) {
    let a = prev.text.as_str();
    if a == next {
        return (prev.clone(), caret_after.unwrap_or(next.len()));
    }
    let (ab, nb) = (a.as_bytes(), next.as_bytes());
    let mut p = 0;
    let max_p = ab.len().min(nb.len());
    while p < max_p && ab[p] == nb[p] {
        p += 1;
    }
    if let Some(c) = caret_after {
        p = p.min(c);
    }
    while p > 0 && !(a.is_char_boundary(p) && next.is_char_boundary(p)) {
        p -= 1;
    }
    let mut s = 0;
    let max_s = ab.len().min(nb.len()) - p;
    while s < max_s && ab[ab.len() - 1 - s] == nb[nb.len() - 1 - s] {
        s += 1;
    }
    if let Some(c) = caret_after {
        s = s.min(next.len().saturating_sub(c));
    }
    while s > 0 && !(a.is_char_boundary(a.len() - s) && next.is_char_boundary(next.len() - s)) {
        s -= 1;
    }
    let old_end = a.len() - s;
    replace_display(prev, p, old_end, &next[p..next.len() - s])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::DeviceRef;

    fn h(provider: &str, model: &str, reasoning: Option<ReasoningLevel>) -> ModelHandle {
        ModelHandle { provider: provider.into(), model: model.into(), reasoning }
    }

    fn model(provider: &str, id: &str, name: &str) -> ModelInfo {
        serde_json::from_value(serde_json::json!({
            "id": id, "provider": provider, "transport": "x", "displayName": name, "agentAlias": "A",
            "contextWindow": 1000, "supportsReasoning": false, "defaultReasoning": "medium", "supportsPromptCache": false,
        }))
        .unwrap()
    }

    #[test]
    fn handles_round_trip() {
        for handle in [
            h("claude-code", "opus", None),
            h("ollama", "qwen3:9b", Some(ReasoningLevel::High)),
            h("remote:dev-1:ollama", "hf.co/x/y:Q4", None),
            h("weird/prov", "a \"b\" #c %d", Some(ReasoningLevel::Xhigh)),
        ] {
            let s = format_model_handle(&handle);
            assert!(!s[MODEL_HANDLE_PREFIX.len()..s.len() - 1].contains(['"', ' ']), "{s}");
            assert_eq!(parse_model_handle(&s), Some(handle.clone()), "{s}");
            assert_eq!(scan_model_handles(&format!("hi {s} there"))[0].handle, handle);
        }
        assert_eq!(format_model_handle(&h("claude-code", "opus", None)), "@model:\"claude-code/opus\"");
        assert_eq!(format_model_handle(&h("ollama", "q", Some(ReasoningLevel::High))), "@model:\"ollama/q#high\"");
        assert_eq!(parse_model_handle("@model:\"x/y#loud\""), None);
        assert_eq!(parse_model_handle("@model:\"/y\""), None);
        assert_eq!(parse_model_handle("@model:\"x/%ZZ\""), None);
    }

    #[test]
    fn legacy_text_has_no_handles() {
        assert!(scan_model_handles("@ClaudeCode fix it, mail a@model.com").is_empty());
        assert!(scan_model_handles("x@model:\"a/b\"").is_empty());
        assert_eq!(scan_model_handles("(@model:\"a/b\")").len(), 1);
        let d = to_display("@ClaudeCode #2 hello", |_| unreachable!());
        assert_eq!(d.text, "@ClaudeCode #2 hello");
        assert!(d.pills.is_empty());
    }

    #[test]
    fn labels_use_nickname_and_device() {
        let mut m = model("remote:coi:ollama", "qwen3:9b", "Qwen 9B");
        assert_eq!(pill_label(&m), "Qwen 9B");
        m.device = Some(DeviceRef { id: "coi".into(), name: "coi-sim".into() });
        assert_eq!(pill_label(&m), "Qwen 9B · coi-sim");
        m.nickname = Some("  Q ".into());
        assert_eq!(pill_label(&m), "Q · coi-sim");
        let models = vec![m];
        assert_eq!(handle_label(&models, &h("remote:coi:ollama", "qwen3:9b", None)), "Q · coi-sim");
        assert_eq!(handle_label(&models, &h("ollama", "hf.co/org/model", None)), "model");
    }

    #[test]
    fn display_and_canonical_round_trip() {
        let canon = "@model:\"claude-code/opus\" and @model:\"ollama/q#low\", go";
        let d = to_display(canon, |h| if h.model == "opus" { "Opus 5.5".into() } else { "Qwen".into() });
        assert_eq!(d.text, "@Opus 5.5 and @Qwen, go");
        assert_eq!(&d.text[d.pills[0].range()], "@Opus 5.5");
        assert_eq!(&d.text[d.pills[1].range()], "@Qwen");
        assert_eq!(to_canonical(&d.text, &d.pills), canon);
        assert_eq!(leading_handles(canon).len(), 1);
        assert_eq!(leading_handles("@model:\"a/b\", @model:\"c/d\" hi").len(), 2);
    }

    #[test]
    fn edits_keep_pills_atomic() {
        let d = to_display("hi @model:\"a/b\" there", |_| "Big Model".into());
        assert_eq!(d.text, "hi @Big Model there");
        let p = d.pills[0].clone();
        // Backspace at the pill's end, delete at its start: the whole pill.
        assert_eq!(pill_delete_range(&d.pills, p.end, false), Some(p.range()));
        assert_eq!(pill_delete_range(&d.pills, p.start, true), Some(p.range()));
        assert_eq!(pill_delete_range(&d.pills, p.start, false), None);
        // Typing inside lands after it.
        let (t, c) = replace_display(&d, p.start + 3, p.start + 3, "x");
        assert_eq!(t.text, "hi @Big Modelx there");
        assert_eq!(c, p.end + 1);
        assert_eq!(t.pills, d.pills);
        // A selection cutting it takes it whole.
        let (t, _) = replace_display(&d, 1, p.start + 2, "");
        assert_eq!(t.text, "h there");
        assert!(t.pills.is_empty());
        // Edits before it shift it.
        let (t, _) = replace_display(&d, 0, 2, "hello");
        assert_eq!(&t.text[t.pills[0].range()], "@Big Model");
        assert_eq!(snap_out_of_pill(&d.pills, p.start + 2, None), p.start);
        assert_eq!(snap_out_of_pill(&d.pills, p.end - 1, None), p.end);
        assert_eq!(snap_out_of_pill(&d.pills, p.start + 2, Some(Edge::End)), p.end);
        // Insert with a space after.
        let (t, c) = insert_pill(&DisplayText { text: "@op".into(), pills: vec![] }, 0, 3, "@model:\"a/b\"", "Opus");
        assert_eq!(t.text, "@Opus ");
        assert_eq!(c, 6);
        assert_eq!(t.pills[0].range(), 0..5);
    }

    #[test]
    fn reconcile_keeps_pills() {
        let d = to_display("@model:\"a/b\" hi", |_| "Opus".into());
        // Backspace inside the pill's label from a textarea: the pill goes whole.
        let (t, _) = reconcile_pills(&d, "@Opu hi", Some(4));
        assert_eq!(t.text, " hi");
        assert!(t.pills.is_empty());
        let (t, _) = reconcile_pills(&d, "@Opus hi!", Some(9));
        assert_eq!(t.pills, d.pills);
        assert_eq!(to_canonical(&t.text, &t.pills), "@model:\"a/b\" hi!");
    }

    #[test]
    fn instance_handles_mirror_the_protocol() {
        assert_eq!(format_agent_handle("a1b2c3"), "@agent:\"sub-a1b2c3\"");
        assert_eq!(parse_agent_handle("@agent:\"sub-a1b2c3\"").as_deref(), Some("a1b2c3"));
        assert_eq!(parse_agent_handle("@agent:\"main\""), None);
        let text = "ask @agent:\"sub-aaa\" and x@agent:\"sub-bbb\" then (@agent:\"sub-bbb\")";
        let ids: Vec<String> = scan_agent_handles(text).into_iter().map(|t| t.subagent_id).collect();
        assert_eq!(ids, vec!["aaa", "bbb"]);

        let subs = [("bbb", "2026-01-02"), ("aaa", "2026-01-01")];
        assert_eq!(instance_label(subs, "aaa"), "Subagent #1");
        assert_eq!(instance_label(subs, "bbb"), "Subagent #2");
        assert_eq!(instance_label(subs, "zzz"), "Subagent");
        let canonical = "@agent:\"sub-bbb\" ask @model:\"p/m\"";
        let d = to_display_with(canonical, |_| "M".into(), |id| instance_label(subs, id));
        assert_eq!(d.text, "@Subagent #2 ask @M");
        assert_eq!(to_canonical(&d.text, &d.pills), canonical);
        assert_eq!(to_display(canonical, |_| "M".into()).text, "@Subagent ask @M");
    }

    #[test]
    fn device_handles_mirror_the_protocol() {
        assert_eq!(format_device_handle("dev-a1b2"), "@device:\"dev-a1b2\"");
        assert_eq!(parse_device_handle("@device:\"dev-a1b2\"").as_deref(), Some("dev-a1b2"));
        assert_eq!(parse_device_handle("@device:\"ts-nAbC123CNTRL\"").as_deref(), Some("ts-nAbC123CNTRL"));
        assert_eq!(parse_device_handle("@device:\"bad id\""), None);
        assert_eq!(parse_device_handle("@device:\"\""), None);
        assert_eq!(parse_device_handle("@device:\"a/b\""), None);
        assert_eq!(parse_device_handle(&format!("@device:\"{}\"", "x".repeat(65))), None);
        let text = "on @device:\"dev-1\" and x@device:\"dev-2\" then (@device:\"dev-3\") @device:\"dev-1\"";
        let ids: Vec<String> = scan_device_handles(text).into_iter().map(|t| t.device_id).collect();
        assert_eq!(ids, vec!["dev-1", "dev-3", "dev-1"]);
        assert_eq!(mentioned_devices(text), vec!["dev-1", "dev-3"]);
        assert!(scan_device_handles("@device:\"bad id\"").is_empty());
    }

    #[test]
    fn device_labels_and_display() {
        let devices = [("dev-self", "cayd-pc"), ("dev-coi", "coi-sim")];
        assert_eq!(device_label(devices, "dev-coi"), "coi-sim");
        assert_eq!(device_label(devices, "dev-gone"), "dev-gone");
        let canonical = "@device:\"dev-coi\" ask @model:\"p/m\" about @device:\"dev-self\"";
        let d = to_display_all(canonical, |_| "M".into(), |_| "Subagent".into(), |id| device_label(devices, id));
        assert_eq!(d.text, "@coi-sim ask @M about @cayd-pc");
        let handles: Vec<&str> = d.pills.iter().map(|p| p.handle.as_str()).collect();
        assert_eq!(handles, vec!["@device:\"dev-coi\"", "@model:\"p/m\"", "@device:\"dev-self\""]);
        assert_eq!(to_canonical(&d.text, &d.pills), canonical);
        let kinds: Vec<&str> = scan_handles("@agent:\"sub-a\" @device:\"d\" @model:\"p/m\"")
            .iter()
            .map(|t| match t {
                AnyHandle::Model(_) => "model",
                AnyHandle::Agent(_) => "agent",
                AnyHandle::Device(_) => "device",
            })
            .collect();
        assert_eq!(kinds, vec!["agent", "device", "model"]);
        // Without a lookup a device reads as its id.
        assert_eq!(to_display("@device:\"dev-x\" hi", |_| "M".into()).text, "@dev-x hi");
    }

    #[test]
    fn a_leading_device_never_picks_a_model() {
        // A device first: the model after it is only named.
        assert!(leading_handles("@device:\"dev-1\" @model:\"p/m\" hi").is_empty());
        assert_eq!(leading_handles("@model:\"p/m\" @device:\"dev-1\" hi").len(), 1);
    }
}
