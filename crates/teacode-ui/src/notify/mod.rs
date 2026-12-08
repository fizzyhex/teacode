//! Desktop notifications: Windows toasts for agent handoffs, questions and
//! failures while teacode isn't in front, a sound cue, and the tray / taskbar
//! flash when an agent finishes.
//!
//! Events come from whichever daemon connection is alive: the main window's
//! (`TeaCodeApp::handle_daemon_event`) or, with no window, the tray's. Only
//! one exists at a time; the dedupe set covers the hand-over.
//!
//! - [`crate::notify_content`]: what a notification says (shared spec).
//! - [`decide`]: when to toast / flash / play the sound; mutes; coalescing.
//! - [`toast_xml`]: the toast markup and its activation arguments.
//! - [`flash`]: the tray flash state and the badge icon.
//! - [`platform`]: WinRT toasts, the COM activator, registration, Win32 bits.

pub mod decide;
pub mod flash;
pub mod platform;
pub mod toast_xml;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use gpui::{App, Global};
use serde_json::json;

use crate::notify_content::{self as content, ContentInput, NotifyKind};
use crate::protocol::{AskInfo, AskStatus, DaemonEvent, SessionAgentKind};
use decide::{Coalescer, Mutes, NotifyPrefs, WindowState};
use flash::{Flash, TrayFrame};
use toast_xml::{Activation, AskChoice, ToastSpec};

/// The teacode icon, for the AUMID registration and as the default toast logo.
pub const TEACODE_PNG: &[u8] = include_bytes!("../../../../assets/icon/teacode-icon-128.png");
/// The tray-sized icon the badge is drawn on.
pub const TRAY_PNG: &[u8] = include_bytes!("../../../../assets/icon/teacode-icon-32.png");
/// The badge dot's colour (warm amber, readable on light and dark taskbars).
pub const BADGE_DOT: [u8; 3] = [245, 158, 11];

const TICK: Duration = Duration::from_millis(100);
const SEEN_KEEP: usize = 512;
/// Images larger than this don't go in a toast (Windows drops them).
const IMAGE_MAX_BYTES: u64 = 3 * 1024 * 1024;

#[derive(Default, Clone)]
struct SessionInfo {
    title: String,
    device: Option<String>,
    agent: String,
    provider: Option<String>,
}

#[derive(Default)]
struct TurnTrack {
    reply: String,
    /// Files the turn wrote (tools), in order.
    files: Vec<String>,
    image: Option<String>,
    author: Option<(String, String)>,
}

/// A toast waiting out the coalescing window.
struct Pending {
    content: content::NotifyContent,
    choice: Option<AskChoice>,
    ask_id: Option<String>,
    image: Option<String>,
    provider: Option<String>,
    timestamp: String,
}

#[derive(Default)]
pub struct Notifier {
    toaster: Option<platform::Toaster>,
    sessions: HashMap<String, SessionInfo>,
    turns: HashMap<String, TurnTrack>,
    seen: VecDeque<String>,
    seen_set: HashSet<String>,
    pending: Coalescer<Pending>,
    mutes: Mutes,
    last_sound: Option<Instant>,
    flash: Flash,
    frame: Option<TrayFrame>,
    /// Sessions with a toast up: its kind and ask id.
    shown: HashMap<String, (NotifyKind, Option<String>)>,
    logos: HashMap<String, Option<String>>,
}

impl Global for Notifier {}

fn notifier(cx: &mut App) -> Option<&mut Notifier> {
    if cx.has_global::<Notifier>() {
        Some(cx.global_mut::<Notifier>())
    } else {
        None
    }
}

/// The prefs, from the shell.
fn prefs(cx: &App) -> NotifyPrefs {
    let p = cx.global::<crate::Shell>().prefs;
    NotifyPrefs { notifications: p.notifications, sound: p.notification_sound, flash: p.flash_on_done }
}

fn window_state(cx: &App) -> WindowState {
    let shell = cx.global::<crate::Shell>();
    if shell.has_window() {
        platform::window_state(shell.hwnd)
    } else {
        WindowState::Hidden
    }
}

/// Registers the toast identity (real install only), starts the toast thread
/// and the tick that sends coalesced toasts, handles clicks and runs the flash.
pub fn start(cx: &mut App) {
    if cx.has_global::<Notifier>() {
        return;
    }
    let identity = platform::register();
    let toaster = platform::Toaster::start(identity);
    cx.set_global(Notifier { toaster, ..Default::default() });
    cx.spawn(async move |cx| loop {
        cx.background_executor().timer(TICK).await;
        cx.update(tick);
    })
    .detach();
}

/// Called with every daemon event from the live connection.
pub fn observe(cx: &mut App, ev: &DaemonEvent) {
    if !cx.has_global::<Notifier>() {
        return;
    }
    let now = Instant::now();
    let mut flash_kind: Option<NotifyKind> = None;
    {
        let n = cx.global_mut::<Notifier>();
        match ev {
            DaemonEvent::SessionUpdated { session } => {
                let info = n.sessions.entry(session.id.clone()).or_default();
                info.title = session.title.clone();
                info.device = session.device.as_ref().map(|d| d.name.clone());
                if let Some(main) = session.agents.iter().find(|a| a.kind == SessionAgentKind::Main) {
                    info.agent = main.label.clone();
                    info.provider = main.provider.clone();
                }
            }
            DaemonEvent::SessionDeleted { session_id } => {
                n.sessions.remove(session_id);
                n.turns.remove(session_id);
                n.pending.cancel(session_id);
                n.remove_toast(session_id);
            }
            DaemonEvent::TurnStarted { session_id, turn_id, subagent_id: None, .. } => {
                if n.first_time(format!("ts:{session_id}:{turn_id}")) {
                    n.turns.insert(session_id.clone(), TurnTrack::default());
                    // Someone answered (here, on the phone or from the toast): it's no longer news.
                    n.pending.cancel(session_id);
                    n.remove_toast(session_id);
                }
            }
            DaemonEvent::SectionUpdated { session_id, section } if section.subagent_id.is_none() => {
                let t = n.turns.entry(session_id.clone()).or_default();
                t.reply = section.content.clone();
                if let Some(a) = &section.author {
                    t.author = Some((a.label.clone(), a.provider.clone()));
                }
            }
            DaemonEvent::ToolFinished { session_id, tool, subagent_id: None } => {
                let t = n.turns.entry(session_id.clone()).or_default();
                if let Some(img) = tool.image_path.clone().filter(|p| !p.is_empty()) {
                    if !t.files.contains(&img) {
                        t.files.push(img.clone());
                    }
                    t.image.get_or_insert(img);
                }
                let wrote = tool.diff.is_some() || tool.added_lines.is_some_and(|n| n > 0);
                if let Some(path) = tool.path.clone().filter(|p| wrote && !p.is_empty()) {
                    if !t.files.contains(&path) {
                        t.files.push(path);
                    }
                }
            }
            DaemonEvent::TurnFinished { session_id, turn_id, stopped, error, subagent_id: None, .. } => {
                // Pressing stop is the user's own doing: nothing to tell them.
                if stopped == &Some(true) || !n.first_time(format!("tf:{session_id}:{turn_id}")) {
                    return;
                }
                let kind = if error.as_deref().is_some_and(|e| !e.trim().is_empty()) { NotifyKind::Failure } else { NotifyKind::Handoff };
                let pending = n.prepare_turn(session_id, kind, error.as_deref());
                n.pending.push(session_id, kind, pending, now);
                flash_kind = Some(kind);
            }
            DaemonEvent::AskCreated { session_id, ask } if ask.status == AskStatus::Pending => {
                if n.first_time(format!("ask:{}", ask.id)) {
                    let pending = n.prepare_ask(session_id, ask);
                    n.pending.push(session_id, NotifyKind::Question, pending, now);
                }
            }
            DaemonEvent::AskUpdated { session_id, ask } | DaemonEvent::AskAnswered { session_id, ask }
                if ask.status != AskStatus::Pending =>
            {
                n.pending.cancel_kind(session_id, NotifyKind::Question);
                if n.shown.get(session_id).is_some_and(|(k, id)| *k == NotifyKind::Question && id.as_deref() == Some(&ask.id)) {
                    n.remove_toast(session_id);
                }
            }
            _ => {}
        }
    }
    if let Some(kind) = flash_kind {
        maybe_flash(cx, kind);
    }
}

/// The user opened a session: its toasts leave the Action Center.
pub fn session_opened(cx: &mut App, session_id: &str) {
    if let Some(n) = notifier(cx) {
        n.pending.cancel(session_id);
        n.remove_toast(session_id);
    }
}

/// The user came back (opened the window or the tray menu): stop flashing.
pub fn user_returned(cx: &mut App) {
    if let Some(n) = notifier(cx) {
        n.flash.stop();
    }
}

fn maybe_flash(cx: &mut App, kind: NotifyKind) {
    let window = window_state(cx);
    if !decide::should_flash(prefs(cx), window, kind) {
        return;
    }
    let quiet = platform::quiet_hours();
    let calm = crate::theme::reduce_motion() || quiet;
    cx.global_mut::<Notifier>().flash.start(Instant::now(), calm);
    // The taskbar button, when there is one; Windows' quiet modes get none.
    if let (Some(hwnd), false) = (cx.global::<crate::Shell>().hwnd, quiet) {
        if matches!(window, WindowState::Minimised | WindowState::Unfocused) {
            platform::flash_taskbar(hwnd, crate::theme::reduce_motion());
        }
    }
}

fn tick(cx: &mut App) {
    let now = Instant::now();
    let window = window_state(cx);
    let prefs = prefs(cx);

    // Toasts whose coalescing window has passed.
    let due = cx.global_mut::<Notifier>().pending.due(now);
    for (session, kind, p) in due {
        let n = cx.global_mut::<Notifier>();
        let muted = n.mutes.is_muted(&session, now);
        if !decide::should_toast(prefs, window, muted) {
            if std::env::var_os("TEACODE_NOTIFY_DEBUG").is_some() {
                eprintln!("[notify] no toast for {session} ({kind:?}): window {window:?}, muted {muted}, prefs {prefs:?}");
            }
            continue;
        }
        n.show(&session, kind, p, prefs, now);
    }

    // Clicks.
    for (args, inputs) in platform::take_activations() {
        match Activation::decode(&args, &inputs) {
            Some(a) => activate(cx, a),
            None => eprintln!("[notify] ignored activation {args:?}"),
        }
    }

    // The flash.
    if window == WindowState::Focused || !prefs.flash {
        user_returned(cx);
    }
    let calm = crate::theme::reduce_motion();
    let n = cx.global_mut::<Notifier>();
    let frame = n.flash.frame(now, calm);
    if n.frame != Some(frame) {
        n.frame = Some(frame);
        if std::env::var_os("TEACODE_NOTIFY_DEBUG").is_some() {
            eprintln!("[notify] tray frame {frame:?}");
        }
        crate::tray::set_badge(cx, frame == TrayFrame::Badge);
    }
}

fn activate(cx: &mut App, a: Activation) {
    match a {
        Activation::Open { session } => {
            user_returned(cx);
            session_opened(cx, &session);
            crate::run_app_command(cx, crate::app::AppCommand::OpenSession(session));
        }
        Activation::Reply { session, text } => {
            session_opened(cx, &session);
            crate::call_daemon(
                cx,
                "notify.reply",
                "chat.send",
                json!({ "sessionId": session, "text": text, "mentions": [] }),
            );
        }
        Activation::Answer { session, ask, question, option } => {
            session_opened(cx, &session);
            crate::call_daemon(
                cx,
                "notify.answer",
                "ask.answer",
                json!({ "sessionId": session, "askId": ask, "answers": { question: [option] } }),
            );
        }
        Activation::Mute { session } => {
            if let Some(n) = notifier(cx) {
                n.mutes.mute(&session, Instant::now());
                n.pending.cancel(&session);
            }
        }
    }
}

impl Notifier {
    fn first_time(&mut self, key: String) -> bool {
        if !self.seen_set.insert(key.clone()) {
            return false;
        }
        self.seen.push_back(key);
        while self.seen.len() > SEEN_KEEP {
            if let Some(old) = self.seen.pop_front() {
                self.seen_set.remove(&old);
            }
        }
        true
    }

    fn remove_toast(&mut self, session: &str) {
        if self.shown.remove(session).is_some() {
            if let Some(t) = &self.toaster {
                t.remove(toast_xml::tag_for(session));
            }
        }
    }

    fn info(&self, session: &str) -> SessionInfo {
        self.sessions.get(session).cloned().unwrap_or_default()
    }

    fn prepare_turn(&mut self, session: &str, kind: NotifyKind, error: Option<&str>) -> Pending {
        let info = self.info(session);
        let turn = self.turns.remove(session).unwrap_or_default();
        let mut files = content::reply_files(&turn.reply);
        for f in &turn.files {
            if !files.contains(f) {
                files.push(f.clone());
            }
        }
        let peer = info.device.is_some();
        // A peer's paths are on that device: name them, but don't read them.
        let image = if peer { None } else { turn.image.clone().or_else(|| files.iter().find(|f| is_image(f)).cloned()) };
        let image = image.filter(|p| std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() <= IMAGE_MAX_BYTES));
        let agent = agent_name(&info, turn.author.as_ref());
        let provider = info.provider.clone().or_else(|| turn.author.as_ref().map(|(_, p)| p.clone()));
        let content = content::build(
            kind,
            &ContentInput {
                agent: &agent,
                session_title: &info.title,
                device: info.device.as_deref(),
                text: if kind == NotifyKind::Failure { error.unwrap_or("") } else { &turn.reply },
                files: &files,
                ..Default::default()
            },
        );
        Pending { content, choice: None, ask_id: None, image, provider, timestamp: now_iso() }
    }

    fn prepare_ask(&mut self, session: &str, ask: &AskInfo) -> Pending {
        let info = self.info(session);
        let first = ask.questions.first();
        let options: Vec<String> = first.map(|q| q.options.iter().map(|o| o.label.clone()).collect()).unwrap_or_default();
        // Buttons answer one single-select question with a few options.
        let choice = match (ask.questions.as_slice(), first) {
            ([_], Some(q)) if !q.multi_select && !options.is_empty() && options.len() <= 5 => Some(AskChoice {
                ask: ask.id.clone(),
                question: q.question.clone(),
                options: options.clone(),
            }),
            _ => None,
        };
        let agent = ask.agent.clone().filter(|a| !a.is_empty()).unwrap_or_else(|| agent_name(&info, None));
        let content = content::build(
            NotifyKind::Question,
            &ContentInput {
                agent: &agent,
                session_title: &info.title,
                device: info.device.as_deref(),
                text: first.map(|q| q.question.as_str()).unwrap_or(""),
                // With option buttons, the buttons are the options.
                options: if choice.is_some() { &[] } else { &options },
                ..Default::default()
            },
        );
        Pending {
            content,
            choice,
            ask_id: Some(ask.id.clone()),
            image: None,
            provider: info.provider.clone(),
            timestamp: now_iso(),
        }
    }

    fn show(&mut self, session: &str, kind: NotifyKind, p: Pending, prefs: NotifyPrefs, now: Instant) {
        let Some(toaster) = self.toaster.as_ref() else { return };
        let sound = decide::plays_sound(prefs, self.last_sound, now);
        let (reply_box, actions) = toast_xml::actions_for(kind, session, p.choice.as_ref());
        let logo = p.provider.as_deref().and_then(|prov| {
            let key = crate::app::provider_logo_key(prov)?;
            self.logos.get(&key).cloned().unwrap_or_else(|| {
                let made = provider_logo(prov);
                self.logos.insert(key, made.clone());
                made
            })
        });
        let logo = logo.or_else(teacode_logo);
        let spec = ToastSpec {
            session: session.to_string(),
            content: p.content,
            logo: logo.map(|l| toast_xml::file_url(&l)),
            image: p.image.map(|i| toast_xml::file_url(&i)),
            timestamp: Some(p.timestamp),
            reply_box,
            actions,
            sound,
        };
        let xml = toast_xml::toast_xml(&spec);
        if std::env::var_os("TEACODE_NOTIFY_DEBUG").is_some() {
            eprintln!("[notify] toast {session} ({kind:?}): {xml}");
        }
        toaster.show(xml, toast_xml::tag_for(session));
        if sound {
            self.last_sound = Some(now);
        }
        self.shown.insert(session.to_string(), (kind, p.ask_id));
    }
}

fn agent_name(info: &SessionInfo, author: Option<&(String, String)>) -> String {
    if !info.agent.trim().is_empty() {
        return info.agent.clone();
    }
    author.map(|(label, _)| label.clone()).unwrap_or_default()
}

fn is_image(path: &str) -> bool {
    matches!(content::file_mark(path), Some("🖼️")) && !path.to_ascii_lowercase().ends_with(".svg")
}

fn now_iso() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    iso_utc(secs)
}

/// Seconds since the epoch as `YYYY-MM-DDTHH:MM:SSZ`.
pub fn iso_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Civil from days (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, (rem % 3600) / 60, rem % 60)
}

/// The teacode icon as a file, for toasts without a provider mark.
fn teacode_logo() -> Option<String> {
    let path = platform::cache_dir()?.join("teacode.png");
    write_cached(&path, TEACODE_PNG).then(|| path.display().to_string())
}

/// The agent's mark, the same one the chat shows beside its replies (e.g. the
/// Claude mark for Claude Code, not Anthropic's), on a light disc as a PNG the
/// toast can show circle-cropped.
fn provider_logo(provider: &str) -> Option<String> {
    let key = crate::app::provider_logo_key(provider)?;
    let svg = crate::app::provider_logo_svg(provider)?;
    let path: PathBuf = platform::cache_dir()?.join(format!("logo-{}.png", sanitize(&key)));
    if path.exists() {
        return Some(path.display().to_string());
    }
    let png = logo_png(svg, 96)?;
    write_cached(&path, &png).then(|| path.display().to_string())
}

fn sanitize(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect()
}

fn write_cached(path: &std::path::Path, bytes: &[u8]) -> bool {
    if std::fs::read(path).is_ok_and(|b| b == bytes) {
        return true;
    }
    path.parent().is_some_and(|d| std::fs::create_dir_all(d).is_ok()) && std::fs::write(path, bytes).is_ok()
}

/// Renders an SVG mark centred on a light disc (monochrome marks draw black).
pub fn logo_png(svg: &[u8], size: u32) -> Option<Vec<u8>> {
    use resvg::tiny_skia::{FillRule, Paint, PathBuilder, Pixmap, Transform};
    use resvg::usvg;
    let tree = usvg::Tree::from_data(svg, &usvg::Options::default()).ok()?;
    let mut pixmap = Pixmap::new(size, size)?;
    let s = size as f32;
    let disc = PathBuilder::from_circle(s / 2.0, s / 2.0, s / 2.0)?;
    let mut paint = Paint::default();
    paint.set_color_rgba8(0xF4, 0xF1, 0xEA, 0xFF);
    paint.anti_alias = true;
    pixmap.fill_path(&disc, &paint, FillRule::Winding, Transform::identity(), None);
    let (w, h) = (tree.size().width(), tree.size().height());
    let longest = w.max(h);
    if longest <= 0.0 {
        return None;
    }
    let scale = s * 0.56 / longest;
    let (tx, ty) = ((s - w * scale) / 2.0, (s - h * scale) / 2.0);
    resvg::render(&tree, Transform::from_row(scale, 0.0, 0.0, scale, tx, ty), &mut pixmap.as_mut());
    pixmap.encode_png().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_dates() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(1_796_731_200), "2026-12-08T12:00:00Z");
        assert_eq!(iso_utc(951_782_400), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn logos_render() {
        let svg = br#"<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="2" width="20" height="20"/></svg>"#;
        let png = logo_png(svg, 64).expect("renders");
        assert_eq!(&png[1..4], b"PNG");
        let img = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!(img.dimensions(), (64, 64));
        assert_eq!(img.get_pixel(0, 0)[3], 0, "outside the disc is clear");
        assert_eq!(img.get_pixel(32, 32).0, [0, 0, 0, 255], "the mark is drawn");
        assert_eq!(img.get_pixel(32, 4).0, [0xF4, 0xF1, 0xEA, 0xFF], "the disc is light");
    }

    #[test]
    fn images_only_raster() {
        assert!(is_image("C:/a/b.PNG"));
        assert!(!is_image("C:/a/b.svg"));
        assert!(!is_image("C:/a/b.pdf"));
    }
}
