//! Interactive floating bubbles for parameterised follow-up links and colour swatches.

use std::cell::RefCell;
use std::ops::Range;
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui::prelude::FluentBuilder;
use gpui::{
    anchored, canvas, deferred, fill, point, px, rgba, size, Anchor as Corner, AnyElement, AppContext, Bounds,
    Context, Entity, FontWeight, Hsla, InteractiveElement, IntoElement, MouseButton,
    MouseDownEvent, MouseMoveEvent, MouseUpEvent, ParentElement, PathPromptOptions, Pixels, Point,
    SharedString, StatefulInteractiveElement, Styled,
};
use serde_json::json;

use crate::app::{popover_open_presence, popover_shadow, TeaCodeApp};
use crate::icons::{icon, Icon};
use crate::input::{TextInput, TextInputEvent};
use crate::prompt_link::{
    civil_from_days, days_from_civil, days_in_month, fmt_num, format_date, hsv_to_rgb,
    param_value, parse_color, parse_color_or_name, parse_date, parse_template, parse_time,
    resolve, resolve_args, rgb_to_hsv, today_days, weekday, InputKind, Param, ParamOption,
    ParamState, Rgba8, Segment, MONTHS,
};
use crate::theme::{colors, pill_bg, rim_light, tint, MONO_FONT};
use crate::widgets::div;

// ---------------------------------------------------------------------------
// Colour picker state & rendering
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColorFormat {
    Hex,
    Rgba,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColorDrag {
    Sv,
    Hue,
    Alpha,
}

#[derive(Clone)]
pub struct ColorPickerState {
    pub hue: f32,
    pub sat: f32,
    pub val: f32,
    pub alpha: f32,
    pub allow_alpha: bool,
    pub format: ColorFormat,
    pub dragging: Option<ColorDrag>,
    pub sv_bounds: Rc<RefCell<Bounds<Pixels>>>,
    pub hue_bounds: Rc<RefCell<Bounds<Pixels>>>,
    pub alpha_bounds: Rc<RefCell<Bounds<Pixels>>>,
    pub text_input: Entity<TextInput>,
    pub suppress_sync: bool,
}

const PRESET_COLORS: &[u32] = &[
    0xef4444ff, 0xf97316ff, 0xf59e0bff, 0xeab308ff, 0x22c55eff, 0x14b8a6ff, 0x06b6d4ff,
    0x3b82f6ff, 0x6366f1ff, 0xa855f7ff, 0xec4899ff, 0xf4f4f5ff, 0x18181bff,
];

impl ColorPickerState {
    pub fn new(
        initial: Rgba8,
        allow_alpha: bool,
        prefer_rgba: bool,
        text_input: Entity<TextInput>,
        cx: &mut Context<TeaCodeApp>,
    ) -> Self {
        let (h, s, v) = rgb_to_hsv(initial.r, initial.g, initial.b);
        let format = if prefer_rgba || (allow_alpha && initial.a < 0.999) {
            ColorFormat::Rgba
        } else {
            ColorFormat::Hex
        };
        let mut st = Self {
            hue: h,
            sat: s,
            val: v,
            alpha: if allow_alpha { initial.a } else { 1.0 },
            allow_alpha,
            format,
            dragging: None,
            sv_bounds: Rc::new(RefCell::new(Bounds::default())),
            hue_bounds: Rc::new(RefCell::new(Bounds::default())),
            alpha_bounds: Rc::new(RefCell::new(Bounds::default())),
            text_input,
            suppress_sync: false,
        };
        st.sync_text_from_hsv(cx);
        st
    }

    pub fn rgba(&self) -> Rgba8 {
        let (r, g, b) = hsv_to_rgb(self.hue, self.sat, self.val);
        Rgba8 { r, g, b, a: if self.allow_alpha { self.alpha } else { 1.0 } }
    }

    pub fn formatted(&self) -> String {
        let c = self.rgba();
        match self.format {
            ColorFormat::Hex => c.hex(),
            ColorFormat::Rgba => c.rgba_css(),
        }
    }

    pub fn set_from_rgba(&mut self, c: Rgba8, cx: &mut Context<TeaCodeApp>) {
        let (h, s, v) = rgb_to_hsv(c.r, c.g, c.b);
        if s > 0.001 {
            self.hue = h;
        }
        self.sat = s;
        self.val = v;
        self.alpha = if self.allow_alpha { c.a } else { 1.0 };
        self.sync_text_from_hsv(cx);
    }

    pub fn sync_text_from_hsv(&mut self, cx: &mut Context<TeaCodeApp>) {
        let s = self.formatted();
        self.suppress_sync = true;
        self.text_input.update(cx, |i, cx| {
            if i.value() != s {
                i.set_value(&s, cx);
            }
        });
        self.suppress_sync = false;
    }

    pub fn apply_text(&mut self, raw: &str) -> bool {
        if self.suppress_sync {
            return false;
        }
        let Some(c) = parse_color(raw) else { return false };
        let (h, s, v) = rgb_to_hsv(c.r, c.g, c.b);
        if s > 0.001 {
            self.hue = h;
        }
        self.sat = s;
        self.val = v;
        if self.allow_alpha {
            self.alpha = c.a;
        }
        if raw.trim().to_ascii_lowercase().starts_with("rgb") {
            self.format = ColorFormat::Rgba;
        } else if raw.trim().starts_with('#') {
            self.format = ColorFormat::Hex;
        }
        true
    }

    pub fn apply_drag(&mut self, pos: Point<Pixels>, cx: &mut Context<TeaCodeApp>) -> bool {
        let Some(drag) = self.dragging else { return false };
        match drag {
            ColorDrag::Sv => {
                let b = *self.sv_bounds.borrow();
                let w = f32::from(b.size.width).max(1.0);
                let h = f32::from(b.size.height).max(1.0);
                let x = ((f32::from(pos.x - b.origin.x)) / w).clamp(0.0, 1.0);
                let y = ((f32::from(pos.y - b.origin.y)) / h).clamp(0.0, 1.0);
                self.sat = x;
                self.val = 1.0 - y;
            }
            ColorDrag::Hue => {
                let b = *self.hue_bounds.borrow();
                let w = f32::from(b.size.width).max(1.0);
                let x = ((f32::from(pos.x - b.origin.x)) / w).clamp(0.0, 0.9999);
                self.hue = x * 360.0;
            }
            ColorDrag::Alpha => {
                let b = *self.alpha_bounds.borrow();
                let w = f32::from(b.size.width).max(1.0);
                let x = ((f32::from(pos.x - b.origin.x)) / w).clamp(0.0, 1.0);
                self.alpha = (x * 100.0).round() / 100.0;
            }
        }
        self.sync_text_from_hsv(cx);
        true
    }
}

// ---------------------------------------------------------------------------
// Standalone colour swatch bubble (from responses or chat box)
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub enum ColorBubbleTarget {
    /// Clicked a colour literal in an assistant response or user message.
    ReadOnly { original: String },
    /// Clicked a colour literal inside the chat composer; edits update it live.
    ChatInput { range: Range<usize> },
}

#[derive(Clone)]
pub struct ColorBubbleState {
    pub opened_at: Instant,
    pub anchor: Point<Pixels>,
    pub picker: ColorPickerState,
    pub target: ColorBubbleTarget,
}

// ---------------------------------------------------------------------------
// Attached per-response staging tray (staged prompts + applied script receipts)
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct StagedPromptItem {
    pub key: String,
    pub label: String,
    pub template: String,
    pub states: Vec<ParamState>,
    pub resolved: String,
}

#[derive(Clone)]
pub struct AppliedScriptReceipt {
    pub key: String,
    pub label: String,
    pub script_path: String,
    pub args_template: String,
    pub states: Vec<ParamState>,
    pub summary: String,
    pub ok: bool,
    pub error: Option<String>,
}

pub struct StagedResponseTray {
    pub items: Vec<StagedPromptItem>,
    pub applied_scripts: Vec<AppliedScriptReceipt>,
    pub note_input: Entity<TextInput>,
}

impl StagedResponseTray {
    pub fn is_empty(&self) -> bool {
        self.items.is_empty() && self.applied_scripts.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LiveScriptStatus {
    Idle,
    Pending,
    Running,
    Applied { duration_ms: Option<u64> },
    Error(String),
}

pub fn staged_item_key(label: &str, template: &str, script_path: Option<&str>) -> String {
    match script_path {
        Some(sp) => format!("script\0{sp}\0{label}\0{template}"),
        None => format!("prompt\0{label}\0{template}"),
    }
}

// ---------------------------------------------------------------------------
// Parameterised prompt / script link bubble
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct PromptBubbleState {
    pub opened_at: Instant,
    pub section_id: Option<String>,
    pub label: String,
    pub template: String,
    pub script_path: Option<String>,
    pub segments: Vec<Segment>,
    pub states: Vec<ParamState>,
    pub active_param: usize,
    pub anchor: Point<Pixels>,
    pub text_input: Entity<TextInput>,
    pub color_picker: ColorPickerState,
    pub range_bounds: Rc<RefCell<Bounds<Pixels>>>,
    pub dragging_range: bool,
    pub cal_year: i64,
    pub cal_month: u32,
    pub suppress_text_sync: bool,
    pub live_apply_gen: u64,
    pub live_status: LiveScriptStatus,
    pub last_applied_args: Option<Vec<String>>,
    pub last_exit_code: Option<i32>,
    pub last_stderr: Option<String>,
    pub recorded_note_args: Option<Vec<String>>,
}

impl PromptBubbleState {
    pub fn is_script(&self) -> bool {
        self.script_path.is_some()
    }

    pub fn param_at(&self, idx: usize) -> Option<&Param> {
        self.segments
            .iter()
            .filter_map(|s| match s {
                Segment::Param(p) => Some(p),
                _ => None,
            })
            .nth(idx)
    }

    pub fn active_input_kind(&self) -> Option<InputKind> {
        let p = self.param_at(self.active_param)?;
        let st = self.states.get(self.active_param)?;
        match p.options.get(st.selected)? {
            ParamOption::Input(k) => Some(k.clone()),
            ParamOption::Literal(_) => None,
        }
    }

    pub fn resolved(&self) -> Option<String> {
        resolve(&self.segments, &self.states)
    }

    pub fn resolved_args(&self) -> Option<Vec<String>> {
        resolve_args(&self.segments, &self.states)
    }
}

// ---------------------------------------------------------------------------
// TeaCodeApp methods for opening, updating, and rendering both bubbles
// ---------------------------------------------------------------------------

impl TeaCodeApp {
    pub fn open_prompt_bubble(
        &mut self,
        section_id: Option<String>,
        label: String,
        template: String,
        script_path: Option<String>,
        anchor: Point<Pixels>,
        cx: &mut Context<Self>,
    ) {
        self.close_prompt_bubble(cx);
        self.color_bubble = None;
        self.context_menu = None;

        let segments = parse_template(&template);
        let default_states: Vec<ParamState> = segments
            .iter()
            .filter_map(|s| match s {
                Segment::Param(p) => Some(ParamState::new(p)),
                _ => None,
            })
            .collect();

        // Restore previously staged/applied parameter values when re-opening the same link.
        let key = staged_item_key(&label, &template, script_path.as_deref());
        let restored = section_id.as_deref().and_then(|sid| {
            let tray = self.staged_trays.get(sid)?;
            if script_path.is_some() {
                tray.applied_scripts
                    .iter()
                    .find(|r| r.key == key)
                    .map(|r| r.states.clone())
            } else {
                tray.items
                    .iter()
                    .find(|i| i.key == key)
                    .map(|i| i.states.clone())
            }
        });
        let states = match restored {
            Some(prev) if prev.len() == default_states.len() => prev,
            _ => default_states,
        };

        // Pick the first unfilled input param as active, otherwise the first param.
        let mut active_param = 0;
        let mut pi = 0;
        for s in &segments {
            if let Segment::Param(p) = s {
                if param_value(p, &states[pi]).is_none() {
                    active_param = pi;
                    break;
                }
                pi += 1;
            }
        }

        let text_input = cx.new(|cx| TextInput::new("Value…", false, cx));
        let color_input = cx.new(|cx| TextInput::new("#3b82f6", false, cx));

        cx.subscribe(&text_input, |this, _, ev, cx| match ev {
            TextInputEvent::Changed(val) => {
                let mut mutated = false;
                if let Some(b) = &mut this.prompt_bubble {
                    if !b.suppress_text_sync {
                        let pi = b.active_param;
                        if let Some(st) = b.states.get_mut(pi) {
                            let sel = st.selected;
                            if let Some(slot) = st.values.get_mut(sel) {
                                *slot = val.clone();
                                mutated = true;
                            }
                        }
                    }
                }
                if mutated {
                    this.schedule_script_live_apply(cx);
                    cx.notify();
                }
            }
            TextInputEvent::Submit(_) => {
                this.submit_prompt_bubble(false, cx);
            }
            _ => {}
        })
        .detach();

        cx.subscribe(&color_input, |this, _, ev, cx| match ev {
            TextInputEvent::Changed(val) => {
                let mut mutated = false;
                if let Some(b) = &mut this.prompt_bubble {
                    if b.color_picker.apply_text(val) {
                        let pi = b.active_param;
                        if let Some(st) = b.states.get_mut(pi) {
                            let sel = st.selected;
                            if let Some(slot) = st.values.get_mut(sel) {
                                *slot = val.trim().to_string();
                                mutated = true;
                            }
                        }
                    }
                }
                if mutated {
                    this.schedule_script_live_apply(cx);
                    cx.notify();
                }
            }
            TextInputEvent::Submit(_) => {
                this.submit_prompt_bubble(false, cx);
            }
            _ => {}
        })
        .detach();

        let (cal_year, cal_month, _) = civil_from_days(today_days());
        let color_picker = ColorPickerState::new(
            Rgba8 { r: 59, g: 130, b: 246, a: 1.0 },
            true,
            false,
            color_input,
            cx,
        );

        self.prompt_bubble = Some(PromptBubbleState {
            opened_at: Instant::now(),
            section_id,
            label,
            template,
            script_path,
            segments,
            states,
            active_param,
            anchor,
            text_input,
            color_picker,
            range_bounds: Rc::new(RefCell::new(Bounds::default())),
            dragging_range: false,
            cal_year,
            cal_month,
            suppress_text_sync: false,
            live_apply_gen: 0,
            live_status: LiveScriptStatus::Idle,
            last_applied_args: None,
            last_exit_code: None,
            last_stderr: None,
            recorded_note_args: None,
        });
        self.sync_prompt_bubble_editor(cx);
        cx.notify();
    }

    pub fn open_color_bubble(
        &mut self,
        color: Rgba8,
        anchor: Point<Pixels>,
        target: ColorBubbleTarget,
        cx: &mut Context<Self>,
    ) {
        self.prompt_bubble = None;
        self.context_menu = None;

        let prefer_rgba = match &target {
            ColorBubbleTarget::ReadOnly { original } => {
                original.trim().to_ascii_lowercase().starts_with("rgb")
            }
            ColorBubbleTarget::ChatInput { range } => self
                .chat_input
                .read(cx)
                .value()
                .get(range.clone())
                .is_some_and(|s| s.trim().to_ascii_lowercase().starts_with("rgb")),
        };

        let color_input = cx.new(|cx| TextInput::new("#3b82f6", false, cx));
        cx.subscribe(&color_input, |this, _, ev, cx| match ev {
            TextInputEvent::Changed(val) => {
                let mut updated = None;
                if let Some(cb) = &mut this.color_bubble {
                    if cb.picker.apply_text(val) {
                        updated = Some(val.trim().to_string());
                    }
                }
                if let Some(new_str) = updated {
                    this.apply_color_bubble_to_chat(&new_str, cx);
                    cx.notify();
                }
            }
            TextInputEvent::Submit(_) => {
                this.color_bubble = None;
                cx.notify();
            }
            _ => {}
        })
        .detach();

        let picker = ColorPickerState::new(color, true, prefer_rgba, color_input, cx);
        self.color_bubble = Some(ColorBubbleState { opened_at: Instant::now(), anchor, picker, target });
        cx.notify();
    }

    fn apply_color_bubble_to_chat(&mut self, formatted: &str, cx: &mut Context<Self>) {
        let Some(cb) = &mut self.color_bubble else { return };
        let ColorBubbleTarget::ChatInput { range } = &mut cb.target else { return };
        let old = range.clone();
        let new_end = old.start + formatted.len();
        let text_len = self.chat_input.read(cx).value().len();
        if old.start <= old.end && old.end <= text_len {
            self.chat_input.update(cx, |i, cx| i.replace_range(old, formatted, cx));
            *range = range.start..new_end;
        }
    }

    fn sync_prompt_bubble_editor(&mut self, cx: &mut Context<Self>) {
        let Some(b) = &mut self.prompt_bubble else { return };
        let Some(p) = b.param_at(b.active_param).cloned() else { return };
        let Some(st) = b.states.get_mut(b.active_param) else { return };
        let sel = st.selected;
        let current_val = st.values.get(sel).cloned().unwrap_or_default();

        if let Some(ParamOption::Input(kind)) = p.options.get(sel) {
            match kind {
                InputKind::Color { alpha, prefer_rgba } => {
                    b.color_picker.allow_alpha = *alpha;
                    b.color_picker.format = if *prefer_rgba {
                        ColorFormat::Rgba
                    } else {
                        ColorFormat::Hex
                    };
                    let parsed = parse_color(&current_val)
                        .unwrap_or(Rgba8 { r: 59, g: 130, b: 246, a: 1.0 });
                    b.color_picker.set_from_rgba(parsed, cx);
                    if current_val.is_empty() {
                        st.values[sel] = b.color_picker.formatted();
                    }
                }
                InputKind::Text(name) => {
                    let ph = format!("Enter {name}…");
                    b.suppress_text_sync = true;
                    b.text_input.update(cx, |i, cx| {
                        i.placeholder = ph.into();
                        i.set_value(&current_val, cx);
                    });
                    b.suppress_text_sync = false;
                }
                InputKind::Number => {
                    b.suppress_text_sync = true;
                    b.text_input.update(cx, |i, cx| {
                        i.placeholder = "0".into();
                        i.set_value(&current_val, cx);
                    });
                    b.suppress_text_sync = false;
                }
                InputKind::File => {
                    b.suppress_text_sync = true;
                    b.text_input.update(cx, |i, cx| {
                        i.placeholder = "Path to file…".into();
                        i.set_value(&current_val, cx);
                    });
                    b.suppress_text_sync = false;
                }
                InputKind::Date => {
                    let d = parse_date(&current_val).unwrap_or_else(today_days);
                    let (y, m, _) = civil_from_days(d);
                    b.cal_year = y;
                    b.cal_month = m;
                    if current_val.is_empty() {
                        st.values[sel] = format_date(d);
                    }
                }
                InputKind::Time => {
                    if current_val.is_empty() {
                        st.values[sel] = "09:00".into();
                    }
                }
                InputKind::Range(lo, hi) => {
                    if current_val.is_empty() {
                        st.values[sel] = fmt_num(((lo + hi) / 2.0).round());
                    }
                }
            }
        }
    }

    pub fn close_prompt_bubble(&mut self, cx: &mut Context<Self>) {
        let Some(b) = self.prompt_bubble.take() else { return };
        if let Some(script_path) = b.script_path {
            if let Some(args) = b.last_applied_args {
                if b.recorded_note_args.as_ref() != Some(&args) {
                    if let Some(sid) = self.active_session_id.clone() {
                        self.client.call(
                            "action.recordScriptNote",
                            "action.recordScriptNote",
                            json!({
                                "sessionId": sid,
                                "scriptPath": script_path,
                                "args": args,
                                "exitCode": b.last_exit_code.unwrap_or(0),
                                "stderr": b.last_stderr,
                            }),
                        );
                    }
                }
            }
        }
        cx.notify();
    }

    /// Schedules a debounced (~140ms) local script execution when the active bubble
    /// is a parameterised script link and all required parameters are filled.
    pub fn schedule_script_live_apply(&mut self, cx: &mut Context<Self>) {
        let Some(b) = &mut self.prompt_bubble else { return };
        if !b.is_script() {
            return;
        }
        let Some(args) = b.resolved_args() else { return };
        if b.last_applied_args.as_ref() == Some(&args) && matches!(b.live_status, LiveScriptStatus::Applied { .. }) {
            return;
        }
        b.live_apply_gen = b.live_apply_gen.wrapping_add(1);
        let gen = b.live_apply_gen;
        b.live_status = LiveScriptStatus::Pending;

        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(140)).await;
            let _ = this.update(cx, |app, cx| {
                let Some(b) = &mut app.prompt_bubble else { return };
                if b.live_apply_gen != gen {
                    return;
                }
                let Some(script_path) = b.script_path.clone() else { return };
                let Some(args) = b.resolved_args() else { return };
                let Some(sid) = app.active_session_id.clone() else { return };
                b.live_status = LiveScriptStatus::Running;
                b.last_applied_args = Some(args.clone());
                let rpc_key = format!("action.runScript.live:{gen}");
                app.client.call(
                    &rpc_key,
                    "action.runScript",
                    json!({
                        "sessionId": sid,
                        "scriptPath": script_path,
                        "args": args,
                        "inline": true,
                        "recordNote": false,
                    }),
                );
                cx.notify();
            });
        })
        .detach();
    }

    pub fn handle_live_script_result(
        &mut self,
        gen: u64,
        val: &serde_json::Value,
        cx: &mut Context<Self>,
    ) {
        let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        let exit_code = val.get("exitCode").and_then(|v| v.as_i64()).map(|c| c as i32);
        let duration_ms = val.get("durationMs").and_then(|v| v.as_u64());
        let stderr = val
            .get("stderr")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let receipt_info = if let Some(b) = &mut self.prompt_bubble {
            if b.live_apply_gen == gen || gen == 0 {
                b.last_exit_code = exit_code;
                b.last_stderr = stderr.clone();
                b.live_status = if ok {
                    LiveScriptStatus::Applied { duration_ms }
                } else {
                    LiveScriptStatus::Error(
                        stderr
                            .clone()
                            .unwrap_or_else(|| format!("exit {}", exit_code.unwrap_or(-1))),
                    )
                };
            }
            if let (Some(sec_id), Some(script_path), Some(args)) = (
                b.section_id.clone(),
                b.script_path.clone(),
                b.resolved_args(),
            ) {
                let summary = b.resolved().unwrap_or_else(|| args.join(" "));
                Some((
                    sec_id,
                    AppliedScriptReceipt {
                        key: staged_item_key(&b.label, &b.template, Some(&script_path)),
                        label: b.label.clone(),
                        script_path,
                        args_template: b.template.clone(),
                        states: b.states.clone(),
                        summary,
                        ok,
                        error: if ok { None } else { stderr.clone() },
                    },
                ))
            } else {
                None
            }
        } else {
            None
        };

        if let Some((sec_id, receipt)) = receipt_info {
            let tray = self.ensure_response_tray(&sec_id, cx);
            if let Some(existing) = tray.applied_scripts.iter_mut().find(|r| r.key == receipt.key) {
                *existing = receipt;
            } else {
                tray.applied_scripts.push(receipt);
            }
        }
        // Trigger a re-render so any embedded SVG/image whose mtime changed refreshes immediately.
        cx.notify();
    }

    pub fn ensure_response_tray(
        &mut self,
        section_id: &str,
        cx: &mut Context<Self>,
    ) -> &mut StagedResponseTray {
        if !self.staged_trays.contains_key(section_id) {
            let sec_key = section_id.to_string();
            let note_input = cx.new(|cx| TextInput::new("Add a note… (optional)", false, cx));
            cx.subscribe(&note_input, move |this, _, ev, cx| {
                if let TextInputEvent::Submit(_) = ev {
                    this.submit_response_tray(sec_key.clone(), cx);
                }
            })
            .detach();
            self.staged_trays.insert(
                section_id.to_string(),
                StagedResponseTray {
                    items: Vec::new(),
                    applied_scripts: Vec::new(),
                    note_input,
                },
            );
        }
        self.staged_trays.get_mut(section_id).unwrap()
    }

    pub fn submit_prompt_bubble(&mut self, send_now: bool, cx: &mut Context<Self>) {
        let Some(b) = self.prompt_bubble.as_ref() else { return };
        if let Some(script_path) = b.script_path.clone() {
            let Some(args) = b.resolved_args() else { return };
            let already_ran = b.last_applied_args.as_ref() == Some(&args)
                && matches!(b.live_status, LiveScriptStatus::Applied { .. });
            let summary = b.resolved().unwrap_or_else(|| args.join(" "));
            let sec_id = b.section_id.clone();
            let label = b.label.clone();
            let template = b.template.clone();
            let states = b.states.clone();
            let last_exit = b.last_exit_code;
            let last_stderr = b.last_stderr.clone();

            self.prompt_bubble = None;
            if let Some(sid) = self.active_session_id.clone() {
                if already_ran {
                    self.client.call(
                        "action.recordScriptNote",
                        "action.recordScriptNote",
                        json!({
                            "sessionId": sid,
                            "scriptPath": script_path,
                            "args": args,
                            "exitCode": last_exit.unwrap_or(0),
                            "stderr": last_stderr,
                        }),
                    );
                } else {
                    if let Some(sec_id) = sec_id {
                        let tray = self.ensure_response_tray(&sec_id, cx);
                        let key = staged_item_key(&label, &template, Some(&script_path));
                        let receipt = AppliedScriptReceipt {
                            key: key.clone(),
                            label,
                            script_path: script_path.clone(),
                            args_template: template,
                            states,
                            summary,
                            ok: true,
                            error: None,
                        };
                        if let Some(existing) = tray.applied_scripts.iter_mut().find(|r| r.key == key) {
                            *existing = receipt;
                        } else {
                            tray.applied_scripts.push(receipt);
                        }
                    }
                    self.client.call(
                        "action.runScript.live:0",
                        "action.runScript",
                        json!({
                            "sessionId": sid,
                            "scriptPath": script_path,
                            "args": args,
                            "inline": true,
                            "recordNote": true,
                        }),
                    );
                }
            }
            cx.notify();
            return;
        }

        let Some(resolved) = b.resolved() else { return };
        let section_id = b.section_id.clone();
        let label = b.label.clone();
        let template = b.template.clone();
        let states = b.states.clone();
        self.prompt_bubble = None;

        if send_now || section_id.is_none() {
            self.send_chat_message(resolved, cx);
        } else if let Some(sec_id) = section_id {
            let key = staged_item_key(&label, &template, None);
            let item = StagedPromptItem {
                key: key.clone(),
                label,
                template,
                states,
                resolved,
            };
            let tray = self.ensure_response_tray(&sec_id, cx);
            if let Some(existing) = tray.items.iter_mut().find(|i| i.key == key) {
                *existing = item;
            } else {
                tray.items.push(item);
            }
        }
        cx.notify();
    }

    pub fn submit_response_tray(&mut self, section_id: String, cx: &mut Context<Self>) {
        let Some(tray) = self.staged_trays.get_mut(&section_id) else { return };
        if tray.items.is_empty() {
            return;
        }
        let items = std::mem::take(&mut tray.items);
        let note = tray.note_input.read(cx).value().trim().to_string();
        tray.note_input.update(cx, |i, cx| i.clear(cx));
        if tray.is_empty() {
            self.staged_trays.remove(&section_id);
        }

        let message = if items.len() == 1 && note.is_empty() {
            items[0].resolved.clone()
        } else {
            let mut parts: Vec<String> = items
                .into_iter()
                .map(|i| format!("- {}", i.resolved))
                .collect();
            if !note.is_empty() {
                parts.push(String::new());
                parts.push(note);
            }
            parts.join("\n")
        };
        self.send_chat_message(message, cx);
        cx.notify();
    }

    fn browse_prompt_file(&mut self, cx: &mut Context<Self>) {
        let rx = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some("Select a file".into()),
        });
        cx.spawn(async move |this, cx| {
            let Ok(Ok(Some(paths))) = rx.await else { return };
            let Some(path) = paths.into_iter().next() else { return };
            let _ = this.update(cx, |app, cx| {
                let s = path.to_string_lossy().to_string();
                if let Some(b) = &mut app.prompt_bubble {
                    let pi = b.active_param;
                    if let Some(st) = b.states.get_mut(pi) {
                        let sel = st.selected;
                        if let Some(slot) = st.values.get_mut(sel) {
                            *slot = s.clone();
                        }
                    }
                    b.suppress_text_sync = true;
                    b.text_input.update(cx, |i, cx| i.set_value(&s, cx));
                    b.suppress_text_sync = false;
                }
                app.schedule_script_live_apply(cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn update_prompt_range_from_pos(&mut self, pos: Point<Pixels>, lo: f64, hi: f64) {
        let Some(b) = &mut self.prompt_bubble else { return };
        let bounds = *b.range_bounds.borrow();
        let w = f32::from(bounds.size.width).max(1.0);
        let frac = ((f32::from(pos.x - bounds.origin.x)) / w).clamp(0.0, 1.0) as f64;
        let val = lo + frac * (hi - lo);
        let rounded = if (hi - lo) >= 10.0 {
            val.round()
        } else {
            (val * 10.0).round() / 10.0
        };
        let pi = b.active_param;
        if let Some(st) = b.states.get_mut(pi) {
            let sel = st.selected;
            if let Some(slot) = st.values.get_mut(sel) {
                *slot = fmt_num(rounded);
            }
        }
    }

    // -----------------------------------------------------------------------
    // Rendering: Prompt Bubble
    // -----------------------------------------------------------------------

    pub fn render_prompt_bubble(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let b = self.prompt_bubble.as_ref()?;
        let presence = popover_open_presence(b.opened_at, &self.motion_live);
        Some(self.render_prompt_bubble_panel(b, true, presence, cx))
    }

    pub fn render_closing_prompt_bubble(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (b, presence) = self.prompt_bubble_track.closing(&self.motion_live)?;
        Some(self.render_prompt_bubble_panel(b, false, presence, cx))
    }

    fn render_prompt_bubble_panel(
        &self,
        b: &PromptBubbleState,
        live: bool,
        presence: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let resolved = b.resolved();
        let ready = resolved.is_some();

        // Build inline interactive sentence preview
        let mut sentence_els: Vec<AnyElement> = Vec::new();
        let mut pi = 0usize;
        for seg in &b.segments {
            match seg {
                Segment::Text(t) => {
                    // Split on spaces so prose wraps naturally around chips.
                    for part in t.split_inclusive(' ') {
                        if !part.is_empty() {
                            sentence_els.push(
                                div()
                                    .text_size(px(13.))
                                    .line_height(px(22.))
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(part.to_string())
                                    .into_any_element(),
                            );
                        }
                    }
                }
                Segment::Param(p) => {
                    let idx = pi;
                    pi += 1;
                    let st = &b.states[idx];
                    let active = idx == b.active_param;
                    let val = param_value(p, st);
                    let display = val
                        .clone()
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| match &p.options[st.selected] {
                            ParamOption::Literal(l) => l.clone(),
                            ParamOption::Input(k) => k.placeholder(),
                        });
                    let missing = val.is_none();
                    let swatch_col = val.as_deref().and_then(parse_color_or_name);

                    let chip_bg = if active {
                        tint(colors::ACCENT_BLUE(), 0.22)
                    } else if missing {
                        tint(colors::ACCENT_AMBER(), 0.12)
                    } else {
                        colors::BG_ACTIVE()
                    };
                    let chip_border = if active {
                        colors::ACCENT_BLUE()
                    } else if missing {
                        tint(colors::ACCENT_AMBER(), 0.55)
                    } else {
                        colors::BORDER_STRONG()
                    };
                    let chip_fg = if active {
                        colors::TEXT_PRIMARY()
                    } else if missing {
                        colors::ACCENT_AMBER()
                    } else {
                        colors::ACCENT_BLUE()
                    };

                    sentence_els.push(
                        div()
                            .id(SharedString::from(format!("pb-chip-{idx}")))
                            .mx(px(2.))
                            .my(px(1.))
                            .px(px(7.))
                            .py(px(1.5))
                            .rounded(px(6.))
                            .bg(chip_bg)
                            .border_1()
                            .border_color(chip_border)
                            .flex()
                            .items_center()
                            .gap(px(5.))
                            .text_size(px(12.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(chip_fg)
                            .cursor_pointer()
                            .hover(|s| s.border_color(colors::ACCENT_BLUE()))
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                if let Some(b) = &mut this.prompt_bubble {
                                    b.active_param = idx;
                                }
                                this.sync_prompt_bubble_editor(cx);
                                cx.notify();
                            }))
                            .when_some(swatch_col, |d, c| {
                                d.child(
                                    div()
                                        .size(px(10.))
                                        .rounded(px(3.))
                                        .bg(rgba(c.to_u32()))
                                        .border_1()
                                        .border_color(rgba(0xffffff40)),
                                )
                            })
                            .child(display)
                            .into_any_element(),
                    );
                }
            }
        }

        // Active parameter editor panel
        let editor_panel = self.render_active_param_editor(b, cx);

        deferred(
            anchored()
                .position(b.anchor)
                .anchor(Corner::TopLeft)
                .snap_to_window_with_margin(px(10.))
                .child(
                    div()
                        .id(if live { "prompt-bubble" } else { "prompt-bubble-closing" })
                        .relative()
                        .top(px((1.0 - presence) * -6.0))
                        .opacity(presence)
                        .when(live, |d| d.occlude())
                        .w(px(340.))
                        .rounded(px(12.))
                        .bg(colors::BG_POPOVER())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .shadow(popover_shadow(presence))
                        .flex()
                        .flex_col()
                        .child(rim_light(0.09))
                        .when(live, |d| {
                            d.on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                .on_mouse_down_out(cx.listener(|this, _ev, _w, cx| {
                                    this.close_prompt_bubble(cx);
                                }))
                                .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, _w, cx| {
                                    let mut changed = false;
                                    if let Some(b) = &mut this.prompt_bubble {
                                        if b.color_picker.dragging.is_some() {
                                            if ev.pressed_button == Some(MouseButton::Left) {
                                                if b.color_picker.apply_drag(ev.position, cx) {
                                                    let formatted = b.color_picker.formatted();
                                                    let pi = b.active_param;
                                                    if let Some(st) = b.states.get_mut(pi) {
                                                        let sel = st.selected;
                                                        if let Some(slot) = st.values.get_mut(sel) {
                                                            *slot = formatted;
                                                        }
                                                    }
                                                    changed = true;
                                                }
                                            } else {
                                                b.color_picker.dragging = None;
                                            }
                                        } else if b.dragging_range {
                                            if ev.pressed_button == Some(MouseButton::Left) {
                                                if let Some(InputKind::Range(lo, hi)) =
                                                    b.active_input_kind()
                                                {
                                                    this.update_prompt_range_from_pos(
                                                        ev.position,
                                                        lo,
                                                        hi,
                                                    );
                                                    changed = true;
                                                }
                                            } else {
                                                b.dragging_range = false;
                                            }
                                        }
                                    }
                                    if changed {
                                        this.schedule_script_live_apply(cx);
                                        cx.notify();
                                    }
                                }))
                                .on_mouse_up(
                                    MouseButton::Left,
                                    cx.listener(|this, _ev: &MouseUpEvent, _w, _cx| {
                                        if let Some(b) = &mut this.prompt_bubble {
                                            b.color_picker.dragging = None;
                                            b.dragging_range = false;
                                        }
                                    }),
                                )
                        })
                            // Header
                            .child({
                                let is_script = b.is_script();
                                div()
                                    .px(px(12.))
                                    .pt(px(10.))
                                    .pb(px(8.))
                                    .border_b_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(6.))
                                            .child(if is_script {
                                                icon(Icon::PlayFill, 12., colors::ACCENT_GREEN())
                                            } else {
                                                icon(Icon::Sparkle, 13., colors::ACCENT_BLUE())
                                            })
                                            .child(
                                                div()
                                                    .text_size(px(12.5))
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(colors::TEXT_PRIMARY())
                                                    .child(b.label.clone()),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .id("pb-close")
                                            .size(px(22.))
                                            .rounded(px(5.))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .hover(|s| s.bg(colors::BG_HOVER()))
                                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                                this.close_prompt_bubble(cx);
                                            }))
                                            .child(icon(Icon::X, 12., colors::TEXT_SECONDARY())),
                                    )
                            })
                            // Interactive sentence preview
                            .child(
                                div()
                                    .px(px(12.))
                                    .py(px(10.))
                                    .flex()
                                    .flex_wrap()
                                    .items_center()
                                    .children(sentence_els),
                            )
                            // Active parameter editor
                            .when_some(editor_panel, |d, panel| {
                                d.child(
                                    div()
                                        .mx(px(10.))
                                        .mb(px(10.))
                                        .p(px(10.))
                                        .rounded(px(8.))
                                        .bg(colors::BG_SURFACE())
                                        .border_1()
                                        .border_color(colors::BORDER_SUBTLE())
                                        .flex()
                                        .flex_col()
                                        .gap(px(8.))
                                        .child(panel),
                                )
                            })
                            // Footer
                            .child({
                                let is_script = b.is_script();
                                let already_staged = !is_script
                                    && b.section_id.as_deref().is_some_and(|sid| {
                                        let key = staged_item_key(&b.label, &b.template, None);
                                        self.staged_trays
                                            .get(sid)
                                            .is_some_and(|t| t.items.iter().any(|i| i.key == key))
                                    });
                                let (status_text, status_color) = if !ready {
                                    ("Fill highlighted fields".to_string(), colors::ACCENT_AMBER())
                                } else if is_script {
                                    match &b.live_status {
                                        LiveScriptStatus::Idle => {
                                            ("Updates live as you edit".to_string(), colors::TEXT_MUTED())
                                        }
                                        LiveScriptStatus::Pending | LiveScriptStatus::Running => {
                                            ("Applying…".to_string(), colors::ACCENT_AMBER())
                                        }
                                        LiveScriptStatus::Applied { duration_ms } => (
                                            match duration_ms {
                                                Some(ms) => format!("✓ Applied ({ms}ms)"),
                                                None => "✓ Applied".to_string(),
                                            },
                                            colors::ACCENT_GREEN(),
                                        ),
                                        LiveScriptStatus::Error(err) => (
                                            format!("Error: {}", err.chars().take(36).collect::<String>()),
                                            colors::ACCENT_RED(),
                                        ),
                                    }
                                } else {
                                    ("Enter to stage · Esc".to_string(), colors::TEXT_MUTED())
                                };
                                let primary_bg = if !ready {
                                    colors::BG_ACTIVE()
                                } else if is_script {
                                    colors::ACCENT_GREEN()
                                } else {
                                    colors::ACCENT_BLUE()
                                };
                                let primary_label = if is_script {
                                    "Done"
                                } else if already_staged {
                                    "Update"
                                } else {
                                    "Stage"
                                };

                                div()
                                    .px(px(12.))
                                    .py(px(9.))
                                    .border_t_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .gap(px(8.))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .truncate()
                                            .text_size(px(11.))
                                            .text_color(status_color)
                                            .child(status_text),
                                    )
                                    .child(
                                        div()
                                            .flex_shrink_0()
                                            .flex()
                                            .items_center()
                                            .gap(px(6.))
                                            .when(!is_script, |d| {
                                                d.child(
                                                    div()
                                                        .id("pb-send-now")
                                                        .px(px(9.))
                                                        .py(px(4.5))
                                                        .rounded(px(6.))
                                                        .bg(colors::BG_ELEVATED())
                                                        .border_1()
                                                        .border_color(colors::BORDER_SUBTLE())
                                                        .text_size(px(11.5))
                                                        .text_color(if ready {
                                                            colors::TEXT_SECONDARY()
                                                        } else {
                                                            colors::TEXT_MUTED()
                                                        })
                                                        .when(ready, |d| {
                                                            d.cursor_pointer()
                                                                .hover(|s| {
                                                                    s.bg(colors::BG_HOVER())
                                                                        .text_color(
                                                                            colors::TEXT_PRIMARY(),
                                                                        )
                                                                })
                                                                .on_click(cx.listener(
                                                                    |this, _ev, _w, cx| {
                                                                        this.submit_prompt_bubble(
                                                                            true, cx,
                                                                        );
                                                                    },
                                                                ))
                                                        })
                                                        .child("Send now"),
                                                )
                                            })
                                            .child(
                                                div()
                                                    .id("pb-primary")
                                                    .px(px(11.))
                                                    .py(px(4.5))
                                                    .rounded(px(6.))
                                                    .bg(primary_bg)
                                                    .flex()
                                                    .items_center()
                                                    .gap(px(5.))
                                                    .text_size(px(11.5))
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(if ready {
                                                        colors::BG_VOID()
                                                    } else {
                                                        colors::TEXT_MUTED()
                                                    })
                                                    .when(ready, |d| {
                                                        d.cursor_pointer()
                                                            .hover(move |s| {
                                                                s.bg(tint(primary_bg, 0.85))
                                                            })
                                                            .on_click(cx.listener(
                                                                |this, _ev, _w, cx| {
                                                                    this.submit_prompt_bubble(
                                                                        false, cx,
                                                                    );
                                                                },
                                                            ))
                                                    })
                                                    .child(icon(
                                                        if is_script {
                                                            Icon::Check
                                                        } else {
                                                            Icon::Plus
                                                        },
                                                        11.,
                                                        if ready {
                                                            colors::BG_VOID()
                                                        } else {
                                                            colors::TEXT_MUTED()
                                                        },
                                                    ))
                                                    .child(primary_label),
                                            ),
                                    )
                            }),
                    ),
            )
            .with_priority(7)
            .into_any_element()
    }

    fn render_active_param_editor(
        &self,
        b: &PromptBubbleState,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let p = b.param_at(b.active_param)?;
        let st = b.states.get(b.active_param)?;
        let pi = b.active_param;

        let mut parts: Vec<AnyElement> = Vec::new();

        // Option pills when there are multiple choices (`{a|b|c|@hex}`).
        if p.options.len() > 1 {
            let pills: Vec<AnyElement> = p
                .options
                .iter()
                .enumerate()
                .map(|(oi, opt)| {
                    let selected = oi == st.selected;
                    let (label, swatch) = match opt {
                        ParamOption::Literal(l) => (l.clone(), parse_color_or_name(l)),
                        ParamOption::Input(InputKind::Color { .. }) => {
                            let c = parse_color(&st.values[oi])
                                .unwrap_or_else(|| b.color_picker.rgba());
                            ("Custom".into(), Some(c))
                        }
                        ParamOption::Input(k) => (format!("Custom {}", k.placeholder()), None),
                    };
                    div()
                        .id(SharedString::from(format!("pb-opt-{pi}-{oi}")))
                        .px(px(9.))
                        .py(px(4.))
                        .rounded(px(6.))
                        .bg(if selected {
                            pill_bg(colors::ACCENT_BLUE())
                        } else {
                            colors::BG_ELEVATED()
                        })
                        .border_1()
                        .border_color(if selected {
                            colors::ACCENT_BLUE()
                        } else {
                            colors::BORDER_SUBTLE()
                        })
                        .flex()
                        .items_center()
                        .gap(px(5.))
                        .text_size(px(12.))
                        .font_weight(if selected {
                            FontWeight::MEDIUM
                        } else {
                            FontWeight::NORMAL
                        })
                        .text_color(if selected {
                            colors::ACCENT_BLUE()
                        } else {
                            colors::TEXT_SECONDARY()
                        })
                        .cursor_pointer()
                        .hover(|s| {
                            s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY())
                        })
                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                            if let Some(b) = &mut this.prompt_bubble {
                                if let Some(st) = b.states.get_mut(pi) {
                                    st.selected = oi;
                                }
                            }
                            this.sync_prompt_bubble_editor(cx);
                            this.schedule_script_live_apply(cx);
                            cx.notify();
                        }))
                        .when_some(swatch, |d, c| {
                            d.child(
                                div()
                                    .size(px(10.))
                                    .rounded(px(3.))
                                    .bg(rgba(c.to_u32()))
                                    .border_1()
                                    .border_color(rgba(0xffffff38)),
                            )
                        })
                        .child(label)
                        .into_any_element()
                })
                .collect();

            parts.push(div().flex().flex_wrap().gap(px(5.)).children(pills).into_any_element());
        }

        // Dynamic input control for the currently selected option.
        if let Some(ParamOption::Input(kind)) = p.options.get(st.selected) {
            let cur_val = st.values.get(st.selected).cloned().unwrap_or_default();
            let sel = st.selected;
            let control = match kind {
                InputKind::Color { .. } => self.render_color_picker_body(
                    &b.color_picker,
                    "pb-cp",
                    false,
                    cx,
                ),
                InputKind::Text(_) => div()
                    .w_full()
                    .px(px(8.))
                    .py(px(5.))
                    .rounded(px(6.))
                    .bg(colors::BG_ELEVATED())
                    .border_1()
                    .border_color(colors::BORDER_STRONG())
                    .text_size(px(12.5))
                    .child(b.text_input.clone())
                    .into_any_element(),
                InputKind::Number => {
                    let cur_num: f64 = cur_val.trim().parse().unwrap_or(0.0);
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .child(
                            div()
                                .id("pb-num-dec")
                                .size(px(26.))
                                .rounded(px(6.))
                                .bg(colors::BG_ELEVATED())
                                .border_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .flex()
                                .items_center()
                                .justify_center()
                                .text_size(px(14.))
                                .text_color(colors::TEXT_SECONDARY())
                                .cursor_pointer()
                                .hover(|s| {
                                    s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY())
                                })
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    let next = fmt_num(cur_num - 1.0);
                                    if let Some(b) = &mut this.prompt_bubble {
                                        if let Some(st) = b.states.get_mut(pi) {
                                            st.values[sel] = next.clone();
                                        }
                                        b.suppress_text_sync = true;
                                        b.text_input.update(cx, |i, cx| i.set_value(&next, cx));
                                        b.suppress_text_sync = false;
                                    }
                                    this.schedule_script_live_apply(cx);
                                    cx.notify();
                                }))
                                .child("−"),
                        )
                        .child(
                            div()
                                .flex_1()
                                .px(px(8.))
                                .py(px(4.5))
                                .rounded(px(6.))
                                .bg(colors::BG_ELEVATED())
                                .border_1()
                                .border_color(colors::BORDER_STRONG())
                                .text_size(px(12.5))
                                .child(b.text_input.clone()),
                        )
                        .child(
                            div()
                                .id("pb-num-inc")
                                .size(px(26.))
                                .rounded(px(6.))
                                .bg(colors::BG_ELEVATED())
                                .border_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .flex()
                                .items_center()
                                .justify_center()
                                .text_size(px(14.))
                                .text_color(colors::TEXT_SECONDARY())
                                .cursor_pointer()
                                .hover(|s| {
                                    s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY())
                                })
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    let next = fmt_num(cur_num + 1.0);
                                    if let Some(b) = &mut this.prompt_bubble {
                                        if let Some(st) = b.states.get_mut(pi) {
                                            st.values[sel] = next.clone();
                                        }
                                        b.suppress_text_sync = true;
                                        b.text_input.update(cx, |i, cx| i.set_value(&next, cx));
                                        b.suppress_text_sync = false;
                                    }
                                    this.schedule_script_live_apply(cx);
                                    cx.notify();
                                }))
                                .child("+"),
                        )
                        .into_any_element()
                }
                InputKind::Range(lo, hi) => {
                    let (lo, hi) = (*lo, *hi);
                    let val: f64 = cur_val
                        .trim()
                        .parse()
                        .unwrap_or((lo + hi) / 2.0)
                        .clamp(lo, hi);
                    let frac = ((val - lo) / (hi - lo).max(1e-9)).clamp(0.0, 1.0) as f32;
                    let bounds_ref = b.range_bounds.clone();

                    div()
                        .flex()
                        .flex_col()
                        .gap(px(6.))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .text_size(px(11.))
                                .text_color(colors::TEXT_MUTED())
                                .child(fmt_num(lo))
                                .child(
                                    div()
                                        .px(px(7.))
                                        .py(px(1.5))
                                        .rounded(px(5.))
                                        .bg(pill_bg(colors::ACCENT_BLUE()))
                                        .text_size(px(12.))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(colors::ACCENT_BLUE())
                                        .child(fmt_num(val)),
                                )
                                .child(fmt_num(hi)),
                        )
                        .child(
                            div()
                                .id("pb-range-track")
                                .w_full()
                                .h(px(20.))
                                .cursor_pointer()
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                                        if let Some(b) = &mut this.prompt_bubble {
                                            b.dragging_range = true;
                                        }
                                        this.update_prompt_range_from_pos(ev.position, lo, hi);
                                        this.schedule_script_live_apply(cx);
                                        cx.stop_propagation();
                                        cx.notify();
                                    }),
                                )
                                .child(
                                    canvas(
                                        move |bounds, _, _| {
                                            *bounds_ref.borrow_mut() = bounds;
                                            bounds
                                        },
                                        move |bounds, _, window, _| {
                                            let track_h = px(5.);
                                            let cy = bounds.origin.y + bounds.size.height / 2.0;
                                            let track = Bounds::new(
                                                point(bounds.origin.x, cy - track_h / 2.0),
                                                size(bounds.size.width, track_h),
                                            );
                                            window.paint_quad(
                                                fill(track, colors::BG_ACTIVE())
                                                    .corner_radii(px(3.)),
                                            );
                                            let fill_w = bounds.size.width * frac;
                                            let filled = Bounds::new(
                                                track.origin,
                                                size(fill_w.max(px(4.)), track_h),
                                            );
                                            window.paint_quad(
                                                fill(filled, colors::ACCENT_BLUE())
                                                    .corner_radii(px(3.)),
                                            );
                                            let thumb = px(13.);
                                            let tx = bounds.origin.x
                                                + (bounds.size.width - thumb) * frac;
                                            let tb = Bounds::new(
                                                point(tx, cy - thumb / 2.0),
                                                size(thumb, thumb),
                                            );
                                            window.paint_quad(
                                                fill(tb, colors::TEXT_PRIMARY())
                                                    .corner_radii(px(7.)),
                                            );
                                        },
                                    )
                                    .size_full(),
                                ),
                        )
                        .into_any_element()
                }
                InputKind::File => div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .px(px(8.))
                            .py(px(4.5))
                            .rounded(px(6.))
                            .bg(colors::BG_ELEVATED())
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .text_size(px(12.))
                            .child(b.text_input.clone()),
                    )
                    .child(
                        div()
                            .id("pb-browse-file")
                            .px(px(9.))
                            .py(px(5.))
                            .rounded(px(6.))
                            .bg(colors::BG_ELEVATED())
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .flex()
                            .items_center()
                            .gap(px(5.))
                            .text_size(px(11.5))
                            .text_color(colors::TEXT_PRIMARY())
                            .cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                this.browse_prompt_file(cx);
                            }))
                            .child(icon(Icon::Folder, 12.5, colors::ACCENT_BLUE()))
                            .child("Browse"),
                    )
                    .into_any_element(),
                InputKind::Date => self.render_date_picker(b, pi, sel, &cur_val, cx),
                InputKind::Time => self.render_time_picker(pi, sel, &cur_val, cx),
            };
            parts.push(control);
        }

        if parts.is_empty() {
            None
        } else {
            Some(div().flex().flex_col().gap(px(8.)).children(parts).into_any_element())
        }
    }

    fn render_date_picker(
        &self,
        b: &PromptBubbleState,
        pi: usize,
        sel: usize,
        cur_val: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let today = today_days();
        let selected_day = parse_date(cur_val);
        let (y, m) = (b.cal_year, b.cal_month);
        let first_wd = weekday(days_from_civil(y, m, 1)) as usize;
        let dim = days_in_month(y, m);
        let month_name = MONTHS[(m as usize).saturating_sub(1).min(11)];

        let quick: [(&str, i64); 3] = [
            ("Today", today),
            ("Tomorrow", today + 1),
            ("+7 days", today + 7),
        ];

        let mut cells: Vec<AnyElement> = Vec::with_capacity(42);
        for _ in 0..first_wd {
            cells.push(div().w(px(36.)).h(px(24.)).into_any_element());
        }
        for day in 1..=dim {
            let d = days_from_civil(y, m, day);
            let is_sel = selected_day == Some(d);
            let is_today = d == today;
            let formatted = format_date(d);
            cells.push(
                div()
                    .id(SharedString::from(format!("pb-day-{y}-{m}-{day}")))
                    .w(px(36.))
                    .h(px(24.))
                    .rounded(px(5.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(11.5))
                    .when(is_sel, |el| {
                        el.bg(colors::ACCENT_BLUE())
                            .text_color(colors::BG_VOID())
                            .font_weight(FontWeight::SEMIBOLD)
                    })
                    .when(!is_sel && is_today, |el| {
                        el.border_1()
                            .border_color(colors::ACCENT_BLUE())
                            .text_color(colors::ACCENT_BLUE())
                    })
                    .when(!is_sel && !is_today, |el| el.text_color(colors::TEXT_PRIMARY()))
                    .cursor_pointer()
                    .hover(|s| {
                        if is_sel {
                            s
                        } else {
                            s.bg(colors::BG_HOVER())
                        }
                    })
                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                        if let Some(b) = &mut this.prompt_bubble {
                            if let Some(st) = b.states.get_mut(pi) {
                                st.values[sel] = formatted.clone();
                            }
                        }
                        this.schedule_script_live_apply(cx);
                        cx.notify();
                    }))
                    .child(day.to_string())
                    .into_any_element(),
            );
        }

        let mut rows: Vec<AnyElement> = Vec::new();
        for chunk in cells.chunks(7) {
            // Drain via index isn't possible on slice of AnyElement; build rows directly below.
            let _ = chunk;
        }
        // Group cells into rows of 7
        let mut cell_iter = cells.into_iter();
        loop {
            let row: Vec<AnyElement> = cell_iter.by_ref().take(7).collect();
            if row.is_empty() {
                break;
            }
            rows.push(div().flex().items_center().gap(px(2.)).children(row).into_any_element());
        }

        div()
            .flex()
            .flex_col()
            .gap(px(6.))
            // Quick presets
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .children(quick.into_iter().map(|(lbl, d)| {
                        let fmt = format_date(d);
                        let active = selected_day == Some(d);
                        div()
                            .id(SharedString::from(format!("pb-qdate-{lbl}")))
                            .px(px(8.))
                            .py(px(3.))
                            .rounded(px(5.))
                            .bg(if active {
                                pill_bg(colors::ACCENT_BLUE())
                            } else {
                                colors::BG_ELEVATED()
                            })
                            .border_1()
                            .border_color(if active {
                                colors::ACCENT_BLUE()
                            } else {
                                colors::BORDER_SUBTLE()
                            })
                            .text_size(px(11.))
                            .text_color(if active {
                                colors::ACCENT_BLUE()
                            } else {
                                colors::TEXT_SECONDARY()
                            })
                            .cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                let (ny, nm, _) = civil_from_days(d);
                                if let Some(b) = &mut this.prompt_bubble {
                                    b.cal_year = ny;
                                    b.cal_month = nm;
                                    if let Some(st) = b.states.get_mut(pi) {
                                        st.values[sel] = fmt.clone();
                                    }
                                }
                                this.schedule_script_live_apply(cx);
                                cx.notify();
                            }))
                            .child(lbl)
                    })),
            )
            // Month header
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px(px(2.))
                    .child(
                        div()
                            .id("pb-cal-prev")
                            .px(px(7.))
                            .py(px(2.))
                            .rounded(px(5.))
                            .text_size(px(12.))
                            .text_color(colors::TEXT_SECONDARY())
                            .cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                if let Some(b) = &mut this.prompt_bubble {
                                    if b.cal_month == 1 {
                                        b.cal_month = 12;
                                        b.cal_year -= 1;
                                    } else {
                                        b.cal_month -= 1;
                                    }
                                }
                                cx.notify();
                            }))
                            .child("‹"),
                    )
                    .child(
                        div()
                            .text_size(px(12.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(colors::TEXT_PRIMARY())
                            .child(format!("{month_name} {y}")),
                    )
                    .child(
                        div()
                            .id("pb-cal-next")
                            .px(px(7.))
                            .py(px(2.))
                            .rounded(px(5.))
                            .text_size(px(12.))
                            .text_color(colors::TEXT_SECONDARY())
                            .cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                if let Some(b) = &mut this.prompt_bubble {
                                    if b.cal_month == 12 {
                                        b.cal_month = 1;
                                        b.cal_year += 1;
                                    } else {
                                        b.cal_month += 1;
                                    }
                                }
                                cx.notify();
                            }))
                            .child("›"),
                    ),
            )
            // Weekday headers
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(2.))
                    .children(["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"].into_iter().map(|w| {
                        div()
                            .w(px(36.))
                            .flex()
                            .justify_center()
                            .text_size(px(10.5))
                            .text_color(colors::TEXT_MUTED())
                            .child(w)
                    })),
            )
            // Calendar rows
            .child(div().flex().flex_col().gap(px(2.)).children(rows))
            .into_any_element()
    }

    fn render_time_picker(
        &self,
        pi: usize,
        sel: usize,
        cur_val: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (h, m) = parse_time(cur_val).unwrap_or((9, 0));
        let presets = ["09:00", "12:00", "15:00", "18:00", "21:00"];

        let stepper = |id_prefix: &'static str,
                       val: u32,
                       max: u32,
                       step: u32,
                       is_hour: bool,
                       cx: &mut Context<Self>| {
            let dec = (val + max - step) % max;
            let inc = (val + step) % max;
            let dec_s = if is_hour {
                format!("{dec:02}:{m:02}")
            } else {
                format!("{h:02}:{dec:02}")
            };
            let inc_s = if is_hour {
                format!("{inc:02}:{m:02}")
            } else {
                format!("{h:02}:{inc:02}")
            };
            div()
                .flex()
                .items_center()
                .gap(px(4.))
                .child(
                    div()
                        .id(SharedString::from(format!("{id_prefix}-dec")))
                        .size(px(24.))
                        .rounded(px(5.))
                        .bg(colors::BG_ELEVATED())
                        .border_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_size(px(13.))
                        .text_color(colors::TEXT_SECONDARY())
                        .cursor_pointer()
                        .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                            if let Some(b) = &mut this.prompt_bubble {
                                if let Some(st) = b.states.get_mut(pi) {
                                    st.values[sel] = dec_s.clone();
                                }
                            }
                            this.schedule_script_live_apply(cx);
                            cx.notify();
                        }))
                        .child("−"),
                )
                .child(
                    div()
                        .w(px(36.))
                        .py(px(3.))
                        .rounded(px(5.))
                        .bg(colors::BG_ELEVATED())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .flex()
                        .justify_center()
                        .font_family(MONO_FONT)
                        .text_size(px(13.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(colors::TEXT_PRIMARY())
                        .child(format!("{val:02}")),
                )
                .child(
                    div()
                        .id(SharedString::from(format!("{id_prefix}-inc")))
                        .size(px(24.))
                        .rounded(px(5.))
                        .bg(colors::BG_ELEVATED())
                        .border_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_size(px(13.))
                        .text_color(colors::TEXT_SECONDARY())
                        .cursor_pointer()
                        .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                            if let Some(b) = &mut this.prompt_bubble {
                                if let Some(st) = b.states.get_mut(pi) {
                                    st.values[sel] = inc_s.clone();
                                }
                            }
                            this.schedule_script_live_apply(cx);
                            cx.notify();
                        }))
                        .child("+"),
                )
        };

        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_center()
                    .gap(px(8.))
                    .child(stepper("pb-hr", h, 24, 1, true, cx))
                    .child(
                        div()
                            .text_size(px(14.))
                            .font_weight(FontWeight::BOLD)
                            .text_color(colors::TEXT_SECONDARY())
                            .child(":"),
                    )
                    .child(stepper("pb-min", m, 60, 5, false, cx)),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .justify_center()
                    .gap(px(5.))
                    .children(presets.into_iter().map(|t| {
                        let active = cur_val.trim() == t;
                        div()
                            .id(SharedString::from(format!("pb-qtime-{t}")))
                            .px(px(7.))
                            .py(px(2.5))
                            .rounded(px(5.))
                            .bg(if active {
                                pill_bg(colors::ACCENT_BLUE())
                            } else {
                                colors::BG_ELEVATED()
                            })
                            .border_1()
                            .border_color(if active {
                                colors::ACCENT_BLUE()
                            } else {
                                colors::BORDER_SUBTLE()
                            })
                            .font_family(MONO_FONT)
                            .text_size(px(11.))
                            .text_color(if active {
                                colors::ACCENT_BLUE()
                            } else {
                                colors::TEXT_SECONDARY()
                            })
                            .cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                if let Some(b) = &mut this.prompt_bubble {
                                    if let Some(st) = b.states.get_mut(pi) {
                                        st.values[sel] = t.to_string();
                                    }
                                }
                                this.schedule_script_live_apply(cx);
                                cx.notify();
                            }))
                            .child(t)
                    })),
            )
            .into_any_element()
    }

    // -----------------------------------------------------------------------
    // Rendering: Standalone Colour Bubble
    // -----------------------------------------------------------------------

    pub fn render_color_bubble(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let cb = self.color_bubble.as_ref()?;
        let presence = popover_open_presence(cb.opened_at, &self.motion_live);
        Some(self.render_color_bubble_panel(cb, true, presence, cx))
    }

    pub fn render_closing_color_bubble(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (cb, presence) = self.color_bubble_track.closing(&self.motion_live)?;
        Some(self.render_color_bubble_panel(cb, false, presence, cx))
    }

    fn render_color_bubble_panel(
        &self,
        cb: &ColorBubbleState,
        live: bool,
        presence: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let c = cb.picker.rgba();
        let formatted = cb.picker.formatted();
        let hsl = c.hsl_css();
        let is_chat = matches!(cb.target, ColorBubbleTarget::ChatInput { .. });

        deferred(
            anchored()
                .position(cb.anchor)
                .anchor(Corner::TopLeft)
                .snap_to_window_with_margin(px(10.))
                .child(
                    div()
                        .id(if live { "color-bubble" } else { "color-bubble-closing" })
                        .relative()
                        .top(px((1.0 - presence) * -6.0))
                        .opacity(presence)
                        .when(live, |d| d.occlude())
                        .w(px(268.))
                        .rounded(px(12.))
                        .bg(colors::BG_POPOVER())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .shadow(popover_shadow(presence))
                        .flex()
                        .flex_col()
                        .child(rim_light(0.09))
                        .when(live, |d| {
                            d.on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                .on_mouse_down_out(cx.listener(|this, _ev, _w, cx| {
                                    this.color_bubble = None;
                                    cx.notify();
                                }))
                                .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, _w, cx| {
                                    let mut next_val = None;
                                    if let Some(cb) = &mut this.color_bubble {
                                        if cb.picker.dragging.is_some() {
                                            if ev.pressed_button == Some(MouseButton::Left) {
                                                if cb.picker.apply_drag(ev.position, cx) {
                                                    next_val = Some(cb.picker.formatted());
                                                }
                                            } else {
                                                cb.picker.dragging = None;
                                            }
                                        }
                                    }
                                    if let Some(v) = next_val {
                                        this.apply_color_bubble_to_chat(&v, cx);
                                        cx.notify();
                                    }
                                }))
                                .on_mouse_up(
                                    MouseButton::Left,
                                    cx.listener(|this, _ev: &MouseUpEvent, _w, _cx| {
                                        if let Some(cb) = &mut this.color_bubble {
                                            cb.picker.dragging = None;
                                        }
                                    }),
                                )
                        })
                            // Header
                            .child(
                                div()
                                    .px(px(12.))
                                    .pt(px(9.))
                                    .pb(px(7.))
                                    .border_b_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(7.))
                                            .child(
                                                div()
                                                    .size(px(13.))
                                                    .rounded(px(4.))
                                                    .bg(rgba(c.to_u32()))
                                                    .border_1()
                                                    .border_color(rgba(0xffffff44)),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(12.))
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(colors::TEXT_PRIMARY())
                                                    .child(if is_chat {
                                                        "Edit colour"
                                                    } else {
                                                        "Colour"
                                                    }),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .id("cb-close")
                                            .size(px(20.))
                                            .rounded(px(5.))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .hover(|s| s.bg(colors::BG_HOVER()))
                                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                                this.color_bubble = None;
                                                cx.notify();
                                            }))
                                            .child(icon(Icon::X, 11.5, colors::TEXT_SECONDARY())),
                                    ),
                            )
                            // Picker body
                            .child(div().p(px(10.)).child(self.render_color_picker_body(
                                &cb.picker,
                                if live { "cb-cp" } else { "cb-cp-closing" },
                                true,
                                cx,
                            )))
                            // HSL readout + action footer
                            .child(
                                div()
                                    .px(px(10.))
                                    .py(px(8.))
                                    .border_t_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        div()
                                            .font_family(MONO_FONT)
                                            .text_size(px(10.5))
                                            .text_color(colors::TEXT_MUTED())
                                            .child(hsl),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(5.))
                                            .child({
                                                let copy_val = formatted.clone();
                                                div()
                                                    .id("cb-copy")
                                                    .px(px(8.))
                                                    .py(px(3.5))
                                                    .rounded(px(5.))
                                                    .bg(colors::BG_ELEVATED())
                                                    .border_1()
                                                    .border_color(colors::BORDER_SUBTLE())
                                                    .flex()
                                                    .items_center()
                                                    .gap(px(4.))
                                                    .text_size(px(11.))
                                                    .text_color(colors::TEXT_SECONDARY())
                                                    .cursor_pointer()
                                                    .hover(|s| {
                                                        s.bg(colors::BG_HOVER())
                                                            .text_color(colors::TEXT_PRIMARY())
                                                    })
                                                    .on_click(cx.listener(
                                                        move |this, _ev, _w, cx| {
                                                            this.copy_with_toast(
                                                                copy_val.clone(),
                                                                "colour",
                                                                cx,
                                                            );
                                                        },
                                                    ))
                                                    .child(icon(
                                                        Icon::Copy,
                                                        11.,
                                                        colors::TEXT_SECONDARY(),
                                                    ))
                                                    .child("Copy")
                                            })
                                            .when(!is_chat, |d| {
                                                let insert_val = formatted.clone();
                                                d.child(
                                                    div()
                                                        .id("cb-insert")
                                                        .px(px(8.))
                                                        .py(px(3.5))
                                                        .rounded(px(5.))
                                                        .bg(colors::ACCENT_BLUE())
                                                        .text_size(px(11.))
                                                        .font_weight(FontWeight::MEDIUM)
                                                        .text_color(colors::BG_VOID())
                                                        .cursor_pointer()
                                                        .hover(|s| {
                                                            s.bg(tint(colors::ACCENT_BLUE(), 0.85))
                                                        })
                                                        .on_click(cx.listener(
                                                            move |this, _ev, _w, cx| {
                                                                this.chat_input.update(
                                                                    cx,
                                                                    |i, cx| {
                                                                        i.insert(&insert_val, cx)
                                                                    },
                                                                );
                                                                this.color_bubble = None;
                                                                cx.notify();
                                                            },
                                                        ))
                                                        .child("Insert"),
                                                )
                                            }),
                                    ),
                            ),
                    ),
            )
            .with_priority(7)
            .into_any_element()
    }

    // -----------------------------------------------------------------------
    // Shared Colour Picker Widget (used by both PromptBubble and ColorBubble)
    // -----------------------------------------------------------------------

    fn render_color_picker_body(
        &self,
        cp: &ColorPickerState,
        id_prefix: &'static str,
        is_standalone: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let hue = cp.hue;
        let sat = cp.sat;
        let val = cp.val;
        let alpha = cp.alpha;
        let allow_alpha = cp.allow_alpha;
        let cur_rgba = cp.rgba();
        let sv_bounds = cp.sv_bounds.clone();
        let hue_bounds = cp.hue_bounds.clone();
        let alpha_bounds = cp.alpha_bounds.clone();

        let sv_square = div()
            .id(SharedString::from(format!("{id_prefix}-sv")))
            .w_full()
            .h(px(118.))
            .rounded(px(7.))
            .overflow_hidden()
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .cursor_pointer()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                    this.start_color_drag(is_standalone, ColorDrag::Sv, ev.position, cx);
                    cx.stop_propagation();
                }),
            )
            .child(
                canvas(
                    move |bounds, _, _| {
                        *sv_bounds.borrow_mut() = bounds;
                        bounds
                    },
                    move |bounds, _, window, _| {
                        let cols = 24usize;
                        let rows = 14usize;
                        let cw = bounds.size.width / cols as f32;
                        let ch = bounds.size.height / rows as f32;
                        for r in 0..rows {
                            let v = 1.0 - (r as f32 + 0.5) / rows as f32;
                            for c in 0..cols {
                                let s = (c as f32 + 0.5) / cols as f32;
                                let (rr, gg, bb) = hsv_to_rgb(hue, s, v);
                                let col: Hsla =
                                    rgba(((rr as u32) << 24) | ((gg as u32) << 16) | ((bb as u32) << 8) | 0xff).into();
                                let cell = Bounds::new(
                                    point(
                                        bounds.origin.x + cw * c as f32,
                                        bounds.origin.y + ch * r as f32,
                                    ),
                                    size(cw + px(0.75), ch + px(0.75)),
                                );
                                window.paint_quad(fill(cell, col));
                            }
                        }
                        // Crisp crosshair thumb
                        let cx_pos = bounds.origin.x + bounds.size.width * sat;
                        let cy_pos = bounds.origin.y + bounds.size.height * (1.0 - val);
                        let outer = px(12.);
                        let inner = px(8.);
                        window.paint_quad(
                            fill(
                                Bounds::new(
                                    point(cx_pos - outer / 2.0, cy_pos - outer / 2.0),
                                    size(outer, outer),
                                ),
                                rgba(0x000000aa),
                            )
                            .corner_radii(px(6.)),
                        );
                        window.paint_quad(
                            fill(
                                Bounds::new(
                                    point(cx_pos - inner / 2.0, cy_pos - inner / 2.0),
                                    size(inner, inner),
                                ),
                                rgba(0xffffffff),
                            )
                            .corner_radii(px(4.)),
                        );
                    },
                )
                .size_full(),
            );

        let hue_bar = div()
            .id(SharedString::from(format!("{id_prefix}-hue")))
            .w_full()
            .h(px(14.))
            .rounded(px(7.))
            .overflow_hidden()
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .cursor_pointer()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                    this.start_color_drag(is_standalone, ColorDrag::Hue, ev.position, cx);
                    cx.stop_propagation();
                }),
            )
            .child(
                canvas(
                    move |bounds, _, _| {
                        *hue_bounds.borrow_mut() = bounds;
                        bounds
                    },
                    move |bounds, _, window, _| {
                        let segs = 36usize;
                        let sw = bounds.size.width / segs as f32;
                        for i in 0..segs {
                            let h = (i as f32 + 0.5) / segs as f32 * 360.0;
                            let (rr, gg, bb) = hsv_to_rgb(h, 1.0, 1.0);
                            let col: Hsla =
                                rgba(((rr as u32) << 24) | ((gg as u32) << 16) | ((bb as u32) << 8) | 0xff).into();
                            window.paint_quad(fill(
                                Bounds::new(
                                    point(bounds.origin.x + sw * i as f32, bounds.origin.y),
                                    size(sw + px(0.75), bounds.size.height),
                                ),
                                col,
                            ));
                        }
                        let frac = (hue / 360.0).clamp(0.0, 1.0);
                        let tw = px(6.);
                        let tx = bounds.origin.x + (bounds.size.width - tw) * frac;
                        window.paint_quad(
                            fill(
                                Bounds::new(point(tx, bounds.origin.y), size(tw, bounds.size.height)),
                                rgba(0xffffffff),
                            )
                            .corner_radii(px(3.)),
                        );
                    },
                )
                .size_full(),
            );

        let alpha_bar = allow_alpha.then(|| {
            let (rr, gg, bb) = hsv_to_rgb(hue, sat, val);
            div()
                .id(SharedString::from(format!("{id_prefix}-alpha")))
                .w_full()
                .h(px(14.))
                .rounded(px(7.))
                .overflow_hidden()
                .border_1()
                .border_color(colors::BORDER_SUBTLE())
                .cursor_pointer()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                        this.start_color_drag(is_standalone, ColorDrag::Alpha, ev.position, cx);
                        cx.stop_propagation();
                    }),
                )
                .child(
                    canvas(
                        move |bounds, _, _| {
                            *alpha_bounds.borrow_mut() = bounds;
                            bounds
                        },
                        move |bounds, _, window, _| {
                            // Checkerboard backdrop
                            let sq = px(7.);
                            let cols = (f32::from(bounds.size.width) / 7.0).ceil() as usize;
                            for r in 0..2 {
                                for c in 0..cols {
                                    let light = (r + c) % 2 == 0;
                                    let bg = if light { rgba(0x3a3a40ff) } else { rgba(0x1f1f24ff) };
                                    window.paint_quad(fill(
                                        Bounds::new(
                                            point(
                                                bounds.origin.x + sq * c as f32,
                                                bounds.origin.y + sq * r as f32,
                                            ),
                                            size(sq, sq),
                                        ),
                                        bg,
                                    ));
                                }
                            }
                            // Alpha gradient overlay
                            let segs = 24usize;
                            let sw = bounds.size.width / segs as f32;
                            for i in 0..segs {
                                let a = ((i as f32 + 0.5) / segs as f32 * 255.0).round() as u32;
                                let col: Hsla =
                                    rgba(((rr as u32) << 24) | ((gg as u32) << 16) | ((bb as u32) << 8) | a).into();
                                window.paint_quad(fill(
                                    Bounds::new(
                                        point(bounds.origin.x + sw * i as f32, bounds.origin.y),
                                        size(sw + px(0.75), bounds.size.height),
                                    ),
                                    col,
                                ));
                            }
                            let tw = px(6.);
                            let tx = bounds.origin.x + (bounds.size.width - tw) * alpha.clamp(0.0, 1.0);
                            window.paint_quad(
                                fill(
                                    Bounds::new(
                                        point(tx, bounds.origin.y),
                                        size(tw, bounds.size.height),
                                    ),
                                    rgba(0xffffffff),
                                )
                                .corner_radii(px(3.)),
                            );
                        },
                    )
                    .size_full(),
                )
        });

        let presets_row = div()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(3.))
            .children(PRESET_COLORS.iter().enumerate().map(|(i, &u)| {
                let c = Rgba8 {
                    r: ((u >> 24) & 0xff) as u8,
                    g: ((u >> 16) & 0xff) as u8,
                    b: ((u >> 8) & 0xff) as u8,
                    a: 1.0,
                };
                div()
                    .id(SharedString::from(format!("{id_prefix}-pre-{i}")))
                    .size(px(15.))
                    .rounded(px(4.))
                    .bg(rgba(u))
                    .border_1()
                    .border_color(rgba(0xffffff28))
                    .cursor_pointer()
                    .hover(|s| s.border_color(rgba(0xffffffff)))
                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                        this.pick_preset_color(is_standalone, c, cx);
                    }))
            }));

        let fmt_label = match cp.format {
            ColorFormat::Hex => "HEX",
            ColorFormat::Rgba => "RGBA",
        };

        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(sv_square)
            .child(hue_bar)
            .children(alpha_bar)
            .child(presets_row)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(
                        div()
                            .size(px(26.))
                            .flex_shrink_0()
                            .rounded(px(6.))
                            .bg(rgba(cur_rgba.to_u32()))
                            .border_1()
                            .border_color(rgba(0xffffff40)),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .px(px(7.))
                            .py(px(3.5))
                            .rounded(px(6.))
                            .bg(colors::BG_ELEVATED())
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .font_family(MONO_FONT)
                            .text_size(px(11.5))
                            .child(cp.text_input.clone()),
                    )
                    .when(allow_alpha, |d| {
                        d.child(
                            div()
                                .id(SharedString::from(format!("{id_prefix}-fmt")))
                                .px(px(7.))
                                .py(px(4.))
                                .rounded(px(5.))
                                .bg(colors::BG_ELEVATED())
                                .border_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .font_family(MONO_FONT)
                                .text_size(px(10.5))
                                .text_color(colors::TEXT_SECONDARY())
                                .cursor_pointer()
                                .hover(|s| {
                                    s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY())
                                })
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    this.toggle_color_format(is_standalone, cx);
                                }))
                                .child(fmt_label),
                        )
                    }),
            )
            .into_any_element()
    }

    fn start_color_drag(
        &mut self,
        is_standalone: bool,
        drag: ColorDrag,
        pos: Point<Pixels>,
        cx: &mut Context<Self>,
    ) {
        if is_standalone {
            let mut next_val = None;
            if let Some(cb) = &mut self.color_bubble {
                cb.picker.dragging = Some(drag);
                if cb.picker.apply_drag(pos, cx) {
                    next_val = Some(cb.picker.formatted());
                }
            }
            if let Some(v) = next_val {
                self.apply_color_bubble_to_chat(&v, cx);
            }
        } else if let Some(b) = &mut self.prompt_bubble {
            b.color_picker.dragging = Some(drag);
            if b.color_picker.apply_drag(pos, cx) {
                let formatted = b.color_picker.formatted();
                let pi = b.active_param;
                if let Some(st) = b.states.get_mut(pi) {
                    let sel = st.selected;
                    if let Some(slot) = st.values.get_mut(sel) {
                        *slot = formatted;
                    }
                }
            }
            self.schedule_script_live_apply(cx);
        }
        cx.notify();
    }

    fn pick_preset_color(&mut self, is_standalone: bool, c: Rgba8, cx: &mut Context<Self>) {
        if is_standalone {
            let mut next_val = None;
            if let Some(cb) = &mut self.color_bubble {
                cb.picker.set_from_rgba(c, cx);
                next_val = Some(cb.picker.formatted());
            }
            if let Some(v) = next_val {
                self.apply_color_bubble_to_chat(&v, cx);
            }
        } else if let Some(b) = &mut self.prompt_bubble {
            b.color_picker.set_from_rgba(c, cx);
            let formatted = b.color_picker.formatted();
            let pi = b.active_param;
            if let Some(st) = b.states.get_mut(pi) {
                let sel = st.selected;
                if let Some(slot) = st.values.get_mut(sel) {
                    *slot = formatted;
                }
            }
            self.schedule_script_live_apply(cx);
        }
        cx.notify();
    }

    fn toggle_color_format(&mut self, is_standalone: bool, cx: &mut Context<Self>) {
        if is_standalone {
            let mut next_val = None;
            if let Some(cb) = &mut self.color_bubble {
                cb.picker.format = match cb.picker.format {
                    ColorFormat::Hex => ColorFormat::Rgba,
                    ColorFormat::Rgba => ColorFormat::Hex,
                };
                cb.picker.sync_text_from_hsv(cx);
                next_val = Some(cb.picker.formatted());
            }
            if let Some(v) = next_val {
                self.apply_color_bubble_to_chat(&v, cx);
            }
        } else if let Some(b) = &mut self.prompt_bubble {
            b.color_picker.format = match b.color_picker.format {
                ColorFormat::Hex => ColorFormat::Rgba,
                ColorFormat::Rgba => ColorFormat::Hex,
            };
            b.color_picker.sync_text_from_hsv(cx);
            let formatted = b.color_picker.formatted();
            let pi = b.active_param;
            if let Some(st) = b.states.get_mut(pi) {
                let sel = st.selected;
                if let Some(slot) = st.values.get_mut(sel) {
                    *slot = formatted;
                }
            }
            self.schedule_script_live_apply(cx);
        }
        cx.notify();
    }

    // -----------------------------------------------------------------------
    // Rendering: Attached per-response staging tray
    // -----------------------------------------------------------------------

    pub fn render_response_tray(
        &self,
        section_id: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let tray = self.staged_trays.get(section_id)?;
        if tray.is_empty() {
            return None;
        }

        let sec_id = section_id.to_string();
        let item_count = tray.items.len();

        let applied_pills: Vec<AnyElement> = tray
            .applied_scripts
            .iter()
            .enumerate()
            .map(|(idx, r)| {
                let sec_for_edit = sec_id.clone();
                let sec_for_rm = sec_id.clone();
                let key_for_rm = r.key.clone();
                let label = r.label.clone();
                let tpl = r.args_template.clone();
                let sp = r.script_path.clone();
                let accent = if r.ok {
                    colors::ACCENT_GREEN()
                } else {
                    colors::ACCENT_RED()
                };
                let summary = if let Some(err) = &r.error {
                    format!("{} — {}", r.label, err)
                } else {
                    format!("{} · {}", r.label, r.summary)
                };
                div()
                    .id(SharedString::from(format!("tray-script-{section_id}-{idx}")))
                    .px(px(8.))
                    .py(px(3.5))
                    .rounded(px(6.))
                    .bg(tint(accent, 0.12))
                    .border_1()
                    .border_color(tint(accent, 0.35))
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .cursor_pointer()
                    .hover(move |s| s.border_color(accent))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                            this.open_prompt_bubble(
                                Some(sec_for_edit.clone()),
                                label.clone(),
                                tpl.clone(),
                                Some(sp.clone()),
                                ev.position,
                                cx,
                            );
                            cx.stop_propagation();
                        }),
                    )
                    .child(icon(if r.ok { Icon::Check } else { Icon::X }, 11., accent))
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(colors::TEXT_PRIMARY())
                            .child(summary),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("tray-script-rm-{section_id}-{idx}")))
                            .size(px(16.))
                            .rounded(px(4.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                if let Some(t) = this.staged_trays.get_mut(&sec_for_rm) {
                                    t.applied_scripts.retain(|x| x.key != key_for_rm);
                                    if t.is_empty() {
                                        this.staged_trays.remove(&sec_for_rm);
                                    }
                                }
                                cx.notify();
                            }))
                            .child(icon(Icon::X, 10., colors::TEXT_MUTED())),
                    )
                    .into_any_element()
            })
            .collect();

        let staged_rows: Vec<AnyElement> = tray
            .items
            .iter()
            .enumerate()
            .map(|(idx, item)| {
                let sec_for_edit = sec_id.clone();
                let sec_for_rm = sec_id.clone();
                let key_for_rm = item.key.clone();
                let label = item.label.clone();
                let tpl = item.template.clone();
                div()
                    .id(SharedString::from(format!("tray-item-{section_id}-{idx}")))
                    .w_full()
                    .px(px(10.))
                    .py(px(6.5))
                    .rounded(px(7.))
                    .bg(colors::BG_ELEVATED())
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .cursor_pointer()
                    .hover(|s| s.border_color(colors::ACCENT_PURPLE()))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                            this.open_prompt_bubble(
                                Some(sec_for_edit.clone()),
                                label.clone(),
                                tpl.clone(),
                                None,
                                ev.position,
                                cx,
                            );
                            cx.stop_propagation();
                        }),
                    )
                    .child(
                        div()
                            .flex_shrink_0()
                            .px(px(6.))
                            .py(px(1.5))
                            .rounded(px(5.))
                            .bg(pill_bg(colors::ACCENT_PURPLE()))
                            .text_size(px(11.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(colors::ACCENT_PURPLE())
                            .child(item.label.clone()),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(px(12.5))
                            .text_color(colors::TEXT_PRIMARY())
                            .child(item.resolved.clone()),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("tray-item-rm-{section_id}-{idx}")))
                            .flex_shrink_0()
                            .size(px(20.))
                            .rounded(px(5.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                if let Some(t) = this.staged_trays.get_mut(&sec_for_rm) {
                                    t.items.retain(|x| x.key != key_for_rm);
                                    if t.is_empty() {
                                        this.staged_trays.remove(&sec_for_rm);
                                    }
                                }
                                cx.notify();
                            }))
                            .child(icon(Icon::X, 11., colors::TEXT_MUTED())),
                    )
                    .into_any_element()
            })
            .collect();

        let sec_for_clear = sec_id.clone();
        let sec_for_submit = sec_id.clone();
        let submit_label = if item_count == 1 {
            "Send 1 change".to_string()
        } else {
            format!("Send {item_count} changes")
        };

        Some(
            div()
                .id(SharedString::from(format!("response-tray-{section_id}")))
                .w_full()
                .mt(px(4.))
                .px(px(12.))
                .py(px(10.))
                .rounded(px(8.))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(colors::BORDER_STRONG())
                .flex()
                .flex_col()
                .gap(px(8.))
                .when(!applied_pills.is_empty(), |d| {
                    d.child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .gap(px(6.))
                            .children(applied_pills),
                    )
                })
                .when(!staged_rows.is_empty(), |d| {
                    d.child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .child(icon(Icon::Sparkle, 12., colors::ACCENT_PURPLE()))
                                    .child(
                                        div()
                                            .text_size(px(11.5))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(colors::TEXT_SECONDARY())
                                            .child(format!(
                                                "Staged follow-up ({item_count})"
                                            )),
                                    ),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("tray-clear-{section_id}")))
                                    .px(px(6.))
                                    .py(px(2.))
                                    .rounded(px(4.))
                                    .text_size(px(11.))
                                    .text_color(colors::TEXT_MUTED())
                                    .cursor_pointer()
                                    .hover(|s| {
                                        s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY())
                                    })
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        if let Some(t) = this.staged_trays.get_mut(&sec_for_clear) {
                                            t.items.clear();
                                            t.note_input.update(cx, |i, cx| i.clear(cx));
                                            if t.is_empty() {
                                                this.staged_trays.remove(&sec_for_clear);
                                            }
                                        }
                                        cx.notify();
                                    }))
                                    .child("Clear"),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(5.))
                            .children(staged_rows),
                    )
                    .child(
                        div()
                            .pt(px(2.))
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .px(px(9.))
                                    .py(px(5.))
                                    .rounded(px(6.))
                                    .bg(colors::BG_ELEVATED())
                                    .border_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .text_size(px(12.))
                                    .child(tray.note_input.clone()),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("tray-submit-{section_id}")))
                                    .flex_shrink_0()
                                    .px(px(11.))
                                    .py(px(5.5))
                                    .rounded(px(6.))
                                    .bg(colors::ACCENT_BLUE())
                                    .flex()
                                    .items_center()
                                    .gap(px(5.))
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(colors::BG_VOID())
                                    .cursor_pointer()
                                    .hover(|s| s.bg(tint(colors::ACCENT_BLUE(), 0.85)))
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.submit_response_tray(sec_for_submit.clone(), cx);
                                    }))
                                    .child(icon(Icon::PaperPlaneRightFill, 11., colors::BG_VOID()))
                                    .child(submit_label),
                            ),
                    )
                })
                .into_any_element(),
        )
    }
}
