//! Embedded Phosphor SVG icons (https://phosphoricons.com) and GPUI AssetSource.

use std::borrow::Cow;

use anyhow::Result;
use gpui::{px, svg, AssetSource, Rgba, SharedString, Styled, Svg};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Icon {
    ArrowClockwise,
    ArrowDown,
    ArrowLeft,
    ArrowRight,
    At,
    Bell,
    CaretDown,
    CaretUp,
    ChatCircle,
    Check,
    Copy,
    Crosshair,
    Eraser,
    FilePlus,
    FileText,
    Folder,
    Globe,
    Link,
    MagnifyingGlass,
    PaperPlaneRightFill,
    PencilSimple,
    PlayFill,
    Plus,
    PushPin,
    PushPinFill,
    SidebarSimple,
    Sparkle,
    StopFill,
    Terminal,
    Trash,
    X,
}

impl Icon {
    pub const fn path(self) -> &'static str {
        match self {
            Self::ArrowClockwise => "icons/arrow-clockwise.svg",
            Self::ArrowDown => "icons/arrow-down.svg",
            Self::ArrowLeft => "icons/arrow-left.svg",
            Self::ArrowRight => "icons/arrow-right.svg",
            Self::At => "icons/at.svg",
            Self::Bell => "icons/bell.svg",
            Self::CaretDown => "icons/caret-down.svg",
            Self::CaretUp => "icons/caret-up.svg",
            Self::ChatCircle => "icons/chat-circle.svg",
            Self::Check => "icons/check.svg",
            Self::Copy => "icons/copy.svg",
            Self::Crosshair => "icons/crosshair.svg",
            Self::Eraser => "icons/eraser.svg",
            Self::FilePlus => "icons/file-plus.svg",
            Self::FileText => "icons/file-text.svg",
            Self::Folder => "icons/folder.svg",
            Self::Globe => "icons/globe.svg",
            Self::Link => "icons/link.svg",
            Self::MagnifyingGlass => "icons/magnifying-glass.svg",
            Self::PaperPlaneRightFill => "icons/paper-plane-right-fill.svg",
            Self::PencilSimple => "icons/pencil-simple.svg",
            Self::PlayFill => "icons/play-fill.svg",
            Self::Plus => "icons/plus.svg",
            Self::PushPin => "icons/push-pin.svg",
            Self::PushPinFill => "icons/push-pin-fill.svg",
            Self::SidebarSimple => "icons/sidebar-simple.svg",
            Self::Sparkle => "icons/sparkle.svg",
            Self::StopFill => "icons/stop-fill.svg",
            Self::Terminal => "icons/terminal.svg",
            Self::Trash => "icons/trash.svg",
            Self::X => "icons/x.svg",
        }
    }
}

const ALL_ICONS: &[(&str, &[u8])] = &[
    ("icons/arrow-clockwise.svg", include_bytes!("../assets/icons/arrow-clockwise.svg")),
    ("icons/arrow-down.svg", include_bytes!("../assets/icons/arrow-down.svg")),
    ("icons/arrow-left.svg", include_bytes!("../assets/icons/arrow-left.svg")),
    ("icons/arrow-right.svg", include_bytes!("../assets/icons/arrow-right.svg")),
    ("icons/at.svg", include_bytes!("../assets/icons/at.svg")),
    ("icons/bell.svg", include_bytes!("../assets/icons/bell.svg")),
    ("icons/caret-down.svg", include_bytes!("../assets/icons/caret-down.svg")),
    ("icons/caret-up.svg", include_bytes!("../assets/icons/caret-up.svg")),
    ("icons/chat-circle.svg", include_bytes!("../assets/icons/chat-circle.svg")),
    ("icons/check.svg", include_bytes!("../assets/icons/check.svg")),
    ("icons/copy.svg", include_bytes!("../assets/icons/copy.svg")),
    ("icons/crosshair.svg", include_bytes!("../assets/icons/crosshair.svg")),
    ("icons/eraser.svg", include_bytes!("../assets/icons/eraser.svg")),
    ("icons/file-plus.svg", include_bytes!("../assets/icons/file-plus.svg")),
    ("icons/file-text.svg", include_bytes!("../assets/icons/file-text.svg")),
    ("icons/folder.svg", include_bytes!("../assets/icons/folder.svg")),
    ("icons/globe.svg", include_bytes!("../assets/icons/globe.svg")),
    ("icons/link.svg", include_bytes!("../assets/icons/link.svg")),
    ("icons/magnifying-glass.svg", include_bytes!("../assets/icons/magnifying-glass.svg")),
    (
        "icons/paper-plane-right-fill.svg",
        include_bytes!("../assets/icons/paper-plane-right-fill.svg"),
    ),
    ("icons/pencil-simple.svg", include_bytes!("../assets/icons/pencil-simple.svg")),
    ("icons/play-fill.svg", include_bytes!("../assets/icons/play-fill.svg")),
    ("icons/plus.svg", include_bytes!("../assets/icons/plus.svg")),
    ("icons/push-pin.svg", include_bytes!("../assets/icons/push-pin.svg")),
    ("icons/push-pin-fill.svg", include_bytes!("../assets/icons/push-pin-fill.svg")),
    ("icons/sidebar-simple.svg", include_bytes!("../assets/icons/sidebar-simple.svg")),
    ("icons/sparkle.svg", include_bytes!("../assets/icons/sparkle.svg")),
    ("icons/stop-fill.svg", include_bytes!("../assets/icons/stop-fill.svg")),
    ("icons/terminal.svg", include_bytes!("../assets/icons/terminal.svg")),
    ("icons/trash.svg", include_bytes!("../assets/icons/trash.svg")),
    ("icons/x.svg", include_bytes!("../assets/icons/x.svg")),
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
