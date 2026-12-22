//! The installer and uninstaller window: one small dark card in teacode's look.
//!
//! Install: Welcome (two choices) → Brewing (the throbber and a thin leaf
//! progress line) → Ready ("Open teacode"). An update skips Welcome and
//! reopens teacode by itself. Uninstall: Confirm (keep or delete your data)
//! → Removing → Removed.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use gpui::prelude::FluentBuilder;
use gpui::{
    img, point, px, size, AppContext, Bounds, Context, FontWeight, InteractiveElement, IntoElement, ObjectFit, StyledImage,
    ParentElement, QuitMode, Render, SharedString, StatefulInteractiveElement, Styled, TitlebarOptions, Window,
    WindowBounds, WindowControlArea, WindowOptions,
};

use super::engine::{self, InstallOptions, Outcome, SandboxStep, UninstallOptions, VERSION};
use super::layout::{self, Existing, Layout};
use super::payload::Footer;
use crate::icons::{icon, Icon};
use crate::theme::{colors, leaf_glow, mix, scale, tint, MONO_FONT};
use crate::widgets::{div, toggle_switch, StatefulHoverDiv};

pub const WINDOW_W: f32 = 520.0;
pub const WINDOW_H: f32 = 488.0;
const BAR_H: f32 = 36.0;
const FOOTER_H: f32 = 68.0;
/// The shortest the brewing shows: a flash of it reads as a glitch.
const MIN_BREW: Duration = Duration::from_millis(1600);

pub enum Start {
    Install { layout: Layout, setup: PathBuf, footer: Footer, update: bool },
    Uninstall { layout: Layout },
}

#[derive(Debug, Clone, PartialEq)]
enum Stage {
    Welcome,
    Working,
    Ready,
    Failed(String),
    ConfirmRemove,
    Removed,
}

#[derive(Default)]
struct Shared {
    fraction: f32,
    step: String,
    finished: Option<Result<Option<Outcome>, String>>,
}

struct SetupView {
    start: Start,
    stage: Stage,
    existing: Existing,
    login: bool,
    desktop: bool,
    /// Set up the sandbox for Discord friends (off unless asked: it needs Windows' permission).
    sandbox: bool,
    purge: bool,
    shared: Arc<Mutex<Shared>>,
    /// What the bar shows: eases toward the real fraction.
    shown: f32,
    outcome: Option<Outcome>,
    /// When the work began: the brewing shows for a moment even when it's quicker.
    began: std::time::Instant,
}

pub fn run(start: Start) {
    crate::palette::start(Default::default());
    gpui::application().with_assets(crate::icons::Assets).run(move |cx| {
        cx.set_quit_mode(QuitMode::Explicit);
        crate::theme::sync_reduce_motion(cx);
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        let title = match &start {
            Start::Install { .. } => "Install teacode",
            Start::Uninstall { .. } => "Remove teacode",
        };
        let bounds = Bounds::centered(None, size(px(WINDOW_W), px(WINDOW_H)), cx);
        let window = cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                titlebar: Some(TitlebarOptions {
                    title: Some(title.into()),
                    appears_transparent: true,
                    traffic_light_position: Some(point(px(12.0), px(12.0))),
                }),
                is_resizable: false,
                is_minimizable: true,
                ..Default::default()
            },
            move |window, cx| {
                crate::apply_window_icon(window);
                window.on_window_should_close(cx, |_, cx| {
                    // Never mid-install: the files would be half swapped.
                    !cx.global::<Busy>().0
                });
                cx.set_global(Busy(false));
                cx.new(|cx| SetupView::new(start, cx))
            },
        );
        match window {
            Ok(handle) => crate::automation::spawn_if_requested(handle.into(), cx),
            Err(err) => {
                eprintln!("[setup] couldn't open the window: {err}");
                cx.quit();
            }
        }
    });
}

/// Whether an install or removal is running (the window then won't close).
struct Busy(bool);
impl gpui::Global for Busy {}

impl SetupView {
    fn new(start: Start, cx: &mut Context<Self>) -> Self {
        let (existing, login, desktop, stage) = match &start {
            Start::Install { layout, .. } => {
                let prefs = crate::ui_prefs::UiPrefs::default_path().map(|p| crate::ui_prefs::UiPrefs::load(&p)).unwrap_or_default();
                (layout::existing(&layout.dir), prefs.launch_at_startup, layout.desktop_lnk().exists(), Stage::Welcome)
            }
            Start::Uninstall { layout } => (layout::existing(&layout.dir), false, false, Stage::ConfirmRemove),
        };
        let mut view = SetupView {
            start,
            stage,
            existing,
            login,
            desktop,
            sandbox: false,
            purge: false,
            shared: Arc::new(Mutex::new(Shared::default())),
            shown: 0.0,
            outcome: None,
            began: std::time::Instant::now(),
        };
        if matches!(view.start, Start::Install { update: true, .. }) {
            view.begin(cx);
        }
        view
    }

    fn is_update(&self) -> bool {
        matches!(self.start, Start::Install { update: true, .. })
    }

    /// Starts the install or removal on a worker thread, and the poll that follows it.
    fn begin(&mut self, cx: &mut Context<Self>) {
        self.stage = Stage::Working;
        self.shown = 0.0;
        self.began = std::time::Instant::now();
        *self.shared.lock().unwrap() = Shared { fraction: 0.0, step: "Getting ready".into(), finished: None };
        cx.set_global(Busy(true));
        let shared = self.shared.clone();
        match &self.start {
            Start::Install { layout, setup, footer, .. } => {
                let (layout, setup, footer) = (layout.clone(), setup.clone(), *footer);
                let sandbox = if self.sandbox { SandboxStep::Install } else { SandboxStep::UpgradeIfStale };
                let opts = InstallOptions { launch_at_login: Some(self.login), desktop_shortcut: self.desktop, sandbox };
                std::thread::spawn(move || {
                    let report = |f: f32, step: &str| {
                        let mut s = shared.lock().unwrap();
                        s.fraction = f;
                        if s.step != step {
                            s.step = step.to_string();
                        }
                    };
                    let res = engine::install(&layout, &setup, &footer, &opts, &report);
                    shared.lock().unwrap().finished = Some(res.map(Some));
                });
            }
            Start::Uninstall { layout } => {
                let layout = layout.clone();
                let opts = UninstallOptions { purge: self.purge, parent: None };
                std::thread::spawn(move || {
                    let report = |f: f32, step: &str| {
                        let mut s = shared.lock().unwrap();
                        s.fraction = f;
                        s.step = step.to_string();
                    };
                    let res = engine::uninstall(&layout, &opts, &report);
                    shared.lock().unwrap().finished = Some(res.map(|_| None));
                });
            }
        }
        cx.spawn(async move |this, cx| loop {
            cx.background_executor().timer(Duration::from_millis(33)).await;
            let Ok(working) = this.update(cx, |view, cx| view.poll(cx)) else { break };
            if !working {
                break;
            }
        })
        .detach();
        cx.notify();
    }

    /// One frame of progress. False once the work is over.
    fn poll(&mut self, cx: &mut Context<Self>) -> bool {
        let settled = self.began.elapsed() >= MIN_BREW;
        let (target, finished) = {
            let mut s = self.shared.lock().unwrap();
            (s.fraction, if settled { s.finished.take() } else { None })
        };
        self.shown += (target - self.shown) * 0.25;
        cx.notify();
        let Some(result) = finished else { return true };
        cx.set_global(Busy(false));
        match result {
            Ok(outcome) => {
                self.shown = 1.0;
                let removing = matches!(self.start, Start::Uninstall { .. });
                self.stage = if removing { Stage::Removed } else { Stage::Ready };
                self.outcome = outcome;
                if self.is_update() && !self.outcome.as_ref().is_some_and(|o| o.sandbox_note.is_some()) {
                    // An update reopens teacode and gets out of the way.
                    cx.spawn(async move |this, cx| {
                        cx.background_executor().timer(Duration::from_millis(1400)).await;
                        let _ = this.update(cx, |view, cx| view.open_teacode(cx));
                    })
                    .detach();
                }
            }
            Err(err) => self.stage = Stage::Failed(err),
        }
        false
    }

    fn open_teacode(&mut self, cx: &mut Context<Self>) {
        let exe = match (&self.outcome, &self.start) {
            (Some(out), _) => out.exe.clone(),
            (None, Start::Install { layout, .. }) => layout.exe(),
            _ => return cx.quit(),
        };
        if let Err(err) = engine::launch(&exe) {
            self.stage = Stage::Failed(err);
            cx.notify();
            return;
        }
        cx.quit();
    }

    fn headline(&self) -> (String, String) {
        let removing = matches!(self.start, Start::Uninstall { .. });
        match &self.stage {
            Stage::Welcome => {
                let sub = match &self.existing {
                    Existing::None => format!("Version {VERSION}"),
                    Existing::Release(v) if v == VERSION => format!("Reinstall version {VERSION}"),
                    Existing::Release(v) => format!("Update from {v} to {VERSION}"),
                    Existing::Other => format!("Replace this PC's dev build with {VERSION}"),
                };
                ("teacode".into(), sub)
            }
            Stage::Working if removing => ("Removing teacode".into(), String::new()),
            Stage::Working if self.is_update() => (format!("Updating to {VERSION}"), String::new()),
            Stage::Working => ("Brewing teacode".into(), String::new()),
            Stage::Ready if self.is_update() => ("Updated".into(), "Opening teacode…".into()),
            Stage::Ready if self.existing != Existing::None => (
                "teacode is ready".into(),
                "Your sessions, settings and devices are just as you left them.".into(),
            ),
            Stage::Ready => ("teacode is ready".into(), "Find it in Start whenever you want it.".into()),
            Stage::Failed(_) if removing => ("Couldn't remove teacode".into(), String::new()),
            Stage::Failed(_) => ("Couldn't finish installing".into(), String::new()),
            Stage::ConfirmRemove => (
                "Remove teacode?".into(),
                "The app, its shortcuts and its PATH entry leave this PC.".into(),
            ),
            Stage::Removed => ("teacode is removed".into(), "Thanks for brewing with us.".into()),
        }
    }

    fn hero(&self) -> impl IntoElement {
        let working = self.stage == Stage::Working;
        let glow = match self.stage {
            Stage::Ready => 0.22,
            Stage::Removed | Stage::ConfirmRemove => 0.06,
            _ => 0.12,
        };
        let size_px = 104.0;
        div().size(px(size_px)).flex().items_center().justify_center().child(if working {
            div()
                .size(px(size_px))
                .flex()
                .items_center()
                .justify_center()
                .child(crate::brewing::brewing("setup-brew", 64.0))
                .into_any_element()
        } else {
            let icon_choice = crate::app_icon::read_saved().unwrap_or_else(crate::app_icon::default_icon);
            div()
                .size(px(size_px))
                .rounded(px(28.0))
                .shadow(vec![leaf_glow(glow, 60.0, 4.0)])
                .when(matches!(self.stage, Stage::Removed), |d| d.opacity(0.55))
                .child(img(crate::app_icon::thumbnail(&icon_choice)).size_full().object_fit(ObjectFit::Contain))
                .into_any_element()
        })
    }

    fn option_row(&self, id: &'static str, label: &'static str, hint: Option<&'static str>, on: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let flip = cx.listener(move |this: &mut Self, _, _, cx| {
            match id {
                "login" => this.login = !this.login,
                "desktop" => this.desktop = !this.desktop,
                "sandbox" => this.sandbox = !this.sandbox,
                "purge" => this.purge = !this.purge,
                _ => {}
            }
            cx.notify();
        });
        div()
            .id(SharedString::from(format!("opt-{id}")))
            .w_full()
            .min_h(px(40.0))
            .px(px(14.0))
            .py(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(12.0))
            .cursor_pointer()
            .hover(|s| s.bg(colors::BG_HOVER()))
            .on_click(flip)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(div().text_size(px(13.0)).text_color(colors::TEXT_PRIMARY()).child(label))
                    .when_some(hint, |d, h| d.child(div().text_size(px(11.5)).text_color(colors::TEXT_MUTED()).child(h))),
            )
            .child(toggle_switch(format!("toggle-{id}"), on, false, None, |_, _, _| {}))
    }

    fn git_installed() -> bool {
        let candidates = [
            std::path::PathBuf::from(r"C:\Program Files\Git\cmd\git.exe"),
            std::path::PathBuf::from(r"C:\Program Files\Git\bin\bash.exe"),
            std::path::PathBuf::from(r"C:\Program Files (x86)\Git\cmd\git.exe"),
        ];
        if candidates.iter().any(|p| p.exists()) {
            return true;
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let base = std::path::PathBuf::from(local).join("Programs").join("Git");
            if base.join("cmd").join("git.exe").exists() || base.join("bin").join("bash.exe").exists() {
                return true;
            }
        }
        std::env::var_os("PATH").is_some_and(|paths| {
            std::env::split_paths(&paths).any(|dir| dir.join("git.exe").exists() || dir.join("git").exists())
        })
    }

    fn options(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let has_git = Self::git_installed();
        let rows: Vec<gpui::AnyElement> = match self.stage {
            Stage::Welcome => vec![
                self.option_row("login", "Start teacode when I sign in", Some("It waits in the tray, ready for your devices."), self.login, cx)
                    .into_any_element(),
                self.option_row("desktop", "Add a desktop shortcut", None, self.desktop, cx).into_any_element(),
                self.option_row(
                    "sandbox",
                    "Sandbox for Discord friends (recommended if you'll share the bot)",
                    Some(if has_git {
                        "Adds a hidden srt-sandbox Windows user with no access to your profile. Requires Git for Windows (found). Windows asks once."
                    } else {
                        "Adds a hidden srt-sandbox Windows user with no access to your profile. Requires Git for Windows (not detected — install from git-scm.com or winget)."
                    }),
                    self.sandbox,
                    cx,
                )
                .into_any_element(),
            ],
            Stage::ConfirmRemove => vec![self
                .option_row(
                    "purge",
                    "Also delete my sessions and settings",
                    Some("Kept unless you switch this on, so a reinstall picks up where you left off."),
                    self.purge,
                    cx,
                )
                .into_any_element()],
            _ => return None,
        };
        let mut card = div()
            .id("options")
            .w(px(380.0))
            .mt(px(22.0))
            .rounded(px(scale::RADIUS_CARD))
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .bg(tint(colors::BG_ELEVATED(), 0.8))
            .overflow_hidden()
            .flex()
            .flex_col();
        for (i, row) in rows.into_iter().enumerate() {
            if i > 0 {
                card = card.child(div().h(px(1.0)).w_full().bg(colors::BORDER_SUBTLE()));
            }
            card = card.child(row);
        }
        Some(card)
    }

    fn progress(&self) -> impl IntoElement {
        let step = self.shared.lock().map(|s| s.step.clone()).unwrap_or_default();
        let pct = (self.shown * 100.0).round().clamp(0.0, 100.0) as u32;
        div()
            .mt(px(22.0))
            .w(px(300.0))
            .flex()
            .flex_col()
            .items_center()
            .gap(px(10.0))
            .child(
                div()
                    .w_full()
                    .h(px(3.0))
                    .rounded(px(999.0))
                    .bg(colors::BORDER_SUBTLE())
                    .child(
                        div()
                            .h_full()
                            .w(gpui::relative(self.shown.clamp(0.0, 1.0)))
                            .rounded(px(999.0))
                            .bg(colors::ACCENT_LEAF())
                            .shadow(vec![leaf_glow(0.45, 8.0, 0.0)]),
                    ),
            )
            .child(
                div()
                    .flex()
                    .gap(px(6.0))
                    .text_size(px(12.0))
                    .text_color(colors::TEXT_MUTED())
                    .child(step)
                    .child(div().text_color(colors::TEXT_SECONDARY()).child(format!("{pct}%"))),
            )
    }

    fn footer(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let note: Option<gpui::AnyElement> = match (&self.stage, &self.start) {
            (Stage::Welcome, Start::Install { layout, .. }) => Some(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(div().text_size(px(11.5)).text_color(colors::TEXT_SECONDARY()).child("Done!"))
                    .child(
                        div()
                            .max_w(px(300.0))
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_ellipsis()
                            .font_family(MONO_FONT)
                            .text_size(px(10.5))
                            .text_color(colors::TEXT_MUTED())
                            .child(pretty_path(&layout.dir)),
                    )
                    .into_any_element(),
            ),
            (Stage::ConfirmRemove, Start::Uninstall { layout }) => Some(
                div()
                    .max_w(px(250.0))
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_ellipsis()
                    .font_family(MONO_FONT)
                    .text_size(px(10.5))
                    .text_color(colors::TEXT_MUTED())
                    .child(pretty_path(&layout.dir))
                    .into_any_element(),
            ),
            _ => None,
        };
        let mut buttons = div().flex().items_center().gap(px(8.0));
        match &self.stage {
            Stage::Welcome => {
                let label = match self.existing {
                    Existing::None => "Install",
                    Existing::Release(ref v) if v == VERSION => "Reinstall",
                    _ => "Update",
                };
                buttons = buttons.child(primary("install", label).on_click(cx.listener(|this, _, _, cx| this.begin(cx))));
            }
            Stage::Ready if !self.is_update() || self.outcome.as_ref().is_some_and(|o| o.sandbox_note.is_some()) => {
                buttons = buttons
                    .child(secondary("close", "Close").on_click(cx.listener(|_, _, _, cx| cx.quit())))
                    .child(primary("open", "Open teacode").on_click(cx.listener(|this, _, _, cx| this.open_teacode(cx))));
            }
            Stage::Failed(_) => {
                buttons = buttons
                    .child(secondary("close", "Close").on_click(cx.listener(|_, _, _, cx| cx.quit())))
                    .child(primary("retry", "Try again").on_click(cx.listener(|this, _, _, cx| this.begin(cx))));
            }
            Stage::ConfirmRemove => {
                buttons = buttons
                    .child(secondary("keep", "Keep teacode").on_click(cx.listener(|_, _, _, cx| cx.quit())))
                    .child(danger("remove", "Remove").on_click(cx.listener(|this, _, _, cx| this.begin(cx))));
            }
            Stage::Removed => {
                buttons = buttons.child(secondary("close", "Close").on_click(cx.listener(|_, _, _, cx| cx.quit())));
            }
            _ => {}
        }
        div()
            .h(px(FOOTER_H))
            .flex_shrink_0()
            .px(px(24.0))
            .flex()
            .items_center()
            .justify_between()
            .border_t_1()
            .border_color(colors::BORDER_SUBTLE())
            .bg(colors::BG_SURFACE())
            .child(div().min_w_0().children(note))
            .child(buttons)
    }

    fn title_bar(&self) -> impl IntoElement {
        let busy = self.stage == Stage::Working;
        div()
            .h(px(BAR_H))
            .flex_shrink_0()
            .flex()
            .child(div().id("drag").flex_1().h_full().window_control_area(WindowControlArea::Drag))
            .when(!busy, |d| {
                d.child(
                    div()
                        .id("win-close")
                        .w(px(46.0))
                        .h_full()
                        .flex()
                        .items_center()
                        .justify_center()
                        .window_control_area(WindowControlArea::Close)
                        .hover(|s| s.bg(gpui::rgb(0xc42b1c)))
                        .child(icon(Icon::X, 12.0, colors::TEXT_SECONDARY())),
                )
            })
    }
}

/// `C:\Users\me\AppData\Local\teacode` as `%LOCALAPPDATA%\teacode` when it is there.
fn pretty_path(path: &std::path::Path) -> String {
    let s = path.to_string_lossy().into_owned();
    if let Some(local) = std::env::var_os("LOCALAPPDATA").map(|v| v.to_string_lossy().into_owned()) {
        if let Some(rest) = s.strip_prefix(&local) {
            return format!("%LOCALAPPDATA%{rest}");
        }
    }
    s
}

fn button(id: &'static str, label: &'static str) -> StatefulHoverDiv {
    div()
        .id(id)
        .h(px(scale::CONTROL_LG))
        .px(px(16.0))
        .rounded(px(scale::RADIUS))
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_size(px(13.0))
        .active(|s| s.opacity(0.8))
        .child(label)
}

fn primary(id: &'static str, label: &'static str) -> StatefulHoverDiv {
    let leaf = colors::ACCENT_LEAF();
    button(id, label)
        .bg(leaf)
        .text_color(colors::BG_VOID())
        .font_weight(FontWeight::SEMIBOLD)
        .shadow(vec![leaf_glow(0.25, 16.0, 0.0)])
        .hover(move |s| s.bg(mix(leaf, gpui::rgb(0xffffff), 0.25)))
}

fn secondary(id: &'static str, label: &'static str) -> StatefulHoverDiv {
    button(id, label)
        .border_1()
        .border_color(colors::BORDER_STRONG())
        .text_color(colors::TEXT_SECONDARY())
        .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
}

fn danger(id: &'static str, label: &'static str) -> StatefulHoverDiv {
    let red = colors::ACCENT_RED();
    button(id, label)
        .bg(tint(red, 0.16))
        .border_1()
        .border_color(tint(red, 0.45))
        .text_color(mix(red, gpui::rgb(0xffffff), 0.35))
        .font_weight(FontWeight::MEDIUM)
        .hover(move |s| s.bg(tint(red, 0.26)))
}

impl Render for SetupView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (title, mut sub) = self.headline();
        if let (Stage::Ready, Some(note)) = (&self.stage, self.outcome.as_ref().and_then(|o| o.sandbox_note.clone())) {
            sub = note;
        }
        let error = match &self.stage {
            Stage::Failed(e) => Some(e.clone()),
            _ => None,
        };
        let working = self.stage == Stage::Working;
        let body = div()
            .flex_1()
            .min_h_0()
            .px(px(40.0))
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .pb(px(12.0))
            .child(self.hero())
            .child(
                div()
                    .mt(px(16.0))
                    .text_size(px(22.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(colors::TEXT_PRIMARY())
                    .child(title),
            )
            .when(!sub.is_empty(), |d| {
                d.child(div().mt(px(6.0)).text_size(px(13.0)).text_color(colors::TEXT_SECONDARY()).text_center().child(sub))
            })
            .when_some(error, |d, e| {
                d.child(
                    div()
                        .mt(px(14.0))
                        .max_w(px(400.0))
                        .px(px(12.0))
                        .py(px(8.0))
                        .rounded(px(scale::RADIUS))
                        .bg(tint(colors::ACCENT_RED(), 0.08))
                        .border_1()
                        .border_color(tint(colors::ACCENT_RED(), 0.25))
                        .text_size(px(12.0))
                        .text_color(mix(colors::ACCENT_RED(), colors::TEXT_PRIMARY(), 0.4))
                        .child(e),
                )
            })
            .when(working, |d| d.child(self.progress()))
            .children(self.options(cx));
        div()
            .id("setup-root")
            .size_full()
            .relative()
            .flex()
            .flex_col()
            .bg(colors::BG_VOID())
            .text_color(colors::TEXT_PRIMARY())
            // A soft leaf light from above, fading out by the middle of the card.
            .child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .right_0()
                    .h(px(260.0))
                    .bg(gpui::linear_gradient(
                        180.,
                        gpui::linear_color_stop(tint(colors::ACCENT_LEAF(), 0.07), 0.),
                        gpui::linear_color_stop(tint(colors::ACCENT_LEAF(), 0.0), 1.),
                    )),
            )
            .child(crate::theme::rim_light(0.10))
            .child(self.title_bar())
            .child(body)
            .child(self.footer(cx))
    }
}

