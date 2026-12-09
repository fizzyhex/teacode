//! Embedded Phosphor SVG icons (https://phosphoricons.com) and GPUI AssetSource.

use std::borrow::Cow;
use std::time::Duration;

use anyhow::Result;
use gpui::{
    div, px, svg, Animation, AnimationExt, AnyElement, AssetSource, ElementId, IntoElement,
    ParentElement, Rgba, SharedString, Styled, Svg,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Icon {
    ArrowBendDownRight,
    ArrowBendUpLeft,
    ArrowClockwise,
    ArrowDown,
    ArrowLeft,
    ArrowsInSimple,
    ArrowRight,
    ArrowSquareOut,
    At,
    BatteryCharging,
    Bell,
    BellSlash,
    BookFlip0,
    BookFlip1,
    BookFlip2,
    BookFlip3,
    BookFlip4,
    BookFlip5,
    BookOpen,
    Broadcast,
    BroadcastCore,
    BroadcastWaves,
    CalendarBlank,
    CaretDown,
    CaretUp,
    ChatCircle,
    Check,
    Checks,
    Copy,
    Crosshair,
    Desktop,
    DeviceMobile,
    Eraser,
    File,
    FilePlus,
    FileText,
    Folder,
    GitBranch,
    Gauge,
    Globe,
    Image,
    Laptop,
    Link,
    MagnifyingGlass,
    PaperPlaneRightFill,
    Paperclip,
    Pause,
    Stop,
    PencilSimple,
    PlayFill,
    Minus,
    Plus,
    PushPin,
    PushPinFill,
    SidebarSimple,
    Sparkle,
    Stack,
    StopFill,
    TeacupFill,
    Terminal,
    Timer,
    Clock,
    Trash,
    DownloadSimple,
    ListChecks,
    Question,
    ShieldCheck,
    ShieldFill,
    ShieldStar,
    HandPalm,
    LockOpen,
    SignIn,
    Warning,
    AndroidLogo,
    AppleLogo,
    CaretRight,
    LinuxLogo,
    WindowsLogo,
    X,
}

impl Icon {
    pub const fn path(self) -> &'static str {
        match self {
            Self::ArrowBendDownRight => "icons/arrow-bend-down-right.svg",
            Self::ArrowBendUpLeft => "icons/arrow-bend-up-left.svg",
            Self::ArrowClockwise => "icons/arrow-clockwise.svg",
            Self::ArrowDown => "icons/arrow-down.svg",
            Self::ArrowLeft => "icons/arrow-left.svg",
            Self::ArrowsInSimple => "icons/arrows-in-simple.svg",
            Self::ArrowRight => "icons/arrow-right.svg",
            Self::ArrowSquareOut => "icons/arrow-square-out.svg",
            Self::At => "icons/at.svg",
            Self::BatteryCharging => "icons/battery-charging.svg",
            Self::Bell => "icons/bell.svg",
            Self::BellSlash => "icons/bell-slash.svg",
            Self::BookFlip0 => "icons/book-flip-0.svg",
            Self::BookFlip1 => "icons/book-flip-1.svg",
            Self::BookFlip2 => "icons/book-flip-2.svg",
            Self::BookFlip3 => "icons/book-flip-3.svg",
            Self::BookFlip4 => "icons/book-flip-4.svg",
            Self::BookFlip5 => "icons/book-flip-5.svg",
            Self::BookOpen => "icons/book-open.svg",
            Self::Broadcast => "icons/broadcast.svg",
            Self::BroadcastCore => "icons/broadcast-core.svg",
            Self::BroadcastWaves => "icons/broadcast-waves.svg",
            Self::CalendarBlank => "icons/calendar-blank.svg",
            Self::CaretDown => "icons/caret-down.svg",
            Self::CaretUp => "icons/caret-up.svg",
            Self::ChatCircle => "icons/chat-circle.svg",
            Self::Check => "icons/check.svg",
            Self::Checks => "icons/checks.svg",
            Self::Copy => "icons/copy.svg",
            Self::Crosshair => "icons/crosshair.svg",
            Self::Desktop => "icons/desktop.svg",
            Self::DeviceMobile => "icons/device-mobile.svg",
            Self::Eraser => "icons/eraser.svg",
            Self::File => "icons/file.svg",
            Self::FilePlus => "icons/file-plus.svg",
            Self::FileText => "icons/file-text.svg",
            Self::Folder => "icons/folder.svg",
            Self::GitBranch => "icons/git-branch.svg",
            Self::Gauge => "icons/gauge.svg",
            Self::Globe => "icons/globe.svg",
            Self::Image => "icons/image.svg",
            Self::Laptop => "icons/laptop.svg",
            Self::Link => "icons/link.svg",
            Self::MagnifyingGlass => "icons/magnifying-glass.svg",
            Self::PaperPlaneRightFill => "icons/paper-plane-right-fill.svg",
            Self::Paperclip => "icons/paperclip.svg",
            Self::Pause => "icons/pause.svg",
            Self::Stop => "icons/stop.svg",
            Self::PencilSimple => "icons/pencil-simple.svg",
            Self::PlayFill => "icons/play-fill.svg",
            Self::Minus => "icons/minus.svg",
            Self::Plus => "icons/plus.svg",
            Self::PushPin => "icons/push-pin.svg",
            Self::PushPinFill => "icons/push-pin-fill.svg",
            Self::SidebarSimple => "icons/sidebar-simple.svg",
            Self::Sparkle => "icons/sparkle.svg",
            Self::Stack => "icons/stack.svg",
            Self::StopFill => "icons/stop-fill.svg",
            Self::TeacupFill => "icons/teacup-fill.svg",
            Self::Terminal => "icons/terminal.svg",
            Self::Timer => "icons/timer.svg",
            Self::Clock => "icons/clock.svg",
            Self::Trash => "icons/trash.svg",
            Self::DownloadSimple => "icons/download-simple.svg",
            Self::ListChecks => "icons/list-checks.svg",
            Self::Question => "icons/question.svg",
            Self::ShieldCheck => "icons/shield-check.svg",
            Self::ShieldFill => "icons/shield-fill.svg",
            Self::ShieldStar => "icons/shield-star.svg",
            Self::HandPalm => "icons/hand-palm.svg",
            Self::LockOpen => "icons/lock-simple-open.svg",
            Self::SignIn => "icons/sign-in.svg",
            Self::Warning => "icons/warning.svg",
            Self::AndroidLogo => "icons/android-logo.svg",
            Self::AppleLogo => "icons/apple-logo.svg",
            Self::CaretRight => "icons/caret-right.svg",
            Self::LinuxLogo => "icons/linux-logo.svg",
            Self::WindowsLogo => "icons/windows-logo.svg",
            Self::X => "icons/x.svg",
        }
    }
}

const ALL_ICONS: &[(&str, &[u8])] = &[
    ("icons/arrow-bend-down-right.svg", include_bytes!("../assets/icons/arrow-bend-down-right.svg")),
    ("icons/arrow-bend-up-left.svg", include_bytes!("../assets/icons/arrow-bend-up-left.svg")),
    ("icons/arrow-clockwise.svg", include_bytes!("../assets/icons/arrow-clockwise.svg")),
    ("icons/arrow-down.svg", include_bytes!("../assets/icons/arrow-down.svg")),
    ("icons/arrow-left.svg", include_bytes!("../assets/icons/arrow-left.svg")),
    ("icons/arrows-in-simple.svg", include_bytes!("../assets/icons/arrows-in-simple.svg")),
    ("icons/arrow-right.svg", include_bytes!("../assets/icons/arrow-right.svg")),
    ("icons/arrow-square-out.svg", include_bytes!("../assets/icons/arrow-square-out.svg")),
    ("icons/at.svg", include_bytes!("../assets/icons/at.svg")),
    ("icons/battery-charging.svg", include_bytes!("../assets/icons/battery-charging.svg")),
    ("icons/bell.svg", include_bytes!("../assets/icons/bell.svg")),
    ("icons/bell-slash.svg", include_bytes!("../assets/icons/bell-slash.svg")),
    ("icons/book-flip-0.svg", include_bytes!("../assets/icons/book-flip-0.svg")),
    ("icons/book-flip-1.svg", include_bytes!("../assets/icons/book-flip-1.svg")),
    ("icons/book-flip-2.svg", include_bytes!("../assets/icons/book-flip-2.svg")),
    ("icons/book-flip-3.svg", include_bytes!("../assets/icons/book-flip-3.svg")),
    ("icons/book-flip-4.svg", include_bytes!("../assets/icons/book-flip-4.svg")),
    ("icons/book-flip-5.svg", include_bytes!("../assets/icons/book-flip-5.svg")),
    ("icons/book-open.svg", include_bytes!("../assets/icons/book-open.svg")),
    ("icons/broadcast.svg", include_bytes!("../assets/icons/broadcast.svg")),
    ("icons/broadcast-core.svg", include_bytes!("../assets/icons/broadcast-core.svg")),
    ("icons/broadcast-waves.svg", include_bytes!("../assets/icons/broadcast-waves.svg")),
    ("icons/calendar-blank.svg", include_bytes!("../assets/icons/calendar-blank.svg")),
    ("icons/caret-down.svg", include_bytes!("../assets/icons/caret-down.svg")),
    ("icons/caret-up.svg", include_bytes!("../assets/icons/caret-up.svg")),
    ("icons/chat-circle.svg", include_bytes!("../assets/icons/chat-circle.svg")),
    ("icons/check.svg", include_bytes!("../assets/icons/check.svg")),
    ("icons/checks.svg", include_bytes!("../assets/icons/checks.svg")),
    ("icons/copy.svg", include_bytes!("../assets/icons/copy.svg")),
    ("icons/crosshair.svg", include_bytes!("../assets/icons/crosshair.svg")),
    ("icons/desktop.svg", include_bytes!("../assets/icons/desktop.svg")),
    ("icons/device-mobile.svg", include_bytes!("../assets/icons/device-mobile.svg")),
    ("icons/eraser.svg", include_bytes!("../assets/icons/eraser.svg")),
    ("icons/file.svg", include_bytes!("../assets/icons/file.svg")),
    ("icons/file-plus.svg", include_bytes!("../assets/icons/file-plus.svg")),
    ("icons/file-text.svg", include_bytes!("../assets/icons/file-text.svg")),
    ("icons/folder.svg", include_bytes!("../assets/icons/folder.svg")),
    ("icons/git-branch.svg", include_bytes!("../assets/icons/git-branch.svg")),
    ("icons/gauge.svg", include_bytes!("../assets/icons/gauge.svg")),
    ("icons/globe.svg", include_bytes!("../assets/icons/globe.svg")),
    ("icons/image.svg", include_bytes!("../assets/icons/image.svg")),
    ("icons/laptop.svg", include_bytes!("../assets/icons/laptop.svg")),
    ("icons/link.svg", include_bytes!("../assets/icons/link.svg")),
    ("icons/magnifying-glass.svg", include_bytes!("../assets/icons/magnifying-glass.svg")),
    (
        "icons/paper-plane-right-fill.svg",
        include_bytes!("../assets/icons/paper-plane-right-fill.svg"),
    ),
    ("icons/paperclip.svg", include_bytes!("../assets/icons/paperclip.svg")),
    ("icons/pause.svg", include_bytes!("../assets/icons/pause.svg")),
    ("icons/pencil-simple.svg", include_bytes!("../assets/icons/pencil-simple.svg")),
    ("icons/play-fill.svg", include_bytes!("../assets/icons/play-fill.svg")),
    ("icons/minus.svg", include_bytes!("../assets/icons/minus.svg")),
    ("icons/plus.svg", include_bytes!("../assets/icons/plus.svg")),
    ("icons/push-pin.svg", include_bytes!("../assets/icons/push-pin.svg")),
    ("icons/push-pin-fill.svg", include_bytes!("../assets/icons/push-pin-fill.svg")),
    ("icons/sidebar-simple.svg", include_bytes!("../assets/icons/sidebar-simple.svg")),
    ("icons/sparkle.svg", include_bytes!("../assets/icons/sparkle.svg")),
    ("icons/stack.svg", include_bytes!("../assets/icons/stack.svg")),
    ("icons/stop.svg", include_bytes!("../assets/icons/stop.svg")),
    ("icons/stop-fill.svg", include_bytes!("../assets/icons/stop-fill.svg")),
    ("icons/teacup-fill.svg", include_bytes!("../assets/icons/teacup-fill.svg")),
    ("icons/terminal.svg", include_bytes!("../assets/icons/terminal.svg")),
    ("icons/timer.svg", include_bytes!("../assets/icons/timer.svg")),
    ("icons/clock.svg", include_bytes!("../assets/icons/clock.svg")),
    ("icons/trash.svg", include_bytes!("../assets/icons/trash.svg")),
    ("icons/download-simple.svg", include_bytes!("../assets/icons/download-simple.svg")),
    ("icons/list-checks.svg", include_bytes!("../assets/icons/list-checks.svg")),
    ("icons/question.svg", include_bytes!("../assets/icons/question.svg")),
    ("icons/shield-check.svg", include_bytes!("../assets/icons/shield-check.svg")),
    ("icons/shield-fill.svg", include_bytes!("../assets/icons/shield-fill.svg")),
    ("icons/shield-star.svg", include_bytes!("../assets/icons/shield-star.svg")),
    ("icons/hand-palm.svg", include_bytes!("../assets/icons/hand-palm.svg")),
    ("icons/lock-simple-open.svg", include_bytes!("../assets/icons/lock-simple-open.svg")),
    ("icons/sign-in.svg", include_bytes!("../assets/icons/sign-in.svg")),
    ("icons/warning.svg", include_bytes!("../assets/icons/warning.svg")),
    ("icons/android-logo.svg", include_bytes!("../assets/icons/android-logo.svg")),
    ("icons/apple-logo.svg", include_bytes!("../assets/icons/apple-logo.svg")),
    ("icons/caret-right.svg", include_bytes!("../assets/icons/caret-right.svg")),
    ("icons/linux-logo.svg", include_bytes!("../assets/icons/linux-logo.svg")),
    ("icons/windows-logo.svg", include_bytes!("../assets/icons/windows-logo.svg")),
    ("icons/x.svg", include_bytes!("../assets/icons/x.svg")),
    ("brew/cup.svg", include_bytes!("../assets/brew/cup.svg")),
    ("brew/steam.svg", include_bytes!("../assets/brew/steam.svg")),
    ("brew/tea.svg", include_bytes!("../assets/brew/tea.svg")),
    ("status/ring-arc.svg", include_bytes!("../assets/status/ring-arc.svg")),
    ("status/ring-track.svg", include_bytes!("../assets/status/ring-track.svg")),
    ("terminal/idle-0.svg", include_bytes!("../assets/terminal/idle-0.svg")),
    ("terminal/idle-1.svg", include_bytes!("../assets/terminal/idle-1.svg")),
    ("terminal/running-0.svg", include_bytes!("../assets/terminal/running-0.svg")),
    ("terminal/running-1.svg", include_bytes!("../assets/terminal/running-1.svg")),
    ("terminal/running-2.svg", include_bytes!("../assets/terminal/running-2.svg")),
    ("terminal/running-3.svg", include_bytes!("../assets/terminal/running-3.svg")),
    ("terminal/running-4.svg", include_bytes!("../assets/terminal/running-4.svg")),
    ("terminal/running-5.svg", include_bytes!("../assets/terminal/running-5.svg")),
    ("terminal/running-6.svg", include_bytes!("../assets/terminal/running-6.svg")),
    ("terminal/running-7.svg", include_bytes!("../assets/terminal/running-7.svg")),
    ("teabag/bag-light.svg", include_bytes!("../assets/teabag/bag-light.svg")),
    ("teabag/bag-shade.svg", include_bytes!("../assets/teabag/bag-shade.svg")),
    ("teabag/bag.svg", include_bytes!("../assets/teabag/bag.svg")),
    ("teabag/drop.svg", include_bytes!("../assets/teabag/drop.svg")),
    ("teabag/mug-body.svg", include_bytes!("../assets/teabag/mug-body.svg")),
    ("teabag/mug-deep.svg", include_bytes!("../assets/teabag/mug-deep.svg")),
    ("teabag/mug-inside-lit.svg", include_bytes!("../assets/teabag/mug-inside-lit.svg")),
    ("teabag/mug-inside.svg", include_bytes!("../assets/teabag/mug-inside.svg")),
    ("teabag/mug-light.svg", include_bytes!("../assets/teabag/mug-light.svg")),
    ("teabag/mug-lip.svg", include_bytes!("../assets/teabag/mug-lip.svg")),
    ("teabag/mug-rim.svg", include_bytes!("../assets/teabag/mug-rim.svg")),
    ("teabag/mug-shade.svg", include_bytes!("../assets/teabag/mug-shade.svg")),
    ("teabag/mug-shadow.svg", include_bytes!("../assets/teabag/mug-shadow.svg")),
    ("teabag/mug-spec.svg", include_bytes!("../assets/teabag/mug-spec.svg")),
    ("teabag/ripple.svg", include_bytes!("../assets/teabag/ripple.svg")),
    ("teabag/steam.svg", include_bytes!("../assets/teabag/steam.svg")),
    ("teabag/tag-shade.svg", include_bytes!("../assets/teabag/tag-shade.svg")),
    ("teabag/tag.svg", include_bytes!("../assets/teabag/tag.svg")),
    ("teabag/tea-gleam.svg", include_bytes!("../assets/teabag/tea-gleam.svg")),
    ("teabag/tea-shade.svg", include_bytes!("../assets/teabag/tea-shade.svg")),
    ("teabag/tea.svg", include_bytes!("../assets/teabag/tea.svg")),
];

pub struct Assets;

impl AssetSource for Assets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        Ok(ALL_ICONS
            .iter()
            .find(|(p, _)| *p == path)
            .map(|(_, bytes)| Cow::Borrowed(*bytes)))
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        Ok(ALL_ICONS
            .iter()
            .filter(|(p, _)| p.starts_with(path))
            .map(|(p, _)| SharedString::from(*p))
            .collect())
    }
}

pub fn icon(which: Icon, size_px: f32, color: Rgba) -> Svg {
    svg()
        .path(which.path())
        .size(px(size_px))
        .flex_shrink_0()
        .text_color(color)
}

const BOOK_FLIP_FRAMES: [Icon; 6] = [
    Icon::BookFlip0,
    Icon::BookFlip1,
    Icon::BookFlip2,
    Icon::BookFlip3,
    Icon::BookFlip4,
    Icon::BookFlip5,
];

/// Flipbook-style animated book icon whose pages turn smoothly from right to left.
pub fn flipbook_book_icon(id: impl Into<ElementId>, size_px: f32, color: Rgba) -> AnyElement {
    svg()
        .path(Icon::BookFlip0.path())
        .size(px(size_px))
        .flex_shrink_0()
        .text_color(color)
        .with_animation(
            id,
            Animation::new(Duration::from_millis(720)).repeat(),
            move |el, delta| {
                let idx = ((delta * BOOK_FLIP_FRAMES.len() as f32).floor() as usize)
                    .min(BOOK_FLIP_FRAMES.len() - 1);
                el.path(BOOK_FLIP_FRAMES[idx].path())
            },
        )
        .into_any_element()
}

/// Broadcast icon whose outer waves gently breathe while serving or sharing.
pub fn broadcast_live_icon(id: impl Into<ElementId>, size_px: f32, color: Rgba) -> AnyElement {
    if crate::theme::reduce_motion() {
        return svg().path(Icon::Broadcast.path()).size(px(size_px)).flex_shrink_0().text_color(color).into_any_element();
    }
    div()
        .relative()
        .size(px(size_px))
        .flex_shrink_0()
        .child(
            svg()
                .path(Icon::BroadcastCore.path())
                .size(px(size_px))
                .text_color(color),
        )
        .child(
            div()
                .absolute()
                .inset_0()
                .child(
                    svg()
                        .path(Icon::BroadcastWaves.path())
                        .size(px(size_px))
                        .text_color(color),
                )
                .with_animation(
                    id,
                    Animation::new(Duration::from_millis(2400)).repeat(),
                    |el, delta| {
                        let wave = 0.5 - 0.5 * (delta * std::f32::consts::TAU).cos();
                        el.opacity(0.24 + 0.72 * wave)
                    },
                ),
        )
        .into_any_element()
}
