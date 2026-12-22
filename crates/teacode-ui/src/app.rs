use std::cell::RefCell;
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use gpui::prelude::FluentBuilder;
use gpui::{
    anchored, canvas, deferred, img, point, pulsating_between, px, rgba, Anchor as Corner,
    Animation, AnimationExt, AnyElement, AppContext, Bounds, ClickEvent, ClipboardItem, Context,
    Entity, FocusHandle, FontWeight, Image, ImageFormat, InteractiveElement, IntoElement,
    KeyDownEvent, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, ObjectFit,
    ParentElement, PathPromptOptions, Pixels, Point, Render, RenderImage, Rgba, ScrollDelta,
    ScrollEvent, ScrollHandle, SharedString, SpringAnimation, SpringConfig, StatefulInteractiveElement,
    Styled, StyledImage, Window, relative, App, DragMoveEvent, ExternalPaths, list, ListOffset,
    StyleRefinement, Subscription, WeakEntity,
};
use serde_json::{json, Value};

#[cfg(target_os = "windows")]
use crate::browser::{build_raw_browser_webview, create_browser_pane_from_webview};
#[cfg(not(target_os = "windows"))]
use crate::browser::create_browser_pane;
use crate::browser::{capture_webview_png, encode_frames_to_video, BrowserIpcEvent, BrowserPane};
use crate::highlight::{color_for_highlight, highlight_code};
use crate::icons::{broadcast_live_icon, flipbook_book_icon, icon, Icon};
use crate::input::{
    active_macro_query, active_mention_query_for_models, active_slash_query, macro_ranges,
    leading_mention_ranges, media_token_ranges, mention_ranges, TextInput, TextInputEvent,
};
use crate::markdown::{parse_markdown, InlineSpan, MdBlock, PillKind, PillLink, PillSpan};
use crate::media::{
    base64_encode, format_bytes, next_attachment_name, prompt_path, IncomingFiles,
    PendingAttachment,
};
use crate::prompt_bubble::{
    ColorBubbleState, ColorBubbleTarget, PromptBubbleState, StagedResponseTray,
};
use crate::prompt_link::{default_text, find_colors, insert_swatches, Rgba8};
use crate::protocol::{
    AuthorKind, BrowserTabInfo, CacheStats, ChatSection, DaemonEvent, GitStatus,
    LicensingPreference, MacroInfo,
    MediaAttachment, MemoryUndo, MediaKind, Mention, ModelInfo, Principal, ReasoningLevel, ScheduleTrigger,
    ScheduledMessage, SectionAuthor, session_folder, SessionDetail, SessionSummary, SubagentDetail, ToolRunInfo,
    ToolRunStatus, TurnInfo,
    UserMessage,
};
use crate::rpc::{DaemonClient, RpcInbox};
use crate::selection::{
    chip_suffix_text, chip_text, subtle_chip_suffix_text, subtle_chip_text, CHIP_PAD_X, drag_tracker, SelectableText,
    SelectionModel, SharedSelection, SpanStyle,
};
use crate::teabag::{teabag_overlay, TeabagPhase};
use crate::svg_anim::{
    has_smil_animation, rasterize_smil_first_frame, rasterize_smil_svg,
    rasterize_smil_svg_cancellable, rasterize_static_svg,
};
use crate::theme::{
    chat_bottom_fade, colors, dither_overlay, ease_out, float_shadow, Fade, leaf_glow, mix, pill_bg, rim_light,
    scale, sent_bubble_bg, sent_bubble_border, shimmer_text, sidebar_grain, tint, BackdropGrid, GridLight, PointerGlow, MONO_FONT,
};
use crate::util::{
    clock_local, complete_directories, cwd_folder_label, elapsed_secs_since_rfc3339, pending_folder_label,
    ensure_trailing_sep, format_tokens, format_turn_subtext, is_existing_dir, normalize_cwd_key,
    parse_rfc3339, relative_time, search_picker_entries, strip_ansi, unique_aliases, CwdHistory,
    agent_group_key, base_provider, group_agent_entries, PickerEntry, PickerRowKind,
};
use crate::visual::{format_chart_value, resolve_visual_spec, InlineVisual};
use crate::scroll::{ScrollAreaExt, ScrollCtl};
use crate::ui_prefs::SIDEBAR_W;
use crate::widgets::{div, drag_anchored, scrollbar, toggle_switch, tooltip, ChatScroll, ScrollbarState, StatefulHoverDiv};

/// `session_details`, for writing. Every change bumps `details_rev`, which
/// tells the conversation models (see `conv_model`) to rebuild. A macro, not
/// a method, so it borrows only those two fields.
macro_rules! details_mut {
    ($app:expr) => {{
        $app.details_rev += 1;
        &mut $app.session_details
    }};
}

mod adapters;
mod agent_commands;
mod app_icon_picker;
mod approvals;
mod asks;
mod browser_tabs;
mod command_replies;
mod commands;
mod composer_menu;
mod context_ring;
mod usage;
mod device_pills;
mod device_settings;
mod devices;
mod discord;
mod docs;
mod file_chips;
mod files;
mod finder;
pub(crate) mod ghost_text;
mod git_switcher;
mod home;
mod home_page;
mod home_stage;
mod instance_pills;
mod mcp;
mod tips;
mod md_blocks;
mod open_file;
mod presence;
mod mesh_demo;
mod message_actions;
mod model_pills;
mod model_profile;
mod pocket;
mod providers;
mod qr;
mod read_rows;
mod reflection;
mod remote;
mod reply_groups;
mod rich_code;
mod svg_stream;
mod run_on;
mod sidebar;
mod running_tasks;
mod schedules;
mod scheme_picker;
mod session_files;
mod session_list;
mod session_perf;
mod session_removal;
mod session_rename;
mod site_chips;
mod session_status;
mod subagent_tabs;
mod timeline;
mod titlebar;
mod turn_tools;
mod user_md;
mod viewer;
mod workspace;

use commands::CommandPicker;
use devices::{DevicesSheetSnapshot, DevicesUiState, PairingUiState};
use git_switcher::GitPicker;
use mcp::{McpSheetSnapshot, McpUiState};
use approvals::{ApprovalsMenuAction, ApprovalsSnapshot, ApprovalsUiState};
use discord::{DiscordSnapshot, DiscordUiState};
use providers::ProviderUiState;
use remote::{RemoteFocus, RemoteSheetSnapshot, RemoteUiState};
use run_on::{RunOnSnapshot, RunOnUiState};
use session_rename::{RenameSite, SessionRename};
use session_status::{RowBg, SessionStatusState};
use schedules::{EditingMessage, EditingScheduleItem, SchedulePopover};

use titlebar::{drag_region, TITLE_BAR_H};
pub(crate) use titlebar::CUSTOM_CHROME;
use workspace::{ConvScroll, DropHint, TileMotion, Tiling};
use docs::{DocOp, DocTab};
use viewer::Viewers;
use files::{FileHit, FileIndex, FileMention};

const GROUP_CHAT: u8 = 0;
const GROUP_POPOUT: u8 = 1;
const GROUP_TERMINAL: u8 = 2;
const CHAT_MAX_W: f32 = 880.0;
const TAB_FALL: Duration = Duration::from_millis(260);
pub(crate) const MENU_IN: Duration = Duration::from_millis(160);
pub(crate) const MENU_OUT: Duration = Duration::from_millis(130);

/// Where one of the composer's pickers or popovers opens (see `TeaCodeApp::composer_float`).
pub(crate) struct ComposerFloat {
    at: Point<Pixels>,
    below: bool,
    /// The height it has there.
    room: f32,
}

impl ComposerFloat {
    fn corner(&self) -> Corner {
        if self.below { Corner::TopLeft } else { Corner::BottomLeft }
    }

    fn right_corner(&self) -> Corner {
        if self.below { Corner::TopRight } else { Corner::BottomRight }
    }

    /// How far it still has to drift into place, away from the composer.
    fn drift(&self, presence: f32) -> Pixels {
        px((1.0 - presence) * if self.below { -6.0 } else { 6.0 })
    }

    /// The tallest its list may be: `most`, or what is left beside its `rest` (header, footer).
    fn list_h(&self, most: f32, rest: f32) -> Pixels {
        px((self.room - rest).min(most).max(96.0))
    }
}

/// Remembers the last rendered state of a floating surface so that when it
/// closes (or is replaced by a freshly opened one), the outgoing surface
/// lingers for `MENU_OUT` while fading back out.
pub(crate) struct PopoverTrack<T> {
    snapshot: Option<(Instant, T)>,
    closing: Option<(T, Instant)>,
}

impl<T> Default for PopoverTrack<T> {
    fn default() -> Self {
        Self { snapshot: None, closing: None }
    }
}

impl<T> PopoverTrack<T> {
    /// Syncs with the currently open surface (if any). Call once per frame
    /// before rendering.
    pub(crate) fn sync(&mut self, current: Option<(Instant, T)>) {
        let open_stamp = current.as_ref().map(|(at, _)| *at);
        if let Some((prev_stamp, prev)) = self.snapshot.take() {
            if open_stamp != Some(prev_stamp) {
                self.closing = Some((prev, Instant::now()));
            }
        }
        self.snapshot = current;
        if self.closing.as_ref().is_some_and(|(_, at)| at.elapsed() >= MENU_OUT) {
            self.closing = None;
        }
    }

    /// Returns the outgoing surface and its current `presence` (1→0), if one
    /// is still fading out, and marks `motion_live` for another frame.
    pub(crate) fn closing(&self, motion_live: &std::cell::Cell<bool>) -> Option<(&T, f32)> {
        if crate::theme::reduce_motion() {
            return None;
        }
        let (item, at) = self.closing.as_ref()?;
        let t = (at.elapsed().as_secs_f32() / MENU_OUT.as_secs_f32()).min(1.0);
        motion_live.set(true);
        Some((item, 1.0 - t))
    }
}

pub(crate) fn popover_open_presence(opened_at: Instant, motion_live: &std::cell::Cell<bool>) -> f32 {
    if crate::theme::reduce_motion() {
        return 1.0;
    }
    let t = opened_at.elapsed().as_secs_f32() / MENU_IN.as_secs_f32();
    if t < 1.0 {
        motion_live.set(true);
    }
    ease_out(t)
}

pub(crate) fn popover_shadow(presence: f32) -> Vec<gpui::BoxShadow> {
    float_shadow()
        .into_iter()
        .map(|mut sh| {
            sh.color.a *= presence;
            sh.offset.y *= 0.4 + 0.6 * presence;
            sh
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ActiveTab {
    Chat,
    Subagent(String),
    Terminal(String),
    Browser(String),
    /// A markdown document (note, file or popped-out section).
    Doc(String),
    /// A read-only code or text file (app/viewer.rs).
    Viewer(String),
}

impl ActiveTab {
    /// Stable, debug-friendly Tab ID identifying the session, tab kind, and target ID.
    /// Formats:
    /// - `<session_id>:chat`
    /// - `<session_id>:sub:<subagent_id>`
    /// - `<session_id>:term:<terminal_id>`
    /// - `<session_id>:browser:<browser_id>`
    /// - `<session_id>:doc:<doc_id>`
    /// - `<session_id>:view:<viewer_id>`
    fn tab_id(&self, session_id: &str) -> String {
        let prefix = if session_id.is_empty() { "none" } else { session_id };
        match self {
            Self::Chat => format!("{}:chat", prefix),
            Self::Subagent(sub_id) => format!("{}:sub:{}", prefix, sub_id),
            Self::Terminal(term_id) => format!("{}:term:{}", prefix, term_id),
            Self::Browser(browser_id) => format!("{}:browser:{}", prefix, browser_id),
            Self::Doc(doc_id) => format!("{}:doc:{}", prefix, doc_id),
            Self::Viewer(view_id) => format!("{}:view:{}", prefix, view_id),
        }
    }
}

struct PendingBrowserCommand {
    request_id: String,
    session_id: String,
    action: String,
    tab_id: Option<String>,
    params: serde_json::Value,
}

struct PendingBrowserIpcWaiter {
    rpc_request_id: String,
}

struct TerminalPane {
    id: String,
    session_id: String,
    title: String,
    buffer: String,
    exited: Option<i32>,
    busy: bool,
}

#[derive(Clone)]
struct CodeBlockRun {
    terminal_id: String,
    run_id: String,
}

#[derive(Clone)]
struct ImageLightbox {
    opened_at: Instant,
    path: PathBuf,
    title: String,
    kind: MediaKind,
    mime_type: Option<String>,
    size_bytes: Option<u64>,
    tool_id: Option<String>,
    /// The session it is from (id and title), when it was opened somewhere else.
    session: Option<(String, String)>,
    zoom: f32,
    natural_size: Option<(u32, u32)>,
    pan: Point<Pixels>,
    drag_start: Option<(Point<Pixels>, Point<Pixels>)>,
    dragged: bool,
}

#[derive(Clone)]
enum SvgCacheEntry {
    Loading,
    Static,
    Ready(Arc<RenderImage>),
    Failed,
}

enum TimelineItem {
    User(UserMessage),
    TurnActive {
        id: String,
        started_at: String,
    },
    Section(ChatSection),
    Tool(ToolRunInfo),
    /// An ended turn's line, at the turn's start (turn_tools.rs).
    TurnFinished(TurnInfo),
    /// Why a turn failed, where it ended.
    TurnFailed(TurnInfo),
    /// An agent's questions (`tc ask`).
    Ask(crate::protocol::AskInfo),
    /// Where the context was compacted (context_ring.rs).
    Compaction(crate::protocol::CompactionInfo),
}

impl TimelineItem {
    fn timestamp(&self) -> &str {
        match self {
            Self::User(u) => &u.timestamp,
            Self::TurnActive { started_at, .. } => started_at,
            Self::Section(s) => &s.created_at,
            Self::Tool(t) => &t.started_at,
            Self::TurnFinished(t) => &t.started_at,
            Self::TurnFailed(t) => t.finished_at.as_deref().unwrap_or(&t.started_at),
            Self::Ask(a) => &a.created_at,
            Self::Compaction(c) => &c.timestamp,
        }
    }

    fn sort_order(&self) -> u8 {
        match self {
            Self::User(_) => 0,
            // The line of a turn, running or ended, comes before what the model does in it.
            Self::TurnActive { .. } | Self::TurnFinished(_) => 1,
            Self::Tool(_) | Self::Section(_) | Self::Ask(_) => 2,
            Self::TurnFailed(_) => 3,
            Self::Compaction(_) => 4,
        }
    }

    /// Time order; at the same time a message, then a turn's line, then the rest.
    fn sort(items: &mut [TimelineItem]) {
        items.sort_by(|a, b| a.timestamp().cmp(b.timestamp()).then_with(|| a.sort_order().cmp(&b.sort_order())));
    }
}

/// A shell run of exactly `tc switch <ticket>` (or `teacode switch <ticket>`),
/// where a ticket is what the daemon mints: eight of `a-z` and `2-9`.
fn is_switch_command(cmd: Option<&str>) -> bool {
    let words: Vec<&str> = cmd.unwrap_or("").split_whitespace().collect();
    let ticket = |t: &str| t.len() == 8 && t.bytes().all(|b| b.is_ascii_lowercase() || (b'2'..=b'9').contains(&b));
    matches!(words.as_slice(), ["tc" | "teacode", "switch", t] if ticket(t))
}

/// Ids of the agent's own `tc switch` rows to leave out: the ones that
/// succeeded, with the "handed over to" row (tool `handover`) beside them in
/// the same unbroken run of tool rows, which says the same thing. A switch
/// that failed has no such row and keeps its row with the error.
fn hidden_switch_rows(timeline: &[TimelineItem]) -> std::collections::HashSet<String> {
    let succeeded_switch = |item: &TimelineItem| match item {
        TimelineItem::Tool(t) => {
            matches!(t.tool.as_str(), "bash" | "shell")
                && t.status == ToolRunStatus::Completed
                && t.exit_code.unwrap_or(0) == 0
                && is_switch_command(t.command.as_deref())
        }
        _ => false,
    };
    // Whether a handover row follows (or, going back, precedes) `ix` before any other kind of row.
    let handover_beside = |ix: usize, forward: bool| {
        let mut rest: Box<dyn Iterator<Item = &TimelineItem>> =
            if forward { Box::new(timeline[ix + 1..].iter()) } else { Box::new(timeline[..ix].iter().rev()) };
        rest.find_map(|it| match it {
            TimelineItem::Tool(t) => (t.tool == "handover").then_some(true),
            _ => Some(false),
        })
        .unwrap_or(false)
    };
    let mut hidden = std::collections::HashSet::new();
    for (ix, item) in timeline.iter().enumerate() {
        if let TimelineItem::Tool(t) = item {
            if succeeded_switch(item) && (handover_beside(ix, true) || handover_beside(ix, false)) {
                hidden.insert(t.id.clone());
            }
        }
    }
    hidden
}

/// A chip in a sent message: a file, an agent, a macro or an attachment.
struct UserToken {
    range: Range<usize>,
    accent: Rgba,
    /// A file's dimmed `:12-40`.
    suffix: Option<Range<usize>>,
    link: Option<LinkAction>,
    /// The room left for a file's icon, and which icon.
    icon: Option<(Range<usize>, Icon)>,
    /// A file that isn't there any more: struck through, dashed edge.
    missing: bool,
    tip: Option<(SharedString, Option<&'static str>)>,
}

/// The view scope conversation rows register their selectable text under.
const WORKSPACE_SCOPE: &str = "workspace";

/// Space above each conversation row, between it and the one before.
const CHAT_ROW_GAP: f32 = 14.0;
/// Space above the first conversation row.
const CHAT_TOP_PAD: f32 = 18.0;
/// Space below the last conversation row.
const CHAT_BOTTOM_PAD: f32 = 40.0;

/// One row of a conversation's virtualized list. Rows that show live state
/// (the active turn's clock, thinking, streaming text) read it when drawn.
enum ConvRow {
    TopPad,
    Interrupted,
    Empty,
    /// Consecutive image reads, shown side by side.
    Images(Vec<(ToolRunInfo, PathBuf)>),
    User(UserMessage),
    /// A reply: on its own or part of a message (reply_groups.rs).
    Section(ChatSection),
    /// A tool call, and the ended turn whose fold it belongs to, if any.
    Tool { tool: ToolRunInfo, children: Vec<ToolRunInfo>, turn: Option<String> },
    TurnActive { id: String, last_user_ts: Option<String> },
    /// An ended turn's line, and the tool calls it folds (turn_tools.rs).
    TurnFinished(TurnInfo, turn_tools::TurnTools),
    /// Why a turn failed, below what the model said (turn id, reason).
    TurnError(String, String),
    /// An agent's questions, with a fingerprint of the card's UI state.
    Ask { ask: crate::protocol::AskInfo, ui: u64 },
    /// The active turn's thinking, in this session.
    Thinking(String),
    /// A section still streaming in, by id.
    Streaming(String),
    Dots,
    /// A compaction divider, and whether its summary is open (context_ring.rs).
    Compaction(crate::protocol::CompactionInfo, bool),
    /// A compaction running now.
    Compacting,
    /// The room under the last row, with teacode's own tip if one shows
    /// (tips.rs): under the latest message's docked bar.
    BottomPad(Option<crate::protocol::TipInfo>),
}

impl ConvRow {
    /// Stable identity, unique within a conversation.
    fn key(&self) -> SharedString {
        match self {
            Self::TopPad => "pad:top".into(),
            Self::BottomPad(_) => "pad:bottom".into(),
            Self::Interrupted => "interrupted".into(),
            Self::Empty => "empty".into(),
            Self::Images(images) => format!("img:{}", images[0].0.id).into(),
            Self::User(m) => format!("u:{}", m.id).into(),
            Self::Section(s) => format!("s:{}", s.id).into(),
            Self::Tool { tool, .. } => format!("t:{}", tool.id).into(),
            Self::TurnActive { id, .. } => format!("turn:{id}").into(),
            Self::TurnFinished(t, _) => format!("turn:{}", t.id).into(),
            Self::TurnError(id, _) => format!("turn-error:{id}").into(),
            Self::Ask { ask, .. } => format!("a:{}", ask.id).into(),
            Self::Thinking(sid) => format!("thinking:{sid}").into(),
            // Shares its key with the section it becomes, so the card does
            // not replay its entrance when it lands.
            Self::Streaming(id) => format!("s:{id}").into(),
            Self::Dots => "dots".into(),
            Self::Compaction(c, _) => format!("compaction:{}", c.id).into(),
            Self::Compacting => "compacting".into(),
        }
    }

    /// A fingerprint of what the row was built from: a row whose fingerprint
    /// changes has to be measured again. Live rows report a constant; they
    /// sit at the bottom, in view, where the list re-measures every frame.
    fn signature(&self) -> u64 {
        fn of<T: serde::Serialize>(tag: u8, value: &T) -> u64 {
            let mut h = DefaultHasher::new();
            tag.hash(&mut h);
            serde_json::to_vec(value).unwrap_or_default().hash(&mut h);
            h.finish()
        }
        match self {
            Self::Images(images) => {
                let mut h = DefaultHasher::new();
                for (tool, path) in images {
                    of(0, tool).hash(&mut h);
                    path.hash(&mut h);
                }
                h.finish()
            }
            Self::User(m) => of(1, m),
            Self::Section(s) => of(2, s),
            Self::Tool { tool, children, .. } => of(3, &(tool, children)),
            Self::TurnFinished(t, tools) => of(4, &(t, tools)),
            Self::TurnError(id, err) => of(6, &(id, err)),
            Self::Ask { ask, ui } => of(5, &(ask, ui)),
            Self::BottomPad(Some(t)) => of(8, t),
            Self::Compaction(c, expanded) => of(5, &(c, expanded)),
            _ => 0,
        }
    }
}

/// What a conversation pane's rows were built from (see `conv_stamp`).
#[derive(Clone, PartialEq)]
struct ConvStamp {
    session: String,
    subagent: Option<String>,
    details_rev: u64,
    /// The first prompt is shown before the daemon has it (home.rs).
    sending: bool,
    streaming: bool,
    streaming_ids: Vec<String>,
    thinking: bool,
    turn: Option<(Option<String>, Option<String>)>,
}

/// The cached rows of one conversation pane.
struct ConvModel {
    stamp: ConvStamp,
    rows: Vec<ConvRow>,
    keys: Vec<SharedString>,
    sigs: Vec<u64>,
    /// Each row's part in a message, if any (reply_groups.rs).
    segs: Vec<Option<reply_groups::Seg>>,
    /// The last message or section, when only turn summaries follow it: its
    /// action bar is docked in the bottom pad. A message goes by its key.
    latest: Option<SharedString>,
    /// Row index of `latest`.
    latest_ix: Option<usize>,
}

/// A tab that was just closed, drawn falling out of the strip.
struct GhostTab {
    key: String,
    icon: Icon,
    label: String,
    next_key: Option<String>,
    at: Instant,
}

#[derive(Clone)]
struct DragMediaFile {
    path: PathBuf,
    title: String,
}

struct DragMediaPreview {
    title: String,
    /// Where the source was grabbed (see `drag_anchored`).
    grab: Point<Pixels>,
}

impl Render for DragMediaPreview {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        // A badge just below-right of the pointer, wherever the image was grabbed.
        drag_anchored(self.grab, point(px(-14.0), px(-16.0)), div()
            .px(px(10.0))
            .py(px(5.0))
            .rounded(px(7.0))
            .bg(colors::BG_POPOVER())
            .border_1()
            .border_color(colors::ACCENT_BLUE())
            .shadow_md()
            .flex()
            .items_center()
            .gap(px(6.0))
            .text_size(px(12.0))
            .font_weight(FontWeight::MEDIUM)
            .text_color(colors::TEXT_PRIMARY())
            .child(icon(Icon::Globe, 12.0, colors::ACCENT_BLUE()))
            .child(format!("Open {} in browser", self.title)))
    }
}

fn path_to_file_url(path: &Path) -> String {
    let abs = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    file_url_from_native(&abs.to_string_lossy())
}

/// `file:///C:/dir/a%20b.pdf` for `C:\dir\a b.pdf`; `file:///home/me/a.pdf`
/// for a Unix path; `file://server/share/a.pdf` for a network share.
fn file_url_from_native(native: &str) -> String {
    let mut s = native.replace('\\', "/");
    if let Some(stripped) = s.strip_prefix("//?/") {
        // The extended prefix: `//?/C:/x`, or `//?/UNC/server/share/x` for a share.
        s = match stripped.strip_prefix("UNC/") {
            Some(share) => format!("//{share}"),
            None => stripped.to_string(),
        };
    }
    let encoded = s
        .replace('%', "%25")
        .replace(' ', "%20")
        .replace('#', "%23")
        .replace('?', "%3F");
    if encoded.starts_with("//") {
        format!("file:{encoded}")
    } else if encoded.starts_with('/') {
        format!("file://{encoded}")
    } else {
        format!("file:///{encoded}")
    }
}

#[derive(Clone)]
enum LinkAction {
    RunScript { script_path: String, args: Vec<String> },
    PromptScript { label: String, script_path: String, args_template: String },
    Reply(String),
    Prompt { label: String, template: String },
    Color { color: Rgba8, raw: String },
    Url(String),
    FocusTab(String),
    /// A file mentioned as `@name`, or `@name:12-40` with lines.
    OpenFile(PathBuf, Option<(u32, u32)>),
    /// A reply's link to a local file (its target as written), drawn as a file chip.
    LinkedFile(String),
    /// A model pill (its `@model:"…"` handle): opens the model's profile card.
    ModelProfile(String),
    /// A device pill (its device id): opens Devices focused on it.
    Device(String),
}

#[derive(Clone)]
enum MenuAction {
    CopySelection,
    SelectAllChat,
    QuoteSelection,
    CopyText(String, &'static str),
    Pin(String),
    Unpin(String),
    Link(LinkAction),
    InputUndo,
    InputRedo,
    InputCut,
    InputCopy,
    InputPaste,
    InputSelectAll,
    InsertMention,
    OpenSession(String),
    CloseSubagentTab(String),
    DeleteSession(String),
    NewSession,
    /// Show the sessions of one device: `None` all, `"__local__"` this one.
    FilterSessions(Option<String>),
    NewTerminalTab,
    NewBrowserTab,
    CloseBrowserTab(String),
    LinkTabInChat(String),
    OpenToolTerminal(String),
    /// "Move to background" on a running tool's card (`tool.background`).
    BackgroundTool(String),
    /// Copy a tool's whole command when only its start was loaded (session id, tool id).
    CopyToolCommand(String, String),
    ClearTerminal(String),
    CloseTerminal(String),
    RunCodeBlock {
        session_id: String,
        run_key: String,
        shell: &'static str,
        code: String,
    },
    StopCodeBlock(String),
    OpenImageLightbox {
        path: PathBuf,
        title: String,
        tool_id: Option<String>,
    },
    CopyImage(PathBuf),
    OpenPathExternal(PathBuf),
    RevealInFolder(PathBuf),
    /// Open a file in a tab of its own (not tiled beside), by `open_file::route_for_file`:
    /// markdown in the editor, text and code in the viewer at its lines, the rest in a browser tab.
    OpenFileTab(PathBuf, Option<(u32, u32)>),
    CloseViewer(String),
    ScrollToBottom,
    NewNote,
    OpenFile,
    CloseDoc(String),
    DocEdit(String, DocOp),
    MentionFile(PathBuf),
    /// Mention lines of a file (1-based, inclusive).
    MentionFileLines(PathBuf, (u32, u32)),
    TileBeside(ActiveTab),
    Untile(ActiveTab),
    TileNext,
    ResetTiles,
    EqualizeTiles,
    FocusPane(i32, i32),
    OpenDevices,
    /// A device pill's menu: put its pill in the composer / open Devices at it.
    MentionDevice(String),
    OpenDeviceFocus(String),
    AttachFile,
    OpenSchedulePopover(Point<Pixels>),
    ScheduleSendNow {
        session_id: String,
        subagent_id: Option<String>,
        item_id: String,
    },
    ScheduleEditTrigger {
        session_id: String,
        subagent_id: Option<String>,
        item: ScheduledMessage,
        anchor: Point<Pixels>,
    },
    ScheduleEditText {
        session_id: String,
        subagent_id: Option<String>,
        item_id: String,
        text: String,
    },
    ScheduleMove {
        session_id: String,
        subagent_id: Option<String>,
        item_id: String,
        index: usize,
    },
    ScheduleRemove {
        session_id: String,
        subagent_id: Option<String>,
        item_id: String,
    },
    MessageSendNow {
        session_id: String,
        subagent_id: Option<String>,
        message_id: String,
    },
    MessageEdit {
        session_id: String,
        subagent_id: Option<String>,
        message_id: String,
        text: String,
    },
    MessageRetract {
        session_id: String,
        subagent_id: Option<String>,
        message_id: String,
    },
    /// The send button's menu: send the draft without asking for a reply.
    SendWithoutFollowUp,
    /// Rename a session in place, in the sidebar row or on its tab.
    RenameSession(String, RenameSite),
    /// A choice in the approvals sheet's menus.
    Approvals(ApprovalsMenuAction),
    /// A choice in the Devices sheet's dropdowns.
    Devices(device_settings::DevicesMenuAction),
}

#[derive(Clone)]
enum MenuEntry {
    Item {
        icon: Option<Icon>,
        label: SharedString,
        hint: Option<&'static str>,
        action: MenuAction,
        disabled: bool,
        danger: bool,
        /// The current choice in a menu of options: a check at the right.
        checked: bool,
    },
    Separator,
}

fn item(label: impl Into<SharedString>, hint: Option<&'static str>, action: MenuAction) -> MenuEntry {
    MenuEntry::Item { icon: None, label: label.into(), hint, action, disabled: false, danger: false, checked: false }
}

fn icon_item(icon: Icon, label: impl Into<SharedString>, hint: Option<&'static str>, action: MenuAction) -> MenuEntry {
    MenuEntry::Item { icon: Some(icon), label: label.into(), hint, action, disabled: false, danger: false, checked: false }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MenuOwner {
    NewTab,
    ComposerPlus,
    /// The send button's menu (right-click): grows upward from its right edge.
    ComposerSend,
    Layout,
}

#[derive(Clone)]
pub(crate) struct ContextMenu {
    opened_at: Instant,
    position: Point<Pixels>,
    entries: Vec<MenuEntry>,
    highlighted: Option<usize>,
    input: Option<Entity<TextInput>>,
    owner: Option<MenuOwner>,
}

#[derive(Clone)]
enum PickerMode {
    /// Typing `@query` in the composer; choosing replaces `range`.
    Insert { range: Range<usize> },
    /// Changing the model behind an existing `@alias` (token `range` in the composer, if any).
    Edit { range: Option<Range<usize>>, alias: String },
    /// Configuring the saved concrete model & reasoning preference for the Licensing subagent.
    LicensingPref,
}

#[derive(Clone)]
struct ModelPicker {
    opened_at: Instant,
    mode: PickerMode,
    query: String,
    highlighted: usize,
    anchor: Point<Pixels>,
    /// The vendor-agent group (see `agent_group_key`) listing its models.
    expanded_group: Option<String>,
}

#[derive(Clone)]
struct MacroPicker {
    opened_at: Instant,
    range: Range<usize>,
    query: String,
    highlighted: usize,
    anchor: Point<Pixels>,
}

#[derive(Clone)]
struct CwdPicker {
    opened_at: Instant,
    anchor: Point<Pixels>,
    highlighted: usize,
}

#[derive(Clone)]
struct CwdPickerSnapshot {
    picker: CwdPicker,
    query: String,
    entries: Vec<CwdSuggestionItem>,
}

#[derive(Clone)]
struct ConfirmDelete {
    opened_at: Instant,
    session_id: String,
    title: String,
}

#[derive(Clone)]
struct CwdSuggestionItem {
    path: String,
    is_recent: bool,
}

struct Toast {
    id: u64,
    text: String,
    error: bool,
    /// An Undo for a `/clear` (context_ring.rs).
    undo: Option<context_ring::ClearUndo>,
}

#[derive(Default)]
struct SessionLiveState {
    /// Live sections in arrival order: (section id, display path, buffer).
    streaming_sections: Vec<(String, String, String)>,
    /// Who is writing each live section, by section id (from its deltas).
    streaming_authors: HashMap<String, SectionAuthor>,
    streaming_active: bool,
    active_model: Option<String>,
    /// The reasoning since the turn's latest reply or tool (see `SessionLiveState::thinking`).
    active_thinking: String,
    /// A reply began streaming after `active_thinking`: the next reasoning starts afresh.
    thinking_stale: bool,
    thinking_expanded: bool,
    /// Live streamed tool output per tool id so inline cards can preview output in real time.
    tool_outputs: HashMap<String, String>,
    /// Active turn tracking for the top-of-turn live subtext.
    active_turn_id: Option<String>,
    active_turn_started_at: Option<String>,
    active_turn_started_instant: Option<Instant>,
    active_turn_tokens: u64,
    active_turn_usage_percent: Option<f64>,
    active_turn_usage_label: Option<String>,
    /// A message was sent and its turn hasn't finished yet. Set on send,
    /// cleared when the turn finishes, the send fails, or the daemon drops.
    awaiting_reply: bool,
}

/// What happened in a running turn, for its live reasoning (`SessionLiveState::thinking`).
enum LiveStep<'a> {
    Thinking(&'a str),
    /// A reply began streaming.
    ReplyStarted,
    /// A reply landed or a tool started.
    ItemLanded,
}

impl SessionLiveState {
    /// Live reasoning follows the turn: it sits after the latest reply or tool
    /// (above a reply streaming after it), so one that lands or a tool that
    /// starts ends it, and reasoning after a reply began starts afresh.
    fn thinking(&mut self, step: LiveStep<'_>) {
        match step {
            LiveStep::Thinking(delta) => {
                if self.thinking_stale {
                    self.active_thinking.clear();
                    self.thinking_stale = false;
                }
                self.active_thinking.push_str(delta);
            }
            LiveStep::ReplyStarted => self.thinking_stale = !self.active_thinking.is_empty(),
            LiveStep::ItemLanded => {
                self.active_thinking.clear();
                self.thinking_stale = false;
            }
        }
    }

    /// `sections` of a session just fetched: the replies still being written
    /// move out of them into the live ones, whole. The daemon sends each as far
    /// as the deltas before it, so the next delta carries on where it ends;
    /// what was here may lack its start (the window opened mid-reply, or the
    /// connection dropped). A live reply that has landed goes; one the detail
    /// doesn't know (an older daemon says nothing of them) stays as it is.
    fn catch_up(&mut self, sections: &mut Vec<ChatSection>) {
        self.streaming_sections.retain(|(id, _, _)| !sections.iter().any(|s| !s.streaming && s.id == *id));
        if !sections.iter().any(|s| s.streaming) {
            return;
        }
        let (open, landed): (Vec<_>, Vec<_>) = std::mem::take(sections).into_iter().partition(|s| s.streaming);
        *sections = landed;
        let mut known = std::mem::take(&mut self.streaming_sections);
        for s in open {
            let before = known.len();
            known.retain(|(id, _, _)| *id != s.id);
            if known.len() == before {
                self.thinking(LiveStep::ReplyStarted);
            }
            if let Some(author) = s.author {
                self.streaming_authors.insert(s.id.clone(), author);
            }
            self.streaming_sections.push((s.id, s.display_path, s.content));
        }
        self.streaming_sections.append(&mut known);
    }
}

/// Sheets the desktop shell (the tray) can open from outside the window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sheet {
    Devices,
    Mcp,
    Approvals,
    Discord,
}

/// Commands the desktop shell (`tray.rs`, `main.rs`) sends into the app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppCommand {
    OpenSheet(Sheet),
    /// A notification was clicked: show that session.
    OpenSession(String),
}

impl TeaCodeApp {
    /// The shell's hook into the app: the window is already shown when this runs.
    pub fn run_command(&mut self, command: AppCommand, cx: &mut Context<Self>) {
        match command {
            AppCommand::OpenSheet(Sheet::Devices) => self.open_devices_sheet(cx),
            AppCommand::OpenSheet(Sheet::Mcp) => self.open_mcp_sheet(cx),
            AppCommand::OpenSheet(Sheet::Approvals) => self.open_approvals_sheet(cx),
            AppCommand::OpenSheet(Sheet::Discord) => self.open_discord_sheet(cx),
            AppCommand::OpenSession(id) => {
                self.select_session(id, cx);
                cx.notify();
            }
        }
    }
}

pub(crate) use providers::{provider_logo_key, provider_logo_svg};

pub struct TeaCodeApp {
    pub(crate) client: DaemonClient,
    connected: bool,
    principal: Option<Principal>,
    daemon_host: Option<String>,
    daemon_identity: Option<crate::protocol::DaemonIdentity>,
    approvals_enabled: bool,
    licensing_pref: Option<LicensingPreference>,
    auth_error: Option<String>,
    daemon_startup_issue: Option<String>,
    status_error: Option<String>,
    toasts: Vec<Toast>,
    next_toast: u64,
    devices_ui: DevicesUiState,
    remote_ui: RemoteUiState,
    mcp_ui: McpUiState,
    approvals_ui: ApprovalsUiState,
    discord_ui: DiscordUiState,
    /// Decisions left for the owner (tips.rs).
    tips_ui: tips::TipsUi,
    context_ui: context_ring::ContextUiState,
    usage_ui: usage::UsageUiState,
    /// Which ended turns' tool calls are open (turn_tools.rs).
    turn_tools: turn_tools::TurnToolsUi,
    run_on_ui: RunOnUiState,
    /// `None` = all devices, `Some("__local__")` = this device, `Some(device_id)` = peer.
    session_device_filter: Option<String>,

    models: Vec<ModelInfo>,
    /// Native agent providers, approvals and the setup card.
    provider_ui: ProviderUiState,
    asks_ui: asks::AsksUi,
    /// Sidebar status clusters: unread tracking and the hovered tooltip.
    session_status: SessionStatusState,
    /// The session title being edited in place (sidebar row or chat tab).
    session_rename: SessionRename,
    macros: Vec<MacroInfo>,

    sessions: Vec<SessionSummary>,
    pub(crate) active_session_id: Option<String>,
    session_details: HashMap<String, SessionDetail>,
    /// Bumped on every change to `session_details` (see `details_mut!`).
    details_rev: u64,
    newly_created_sessions: std::collections::HashSet<String>,
    drafts: HashMap<String, String>,
    closed_subagent_tabs: std::collections::HashSet<(String, String)>,
    /// Subagents this window has seen (running, or in a loaded detail): see `subagent_tabs`.
    known_subagent_tabs: std::collections::HashSet<(String, String)>,

    /// Per-session live streaming state so switching sessions never discards or kills active work.
    live_sessions: HashMap<String, SessionLiveState>,
    last_cache_stats: Option<CacheStats>,

    active_tab: Option<ActiveTab>,
    /// Per-session pane layout (tab tiling).
    tilings: HashMap<String, Tiling>,
    conv_scrolls: HashMap<String, ConvScroll>,
    /// Cached conversation rows per pane, keyed like `conv_scrolls`.
    conv_models: RefCell<HashMap<String, Rc<ConvModel>>>,
    tile_motion: RefCell<TileMotion>,
    dragging_tab: Option<ActiveTab>,
    drop_hint: Option<DropHint>,
    divider_drag: Option<crate::tiles::Divider>,
    queue_drag_item: Option<String>,
    queue_drop_slot: Option<usize>,
    /// The conversation pane that holds the composer.
    composer_host: Option<ActiveTab>,
    /// The terminal pane that holds the command input.
    terminal_host: Option<String>,
    term_scrolls: RefCell<HashMap<String, ScrollHandle>>,
    terminals: Vec<TerminalPane>,
    browsers: Vec<BrowserPane>,
    next_browser_number: usize,
    pending_browser_commands: Vec<PendingBrowserCommand>,
    /// This app's window, so agents' browser commands run without waiting for a
    /// frame (a minimized or tray-hidden window paints none).
    window_handle: Option<gpui::AnyWindowHandle>,
    pending_browser_ipc: HashMap<String, PendingBrowserIpcWaiter>,
    pending_page_loads: HashMap<String, Vec<String>>,
    running_codeblocks: HashMap<String, CodeBlockRun>,
    next_terminal_number: usize,
    /// Open markdown documents, across sessions.
    docs: Vec<DocTab>,
    /// Open read-only file viewers, across sessions.
    viewers: Viewers,
    next_doc: usize,
    /// The document with keyboard focus, as of this frame.
    focused_doc: Option<String>,
    /// A document to focus on the next frame (opening one needs the window).
    pending_doc_focus: Option<String>,
    /// Sessions whose notes and files from last time have been reopened.
    docs_restored: std::collections::HashSet<String>,

    search_input: Entity<TextInput>,
    pub(crate) chat_input: Entity<TextInput>,
    pending_attachments: Vec<PendingAttachment>,
    draft_attachments: HashMap<String, Vec<PendingAttachment>>,
    /// Files mentioned in the composer as `@name`.
    file_mentions: Vec<FileMention>,
    draft_file_mentions: HashMap<String, Vec<FileMention>>,
    /// The working directory's files, for `@` search.
    file_index: FileIndex,
    terminal_input: Entity<TextInput>,
    cwd_input: Entity<TextInput>,
    cwd_picker: Option<CwdPicker>,
    cwd_history: CwdHistory,
    active_cwd: Option<String>,
    /// A new session's default folder (`~/teacode/<name>`), shown until the first message
    /// makes it; `None` once the session has a folder or the user chose home.
    pending_cwd: Option<String>,
    /// Repo status of `active_cwd` (branch switcher); `None` until the daemon answers.
    git_status: Option<GitStatus>,
    /// Normalized cwd of the last `git.status` request, to skip repeats.
    git_status_key: Option<String>,
    git_input: Entity<TextInput>,
    git_picker: Option<GitPicker>,
    /// Label of the git operation in flight, e.g. "Creating worktree".
    git_busy: Option<String>,
    mention_overrides: HashMap<String, (String, ReasoningLevel)>,
    /// Model pills, vendor slash commands, ghost text and the profile card.
    composer_x: model_pills::ComposerExtras,

    focus_handle: FocusHandle,
    selection: SharedSelection,
    chat_scroll: ChatScroll,
    /// Set when a message is sent without a follow-up turn (nothing streams
    /// to keep the view pinned): the next row to land scrolls into view.
    follow_sent_until: std::cell::Cell<Option<Instant>>,
    chat_scrollbar: ScrollbarState,
    pending_scroll_section: Rc<RefCell<Option<String>>>,
    highlighted_section: Option<String>,
    highlight_seq: u64,
    /// Failed subagents whose tab the user has opened since: their red rests.
    seen_failed_subagents: RefCell<std::collections::HashSet<String>>,
    md_cache: RefCell<HashMap<u64, Rc<Vec<MdBlock>>>>,
    hl_cache: RefCell<HashMap<u64, Rc<(String, Vec<(Range<usize>, SpanStyle)>)>>>,
    code_render: rich_code::CodeRender,
    finder: finder::FinderUi,
    svg_cache: RefCell<HashMap<u64, SvgCacheEntry>>,
    svg_last_image: RefCell<HashMap<PathBuf, Arc<RenderImage>>>,
    svg_cancel_tokens: RefCell<HashMap<PathBuf, Arc<AtomicBool>>>,
    paused_animations: std::collections::HashSet<String>,
    dismissed_link_embeds: std::collections::HashSet<String>,
    visual_tabs: HashMap<String, usize>,
    pub(crate) context_menu: Option<ContextMenu>,
    pub(crate) prompt_bubble: Option<PromptBubbleState>,
    pub(crate) staged_trays: HashMap<String, StagedResponseTray>,
    pub(crate) color_bubble: Option<ColorBubbleState>,
    suppress_new_tab_click: bool,
    picker: Option<ModelPicker>,
    picker_dismissed_at: Option<usize>,
    macro_picker: Option<MacroPicker>,
    macro_picker_dismissed_at: Option<usize>,
    command_picker: Option<CommandPicker>,
    command_picker_dismissed_at: Option<usize>,
    /// When the command card above the composer appeared (its fade-in).
    command_card_since: std::cell::Cell<Option<Instant>>,
    schedule_popover: Option<SchedulePopover>,
    schedule_delay_input: Entity<TextInput>,
    schedule_at_input: Entity<TextInput>,
    schedule_edit_input: Entity<TextInput>,
    editing_schedule_item: Option<EditingScheduleItem>,
    /// Scheduled messages that just left the tray (sent or removed), kept for
    /// the moment it takes them to lift away.
    schedule_leaving: Vec<schedules::LeavingScheduleItem>,
    /// Scheduled items the user asked to remove, so their exit isn't drawn as a send.
    schedule_removing: Vec<String>,
    message_edit_input: Entity<TextInput>,
    editing_message: Option<EditingMessage>,
    msg_actions: message_actions::MessageActionsState,
    pending_macros: Option<Vec<MacroInfo>>,
    confirm_delete: Option<ConfirmDelete>,
    lightbox: Option<ImageLightbox>,
    window_title: String,
    did_initial_focus: bool,

    // Motion & light
    sidebar_collapsed: bool,
    sidebar_size: sidebar::SidebarSize,
    /// An adapter's slider in flight (adapters.rs).
    adapter_drag: Option<adapters::ScaleDrag>,
    grid_light: GridLight,
    /// Where the backdrop's pointer light may fall (it moves with the sidebar).
    lit_from: Rc<std::cell::Cell<Point<Pixels>>>,
    /// Parts of the window drawn as their own cached views, made on first render.
    views: Option<AppViews>,
    chat_smooth: ScrollCtl,
    /// When each piece of content (timeline item, tab, session row) was first
    /// drawn, so it eases in once and stays put afterwards.
    entrance_seen: RefCell<HashMap<String, Instant>>,
    /// Set during render when anything is mid-transition and needs another frame.
    pub(crate) motion_live: std::cell::Cell<bool>,
    /// The window's height on the last frame, so sheets can keep their top
    /// edge still while their content changes.
    viewport_h: std::cell::Cell<f32>,
    /// Where the composer sat on the last frame, so the menus and pickers it
    /// opens can float just above it instead of over its edge.
    composer_bounds: Rc<std::cell::Cell<Option<Bounds<Pixels>>>>,
    /// The running-tasks pill and card above the composer (app/running_tasks.rs).
    running_tasks_ui: running_tasks::RunningTasksUi,
    tab_order: RefCell<Vec<String>>,
    ghost_tabs: Vec<GhostTab>,
    /// Files dragged in from outside: the teabag overlay's state.
    file_drop: Option<TeabagPhase>,
    menu_track: PopoverTrack<ContextMenu>,
    picker_track: PopoverTrack<ModelPicker>,
    macro_picker_track: PopoverTrack<MacroPicker>,
    command_picker_track: PopoverTrack<CommandPicker>,
    schedule_popover_track: PopoverTrack<SchedulePopover>,
    cwd_picker_track: PopoverTrack<CwdPickerSnapshot>,
    pub(crate) prompt_bubble_track: PopoverTrack<PromptBubbleState>,
    pub(crate) color_bubble_track: PopoverTrack<ColorBubbleState>,
    confirm_track: PopoverTrack<ConfirmDelete>,
    devices_track: PopoverTrack<DevicesSheetSnapshot>,
    remote_track: PopoverTrack<RemoteSheetSnapshot>,
    mcp_track: PopoverTrack<McpSheetSnapshot>,
    approvals_track: PopoverTrack<ApprovalsSnapshot>,
    discord_track: PopoverTrack<DiscordSnapshot>,
    run_on_track: PopoverTrack<RunOnSnapshot>,
    lightbox_track: PopoverTrack<ImageLightbox>,
    /// The composer's leaf glow: lit while there's a draft or a reply is pending.
    composer_glow: std::cell::Cell<Fade>,
    /// What a session with nothing in it yet shows (app/home.rs).
    home: home::HomeUi,
}

impl TeaCodeApp {
    pub fn new(daemon_url: String, cx: &mut Context<Self>) -> Self {
        session_files::set_daemon_url(&daemon_url);
        let (client, rx) = DaemonClient::spawn(daemon_url);

        let search_input = cx.new(|cx| TextInput::new("Search", false, cx).with_leading_icon(Icon::MagnifyingGlass));
        let chat_input = cx.new(|cx| {
            TextInput::new("Message…", true, cx)
                .with_markdown(true)
                .with_media_paste(true)
                .with_color_swatches(true)
        });
        let terminal_input = cx.new(|cx| TextInput::new("Run command…", false, cx));
        let cwd_input = cx.new(|cx| TextInput::new("Type path (e.g. ~/projects) or browse…", false, cx));
        let git_input = cx.new(|cx| TextInput::new("Filter branches, or name a new one…", false, cx));
        let rename_device_input = cx.new(|cx| TextInput::new("Device name", false, cx).with_field_height());
        let link_code_input = cx.new(|cx| TextInput::new("Pairing code (XXXX-XXXX)", false, cx).with_field_height());
        let endpoint_name_input = cx.new(|cx| TextInput::new("Name (e.g. GPU box)", false, cx).with_field_height());
        let endpoint_url_input = cx.new(|cx| TextInput::new("Base URL (http://127.0.0.1:8000/v1)", false, cx).with_field_height());
        let endpoint_key_input = cx.new(|cx| TextInput::new("API key (optional)", false, cx).with_field_height());
        let searxng_url_input = cx.new(|cx| TextInput::new("http://127.0.0.1:8888", false, cx).with_field_height());
        let magic_client_id_input = cx.new(|cx| TextInput::new("Client ID", false, cx).with_field_height());
        let magic_client_secret_input = cx.new(|cx| TextInput::new("Client secret", false, cx).with_field_height());
        let magic_reg_name_input = cx.new(|cx| {
            let mut input = TextInput::new("App name (unique on Openverse)", false, cx).with_field_height();
            let suffix = format!("{:06x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0) & 0xff_ffff);
            input.set_value(&format!("teacode-{suffix}"), cx);
            input
        });
        let magic_reg_email_input = cx.new(|cx| TextInput::new("you@example.com", false, cx).with_field_height());
        let voice_key_input = cx.new(|cx| TextInput::new("ElevenLabs API key", false, cx).with_field_height().masked());
        let mcp_name_input = cx.new(|cx| TextInput::new("Server name (e.g. blender)", false, cx).with_field_height());
        let mcp_cmd_input = cx.new(|cx| TextInput::new("Command (e.g. uvx)", false, cx).with_field_height());
        let mcp_args_input = cx.new(|cx| TextInput::new("Arguments (space-separated, optional)", false, cx).with_field_height());
        let mcp_url_input = cx.new(|cx| TextInput::new("Server URL (https://…)", false, cx).with_field_height());
        let run_on_cwd_input = cx.new(|cx| TextInput::new("Working folder (optional)", false, cx).with_field_height());
        let schedule_delay_input = cx.new(|cx| TextInput::new("15", false, cx));
        let schedule_at_input = cx.new(|cx| TextInput::new("YYYY-MM-DD HH:MM", false, cx));
        let schedule_edit_input = cx.new(|cx| TextInput::new("Scheduled message…", false, cx).with_field_height());
        let message_edit_input = cx.new(|cx| TextInput::new("Edit message…", true, cx));
        let invite_label_input = cx.new(|cx| TextInput::new("Label (optional)", false, cx).with_field_height());

        let session_rename_input = cx.new(|cx| TextInput::new("Automatic title", false, cx).bare());
        cx.subscribe(&session_rename_input, |this, input, ev, cx| match ev {
            TextInputEvent::ContextMenu(pos) => this.open_input_menu(input, *pos, cx),
            _ => {}
        })
        .detach();

        cx.subscribe(&rename_device_input, |this, _input, ev, cx| match ev {
            TextInputEvent::Submit(_) => {
                if this.devices_ui.renaming_endpoint.is_some() {
                    this.commit_rename_endpoint(cx)
                } else {
                    this.commit_rename_device(cx)
                }
            }
            _ => {}
        })
        .detach();

        cx.subscribe(&run_on_cwd_input, |this, _input, ev, cx| match ev {
            TextInputEvent::Submit(_) => this.confirm_run_on_create(cx),
            _ => {}
        })
        .detach();

        cx.subscribe(&schedule_edit_input, |this, _input, ev, cx| match ev {
            TextInputEvent::Submit(_) => this.commit_edit_schedule_text(cx),
            _ => {}
        })
        .detach();

        cx.subscribe(&message_edit_input, |this, _input, ev, cx| match ev {
            TextInputEvent::Submit(_) => this.commit_edit_unread_message(cx),
            _ => {}
        })
        .detach();

        cx.subscribe(&invite_label_input, |this, input, ev, cx| match ev {
            TextInputEvent::ContextMenu(pos) => this.open_input_menu(input, *pos, cx),
            _ => cx.notify(),
        })
        .detach();

        cx.subscribe(&search_input, |this, input, ev, cx| match ev {
            TextInputEvent::Changed(q) | TextInputEvent::Submit(q) => {
                this.client.call("session.list", "session.list", json!({ "query": q, "includePeers": true }));
                cx.notify();
            }
            TextInputEvent::ContextMenu(pos) => this.open_input_menu(input, *pos, cx),
            _ => {}
        })
        .detach();

        cx.subscribe(&chat_input, |this, input, ev, cx| match ev {
            TextInputEvent::Submit(_) => {
                // As the send button: canonical text (model pills as their
                // handles), and `/compact` / `/clear [keep]` typed out run here.
                this.send_draft(false, cx);
            }
            TextInputEvent::Changed(_) => {
                this.sync_attachments_with_input(cx);
                this.sync_file_mentions(cx);
                this.sync_picker_with_input(cx);
                cx.notify();
            }
            TextInputEvent::FileClicked { label, lines } => {
                this.on_file_token_clicked(label, *lines, cx);
            }
            TextInputEvent::PillClicked { handle, anchor } => {
                this.open_profile_for_handle(handle, *anchor, true, cx);
            }
            TextInputEvent::MentionClicked { range, alias, anchor } => {
                if Self::base_alias(alias).eq_ignore_ascii_case("licensing") {
                    this.open_licensing_pref_picker(*anchor, cx);
                } else {
                    this.picker = Some(ModelPicker {
                        opened_at: Instant::now(),
                        mode: PickerMode::Edit { range: Some(range.clone()), alias: alias.clone() },
                        query: String::new(),
                        highlighted: this.current_model_index(alias).unwrap_or(0),
                        anchor: *anchor,
                        expanded_group: None,
                    });
                    cx.notify();
                }
            }
            TextInputEvent::MacroClicked { name, anchor } => {
                if name.eq_ignore_ascii_case("licensing") || name.eq_ignore_ascii_case("license") {
                    this.open_licensing_pref_picker(*anchor, cx);
                }
            }
            TextInputEvent::FilesPasted(files) => {
                this.add_incoming_files(files.clone(), cx);
            }
            TextInputEvent::MediaClicked { name } => {
                this.open_pending_attachment_preview(name, cx);
            }
            TextInputEvent::ColorClicked { range, color, anchor } => {
                this.open_color_bubble(
                    *color,
                    point(anchor.x, anchor.y + px(22.)),
                    ColorBubbleTarget::ChatInput { range: range.clone() },
                    cx,
                );
            }
            TextInputEvent::TabLinkClicked { tab_id } => {
                this.focus_tab_by_id(tab_id, cx);
            }
            TextInputEvent::ContextMenu(pos) => this.open_input_menu(input, *pos, cx),
        })
        .detach();

        cx.subscribe(&terminal_input, |this, input, ev, cx| match ev {
            TextInputEvent::Submit(cmd) => {
                if let Some(tid) = this.current_terminal_id() {
                    this.client.call(
                        "terminal.input",
                        "terminal.input",
                        json!({ "terminalId": tid, "data": format!("{}\n", cmd) }),
                    );
                    input.update(cx, |i, cx| i.clear(cx));
                }
            }
            TextInputEvent::ContextMenu(pos) => this.open_input_menu(input, *pos, cx),
            _ => {}
        })
        .detach();

        cx.subscribe(&git_input, |this, input, ev, cx| match ev {
            TextInputEvent::ContextMenu(pos) => this.open_input_menu(input, *pos, cx),
            TextInputEvent::Changed(_) => {
                this.reset_git_highlight(cx);
                cx.notify();
            }
            _ => cx.notify(),
        })
        .detach();

        cx.subscribe(&cwd_input, |this, input, ev, cx| match ev {
            TextInputEvent::ContextMenu(pos) => this.open_input_menu(input, *pos, cx),
            TextInputEvent::Changed(_) => {
                if let Some(p) = &mut this.cwd_picker {
                    p.highlighted = 0;
                }
                cx.notify();
            }
            TextInputEvent::Submit(val) => {
                let trimmed = val.trim().to_string();
                this.apply_cwd(if trimmed.is_empty() { None } else { Some(trimmed) }, cx);
            }
            _ => cx.notify(),
        })
        .detach();

        cx.spawn(async move |this, cx| {
            Self::drain_inbox_loop(this, rx, cx).await;
        })
        .detach();

        let focus_handle = cx.focus_handle();
        let selection = SelectionModel::new_shared();
        selection.borrow_mut().focus = Some(focus_handle.clone());

        let mut devices_ui = DevicesUiState::new(
            rename_device_input,
            link_code_input,
            endpoint_name_input,
            endpoint_url_input,
            endpoint_key_input,
            searxng_url_input,
            magic_client_id_input,
            magic_client_secret_input,
            magic_reg_name_input,
            magic_reg_email_input,
            voice_key_input,
        );
        let mut mcp_ui = McpUiState::new(mcp_name_input, mcp_cmd_input, mcp_args_input, mcp_url_input);
        let protected_input = cx.new(|cx| TextInput::new("A PID or process name (e.g. vllm.exe)", false, cx).with_field_height());
        cx.subscribe(&protected_input, |this, _input, ev, cx| match ev {
            TextInputEvent::Submit(_) => this.add_protected_process(cx),
            _ => {}
        })
        .detach();
        let approvals_ui = ApprovalsUiState::new(protected_input);
        let discord_token_input = cx.new(|cx| TextInput::new("Bot token", false, cx).with_field_height().masked());
        cx.subscribe(&discord_token_input, |this, _input, ev, cx| match ev {
            TextInputEvent::Submit(_) => this.connect_discord(cx),
            TextInputEvent::Changed(_) => {
                this.discord_ui.error = None;
                cx.notify();
            }
            _ => {}
        })
        .detach();
        let discord_ui = DiscordUiState::new(discord_token_input);
        let mut daemon_identity = None;
        let mut initial_models = Vec::new();
        let mut initial_sessions = Vec::new();
        if mesh_demo::is_demo_mesh() {
            let ident = mesh_demo::demo_identity();
            devices_ui.peers = mesh_demo::demo_peers();
            devices_ui.settings = mesh_demo::demo_settings();
            mcp_ui.servers = mesh_demo::demo_mcp_servers(&ident.device_id, &ident.device_name);
            initial_models = mesh_demo::demo_remote_models();
            initial_sessions = mesh_demo::demo_peer_sessions();
            daemon_identity = Some(ident);
        }

        Self {
            client,
            connected: false,
            principal: None,
            daemon_host: None,
            daemon_identity,
            approvals_enabled: false,
            licensing_pref: None,
            auth_error: None,
            daemon_startup_issue: None,
            status_error: None,
            toasts: Vec::new(),
            next_toast: 0,
            devices_ui,
            remote_ui: RemoteUiState::new(invite_label_input),
            mcp_ui,
            approvals_ui,
            discord_ui,
            tips_ui: Default::default(),
            context_ui: Default::default(),
            usage_ui: Default::default(),
            turn_tools: Default::default(),
            run_on_ui: RunOnUiState::new(run_on_cwd_input),
            session_device_filter: None,
            models: initial_models,
            provider_ui: ProviderUiState::default(),
            asks_ui: asks::AsksUi::default(),
            session_status: SessionStatusState::load(),
            session_rename: SessionRename::new(session_rename_input),
            macros: Vec::new(),
            sessions: initial_sessions,
            active_session_id: None,
            session_details: HashMap::new(),
            details_rev: 0,
            newly_created_sessions: std::collections::HashSet::new(),
            drafts: HashMap::new(),
            closed_subagent_tabs: std::collections::HashSet::new(),
            known_subagent_tabs: std::collections::HashSet::new(),
            live_sessions: HashMap::new(),
            last_cache_stats: None,
            active_tab: None,
            tilings: HashMap::new(),
            conv_scrolls: HashMap::new(),
            conv_models: RefCell::new(HashMap::new()),
            tile_motion: RefCell::new(TileMotion::default()),
            dragging_tab: None,
            drop_hint: None,
            divider_drag: None,
            queue_drag_item: None,
            queue_drop_slot: None,
            composer_host: None,
            terminal_host: None,
            term_scrolls: RefCell::new(HashMap::new()),
            terminals: Vec::new(),
            browsers: Vec::new(),
            next_browser_number: 1,
            pending_browser_commands: Vec::new(),
            window_handle: None,
            pending_browser_ipc: HashMap::new(),
            pending_page_loads: HashMap::new(),
            running_codeblocks: HashMap::new(),
            next_terminal_number: 1,
            docs: Vec::new(),
            viewers: Viewers::default(),
            next_doc: 0,
            focused_doc: None,
            pending_doc_focus: None,
            docs_restored: std::collections::HashSet::new(),
            search_input,
            chat_input,
            pending_attachments: Vec::new(),
            draft_attachments: HashMap::new(),
            file_mentions: Vec::new(),
            draft_file_mentions: HashMap::new(),
            file_index: FileIndex::default(),
            terminal_input,
            cwd_input,
            cwd_picker: None,
            cwd_history: CwdHistory::load(),
            active_cwd: None,
            pending_cwd: None,
            git_status: None,
            git_status_key: None,
            git_input,
            git_picker: None,
            git_busy: None,
            mention_overrides: HashMap::new(),
            composer_x: Default::default(),
            focus_handle,
            selection,
            chat_scroll: ChatScroll::default(),
            follow_sent_until: std::cell::Cell::new(None),
            chat_scrollbar: ScrollbarState::default(),
            pending_scroll_section: Rc::new(RefCell::new(None)),
            highlighted_section: None,
            highlight_seq: 0,
            seen_failed_subagents: RefCell::default(),
            md_cache: RefCell::new(HashMap::new()),
            hl_cache: RefCell::new(HashMap::new()),
            code_render: Default::default(),
            finder: Default::default(),
            svg_cache: RefCell::new(HashMap::new()),
            svg_last_image: RefCell::new(HashMap::new()),
            svg_cancel_tokens: RefCell::new(HashMap::new()),
            paused_animations: std::collections::HashSet::new(),
            dismissed_link_embeds: std::collections::HashSet::new(),
            visual_tabs: HashMap::new(),
            context_menu: None,
            prompt_bubble: None,
            staged_trays: HashMap::new(),
            color_bubble: None,
            suppress_new_tab_click: false,
            picker: None,
            picker_dismissed_at: None,
            macro_picker: None,
            macro_picker_dismissed_at: None,
            command_picker: None,
            command_picker_dismissed_at: None,
            command_card_since: std::cell::Cell::new(None),
            schedule_popover: None,
            schedule_delay_input,
            schedule_at_input,
            schedule_edit_input,
            editing_schedule_item: None,
            schedule_leaving: Vec::new(),
            schedule_removing: Vec::new(),
            message_edit_input,
            editing_message: None,
            msg_actions: Default::default(),
            pending_macros: None,
            confirm_delete: None,
            lightbox: None,
            sidebar_collapsed: false,
            adapter_drag: None,
            sidebar_size: sidebar::SidebarSize::new(cx.try_global::<crate::Shell>().map_or(SIDEBAR_W, |s| s.prefs.sidebar_width)),
            grid_light: GridLight::default(),
            lit_from: Rc::new(std::cell::Cell::new(point(px(SIDEBAR_W as f32), px(TITLE_BAR_H)))),
            views: None,
            chat_smooth: ScrollCtl::default(),
            entrance_seen: RefCell::new(HashMap::new()),
            motion_live: std::cell::Cell::new(false),
            viewport_h: std::cell::Cell::new(860.0),
            composer_bounds: Rc::default(),
            running_tasks_ui: Default::default(),
            tab_order: RefCell::new(Vec::new()),
            ghost_tabs: Vec::new(),
            file_drop: None,
            menu_track: PopoverTrack::default(),
            picker_track: PopoverTrack::default(),
            macro_picker_track: PopoverTrack::default(),
            command_picker_track: PopoverTrack::default(),
            schedule_popover_track: PopoverTrack::default(),
            cwd_picker_track: PopoverTrack::default(),
            prompt_bubble_track: PopoverTrack::default(),
            color_bubble_track: PopoverTrack::default(),
            confirm_track: PopoverTrack::default(),
            devices_track: PopoverTrack::default(),
            remote_track: PopoverTrack::default(),
            mcp_track: PopoverTrack::default(),
            approvals_track: PopoverTrack::default(),
            discord_track: PopoverTrack::default(),
            run_on_track: PopoverTrack::default(),
            lightbox_track: PopoverTrack::default(),
            composer_glow: std::cell::Cell::new(Fade::new(Duration::from_millis(320), Duration::from_millis(900))),
            home: Default::default(),
            window_title: String::new(),
            did_initial_focus: false,
        }
    }

    /// The window this app renders in (set once it's open).
    pub fn set_daemon_startup_issue(&mut self, issue: Option<String>, cx: &mut Context<Self>) {
        self.daemon_startup_issue = issue;
        cx.notify();
    }

    pub fn set_window_handle(&mut self, handle: gpui::AnyWindowHandle) {
        self.window_handle = Some(handle);
    }

    /// Run queued browser commands now, not at the next frame: a minimized or
    /// tray-hidden window paints none, and the agent would wait out the timeout.
    fn run_browser_commands_now(this: &gpui::WeakEntity<Self>, cx: &mut gpui::AsyncApp) {
        let Ok(Some(handle)) = this.update(cx, |app, _| {
            (!app.pending_browser_commands.is_empty()).then_some(app.window_handle).flatten()
        }) else {
            return;
        };
        let _ = cx.update_window(handle, |_, window, cx| {
            let _ = this.update(cx, |app, cx| app.process_pending_browser_commands(window, cx));
        });
    }

    async fn drain_inbox_loop(
        this: gpui::WeakEntity<Self>,
        rx: mpsc::Receiver<RpcInbox>,
        cx: &mut gpui::AsyncApp,
    ) {
        let mut last_turn_tick = Instant::now();
        loop {
            let mut batch = Vec::new();
            while let Ok(msg) = rx.try_recv() {
                batch.push(msg);
            }
            let updated = this.update(cx, |app, cx| {
                let mut changed = !batch.is_empty();
                for msg in batch {
                    let _span = crate::frame_stats::span("inbox");
                    app.handle_inbox(msg, cx);
                }
                if app.drain_browser_ipc(cx) {
                    changed = true;
                }
                // A linked device's file a reply names has landed.
                if session_files::take_changed() {
                    changed = true;
                }
                // A site's favicon for a chip under a web card has landed.
                if site_chips::take_changed() {
                    changed = true;
                }
                if changed {
                    cx.notify();
                }
            });
            if updated.is_err() {
                break;
            }
            Self::run_browser_commands_now(&this, cx);
            if last_turn_tick.elapsed() >= Duration::from_secs(1) {
                last_turn_tick = Instant::now();
                let updated = this.update(cx, |app, cx| {
                    app.tick_docs(cx);
                    app.tick_viewers(cx);
                    // The running-tasks card's elapsed times tick too.
                    if app.is_active_streaming() || app.running_tasks_ui.open {
                        cx.notify();
                    }
                });
                if updated.is_err() {
                    break;
                }
            }
            cx.background_executor().timer(Duration::from_millis(16)).await;
        }
    }

    // -----------------------------------------------------------------------
    // Keyboard
    // -----------------------------------------------------------------------

    /// Capture phase: popovers and dialogs own the arrow/enter/escape keys
    /// before the focused input sees them.
    fn on_capture_key(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = ev.keystroke.key.as_str();

        if matches!(key, "escape" | "enter") && self.session_rename_key(key, window, cx) {
            cx.stop_propagation();
            return;
        }

        if key == "escape" && crate::scroll::cancel_autoscroll(cx) {
            cx.stop_propagation();
            return;
        }

        if matches!(key, "escape" | "enter") && self.finder_key(key, ev.keystroke.modifiers.shift, window, cx) {
            cx.stop_propagation();
            return;
        }

        if self.profile_key(key, cx) {
            cx.stop_propagation();
            return;
        }

        if key == "escape" && self.usage_panel_open() {
            self.usage_escape(cx);
            cx.stop_propagation();
            return;
        }

        if key == "escape" && self.running_tasks_ui.open {
            self.close_running_tasks(cx);
            cx.stop_propagation();
            return;
        }

        if self.remote_ui.open && key == "escape" {
            if self.remote_ui.session_picker_open {
                self.remote_ui.session_picker_open = false;
                cx.notify();
            } else if self.remote_ui.confirm_revoke_id.is_some() {
                self.remote_ui.confirm_revoke_id = None;
                cx.notify();
            } else if self.remote_ui.created_link.is_some() {
                self.remote_ui.created_link = None;
                cx.notify();
            } else {
                self.close_remote_sheet(cx);
            }
            cx.stop_propagation();
            return;
        }

        if self.approvals_ui.popover.is_some() && key == "escape" {
            self.approvals_ui.popover = None;
            cx.notify();
            cx.stop_propagation();
            return;
        }

        if self.approvals_ui.open && key == "escape" {
            self.close_approvals_sheet(cx);
            cx.stop_propagation();
            return;
        }

        if self.discord_ui.open && key == "escape" {
            if self.discord_ui.confirm_disconnect {
                self.discord_ui.confirm_disconnect = false;
                cx.notify();
            } else {
                self.close_discord_sheet(cx);
            }
            cx.stop_propagation();
            return;
        }

        if self.mcp_ui.open && key == "escape" {
            if self.mcp_ui.add_open {
                self.mcp_ui.add_open = false;
                self.mcp_ui.add_error = None;
                cx.notify();
            } else {
                self.close_mcp_sheet(cx);
            }
            cx.stop_propagation();
            return;
        }

        if self.run_on_ui.open && key == "escape" {
            self.close_run_on_picker(cx);
            cx.stop_propagation();
            return;
        }

        if self.devices_ui.open && key == "escape" {
            if self.devices_ui.renaming_id.is_some() {
                self.cancel_rename_device(cx);
            } else if self.devices_ui.renaming_endpoint.is_some() {
                self.cancel_rename_endpoint(cx);
            } else if self.devices_ui.confirm_revoke_id.is_some() {
                self.devices_ui.confirm_revoke_id = None;
                cx.notify();
            } else if matches!(self.devices_ui.pairing, PairingUiState::ConfirmWarning) {
                self.devices_ui.pairing = PairingUiState::Idle;
                cx.notify();
            } else {
                self.close_devices_sheet(cx);
            }
            cx.stop_propagation();
            return;
        }

        if let Some(confirm) = self.confirm_delete.clone() {
            match key {
                "escape" => self.confirm_delete = None,
                "enter" => self.delete_session(confirm.session_id, cx),
                _ => return,
            }
            cx.stop_propagation();
            cx.notify();
            return;
        }

        if self.color_bubble.is_some() && key == "escape" {
            self.color_bubble = None;
            cx.stop_propagation();
            cx.notify();
            return;
        }

        if self.prompt_bubble.is_some() {
            if key == "escape" {
                self.close_prompt_bubble(cx);
                cx.stop_propagation();
                return;
            }
            if key == "enter" && !ev.keystroke.modifiers.shift {
                let text_focused = self.prompt_bubble.as_ref().is_some_and(|b| {
                    b.text_input.read(cx).focus_handle.is_focused(window)
                        || b.color_picker.text_input.read(cx).focus_handle.is_focused(window)
                });
                if !text_focused {
                    self.submit_prompt_bubble(false, cx);
                    cx.stop_propagation();
                    return;
                }
            }
        }

        if let Some(menu) = &mut self.context_menu {
            let selectable: Vec<usize> = menu
                .entries
                .iter()
                .enumerate()
                .filter(|(_, e)| matches!(e, MenuEntry::Item { disabled: false, .. }))
                .map(|(i, _)| i)
                .collect();
            match key {
                "up" | "down" => {
                    if !selectable.is_empty() {
                        let pos = menu.highlighted.and_then(|h| selectable.iter().position(|&i| i == h));
                        let next = match (pos, key) {
                            (None, "down") => 0,
                            (None, _) => selectable.len() - 1,
                            (Some(p), "down") => (p + 1) % selectable.len(),
                            (Some(p), _) => (p + selectable.len() - 1) % selectable.len(),
                        };
                        menu.highlighted = Some(selectable[next]);
                    }
                }
                "enter" => {
                    if let Some(h) = menu.highlighted {
                        self.activate_menu_entry(h, window, cx);
                    }
                }
                "escape" => self.context_menu = None,
                _ => {
                    self.context_menu = None;
                    cx.notify();
                    return;
                }
            }
            cx.stop_propagation();
            cx.notify();
            return;
        }

        if self.lightbox.is_some() {
            match key {
                "escape" => self.lightbox = None,
                "+" | "=" => self.adjust_lightbox_zoom(1.25),
                "-" | "_" => self.adjust_lightbox_zoom(0.8),
                "0" => self.set_lightbox_zoom(1.0),
                _ => return,
            }
            cx.stop_propagation();
            cx.notify();
            return;
        }

        if self.git_picker.is_some() {
            let m = &ev.keystroke.modifiers;
            if self.git_picker_key(key, m.control || m.platform, window, cx) {
                cx.stop_propagation();
            }
            return;
        }

        if self.cwd_picker.is_some() {
            let entries = self.cwd_picker_entries(cx);
            let count = entries.len();
            match key {
                "up" if count > 0 => {
                    if let Some(p) = &mut self.cwd_picker {
                        p.highlighted = (p.highlighted + count - 1) % count;
                    }
                }
                "down" if count > 0 => {
                    if let Some(p) = &mut self.cwd_picker {
                        p.highlighted = (p.highlighted + 1) % count;
                    }
                }
                "tab" if count > 0 => {
                    let hi = self.cwd_picker.as_ref().map(|p| p.highlighted).unwrap_or(0);
                    if let Some(entry) = entries.get(hi) {
                        let next = ensure_trailing_sep(&entry.path);
                        self.cwd_input.update(cx, |i, cx| i.set_value(&next, cx));
                        if let Some(p) = &mut self.cwd_picker {
                            p.highlighted = 0;
                        }
                    }
                }
                "enter" => {
                    let typed = self.cwd_input.read(cx).value().trim().to_string();
                    let hi = self.cwd_picker.as_ref().map(|p| p.highlighted).unwrap_or(0);
                    let chosen = if typed.is_empty() {
                        entries.get(hi).map(|e| e.path.clone())
                    } else if let Some(entry) = entries.get(hi) {
                        if !is_existing_dir(&typed) || normalize_cwd_key(&entry.path) == normalize_cwd_key(&typed) {
                            Some(entry.path.clone())
                        } else {
                            Some(typed)
                        }
                    } else {
                        Some(typed)
                    };
                    self.apply_cwd(chosen, cx);
                    self.focus_composer(window, cx);
                }
                "escape" => {
                    self.cwd_picker = None;
                    self.focus_composer(window, cx);
                }
                _ => return,
            }
            cx.stop_propagation();
            cx.notify();
            return;
        }

        if self.editing_schedule_item.is_some() && key == "escape" {
            self.cancel_edit_schedule_text(cx);
            cx.stop_propagation();
            return;
        }

        if self.editing_message.is_some() && key == "escape" {
            self.cancel_edit_unread_message(cx);
            cx.stop_propagation();
            return;
        }

        if self.schedule_popover.is_some() {
            match key {
                "escape" => {
                    self.dismiss_schedule_popover(cx);
                    cx.stop_propagation();
                    return;
                }
                "enter" => {
                    self.confirm_schedule_popover(window, cx);
                    cx.stop_propagation();
                    return;
                }
                _ => return,
            }
        }

        if self.command_picker.is_some() {
            let items = self.command_picker_items();
            let count = items.len();
            if count == 0 && key != "escape" {
                return;
            }
            let picker = self.command_picker.as_mut().expect("checked above");
            match key {
                "up" => picker.highlighted = (picker.highlighted + count - 1) % count,
                "down" => picker.highlighted = (picker.highlighted + 1) % count,
                "enter" | "tab" => {
                    let hi = self.command_picker.as_ref().map(|p| p.highlighted).unwrap_or(0);
                    if key == "enter" && self.enter_runs_typed_command(items.get(hi), cx) {
                        self.send_draft(false, cx);
                    } else if let Some(cmd) = items.get(hi).cloned() {
                        self.choose_slash_command(cmd, window, cx);
                    }
                }
                "escape" => self.dismiss_command_picker(),
                _ => return,
            }
            cx.stop_propagation();
            cx.notify();
            return;
        }

        if self.macro_picker.is_some() {
            let items = self.macro_picker_items();
            let count = items.len();
            if count == 0 && key != "escape" {
                return;
            }
            let picker = self.macro_picker.as_mut().expect("checked above");
            match key {
                "up" => picker.highlighted = (picker.highlighted + count - 1) % count,
                "down" => picker.highlighted = (picker.highlighted + 1) % count,
                "enter" | "tab" => {
                    let hi = self.macro_picker.as_ref().map(|p| p.highlighted).unwrap_or(0);
                    if let Some(m) = items.get(hi).cloned() {
                        self.choose_macro(&m, window, cx);
                    }
                }
                "escape" => self.dismiss_macro_picker(),
                _ => return,
            }
            cx.stop_propagation();
            cx.notify();
            return;
        }

        if self.picker.is_some() {
            let items = self.picker_items();
            let files = self.picker_file_items(cx);
            let instances = self.picker_instance_items();
            let devices = self.picker_device_items();
            let count = items.len() + files.len() + instances.len() + devices.len();
            if count == 0 && key != "escape" {
                return;
            }
            let picker = self.picker.as_mut().expect("checked above");
            let current = items.get(picker.highlighted).copied();
            match key {
                "up" => picker.highlighted = (picker.highlighted + count - 1) % count,
                "down" => picker.highlighted = (picker.highlighted + 1) % count,
                // Right opens an agent's models; Left closes them again. Elsewhere
                // the arrows move the caret as usual.
                "right" => match current {
                    Some(PickerEntry { kind: PickerRowKind::Group { expanded: false, .. }, model_ix, .. }) => {
                        self.set_picker_group(model_ix, true);
                    }
                    _ => return,
                },
                "left" => match current {
                    Some(PickerEntry { kind: PickerRowKind::Group { expanded: true, .. } | PickerRowKind::Child, model_ix, .. }) => {
                        self.set_picker_group(model_ix, false);
                    }
                    _ => return,
                },
                "enter" | "tab" => {
                    let hi = self.picker.as_ref().map(|p| p.highlighted).unwrap_or(0);
                    if let Some(&entry) = items.get(hi) {
                        self.choose_model(entry, window, cx);
                    } else if let Some(hit) = files.get(hi - items.len()).cloned() {
                        self.choose_file(hit, window, cx);
                    } else if let Some(hit) = instances.get(hi - items.len() - files.len()).cloned() {
                        self.choose_instance(hit, window, cx);
                    } else if let Some(hit) = devices.get(hi - items.len() - files.len() - instances.len()).cloned() {
                        self.choose_device(hit, window, cx);
                    }
                }
                "escape" => self.dismiss_picker(),
                _ => return,
            }
            cx.stop_propagation();
            cx.notify();
            return;
        }

        // A command's card above the composer: Esc takes the command out.
        if key == "escape" && self.cancel_slash_draft(window, cx) {
            cx.stop_propagation();
        }
    }

    fn on_global_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        // PgUp/PgDn/Home/End (and arrows when nothing else has focus) scroll
        // the hovered list or the conversation; inputs keep the ones they use.
        let lines = self.focus_handle.is_focused(window);
        let page = if self.home.on() { &self.home.scroll } else { &self.chat_smooth };
        if crate::scroll::handle_key(ev, Some(page), lines, window, cx) {
            cx.stop_propagation();
            return;
        }
        let ks = &ev.keystroke;
        let key = ks.key.as_str();
        let m = ks.modifiers;
        let ctrl = m.control || m.platform;

        let handled = if ctrl && !m.alt {
            match key {
                "n" if m.shift => {
                    self.new_note(cx);
                    true
                }
                "n" => {
                    self.create_session(cx);
                    true
                }
                "o" => {
                    self.open_file_dialog(cx);
                    true
                }
                // Ctrl+K / Ctrl+B are link / bold while the composer or a doc
                // has focus (they take the key first); with Shift they reach
                // search / the sidebar from anywhere.
                "k" => {
                    let handle = self.search_input.read(cx).focus_handle.clone();
                    handle.focus(window, cx);
                    self.search_input.update(cx, |i, cx| i.select_all(cx));
                    true
                }
                "l" => {
                    // In a doc, Ctrl+L brings its selection (or the file) along.
                    let doc = self.focused_doc.clone();
                    if !doc.is_some_and(|id| self.mention_doc_selection(&id, window, cx)) {
                        self.focus_composer(window, cx);
                    }
                    true
                }
                "b" => {
                    self.sidebar_collapsed = !self.sidebar_collapsed;
                    true
                }
                "a" => {
                    self.selection.borrow_mut().select_all(GROUP_CHAT);
                    true
                }
                "f" if !m.shift => {
                    self.open_finder(window, cx);
                    true
                }
                "w" => match self.active_tab.clone() {
                    Some(ActiveTab::Terminal(tid)) => {
                        self.close_terminal(tid);
                        true
                    }
                    Some(ActiveTab::Subagent(sub_id)) => {
                        self.close_subagent_tab(sub_id, cx);
                        true
                    }
                    Some(ActiveTab::Browser(bid)) => {
                        self.close_browser_tab(bid, cx);
                        true
                    }
                    Some(ActiveTab::Doc(id)) => {
                        self.close_doc(id, cx);
                        true
                    }
                    Some(ActiveTab::Viewer(id)) => {
                        self.close_viewer(id, cx);
                        true
                    }
                    _ => false,
                },
                "c" => {
                    self.copy_selection(cx);
                    true
                }
                "\\" if m.shift => {
                    self.reset_tiles(cx);
                    true
                }
                "\\" => {
                    self.tile_next_tab(cx);
                    true
                }
                _ => false,
            }
        } else if ctrl && m.alt && matches!(key, "left" | "right" | "up" | "down") {
            let (dx, dy) = match key {
                "left" => (-1, 0),
                "right" => (1, 0),
                "up" => (0, -1),
                _ => (0, 1),
            };
            self.focus_neighbour(dx, dy, cx);
            true
        } else if key == "f2" && !m.alt && !m.shift && !ctrl {
            self.rename_active_session(window, cx)
        } else if key == "escape" {
            if self.is_active_streaming() {
                self.stop_turn();
            } else {
                self.selection.borrow_mut().clear();
            }
            true
        } else if !m.alt
            && self.focus_handle.is_focused(window)
            && ks.key_char.as_ref().is_some_and(|c| !c.chars().any(char::is_control))
        {
            // Typing anywhere in the chat goes to the composer.
            let ch = ks.key_char.clone().unwrap_or_default();
            self.focus_composer(window, cx);
            self.chat_input.update(cx, |i, cx| i.insert(&ch, cx));
            true
        } else {
            false
        };

        if handled {
            cx.stop_propagation();
            cx.notify();
        }
    }

    fn focus_composer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let handle = self.chat_input.read(cx).focus_handle.clone();
        handle.focus(window, cx);
    }

    // -----------------------------------------------------------------------
    // Toasts, clipboard, selection
    // -----------------------------------------------------------------------

    fn toast(&mut self, text: impl Into<String>, error: bool, cx: &mut Context<Self>) {
        let id = self.next_toast;
        self.next_toast += 1;
        self.push_toast(Toast { id, text: text.into(), error, undo: None }, cx);
    }

    /// A toast with an Undo button (a `/clear`), up a little longer to reach it.
    fn toast_with_undo(&mut self, text: impl Into<String>, undo: context_ring::ClearUndo, cx: &mut Context<Self>) {
        let id = self.next_toast;
        self.next_toast += 1;
        self.push_toast(Toast { id, text: text.into(), error: false, undo: Some(undo) }, cx);
    }

    fn push_toast(&mut self, toast: Toast, cx: &mut Context<Self>) {
        let id = toast.id;
        let error = toast.error;
        let has_undo = toast.undo.is_some();
        self.toasts.push(toast);
        if self.toasts.len() > 3 {
            self.toasts.remove(0);
        }
        cx.notify();
        // A sentence of explanation gets time to be read.
        let ms = if has_undo {
            6000
        } else if error {
            5000
        } else if self.toasts.last().is_some_and(|t| t.text.len() > 60) {
            4500
        } else {
            1800
        };
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(ms)).await;
            let _ = this.update(cx, |app, cx| {
                app.toasts.retain(|t| t.id != id);
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn copy_with_toast(&mut self, text: String, label: &str, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(text));
        self.toast(format!("Copied {}", label), false, cx);
    }

    fn copy_selection(&mut self, cx: &mut Context<Self>) {
        let text = self.selection.borrow().selected_text();
        if let Some(text) = text {
            self.copy_with_toast(text, "selection", cx);
        }
    }

    // -----------------------------------------------------------------------
    // Daemon events
    // -----------------------------------------------------------------------

    fn handle_inbox(&mut self, msg: RpcInbox, cx: &mut Context<Self>) {
        match msg {
            RpcInbox::Authenticated(res) => {
                self.principal = Some(res.principal);
                self.daemon_host = Some(res.host);
                if res.identity.is_some() {
                    self.daemon_identity = res.identity;
                }
                self.approvals_enabled = res.approvals;
                self.approvals_ui.default_mode = res.approval_mode.unwrap_or(if res.approvals {
                    crate::protocol::ApprovalMode::Manual
                } else {
                    crate::protocol::ApprovalMode::Unrestricted
                });
                self.licensing_pref = res.licensing;
                self.auth_error = None;
            }
            RpcInbox::AuthFailed(hint) => {
                self.connected = false;
                self.auth_error = Some(hint);
                for live in self.live_sessions.values_mut() {
                    live.awaiting_reply = false;
                }
                self.home_send_failed(None, cx);
            }
            RpcInbox::Connected => {
                self.connected = true;
                self.home.connected();
                crate::frame_stats::milestone("connected");
                presence::reset();
                self.auth_error = None;
                self.status_error = None;
                self.client.call("models.list", "models.list", json!({}));
                self.client.call("providers.list", "providers.list", json!({}));
                self.start_usage(cx);
                self.client.call("composer.commands", "agentCommands.list", json!({}));
                self.refresh_macros();
                self.git_status_key = None;
                self.git_busy = None;
                self.refresh_git_status(true);
                self.client.call("session.list", "session.list", json!({ "includePeers": true }));
                if self.is_owner() {
                    self.client.call("devices.list", "devices.list", json!({}));
                    self.client.call("remote.status", "remote.status", json!({}));
                    if !mesh_demo::is_demo_mesh() {
                        self.client.call("peers.list", "peers.list", json!({}));
                        self.client.call("settings.get", "settings.get", json!({}));
                    }
                }
                self.refresh_tips();
            }
            RpcInbox::Disconnected(reason) => {
                if self.connected && self.auth_error.is_none() {
                    self.toast("Lost connection to the daemon — reconnecting…", true, cx);
                }
                self.connected = false;
                if self.auth_error.is_none() {
                    self.status_error = Some(reason);
                }
                // No reply is coming over a dead connection.
                for live in self.live_sessions.values_mut() {
                    live.awaiting_reply = false;
                }
                self.home_send_failed(None, cx);
            }
            // Presence reports need no answer, and an older daemon refusing one is no news.
            RpcInbox::Response { tag, .. } if tag == "client.presence" => {}
            RpcInbox::Response { tag, result } if tag.starts_with("git.") => {
                self.handle_git_response(&tag, result, cx);
            }
            RpcInbox::Response { tag, result }
                if tag.starts_with("devices.")
                    || tag.starts_with("pair.")
                    || tag.starts_with("peers.")
                    || tag.starts_with("peer.")
                    || tag.starts_with("settings.")
                    || tag.starts_with("dependencies.")
                    || tag.starts_with("magicImages.") =>
            {
                self.handle_devices_response(&tag, result, cx);
            }
            RpcInbox::Response { tag, result } if tag == "session.setAdapters" => {
                if let Err(err) = result {
                    self.on_adapters_failed(&err.to_string(), cx);
                }
            }
            RpcInbox::Response { tag, result } if tag == "session.rename" => {
                if let Err(err) = result {
                    self.on_rename_failed(&err.to_string(), cx);
                }
            }
            RpcInbox::Response { tag, result } if tag.starts_with("ask.") => {
                self.handle_ask_response(&tag, result, cx);
            }
            RpcInbox::Response { tag, result }
                if tag.starts_with("context.usage:")
                    || tag.starts_with("compaction.run:")
                    || tag.starts_with("context.clear:")
                    || tag.starts_with("context.restore:") =>
            {
                self.handle_context_response(&tag, result, cx);
            }
            RpcInbox::Response { tag, result } if tag.starts_with("composer.") => {
                self.handle_composer_response(&tag, result, cx);
            }
            RpcInbox::Response { tag, result } if tag.starts_with("reflection.") => {
                self.handle_reflection_response(&tag, result, cx);
            }
            RpcInbox::Response { tag, result } if tag.starts_with("discord.") => {
                self.handle_discord_response(&tag, result, cx);
            }
            RpcInbox::Response { tag, result } if tag == "memory.undo" => {
                if let Err(err) = result {
                    self.toast(err.to_string(), true, cx);
                }
            }
            RpcInbox::Response { tag, result } if tag == "tool.background" => match result {
                Ok(val) if val.get("moved").and_then(Value::as_bool) == Some(true) => {}
                Ok(_) => self.toast("It couldn't be moved to the background (it may have just finished).", true, cx),
                Err(err) => self.toast(err.to_string(), true, cx),
            },
            RpcInbox::Response { tag, result } if tag.starts_with("approvals.") => {
                self.handle_approvals_response(&tag, result, cx);
            }
            RpcInbox::Response { tag, result } if tag == "tips.list" || tag.starts_with("tip.") => {
                self.handle_tips_response(&tag, result, cx);
            }
            RpcInbox::Response { tag, result } if tag.starts_with("usage.") => {
                self.handle_usage_response(&tag, result, cx);
            }
            RpcInbox::Response { tag, result } if tag.starts_with("mcp.") => {
                self.handle_mcp_response(&tag, result, cx);
            }
            RpcInbox::Response { tag, result } if tag.starts_with("remote.") || tag.starts_with("invite.") => {
                self.handle_remote_response(&tag, result, cx);
            }
            RpcInbox::Response { tag, result } => match result {
                Ok(val) => match tag.as_str() {
                    "models.list" => {
                        if let Ok(models) = serde_json::from_value::<Vec<ModelInfo>>(val) {
                            self.apply_models(models, cx);
                        }
                    }
                    "providers.list" => {
                        if let Ok(list) = serde_json::from_value::<Vec<crate::protocol::ProviderInfo>>(val) {
                            self.set_providers(list);
                        }
                    }
                    other
                        if other.starts_with("providers.install:")
                            || other.starts_with("providers.refresh:")
                            || other.starts_with("providers.authenticate:") =>
                    {
                        if let Ok(info) = serde_json::from_value::<crate::protocol::ProviderInfo>(val) {
                            self.upsert_provider(info);
                        }
                    }
                    "macros.list" | "skills.setEnabled" => {
                        if let Ok(macros) = serde_json::from_value::<Vec<MacroInfo>>(val) {
                            self.apply_macros_update(macros, cx);
                        }
                    }
                    "licensing.set" => {
                        if let Some(v) = val.get("licensing") {
                            self.licensing_pref = serde_json::from_value(v.clone()).ok().flatten();
                        }
                    }
                    "session.list" => {
                        if let Ok(mut list) = serde_json::from_value::<Vec<SessionSummary>>(val) {
                            if mesh_demo::is_demo_mesh() {
                                for ps in mesh_demo::demo_peer_sessions() {
                                    if !list.iter().any(|s| s.id == ps.id) {
                                        list.push(ps);
                                    }
                                }
                            }
                            self.sessions = list;
                            self.home.listed = true;
                            crate::frame_stats::milestone_next_frame("sessions shown");
                            self.session_status.forget_unlisted(&self.sessions);
                            if self.active_session_id.is_none() {
                                if let Some(first) = self.sessions.iter().find(|s| !s.offline).or_else(|| self.sessions.first()).map(|s| s.id.clone()) {
                                    self.select_session(first, cx);
                                }
                            }
                        }
                    }
                    "session.create" => {
                        if let Ok(summary) = serde_json::from_value::<SessionSummary>(val) {
                            let id = summary.id.clone();
                            self.newly_created_sessions.insert(id.clone());
                            self.sessions.retain(|s| s.id != id);
                            self.sessions.insert(0, summary);
                            self.select_session(id, cx);
                            // Enter was pressed before there was a session: now it goes.
                            if let Some(no_follow_up) = self.home.send_when_created.take() {
                                self.send_draft(no_follow_up, cx);
                            }
                        }
                    }
                    "terminal.open" | "terminal.open.tab" => {
                        if let Some(tid) = val.get("terminalId").and_then(|v| v.as_str()) {
                            let buf = val.get("bufferedOutput").and_then(|v| v.as_str()).unwrap_or("");
                            let server_title = val
                                .get("title")
                                .and_then(|v| v.as_str())
                                .and_then(|s| s.lines().next())
                                .map(|s| s.trim().to_string())
                                .filter(|s| !s.is_empty());
                            let exited = val.get("exited").and_then(|v| v.as_i64()).map(|c| c as i32);
                            let as_tab = tag == "terminal.open.tab";
                            if let Some(existing) = self.terminals.iter_mut().find(|t| t.id == tid) {
                                if !buf.is_empty() && existing.buffer.is_empty() {
                                    existing.buffer = strip_ansi(buf);
                                }
                                if let Some(title) = server_title {
                                    existing.title = title;
                                }
                                if exited.is_some() {
                                    existing.exited = exited;
                                    existing.busy = false;
                                }
                            } else {
                                let title = server_title.unwrap_or_else(|| {
                                    if as_tab {
                                        let n = self.next_terminal_number;
                                        self.next_terminal_number += 1;
                                        format!("Terminal {n}")
                                    } else {
                                        short_id(tid)
                                    }
                                });
                                self.terminals.push(TerminalPane {
                                    id: tid.to_string(),
                                    session_id: self.active_session_id.clone().unwrap_or_default(),
                                    title,
                                    buffer: strip_ansi(buf),
                                    exited,
                                    busy: exited.is_none(),
                                });
                            }
                            if as_tab {
                                self.active_tab = Some(ActiveTab::Terminal(tid.to_string()));
                            } else {
                                self.show_beside_quietly(ActiveTab::Terminal(tid.to_string()));
                            }
                            self.term_scroll_for(tid).scroll_to_bottom();
                        }
                    }
                    "tool.command" => match val.get("command").and_then(Value::as_str) {
                        Some(command) => self.copy_with_toast(command.to_string(), "command", cx),
                        None => self.toast("That command isn't in the session's log any more.", true, cx),
                    },
                    "action.runScript" => self.toast("Script started", false, cx),
                    "action.recordScriptNote" => {}
                    other if other.starts_with("action.runScript.live:") => {
                        let gen = other
                            .trim_start_matches("action.runScript.live:")
                            .parse::<u64>()
                            .unwrap_or(0);
                        self.handle_live_script_result(gen, &val, cx);
                    }
                    other if other.starts_with("terminal.run:") => {
                        let run_key = other.trim_start_matches("terminal.run:").to_string();
                        if let Some(tid) = val.get("terminalId").and_then(|v| v.as_str()) {
                            let run_id = val.get("runId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let reused = val.get("reused").and_then(|v| v.as_bool()).unwrap_or(false);
                            let buf = val.get("bufferedOutput").and_then(|v| v.as_str()).unwrap_or("");
                            let title = val
                                .get("title")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.trim().is_empty())
                                .map(|s| s.to_string())
                                .unwrap_or_else(|| short_id(tid));

                            if let Some(existing) = self.terminals.iter_mut().find(|t| t.id == tid) {
                                if reused && !buf.is_empty() {
                                    existing.buffer.push_str(&strip_ansi(buf));
                                } else if !buf.is_empty() && existing.buffer.is_empty() {
                                    existing.buffer = strip_ansi(buf);
                                }
                                existing.title = title;
                                existing.exited = None;
                                existing.busy = true;
                            } else {
                                self.terminals.push(TerminalPane {
                                    id: tid.to_string(),
                                    session_id: self.active_session_id.clone().unwrap_or_default(),
                                    title,
                                    buffer: strip_ansi(buf),
                                    exited: None,
                                    busy: true,
                                });
                            }

                            if self.running_codeblocks.contains_key(&run_key) {
                                self.running_codeblocks.insert(
                                    run_key.clone(),
                                    CodeBlockRun {
                                        terminal_id: tid.to_string(),
                                        run_id,
                                    },
                                );
                            }
                            if self.note_login_terminal(&run_key, tid) {
                                // Sign-ins need the user's eyes (device codes, prompts).
                                self.active_tab = Some(ActiveTab::Terminal(tid.to_string()));
                            } else {
                                self.show_beside_quietly(ActiveTab::Terminal(tid.to_string()));
                            }
                            self.term_scroll_for(tid).scroll_to_bottom();
                        } else {
                            self.running_codeblocks.remove(&run_key);
                        }
                    }
                    _ => {}
                },
                Err(err) => {
                    if let Some(run_key) = tag.strip_prefix("terminal.run:") {
                        self.running_codeblocks.remove(run_key);
                    }
                    if let Some(live) = tag.strip_prefix("chat.send:").and_then(|k| self.live_sessions.get_mut(k)) {
                        live.awaiting_reply = false;
                    }
                    if let Some(session) = tag.strip_prefix("chat.send:") {
                        self.home_send_failed(Some(session), cx);
                    } else if tag == "session.create" {
                        self.home.send_when_created = None;
                    }
                    let lower = err.to_ascii_lowercase();
                    if lower.contains("not implemented") || lower.contains("-32010") {
                        self.toast("This Mesh feature isn't enabled on the daemon yet", false, cx);
                    } else {
                        self.toast(err.clone(), true, cx);
                        self.status_error = Some(err);
                    }
                }
            },
            RpcInbox::Session(detail) => self.apply_session_detail(*detail, cx),
            RpcInbox::Event(ev) => self.handle_daemon_event(ev, cx),
        }
    }

    /// Asks for a session as it is now, with what its replies being written say so far.
    fn fetch_session(&self, id: &str) {
        self.client.call("session.get", "session.get", json!({ "id": id, "previews": true, "openReplies": true }));
    }

    /// A session loaded (or reloaded) from the daemon.
    fn apply_session_detail(&mut self, mut detail: SessionDetail, cx: &mut Context<Self>) {
        let id = detail.id.clone();
        let live = self.live_sessions.entry(id.clone()).or_default();
        live.streaming_active = detail.active_turn;
        if !detail.active_turn {
            live.streaming_sections.clear();
            live.streaming_authors.clear();
            live.active_thinking.clear();
            live.active_turn_id = None;
            live.active_turn_started_at = None;
            live.active_turn_started_instant = None;
            live.active_turn_tokens = 0;
            live.active_turn_usage_percent = None;
            live.active_turn_usage_label = None;
        }
        live.catch_up(&mut detail.sections);
        if detail.active_turn {
            if let Some(in_flight) = detail.turns.iter().rev().find(|t| t.finished_at.is_none()) {
                let same_turn = live.active_turn_id.as_deref() == Some(in_flight.id.as_str());
                live.active_turn_id = Some(in_flight.id.clone());
                live.active_turn_started_at = Some(in_flight.started_at.clone());
                if !same_turn || live.active_turn_started_instant.is_none() {
                    let elapsed = elapsed_secs_since_rfc3339(&in_flight.started_at).unwrap_or(0);
                    live.active_turn_started_instant = Instant::now().checked_sub(Duration::from_secs(elapsed)).or_else(|| Some(Instant::now()));
                }
                if let Some(tokens) = in_flight.tokens_used {
                    live.active_turn_tokens = tokens;
                }
                if in_flight.usage_percent.is_some() {
                    live.active_turn_usage_percent = in_flight.usage_percent;
                    live.active_turn_usage_label = in_flight.usage_label.clone();
                }
            }
        }
        for sub in &mut detail.subagents {
            let sub_key = Self::live_key(&id, Some(&sub.id));
            if let Some(sub_live) = self.live_sessions.get_mut(&sub_key) {
                sub_live.catch_up(&mut sub.sections);
            } else if sub.sections.iter().any(|s| s.streaming) {
                self.live_sessions.entry(sub_key.clone()).or_default().catch_up(&mut sub.sections);
            }
            if let Some(in_flight) = sub.turns.iter().rev().find(|t| t.finished_at.is_none()) {
                let sub_live = self.live_sessions.entry(sub_key).or_default();
                let same_turn = sub_live.active_turn_id.as_deref() == Some(in_flight.id.as_str());
                sub_live.streaming_active = true;
                sub_live.active_turn_id = Some(in_flight.id.clone());
                sub_live.active_turn_started_at = Some(in_flight.started_at.clone());
                if !same_turn || sub_live.active_turn_started_instant.is_none() {
                    let elapsed = elapsed_secs_since_rfc3339(&in_flight.started_at).unwrap_or(0);
                    sub_live.active_turn_started_instant = Instant::now().checked_sub(Duration::from_secs(elapsed)).or_else(|| Some(Instant::now()));
                }
                if let Some(tokens) = in_flight.tokens_used {
                    sub_live.active_turn_tokens = tokens;
                }
                if in_flight.usage_percent.is_some() {
                    sub_live.active_turn_usage_percent = in_flight.usage_percent;
                    sub_live.active_turn_usage_label = in_flight.usage_label.clone();
                }
            }
        }
        if self.is_active(&id) {
            self.last_cache_stats = detail.cache_stats.clone();
            crate::frame_stats::milestone_next_frame("conversation shown");
            self.sync_cwd_from_session(detail.cwd.as_deref(), detail.pending_cwd.as_deref(), cx);
            self.chat_scroll.scroll_to_bottom();
        }
        self.settle_subagent_tabs(&detail);
        details_mut!(self).insert(id.clone(), detail);
        self.sync_session_docs(&id, cx);
        // Instance pills in the draft take their numbers from the subagent list.
        if self.is_active(&id) {
            self.relabel_composer_pills(cx);
        }
    }

    fn is_active(&self, session_id: &str) -> bool {
        self.active_session_id.as_deref() == Some(session_id)
    }

    fn active_detail(&self) -> Option<&SessionDetail> {
        self.active_session_id.as_deref().and_then(|id| self.session_details.get(id))
    }


    fn active_subagent_id(&self) -> Option<&str> {
        match &self.active_tab {
            Some(ActiveTab::Subagent(id)) => Some(id.as_str()),
            _ => None,
        }
    }

    /// The open tab is a vendor agent's own subagent: `Some(running)`.
    fn active_vendor_subagent(&self) -> Option<bool> {
        let sub_id = self.active_subagent_id()?;
        let sub = self.active_detail()?.subagents.iter().find(|s| s.id == sub_id)?;
        sub.vendor.as_ref()?;
        Some(sub.status == "running")
    }

    fn live_key(session_id: &str, subagent_id: Option<&str>) -> String {
        match subagent_id {
            Some(sub) if !sub.is_empty() => format!("{session_id}:{sub}"),
            _ => session_id.to_string(),
        }
    }

    fn active_live_key(&self) -> Option<String> {
        let sid = self.active_session_id.as_deref()?;
        Some(Self::live_key(sid, self.active_subagent_id()))
    }

    fn session_is_busy(&self, session_id: &str) -> bool {
        let live_busy = self.is_session_streaming(session_id);
        let summary_busy = self
            .sessions
            .iter()
            .find(|s| s.id == session_id)
            .map(|s| s.running_tools > 0 || s.running_subagents > 0 || s.active_turn)
            .unwrap_or(false);
        live_busy || summary_busy
    }

    fn session_tab_title(&self, session_id: &str) -> String {
        self.session_details
            .get(session_id)
            .map(|d| d.title.trim())
            .filter(|t| !t.is_empty())
            .or_else(|| {
                self.sessions
                    .iter()
                    .find(|s| s.id == session_id)
                    .map(|s| s.title.trim())
                    .filter(|t| !t.is_empty())
            })
            .unwrap_or("Chat")
            .to_string()
    }

    fn active_live(&self) -> Option<&SessionLiveState> {
        let key = self.active_live_key()?;
        self.live_sessions.get(&key)
    }

    fn is_session_streaming(&self, session_id: &str) -> bool {
        self.live_sessions.get(session_id).map(|l| l.streaming_active).unwrap_or(false)
    }

    fn is_active_streaming(&self) -> bool {
        self.active_live().map(|l| l.streaming_active).unwrap_or(false)
    }

    fn active_streaming_sections(&self) -> &[(String, String, String)] {
        self.active_live().map(|l| l.streaming_sections.as_slice()).unwrap_or(&[])
    }

    fn active_thinking_text(&self) -> &str {
        self.active_live().map(|l| l.active_thinking.as_str()).unwrap_or("")
    }

    fn active_thinking_expanded(&self) -> bool {
        self.active_live().map(|l| l.thinking_expanded).unwrap_or(false)
    }

    fn handle_daemon_event(&mut self, ev: DaemonEvent, cx: &mut Context<Self>) {
        crate::notify::observe(cx, &ev);
        match ev {
            DaemonEvent::SessionUpdated { session } => {
                let was_working = self.sessions.iter().find(|s| s.id == session.id).is_some_and(|s| s.active_turn);
                if let Some(existing) = self.sessions.iter_mut().find(|s| s.id == session.id) {
                    *existing = session.clone();
                } else {
                    self.sessions.insert(0, session.clone());
                }
                let is_active = self.is_active(&session.id);
                self.session_status.on_session_updated(&session, was_working, is_active);
                let updated_cwd = session.cwd.clone();
                let updated_pending = session.pending_cwd.clone();
                if let Some(detail) = details_mut!(self).get_mut(&session.id) {
                    detail.title = session.title;
                    detail.cwd = session.cwd;
                    detail.pending_cwd = session.pending_cwd;
                    detail.cwd_auto = session.cwd_auto;
                    detail.pinned_sections = session.pinned_sections;
                    detail.active_agents = session.active_agents;
                    detail.running_tools = session.running_tools;
                    detail.running_subagents = session.running_subagents;
                    detail.active_turn = session.active_turn;
                }
                if is_active {
                    self.sync_cwd_from_session(updated_cwd.as_deref(), updated_pending.as_deref(), cx);
                }
            }
            DaemonEvent::UserMessage { session_id, message, subagent_id } => {
                if let Some(detail) = details_mut!(self).get_mut(&session_id) {
                    if let Some(sub_id) = subagent_id {
                        if let Some(sub) = detail.subagents.iter_mut().find(|s| s.id == sub_id) {
                            if !sub.messages.iter().any(|m| m.id == message.id) {
                                sub.messages.push(message);
                            }
                        }
                    } else if !detail.messages.iter().any(|m| m.id == message.id) {
                        detail.messages.push(message);
                    }
                }
            }
            DaemonEvent::TurnStarted { session_id, turn_id, model, started_at, subagent_id, .. } => {
                let key = Self::live_key(&session_id, subagent_id.as_deref());
                let live = self.live_sessions.entry(key).or_default();
                live.streaming_active = true;
                live.active_model = Some(model);
                live.active_thinking.clear();
                live.thinking_stale = false;
                live.thinking_expanded = false;
                live.active_turn_id = Some(turn_id);
                live.active_turn_started_at = started_at;
                live.active_turn_started_instant = Some(Instant::now());
                live.active_turn_tokens = 0;
                live.active_turn_usage_percent = None;
                live.active_turn_usage_label = None;
                if subagent_id.is_none() && self.is_active(&session_id) {
                    self.status_error = None;
                }
            }
            DaemonEvent::TurnUsage { session_id, turn_id, tokens_used, usage_percent, usage_label, subagent_id } => {
                let key = Self::live_key(&session_id, subagent_id.as_deref());
                let live = self.live_sessions.entry(key).or_default();
                if live.active_turn_id.as_deref().is_none_or(|id| id == turn_id) {
                    live.active_turn_tokens = tokens_used;
                    if usage_percent.is_some() {
                        live.active_turn_usage_percent = usage_percent;
                        live.active_turn_usage_label = usage_label;
                    }
                }
            }
            DaemonEvent::ThinkingDelta { session_id, delta, subagent_id, .. } => {
                let key = Self::live_key(&session_id, subagent_id.as_deref());
                self.live_sessions.entry(key).or_default().thinking(LiveStep::Thinking(&delta));
            }
            DaemonEvent::SectionDelta { session_id, section_id, display_path, delta, author, subagent_id } => {
                let key = Self::live_key(&session_id, subagent_id.as_deref());
                let live = self.live_sessions.entry(key).or_default();
                if !live.streaming_sections.iter().any(|s| s.0 == section_id) {
                    live.thinking(LiveStep::ReplyStarted);
                }
                if let Some(author) = author {
                    live.streaming_authors.insert(section_id.clone(), author);
                }
                if let Some(s) = live.streaming_sections.iter_mut().find(|s| s.0 == section_id) {
                    s.2.push_str(&delta);
                } else {
                    live.streaming_sections.push((section_id, display_path, delta));
                }
            }
            DaemonEvent::SectionDropped { session_id, section_id, subagent_id } => {
                let key = Self::live_key(&session_id, subagent_id.as_deref());
                if let Some(live) = self.live_sessions.get_mut(&key) {
                    live.streaming_sections.retain(|s| s.0 != section_id);
                    live.streaming_authors.remove(&section_id);
                }
            }
            DaemonEvent::SectionUpdated { session_id, section } => {
                let key = Self::live_key(&session_id, section.subagent_id.as_deref());
                if let Some(live) = self.live_sessions.get_mut(&key) {
                    live.streaming_sections.retain(|s| s.0 != section.id);
                    live.streaming_authors.remove(&section.id);
                    live.thinking(LiveStep::ItemLanded);
                }
                if let Some(detail) = details_mut!(self).get_mut(&session_id) {
                    if let Some(sub_id) = section.subagent_id.as_deref() {
                        if let Some(sub) = detail.subagents.iter_mut().find(|s| s.id == sub_id) {
                            if let Some(existing) = sub.sections.iter_mut().find(|s| s.path == section.path) {
                                *existing = section;
                            } else {
                                sub.sections.push(section);
                            }
                        }
                    } else if let Some(existing) = detail.sections.iter_mut().find(|s| s.path == section.path) {
                        *existing = section;
                    } else {
                        detail.sections.push(section);
                    }
                }
            }
            DaemonEvent::SectionPinned { session_id, section_path, pinned } => {
                if let Some(d) = details_mut!(self).get_mut(&session_id) {
                    d.pinned_sections.retain(|p| *p != section_path);
                    if pinned {
                        d.pinned_sections.push(section_path.clone());
                    }
                }
                self.on_section_pinned(&session_id, section_path, pinned, cx);
            }
            DaemonEvent::ToolStarted { session_id, tool, subagent_id }
            | DaemonEvent::ToolFinished { session_id, tool, subagent_id } => {
                // A tool that starts (not one inside another) ends the reasoning before it.
                if tool.status == ToolRunStatus::Running && tool.parent_tool_id.is_none() {
                    if let Some(live) = self.live_sessions.get_mut(&Self::live_key(&session_id, subagent_id.as_deref())) {
                        live.thinking(LiveStep::ItemLanded);
                    }
                }
                let tid = tool.id.clone();
                let exited = match tool.status {
                    ToolRunStatus::Completed => Some(tool.exit_code.unwrap_or(0)),
                    ToolRunStatus::Failed => Some(tool.exit_code.unwrap_or(1)),
                    ToolRunStatus::Interrupted => Some(tool.exit_code.unwrap_or(0)),
                    ToolRunStatus::Running | ToolRunStatus::Backgrounded => None,
                };
                if let Some(term) = self.terminals.iter_mut().find(|t| t.id == tid) {
                    term.title = tool.title.clone();
                    if exited.is_some() {
                        term.exited = exited;
                        term.busy = false;
                    }
                }
                if let Some(detail) = details_mut!(self).get_mut(&session_id) {
                    if let Some(sub_id) = subagent_id.as_deref() {
                        if let Some(sub) = detail.subagents.iter_mut().find(|s| s.id == sub_id) {
                            if let Some(existing) = sub.tools.iter_mut().find(|t| t.id == tool.id) {
                                *existing = tool;
                            } else {
                                sub.tools.push(tool);
                            }
                        }
                    } else if let Some(existing) = detail.tools.iter_mut().find(|t| t.id == tool.id) {
                        *existing = tool;
                    } else {
                        detail.tools.push(tool);
                    }
                }
            }
            DaemonEvent::ToolBackgrounded { session_id, tool_id, log_path, subagent_id } => {
                if let Some(detail) = details_mut!(self).get_mut(&session_id) {
                    let tools = if let Some(sub_id) = subagent_id.as_deref() {
                        detail.subagents.iter_mut().find(|s| s.id == sub_id).map(|s| &mut s.tools)
                    } else {
                        Some(&mut detail.tools)
                    };
                    if let Some(tools) = tools {
                        if let Some(existing) = tools.iter_mut().find(|t| t.id == tool_id) {
                            existing.status = ToolRunStatus::Backgrounded;
                            existing.log_path = Some(log_path);
                        }
                    }
                }
            }
            DaemonEvent::ToolOutput { session_id, tool_id, chunk, subagent_id } => {
                let clean = strip_ansi(&chunk);
                let key = Self::live_key(&session_id, subagent_id.as_deref());
                let live = self.live_sessions.entry(key).or_default();
                let buf = live.tool_outputs.entry(tool_id.clone()).or_default();
                buf.push_str(&clean);
                if buf.len() > 8_000 {
                    let mut cut = buf.len() - 6_000;
                    while !buf.is_char_boundary(cut) {
                        cut += 1;
                    }
                    buf.drain(..cut);
                }
                if let Some(term) = self.terminals.iter_mut().find(|t| t.id == tool_id) {
                    term.buffer.push_str(&clean);
                    self.term_scroll_for(&tool_id).scroll_to_bottom();
                }
            }
            DaemonEvent::TerminalData { terminal_id, data, .. } => {
                if let Some(term) = self.terminals.iter_mut().find(|t| t.id == terminal_id) {
                    term.buffer.push_str(&strip_ansi(&data));
                    if term.buffer.len() > 24_000 {
                        let mut cut = term.buffer.len() - 20_000;
                        while !term.buffer.is_char_boundary(cut) {
                            cut += 1;
                        }
                        term.buffer.drain(..cut);
                    }
                    self.term_scroll_for(&terminal_id).scroll_to_bottom();
                }
            }
            DaemonEvent::TerminalExit { terminal_id, exit_code, run_id, .. } => {
                self.on_terminal_exit_for_login(&terminal_id);
                if let Some(term) = self.terminals.iter_mut().find(|t| t.id == terminal_id) {
                    term.exited = Some(exit_code.unwrap_or(0));
                    term.busy = false;
                }
                self.running_codeblocks.retain(|_, run| {
                    if run.terminal_id != terminal_id {
                        return true;
                    }
                    match &run_id {
                        Some(rid) if !run.run_id.is_empty() => run.run_id != *rid,
                        _ => false,
                    }
                });
            }
            DaemonEvent::CompactionStarted { session_id, started_at } => {
                self.on_compaction_started(session_id, started_at, cx);
            }
            DaemonEvent::CompactionFinished { session_id, compaction, note, .. } => {
                self.on_compaction_finished(session_id, compaction, note, cx);
            }
            DaemonEvent::ContextUpdated { session_id, usage } => {
                self.on_context_updated(session_id, usage, cx);
            }
            DaemonEvent::ContextCleared { session_id, subagent_id, compaction } => {
                self.on_context_cleared(session_id, subagent_id, compaction, cx);
            }
            DaemonEvent::ContextRestored { session_id, subagent_id, clear_id } => {
                self.on_context_restored(session_id, subagent_id, clear_id, cx);
            }
            DaemonEvent::SessionCleared { session_id, subagent_id, .. } => {
                self.on_session_cleared(session_id, subagent_id, cx);
            }
            DaemonEvent::SubagentSpawned {
                session_id,
                subagent_id,
                parent_subagent_id,
                title,
                model,
                display_name,
                effort,
                prompt,
                created_at,
                vendor,
                agent_type,
            } => {
                self.closed_subagent_tabs.remove(&(session_id.clone(), subagent_id.clone()));
                self.known_subagent_tabs.insert((session_id.clone(), subagent_id.clone()));
                if let Some(detail) = details_mut!(self).get_mut(&session_id) {
                    if !detail.subagents.iter().any(|s| s.id == subagent_id) {
                        detail.subagents.push(SubagentDetail {
                            id: subagent_id.clone(),
                            session_id: session_id.clone(),
                            parent_subagent_id,
                            title: title.unwrap_or_else(|| subagent_id.clone()),
                            model,
                            display_name,
                            effort,
                            vendor,
                            agent_type,
                            prompt,
                            status: "running".to_string(),
                            created_at: created_at.unwrap_or_else(running_tasks::now_rfc3339),
                            finished_at: None,
                            messages: Vec::new(),
                            sections: Vec::new(),
                            tools: Vec::new(),
                            turns: Vec::new(),
                            compactions: Vec::new(),
                        });
                    }
                }
            }
            DaemonEvent::SubagentFinished { session_id, subagent_id, stopped, closed_by_user, error, .. } => {
                if let Some(detail) = details_mut!(self).get_mut(&session_id) {
                    if let Some(sub) = detail.subagents.iter_mut().find(|s| s.id == subagent_id) {
                        sub.status = if error.is_some() {
                            "failed".to_string()
                        } else if stopped.unwrap_or(false) {
                            "stopped".to_string()
                        } else {
                            "completed".to_string()
                        };
                    }
                }
                // Handed back: its tab closes here unless it's being read.
                self.on_subagent_handed_back(&session_id, &subagent_id);
                if self.is_active(&session_id) && !closed_by_user.unwrap_or(false) {
                    match error {
                        Some(e) => self.toast(format!("Sub-agent {subagent_id} failed: {e}"), true, cx),
                        None if stopped.unwrap_or(false) => {
                            self.toast(format!("Sub-agent {subagent_id} stopped"), false, cx);
                        }
                        None => self.toast(format!("Sub-agent {subagent_id} finished"), false, cx),
                    }
                }
            }
            DaemonEvent::TurnFinished {
                session_id,
                turn_id,
                started_at,
                finished_at,
                duration_ms,
                tokens_used,
                usage_percent,
                usage_label,
                cache_stats,
                usage_limits: _,
                error,
                subagent_id,
                model,
                perf,
                ..
            } => {
                // The agent may have committed or switched branches.
                if subagent_id.is_none() && self.is_active(&session_id) {
                    self.refresh_git_status(true);
                }
                if subagent_id.is_none() {
                    let active = self.is_active(&session_id);
                    self.session_status.on_turn_finished(&session_id, active);
                }
                let key = Self::live_key(&session_id, subagent_id.as_deref());
                let (live_started_at, live_elapsed_ms, live_tokens, live_usage_pct, live_usage_lbl) =
                    if let Some(live) = self.live_sessions.get_mut(&key) {
                        let s_at = live.active_turn_started_at.take();
                        let e_ms = live.active_turn_started_instant.take().map(|i| i.elapsed().as_millis() as u64);
                        let toks = live.active_turn_tokens;
                        let u_pct = live.active_turn_usage_percent.take();
                        let u_lbl = live.active_turn_usage_label.take();
                        live.active_turn_id = None;
                        live.active_turn_tokens = 0;
                        live.streaming_active = false;
                        live.awaiting_reply = false;
                        live.streaming_sections.clear();
                        live.streaming_authors.clear();
                        live.active_thinking.clear();
                        (s_at, e_ms, toks, u_pct, u_lbl)
                    } else {
                        (None, None, 0, None, None)
                    };

                let resolved_tokens = tokens_used
                    .filter(|&t| t > 0)
                    .or_else(|| (live_tokens > 0).then_some(live_tokens))
                    .or_else(|| {
                        cache_stats.as_ref().and_then(|c| {
                            let sum = c.input_tokens + c.output_tokens + c.cache_read_tokens + c.cache_write_tokens;
                            (sum > 0).then_some(sum)
                        })
                    });
                let resolved_started = started_at.or(live_started_at).unwrap_or_default();
                let resolved_finished = finished_at.unwrap_or_else(|| resolved_started.clone());
                let resolved_duration = duration_ms.or(live_elapsed_ms);
                let finished_turn = TurnInfo {
                    id: turn_id,
                    started_at: resolved_started,
                    finished_at: Some(resolved_finished),
                    duration_ms: resolved_duration,
                    tokens_used: resolved_tokens,
                    usage_percent: usage_percent.or(live_usage_pct),
                    usage_label: usage_label.or(live_usage_lbl),
                    subagent_id: subagent_id.clone(),
                    model,
                    perf,
                    error: error.clone(),
                };
                if let Some(detail) = details_mut!(self).get_mut(&session_id) {
                    let target_turns = if let Some(sub_id) = subagent_id.as_deref() {
                        detail.subagents.iter_mut().find(|s| s.id == sub_id).map(|s| &mut s.turns)
                    } else {
                        Some(&mut detail.turns)
                    };
                    if let Some(turns) = target_turns {
                        if let Some(existing) = turns.iter_mut().find(|t| t.id == finished_turn.id) {
                            *existing = finished_turn;
                        } else {
                            turns.push(finished_turn);
                        }
                    }
                }

                if subagent_id.is_none() {
                    if self.is_active(&session_id) {
                        if let Some(stats) = cache_stats {
                            self.last_cache_stats = Some(stats);
                        }
                        if let Some(err) = error {
                            self.toast(err.clone(), true, cx);
                            self.status_error = Some(err);
                        }
                    }
                }
            }
            DaemonEvent::BrowserCommand {
                request_id,
                session_id,
                action,
                tab_id,
                params,
                ..
            } => {
                self.pending_browser_commands.push(PendingBrowserCommand {
                    request_id,
                    session_id,
                    action,
                    tab_id,
                    params,
                });
            }
            DaemonEvent::BrowserUpdated { session_id, browser } => {
                if let Some(detail) = details_mut!(self).get_mut(&session_id) {
                    if let Some(existing) = detail.browsers.iter_mut().find(|b| b.id == browser.id) {
                        *existing = browser;
                    } else {
                        detail.browsers.push(browser);
                    }
                }
            }
            DaemonEvent::BrowserClosed { session_id, browser_id, .. } => {
                if let Some(detail) = details_mut!(self).get_mut(&session_id) {
                    detail.browsers.retain(|b| b.id != browser_id);
                }
                self.browsers.retain(|b| b.id != browser_id);
                if self.active_tab == Some(ActiveTab::Browser(browser_id)) {
                    self.active_tab = Some(ActiveTab::Chat);
                }
            }
            DaemonEvent::TabCommand {
                request_id,
                session_id,
                action,
                tab_id,
                path,
            } => {
                self.handle_tab_command(request_id, session_id, action, tab_id, path, cx);
            }
            DaemonEvent::ProviderUpdated { provider } => {
                self.upsert_provider(provider);
            }
            DaemonEvent::UsageUpdated { usage } => {
                self.set_usage(usage);
            }
            DaemonEvent::ModelsUpdated { models } => {
                self.apply_models(models, cx);
            }
            DaemonEvent::AgentCommandsUpdated { provider, commands } => {
                self.composer_x.commands.set(provider, commands);
                self.add_demo_agent_commands();
            }
            DaemonEvent::PromptSuggestion { session_id, suggestion } => {
                self.set_prompt_suggestion(session_id, suggestion);
            }
            DaemonEvent::PermissionRequested { request, .. } => {
                let request_id = request.request_id.clone();
                self.provider_ui.permissions.retain(|r| r.request_id != request_id);
                self.provider_ui.permissions.push(request);
            }
            DaemonEvent::AskCreated { session_id, ask }
            | DaemonEvent::AskUpdated { session_id, ask }
            | DaemonEvent::AskAnswered { session_id, ask } => {
                self.upsert_ask(&session_id, ask);
            }
            DaemonEvent::PermissionResolved { request_id, .. } => {
                self.provider_ui.permissions.retain(|r| r.request_id != request_id);
            }
            DaemonEvent::ScheduleUpdated { session_id, schedule } => {
                self.upsert_schedule(&session_id, schedule);
            }
            DaemonEvent::MessageUpdated { session_id, subagent_id, message_id, message } => {
                self.upsert_or_retract_message(&session_id, subagent_id.as_deref(), &message_id, message);
            }
            DaemonEvent::DevicesUpdated { devices } => {
                self.devices_ui.devices = devices;
                self.devices_ui.loading = false;
            }
            DaemonEvent::PairCompleted { device } => {
                self.devices_ui.pairing = PairingUiState::Completed(device);
            }
            DaemonEvent::RemoteUpdated { status } => {
                self.apply_remote_status(status);
            }
            DaemonEvent::ApprovalsUpdated { enabled, mode, session } => {
                self.apply_approvals_updated(enabled, mode, session, cx);
            }
            DaemonEvent::LicensingUpdated { licensing } => {
                self.licensing_pref = licensing;
            }
            DaemonEvent::InvitesUpdated { invites } => {
                self.remote_ui.invites = invites;
                self.remote_ui.invites_loading = false;
            }
            DaemonEvent::AccessRevoked { reason } => {
                let hint = match reason.as_str() {
                    "device_revoked" => "This device was revoked",
                    "invite_revoked" => "This invite was revoked",
                    "invite_expired" => "This invite expired",
                    _ => "Access was revoked",
                };
                self.connected = false;
                self.auth_error = Some(hint.to_string());
                for live in self.live_sessions.values_mut() {
                    live.awaiting_reply = false;
                }
            }
            DaemonEvent::AccessChanged { principal } => {
                self.principal = Some(principal);
            }
            DaemonEvent::SettingsUpdated { settings } => {
                self.adopt_settings(settings, cx);
            }
            DaemonEvent::PeersUpdated { peers } => {
                self.devices_ui.peers = peers;
                self.devices_ui.peers_loading = false;
                self.drop_unreachable_target(cx);
                self.configure_focused(cx);
            }
            DaemonEvent::PeerInstallProgress { target, step, status, message } => {
                self.apply_peer_install_progress(crate::protocol::PeerInstallProgress {
                    target,
                    step,
                    status,
                    message,
                });
            }
            DaemonEvent::McpUpdated { servers } => {
                self.mcp_ui.servers = servers;
                self.mcp_ui.loading = false;
            }
            DaemonEvent::TipsUpdated { tips } => self.apply_tips(tips, cx),
            DaemonEvent::SessionDeleted { session_id } => self.on_session_deleted(session_id, cx),
            _ => {}
        }
    }

    // -----------------------------------------------------------------------
    // Sessions & chat
    // -----------------------------------------------------------------------

    fn is_empty_session(&self, id: &str, draft: &str, attachments: &[PendingAttachment]) -> bool {
        if !draft.trim().is_empty() || !attachments.is_empty() {
            return false;
        }
        if self.session_is_busy(id) || self.is_session_streaming(id) {
            return false;
        }
        if self.terminals.iter().any(|t| t.session_id == id)
            || self.browsers.iter().any(|b| b.session_id == id)
        {
            return false;
        }
        match self.session_details.get(id) {
            Some(detail) => {
                detail.messages.is_empty()
                    && detail.sections.is_empty()
                    && detail.tools.is_empty()
                    && detail.turns.is_empty()
                    && detail.subagents.is_empty()
                    && detail.browsers.is_empty()
                    && !detail.active_turn
            }
            None => self.newly_created_sessions.contains(id),
        }
    }

    fn cleanup_empty_session(&mut self, id: &str) {
        self.client.call("session.delete", "session.delete", json!({ "id": id }));
        self.forget_session(id);
    }

    fn select_session(&mut self, id: String, cx: &mut Context<Self>) {
        self.chat_smooth.cancel();
        let prev_id = self.active_session_id.clone();
        if prev_id.as_deref() != Some(id.as_str()) {
            // Preserve per-session composer draft across tab switches, or delete empty new sessions.
            if let Some(prev) = prev_id {
                let cur_draft = self.chat_input.read(cx).canonical_value();
                let cur_attachments = std::mem::take(&mut self.pending_attachments);
                if self.is_empty_session(&prev, &cur_draft, &cur_attachments) {
                    self.cleanup_empty_session(&prev);
                } else {
                    self.drafts.insert(prev.clone(), cur_draft);
                    self.draft_attachments.insert(prev.clone(), cur_attachments);
                }
                self.stash_file_mentions(prev);
            } else if !self.drafts.contains_key(&id) && self.newly_created_sessions.contains(&id) {
                // Typed with no session open: it goes along into the one made for it.
                self.drafts.insert(id.clone(), self.chat_input.read(cx).canonical_value());
                self.draft_attachments.insert(id.clone(), std::mem::take(&mut self.pending_attachments));
                self.stash_file_mentions(id.clone());
            }
            self.restore_file_mentions(&id, cx);
            let next_draft = self.drafts.get(&id).cloned().unwrap_or_default();
            self.pending_attachments = self.draft_attachments.get(&id).cloned().unwrap_or_default();
            let token_names: Vec<String> = self.pending_attachments.iter().map(|a| a.name.clone()).collect();
            let label = self.pill_labeler();
            let instance = self.instance_labeler_for(&id);
            let device = self.device_labeler();
            self.chat_input.update(cx, |i, cx| {
                i.set_media_tokens(token_names);
                i.set_canonical(&next_draft, label, instance, device, cx);
            });
        }

        // Leaving a session and opening one both count as having seen it.
        if let Some(prev) = self.active_session_id.clone().filter(|p| *p != id) {
            self.session_status.mark_viewed(&prev, None);
        }
        let updated_at = self.sessions.iter().find(|s| s.id == id).map(|s| s.updated_at.clone());
        self.session_status.mark_viewed(&id, updated_at.as_deref());
        crate::notify::session_opened(cx, &id);
        // Keep background sessions running and subscribed — never unsubscribe or clear their live state.
        self.active_session_id = Some(id.clone());
        // Come back to whichever pane had focus in that session.
        self.active_tab = Some(self.tilings.get(&id).map(|t| t.focus.clone()).unwrap_or(ActiveTab::Chat));
        self.selection.borrow_mut().clear();
        let loaded = self.session_details.get(&id).map(|d| (d.cache_stats.clone(), d.cwd.clone(), d.pending_cwd.clone()));
        if let Some((cache_stats, cwd, pending_cwd)) = loaded {
            self.last_cache_stats = cache_stats;
            self.sync_cwd_from_session(cwd.as_deref(), pending_cwd.as_deref(), cx);
            self.sync_session_docs(&id, cx);
        } else {
            self.last_cache_stats = None;
            let (summary_cwd, summary_pending) = self
                .sessions
                .iter()
                .find(|s| s.id == id)
                .map(|s| (s.cwd.clone(), s.pending_cwd.clone()))
                .unwrap_or_default();
            self.sync_cwd_from_session(summary_cwd.as_deref(), summary_pending.as_deref(), cx);
        }
        self.fetch_session(&id);
        self.request_context_usage(&id);
        self.refresh_macros();
    }

    fn close_subagent_tab(&mut self, subagent_id: String, cx: &mut Context<Self>) {
        let Some(sid) = self.active_session_id.clone() else { return };
        self.drop_ghost_tab(format!("sub:{subagent_id}"));
        self.closed_subagent_tabs.insert((sid.clone(), subagent_id.clone()));
        self.client.call(
            "subagent.close",
            "subagent.close",
            json!({ "sessionId": sid, "subagentId": subagent_id }),
        );
        if self.active_tab == Some(ActiveTab::Subagent(subagent_id)) {
            self.active_tab = Some(ActiveTab::Chat);
        }
        cx.notify();
    }

    fn create_session(&mut self, _cx: &mut Context<Self>) {
        // A new session carries on in the folder in use, unless that is only the default one
        // teacode made for this session: the new one gets a default folder of its own.
        let default_folder = self
            .active_session_id
            .as_ref()
            .is_some_and(|id| self.sessions.iter().any(|s| s.id == *id && s.cwd_auto));
        // Nor a scratch folder in the temp dir (a script's or test's): that gets a default one too.
        let params = match &self.active_cwd {
            Some(cwd) if !cwd.is_empty() && !default_folder && !crate::util::is_temp_folder(cwd) => json!({ "cwd": cwd }),
            _ => json!({}),
        };
        self.client.call("session.create", "session.create", params);
    }

    fn delete_session(&mut self, id: String, cx: &mut Context<Self>) {
        self.confirm_delete = None;
        self.client.call("session.delete", "session.delete", json!({ "id": id }));
        // The daemon's `session.deleted` follows and finds nothing left to do.
        let was_active = self.active_session_id.as_deref() == Some(id.as_str());
        self.on_session_deleted(id, cx);
        if !was_active {
            self.toast("Session deleted", false, cx);
        }
    }

    fn stop_turn(&mut self) {
        if let Some(sid) = &self.active_session_id {
            let mut params = json!({ "sessionId": sid });
            if let Some(sub_id) = self.active_subagent_id() {
                params["subagentId"] = json!(sub_id);
            }
            self.client.call("chat.stop", "chat.stop", params);
        }
    }

    fn current_terminal_id(&self) -> Option<String> {
        match &self.active_tab {
            Some(ActiveTab::Terminal(id)) => Some(id.clone()),
            _ => self.terminal_host.clone(),
        }
    }

    fn base_alias(alias: &str) -> &str {
        alias.split(" #").next().unwrap_or(alias)
    }

    fn mention_for(&self, alias: &str) -> (Option<&ModelInfo>, ReasoningLevel) {
        let key = alias.to_lowercase();
        if let Some((id, r)) = self.mention_overrides.get(&key) {
            let m = self.models.iter().find(|m| &m.id == id);
            return (m, m.map(|m| m.clamp_reasoning(*r)).unwrap_or(*r));
        }
        let base = Self::base_alias(alias);
        let base_key = base.to_lowercase();
        if base_key != key {
            if let Some((id, r)) = self.mention_overrides.get(&base_key) {
                let m = self.models.iter().find(|m| &m.id == id);
                return (m, m.map(|m| m.clamp_reasoning(*r)).unwrap_or(*r));
            }
        }
        let m = self.models.iter().find(|m| m.agent_alias.eq_ignore_ascii_case(base));
        (
            m,
            m.map(|m| m.clamp_reasoning(m.default_reasoning))
                .unwrap_or(ReasoningLevel::Medium),
        )
    }

    fn current_model_index(&self, alias: &str) -> Option<usize> {
        let (m, _) = self.mention_for(alias);
        let id = m?.id.clone();
        self.picker_items_for(&PickerMode::Edit { range: None, alias: alias.into() }, "", None)
            .iter()
            .position(|e| e.reasoning.is_none() && self.models[e.model_ix].id == id)
    }

    fn extract_mentions_from_input(&self, text: &str) -> Vec<Mention> {
        let aliases = unique_aliases(&self.models);
        self.mentions_for(mention_ranges(text, &aliases))
    }

    /// Only the mentions `text` starts with: they pick who answers; one
    /// further in is just named.
    fn leading_mentions_from_input(&self, text: &str) -> Vec<Mention> {
        let aliases = unique_aliases(&self.models);
        let mut out = self.pill_mentions(text);
        out.extend(self.mentions_for(leading_mention_ranges(text, &aliases)));
        out
    }

    fn mentions_for(&self, found: Vec<(Range<usize>, String)>) -> Vec<Mention> {
        let mut out: Vec<Mention> = Vec::new();
        for (_, alias) in found {
            let (model, reasoning) = self.mention_for(&alias);
            out.push(Mention {
                agent: model.map(|m| m.agent_alias.clone()).unwrap_or(alias),
                provider: model.map(|m| m.provider.clone()),
                model: model.map(|m| m.id.clone()),
                reasoning: model
                    .filter(|m| m.supports_reasoning)
                    .map(|m| m.clamp_reasoning(reasoning)),
            });
        }
        out
    }

    /// Adds pasted or dropped files to the composer at the cursor: media as
    /// attachment tokens, anything else as its path.
    fn add_incoming_files(&mut self, files: IncomingFiles, cx: &mut Context<Self>) {
        if files.is_empty() {
            return;
        }
        let mut inserted_tokens = Vec::with_capacity(files.media.len() + files.paths.len());
        for item in files.media {
            let name = next_attachment_name(&self.pending_attachments, item.kind);
            let id = format!(
                "att-{}-{}",
                self.pending_attachments.len() + 1,
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0)
            );
            let att = PendingAttachment {
                id,
                name,
                kind: item.kind,
                mime_type: item.mime_type,
                preview_path: item.preview_path,
                source_path: item.source_path,
                size_bytes: item.size_bytes,
                original_filename: item.original_filename,
            };
            inserted_tokens.push(att.token());
            self.pending_attachments.push(att);
        }
        let path_tokens = self.file_tokens_for(&files.paths, cx);
        inserted_tokens.extend(path_tokens);

        let token_names: Vec<String> = self.pending_attachments.iter().map(|a| a.name.clone()).collect();
        self.chat_input.update(cx, |input, cx| {
            input.set_media_tokens(token_names);
            let val = input.value();
            let cursor = input.cursor().min(val.len());
            let needs_leading_space = cursor > 0
                && !val[..cursor].chars().next_back().is_some_and(char::is_whitespace);
            let needs_trailing_space = cursor < val.len()
                && !val[cursor..].chars().next().is_some_and(char::is_whitespace);
            let joined = inserted_tokens.join(" ");
            let mut insertion = String::new();
            if needs_leading_space {
                insertion.push(' ');
            }
            insertion.push_str(&joined);
            if needs_trailing_space || cursor == val.len() {
                insertion.push(' ');
            }
            input.insert(&insertion, cx);
        });
        cx.notify();
    }

    fn sync_attachments_with_input(&mut self, cx: &mut Context<Self>) {
        if self.pending_attachments.is_empty() {
            return;
        }
        let text = self.chat_input.read(cx).value().to_string();
        let before = self.pending_attachments.len();
        self.pending_attachments.retain(|att| text.contains(&att.token()));
        if self.pending_attachments.len() != before {
            let token_names: Vec<String> = self.pending_attachments.iter().map(|a| a.name.clone()).collect();
            self.chat_input.update(cx, |i, _| i.set_media_tokens(token_names));
        }
    }

    fn remove_pending_attachment(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(pos) = self.pending_attachments.iter().position(|a| a.id == id) else {
            return;
        };
        let removed = self.pending_attachments.remove(pos);
        let token = removed.token();
        let token_names: Vec<String> = self.pending_attachments.iter().map(|a| a.name.clone()).collect();
        self.chat_input.update(cx, |input, cx| {
            input.set_media_tokens(token_names);
            let val = input.value().to_string();
            if let Some(idx) = val.find(&token) {
                let mut start = idx;
                let mut end = idx + token.len();
                if val[end..].starts_with(' ') {
                    end += 1;
                } else if start > 0 && val[..start].ends_with(' ') {
                    start -= 1;
                }
                input.replace_range(start..end, "", cx);
            }
        });
        cx.notify();
    }

    fn open_pending_attachment_preview(&mut self, name: &str, cx: &mut Context<Self>) {
        if let Some(att) = self.pending_attachments.iter().find(|a| a.name == name).cloned() {
            self.open_media_preview(
                att.preview_path,
                att.name,
                att.kind,
                Some(att.mime_type),
                Some(att.size_bytes),
                None,
                cx,
            );
        }
    }

    fn target_model_for_composer(&self, draft: &str) -> Option<&ModelInfo> {
        let mentions = self.leading_mentions_from_input(draft);
        let candidate = mentions
            .first()
            .cloned()
            .or_else(|| self.active_detail().and_then(|d| d.active_agents.first().cloned()));
        if let Some(m) = candidate {
            if let Some(id) = &m.model {
                if let Some(found) = self.models.iter().find(|x| {
                    x.id.eq_ignore_ascii_case(id)
                        && m.provider.as_deref().is_none_or(|p| x.provider == p)
                }) {
                    return Some(found);
                }
            }
            if let Some(found) = self.models.iter().find(|x| x.agent_alias.eq_ignore_ascii_case(&m.agent)) {
                return Some(found);
            }
        }
        crate::protocol::default_model(&self.models)
    }

    fn capable_model_label_for(&self, kind: MediaKind) -> Option<String> {
        self.models
            .iter()
            .find(|m| m.supports_media(kind))
            .map(|m| m.agent_alias.clone())
    }

    /// Sends `text` to the active conversation. Returns false (and keeps the
    /// draft) when it couldn't be sent yet.
    pub(crate) fn send_chat_message(&mut self, text: String, cx: &mut Context<Self>) -> bool {
        self.send_chat_message_with(text, None, false, cx)
    }

    /// The composer's send button: send the draft (if any) and clear it.
    /// `no_follow_up`: the agent reads it at its next turn; no turn starts for it.
    fn send_draft(&mut self, no_follow_up: bool, cx: &mut Context<Self>) {
        let text = self.chat_input.read(cx).canonical_value().trim().to_string();
        if text.is_empty() && self.pending_attachments.is_empty() {
            return;
        }
        // One of teacode's own commands as the whole message runs here.
        if self.pending_attachments.is_empty() && self.run_slash_draft(&text, cx) {
            return;
        }
        if self.send_chat_message_with(text, None, no_follow_up, cx) {
            self.chat_input.update(cx, |i, cx| i.clear(cx));
        }
    }

    /// Right-click on the send button: "Send without follow-up", growing
    /// upward from the composer's right edge.
    fn open_send_menu(&mut self, fallback: Point<Pixels>, cx: &mut Context<Self>) {
        let pos = match self.composer_bounds.get() {
            Some(b) => point(b.right() - px(1.), b.top()),
            None => fallback,
        };
        let entries = vec![icon_item(Icon::BellSlash, "Send without follow-up", None, MenuAction::SendWithoutFollowUp)];
        self.open_menu_for(MenuOwner::ComposerSend, pos, entries, cx);
    }

    pub(crate) fn send_chat_message_with_schedule(
        &mut self,
        text: String,
        schedule: Option<ScheduleTrigger>,
        cx: &mut Context<Self>,
    ) -> bool {
        self.send_chat_message_with(text, schedule, false, cx)
    }

    fn send_chat_message_with(
        &mut self,
        text: String,
        schedule: Option<ScheduleTrigger>,
        no_follow_up: bool,
        cx: &mut Context<Self>,
    ) -> bool {
        if let Some(reason) = self.blocked_by_setup(&text) {
            self.toast(reason, true, cx);
            return false;
        }
        let Some(session_id) = self.active_session_id.clone() else {
            if self.home.send_when_created.replace(no_follow_up).is_none() {
                self.create_session(cx);
            }
            return false;
        };
        // Leading pills name who answers (the daemon reads handles in the text too).
        let mut mentions = self.pill_mentions(&text);
        mentions.extend(self.extract_mentions_from_input(&text));
        let file_mentions = self.file_mentions.clone();
        let files = self.take_file_mentions(&text, cx);
        let edited = self.take_edited_sections(&session_id, cx);
        let pending = std::mem::take(&mut self.pending_attachments);
        self.chat_input.update(cx, |i, _| i.set_media_tokens(Vec::new()));

        let mut attachments_json = Vec::with_capacity(pending.len());
        for att in &pending {
            let mut obj = json!({
                "id": att.id,
                "name": att.name,
                "kind": att.kind,
                "mimeType": att.mime_type,
            });
            if let Some(orig) = &att.original_filename {
                obj["originalFilename"] = json!(orig);
            }
            if let Some(src) = &att.source_path {
                obj["path"] = json!(src.to_string_lossy().to_string());
                attachments_json.push(obj);
            } else if let Ok(bytes) = std::fs::read(&att.preview_path) {
                obj["base64"] = json!(base64_encode(&bytes));
                attachments_json.push(obj);
            }
        }

        let is_scheduled = schedule.is_some();
        let mut params = json!({ "sessionId": session_id, "text": text, "mentions": mentions });
        if let Some(trigger) = schedule {
            params["schedule"] = json!(trigger);
        } else if no_follow_up {
            params["noFollowUp"] = json!(true);
        }
        if !attachments_json.is_empty() {
            params["attachments"] = json!(attachments_json);
        }
        if !files.is_empty() {
            params["files"] = json!(files);
        }
        if !edited.is_empty() {
            params["editedFiles"] = json!(edited);
        }
        if let Some(sub_id) = self.active_subagent_id() {
            params["subagentId"] = json!(sub_id);
        }
        if let Some(cwd) = self.active_cwd.clone().filter(|c| !c.is_empty()) {
            self.cwd_history.record(&cwd);
            self.cwd_history.save();
            params["cwd"] = json!(cwd);
        } else {
            params["cwd"] = json!(null);
        }
        // A leading instance pill sends to that subagent (the daemon routes it): follow it there.
        if !is_scheduled {
            self.follow_instance_send(&text, cx);
        }
        let live_key = Self::live_key(&session_id, self.active_subagent_id());
        // Sent without follow-up, no reply is coming.
        if !is_scheduled && !no_follow_up && !self.is_active_streaming() {
            self.live_sessions.entry(live_key.clone()).or_default().awaiting_reply = true;
        }
        if !is_scheduled && self.active_subagent_id().is_none() {
            self.home_sending(&session_id, &text, pending, file_mentions);
        }
        self.client.call(format!("chat.send:{live_key}"), "chat.send", params);
        self.chat_scroll.scroll_to_bottom();
        if no_follow_up && !is_scheduled {
            self.follow_sent_until.set(Some(Instant::now() + Duration::from_secs(10)));
        }
        self.picker = None;
        self.macro_picker = None;
        self.command_picker = None;
        self.flush_pending_macros();
        self.cwd_picker = None;
        self.clear_ready_setup_focus();
        true
    }

    fn attach_files_dialog(&mut self, cx: &mut Context<Self>) {
        let rx = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Attach file".into()),
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = rx.await {
                if !paths.is_empty() {
                    let _ = this.update(cx, |this, cx| {
                        this.add_incoming_files(IncomingFiles::from_paths(&paths), cx);
                        cx.notify();
                    });
                }
            }
        })
        .detach();
    }

    fn run_link(
        &mut self,
        action: LinkAction,
        section_id: Option<String>,
        anchor: Option<Point<Pixels>>,
        cx: &mut Context<Self>,
    ) {
        let fallback = point(px(320.), px(220.));
        match action {
            LinkAction::RunScript { script_path, args } => {
                if let Some(sid) = &self.active_session_id {
                    let inline = !args.is_empty();
                    let rpc_key = if inline {
                        "action.runScript.live:0"
                    } else {
                        "action.runScript"
                    };
                    self.client.call(
                        rpc_key,
                        "action.runScript",
                        json!({
                            "sessionId": sid,
                            "scriptPath": script_path,
                            "args": args,
                            "inline": inline,
                            "recordNote": inline,
                        }),
                    );
                }
            }
            LinkAction::PromptScript { label, script_path, args_template } => {
                self.open_prompt_bubble(
                    section_id,
                    label,
                    args_template,
                    Some(script_path),
                    anchor.unwrap_or(fallback),
                    cx,
                );
                return;
            }
            LinkAction::Reply(text) => {
                self.send_chat_message(text, cx);
            }
            LinkAction::Prompt { label, template } => {
                self.open_prompt_bubble(
                    section_id,
                    label,
                    template,
                    None,
                    anchor.unwrap_or(fallback),
                    cx,
                );
                return;
            }
            LinkAction::Color { color, raw } => {
                self.open_color_bubble(
                    color,
                    anchor.unwrap_or(fallback),
                    ColorBubbleTarget::ReadOnly { original: raw },
                    cx,
                );
                return;
            }
            LinkAction::Url(url) => {
                let local_md = strip_file_url_to_path_str(&url)
                    .filter(|_| !url.contains("://") || url.starts_with("file://"))
                    .map(|raw| resolve_candidate_path(&raw, self.active_cwd.as_deref()))
                    .filter(|p| docs::is_markdown_path(p) && !crate::util::is_non_local(p) && p.is_file());
                if let Some((subagent_id, section_id)) = self.find_target_section(&url) {
                    self.jump_to_section(subagent_id, section_id, cx);
                } else if let Some(path) = local_md {
                    self.open_doc_path(path, true, cx);
                } else if let Some(path) = (!url.contains(':') && !crate::util::is_non_local_path(&url))
                    .then(|| resolve_candidate_path(&url, self.active_cwd.as_deref()))
                    .filter(|p| !crate::util::is_non_local(p) && p.is_file())
                {
                    // A bare name like `main.rs` reads as a web address, but
                    // one that names a file here opens that file.
                    self.open_mentioned_file(path, None, cx);
                } else if let Some(web) = file_chips::safe_web_url(&url) {
                    cx.open_url(&web);
                }
            }
            LinkAction::FocusTab(tab_id) => {
                self.focus_tab_by_id(&tab_id, cx);
            }
            LinkAction::OpenFile(path, lines) => self.open_mentioned_file(path, lines, cx),
            LinkAction::LinkedFile(url) => self.open_linked_file(url, section_id, cx),
            LinkAction::ModelProfile(handle) => {
                self.open_profile_for_handle(&handle, anchor.unwrap_or(fallback), false, cx);
                return;
            }
            LinkAction::Device(id) => self.open_devices_focused(&id, cx),
        }
        cx.notify();
    }

    fn find_target_section(&self, url: &str) -> Option<(Option<String>, String)> {
        let detail = self.active_detail()?;
        let candidate = normalize_link_path_for_cmp(url)?;

        // 1. Exact path match against main chat sections
        for sec in &detail.sections {
            if section_matches_candidate(sec, &candidate) {
                return Some((None, sec.id.clone()));
            }
        }
        // 2. Exact path match against subagent sections
        for sub in &detail.subagents {
            for sec in &sub.sections {
                if section_matches_candidate(sec, &candidate) {
                    return Some((Some(sub.id.clone()), sec.id.clone()));
                }
            }
        }
        // 3. Bare filename match (e.g. "response-00001.md") in active tab first, then main chat
        if !candidate.contains('/') {
            if let Some(sub_id) = self.active_subagent_id() {
                if let Some(sub) = detail.subagents.iter().find(|s| s.id == sub_id) {
                    if let Some(sec) = sub.sections.iter().find(|s| section_filename_matches(s, &candidate)) {
                        return Some((Some(sub.id.clone()), sec.id.clone()));
                    }
                }
            }
            if let Some(sec) = detail.sections.iter().find(|s| section_filename_matches(s, &candidate)) {
                return Some((None, sec.id.clone()));
            }
        }
        None
    }

    fn jump_to_section(&mut self, subagent_id: Option<String>, section_id: String, cx: &mut Context<Self>) {
        let target_tab = match subagent_id {
            Some(sub_id) => ActiveTab::Subagent(sub_id),
            None => ActiveTab::Chat,
        };
        if self.active_tab.as_ref() != Some(&target_tab) {
            self.active_tab = Some(target_tab);
        }
        // The conversation view scrolls the section's row into view once the
        // row exists (it may not yet, after switching tabs).
        *self.pending_scroll_section.borrow_mut() = Some(section_id.clone());

        self.highlight_seq = self.highlight_seq.wrapping_add(1);
        let seq = self.highlight_seq;
        self.highlighted_section = Some(section_id);
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(1600)).await;
            let _ = this.update(cx, |app, cx| {
                if app.highlight_seq == seq {
                    app.highlighted_section = None;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    // -----------------------------------------------------------------------
    // Model picker
    // -----------------------------------------------------------------------

    fn picker_items_for(&self, mode: &PickerMode, query: &str, expanded_group: Option<&str>) -> Vec<PickerEntry> {
        let expand_variants = matches!(mode, PickerMode::Insert { .. }) && !query.trim().is_empty();
        let mut items = search_picker_entries(&self.models, query, expand_variants);
        if matches!(mode, PickerMode::Insert { .. }) && query.trim().is_empty() {
            // Listed under one heading per device: this one first, then linked
            // devices in the order their models first appear.
            let mut devices: Vec<Option<&str>> = vec![None];
            for e in &items {
                let dev = self.models[e.model_ix].device.as_ref().map(|d| d.id.as_str());
                if !devices.contains(&dev) {
                    devices.push(dev);
                }
            }
            items.sort_by_key(|e| {
                let dev = self.models[e.model_ix].device.as_ref().map(|d| d.id.as_str());
                devices.iter().position(|d| *d == dev).unwrap_or(usize::MAX)
            });
        }
        if matches!(mode, PickerMode::Insert { .. }) {
            // One row per vendor agent per device; its models open beneath it.
            items = group_agent_entries(&self.models, items, expanded_group, !query.trim().is_empty());
        }
        match mode {
            PickerMode::Edit { alias, .. } => {
                // Same-alias models first so swapping variants is one keystroke away.
                items.sort_by_key(|e| !self.models[e.model_ix].agent_alias.eq_ignore_ascii_case(alias));
            }
            PickerMode::LicensingPref => {
                items.retain(|e| {
                    let m = &self.models[e.model_ix];
                    !m.placeholder
                        && m.role.as_deref() != Some("researcher")
                        && m.role.as_deref() != Some("licensing")
                });
            }
            PickerMode::Insert { .. } => {}
        }
        items
    }

    fn picker_items(&self) -> Vec<PickerEntry> {
        match &self.picker {
            Some(p) => self.picker_items_for(&p.mode, &p.query, p.expanded_group.as_deref()),
            None => Vec::new(),
        }
    }

    /// Opens or closes the agent group of `model_ix` in the model picker and
    /// keeps the highlight on the group's row.
    fn set_picker_group(&mut self, model_ix: usize, open: bool) {
        let Some(key) = self.models.get(model_ix).and_then(agent_group_key) else { return };
        let Some(p) = self.picker.as_mut() else { return };
        p.expanded_group = open.then(|| key.clone());
        let items = self.picker_items();
        if let Some(pos) = items.iter().position(|e| {
            matches!(e.kind, PickerRowKind::Group { .. }) && agent_group_key(&self.models[e.model_ix]).as_deref() == Some(key.as_str())
        }) {
            if let Some(p) = self.picker.as_mut() {
                p.highlighted = pos;
                // A search can open the only group by itself; closing it stays closed.
                if !open && items.get(pos).is_some_and(|e| matches!(e.kind, PickerRowKind::Group { expanded: true, .. })) {
                    p.expanded_group = Some(String::new());
                }
            }
        }
    }

    fn picker_file_items(&self, cx: &App) -> Vec<FileHit> {
        match &self.picker {
            Some(p) => self.picker_files(&p.mode, &p.query, cx),
            None => Vec::new(),
        }
    }

    fn apply_macros_update(&mut self, macros: Vec<MacroInfo>, cx: &mut Context<Self>) {
        let names = Self::all_macro_names(&macros);
        self.chat_input.update(cx, |i, _| i.set_macro_names(names));
        if self.macro_picker.is_some() {
            // Preserve the current visual order while the picker is open so toggling
            // a skill does not shift rows under the user's cursor; defer re-ordering
            // until the menu closes.
            let mut by_id: HashMap<String, MacroInfo> =
                macros.iter().cloned().map(|m| (m.id.clone(), m)).collect();
            let mut next = Vec::with_capacity(macros.len());
            for existing in &self.macros {
                if let Some(updated) = by_id.remove(&existing.id) {
                    next.push(updated);
                }
            }
            for m in &macros {
                if let Some(added) = by_id.remove(&m.id) {
                    next.push(added);
                }
            }
            self.macros = next;
            self.pending_macros = Some(macros);
        } else {
            self.macros = macros;
            self.pending_macros = None;
        }
    }

    fn flush_pending_macros(&mut self) {
        if let Some(pending) = self.pending_macros.take() {
            self.macros = pending;
        }
    }

    fn refresh_macros(&self) {
        let mut params = serde_json::Map::new();
        // A peer session's id (`@<device>/<id>`) lists what that device offers it.
        if let Some(sid) = &self.active_session_id {
            params.insert("sessionId".into(), json!(sid));
        }
        if let Some(cwd) = &self.active_cwd {
            params.insert("cwd".into(), json!(cwd));
        }
        self.client.call("macros.list", "macros.list", serde_json::Value::Object(params));
    }

    fn toggle_skill_enabled(&mut self, skill_id: &str, enabled: bool, cx: &mut Context<Self>) {
        if let Some(m) = self.macros.iter_mut().find(|m| m.id == skill_id) {
            m.enabled = Some(enabled);
        }
        let mut params = serde_json::Map::new();
        params.insert("skillId".into(), json!(skill_id));
        params.insert("enabled".into(), json!(enabled));
        if let Some(sid) = &self.active_session_id {
            params.insert("sessionId".into(), json!(sid));
        }
        if let Some(cwd) = &self.active_cwd {
            params.insert("cwd".into(), json!(cwd));
        }
        self.client.call(
            "skills.setEnabled",
            "skills.setEnabled",
            serde_json::Value::Object(params),
        );
        cx.notify();
    }

    fn is_synthetic_model(m: &ModelInfo) -> bool {
        matches!(m.role.as_deref(), Some("researcher") | Some("licensing"))
    }

    fn resolved_licensing_target(&self) -> (Option<&ModelInfo>, ReasoningLevel) {
        let concrete: Vec<&ModelInfo> = self
            .models
            .iter()
            .filter(|m| !m.placeholder && !Self::is_synthetic_model(m))
            .collect();
        let desired = self
            .licensing_pref
            .as_ref()
            .and_then(|p| p.reasoning)
            .unwrap_or(ReasoningLevel::Low);

        let chosen = self
            .licensing_pref
            .as_ref()
            .and_then(|pref| {
                concrete.iter().copied().find(|m| {
                    m.id.eq_ignore_ascii_case(&pref.model)
                        && pref
                            .provider
                            .as_deref()
                            .is_none_or(|p| m.provider.eq_ignore_ascii_case(p))
                })
            })
            .or_else(|| {
                concrete
                    .iter()
                    .copied()
                    .find(|m| m.transport == "agy-acp" && m.id.eq_ignore_ascii_case("gemini-4-hydrogen-low"))
            })
            .or_else(|| {
                concrete
                    .iter()
                    .copied()
                    .find(|m| m.transport == "agy-acp" && m.id.to_ascii_lowercase().starts_with("gemini-4-hydrogen"))
            })
            .or_else(|| {
                concrete
                    .iter()
                    .copied()
                    .find(|m| m.id.to_ascii_lowercase().contains("gemini") || m.agent_alias.eq_ignore_ascii_case("gemini"))
            })
            .or_else(|| {
                concrete
                    .iter()
                    .copied()
                    .find(|m| !m.id.to_ascii_lowercase().contains("claude") && !m.provider.eq_ignore_ascii_case("anthropic"))
            })
            .or_else(|| concrete.first().copied());

        let reasoning = chosen.map(|m| m.clamp_reasoning(desired)).unwrap_or(desired);
        (chosen, reasoning)
    }

    fn save_licensing_pref(&mut self, pref: Option<LicensingPreference>, cx: &mut Context<Self>) {
        self.licensing_pref = pref.clone();
        let payload = match pref {
            Some(p) => json!({
                "provider": p.provider,
                "model": p.model,
                "reasoning": p.reasoning,
            }),
            None => json!({ "model": serde_json::Value::Null }),
        };
        self.client.call("licensing.set", "licensing.set", payload);
        cx.notify();
    }

    fn open_licensing_pref_picker(&mut self, anchor: Point<Pixels>, cx: &mut Context<Self>) {
        let (current, _) = self.resolved_licensing_target();
        let cur_id = current.map(|m| m.id.clone());
        let cur_provider = current.map(|m| m.provider.clone());
        let highlighted = self
            .picker_items_for(&PickerMode::LicensingPref, "", None)
            .iter()
            .position(|e| {
                let m = &self.models[e.model_ix];
                cur_id.as_deref() == Some(m.id.as_str())
                    && cur_provider.as_deref() == Some(m.provider.as_str())
            })
            .unwrap_or(0);
        self.picker = Some(ModelPicker {
            opened_at: Instant::now(),
            mode: PickerMode::LicensingPref,
            query: String::new(),
            highlighted,
            anchor,
            expanded_group: None,
        });
        cx.notify();
    }

    fn draft_has_licensing_macro(&self, text: &str) -> bool {
        let names = Self::all_macro_names(&self.macros);
        macro_ranges(text, &names)
            .into_iter()
            .any(|(_, name)| name.eq_ignore_ascii_case("licensing") || name.eq_ignore_ascii_case("license"))
    }

    fn all_macro_names(macros: &[MacroInfo]) -> Vec<String> {
        let mut names = Vec::new();
        for m in macros {
            names.push(m.name.clone());
            for a in &m.aliases {
                names.push(a.clone());
            }
        }
        names
    }

    fn macro_picker_items_for(&self, query: &str) -> Vec<MacroInfo> {
        let q = query.trim().to_lowercase();
        if q.is_empty() {
            return self.macros.clone();
        }
        self.macros
            .iter()
            .filter(|m| {
                m.name.to_lowercase().contains(&q)
                    || m.aliases.iter().any(|a| a.to_lowercase().contains(&q))
                    || m.description.to_lowercase().contains(&q)
            })
            .cloned()
            .collect()
    }

    fn macro_picker_items(&self) -> Vec<MacroInfo> {
        match &self.macro_picker {
            Some(p) => self.macro_picker_items_for(&p.query),
            None => Vec::new(),
        }
    }

    fn dismiss_macro_picker(&mut self) {
        if let Some(p) = &self.macro_picker {
            self.macro_picker_dismissed_at = Some(p.range.start);
        }
        self.macro_picker = None;
        self.flush_pending_macros();
    }

    fn choose_macro(&mut self, macro_info: &MacroInfo, window: &mut Window, cx: &mut Context<Self>) {
        self.choose_macro_with(macro_info, false, window, cx);
    }

    /// `keep_open` (a shift-click): insert it and leave the `$` picker open for another.
    fn choose_macro_with(&mut self, macro_info: &MacroInfo, keep_open: bool, window: &mut Window, cx: &mut Context<Self>) {
        if keep_open {
            if let Some(range) = self.macro_picker.as_ref().map(|p| p.range.clone()) {
                let token = format!("${} $", macro_info.name);
                let at = range.start + token.len() - 1;
                self.chat_input.update(cx, |i, cx| i.replace_range(range, &token, cx));
                self.composer_x.sticky_at = Some(at);
                if let Some(p) = self.macro_picker.as_mut() {
                    p.range = at..at + 1;
                    p.query.clear();
                }
                cx.notify();
                return;
            }
        }
        let Some(picker) = self.macro_picker.take() else { return };
        self.macro_picker_dismissed_at = None;
        self.flush_pending_macros();
        let token = format!("${} ", macro_info.name);
        self.chat_input.update(cx, |i, cx| i.replace_range(picker.range, &token, cx));
        self.focus_composer(window, cx);
        cx.notify();
    }

    fn sync_picker_with_input(&mut self, cx: &mut Context<Self>) {
        let input = self.chat_input.read(cx);
        let active_slash = active_slash_query(input.value(), input.cursor())
            .filter(|(_, q)| !self.command_picker_items_for(q).is_empty());

        match active_slash {
            Some((range, query)) if self.command_picker_dismissed_at != Some(range.start) => {
                let anchor = input
                    .point_for_index(range.start)
                    .or(self.command_picker.as_ref().map(|p| p.anchor))
                    .unwrap_or(point(px(280.), px(780.)));
                let keep = self
                    .command_picker
                    .as_ref()
                    .filter(|p| p.query == query)
                    .map(|p| p.highlighted);
                let opened_at = self
                    .command_picker
                    .as_ref()
                    .filter(|p| p.range.start == range.start)
                    .map(|p| p.opened_at)
                    .unwrap_or_else(Instant::now);
                self.command_picker = Some(CommandPicker {
                    opened_at,
                    range,
                    query,
                    highlighted: keep.unwrap_or(0),
                    anchor,
                });
                self.picker = None;
                self.macro_picker = None;
                return;
            }
            Some(_) => {}
            None => {
                self.command_picker_dismissed_at = None;
                self.command_picker = None;
            }
        }

        let active_at_start = match &self.picker {
            Some(ModelPicker { mode: PickerMode::Insert { range }, .. }) => Some(range.start),
            _ => None,
        };
        // A pill's own `@` never starts a query.
        let active_mention = active_mention_query_for_models(
            input.value(),
            input.cursor(),
            &self.models,
            active_at_start,
        )
        .filter(|(r, _)| !input.pills().iter().any(|p| r.start >= p.start && r.start < p.end));
        let active_macro = active_macro_query(input.value(), input.cursor())
            .filter(|(_, q)| !self.macro_picker_items_for(q).is_empty());

        // If both `@` and `$` triggers are somehow active, whichever starts closer to the cursor wins.
        let (use_mention, use_macro) = match (&active_mention, &active_macro) {
            (Some((mr, _)), Some((cr, _))) => {
                if cr.start > mr.start {
                    (None, active_macro)
                } else {
                    (active_mention, None)
                }
            }
            _ => (active_mention, active_macro),
        };

        match use_mention {
            Some((range, query)) if self.picker_dismissed_at != Some(range.start) => {
                let anchor = input
                    .point_for_index(range.start)
                    .or(self.picker.as_ref().map(|p| p.anchor))
                    .unwrap_or(point(px(280.), px(780.)));
                let keep = self.picker.as_ref().filter(|p| p.query == query).map(|p| p.highlighted);
                // A group opened by hand stays open while the query is unchanged.
                let expanded_group = self.picker.as_ref().filter(|p| p.query == query).and_then(|p| p.expanded_group.clone());
                let opened_at = self
                    .picker
                    .as_ref()
                    .filter(|p| matches!(&p.mode, PickerMode::Insert { range: r } if r.start == range.start))
                    .map(|p| p.opened_at)
                    .unwrap_or_else(Instant::now);
                self.picker = Some(ModelPicker {
                    opened_at,
                    mode: PickerMode::Insert { range },
                    query,
                    highlighted: keep.unwrap_or(0),
                    anchor,
                    expanded_group,
                });
                self.ensure_device_list();
            }
            Some(_) => {}
            None => {
                self.picker_dismissed_at = None;
                if matches!(self.picker.as_ref().map(|p| &p.mode), Some(PickerMode::Insert { .. })) {
                    self.picker = None;
                }
            }
        }

        match use_macro {
            Some((range, query)) if self.macro_picker_dismissed_at != Some(range.start) => {
                let anchor = input
                    .point_for_index(range.start)
                    .or(self.macro_picker.as_ref().map(|p| p.anchor))
                    .unwrap_or(point(px(280.), px(780.)));
                let keep = self.macro_picker.as_ref().filter(|p| p.query == query).map(|p| p.highlighted);
                let opened_at = self
                    .macro_picker
                    .as_ref()
                    .filter(|p| p.range.start == range.start)
                    .map(|p| p.opened_at)
                    .unwrap_or_else(Instant::now);
                self.macro_picker = Some(MacroPicker {
                    opened_at,
                    range,
                    query,
                    highlighted: keep.unwrap_or(0),
                    anchor,
                });
            }
            Some(_) => {}
            None => {
                self.macro_picker_dismissed_at = None;
                self.macro_picker = None;
                self.flush_pending_macros();
            }
        }
        if matches!(self.picker.as_ref().map(|p| &p.mode), Some(PickerMode::Insert { .. })) {
            self.refresh_file_index(cx);
        }
    }

    fn dismiss_picker(&mut self) {
        if let Some(ModelPicker { mode: PickerMode::Insert { range }, .. }) = &self.picker {
            // A shift-click's lone `@` goes with the picker (see release_sticky_at).
            if self.composer_x.sticky_at != Some(range.start) {
                self.picker_dismissed_at = Some(range.start);
            }
        }
        self.picker = None;
    }

    fn choose_model(&mut self, entry: PickerEntry, window: &mut Window, cx: &mut Context<Self>) {
        self.choose_model_with(entry, false, window, cx);
    }

    /// `keep_open` (a shift-click): add the model as another pill (or take its
    /// pill back out) and leave the `@` picker open.
    fn choose_model_with(&mut self, entry: PickerEntry, keep_open: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(model) = self.models.get(entry.model_ix).cloned() else { return };
        let is_remote_session = model.device.is_some() && model.runs_on.as_deref() == Some("remote-session");
        if let Some(ModelPicker { mode: PickerMode::Insert { range }, .. }) = self.picker.clone().filter(|_| !is_remote_session) {
            self.pick_model_pill(entry, range, keep_open, cx);
            if !keep_open {
                self.picker = None;
                self.focus_composer(window, cx);
            }
            cx.notify();
            return;
        }
        let Some(picker) = self.picker.take() else { return };

        // A vendor agent on a linked device runs there, in a session on that
        // device: never a mention here. Offer "Run on" with the device picked.
        if let Some(device) = model.device.as_ref().filter(|_| model.runs_on.as_deref() == Some("remote-session")) {
            if let PickerMode::Insert { range } = picker.mode {
                self.chat_input.update(cx, |i, cx| i.replace_range(range, "", cx));
            }
            self.open_run_on_picker(Some(device.id.clone()), window, cx);
            return;
        }

        match picker.mode {
            PickerMode::Insert { range } => {
                let text = self.chat_input.read(cx).value().to_string();
                let aliases = unique_aliases(&self.models);
                let existing_count = mention_ranges(&text, &aliases)
                    .into_iter()
                    .filter(|(r, a)| {
                        !(r.start < range.end && range.start < r.end)
                            && Self::base_alias(a).eq_ignore_ascii_case(&model.agent_alias)
                    })
                    .count();
                let label = if existing_count == 0 {
                    model.agent_alias.clone()
                } else {
                    format!("{} #{}", model.agent_alias, existing_count + 1)
                };
                let key = label.to_lowercase();
                let reasoning = model.clamp_reasoning(
                    entry.reasoning.unwrap_or_else(|| {
                        self.mention_overrides
                            .get(&key)
                            .filter(|(id, _)| *id == model.id)
                            .map(|(_, r)| *r)
                            .unwrap_or(model.default_reasoning)
                    }),
                );
                self.mention_overrides.insert(key, (model.id.clone(), reasoning));
                let token = format!("@{} ", label);
                self.chat_input.update(cx, |i, cx| i.replace_range(range, &token, cx));
            }
            PickerMode::Edit { range, alias } => {
                let base = Self::base_alias(&alias);
                let suffix = alias.strip_prefix(base).unwrap_or("");
                let new_label = if base.eq_ignore_ascii_case(&model.agent_alias) {
                    alias.clone()
                } else {
                    format!("{}{}", model.agent_alias, suffix)
                };
                let key = new_label.to_lowercase();
                let reasoning = model.clamp_reasoning(
                    entry.reasoning.unwrap_or_else(|| {
                        self.mention_overrides
                            .get(&key)
                            .filter(|(id, _)| *id == model.id)
                            .map(|(_, r)| *r)
                            .unwrap_or(model.default_reasoning)
                    }),
                );
                self.mention_overrides.insert(key, (model.id.clone(), reasoning));
                if let Some(r) = range {
                    if !new_label.eq_ignore_ascii_case(&alias) {
                        let token = format!("@{}", new_label);
                        self.chat_input.update(cx, |i, cx| i.replace_range(r, &token, cx));
                    }
                }
            }
            PickerMode::LicensingPref => {
                let current_reasoning = self
                    .licensing_pref
                    .as_ref()
                    .and_then(|p| p.reasoning)
                    .unwrap_or(ReasoningLevel::Low);
                let reasoning = model.clamp_reasoning(entry.reasoning.unwrap_or(current_reasoning));
                self.save_licensing_pref(
                    Some(LicensingPreference {
                        provider: Some(model.provider.clone()),
                        model: model.id.clone(),
                        reasoning: Some(reasoning),
                    }),
                    cx,
                );
            }
        }
        self.picker = None;
        self.focus_composer(window, cx);
        cx.notify();
    }

    fn set_reasoning(&mut self, alias: &str, level: ReasoningLevel) {
        let (m, _) = self.mention_for(alias);
        let clamped = m.map(|m| m.clamp_reasoning(level)).unwrap_or(level);
        let id = m.map(|m| m.id.clone()).unwrap_or_else(|| alias.to_string());
        self.mention_overrides.insert(alias.to_lowercase(), (id, clamped));
    }

    fn open_mention_editor(&mut self, alias: String, anchor: Point<Pixels>, cx: &mut Context<Self>) {
        if Self::base_alias(&alias).eq_ignore_ascii_case("licensing") {
            self.open_licensing_pref_picker(anchor, cx);
            return;
        }
        let text = self.chat_input.read(cx).value().to_string();
        let aliases = unique_aliases(&self.models);
        let range = mention_ranges(&text, &aliases)
            .into_iter()
            .find(|(_, a)| a.eq_ignore_ascii_case(&alias))
            .map(|(r, _)| r);
        self.picker = Some(ModelPicker {
            opened_at: Instant::now(),
            highlighted: self.current_model_index(&alias).unwrap_or(0),
            mode: PickerMode::Edit { range, alias },
            query: String::new(),
            anchor,
            expanded_group: None,
        });
        cx.notify();
    }

    /// The `@` button: insert an `@` at the caret, which opens the picker.
    fn begin_mention(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.focus_composer(window, cx);
        self.picker_dismissed_at = None;
        let needs_space = {
            let i = self.chat_input.read(cx);
            i.value()[..i.cursor()].chars().next_back().is_some_and(|c| !c.is_whitespace())
        };
        self.chat_input.update(cx, |i, cx| i.insert(if needs_space { " @" } else { "@" }, cx));
    }

    // -----------------------------------------------------------------------
    // Working directory picker
    // -----------------------------------------------------------------------

    fn sync_cwd_from_session(&mut self, cwd: Option<&str>, pending: Option<&str>, cx: &mut Context<Self>) {
        let next = session_folder(cwd).map(str::to_string);
        if let Some(ref p) = next {
            self.cwd_history.record(p);
        }
        self.active_cwd = next.clone();
        // Only while the session has no folder yet.
        self.pending_cwd = if next.is_none() && cwd.map(str::trim) != Some("~") {
            pending.map(str::trim).filter(|p| !p.is_empty()).map(str::to_string)
        } else {
            None
        };
        self.refresh_git_status(false);
        if self.cwd_picker.is_none() {
            let val = next.as_deref().unwrap_or("");
            if self.cwd_input.read(cx).value() != val {
                self.cwd_input.update(cx, |i, cx| i.set_value(val, cx));
            }
        }
    }

    fn apply_cwd(&mut self, raw: Option<String>, cx: &mut Context<Self>) {
        let next = raw
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != "~");
        self.active_cwd = next.clone();
        // A folder picked, or home chosen: either way the default folder isn't coming.
        self.pending_cwd = None;
        let val = next.as_deref().unwrap_or("");
        self.cwd_input.update(cx, |i, cx| i.set_value(val, cx));
        if let Some(ref p) = next {
            self.cwd_history.record(p);
            self.cwd_history.save();
        }
        if let Some(sid) = self.active_session_id.clone() {
            // The daemon keeps "home" as `~`, apart from a session that has no folder yet.
            let kept = Some(next.clone().unwrap_or_else(|| "~".to_string()));
            if let Some(detail) = details_mut!(self).get_mut(&sid) {
                detail.cwd = kept.clone();
                detail.pending_cwd = None;
                detail.cwd_auto = false;
            }
            if let Some(summary) = self.sessions.iter_mut().find(|s| s.id == sid) {
                summary.cwd = kept;
                summary.pending_cwd = None;
                summary.cwd_auto = false;
            }
            self.client.call(
                "session.setCwd",
                "session.setCwd",
                json!({ "sessionId": sid, "cwd": next }),
            );
        }
        self.refresh_macros();
        self.refresh_git_status(false);
        self.cwd_picker = None;
        cx.notify();
    }

    fn open_cwd_picker(&mut self, anchor: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        self.picker = None;
        self.context_menu = None;
        let current = self.active_cwd.as_deref().unwrap_or("");
        self.cwd_input.update(cx, |i, cx| i.set_value(current, cx));
        self.git_picker = None;
        self.cwd_picker = Some(CwdPicker { opened_at: Instant::now(), anchor, highlighted: 0 });
        let h = self.cwd_input.read(cx).focus_handle.clone();
        h.focus(window, cx);
        cx.notify();
    }

    fn browse_cwd_folder(&mut self, cx: &mut Context<Self>) {
        let rx = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Select working directory".into()),
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = rx.await {
                if let Some(path) = paths.into_iter().next() {
                    let chosen = path.to_string_lossy().to_string();
                    let _ = this.update(cx, |app, cx| {
                        app.apply_cwd(Some(chosen), cx);
                    });
                }
            }
        })
        .detach();
    }

    fn remove_cwd_suggestion(&mut self, path: String, cx: &mut Context<Self>) {
        self.cwd_history.remove(&path);
        self.cwd_history.save();
        if let Some(p) = &mut self.cwd_picker {
            p.highlighted = 0;
        }
        cx.notify();
    }

    fn cwd_picker_entries(&self, cx: &Context<Self>) -> Vec<CwdSuggestionItem> {
        let query = self.cwd_input.read(cx).value().trim().to_string();
        let session_cwds: Vec<String> = self
            .sessions
            .iter()
            .filter_map(|s| s.folder().map(String::from))
            .collect();

        let recent = self.cwd_history.suggestions(&session_cwds, &query);
        let mut seen: Vec<String> = Vec::new();
        let mut out: Vec<CwdSuggestionItem> = Vec::new();

        for path in recent {
            seen.push(normalize_cwd_key(&path));
            out.push(CwdSuggestionItem { path, is_recent: true });
        }

        for path in complete_directories(&query, 12) {
            let key = normalize_cwd_key(&path);
            if !seen.iter().any(|s| s == &key) {
                seen.push(key);
                out.push(CwdSuggestionItem { path, is_recent: false });
            }
        }
        out
    }

    // -----------------------------------------------------------------------
    // Context menus
    // -----------------------------------------------------------------------

    /// Bottom edge for a surface the composer opens: a small gap above the
    /// composer (or above `y`, when `y` is higher), never over its border.
    pub(crate) fn above_composer(&self, y: Pixels) -> Pixels {
        let top = self.composer_bounds.get().map(|b| b.top()).unwrap_or(y);
        y.min(top) - px(scale::FLOAT_GAP)
    }

    /// Where a surface the composer opens goes: above it when there is room for `want` px, else
    /// on the side with more (on the home view the composer stands mid-page). `over` is its bottom
    /// edge when it opens upward, as [`Self::above_composer`] gives it.
    pub(crate) fn composer_float(&self, x: Pixels, over: Pixels, want: f32) -> ComposerFloat {
        const EDGE: f32 = 8.0;
        // Opened as the home page glided back to its top: the composer has moved down since.
        let top = self.composer_bounds.get().filter(|_| self.home.on()).map(|b| b.top() - px(scale::FLOAT_GAP));
        let over = top.map_or(over, |top| over.max(top));
        let above = f32::from(over) - TITLE_BAR_H - EDGE;
        let under = self.composer_bounds.get().map(|b| b.bottom() + px(scale::FLOAT_GAP));
        let below = under.map_or(0.0, |y| self.viewport_h.get() - f32::from(y) - EDGE);
        match under {
            Some(y) if above < want && below > above => ComposerFloat { at: point(x, y), below: true, room: below },
            _ => ComposerFloat { at: point(x, over), below: false, room: above },
        }
    }

    fn open_menu(&mut self, position: Point<Pixels>, entries: Vec<MenuEntry>, input: Option<Entity<TextInput>>, cx: &mut Context<Self>) {
        self.picker = None;
        self.context_menu = Some(ContextMenu { opened_at: Instant::now(), position, entries, highlighted: None, input, owner: None });
        cx.notify();
    }

    fn open_menu_for(&mut self, owner: MenuOwner, position: Point<Pixels>, entries: Vec<MenuEntry>, cx: &mut Context<Self>) {
        self.picker = None;
        self.context_menu = Some(ContextMenu { opened_at: Instant::now(), position, entries, highlighted: None, input: None, owner: Some(owner) });
        cx.notify();
    }

    fn open_new_tab_menu(&mut self, position: Point<Pixels>, cx: &mut Context<Self>) {
        self.picker = None;
        let entries = vec![
            icon_item(Icon::ChatCircle, "Chat", Some("Ctrl+N"), MenuAction::NewSession),
            icon_item(Icon::Globe, "Browser", None, MenuAction::NewBrowserTab),
            icon_item(Icon::Terminal, "Terminal", None, MenuAction::NewTerminalTab),
            icon_item(Icon::FilePlus, "Note", Some("Ctrl+Shift+N"), MenuAction::NewNote),
            icon_item(Icon::FileText, "Open file…", Some("Ctrl+O"), MenuAction::OpenFile),
        ];
        self.context_menu = Some(ContextMenu {
            opened_at: Instant::now(),
            position,
            entries,
            highlighted: None,
            input: None,
            owner: Some(MenuOwner::NewTab),
        });
        cx.notify();
    }

    fn open_new_terminal_tab(&mut self, cx: &mut Context<Self>) {
        if let Some(sid) = &self.active_session_id {
            let mut params = json!({ "sessionId": sid });
            if let Some(cwd) = self.active_cwd.as_deref().filter(|c| !c.is_empty()) {
                params["cwd"] = json!(cwd);
            }
            self.client.call("terminal.open.tab", "terminal.open", params);
        } else {
            self.toast("Open a session first", false, cx);
        }
    }

    fn open_input_menu(&mut self, input: Entity<TextInput>, position: Point<Pixels>, cx: &mut Context<Self>) {
        if let Some(id) = input.update(cx, |i, _| i.take_context_pill()).and_then(|h| crate::mentions::parse_device_handle(&h)) {
            self.open_device_menu(&id, position, cx);
            return;
        }
        let (has_sel, empty) = {
            let i = input.read(cx);
            (i.has_selection(), i.value().is_empty())
        };
        let is_chat = input == self.chat_input;
        let mut entries = vec![
            item("Undo", Some("Ctrl+Z"), MenuAction::InputUndo),
            item("Redo", Some("Ctrl+Y"), MenuAction::InputRedo),
            MenuEntry::Separator,
            disabled_if(item("Cut", Some("Ctrl+X"), MenuAction::InputCut), !has_sel),
            disabled_if(item("Copy", Some("Ctrl+C"), MenuAction::InputCopy), !has_sel),
            item("Paste", Some("Ctrl+V"), MenuAction::InputPaste),
            MenuEntry::Separator,
            disabled_if(item("Select All", Some("Ctrl+A"), MenuAction::InputSelectAll), empty),
        ];
        if is_chat {
            entries.push(MenuEntry::Separator);
            entries.push(item("Mention a model…", Some("@"), MenuAction::InsertMention));
        }
        self.open_menu(position, entries, Some(input), cx);
    }

    fn open_text_menu(&mut self, position: Point<Pixels>, section: Option<&ChatSection>, copy_label: &'static str, copy_text: String, cx: &mut Context<Self>) {
        let has_sel = self.selection.borrow().has_selection();
        let hit = self.selection.borrow_mut().context_hit.take();
        // Right-clicking a file/path chip shows only the chip's own actions
        // (plus Copy if text is selected), avoiding duplicate Copy path / Open in tab rows.
        if let Some(h) = &hit {
            if let (Some(_), Some(link)) = (h.link, self.link_at_hit(h)) {
                match &link {
                    LinkAction::LinkedFile(url) => {
                        let mut entries = self.linked_file_menu(&link, url, section.map(|s| s.id.as_str()));
                        if has_sel {
                            entries.push(MenuEntry::Separator);
                            entries.push(item("Copy selection", Some("Ctrl+C"), MenuAction::CopySelection));
                        }
                        self.open_menu(position, entries, None, cx);
                        return;
                    }
                    LinkAction::OpenFile(p, _) => {
                        let mut entries = vec![
                            item("Open file", None, MenuAction::Link(link.clone())),
                            item("Copy path", None, MenuAction::CopyText(p.to_string_lossy().into_owned(), "path")),
                            item("Reveal in file explorer", None, MenuAction::RevealInFolder(p.clone())),
                        ];
                        if has_sel {
                            entries.push(MenuEntry::Separator);
                            entries.push(item("Copy selection", Some("Ctrl+C"), MenuAction::CopySelection));
                        }
                        self.open_menu(position, entries, None, cx);
                        return;
                    }
                    _ => {}
                }
            }
        }
        let mut entries = vec![
            disabled_if(item("Copy", Some("Ctrl+C"), MenuAction::CopySelection), !has_sel),
            item("Select All", Some("Ctrl+A"), MenuAction::SelectAllChat),
        ];
        if has_sel {
            entries.push(item("Quote in reply", None, MenuAction::QuoteSelection));
        }
        // Link-specific actions for the span under the pointer.
        if let Some(h) = &hit {
            if let (Some(_), Some(link)) = (h.link, self.link_at_hit(h)) {
                entries.push(MenuEntry::Separator);
                match &link {
                    LinkAction::Url(u) => {
                        entries.push(item("Open link", None, MenuAction::Link(link.clone())));
                        entries.push(item("Copy link address", None, MenuAction::CopyText(u.clone(), "link")));
                    }
                    LinkAction::RunScript { script_path, .. } => {
                        entries.push(item("Run script", None, MenuAction::Link(link.clone())));
                        entries.push(item("Copy script path", None, MenuAction::CopyText(script_path.clone(), "path")));
                    }
                    LinkAction::PromptScript { script_path, args_template, .. } => {
                        entries.push(item("Configure & run…", None, MenuAction::Link(link.clone())));
                        entries.push(item("Copy command", None, MenuAction::CopyText(format!("{script_path} {}", default_text(args_template)), "command")));
                    }
                    LinkAction::Reply(t) => {
                        entries.push(item("Send this reply", None, MenuAction::Link(link.clone())));
                        entries.push(item("Copy reply text", None, MenuAction::CopyText(t.clone(), "reply")));
                    }
                    LinkAction::Prompt { template, .. } => {
                        entries.push(item("Customise & stage…", None, MenuAction::Link(link.clone())));
                        entries.push(item("Copy prompt", None, MenuAction::CopyText(default_text(template), "prompt")));
                    }
                    LinkAction::Color { raw, .. } => {
                        entries.push(item("Open colour picker", None, MenuAction::Link(link.clone())));
                        entries.push(item("Copy colour", None, MenuAction::CopyText(raw.clone(), "colour")));
                    }
                    LinkAction::FocusTab(tid) => {
                        entries.push(item("Focus tab", None, MenuAction::Link(link.clone())));
                        entries.push(item("Copy Tab ID", None, MenuAction::CopyText(tid.clone(), "Tab ID")));
                    }
                    LinkAction::OpenFile(_, _) | LinkAction::LinkedFile(_) => {}
                    LinkAction::ModelProfile(handle) => {
                        entries.push(item("Show model", None, MenuAction::Link(link.clone())));
                        entries.push(item("Copy handle", None, MenuAction::CopyText(handle.clone(), "handle")));
                    }
                    LinkAction::Device(_) => {}
                }
            }
        }
        entries.push(MenuEntry::Separator);
        entries.push(item(format!("Copy {copy_label}"), None, MenuAction::CopyText(copy_text, copy_label)));
        // A reply kept only in the log (or still streaming) has no file yet.
        if let Some(sec) = section.filter(|s| !s.path.is_empty()) {
            entries.push(item("Copy file path", None, MenuAction::CopyText(sec.display_path.clone(), "path")));
            let pinned = self.section_doc(&sec.display_path).is_some();
            entries.push(if pinned {
                item("Close section tab", None, MenuAction::Unpin(sec.display_path.clone()))
            } else {
                item("Open in tab", None, MenuAction::Pin(sec.display_path.clone()))
            });
        }
        self.open_menu(position, entries, None, cx);
    }

    /// Re-derives the link under a right-click from the block's text.
    fn link_at_hit(&self, hit: &crate::selection::ContextHit) -> Option<LinkAction> {
        let link_ix = hit.link?;
        let key = hit.key.to_string();
        let sec_id = key.split(":b").next()?.trim_start_matches("pop:").trim_start_matches("sec:");
        let sections = &self.active_detail()?.sections;
        let content = sections.iter().find(|s| s.id == sec_id).map(|s| s.content.clone()).or_else(|| {
            self.active_streaming_sections().iter().find(|s| s.0 == sec_id).map(|s| s.2.clone())
        })?;
        let text = self.selection.borrow().block_text(&key)?;
        // Flattened as drawn: a path chip's label depends on what the disk says.
        let (cwd, section_path) = self.link_base(Some(sec_id));
        let session = self.active_session_id.as_deref();
        let look = |t: &file_chips::FileTarget| Some(file_chips::look_up_session_file(session, &t.path, cwd.as_deref(), section_path.as_deref()));
        // Find the block whose flattened text matches, then index its links.
        for block in parse_markdown(&content, false) {
            for spans in block.span_runs() {
                let rich = rich_from_inlines_with(spans, &look);
                let (t, links) = (rich.text, rich.links);
                if t == text.as_ref() {
                    return links.into_iter().nth(link_ix).map(|(_, a, _)| a);
                }
            }
        }
        None
    }

    /// Shift+click in a menu: options that switch a view (the sessions
    /// filter) apply and leave the menu open; anything else acts as a click.
    fn activate_menu_entry_kept(&mut self, ix: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(menu) = self.context_menu.clone() else { return };
        let keeps = matches!(menu.entries.get(ix), Some(MenuEntry::Item { action: MenuAction::FilterSessions(_), disabled: false, .. }));
        self.activate_menu_entry(ix, window, cx);
        if keeps {
            let mut menu = menu;
            for (i, e) in menu.entries.iter_mut().enumerate() {
                if let MenuEntry::Item { action: MenuAction::FilterSessions(_), checked, .. } = e {
                    *checked = i == ix;
                }
            }
            menu.highlighted = Some(ix);
            self.context_menu = Some(menu);
            cx.notify();
        }
    }

    fn activate_menu_entry(&mut self, ix: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(menu) = self.context_menu.take() else { return };
        let menu_pos = menu.position;
        let Some(MenuEntry::Item { action, disabled, .. }) = menu.entries.into_iter().nth(ix) else {
            return;
        };
        if disabled && !matches!(&action, MenuAction::Approvals(a) if a.explains()) {
            return;
        }
        let input = menu.input;
        match action {
            MenuAction::CopySelection => self.copy_selection(cx),
            MenuAction::SelectAllChat => self.selection.borrow_mut().select_all(GROUP_CHAT),
            MenuAction::QuoteSelection => {
                if let Some(t) = self.selection.borrow().selected_text() {
                    let quoted: String = t.lines().map(|l| format!("> {l}\n")).collect();
                    self.chat_input.update(cx, |i, cx| i.insert(&format!("{quoted}\n"), cx));
                }
                self.focus_composer(window, cx);
            }
            MenuAction::CopyText(text, label) => self.copy_with_toast(text, label, cx),
            MenuAction::Pin(path) => self.set_pinned(path, true, cx),
            MenuAction::Unpin(path) => self.set_pinned(path, false, cx),
            MenuAction::Link(link) => self.run_link(link, None, Some(menu_pos), cx),
            MenuAction::InputUndo
            | MenuAction::InputRedo
            | MenuAction::InputCut
            | MenuAction::InputCopy
            | MenuAction::InputPaste
            | MenuAction::InputSelectAll => {
                if let Some(input) = input {
                    let handle = input.read(cx).focus_handle.clone();
                    handle.focus(window, cx);
                    input.update(cx, |i, cx| match action {
                        MenuAction::InputUndo => i.undo(cx),
                        MenuAction::InputRedo => i.redo(cx),
                        MenuAction::InputCut => i.cut(cx),
                        MenuAction::InputCopy => i.copy(cx),
                        MenuAction::InputPaste => i.paste(cx),
                        _ => i.select_all(cx),
                    });
                }
            }
            MenuAction::InsertMention => self.begin_mention(window, cx),
            MenuAction::OpenSession(id) => self.select_session(id, cx),
            MenuAction::CloseSubagentTab(sub_id) => self.close_subagent_tab(sub_id, cx),
            MenuAction::RenameSession(id, site) => self.begin_rename_session(id, site, window, cx),
            MenuAction::DeleteSession(id) => self.open_confirm_delete(id),
            MenuAction::NewSession => self.create_session(cx),
            MenuAction::FilterSessions(filter) => self.session_device_filter = filter,
            MenuAction::NewTerminalTab => self.open_new_terminal_tab(cx),
            MenuAction::NewBrowserTab => self.queue_new_browser_tab(None, None, None, false, true, cx),
            MenuAction::CloseBrowserTab(id) => self.close_browser_tab(id, cx),
            MenuAction::LinkTabInChat(tab_id) => self.insert_tab_link_in_chat(&tab_id, cx),
            MenuAction::OpenToolTerminal(tool_id) => {
                if let Some(sid) = &self.active_session_id {
                    self.client.call("terminal.open.tab", "terminal.open", json!({ "sessionId": sid, "shellId": tool_id }));
                }
            }
            MenuAction::CopyToolCommand(session_id, tool_id) => {
                self.client.call("tool.command", "tool.command", json!({ "sessionId": session_id, "toolId": tool_id }));
            }
            MenuAction::BackgroundTool(tool_id) => {
                if let Some(sid) = &self.active_session_id {
                    self.client.call("tool.background", "tool.background", json!({ "sessionId": sid, "toolId": tool_id }));
                }
            }
            MenuAction::ClearTerminal(id) => {
                if let Some(t) = self.terminals.iter_mut().find(|t| t.id == id) {
                    t.buffer.clear();
                }
            }
            MenuAction::CloseTerminal(id) => self.close_terminal(id),
            MenuAction::RunCodeBlock { session_id, run_key, shell, code } => {
                self.run_codeblock(session_id, run_key, shell, code, cx);
            }
            MenuAction::StopCodeBlock(run_key) => self.stop_codeblock(&run_key, cx),
            MenuAction::OpenImageLightbox { path, title, tool_id } => {
                self.open_image_lightbox(path, title, tool_id, cx);
            }
            MenuAction::CopyImage(path) => self.copy_image_to_clipboard(&path, cx),
            MenuAction::OpenPathExternal(path) => {
                if let Err(err) = open_path_external(&path) {
                    self.toast(format!("Could not open file: {err}"), true, cx);
                }
            }
            MenuAction::RevealInFolder(path) => {
                if let Err(err) = reveal_in_folder(&path) {
                    self.toast(format!("Could not reveal file: {err}"), true, cx);
                }
            }
            MenuAction::OpenFileTab(path, lines) => self.open_file_in_tab(path, lines, false, cx),
            MenuAction::CloseViewer(id) => self.close_viewer(id, cx),
            MenuAction::ScrollToBottom => self.chat_scroll.scroll_to_bottom(),
            MenuAction::NewNote => self.new_note(cx),
            MenuAction::OpenFile => self.open_file_dialog(cx),
            MenuAction::CloseDoc(id) => self.close_doc(id, cx),
            MenuAction::DocEdit(id, op) => self.doc_edit(&id, op, window, cx),
            MenuAction::MentionFile(path) => self.mention_file(path, None, window, cx),
            MenuAction::MentionFileLines(path, lines) => self.mention_file(path, Some(lines), window, cx),
            MenuAction::TileBeside(tab) => self.open_beside(tab, cx),
            MenuAction::Untile(tab) => self.untile(tab, cx),
            MenuAction::TileNext => self.tile_next_tab(cx),
            MenuAction::ResetTiles => self.reset_tiles(cx),
            MenuAction::EqualizeTiles => self.equalize_tiles(cx),
            MenuAction::FocusPane(dx, dy) => self.focus_neighbour(dx, dy, cx),
            MenuAction::OpenDevices => self.open_devices_sheet(cx),
            MenuAction::MentionDevice(id) => self.mention_device(&id, window, cx),
            MenuAction::OpenDeviceFocus(id) => self.open_devices_focused(&id, cx),
            MenuAction::AttachFile => self.attach_files_dialog(cx),
            MenuAction::OpenSchedulePopover(anchor) => {
                self.open_schedule_popover_for_draft(Some(anchor), cx);
            }
            MenuAction::ScheduleSendNow { session_id, subagent_id, item_id } => {
                self.schedule_send_now(session_id, subagent_id, item_id);
            }
            MenuAction::ScheduleEditTrigger { session_id, subagent_id, item, anchor } => {
                self.open_schedule_popover_for_edit(session_id, subagent_id, &item, anchor, cx);
            }
            MenuAction::ScheduleEditText { session_id, subagent_id, item_id, text } => {
                self.begin_edit_schedule_text(session_id, subagent_id, item_id, text, window, cx);
            }
            MenuAction::ScheduleMove { session_id, subagent_id, item_id, index } => {
                self.schedule_move(session_id, subagent_id, item_id, index);
            }
            MenuAction::ScheduleRemove { session_id, subagent_id, item_id } => {
                self.schedule_remove(session_id, subagent_id, item_id);
            }
            MenuAction::MessageSendNow { session_id, subagent_id, message_id } => {
                self.message_send_now(session_id, subagent_id, message_id);
            }
            MenuAction::MessageEdit { session_id, subagent_id, message_id, text } => {
                self.begin_edit_unread_message(session_id, subagent_id, message_id, text, window, cx);
            }
            MenuAction::MessageRetract { session_id, subagent_id, message_id } => {
                self.message_retract(session_id, subagent_id, message_id);
            }
            MenuAction::SendWithoutFollowUp => self.send_draft(true, cx),
            MenuAction::Approvals(a) => self.run_approvals_menu_action(a, cx),
            MenuAction::Devices(a) => self.run_devices_menu_action(a, cx),
        }
        cx.notify();
    }


    /// Leaves a falling copy of a tab behind as it closes.
    fn drop_ghost_tab(&mut self, key: String) {
        self.drop_ghost_tab_as(key, None);
    }

    fn drop_ghost_tab_as(&mut self, key: String, face: Option<(Icon, String)>) {
        if let Some((icon_kind, label)) = face {
            let order = self.tab_order.borrow();
            let Some(ix) = order.iter().position(|k| *k == key) else { return };
            let next_key = order.get(ix + 1).cloned();
            drop(order);
            self.ghost_tabs.push(GhostTab { key, icon: icon_kind, label, next_key, at: Instant::now() });
            return;
        }
        let (icon_kind, label) = if let Some(id) = key.strip_prefix("term:") {
            match self.terminals.iter().find(|t| t.id == id) {
                Some(t) => (Icon::Terminal, t.title.clone()),
                None => return,
            }
        } else if let Some(id) = key.strip_prefix("br:") {
            match self.browsers.iter().find(|b| b.id == id) {
                Some(b) => (Icon::Globe, b.title.clone()),
                None => return,
            }
        } else if let Some(id) = key.strip_prefix("sub:") {
            match self.active_detail().and_then(|d| d.subagents.iter().find(|s| s.id == id)) {
                Some(s) => (Icon::Sparkle, s.title.clone()),
                None => return,
            }
        } else {
            return;
        };
        let order = self.tab_order.borrow();
        let Some(ix) = order.iter().position(|k| *k == key) else { return };
        let next_key = order.get(ix + 1).cloned();
        drop(order);
        self.ghost_tabs.push(GhostTab { key, icon: icon_kind, label, next_key, at: Instant::now() });
    }

    fn close_terminal(&mut self, tid: String) {
        self.drop_ghost_tab(format!("term:{tid}"));
        self.client.call("terminal.close", "terminal.close", json!({ "terminalId": tid }));
        self.running_codeblocks.retain(|_, run| run.terminal_id != tid);
        let pos = self.terminals.iter().position(|t| t.id == tid);
        self.terminals.retain(|t| t.id != tid);
        if self.active_tab == Some(ActiveTab::Terminal(tid)) {
            let sid = self.active_session_id.as_deref().unwrap_or("");
            let session_terms: Vec<String> = self
                .terminals
                .iter()
                .filter(|t| t.session_id == sid)
                .map(|t| t.id.clone())
                .collect();
            self.active_tab = match pos {
                Some(i) if i < session_terms.len() => Some(ActiveTab::Terminal(session_terms[i].clone())),
                Some(i) if i > 0 && i - 1 < session_terms.len() => {
                    Some(ActiveTab::Terminal(session_terms[i - 1].clone()))
                }
                _ => Some(ActiveTab::Chat),
            };
        }
    }

    // -----------------------------------------------------------------------
    // Browser tabs (`gpui-webview`) & Tab management
    // -----------------------------------------------------------------------

    pub(crate) fn queue_new_browser_tab(
        &mut self,
        url: Option<String>,
        title: Option<String>,
        viewport: Option<(u32, u32)>,
        ephemeral: bool,
        focus: bool,
        cx: &mut Context<Self>,
    ) {
        let sid = self.active_session_id.clone().unwrap_or_default();
        let mut params = json!({ "ephemeral": ephemeral, "focus": focus });
        if let Some(u) = url {
            params["url"] = json!(u);
        }
        if let Some(t) = title {
            params["title"] = json!(t);
        }
        if let Some((w, h)) = viewport {
            params["width"] = json!(w);
            params["height"] = json!(h);
        }
        self.pending_browser_commands.push(PendingBrowserCommand {
            request_id: String::new(),
            session_id: sid,
            action: "new".to_string(),
            tab_id: None,
            params,
        });
        cx.notify();
    }

    fn send_browser_cmd_result(&self, request_id: &str, ok: bool, result: Option<serde_json::Value>, error: Option<String>) {
        if request_id.is_empty() {
            return;
        }
        self.client.call(
            "browser.commandResult",
            "browser.commandResult",
            command_replies::command_result_params(request_id, ok, result, error),
        );
    }

    fn resolve_browser_index(&self, session_id: &str, tab_id: Option<&str>) -> Option<usize> {
        if let Some(tid) = tab_id {
            if let Some(idx) = self.browsers.iter().position(|b| b.tab_id() == tid || b.id == tid) {
                return Some(idx);
            }
            if let Some((_, bid)) = tid.rsplit_once(":browser:") {
                if let Some(idx) = self.browsers.iter().position(|b| b.id == bid) {
                    return Some(idx);
                }
            }
        }
        if let Some(ActiveTab::Browser(ref active_bid)) = self.active_tab {
            if let Some(idx) = self.browsers.iter().position(|b| &b.id == active_bid) {
                return Some(idx);
            }
        }
        self.browsers
            .iter()
            .rposition(|b| b.session_id == session_id || session_id.is_empty())
    }

    fn sync_browser_visibility(&self, cx: &mut Context<Self>) {
        let modal_open = self.context_menu.is_some()
            || self.lightbox.is_some()
            || self.confirm_delete.is_some()
            || self.devices_ui.open
            || self.picker.is_some()
            || self.cwd_picker.is_some()
            || self.git_picker.is_some();
        let now = Instant::now();
        for b in &self.browsers {
            // Webviews are native windows painted over ours: hide them while a tab
            // is dragged so the drop blueprint can be seen.
            let on_screen = self
                .current_tiling()
                .is_some_and(|t| t.layout.contains(&ActiveTab::Browser(b.id.clone())));
            let should_show = !modal_open && !cx.has_active_drag() && on_screen;
            if !should_show && b.is_live(now) {
                // An agent's tab keeps running off screen (browser_tabs.rs).
                b.run_offscreen(b.viewport.unwrap_or_else(|| self.agent_tab_size(cx)), cx);
                continue;
            }
            if b.captures > 0 {
                continue;
            }
            b.set_visible(should_show, cx);
        }
    }

    fn attach_browser_pane(
        &mut self,
        pane: BrowserPane,
        viewport: Option<(u32, u32)>,
        ephemeral: bool,
        focus: bool,
        request_id: &str,
        cx: &mut Context<Self>,
    ) {
        let bid = pane.id.clone();
        let sid = pane.session_id.clone();
        let tab_id = pane.tab_id();
        let addr = pane.address_input.clone();
        let bid_sub = bid.clone();
        cx.subscribe(&addr, move |this, _input, ev, cx| {
            if let TextInputEvent::Submit(val) = ev {
                let target = val.trim().to_string();
                if !target.is_empty() {
                    if let Some(b) = this.browsers.iter_mut().find(|b| b.id == bid_sub) {
                        b.navigate(&target, false, cx);
                        cx.notify();
                    }
                }
            }
        })
        .detach();

        let info = BrowserTabInfo {
            id: pane.id.clone(),
            tab_id: tab_id.clone(),
            session_id: sid.clone(),
            title: pane.title.clone(),
            url: pane.url.clone(),
            width: viewport.map(|(w, _)| w),
            height: viewport.map(|(_, h)| h),
            ephemeral: Some(ephemeral),
            paused: Some(false),
            created_at: pane.created_at.clone(),
        };

        let res_url = pane.url.clone();
        let res_title = pane.title.clone();
        self.browsers.push(pane);
        self.park_browser(self.browsers.len() - 1, cx);
        if !request_id.is_empty() {
            self.keep_agent_tab_live(self.browsers.len() - 1, cx);
        }
        if focus {
            self.active_tab = Some(ActiveTab::Browser(bid.clone()));
        }
        if !sid.is_empty() {
            self.client.call(
                "browser.opened",
                "browser.opened",
                json!({ "sessionId": sid, "browser": info }),
            );
        }
        self.send_browser_cmd_result(
            request_id,
            true,
            Some(json!({
                "id": bid,
                "tabId": tab_id,
                "url": res_url,
                "title": res_title,
                "width": viewport.map(|(w, _)| w),
                "height": viewport.map(|(_, h)| h),
                "ephemeral": ephemeral,
                "output": format!("Opened browser tab {} ({})", tab_id, res_url),
            })),
            None,
        );
        cx.notify();
    }

    fn process_pending_browser_commands(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.pending_browser_commands.is_empty() {
            return;
        }
        let cmds = std::mem::take(&mut self.pending_browser_commands);
        for cmd in cmds {
            self.note_agent_browser_command(&cmd.request_id, &cmd.session_id, cmd.tab_id.as_deref(), &cmd.action, cx);
            match cmd.action.as_str() {
                "new" => {
                    let bid = format!("b-{:04}", self.next_browser_number);
                    self.next_browser_number += 1;
                    let url = cmd
                        .params
                        .get("url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("about:blank");
                    let title = cmd
                        .params
                        .get("title")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    let width = cmd.params.get("width").and_then(|v| v.as_u64()).map(|n| n as u32);
                    let height = cmd.params.get("height").and_then(|v| v.as_u64()).map(|n| n as u32);
                    let viewport = width.zip(height);
                    let ephemeral = cmd.params.get("ephemeral").and_then(|v| v.as_bool()).unwrap_or(false);
                    let focus = cmd.params.get("focus").and_then(|v| v.as_bool()).unwrap_or(true);
                    let sid = if cmd.session_id.is_empty() {
                        self.active_session_id.clone().unwrap_or_default()
                    } else {
                        cmd.session_id.clone()
                    };
                    let created_at = now_iso_utc();

                    #[cfg(target_os = "windows")]
                    {
                        let window_handle = window.window_handle();
                        let raw_parent =
                            match raw_window_handle::HasWindowHandle::window_handle(&*window) {
                                Ok(h) => h.as_raw(),
                                Err(e) => {
                                    self.send_browser_cmd_result(
                                        &cmd.request_id,
                                        false,
                                        None,
                                        Some(format!("Failed to get parent window handle: {e}")),
                                    );
                                    continue;
                                }
                            };
                        let url_owned = url.to_string();
                        let req_id = cmd.request_id.clone();
                        cx.spawn(async move |this, cx| {
                            // Build WebView2 on the main UI thread without holding a GPUI App
                            // borrow, since wry's wait_with_pump pumps Win32 messages re-entrantly.
                            let built = build_raw_browser_webview(&url_owned, ephemeral, raw_parent);
                            match built {
                                Ok((raw_webview, ipc_rx, normalized_url)) => {
                                    let _ = cx.update_window(window_handle, |_, window, cx| {
                                        let _ = this.update(cx, |app, cx| {
                                            let pane = create_browser_pane_from_webview(
                                                bid,
                                                sid,
                                                normalized_url,
                                                title,
                                                viewport,
                                                ephemeral,
                                                created_at,
                                                raw_webview,
                                                ipc_rx,
                                                window,
                                                cx,
                                            );
                                            app.attach_browser_pane(
                                                pane, viewport, ephemeral, focus, &req_id, cx,
                                            );
                                        });
                                    });
                                }
                                Err(e) => {
                                    let _ = this.update(cx, |app, cx| {
                                        app.toast(
                                            "Built-in browser tabs need Microsoft Edge WebView2 Runtime. Install it from developer.microsoft.com/microsoft-edge/webview2/ and try again.",
                                            true,
                                            cx,
                                        );
                                        app.send_browser_cmd_result(
                                            &req_id,
                                            false,
                                            None,
                                            Some(format!(
                                                "Built-in browser tab unavailable (Microsoft Edge WebView2 Runtime may be missing): {e}"
                                            )),
                                        );
                                    });
                                }
                            }
                        })
                        .detach();
                    }

                    #[cfg(not(target_os = "windows"))]
                    match create_browser_pane(
                        bid,
                        sid,
                        url,
                        title,
                        viewport,
                        ephemeral,
                        created_at,
                        window,
                        cx,
                    ) {
                        Ok(pane) => {
                            self.attach_browser_pane(pane, viewport, ephemeral, focus, &cmd.request_id, cx);
                        }
                        Err(e) => {
                            self.send_browser_cmd_result(
                                &cmd.request_id,
                                false,
                                None,
                                Some(format!("Failed to create browser tab: {e}")),
                            );
                        }
                    }
                }
                "page" => {
                    let Some(idx) = self.resolve_browser_index(&cmd.session_id, cmd.tab_id.as_deref()) else {
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some("No open browser tab found. Run `tc browser new` first.".into()));
                        continue;
                    };
                    if self.browsers[idx].paused {
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some("Browser tab is paused by the user.".into()));
                        continue;
                    }
                    let bid = self.browsers[idx].id.clone();
                    self.browsers[idx].agent_active = true;
                    if let Some(hist) = cmd.params.get("history").and_then(|v| v.as_str()) {
                        match hist {
                            "back" => self.browsers[idx].go_back(true, cx),
                            "forward" => self.browsers[idx].go_forward(true, cx),
                            _ => self.browsers[idx].reload(true, cx),
                        }
                    } else if let Some(url) = cmd.params.get("url").and_then(|v| v.as_str()) {
                        self.browsers[idx].navigate(url, true, cx);
                    }
                    if !cmd.request_id.is_empty() {
                        self.pending_page_loads.entry(bid).or_default().push(cmd.request_id);
                    }
                }
                "exec" => {
                    let Some(idx) = self.resolve_browser_index(&cmd.session_id, cmd.tab_id.as_deref()) else {
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some("No open browser tab found.".into()));
                        continue;
                    };
                    if self.browsers[idx].paused {
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some("Browser tab is paused by the user.".into()));
                        continue;
                    }
                    let code = cmd.params.get("code").and_then(|v| v.as_str()).unwrap_or("");
                    self.browsers[idx].agent_active = true;
                    if self.native_browser_exec(idx, &cmd.request_id, &cmd.params, cx) {
                        continue;
                    }
                    let ipc_id = cmd.request_id.clone();
                    if let Err(e) = self.browsers[idx].eval_exec(&ipc_id, code, cx) {
                        self.browsers[idx].agent_active = false;
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some(format!("exec failed: {e}")));
                    } else {
                        self.pending_browser_ipc.insert(
                            ipc_id,
                            PendingBrowserIpcWaiter {
                                rpc_request_id: cmd.request_id,
                            },
                        );
                    }
                }
                "move" => {
                    let Some(idx) = self.resolve_browser_index(&cmd.session_id, cmd.tab_id.as_deref()) else {
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some("No open browser tab found.".into()));
                        continue;
                    };
                    if self.browsers[idx].paused {
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some("Browser tab is paused by the user.".into()));
                        continue;
                    }
                    let x = cmd.params.get("x").and_then(|v| v.as_f64());
                    let y = cmd.params.get("y").and_then(|v| v.as_f64());
                    let selector = cmd.params.get("selector").and_then(|v| v.as_str());
                    self.browsers[idx].agent_active = true;
                    if self.native_browser_move(idx, &cmd.request_id, &cmd.params, cx) {
                        continue;
                    }
                    let ipc_id = cmd.request_id.clone();
                    if let Err(e) = self.browsers[idx].eval_move(&ipc_id, x, y, selector, cx) {
                        self.browsers[idx].agent_active = false;
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some(format!("move failed: {e}")));
                    } else {
                        self.pending_browser_ipc.insert(
                            ipc_id,
                            PendingBrowserIpcWaiter {
                                rpc_request_id: cmd.request_id,
                            },
                        );
                    }
                }
                "input" => {
                    let Some(idx) = self.resolve_browser_index(&cmd.session_id, cmd.tab_id.as_deref()) else {
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some("No open browser tab found.".into()));
                        continue;
                    };
                    if self.browsers[idx].paused {
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some("Browser tab is paused by the user.".into()));
                        continue;
                    }
                    let actions = cmd.params.get("actions").cloned().unwrap_or_else(|| json!([]));
                    self.browsers[idx].agent_active = true;
                    if self.native_browser_input(idx, &cmd.request_id, &actions, cx) {
                        continue;
                    }
                    let ipc_id = cmd.request_id.clone();
                    if let Err(e) = self.browsers[idx].eval_input(&ipc_id, &actions, cx) {
                        self.browsers[idx].agent_active = false;
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some(format!("input failed: {e}")));
                    } else {
                        self.pending_browser_ipc.insert(
                            ipc_id,
                            PendingBrowserIpcWaiter {
                                rpc_request_id: cmd.request_id,
                            },
                        );
                    }
                }
                "snapshot" => {
                    let Some(idx) = self.resolve_browser_index(&cmd.session_id, cmd.tab_id.as_deref()) else {
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some("No open browser tab found.".into()));
                        continue;
                    };
                    self.browsers[idx].agent_active = true;
                    self.browser_snapshot(idx, &cmd.request_id, &cmd.params, cx);
                }
                "resize" => {
                    let Some(idx) = self.resolve_browser_index(&cmd.session_id, cmd.tab_id.as_deref()) else {
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some("No open browser tab found.".into()));
                        continue;
                    };
                    let reset = cmd.params.get("reset").and_then(|v| v.as_bool()).unwrap_or(false);
                    let bid = self.browsers[idx].id.clone();
                    if reset {
                        self.browsers[idx].viewport = None;
                        if !self.browsers[idx].webview.read(cx).visible() {
                            self.park_browser(idx, cx);
                        }
                        self.send_browser_cmd_result(
                            &cmd.request_id,
                            true,
                            Some(json!({
                                "id": bid,
                                "width": serde_json::Value::Null,
                                "height": serde_json::Value::Null,
                                "output": "Browser viewport reset to fit window",
                            })),
                            None,
                        );
                    } else {
                        let w = cmd.params.get("width").and_then(|v| v.as_u64()).unwrap_or(1280) as u32;
                        let h = cmd.params.get("height").and_then(|v| v.as_u64()).unwrap_or(800) as u32;
                        self.browsers[idx].viewport = Some((w, h));
                        self.browsers[idx].last_viewport_size = (w, h);
                        if !self.browsers[idx].webview.read(cx).visible() {
                            self.park_browser(idx, cx);
                        }
                        self.send_browser_cmd_result(
                            &cmd.request_id,
                            true,
                            Some(json!({
                                "id": bid,
                                "width": w,
                                "height": h,
                                "output": format!("Browser viewport resized to {}x{}", w, h),
                            })),
                            None,
                        );
                    }
                }
                "logs" => {
                    let Some(idx) = self.resolve_browser_index(&cmd.session_id, cmd.tab_id.as_deref()) else {
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some("No open browser tab found.".into()));
                        continue;
                    };
                    let errors_only = cmd.params.get("errorsOnly").and_then(|v| v.as_bool()).unwrap_or(false);
                    let clear = cmd.params.get("clear").and_then(|v| v.as_bool()).unwrap_or(false);
                    let lines = crate::browser::format_log_lines(&self.browsers[idx].logs, errors_only, crate::localtime::now_unix());
                    if clear {
                        self.browsers[idx].logs.clear();
                        self.browsers[idx].error_count = 0;
                    }
                    let output = if lines.is_empty() {
                        "(no browser logs)".to_string()
                    } else {
                        lines.join("\n")
                    };
                    self.send_browser_cmd_result(
                        &cmd.request_id,
                        true,
                        Some(json!({ "output": output, "count": lines.len() })),
                        None,
                    );
                }
                "capture" => {
                    let Some(idx) = self.resolve_browser_index(&cmd.session_id, cmd.tab_id.as_deref()) else {
                        self.send_browser_cmd_result(&cmd.request_id, false, None, Some("No open browser tab found.".into()));
                        continue;
                    };
                    let out_path = match browser_tabs::capture_out_path(&cmd.params) {
                        Ok(p) => p,
                        Err(e) => {
                            self.send_browser_cmd_result(&cmd.request_id, false, None, Some(e));
                            continue;
                        }
                    };
                    // A tab that was never laid out renders at the agent-tab size (physical px).
                    let fallback = {
                        let (w, h) = self.browsers[idx].viewport.unwrap_or_else(|| self.agent_tab_size(cx));
                        let scale = window.scale_factor();
                        ((w as f32 * scale).round() as u32, (h as f32 * scale).round() as u32)
                    };
                    let grid = cmd.params.get("grid").and_then(|v| v.as_bool()).unwrap_or(false);
                    let is_video = cmd.params.get("video").and_then(|v| v.as_bool()).unwrap_or(false);
                    let duration_sec = cmd.params.get("duration").and_then(|v| v.as_f64()).unwrap_or(3.0).clamp(0.5, 30.0);
                    let fps = cmd.params.get("fps").and_then(|v| v.as_u64()).unwrap_or(6).clamp(1, 15) as u32;
                    let wv_handle = self.browsers[idx].webview.read(cx).handle();
                    let tab_id = self.browsers[idx].tab_id();
                    let bid_for_grid = self.browsers[idx].id.clone();

                    if grid {
                        self.browsers[idx].set_grid_overlay(true, cx);
                    }
                    self.browsers[idx].captures += 1;
                    let raised = browser_tabs::raise_for_capture(window);

                    if !is_video {
                        let req_id = cmd.request_id.clone();
                        cx.spawn(async move |this, cx| {
                            browser_tabs::await_raised(raised, cx).await;
                            // Run CapturePreview outside any GPUI App borrow so its Win32
                            // message pump cannot re-entrantly collide with App's RefCell.
                            let res = capture_webview_png(wv_handle.raw(), &out_path, fallback);
                            let _ = this.update(cx, |app, cx| {
                                app.end_browser_capture(&bid_for_grid, cx);
                                if grid {
                                    if let Some(b) = app.browsers.iter().find(|b| b.id == bid_for_grid) {
                                        b.set_grid_overlay(false, cx);
                                    }
                                }
                                match res {
                                    Ok(bytes) => {
                                        app.send_browser_cmd_result(
                                            &req_id,
                                            true,
                                            Some(json!({
                                                "path": out_path.to_string_lossy(),
                                                "mediaKind": "image",
                                                "mimeType": "image/png",
                                                "sizeBytes": bytes.len(),
                                                "tabId": tab_id,
                                                "output": format!("Captured screenshot of {} -> {}", tab_id, out_path.display()),
                                            })),
                                            None,
                                        );
                                    }
                                    Err(e) => {
                                        app.send_browser_cmd_result(&req_id, false, None, Some(format!("Capture failed: {e}")));
                                    }
                                }
                            });
                        })
                        .detach();
                    } else {
                        // Video capture: capture frames asynchronously on a timer, then encode to MP4/GIF
                        let total_frames = ((duration_sec * fps as f64).ceil() as usize).max(2);
                        let interval_ms = (1000 / fps.max(1)) as u64;
                        let frames_dir = out_path
                            .parent()
                            .unwrap_or_else(|| Path::new("."))
                            .join(format!("frames-{}", cmd.request_id));
                        let _ = std::fs::create_dir_all(&frames_dir);
                        let req_id = cmd.request_id.clone();
                        cx.spawn(async move |this, cx| {
                            browser_tabs::await_raised(raised, cx).await;
                            let mut frame_paths = Vec::with_capacity(total_frames);
                            let mut first_error = None;
                            for i in 0..total_frames {
                                let frame_path = frames_dir.join(format!("frame-{:04}.png", i));
                                match capture_webview_png(wv_handle.raw(), &frame_path, fallback) {
                                    Ok(_) => frame_paths.push(frame_path),
                                    // The first frame failing (a minimized window) fails them all: stop now.
                                    Err(e) if frame_paths.is_empty() => {
                                        first_error = Some(e);
                                        break;
                                    }
                                    Err(_) => {}
                                }
                                if i + 1 < total_frames {
                                    cx.background_executor()
                                        .timer(Duration::from_millis(interval_ms))
                                        .await;
                                }
                            }
                            let _ = this.update(cx, |app, cx| {
                                app.end_browser_capture(&bid_for_grid, cx);
                                if grid {
                                    if let Some(b) = app.browsers.iter().find(|b| b.id == bid_for_grid) {
                                        b.set_grid_overlay(false, cx);
                                    }
                                }
                            });
                            let encoded = match first_error {
                                Some(e) => Err(e),
                                None => encode_frames_to_video(&frame_paths, fps, &out_path),
                            };
                            let _ = std::fs::remove_dir_all(&frames_dir);
                            let _ = this.update(cx, |app, _| match encoded {
                                Ok((final_path, mime)) => {
                                    let size_bytes = std::fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0);
                                    let media_kind = if mime.starts_with("video/") { "video" } else { "image" };
                                    app.send_browser_cmd_result(
                                        &req_id,
                                        true,
                                        Some(json!({
                                            "path": final_path.to_string_lossy(),
                                            "mediaKind": media_kind,
                                            "mimeType": mime,
                                            "sizeBytes": size_bytes,
                                            "tabId": tab_id,
                                            "output": format!("Captured {:.1}s video ({} frames) of {} -> {}", duration_sec, frame_paths.len(), tab_id, final_path.display()),
                                        })),
                                        None,
                                    );
                                }
                                Err(e) => {
                                    app.send_browser_cmd_result(&req_id, false, None, Some(format!("Video capture failed: {e}")));
                                }
                            });
                        })
                        .detach();
                    }
                }
                other => {
                    self.send_browser_cmd_result(&cmd.request_id, false, None, Some(format!("Unknown browser action: {other}")));
                }
            }
        }
    }

    /// A capture finished: the tab's visibility follows the layout again.
    fn end_browser_capture(&mut self, browser_id: &str, cx: &mut Context<Self>) {
        if let Some(b) = self.browsers.iter_mut().find(|b| b.id == browser_id) {
            b.captures = b.captures.saturating_sub(1);
        }
        cx.notify();
    }

    fn drain_browser_ipc(&mut self, cx: &mut Context<Self>) -> bool {
        let mut any = false;
        let mut events_by_idx: Vec<(usize, Vec<BrowserIpcEvent>)> = Vec::new();
        for (i, b) in self.browsers.iter().enumerate() {
            let mut evs = Vec::new();
            while let Ok(ev) = b.ipc_rx.try_recv() {
                evs.push(ev);
            }
            if !evs.is_empty() {
                events_by_idx.push((i, evs));
            }
        }

        for (idx, evs) in events_by_idx {
            any = true;
            for ev in evs {
                let bid = self.browsers[idx].id.clone();
                let sid = self.browsers[idx].session_id.clone();
                let tab_id = self.browsers[idx].tab_id();
                match ev {
                    BrowserIpcEvent::ExecResult {
                        req_id,
                        ok,
                        value,
                        console,
                        error,
                    } => {
                        self.browsers[idx].agent_active = false;
                        if let Some(waiter) = self.pending_browser_ipc.remove(&req_id) {
                            let mut parts = Vec::new();
                            if !console.is_empty() {
                                parts.push(console.join("\n"));
                            }
                            if ok {
                                if !value.is_empty() && value != "undefined" {
                                    parts.push(format!("=> {}", value));
                                } else if parts.is_empty() {
                                    parts.push("=> undefined".to_string());
                                }
                                let err_note = if self.browsers[idx].error_count > 0 {
                                    format!("\n[{} console/network error(s)]", self.browsers[idx].error_count)
                                } else {
                                    String::new()
                                };
                                self.send_browser_cmd_result(
                                    &waiter.rpc_request_id,
                                    true,
                                    Some(json!({ "output": format!("{}{}", parts.join("\n"), err_note) })),
                                    None,
                                );
                            } else {
                                let err_text = error.unwrap_or_else(|| "JavaScript error".into());
                                let out = if parts.is_empty() {
                                    err_text.clone()
                                } else {
                                    format!("{}\nError: {}", parts.join("\n"), err_text)
                                };
                                self.send_browser_cmd_result(&waiter.rpc_request_id, false, None, Some(out));
                            }
                        }
                    }
                    BrowserIpcEvent::MoveResult { req_id, ok, x, y, error } => {
                        self.browsers[idx].agent_active = false;
                        if let Some(waiter) = self.pending_browser_ipc.remove(&req_id) {
                            if ok {
                                self.send_browser_cmd_result(
                                    &waiter.rpc_request_id,
                                    true,
                                    Some(json!({ "x": x, "y": y, "output": format!("Moved agent cursor to ({:.0}, {:.0})", x, y) })),
                                    None,
                                );
                            } else {
                                self.send_browser_cmd_result(&waiter.rpc_request_id, false, None, error);
                            }
                        }
                    }
                    BrowserIpcEvent::InputResult { req_id, ok, summary, error } => {
                        self.browsers[idx].agent_active = false;
                        if let Some(waiter) = self.pending_browser_ipc.remove(&req_id) {
                            if ok {
                                self.send_browser_cmd_result(
                                    &waiter.rpc_request_id,
                                    true,
                                    Some(json!({ "output": summary })),
                                    None,
                                );
                            } else {
                                self.send_browser_cmd_result(&waiter.rpc_request_id, false, None, error);
                            }
                        }
                    }
                    BrowserIpcEvent::ConsoleLog { level, text } => {
                        self.browsers[idx].push_log(level, text, crate::browser::now_unix_ms());
                    }
                    BrowserIpcEvent::NetworkError { method, url, status } => {
                        self.browsers[idx].push_log("network", crate::browser::network_log_text(&method, &url, status), crate::browser::now_unix_ms());
                    }
                    BrowserIpcEvent::TitleChanged { title } => {
                        if !title.trim().is_empty() {
                            self.browsers[idx].title = title.clone();
                            if !sid.is_empty() {
                                self.client.call(
                                    "browser.stateChanged",
                                    "browser.stateChanged",
                                    json!({ "sessionId": sid, "browserId": bid, "title": title }),
                                );
                            }
                        }
                    }
                    BrowserIpcEvent::UrlNavigated { url } => {
                        let user_nav = !self.browsers[idx].last_nav_by_agent;
                        self.browsers[idx].url = url.clone();
                        self.browsers[idx].address_input.update(cx, |inp, cx| {
                            inp.set_value(&url, cx);
                        });
                        if !sid.is_empty() {
                            self.client.call(
                                "browser.stateChanged",
                                "browser.stateChanged",
                                json!({
                                    "sessionId": sid,
                                    "browserId": bid,
                                    "url": url,
                                    "userNavigated": user_nav,
                                }),
                            );
                        }
                    }
                    BrowserIpcEvent::PageLoaded { url, title, width, height } => {
                        let user_nav = !self.browsers[idx].last_nav_by_agent;
                        self.browsers[idx].loading = false;
                        self.browsers[idx].agent_active = false;
                        self.browsers[idx].last_nav_by_agent = false;
                        self.browsers[idx].url = url.clone();
                        if !title.trim().is_empty() {
                            self.browsers[idx].title = title.clone();
                        }
                        if width > 0 && height > 0 {
                            self.browsers[idx].last_viewport_size = (width, height);
                        }
                        self.browsers[idx].address_input.update(cx, |inp, cx| {
                            inp.set_value(&url, cx);
                        });
                        if !sid.is_empty() {
                            self.client.call(
                                "browser.stateChanged",
                                "browser.stateChanged",
                                json!({
                                    "sessionId": sid,
                                    "browserId": bid,
                                    "url": url,
                                    "title": self.browsers[idx].title,
                                    "userNavigated": user_nav,
                                }),
                            );
                        }
                        if let Some(waiters) = self.pending_page_loads.remove(&bid) {
                            let err_suffix = if self.browsers[idx].error_count > 0 {
                                format!(" | {} error(s)", self.browsers[idx].error_count)
                            } else {
                                String::new()
                            };
                            let summary = format!(
                                "Loaded | {} | {} | {}x{}{}",
                                self.browsers[idx].title,
                                self.browsers[idx].url,
                                self.browsers[idx].last_viewport_size.0,
                                self.browsers[idx].last_viewport_size.1,
                                err_suffix
                            );
                            for req_id in waiters {
                                self.send_browser_cmd_result(
                                    &req_id,
                                    true,
                                    Some(json!({
                                        "id": bid,
                                        "tabId": tab_id,
                                        "url": self.browsers[idx].url,
                                        "title": self.browsers[idx].title,
                                        "width": self.browsers[idx].last_viewport_size.0,
                                        "height": self.browsers[idx].last_viewport_size.1,
                                        "output": summary,
                                    })),
                                    None,
                                );
                            }
                        }
                    }
                    BrowserIpcEvent::ElementPicked {
                        selector,
                        tag,
                        text,
                        x,
                        y,
                        width,
                        height,
                    } => {
                        self.browsers[idx].picker_active = false;
                        let snippet = if text.is_empty() {
                            format!("{tab_id} `<{tag}>` `{selector}` ({x:.0}, {y:.0}, {width:.0}x{height:.0}) ")
                        } else {
                            format!("{tab_id} `{selector}` (\"{text}\", center {x:.0},{y:.0}) ")
                        };
                        self.chat_input.update(cx, |inp, cx| {
                            inp.insert(&snippet, cx);
                        });
                        self.active_tab = Some(ActiveTab::Chat);
                        self.toast("Element reference added to chat", false, cx);
                    }
                }
            }
        }
        any
    }

    fn focus_tab_by_id(&mut self, tab_id: &str, cx: &mut Context<Self>) -> bool {
        let parts: Vec<&str> = tab_id.split(':').collect();
        if parts.len() < 2 {
            return false;
        }
        let sid = parts[0];
        if !sid.is_empty() && sid != "none" && self.active_session_id.as_deref() != Some(sid) {
            if self.sessions.iter().any(|s| s.id == sid) {
                self.select_session(sid.to_string(), cx);
            }
        }
        match parts[1] {
            "chat" => {
                self.active_tab = Some(ActiveTab::Chat);
                cx.notify();
                true
            }
            "sub" if parts.len() >= 3 => {
                let sub_id = parts[2].to_string();
                self.closed_subagent_tabs.remove(&(sid.to_string(), sub_id.clone()));
                self.active_tab = Some(ActiveTab::Subagent(sub_id));
                cx.notify();
                true
            }
            "term" if parts.len() >= 3 => {
                let tid = parts[2].to_string();
                if self.terminals.iter().any(|t| t.id == tid) {
                    self.active_tab = Some(ActiveTab::Terminal(tid));
                    cx.notify();
                    true
                } else {
                    false
                }
            }
            "browser" if parts.len() >= 3 => {
                let bid = parts[2].to_string();
                if self.browsers.iter().any(|b| b.id == bid) {
                    self.active_tab = Some(ActiveTab::Browser(bid));
                    cx.notify();
                    true
                } else {
                    false
                }
            }
            "doc" if parts.len() >= 3 => {
                let id = parts[2].to_string();
                if self.doc(&id).is_some() {
                    self.active_tab = Some(ActiveTab::Doc(id));
                    cx.notify();
                    true
                } else {
                    false
                }
            }
            "view" if parts.len() >= 3 => {
                let id = parts[2].to_string();
                if self.viewer(&id).is_some() {
                    self.active_tab = Some(ActiveTab::Viewer(id));
                    cx.notify();
                    true
                } else {
                    false
                }
            }
            _ => false,
        }
    }

    fn close_browser_tab(&mut self, bid: String, cx: &mut Context<Self>) {
        self.drop_ghost_tab(format!("br:{bid}"));
        if let Some(pos) = self.browsers.iter().position(|b| b.id == bid) {
            let sid = self.browsers[pos].session_id.clone();
            self.browsers[pos].set_visible(false, cx);
            self.browsers.remove(pos);
            if !sid.is_empty() {
                self.client.call(
                    "browser.closed",
                    "browser.closed",
                    json!({ "sessionId": sid, "browserId": bid }),
                );
            }
            if self.active_tab == Some(ActiveTab::Browser(bid)) {
                self.active_tab = Some(ActiveTab::Chat);
            }
            cx.notify();
        }
    }

    fn insert_tab_link_in_chat(&mut self, tab_id: &str, cx: &mut Context<Self>) {
        let token = format!("{} ", tab_id);
        self.chat_input.update(cx, |inp, cx| {
            inp.insert(&token, cx);
        });
        self.active_tab = Some(ActiveTab::Chat);
        self.toast(format!("Linked {} in chat", tab_id), false, cx);
        cx.notify();
    }

    fn handle_tab_command(
        &mut self,
        request_id: String,
        session_id: String,
        action: String,
        tab_id: Option<String>,
        path: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let client = self.client.clone();
        let reply = move |ok: bool, result: Option<serde_json::Value>, error: Option<String>| {
            client.call(
                "tab.commandResult",
                "tab.commandResult",
                command_replies::command_result_params(&request_id, ok, result, error),
            );
        };

        match action.as_str() {
            "list" => {
                let sid = if session_id.is_empty() {
                    self.active_session_id.clone().unwrap_or_default()
                } else {
                    session_id
                };
                let active_id = self
                    .active_tab
                    .as_ref()
                    .map(|t| t.tab_id(&sid))
                    .unwrap_or_else(|| format!("{sid}:chat"));
                let mut lines = Vec::new();
                let chat_id = ActiveTab::Chat.tab_id(&sid);
                let mark = |id: &str| if id == active_id { "*" } else { " " };
                lines.push(format!("{} {} (chat) \"{}\"", mark(&chat_id), chat_id, self.session_tab_title(&sid)));
                if let Some(detail) = self.session_details.get(&sid) {
                    for s in &detail.subagents {
                        if !self.closed_subagent_tabs.contains(&(sid.clone(), s.id.clone())) {
                            let id = ActiveTab::Subagent(s.id.clone()).tab_id(&sid);
                            lines.push(format!("{} {} (subagent, {}) \"{}\"", mark(&id), id, s.status, s.title));
                        }
                    }
                }
                for t in self.terminals.iter().filter(|t| t.session_id == sid || t.session_id.is_empty()) {
                    let id = ActiveTab::Terminal(t.id.clone()).tab_id(&sid);
                    lines.push(format!("{} {} (terminal) \"{}\"", mark(&id), id, t.title));
                }
                for b in self.browsers.iter().filter(|b| b.session_id == sid || b.session_id.is_empty()) {
                    let id = b.tab_id();
                    lines.push(format!("{} {} (browser) \"{}\" — {}", mark(&id), id, b.title, b.url));
                }
                for d in self.docs.iter().filter(|d| d.session_id == sid) {
                    let id = ActiveTab::Doc(d.id.clone()).tab_id(&sid);
                    let e = d.editor.read(cx);
                    let at = e.path.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| "unsaved".into());
                    lines.push(format!("{} {} (doc) \"{}\" — {}", mark(&id), id, e.title(), at));
                }
                for v in self.session_viewers(&sid) {
                    let id = ActiveTab::Viewer(v.id.clone()).tab_id(&sid);
                    lines.push(format!("{} {} (file) \"{}\" — {}", mark(&id), id, v.display, v.full));
                }
                reply(true, Some(json!({ "output": lines.join("\n") })), None);
            }
            "focus" => {
                if let Some(tid) = tab_id {
                    if self.focus_tab_by_id(&tid, cx) {
                        reply(true, Some(json!({ "output": format!("Focused tab {tid}") })), None);
                    } else {
                        reply(false, None, Some(format!("Tab not found: {tid}")));
                    }
                } else {
                    reply(false, None, Some("Missing tab_id".into()));
                }
            }
            "close" => {
                if let Some(tid) = tab_id {
                    let parts: Vec<&str> = tid.split(':').collect();
                    if parts.len() >= 3 {
                        match parts[1] {
                            "browser" => {
                                self.close_browser_tab(parts[2].to_string(), cx);
                                reply(true, Some(json!({ "output": format!("Closed tab {tid}") })), None);
                            }
                            "term" => {
                                self.close_terminal(parts[2].to_string());
                                reply(true, Some(json!({ "output": format!("Closed tab {tid}") })), None);
                            }
                            "sub" => {
                                self.close_subagent_tab(parts[2].to_string(), cx);
                                reply(true, Some(json!({ "output": format!("Closed tab {tid}") })), None);
                            }
                            "doc" if self.doc(parts[2]).is_some() => {
                                self.close_doc(parts[2].to_string(), cx);
                                reply(true, Some(json!({ "output": format!("Closed tab {tid}") })), None);
                            }
                            "view" if self.viewer(parts[2]).is_some() => {
                                self.close_viewer(parts[2].to_string(), cx);
                                reply(true, Some(json!({ "output": format!("Closed tab {tid}") })), None);
                            }
                            _ => reply(false, None, Some(format!("Cannot close tab {tid}"))),
                        }
                    } else {
                        reply(false, None, Some(format!("Cannot close tab {tid}")));
                    }
                } else {
                    reply(false, None, Some("Missing tab_id".into()));
                }
            }
            "open" => {
                let sid = if session_id.is_empty() { self.active_session_id.clone().unwrap_or_default() } else { session_id };
                let Some(path) = path.map(PathBuf::from) else {
                    reply(false, None, Some("No such file".into()));
                    return;
                };
                // `tc` resolves the path in the agent's shell; a relative one would be ours.
                if !path.is_absolute() {
                    reply(false, None, Some(format!("Path must be absolute, not \"{}\".", path.display())));
                    return;
                }
                if !path.is_file() {
                    reply(false, None, Some("No such file".into()));
                    return;
                }
                match self.open_doc_in(&sid, path, true, cx) {
                    Ok(id) => {
                        // The agent opened it for the user to read: don't steal the composer.
                        self.pending_doc_focus = None;
                        let tid = ActiveTab::Doc(id).tab_id(&sid);
                        reply(true, Some(json!({ "output": format!("Opened {tid}") })), None);
                    }
                    Err(e) => reply(false, None, Some(e)),
                }
            }
            other => reply(false, None, Some(format!("Unknown tab action: {other}"))),
        }
    }

    fn render_browser_pane(&self, bid: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(b) = self.browsers.iter().find(|b| b.id == bid) else {
            return div().flex_1().into_any_element();
        };
        let bid_back = b.id.clone();
        let bid_fwd = b.id.clone();
        let bid_reload = b.id.clone();
        let bid_picker = b.id.clone();
        let bid_pause = b.id.clone();
        let bid_reset_vp = b.id.clone();
        let tab_id_link = b.tab_id();
        let paused = b.paused;
        let picker_active = b.picker_active;
        let agent_active = b.agent_active;
        let loading = b.loading;
        let viewport = b.viewport;
        let addr_input = b.address_input.clone();
        let webview = b.webview.clone();

        let nav_btn = |id: &'static str, ic: Icon, tip: &'static str, tone: Rgba| {
            div()
                .id(SharedString::from(format!("br-{id}-{bid}")))
                .size(px(26.))
                .rounded(px(5.))
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(|s| s.bg(colors::BG_HOVER()))
                .tooltip(tooltip(tip, None))
                .child(icon(ic, 13.5, tone))
        };

        let toolbar = div()
            .w_full()
            .h(px(40.))
            .flex_shrink_0()
            .px(px(10.))
            .bg(colors::BG_SURFACE())
            .border_b_1()
            .border_color(colors::BORDER_SUBTLE())
            .flex()
            .items_center()
            .gap(px(6.))
            .child(nav_btn("back", Icon::ArrowLeft, "Back", colors::TEXT_SECONDARY()).on_click(cx.listener(move |this, _, _, cx| {
                if let Some(b) = this.browsers.iter_mut().find(|b| b.id == bid_back) {
                    b.go_back(false, cx);
                }
            })))
            .child(nav_btn("fwd", Icon::ArrowRight, "Forward", colors::TEXT_SECONDARY()).on_click(cx.listener(move |this, _, _, cx| {
                if let Some(b) = this.browsers.iter_mut().find(|b| b.id == bid_fwd) {
                    b.go_forward(false, cx);
                }
            })))
            // A page still loading tints its reload (the tab itself stays quiet).
            .child(nav_btn("reload", Icon::ArrowClockwise, "Reload", if loading { colors::ACCENT_BLUE() } else { colors::TEXT_SECONDARY() }).on_click(cx.listener(move |this, _, _, cx| {
                if let Some(b) = this.browsers.iter_mut().find(|b| b.id == bid_reload) {
                    b.reload(false, cx);
                }
            })))
            .child(div().flex_1().min_w_0().child(addr_input))
            .when_some(viewport, |d, (w, h)| {
                d.child(
                    div()
                        .id(SharedString::from(format!("br-vp-{bid}")))
                        .px(px(7.))
                        .py(px(3.))
                        .rounded(px(5.))
                        .bg(colors::BG_ELEVATED())
                        .border_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .text_size(px(11.))
                        .text_color(colors::TEXT_SECONDARY())
                        .cursor_pointer()
                        .hover(|s| s.bg(colors::BG_HOVER()))
                        .tooltip(tooltip("Fixed viewport — click to reset to fit window", None))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if let Some(b) = this.browsers.iter_mut().find(|b| b.id == bid_reset_vp) {
                                b.viewport = None;
                                cx.notify();
                            }
                        }))
                        .child(format!("{w}×{h}")),
                )
            })
            .child(
                div()
                    .id(SharedString::from(format!("br-pick-{bid}")))
                    .size(px(26.))
                    .rounded(px(5.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .when(picker_active, |d| d.bg(pill_bg(colors::ACCENT_BLUE())))
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .tooltip(tooltip("Pick element to send to chat", None))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(b) = this.browsers.iter_mut().find(|b| b.id == bid_picker) {
                            let next = !b.picker_active;
                            b.set_picker(next, cx);
                            cx.notify();
                        }
                    }))
                    .child(icon(
                        Icon::Crosshair,
                        14.0,
                        if picker_active { colors::ACCENT_BLUE() } else { colors::TEXT_SECONDARY() },
                    )),
            )
            .child(
                div()
                    .id(SharedString::from(format!("br-link-{bid}")))
                    .size(px(26.))
                    .rounded(px(5.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .tooltip(tooltip("Reference this browser tab in chat", None))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.insert_tab_link_in_chat(&tab_id_link, cx);
                    }))
                    .child(icon(Icon::Link, 13.5, colors::TEXT_SECONDARY())),
            )
            .child(
                div()
                    .id(SharedString::from(format!("br-pause-{bid}")))
                    .px(px(8.))
                    .py(px(3.))
                    .rounded(px(5.))
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .cursor_pointer()
                    .bg(if paused {
                        pill_bg(colors::ACCENT_AMBER())
                    } else if agent_active {
                        pill_bg(colors::ACCENT_BLUE())
                    } else {
                        colors::BG_ELEVATED()
                    })
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .text_size(px(11.))
                    .text_color(if paused {
                        colors::ACCENT_AMBER()
                    } else if agent_active {
                        colors::ACCENT_BLUE()
                    } else {
                        colors::TEXT_SECONDARY()
                    })
                    .tooltip(tooltip(
                        if paused {
                            "Agent paused — click to resume agent control"
                        } else {
                            "Pause agent control to take over"
                        },
                        None,
                    ))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(b) = this.browsers.iter_mut().find(|b| b.id == bid_pause) {
                            b.paused = !b.paused;
                            let sid = b.session_id.clone();
                            let bid = b.id.clone();
                            let p = b.paused;
                            if !sid.is_empty() {
                                this.client.call(
                                    "browser.stateChanged",
                                    "browser.stateChanged",
                                    json!({ "sessionId": sid, "browserId": bid, "paused": p }),
                                );
                            }
                            cx.notify();
                        }
                    }))
                    .child(if paused {
                        "Paused"
                    } else if agent_active {
                        "Agent driving"
                    } else {
                        "Take over"
                    }),
            );

        let body = if let Some((w, h)) = viewport {
            div()
                .flex_1()
                .min_h_0()
                .w_full()
                .bg(colors::BG_SURFACE())
                .flex()
                .items_center()
                .justify_center()
                .overflow_hidden()
                .child(
                    div()
                        .w(px(w as f32))
                        .h(px(h as f32))
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .child(webview),
                )
        } else {
            div().flex_1().min_h_0().w_full().child(webview)
        };

        div()
            .flex_1()
            .min_h_0()
            .w_full()
            .flex()
            .flex_col()
            .child(toolbar)
            .child(body)
            .into_any_element()
    }

    fn run_codeblock(
        &mut self,
        session_id: String,
        run_key: String,
        shell: &'static str,
        code: String,
        cx: &mut Context<Self>,
    ) {
        if session_id.is_empty() {
            return;
        }
        // Reuse the current terminal if it exists and is idle; otherwise open a new one.
        let idle_tid = self
            .current_terminal_id()
            .filter(|tid| self.terminals.iter().any(|t| &t.id == tid && !t.busy));

        self.running_codeblocks.insert(
            run_key.clone(),
            CodeBlockRun {
                terminal_id: idle_tid.clone().unwrap_or_default(),
                run_id: String::new(),
            },
        );

        let mut params = json!({
            "sessionId": session_id,
            "code": code,
            "shell": shell,
        });
        if let Some(tid) = idle_tid {
            params["terminalId"] = json!(tid);
        }
        if let Some(cwd) = self.active_cwd.as_deref().filter(|c| !c.is_empty()) {
            params["cwd"] = json!(cwd);
        }

        self.client.call(format!("terminal.run:{run_key}"), "terminal.run", params);
        cx.notify();
    }

    fn stop_codeblock(&mut self, run_key: &str, cx: &mut Context<Self>) {
        if let Some(run) = self.running_codeblocks.remove(run_key) {
            if !run.terminal_id.is_empty() {
                self.client.call(
                    "terminal.stop",
                    "terminal.stop",
                    json!({ "terminalId": run.terminal_id }),
                );
            }
            cx.notify();
        }
    }

    // -----------------------------------------------------------------------
    // Image viewing, context menu & clipboard
    // -----------------------------------------------------------------------

    fn open_image_lightbox(
        &mut self,
        path: PathBuf,
        title: String,
        tool_id: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.open_media_preview(path, title, MediaKind::Image, None, None, tool_id, cx);
    }

    #[allow(clippy::too_many_arguments)]
    fn open_media_preview(
        &mut self,
        path: PathBuf,
        title: String,
        kind: MediaKind,
        mime_type: Option<String>,
        size_bytes: Option<u64>,
        tool_id: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let natural_size = if kind == MediaKind::Image {
            image::image_dimensions(&path).ok()
        } else {
            None
        };
        let resolved_size = size_bytes.or_else(|| std::fs::metadata(&path).ok().map(|m| m.len()));
        self.context_menu = None;
        self.picker = None;
        self.lightbox = Some(ImageLightbox {
            opened_at: Instant::now(),
            path,
            title,
            kind,
            mime_type,
            size_bytes: resolved_size,
            tool_id,
            session: None,
            zoom: 1.0,
            natural_size,
            pan: point(px(0.), px(0.)),
            drag_start: None,
            dragged: false,
        });
        cx.notify();
    }

    fn adjust_lightbox_zoom(&mut self, factor: f32) {
        if let Some(lb) = &mut self.lightbox {
            let next = (lb.zoom * factor).clamp(0.25, 5.0);
            lb.zoom = (next * 100.0).round() / 100.0;
            if lb.zoom <= 1.0 {
                lb.pan = point(px(0.), px(0.));
            }
        }
    }

    fn set_lightbox_zoom(&mut self, zoom: f32) {
        if let Some(lb) = &mut self.lightbox {
            lb.zoom = zoom.clamp(0.25, 5.0);
            if lb.zoom <= 1.0 {
                lb.pan = point(px(0.), px(0.));
            }
        }
    }

    fn copy_image_to_clipboard(&mut self, path: &Path, cx: &mut Context<Self>) {
        match std::fs::read(path) {
            Ok(bytes) => {
                let fmt = image_format_for_path(path).unwrap_or(ImageFormat::Png);
                let image = Image::from_bytes(fmt, bytes);
                cx.write_to_clipboard(ClipboardItem::new_image(&image));
                self.toast("Copied image", false, cx);
            }
            Err(err) => {
                self.toast(format!("Failed to read image: {err}"), true, cx);
            }
        }
    }

    fn open_image_menu(
        &mut self,
        position: Point<Pixels>,
        path: PathBuf,
        title: String,
        tool_id: Option<String>,
        in_lightbox: bool,
        cx: &mut Context<Self>,
    ) {
        let path_str = path.to_string_lossy().to_string();
        #[cfg(target_os = "windows")]
        let reveal_label = "Reveal in Explorer";
        #[cfg(target_os = "macos")]
        let reveal_label = "Reveal in Finder";
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        let reveal_label = "Open containing folder";

        let mut entries = Vec::new();
        if !in_lightbox {
            entries.push(icon_item(
                Icon::MagnifyingGlass,
                "View fullscreen",
                None,
                MenuAction::OpenImageLightbox {
                    path: path.clone(),
                    title,
                    tool_id: tool_id.clone(),
                },
            ));
        }
        entries.push(icon_item(Icon::Copy, "Copy image", None, MenuAction::CopyImage(path.clone())));
        entries.push(icon_item(
            Icon::Copy,
            "Copy file path",
            None,
            MenuAction::CopyText(path_str, "path"),
        ));
        entries.push(MenuEntry::Separator);
        entries.push(item("Open in default app", None, MenuAction::OpenPathExternal(path.clone())));
        entries.push(icon_item(
            Icon::Folder,
            reveal_label,
            None,
            MenuAction::RevealInFolder(path),
        ));
        if let Some(tid) = tool_id {
            entries.push(MenuEntry::Separator);
            entries.push(icon_item(
                Icon::Terminal,
                "Open tool log in terminal",
                None,
                MenuAction::OpenToolTerminal(tid),
            ));
        }
        self.open_menu(position, entries, None, cx);
    }

    // -----------------------------------------------------------------------
    // Caches
    // -----------------------------------------------------------------------

    fn parsed(&self, content: &str, streaming: bool) -> Rc<Vec<MdBlock>> {
        let mut h = DefaultHasher::new();
        content.hash(&mut h);
        streaming.hash(&mut h);
        let key = h.finish();
        let mut cache = self.md_cache.borrow_mut();
        if cache.len() > 512 {
            cache.clear();
        }
        cache.entry(key).or_insert_with(|| Rc::new(parse_markdown(content, streaming))).clone()
    }

    // -----------------------------------------------------------------------
    // Rendering: content
    // -----------------------------------------------------------------------

    fn rich_text(&self, key: String, group: u8, spans: &[InlineSpan], cx: &mut Context<Self>) -> AnyElement {
        let section_id = section_id_from_key(&key);
        let (cwd, section_path) = self.link_base(section_id.as_deref());
        let session = self.active_session_id.as_deref();
        let look = |t: &file_chips::FileTarget| Some(file_chips::look_up_session_file(session, &t.path, cwd.as_deref(), section_path.as_deref()));
        let rich = rich_from_inlines_with(spans, &look);
        let (chips, dashed): (Vec<_>, Vec<_>) = rich.chips.into_iter().map(|(r, c, d)| ((r, c), d)).unzip();
        let icons = rich
            .icons
            .into_iter()
            .map(|(at, ic, color)| crate::selection::InlineIcon {
                at,
                path: ic.path().into(),
                color,
                size: px(file_chips::CHIP_ICON),
                inset: px(0.5),
            })
            .collect();
        let st = SelectableText::new(&self.selection, key, group, rich.text)
            .spans(rich.styles)
            .chips(chips)
            .dashed_chips(dashed)
            .icons(icons);
        let links = rich.links;
        let el = if links.is_empty() {
            st
        } else {
            let weak = cx.entity().downgrade();
            let mut ranges = Vec::with_capacity(links.len());
            let mut actions = Vec::with_capacity(links.len());
            let mut tips = Vec::with_capacity(links.len());
            for (r, a, t) in links {
                ranges.push(r);
                actions.push(a);
                tips.push(t);
            }
            st.link_tips(tips).links(ranges, move |ix, anchor, _window, cx| {
                if let Some(a) = actions.get(ix).cloned() {
                    let sec_id = section_id.clone();
                    let _ = weak.update(cx, |this, cx| this.run_link(a, sec_id, Some(anchor), cx));
                }
            })
        };
        div().w_full().min_w_0().child(el).into_any_element()
    }

    fn render_markdown_blocks(
        &self,
        key_prefix: &str,
        group: u8,
        session_id: &str,
        section_path: &str,
        content: &str,
        is_streaming: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let blocks = self.parsed(content, is_streaming);
        let children = self.render_md_block_list(&blocks, MdStyle::Reply, key_prefix, group, session_id, section_path, cx);

        div()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .text_size(px(13.5))
            .line_height(px(21.0))
            .text_color(colors::TEXT_PRIMARY())
            .children(children)
    }

    /// `blocks` drawn one under another: a reply's, a sent message's, or a quote's.
    #[allow(clippy::too_many_arguments)]
    fn render_md_block_list(
        &self,
        blocks: &[MdBlock],
        style: MdStyle,
        key_prefix: &str,
        group: u8,
        session_id: &str,
        section_path: &str,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let cwd = self
            .session_details
            .get(session_id)
            .and_then(|d| d.folder())
            .or_else(|| self.active_detail().and_then(|d| d.folder()));

        // Pre-collect explicit `![alt](src)` image paths so we never duplicate them
        // when the same file is also linked inline in a text block.
        let mut seen_image_paths: std::collections::HashSet<String> = std::collections::HashSet::new();
        for block in blocks.iter() {
            if let MdBlock::Image { src, .. } = block {
                if let Some(t) = file_chips::image_src_target(src) {
                    let look = file_chips::look_up_session_file(Some(session_id), &t.path, cwd, Some(section_path));
                    seen_image_paths.insert(normalize_path_cmp(&look.path.to_string_lossy()));
                }
            }
        }

        let mut children: Vec<AnyElement> = Vec::with_capacity(blocks.len());
        for (bidx, block) in blocks.iter().enumerate() {
            let key = format!("{key_prefix}:b{bidx}");
            let mut linked_spans: Option<&[InlineSpan]> = None;
            let el = match block {
                MdBlock::Heading { level, text } => {
                    // In a sent message headings step down so they don't dwarf the bubble (h1 is 1.15x its text).
                    let size = match (style, level) {
                        (MdStyle::Reply, 1) => px(18.0),
                        (MdStyle::Reply, 2) => px(15.5),
                        (MdStyle::Reply, _) => px(14.0),
                        (MdStyle::Sent, 1) => px(15.5),
                        (MdStyle::Sent, 2) => px(14.5),
                        (MdStyle::Sent, _) => px(13.5),
                    };
                    div()
                        .w_full()
                        .min_w_0()
                        .when(bidx > 0, |d| d.mt(px(if style == MdStyle::Sent { 3. } else { 6. })))
                        .text_size(size)
                        .line_height(size * 1.4)
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(colors::TEXT_PRIMARY())
                        .child(SelectableText::new(&self.selection, key.clone(), group, text.clone()))
                        .into_any_element()
                }
                MdBlock::Checkbox { line_index, checked, spans, depth } => {
                    linked_spans = Some(spans);
                    let (sid, spath, line, checked) = (session_id.to_string(), section_path.to_string(), *line_index, *checked);
                    div()
                        .w_full()
                        .min_w_0()
                        .pl(px(*depth as f32 * 22.0))
                        .flex()
                        .items_start()
                        .gap(px(9.0))
                        .child(
                            div()
                                .id(SharedString::from(format!("cb-{}-{}", spath, line)))
                                .flex_shrink_0()
                                .mt(px(2.0))
                                .size(px(16.0))
                                .rounded(px(4.0))
                                .border_1()
                                .border_color(if checked { colors::ACCENT_GREEN() } else { colors::BORDER_STRONG() })
                                .bg(if checked { pill_bg(colors::ACCENT_GREEN()) } else { colors::BG_SURFACE() })
                                .hover(|s| s.border_color(colors::ACCENT_GREEN()))
                                .flex()
                                .items_center()
                                .justify_center()
                                .text_color(colors::ACCENT_GREEN())
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _ev, _w, _cx| {
                                    this.client.call(
                                        "section.toggleCheckbox",
                                        "section.toggleCheckbox",
                                        json!({ "sessionId": sid, "sectionPath": spath, "line": line, "checked": !checked }),
                                    );
                                }))
                                .when(checked, |d| d.child(icon(Icon::Check, 11.0, colors::ACCENT_GREEN()))),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .when(checked, |d| d.text_color(colors::TEXT_SECONDARY()))
                                .child(self.rich_text(key.clone(), group, spans, cx)),
                        )
                        .into_any_element()
                }
                MdBlock::ListItem { depth, marker, spans } => {
                    linked_spans = Some(spans);
                    self.render_list_item(key.clone(), group, *depth, *marker, spans, cx)
                }
                MdBlock::Table { align, header, rows } => self.render_md_table(key.clone(), group, align, header, rows, cx),
                MdBlock::CodeBlock { lang, code } => self.render_code_block(session_id, key.clone(), group, lang, code, cx),
                MdBlock::Mermaid { code } => self.render_mermaid_block(session_id, key.clone(), group, code, cx),
                MdBlock::SvgFence { lang, code, phase } => self.render_svg_block(session_id, key.clone(), group, lang, code, *phase, cx),
                MdBlock::Visual { spec } => self.render_visual_block(session_id, section_path, key.clone(), group, spec, cx),
                MdBlock::Image { alt, src } => self.render_markdown_image(session_id, section_path, &key, alt, src, None, cx),
                MdBlock::Svg { code } => self.render_inline_svg(&key, code, cx),
                MdBlock::Paragraph { spans } => {
                    linked_spans = Some(spans);
                    self.rich_text(key.clone(), group, spans, cx)
                }
                MdBlock::Sub { spans } => div()
                    .w_full()
                    .min_w_0()
                    .mt(px(-4.0))
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_MUTED())
                    .child(self.rich_text(key.clone(), group, spans, cx))
                    .into_any_element(),
                MdBlock::Quote { blocks: inner } => {
                    let held = self.render_md_block_list(inner, style, &key, group, session_id, section_path, cx);
                    div()
                        .w_full()
                        .min_w_0()
                        .pl(px(10.0))
                        .border_l_2()
                        .border_color(colors::BORDER_STRONG())
                        .text_color(colors::TEXT_SECONDARY())
                        .flex()
                        .flex_col()
                        .gap(px(if style == MdStyle::Sent { 6. } else { 8. }))
                        .children(held)
                        .into_any_element()
                }
                MdBlock::StreamingPending => typing_dots(SharedString::from(key.clone())).into_any_element(),
            };
            children.push(el);

            // Auto-embed local image/SVG files linked inside text blocks right below that block,
            // with a hover close button so users can dismiss any unwanted preview.
            if let Some(spans) = linked_spans {
                let mut linked = Vec::new();
                collect_linked_image_urls(spans, &mut linked);
                for (lidx, (label, url)) in linked.into_iter().enumerate() {
                    // Missing files say so on their chip; no preview for them.
                    let Some(target) = file_chips::file_link_target(&url) else { continue };
                    let look = file_chips::look_up_session_file(Some(session_id), &target.path, cwd, Some(section_path));
                    if !look.exists || look.dir || !is_image_extension(&look.path) {
                        continue;
                    }
                    let path = look.path;
                    let norm = normalize_path_cmp(&path.to_string_lossy());
                    if !seen_image_paths.insert(norm.clone()) {
                        continue;
                    }
                    let dismiss_key = format!("link-embed:{key_prefix}:{norm}");
                    if self.dismissed_link_embeds.contains(&dismiss_key) {
                        continue;
                    }
                    let embed_key = format!("{key}:linkimg{lidx}");
                    children.push(self.render_markdown_image(
                        session_id,
                        section_path,
                        &embed_key,
                        &label,
                        &url,
                        Some(dismiss_key),
                        cx,
                    ));
                }
            }
        }
        children
    }

    fn svg_file_cache_key(path: &Path) -> u64 {
        let mut h = DefaultHasher::new();
        0x5356_4746_u64.hash(&mut h);
        path.hash(&mut h);
        if let Ok(meta) = std::fs::metadata(path) {
            meta.len().hash(&mut h);
            if let Ok(modified) = meta.modified() {
                if let Ok(dur) = modified.duration_since(std::time::UNIX_EPOCH) {
                    dur.as_nanos().hash(&mut h);
                }
            }
        }
        h.finish()
    }

    /// Returns a cached multi-frame `RenderImage` if `path` is a SMIL-animated SVG.
    /// Static SVGs return `None` so Option A (`gpui::img(path)`) renders them directly.
    /// Uses two-stage progressive rasterization: frame 0 renders immediately (~15ms)
    /// for instant feedback during live edits, followed by a cancellable parallel
    /// multi-frame bake once edits settle.
    fn animated_svg_for_path(&self, path: &Path, cx: &mut Context<Self>) -> Option<Arc<RenderImage>> {
        let is_svg = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("svg"));
        if !is_svg || !path.is_file() {
            return None;
        }
        let cache_key = Self::svg_file_cache_key(path);
        if let Some(entry) = self.svg_cache.borrow().get(&cache_key) {
            return match entry {
                SvgCacheEntry::Ready(img) => Some(img.clone()),
                SvgCacheEntry::Loading => self.svg_last_image.borrow().get(path).cloned(),
                SvgCacheEntry::Static | SvgCacheEntry::Failed => None,
            };
        }

        // Cancel any in-flight multi-frame bake for an older version of this file.
        let path_owned = path.to_path_buf();
        let cancel = Arc::new(AtomicBool::new(false));
        if let Some(prev) = self
            .svg_cancel_tokens
            .borrow_mut()
            .insert(path_owned.clone(), cancel.clone())
        {
            prev.store(true, Ordering::Relaxed);
        }

        self.svg_cache
            .borrow_mut()
            .insert(cache_key, SvgCacheEntry::Loading);
        let fallback_img = self.svg_last_image.borrow().get(path).cloned();

        cx.spawn(async move |this, cx| {
            // Stage 1: read file and render frame 0 immediately (~15ms).
            let p1 = path_owned.clone();
            let stage1 = cx
                .background_executor()
                .spawn(async move {
                    let Ok(svg_text) = std::fs::read_to_string(&p1) else {
                        return (None, SvgCacheEntry::Failed);
                    };
                    if !has_smil_animation(&svg_text) {
                        return (None, SvgCacheEntry::Static);
                    }
                    let preview = rasterize_smil_first_frame(&svg_text);
                    match preview {
                        Some(img) => (Some(svg_text), SvgCacheEntry::Ready(img)),
                        None => (None, SvgCacheEntry::Static),
                    }
                })
                .await;

            let (svg_text_opt, entry1) = stage1;
            if cancel.load(Ordering::Relaxed) {
                return;
            }
            let _ = this.update(cx, |app, cx| {
                let mut cache = app.svg_cache.borrow_mut();
                if cache.len() > 64 {
                    cache.clear();
                }
                if let SvgCacheEntry::Ready(img) = &entry1 {
                    app.svg_last_image
                        .borrow_mut()
                        .insert(path_owned.clone(), img.clone());
                }
                let notify = matches!(entry1, SvgCacheEntry::Ready(_));
                cache.insert(cache_key, entry1);
                if notify {
                    cx.notify();
                }
            });

            // Stage 2: brief settle so rapid slider drags only render frame 0,
            // then bake the full SMIL loop in parallel across CPU cores.
            let Some(svg_text) = svg_text_opt else { return };
            if crate::theme::reduce_motion() {
                return;
            }
            cx.background_executor().timer(Duration::from_millis(80)).await;
            if cancel.load(Ordering::Relaxed) {
                return;
            }
            let cancel_bg = cancel.clone();
            let full_img = cx
                .background_executor()
                .spawn(async move { rasterize_smil_svg_cancellable(&svg_text, &cancel_bg) })
                .await;
            if cancel.load(Ordering::Relaxed) {
                return;
            }
            if let Some(img) = full_img {
                let _ = this.update(cx, |app, cx| {
                    app.svg_last_image
                        .borrow_mut()
                        .insert(path_owned.clone(), img.clone());
                    app.svg_cache
                        .borrow_mut()
                        .insert(cache_key, SvgCacheEntry::Ready(img));
                    cx.notify();
                });
            }
        })
        .detach();
        fallback_img
    }

    fn render_visual_image(
        &self,
        id: SharedString,
        src: &str,
        title: String,
        cwd: Option<&str>,
        section_path: &str,
        max_h_px: f32,
        fixed_square: Option<f32>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let resolved = resolve_markdown_media_path_for_section(src, cwd, Some(section_path));
        let Some(path) = resolved.filter(|p| p.is_file()) else {
            return div()
                .px(px(10.0))
                .py(px(14.0))
                .rounded(px(6.0))
                .bg(colors::BG_VOID())
                .border_1()
                .border_color(colors::BORDER_SUBTLE())
                .text_size(px(11.0))
                .text_color(colors::TEXT_MUTED())
                .child(format!("Missing image: {src}"))
                .into_any_element();
        };

        let animated = self.animated_svg_for_path(&path, cx);
        let img_el: AnyElement = if let Some(render_img) = animated {
            let mut el = img(render_img).id(id.clone()).object_fit(ObjectFit::Contain);
            if let Some(sz) = fixed_square {
                el = el.size(px(sz));
            } else {
                el = el.max_w_full().max_h(px(max_h_px));
            }
            el.into_any_element()
        } else {
            let mut el = img(path.clone())
                .id(id.clone())
                .object_fit(ObjectFit::Contain)
                .with_fallback(|| {
                    div()
                        .px(px(10.0))
                        .py(px(8.0))
                        .text_size(px(11.0))
                        .text_color(colors::TEXT_MUTED())
                        .child("Image unavailable")
                        .into_any_element()
                });
            if let Some(sz) = fixed_square {
                el = el.size(px(sz));
            } else {
                el = el.max_w_full().max_h(px(max_h_px));
            }
            el.into_any_element()
        };

        let path_click = path.clone();
        let title_click = title;
        div()
            .id(SharedString::from(format!("{id}-wrap")))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(6.0))
            .overflow_hidden()
            .cursor_pointer()
            .on_click(cx.listener(move |this, _ev, _w, cx| {
                this.open_image_lightbox(
                    path_click.clone(),
                    title_click.clone(),
                    None,
                    cx,
                );
            }))
            .child(img_el)
            .into_any_element()
    }

    fn render_visual_block(
        &self,
        session_id: &str,
        section_path: &str,
        key: String,
        group: u8,
        spec_raw: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let cwd = self
            .session_details
            .get(session_id)
            .and_then(|d| d.folder())
            .or_else(|| self.active_detail().and_then(|d| d.folder()));

        let Some(visual) = resolve_visual_spec(spec_raw, |rel| {
            resolve_markdown_media_path_for_section(rel, cwd, Some(section_path))
        }) else {
            return self.render_code_block(session_id, key, group, "json", spec_raw, cx);
        };

        let card_shell = || {
            div()
                .relative()
                .w_full()
                .min_w_0()
                .p(px(12.0))
                .rounded(px(10.0))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(colors::BORDER_SUBTLE())
                .flex()
                .flex_col()
                .gap(px(10.0))
                .child(rim_light(0.05))
        };

        match visual {
            InlineVisual::Compare { title, tabs, items, strip } => {
                let has_tabs = !tabs.is_empty();
                let active_tab = if has_tabs {
                    self.visual_tabs
                        .get(&key)
                        .copied()
                        .unwrap_or(0)
                        .min(tabs.len().saturating_sub(1))
                } else {
                    0
                };
                let active_items: &[crate::visual::CompareItem] = if has_tabs {
                    &tabs[active_tab].items
                } else {
                    &items
                };

                let header = (title.is_some() || tabs.len() > 1).then(|| {
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(10.0))
                        .flex_wrap()
                        .child(
                            div()
                                .text_size(px(12.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(colors::TEXT_PRIMARY())
                                .child(title.clone().unwrap_or_default()),
                        )
                        .when(tabs.len() > 1, |d| {
                            d.child(
                                div()
                                    .p(px(2.5))
                                    .rounded(px(7.0))
                                    .bg(colors::BG_VOID())
                                    .border_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .flex()
                                    .items_center()
                                    .gap(px(2.0))
                                    .children(tabs.iter().enumerate().map(|(ti, tab)| {
                                        let on = ti == active_tab;
                                        let key_c = key.clone();
                                        div()
                                            .id(SharedString::from(format!("vis-tab-{key}-{ti}")))
                                            .px(px(9.0))
                                            .py(px(3.0))
                                            .rounded(px(5.0))
                                            .cursor_pointer()
                                            .text_size(px(11.5))
                                            .font_weight(if on { FontWeight::MEDIUM } else { FontWeight::NORMAL })
                                            .when(on, |d| {
                                                d.bg(colors::BG_ELEVATED())
                                                    .text_color(colors::TEXT_PRIMARY())
                                            })
                                            .when(!on, |d| {
                                                d.text_color(colors::TEXT_MUTED())
                                                    .hover(|s| s.text_color(colors::TEXT_PRIMARY()))
                                            })
                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.visual_tabs.insert(key_c.clone(), ti);
                                                cx.notify();
                                            }))
                                            .child(tab.label.clone())
                                    })),
                            )
                        })
                });

                let panels = div()
                    .w_full()
                    .min_w_0()
                    .flex()
                    .gap(px(10.0))
                    .children(active_items.iter().enumerate().map(|(ii, item)| {
                        let item_title = if !item.label.is_empty() {
                            item.label.clone()
                        } else {
                            item.src.clone()
                        };
                        let img_el = self.render_visual_image(
                            SharedString::from(format!("vis-cmp-{key}-{active_tab}-{ii}")),
                            &item.src,
                            item_title,
                            cwd,
                            section_path,
                            260.0,
                            None,
                            cx,
                        );
                        div()
                            .flex_1()
                            .min_w_0()
                            .p(px(10.0))
                            .rounded(px(8.0))
                            .bg(colors::BG_ELEVATED())
                            .border_1()
                            .border_color(if item.accent {
                                tint(colors::ACCENT_GREEN(), 0.35)
                            } else {
                                colors::BORDER_SUBTLE()
                            })
                            .flex()
                            .flex_col()
                            .gap(px(8.0))
                            .when(!item.label.is_empty() || item.badge.is_some(), |d| {
                                d.child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .gap(px(6.0))
                                        .child(
                                            div()
                                                .truncate()
                                                .text_size(px(12.0))
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(colors::TEXT_PRIMARY())
                                                .child(item.label.clone()),
                                        )
                                        .when_some(item.badge.clone(), |d, badge| {
                                            d.child(
                                                div()
                                                    .flex_shrink_0()
                                                    .px(px(6.5))
                                                    .py(px(1.5))
                                                    .rounded(px(999.0))
                                                    .text_size(px(10.5))
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .bg(if item.accent {
                                                        pill_bg(colors::ACCENT_GREEN())
                                                    } else {
                                                        colors::BG_SURFACE()
                                                    })
                                                    .text_color(if item.accent {
                                                        colors::ACCENT_GREEN()
                                                    } else {
                                                        colors::TEXT_SECONDARY()
                                                    })
                                                    .child(badge),
                                            )
                                        }),
                                )
                            })
                            .child(img_el)
                            .when_some(item.caption.clone(), |d, cap| {
                                d.child(
                                    div()
                                        .text_size(px(11.0))
                                        .text_color(colors::TEXT_MUTED())
                                        .child(cap),
                                )
                            })
                    }));

                let strip_el = strip.filter(|s| !s.items.is_empty()).map(|s| {
                    div()
                        .w_full()
                        .p(px(10.0))
                        .rounded(px(8.0))
                        .bg(colors::BG_VOID())
                        .border_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .flex()
                        .flex_col()
                        .gap(px(8.0))
                        .when_some(s.title, |d, stitle| {
                            d.child(
                                div()
                                    .text_size(px(11.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::TEXT_SECONDARY())
                                    .child(stitle),
                            )
                        })
                        .child(
                            div()
                                .flex()
                                .items_end()
                                .flex_wrap()
                                .gap(px(16.0))
                                .children(s.items.iter().enumerate().map(|(si, it)| {
                                    let sz = it.size.unwrap_or(32.0).clamp(12.0, 128.0);
                                    let label = it.label.clone().unwrap_or_else(|| format!("{}px", sz as u32));
                                    let img_el = self.render_visual_image(
                                        SharedString::from(format!("vis-strip-{key}-{si}")),
                                        &it.src,
                                        label.clone(),
                                        cwd,
                                        section_path,
                                        sz,
                                        Some(sz),
                                        cx,
                                    );
                                    div()
                                        .flex()
                                        .flex_col()
                                        .items_center()
                                        .gap(px(4.0))
                                        .child(img_el)
                                        .child(
                                            div()
                                                .font_family(MONO_FONT)
                                                .text_size(px(10.0))
                                                .text_color(colors::TEXT_MUTED())
                                                .child(label),
                                        )
                                })),
                        )
                });

                card_shell()
                    .children(header)
                    .child(panels)
                    .children(strip_el)
                    .into_any_element()
            }

            InlineVisual::Carousel { title, slides } => {
                if slides.is_empty() {
                    return self.render_code_block(session_id, key, group, "json", spec_raw, cx);
                }
                let n = slides.len();
                let idx = self.visual_tabs.get(&key).copied().unwrap_or(0).min(n - 1);
                let slide = &slides[idx];
                let slide_title = if !slide.label.is_empty() {
                    slide.label.clone()
                } else {
                    format!("Slide {}", idx + 1)
                };
                let key_prev = key.clone();
                let key_next = key.clone();

                let img_el = self.render_visual_image(
                    SharedString::from(format!("vis-car-{key}-{idx}")),
                    &slide.src,
                    slide_title.clone(),
                    cwd,
                    section_path,
                    340.0,
                    None,
                    cx,
                );

                card_shell()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.0))
                                    .child(
                                        div()
                                            .text_size(px(12.5))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(colors::TEXT_PRIMARY())
                                            .child(title.unwrap_or_else(|| slide_title.clone())),
                                    )
                                    .when(n > 1, |d| {
                                        d.child(
                                            div()
                                                .font_family(MONO_FONT)
                                                .text_size(px(10.5))
                                                .text_color(colors::TEXT_MUTED())
                                                .child(format!("{}/{}", idx + 1, n)),
                                        )
                                    }),
                            )
                            .when(n > 1, |d| {
                                d.child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap(px(4.0))
                                        .child(
                                            icon_button(
                                                SharedString::from(format!("vis-prev-{key}")),
                                                Icon::ArrowLeft,
                                                12.0,
                                            )
                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                let prev = if idx == 0 { n - 1 } else { idx - 1 };
                                                this.visual_tabs.insert(key_prev.clone(), prev);
                                                cx.notify();
                                            })),
                                        )
                                        .child(
                                            icon_button(
                                                SharedString::from(format!("vis-next-{key}")),
                                                Icon::ArrowRight,
                                                12.0,
                                            )
                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.visual_tabs.insert(key_next.clone(), (idx + 1) % n);
                                                cx.notify();
                                            })),
                                        ),
                                )
                            }),
                    )
                    .child(
                        div()
                            .w_full()
                            .p(px(10.0))
                            .rounded(px(8.0))
                            .bg(colors::BG_ELEVATED())
                            .border_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .flex()
                            .flex_col()
                            .items_center()
                            .gap(px(8.0))
                            .child(img_el)
                            .when_some(slide.caption.clone(), |d, cap| {
                                d.child(
                                    div()
                                        .w_full()
                                        .text_size(px(11.5))
                                        .text_color(colors::TEXT_SECONDARY())
                                        .child(cap),
                                )
                            }),
                    )
                    .when(n > 1, |d| {
                        d.child(
                            div()
                                .flex()
                                .items_center()
                                .flex_wrap()
                                .gap(px(4.0))
                                .children(slides.iter().enumerate().map(|(si, sl)| {
                                    let on = si == idx;
                                    let key_c = key.clone();
                                    let lbl = if !sl.label.is_empty() {
                                        sl.label.clone()
                                    } else {
                                        format!("{}", si + 1)
                                    };
                                    div()
                                        .id(SharedString::from(format!("vis-slide-{key}-{si}")))
                                        .px(px(8.0))
                                        .py(px(3.0))
                                        .rounded(px(999.0))
                                        .cursor_pointer()
                                        .text_size(px(11.0))
                                        .when(on, |d| {
                                            d.bg(pill_bg(colors::ACCENT_GREEN()))
                                                .text_color(colors::ACCENT_GREEN())
                                        })
                                        .when(!on, |d| {
                                            d.bg(colors::BG_ELEVATED())
                                                .text_color(colors::TEXT_MUTED())
                                                .hover(|s| s.text_color(colors::TEXT_PRIMARY()))
                                        })
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            this.visual_tabs.insert(key_c.clone(), si);
                                            cx.notify();
                                        }))
                                        .child(lbl)
                                })),
                        )
                    })
                    .into_any_element()
            }

            InlineVisual::Metrics { title, items } => {
                card_shell()
                    .when_some(title, |d, t| {
                        d.child(
                            div()
                                .text_size(px(12.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(colors::TEXT_PRIMARY())
                                .child(t),
                        )
                    })
                    .child(
                        div()
                            .w_full()
                            .flex()
                            .flex_wrap()
                            .gap(px(8.0))
                            .children(items.into_iter().map(|m| {
                                let accent = m.tone.color();
                                div()
                                    .flex_1()
                                    .min_w(px(120.0))
                                    .p(px(10.0))
                                    .rounded(px(8.0))
                                    .bg(colors::BG_ELEVATED())
                                    .border_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .flex()
                                    .flex_col()
                                    .gap(px(4.0))
                                    .child(
                                        div()
                                            .text_size(px(10.5))
                                            .text_color(colors::TEXT_MUTED())
                                            .child(m.label),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_baseline()
                                            .gap(px(6.0))
                                            .child(
                                                div()
                                                    .font_family(MONO_FONT)
                                                    .text_size(px(16.0))
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(accent)
                                                    .child(m.value),
                                            )
                                            .when_some(m.delta, |d, delta| {
                                                d.child(
                                                    div()
                                                        .px(px(5.0))
                                                        .py(px(1.0))
                                                        .rounded(px(4.0))
                                                        .bg(pill_bg(accent))
                                                        .font_family(MONO_FONT)
                                                        .text_size(px(10.0))
                                                        .text_color(accent)
                                                        .child(delta),
                                                )
                                            }),
                                    )
                            })),
                    )
                    .into_any_element()
            }

            InlineVisual::Chart { title, unit, bars } => {
                let max_val = bars
                    .iter()
                    .map(|b| b.value.abs())
                    .fold(0.0_f64, f64::max)
                    .max(1e-9);
                card_shell()
                    .when_some(title, |d, t| {
                        d.child(
                            div()
                                .text_size(px(12.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(colors::TEXT_PRIMARY())
                                .child(t),
                        )
                    })
                    .child(
                        div()
                            .w_full()
                            .flex()
                            .flex_col()
                            .gap(px(7.0))
                            .children(bars.into_iter().map(|b| {
                                let frac = (b.value.abs() / max_val).clamp(0.02, 1.0) as f32;
                                let bar_col = b.tone.bar_color();
                                let val_str = b
                                    .display
                                    .unwrap_or_else(|| format_chart_value(b.value, unit.as_deref()));
                                div()
                                    .w_full()
                                    .flex()
                                    .items_center()
                                    .gap(px(10.0))
                                    .child(
                                        div()
                                            .w(px(120.0))
                                            .flex_shrink_0()
                                            .truncate()
                                            .text_size(px(11.5))
                                            .text_color(colors::TEXT_SECONDARY())
                                            .child(b.label),
                                    )
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .h(px(10.0))
                                            .rounded(px(5.0))
                                            .bg(colors::BG_VOID())
                                            .overflow_hidden()
                                            .child(
                                                div()
                                                    .h_full()
                                                    .w(relative(frac))
                                                    .rounded(px(5.0))
                                                    .bg(bar_col),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .w(px(68.0))
                                            .flex_shrink_0()
                                            .flex()
                                            .justify_end()
                                            .font_family(MONO_FONT)
                                            .text_size(px(11.0))
                                            .text_color(colors::TEXT_PRIMARY())
                                            .child(val_str),
                                    )
                            })),
                    )
                    .into_any_element()
            }

            InlineVisual::Table { title, columns, rows } => {
                card_shell()
                    .when_some(title, |d, t| {
                        d.child(
                            div()
                                .text_size(px(12.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(colors::TEXT_PRIMARY())
                                .child(t),
                        )
                    })
                    .child(
                        div()
                            .w_full()
                            .rounded(px(8.0))
                            .border_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .overflow_hidden()
                            .flex()
                            .flex_col()
                            .when(!columns.is_empty(), |d| {
                                d.child(
                                    div()
                                        .w_full()
                                        .px(px(10.0))
                                        .py(px(6.5))
                                        .bg(colors::BG_ELEVATED())
                                        .border_b_1()
                                        .border_color(colors::BORDER_SUBTLE())
                                        .flex()
                                        .items_center()
                                        .gap(px(10.0))
                                        .children(columns.iter().map(|col| {
                                            div()
                                                .flex_1()
                                                .min_w_0()
                                                .truncate()
                                                .text_size(px(11.0))
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(colors::TEXT_SECONDARY())
                                                .child(col.clone())
                                        })),
                                )
                            })
                            .children(rows.into_iter().enumerate().map(|(ri, row)| {
                                div()
                                    .w_full()
                                    .px(px(10.0))
                                    .py(px(6.0))
                                    .when(ri > 0, |d| {
                                        d.border_t_1().border_color(colors::BORDER_SUBTLE())
                                    })
                                    .flex()
                                    .items_center()
                                    .gap(px(10.0))
                                    .children(row.into_iter().enumerate().map(|(ci, cell)| {
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .truncate()
                                            .text_size(px(12.0))
                                            .text_color(if ci == 0 {
                                                colors::TEXT_PRIMARY()
                                            } else {
                                                colors::TEXT_SECONDARY()
                                            })
                                            .child(cell)
                                    }))
                            })),
                    )
                    .into_any_element()
            }
        }
    }

    fn render_markdown_image(
        &self,
        session_id: &str,
        section_path: &str,
        key: &str,
        alt: &str,
        src: &str,
        dismiss_key: Option<String>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let cwd = self
            .session_details
            .get(session_id)
            .and_then(|d| d.folder())
            .or_else(|| self.active_detail().and_then(|d| d.folder()));
        let target = file_chips::image_src_target(src);
        let look = target.as_ref().map(|t| file_chips::look_up_session_file(Some(session_id), &t.path, cwd, Some(section_path)));
        let card_name = || {
            if !alt.is_empty() {
                alt.to_string()
            } else {
                target.as_ref().map(|t| file_chips::file_base_name(&t.path)).unwrap_or_else(|| src.to_string())
            }
        };
        // A picture still on its way from the linked device that has it: its name, quietly, until it lands.
        if look.as_ref().is_some_and(|l| l.pending) {
            return div()
                .text_size(px(12.5))
                .text_color(colors::TEXT_MUTED())
                .child(card_name())
                .into_any_element();
        }
        // A local picture that isn't there, or isn't a picture: a quiet card that says so.
        if let Some(look) = look.as_ref().filter(|l| !l.dir) {
            let reason = if !look.exists {
                Some(file_chips::FileUnavailable::Missing)
            } else if !look.real_image && is_image_extension(&look.path) {
                Some(file_chips::FileUnavailable::NotImage)
            } else {
                None
            };
            if let Some(reason) = reason {
                return file_chips::file_unavailable_card(
                    SharedString::from(format!("md-img-missing-{key}")),
                    card_name(),
                    reason,
                );
            }
        }
        let Some(path) = look.filter(|l| l.exists && !l.dir).map(|l| l.path) else {
            // Fallback: clickable link for a remote URL; anything else is plain text.
            let url = src.to_string();
            let label = if alt.is_empty() { src.to_string() } else { alt.to_string() };
            if file_chips::safe_web_url(&url).is_none() {
                return div().text_size(px(12.5)).text_color(colors::TEXT_MUTED()).child(label).into_any_element();
            }
            return div()
                .id(SharedString::from(format!("md-img-link-{key}")))
                .text_size(px(12.5))
                .text_color(colors::ACCENT_BLUE())
                .cursor_pointer()
                .on_click(cx.listener(move |this, _ev, _w, cx| {
                    this.run_link(LinkAction::Url(url.clone()), None, None, cx);
                }))
                .child(label)
                .into_any_element();
        };

        let title = if !alt.is_empty() {
            alt.to_string()
        } else {
            path.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("image")
                .to_string()
        };
        let animated = self.animated_svg_for_path(&path, cx);
        let is_animated = animated.as_ref().is_some_and(|r| r.frame_count() > 1);
        let pause_key = format!("img:{key}");
        let is_paused = is_animated && self.paused_animations.contains(&pause_key);
        let group_name = SharedString::from(format!("md-img-grp-{key}"));

        let img_el: AnyElement = if let Some(render_img) = animated {
            if is_paused {
                img(render_img)
                    .max_w_full()
                    .max_h(px(360.0))
                    .object_fit(ObjectFit::Contain)
                    .into_any_element()
            } else {
                img(render_img)
                    .id(SharedString::from(format!("md-img-anim-{key}")))
                    .max_w_full()
                    .max_h(px(360.0))
                    .object_fit(ObjectFit::Contain)
                    .into_any_element()
            }
        } else {
            img(path.clone())
                .id(SharedString::from(format!("md-img-el-{key}")))
                .max_w_full()
                .max_h(px(360.0))
                .object_fit(ObjectFit::Contain)
                .with_fallback({
                    // Looked like a picture but wouldn't decode.
                    let (id, name) = (SharedString::from(format!("md-img-bad-{key}")), title.clone());
                    move || file_chips::file_unavailable_card(id.clone(), name.clone(), file_chips::FileUnavailable::NotImage)
                })
                .into_any_element()
        };

        let path_click = path.clone();
        let title_click = title.clone();
        let path_menu = path.clone();
        let title_menu = title.clone();
        let drag_payload = DragMediaFile {
            path: path.clone(),
            title: title.clone(),
        };

        div()
            .id(SharedString::from(format!("md-img-{key}")))
            .group(group_name.clone())
            .relative()
            .max_w_full()
            .rounded(px(8.0))
            .bg(colors::BG_VOID())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .hover(|s| s.border_color(colors::BORDER_STRONG()))
            .overflow_hidden()
            .cursor_pointer()
            .flex()
            .flex_col()
            .items_start()
            .on_drag(drag_payload, |drag, grab, _window, cx| {
                let title = drag.title.clone();
                cx.new(|_| DragMediaPreview { title, grab })
            })
            .on_click(cx.listener(move |this, _ev, _w, cx| {
                this.open_image_lightbox(path_click.clone(), title_click.clone(), None, cx);
            }))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                    this.open_image_menu(
                        ev.position,
                        path_menu.clone(),
                        title_menu.clone(),
                        None,
                        false,
                        cx,
                    );
                    cx.stop_propagation();
                }),
            )
            .child(
                div()
                    .w_full()
                    .p(px(8.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(img_el),
            )
            .when(is_animated, |d| {
                let right_px = if dismiss_key.is_some() { 40.0 } else { 8.0 };
                d.child(self.render_anim_pause_button(
                    SharedString::from(format!("md-img-pause-{key}")),
                    group_name.clone(),
                    pause_key,
                    is_paused,
                    right_px,
                    cx,
                ))
            })
            .when_some(dismiss_key, |d, dk| {
                d.child(self.render_embed_close_button(
                    SharedString::from(format!("md-img-close-{key}")),
                    group_name,
                    dk,
                    cx,
                ))
            })
            .into_any_element()
    }

    fn render_embed_close_button(
        &self,
        id: SharedString,
        group_name: SharedString,
        dismiss_key: String,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        div()
            .id(id)
            .absolute()
            .top(px(8.0))
            .right(px(8.0))
            .size(px(26.0))
            .rounded(px(6.0))
            .bg(colors::BG_POPOVER())
            .border_1()
            .border_color(colors::BORDER_STRONG())
            .shadow_md()
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .opacity(0.0)
            .group_hover(group_name, |s| s.opacity(1.0))
            .hover(|s| s.bg(colors::BG_HOVER()))
            .tooltip(tooltip("Close preview", None))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |this, _ev, _w, cx| {
                this.dismissed_link_embeds.insert(dismiss_key.clone());
                cx.stop_propagation();
                cx.notify();
            }))
            .child(icon(Icon::X, 11.0, colors::TEXT_PRIMARY()))
            .into_any_element()
    }

    fn render_anim_pause_button(
        &self,
        id: SharedString,
        group_name: SharedString,
        pause_key: String,
        is_paused: bool,
        right_px: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let glyph: AnyElement = if is_paused {
            icon(Icon::PlayFill, 11.0, colors::TEXT_PRIMARY()).into_any_element()
        } else {
            div()
                .flex()
                .items_center()
                .justify_center()
                .gap(px(2.5))
                .child(div().w(px(2.5)).h(px(9.0)).rounded(px(1.0)).bg(colors::TEXT_PRIMARY()))
                .child(div().w(px(2.5)).h(px(9.0)).rounded(px(1.0)).bg(colors::TEXT_PRIMARY()))
                .into_any_element()
        };

        div()
            .id(id)
            .absolute()
            .top(px(8.0))
            .right(px(right_px))
            .size(px(26.0))
            .rounded(px(6.0))
            .bg(colors::BG_POPOVER())
            .border_1()
            .border_color(colors::BORDER_STRONG())
            .shadow_md()
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .opacity(if is_paused { 1.0 } else { 0.0 })
            .group_hover(group_name, |s| s.opacity(1.0))
            .hover(|s| s.bg(colors::BG_HOVER()))
            .tooltip(tooltip(
                if is_paused { "Play animation" } else { "Pause animation" },
                None,
            ))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |this, _ev, _w, cx| {
                if !this.paused_animations.remove(&pause_key) {
                    this.paused_animations.insert(pause_key.clone());
                }
                cx.stop_propagation();
                cx.notify();
            }))
            .child(glyph)
            .into_any_element()
    }

    fn render_inline_svg(&self, key: &str, code: &str, cx: &mut Context<Self>) -> AnyElement {
        let mut h = DefaultHasher::new();
        0x5356_4749_u64.hash(&mut h);
        code.hash(&mut h);
        let cache_key = h.finish();

        let state = self.svg_cache.borrow().get(&cache_key).cloned();
        if state.is_none() {
            self.svg_cache
                .borrow_mut()
                .insert(cache_key, SvgCacheEntry::Loading);
            let svg_code = code.to_string();
            cx.spawn(async move |this, cx| {
                let entry = cx
                    .background_executor()
                    .spawn(async move {
                        let res = if has_smil_animation(&svg_code) && crate::theme::reduce_motion() {
                            rasterize_smil_first_frame(&svg_code)
                        } else if has_smil_animation(&svg_code) {
                            rasterize_smil_svg(&svg_code)
                        } else {
                            rasterize_static_svg(svg_code.as_bytes())
                        };
                        match res {
                            Some(img) => SvgCacheEntry::Ready(img),
                            None => SvgCacheEntry::Failed,
                        }
                    })
                    .await;
                let _ = this.update(cx, |app, cx| {
                    let mut cache = app.svg_cache.borrow_mut();
                    if cache.len() > 64 {
                        cache.clear();
                    }
                    cache.insert(cache_key, entry);
                    cx.notify();
                });
            })
            .detach();
        }

        let is_animated = matches!(&state, Some(SvgCacheEntry::Ready(r)) if r.frame_count() > 1);
        let pause_key = format!("svg:{key}");
        let is_paused = is_animated && self.paused_animations.contains(&pause_key);
        let group_name = SharedString::from(format!("md-svg-grp-{key}"));

        let body: AnyElement = match state {
            Some(SvgCacheEntry::Ready(render_img)) => {
                if is_paused {
                    img(render_img)
                        .max_w_full()
                        .max_h(px(360.0))
                        .object_fit(ObjectFit::Contain)
                        .into_any_element()
                } else {
                    img(render_img)
                        .id(SharedString::from(format!("md-svg-el-{key}")))
                        .max_w_full()
                        .max_h(px(360.0))
                        .object_fit(ObjectFit::Contain)
                        .into_any_element()
                }
            }
            Some(SvgCacheEntry::Failed) => div()
                .px(px(12.0))
                .py(px(8.0))
                .text_size(px(11.5))
                .text_color(colors::TEXT_MUTED())
                .child("Unable to render inline SVG")
                .into_any_element(),
            _ => div()
                .px(px(12.0))
                .py(px(10.0))
                .text_size(px(11.5))
                .text_color(colors::TEXT_MUTED())
                .child("Rendering SVG…")
                .into_any_element(),
        };

        div()
            .id(SharedString::from(format!("md-svg-{key}")))
            .group(group_name.clone())
            .relative()
            .max_w_full()
            .rounded(px(8.0))
            .bg(colors::BG_VOID())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .overflow_hidden()
            .p(px(8.0))
            .flex()
            .items_center()
            .justify_center()
            .child(body)
            .when(is_animated, |d| {
                d.child(self.render_anim_pause_button(
                    SharedString::from(format!("md-svg-pause-{key}")),
                    group_name,
                    pause_key,
                    is_paused,
                    8.0,
                    cx,
                ))
            })
            .into_any_element()
    }

    fn render_code_block(&self, session_id: &str, key: String, group: u8, lang: &str, code: &str, cx: &mut Context<Self>) -> AnyElement {
        let hl = self.highlighted(lang, code, cx);
        let code_for_copy = code.to_string();
        let code_for_menu = code.to_string();
        let code_for_run = code.to_string();
        // A sent message's code is only shown: running it is for what an agent wrote.
        let run_shell = runnable_codeblock_shell(lang).filter(|_| !key.starts_with("msg:"));
        let run_key = format!("{session_id}:{}", key.trim_start_matches("pop:"));
        let active_run = self.running_codeblocks.get(&run_key).cloned();
        let is_running = active_run.is_some();
        let sid_for_run = session_id.to_string();
        let run_key_for_btn = run_key.clone();
        let run_key_for_menu = run_key.clone();
        let sid_for_menu = session_id.to_string();
        let code_for_menu_run = code.to_string();
        let st = SelectableText::new(&self.selection, key.clone(), group, hl.0.clone()).spans(hl.1.clone());
        div()
            .relative()
            .w_full()
            .min_w_0()
            .rounded(px(scale::RADIUS_CARD))
            .bg(colors::BG_VOID())
            .border_1()
            .border_color(if is_running { tint(colors::ACCENT_AMBER(), 0.45) } else { colors::BORDER_SUBTLE() })
            .overflow_hidden()
            .child(rim_light(0.05))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                    if let Some(shell) = run_shell {
                        let has_sel = this.selection.borrow().has_selection();
                        let running_now = this.running_codeblocks.contains_key(&run_key_for_menu);
                        let mut entries = vec![
                            if running_now {
                                MenuEntry::Item {
                                    icon: Some(Icon::StopFill),
                                    label: "Stop running".into(),
                                    hint: None,
                                    action: MenuAction::StopCodeBlock(run_key_for_menu.clone()),
                                    disabled: false,
                                    danger: true,
                                    checked: false,
                                }
                            } else {
                                icon_item(
                                    Icon::PlayFill,
                                    "Run in terminal",
                                    None,
                                    MenuAction::RunCodeBlock {
                                        session_id: sid_for_menu.clone(),
                                        run_key: run_key_for_menu.clone(),
                                        shell,
                                        code: code_for_menu_run.clone(),
                                    },
                                )
                            },
                            MenuEntry::Separator,
                            disabled_if(item("Copy", Some("Ctrl+C"), MenuAction::CopySelection), !has_sel),
                            icon_item(Icon::Copy, "Copy code", None, MenuAction::CopyText(code_for_menu.clone(), "code")),
                        ];
                        entries.push(item("Select All", Some("Ctrl+A"), MenuAction::SelectAllChat));
                        this.open_menu(ev.position, entries, None, cx);
                    } else {
                        this.open_text_menu(ev.position, None, "code", code_for_menu.clone(), cx);
                    }
                    cx.stop_propagation();
                }),
            )
            .child(
                div()
                    .w_full()
                    .px(px(12.0))
                    .py(px(5.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .bg(colors::BG_SURFACE())
                    .border_b_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .font_family(MONO_FONT)
                                    .text_size(px(10.5))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(if lang.is_empty() { "text".to_string() } else { lang.to_string() }),
                            )
                            .when_some(active_run.clone(), |d, run| {
                                let tid = run.terminal_id.clone();
                                d.child(
                                    div()
                                        .id(SharedString::from(format!("run-badge-{key}")))
                                        .flex()
                                        .items_center()
                                        .gap(px(5.0))
                                        .px(px(6.0))
                                        .py(px(1.0))
                                        .rounded(px(4.0))
                                        .bg(pill_bg(colors::ACCENT_AMBER()))
                                        .text_size(px(10.5))
                                        .text_color(colors::ACCENT_AMBER())
                                        .when(!tid.is_empty(), |el| {
                                            el.cursor_pointer()
                                                .tooltip(tooltip("Focus terminal", None))
                                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                    this.open_beside(ActiveTab::Terminal(tid.clone()), cx);
                                                }))
                                        })
                                        .child(pulse_dot(SharedString::from(format!("cb-p-{key}")), colors::ACCENT_AMBER()))
                                        .child("Running"),
                                )
                            }),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(4.0))
                            .when_some(run_shell, |d, shell| {
                                if is_running {
                                    d.child(
                                        icon_button_colored(
                                            SharedString::from(format!("stop-{key}")),
                                            Icon::StopFill,
                                            12.5,
                                            colors::ACCENT_RED(),
                                        )
                                        .bg(pill_bg(colors::ACCENT_RED()))
                                        .hover(|s| s.bg(tint(colors::ACCENT_RED(), 0.25)))
                                        .tooltip(tooltip("Stop", None))
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            this.stop_codeblock(&run_key_for_btn, cx);
                                        })),
                                    )
                                } else {
                                    d.child(
                                        icon_button_colored(
                                            SharedString::from(format!("run-{key}")),
                                            Icon::PlayFill,
                                            12.5,
                                            colors::ACCENT_GREEN(),
                                        )
                                        .hover(|s| s.bg(pill_bg(colors::ACCENT_GREEN())))
                                        .tooltip(tooltip("Run in terminal", None))
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            this.run_codeblock(
                                                sid_for_run.clone(),
                                                run_key_for_btn.clone(),
                                                shell,
                                                code_for_run.clone(),
                                                cx,
                                            );
                                        })),
                                    )
                                }
                            })
                            .child(
                                icon_button(SharedString::from(format!("copy-{key}")), Icon::Copy, 13.0)
                                    .tooltip(tooltip("Copy", None))
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.copy_with_toast(code_for_copy.clone(), "code", cx);
                                    })),
                            ),
                    ),
            )
            .child(
                div()
                    .id(SharedString::from(format!("code-scroll-{key}")))
                    .w_full()
                    .overflow_x_scroll()
                    .px(px(13.0))
                    .py(px(11.0))
                    .font_family(MONO_FONT)
                    .text_size(px(12.5))
                    .line_height(px(19.5))
                    .text_color(colors::TEXT_CODE())
                    .whitespace_nowrap()
                    .child(div().flex().child(div().flex_none().child(st))),
            )
            .into_any_element()
    }

    fn model_label(&self, mention: &Mention) -> String {
        mention
            .model
            .as_ref()
            .and_then(|id| self.models.iter().find(|m| &m.id == id))
            .map(crate::mentions::model_label)
            .or_else(|| mention.model.clone())
            .or_else(|| self.mention_for(&mention.agent).0.map(crate::mentions::model_label))
            .unwrap_or_else(|| "auto".into())
    }

    fn mention_reasoning_label(&self, mention: &Mention) -> Option<&'static str> {
        let model = mention
            .model
            .as_ref()
            .and_then(|id| self.models.iter().find(|m| &m.id == id))
            .or_else(|| self.mention_for(&mention.agent).0);
        if let Some(m) = model {
            if !m.supports_reasoning {
                return None;
            }
            return Some(m.clamp_reasoning(mention.reasoning.unwrap_or(m.default_reasoning)).label());
        }
        mention.reasoning.filter(|r| *r != ReasoningLevel::None).map(|r| r.label())
    }

    fn active_default_model_label(&self) -> Option<String> {
        let active_mention = self
            .active_detail()
            .and_then(|d| d.active_agents.first())
            .or_else(|| {
                self.active_session_id
                    .as_ref()
                    .and_then(|id| self.sessions.iter().find(|s| &s.id == id))
                    .and_then(|s| s.active_agents.first())
            });
        if let Some(m) = active_mention {
            return Some(self.model_label(m));
        }
        if let Some(raw) = self.active_live().and_then(|l| l.active_model.as_deref()) {
            let trimmed = raw.rsplit('/').next().unwrap_or(raw);
            if let Some(found) = self.models.iter().find(|m| m.id == raw || m.id == trimmed) {
                return Some(crate::mentions::model_label(found));
            }
            return Some(trimmed.to_string());
        }
        crate::protocol::default_model(&self.models).map(crate::mentions::model_label)
    }

    fn render_user_message(&self, msg: &UserMessage, cx: &mut Context<Self>) -> AnyElement {
        let session_id = self.active_session_id.as_deref().unwrap_or_default();
        let aliases = unique_aliases(&self.models);
        // Markdown (a heading, a list, code, a diagram) is drawn like a reply, mentions kept as chips;
        // plain prose keeps the bubble text below.
        let md = self.user_markdown(msg);
        // Each token once, files first (they outrank a model alias sharing
        // their first word), each a chip in its accent.
        let mut tokens: Vec<UserToken> = Vec::new();
        // A file token `@src/app.rs:12` reads like a reply's file chip: an
        // icon in place of the `@`, the name, the lines dimmed; struck
        // through when the file is gone.
        let file_labels: Vec<String> =
            if md.is_some() { Vec::new() } else { msg.files.iter().map(|f| f.label.clone()).collect() };
        let cwd = self.active_detail().and_then(|d| d.folder());
        // Model handles read as their pills' labels.
        let shown = self.message_display(&msg.text);
        let src = shown.text.as_str();
        let mut text = String::with_capacity(src.len());
        let mut last = 0;
        // Where text after each file chip moved to: (end in `src`, shift).
        let mut shifts: Vec<(usize, isize)> = Vec::new();
        for (r, label) in crate::input::file_token_ranges(src, &file_labels) {
            if shown.pills.iter().any(|p| p.start < r.end && r.start < p.end) {
                continue;
            }
            let Some(file) = msg.files.iter().find(|f| f.label == label) else { continue };
            let at = crate::input::file_token_lines(src, &r, &label);
            // A network share stays plain text: no chip, no lookup.
            if crate::util::is_non_local_path(&file.path) {
                continue;
            }
            let look = file_chips::look_up_session_file(self.active_session_id.as_deref(), &file.path, cwd, None);
            let accent = if !look.gone() { gpui::rgb(0xffffff) } else { colors::TEXT_MUTED() };
            text.push_str(&src[last..r.start]);
            last = r.end;
            let start = text.len();
            text.push_str(file_chips::CHIP_PAD);
            let icon_at = text.len();
            text.push_str(file_chips::CHIP_ICON_ROOM);
            let icon_r = icon_at..text.len();
            text.push_str(&label.replace(' ', "\u{a0}"));
            let suffix = at.as_ref().map(|(s, _)| {
                let sfx_start = text.len();
                text.push_str(&src[s.clone()]);
                sfx_start..text.len()
            });
            text.push_str(file_chips::CHIP_PAD);
            shifts.push((r.end, text.len() as isize - r.end as isize));
            let glyph = if look.dir {
                Icon::Folder
            } else if file_chips::is_image_name(&file.path) {
                Icon::Image
            } else {
                Icon::File
            };
            let tip: SharedString = look.path.to_string_lossy().into_owned().into();
            tokens.push(UserToken {
                range: start..text.len(),
                accent,
                suffix,
                link: Some(LinkAction::OpenFile(PathBuf::from(&file.path), at.map(|(_, l)| l))),
                icon: Some((icon_r, glyph)),
                missing: look.gone(),
                tip: Some((tip, look.gone().then_some(file_chips::FileUnavailable::Missing.label()))),
            });
        }
        text.push_str(&src[last..]);
        for p in &shown.pills {
            let shift = shifts.iter().rev().find(|(end, _)| *end <= p.start).map(|(_, d)| *d).unwrap_or(0);
            let start = (p.start as isize + shift) as usize;
            let range = start..start + p.end - p.start;
            // A device pill: what it is on hover, Devices on click (see device_pills.rs).
            if let Some(device_id) = crate::mentions::parse_device_handle(&p.handle) {
                tokens.push(UserToken {
                    range,
                    accent: colors::ACCENT_LEAF(),
                    suffix: None,
                    tip: Some((self.device_tip(&device_id).into(), None)),
                    link: Some(LinkAction::Device(device_id)),
                    icon: None,
                    missing: false,
                });
                continue;
            }
            let suffix = crate::input::pill_device_suffix(&text, &crate::mentions::Pill { start: range.start, end: range.end, handle: String::new() });
            // An instance pill: its title on hover, its tab on click.
            let instance = crate::mentions::parse_agent_handle(&p.handle);
            let tip = match &instance {
                Some(sub_id) => self.instance_title(sub_id).map(SharedString::from),
                None => crate::mentions::parse_model_handle(&p.handle)
                    .map(|h| self.mention_tip(&crate::mentions::mention_for_handle(&self.models, &h)).into()),
            };
            let link = match instance {
                Some(sub_id) => LinkAction::FocusTab(format!("{}:sub:{sub_id}", self.active_session_id.as_deref().unwrap_or_default())),
                None => LinkAction::ModelProfile(p.handle.clone()),
            };
            tokens.push(UserToken {
                range,
                accent: colors::ACCENT_BLUE(),
                suffix,
                link: Some(link),
                icon: None,
                missing: false,
                tip: tip.map(|t| (t, None)),
            });
        }
        // A typed `@Alias`: its routed model and reasoning on hover, its profile on click.
        let mut alias_seen: HashMap<String, usize> = HashMap::new();
        for (r, label) in mention_ranges(&text, &aliases) {
            if tokens.iter().any(|t| t.range.start < r.end && r.start < t.range.end) {
                continue;
            }
            let base = Self::base_alias(&label).to_lowercase();
            let nth = alias_seen.entry(base.clone()).or_insert(0);
            let m = msg.mentions.iter().filter(|m| Self::base_alias(&m.agent).eq_ignore_ascii_case(&base)).nth(*nth).cloned();
            *nth += 1;
            let m = m.unwrap_or_else(|| self.mentions_for(vec![(r.clone(), label.clone())]).remove(0));
            let handle = m.provider.clone().zip(m.model.clone()).map(|(provider, model)| {
                crate::mentions::format_model_handle(&crate::mentions::ModelHandle { provider, model, reasoning: m.reasoning })
            });
            tokens.push(UserToken {
                range: r,
                accent: colors::ACCENT_BLUE(),
                suffix: None,
                tip: handle.is_some().then(|| (self.mention_tip(&m).into(), None)),
                link: handle.map(LinkAction::ModelProfile),
                icon: None,
                missing: false,
            });
        }
        let text = &text;
        let macro_names = Self::all_macro_names(&self.macros);
        let att_names: Vec<String> = msg.attachments.iter().map(|a| a.name.clone()).collect();
        let kinds: [(Vec<Range<usize>>, Rgba); 3] = [
            (mention_ranges(text, &aliases).into_iter().map(|(r, _)| r).collect(), colors::ACCENT_BLUE()),
            (macro_ranges(text, &macro_names).into_iter().map(|(r, _)| r).collect(), colors::ACCENT_PURPLE()),
            (media_token_ranges(text, &att_names).into_iter().map(|(r, _)| r).collect(), colors::ACCENT_GREEN()),
        ];
        for (ranges, accent) in kinds {
            for r in ranges {
                if !tokens.iter().any(|t| t.range.start < r.end && r.start < t.range.end) {
                    tokens.push(UserToken { range: r, accent, suffix: None, link: None, icon: None, missing: false, tip: None });
                }
            }
        }
        tokens.sort_by_key(|t| t.range.start);
        let skip: Vec<Range<usize>> = tokens.iter().map(|t| t.range.clone()).collect();
        // Styled pieces, chips, icons and links all ride through the swatch insertion.
        #[derive(Clone)]
        enum Tag {
            Style(SpanStyle),
            Chip(gpui::Hsla, bool),
            Icon(Icon, gpui::Hsla),
            Link(LinkAction, Option<(SharedString, Option<&'static str>)>),
        }
        let mut tagged: Vec<(Range<usize>, Tag)> = Vec::new();
        for t in &tokens {
            let (r, accent) = (&t.range, t.accent);
            let is_subtle_file = !t.missing && matches!(t.link, Some(LinkAction::OpenFile(_, _)));
            let mut label = if is_subtle_file { subtle_chip_text() } else { chip_text(accent) };
            label.strikethrough = t.missing;
            match &t.suffix {
                Some(sfx) if matches!(t.link, Some(LinkAction::ModelProfile(_))) => {
                    tagged.push((r.start..sfx.start, Tag::Style(label)));
                    tagged.push((sfx.clone(), Tag::Style(crate::input::pill_device_text())));
                }
                Some(sfx) => {
                    tagged.push((r.start..sfx.start, Tag::Style(label)));
                    let mut st = if is_subtle_file { subtle_chip_suffix_text() } else { chip_suffix_text(accent) };
                    st.strikethrough = t.missing;
                    tagged.push((sfx.clone(), Tag::Style(st)));
                }
                None => tagged.push((r.clone(), Tag::Style(label))),
            }
            tagged.push((r.clone(), Tag::Chip(accent.into(), t.missing)));
            if let Some((icon_r, glyph)) = &t.icon {
                let icon_color = if is_subtle_file {
                    mix(colors::ACCENT_AMBER(), colors::TEXT_SECONDARY(), 0.35)
                } else {
                    accent
                };
                tagged.push((icon_r.clone(), Tag::Icon(*glyph, icon_color.into())));
            }
            if let Some(l) = &t.link {
                tagged.push((r.clone(), Tag::Link(l.clone(), t.tip.clone())));
            }
        }
        let (text, tagged, skip) = crate::prompt_link::nobreak_hyphens(text, &skip, &tagged);
        let (text, remapped, swatches) = insert_swatches(&text, &tagged, &skip);
        let mut spans: Vec<(Range<usize>, SpanStyle)> = Vec::new();
        let mut chips: Vec<(Range<usize>, gpui::Hsla)> = Vec::new();
        let mut dashed: Vec<bool> = Vec::new();
        let mut icons: Vec<crate::selection::InlineIcon> = Vec::new();
        let mut color_links: Vec<(Range<usize>, LinkAction, Option<(SharedString, Option<&'static str>)>)> = Vec::new();
        for (r, tag) in remapped {
            match tag {
                Tag::Style(st) => spans.push((r, st)),
                Tag::Chip(c, d) => {
                    chips.push((r, c));
                    dashed.push(d);
                }
                Tag::Icon(glyph, color) => icons.push(crate::selection::InlineIcon {
                    at: r,
                    path: glyph.path().into(),
                    color,
                    size: px(file_chips::CHIP_ICON),
                    inset: px(0.5),
                }),
                Tag::Link(l, tip) => color_links.push((r, l, tip)),
            }
        }
        for (full_r, sw_len, c) in swatches {
            let sw_r = full_r.start..full_r.start + sw_len;
            let raw = text[full_r.start + sw_len..full_r.end].to_string();
            spans.push((sw_r, SpanStyle { color: Some(rgba(c.to_u32()).into()), ..Default::default() }));
            color_links.push((full_r, LinkAction::Color { color: c, raw }, None));
        }
        spans.sort_by_key(|(r, _)| r.start);
        color_links.sort_by_key(|(r, ..)| r.start);
        let link_actions: Vec<LinkAction> = color_links.iter().map(|(_, a, _)| a.clone()).collect();
        let msg_key = format!("msg:{}", msg.id);
        let text_for_menu = shown.text.clone();
        let is_unread = msg.is_unread();
        // Read in the last moment: the amber "unread" edge fades out once.
        let just_read = !is_unread
            && msg.read_at.as_deref().and_then(elapsed_secs_since_rfc3339).is_some_and(|s| s <= 1);
        let can_send_now = self.can_manage_unread_message(msg) && msg.can_send_now();
        let is_own_unread = self.is_own_unread_message(msg);
        let active_sid = self.active_session_id.clone();
        let active_sub = self.active_subagent_id().map(str::to_string);
        let msg_id = msg.id.clone();
        let discord_author = msg.author.as_ref().filter(|a| a.via.as_deref() == Some("discord"));
        let is_editing = is_own_unread
            && self.editing_message.as_ref().is_some_and(|e| {
                active_sid.as_deref() == Some(e.session_id.as_str())
                    && active_sub == e.subagent_id
                    && e.message_id == msg_id
            });

        let sid_ctx = active_sid.clone();
        let sub_ctx = active_sub.clone();
        let id_ctx = msg_id.clone();
        let text_ctx = msg.text.clone();
        // Routed without an inline mention: who got it shows on hover.
        let route_tip = (shown.pills.is_empty() && mention_ranges(&shown.text, &aliases).is_empty() && !msg.mentions.is_empty())
            .then(|| msg.mentions.iter().map(|m| format!("To @{}", self.mention_tip(m))).collect::<Vec<_>>().join("
"));

        let md_el = md.as_ref().map(|m| self.render_user_markdown(&msg.id, m, cx));
        let bubble = div()
                    .max_w(relative_px(0.82))
                    // A diagram widens the bubble to its most.
                    .when(md.as_ref().is_some_and(|m| m.has_diagram), |d| d.w(relative_px(0.82)))
                    .min_w_0()
                    .px(px(14.0))
                    .py(px(10.0))
                    .rounded(px(10.0))
                    .bg(sent_bubble_bg())
                    .border_1()
                    .border_color(if is_unread {
                        tint(colors::ACCENT_AMBER(), 0.34)
                    } else {
                        sent_bubble_border()
                    })
                    .relative()
                    .when_some(route_tip, |d, tip| {
                        d.child(div().id(SharedString::from(format!("route-tip-{}", msg.id))).absolute().inset_0().tooltip(tooltip(tip, None)))
                    })
                    .when(just_read, |d| {
                        d.child(
                            div()
                                .absolute()
                                .inset_0()
                                .rounded(px(10.0))
                                .border_1()
                                .border_color(tint(colors::ACCENT_AMBER(), 0.5))
                                .with_animation(
                                    SharedString::from(format!("msg-read-{}", msg.id)),
                                    Animation::new(Duration::from_millis(220)).with_easing(ease_out),
                                    |d, t| d.opacity(1.0 - t),
                                ),
                        )
                    })
                    .flex()
                    .flex_col()
                    .gap(px(5.0))
                    .on_mouse_down(
                        MouseButton::Right,
                        cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                            // A device pill under the pointer: its own menu.
                            let device = {
                                let sel = this.selection.borrow();
                                sel.context_hit
                                    .as_ref()
                                    .filter(|h| h.key.as_ref() == msg_key)
                                    .and_then(|h| h.link)
                                    .and_then(|ix| match link_actions.get(ix) {
                                        Some(LinkAction::Device(id)) => Some(id.clone()),
                                        _ => None,
                                    })
                            };
                            if let Some(id) = device {
                                this.selection.borrow_mut().context_hit = None;
                                this.open_device_menu(&id, ev.position, cx);
                                cx.stop_propagation();
                                return;
                            }
                            if is_unread && (can_send_now || is_own_unread) {
                                if let Some(sid) = sid_ctx.clone() {
                                    let mut entries = Vec::new();
                                    if can_send_now {
                                        entries.push(icon_item(
                                            Icon::PaperPlaneRightFill,
                                            "Send now",
                                            None,
                                            MenuAction::MessageSendNow {
                                                session_id: sid.clone(),
                                                subagent_id: sub_ctx.clone(),
                                                message_id: id_ctx.clone(),
                                            },
                                        ));
                                    }
                                    if is_own_unread {
                                        entries.push(icon_item(
                                            Icon::PencilSimple,
                                            "Edit",
                                            None,
                                            MenuAction::MessageEdit {
                                                session_id: sid.clone(),
                                                subagent_id: sub_ctx.clone(),
                                                message_id: id_ctx.clone(),
                                                text: text_ctx.clone(),
                                            },
                                        ));
                                        entries.push(MenuEntry::Item {
                                            icon: Some(Icon::X),
                                            label: "Retract".into(),
                                            hint: None,
                                            action: MenuAction::MessageRetract {
                                                session_id: sid,
                                                subagent_id: sub_ctx.clone(),
                                                message_id: id_ctx.clone(),
                                            },
                                            disabled: false,
                                            danger: true,
                                            checked: false,
                                        });
                                    }
                                    entries.push(MenuEntry::Separator);
                                    entries.push(icon_item(
                                        Icon::Copy,
                                        "Copy message",
                                        None,
                                        MenuAction::CopyText(text_for_menu.clone(), "message"),
                                    ));
                                    this.open_menu(ev.position, entries, None, cx);
                                    cx.stop_propagation();
                                    return;
                                }
                            }
                            this.open_text_menu(ev.position, None, "message", text_for_menu.clone(), cx);
                            cx.stop_propagation();
                        }),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .text_size(px(11.0))
                            .text_color(colors::TEXT_MUTED())
                            .when_some(discord_author.filter(|_| msg.sender.as_deref() != Some("parent")), |d, a| {
                                // Their avatar needs an HTTP image loader the app doesn't have: their initial stands in.
                                d.child(
                                    div()
                                        .size(px(14.0))
                                        .flex_shrink_0()
                                        .rounded_full()
                                        .bg(tint(colors::TEXT_MUTED(), 0.2))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .text_size(px(8.0))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(colors::TEXT_SECONDARY())
                                        .child(a.name.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default()),
                                )
                            })
                            .child(
                                div()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::TEXT_SECONDARY())
                                    .child(if msg.sender.as_deref() == Some("parent") {
                                        "Parent Agent".to_string()
                                    } else if let Some(author) =
                                        msg.author.as_ref().filter(|a| a.kind == AuthorKind::Guest || a.via.as_deref() == Some("discord"))
                                    {
                                        author.name.clone()
                                    } else {
                                        "You".to_string()
                                    }),
                            )
                            .when(discord_author.is_some() && msg.sender.as_deref() != Some("parent"), |d| d.child("· Discord"))
                            .child(
                                // Time and ticks sit together; the tick button's
                                // padding should not widen the gap to the author.
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(2.0))
                                    .when(msg.no_follow_up, |d| {
                                        // Sent without follow-up: a quiet bell-slash, no banner.
                                        d.child(
                                            div()
                                                .id(SharedString::from(format!("msg-nfu-{}", msg.id)))
                                                .mr(px(2.0))
                                                .flex()
                                                .items_center()
                                                .tooltip(tooltip(message_actions::NO_FOLLOW_UP_LABEL, None))
                                                .child(icon(Icon::BellSlash, 11.0, colors::TEXT_MUTED())),
                                        )
                                    })
                                    .child(clock_local(&msg.timestamp))
                                    .when(msg.shows_delivery_ticks(), |d| d.child(self.delivery_ticks(msg, cx))),
                            ),
                    )
                    // Editing swaps the text for a field and the action row for
                    // Cancel / Save, in the same places: no box inside the bubble.
                    .when(is_editing, |d| {
                        d.child(div().w_full().min_w(px(240.0)).child(self.message_edit_input.clone())).child(
                            div()
                                .pt(px(2.0))
                                .flex()
                                .items_center()
                                .justify_end()
                                .gap(px(4.0))
                                .child(
                                    inline_action(SharedString::from(format!("msg-edit-cancel-{}", msg.id)), "Cancel", ActionTone::Quiet)
                                        .tooltip(tooltip("Cancel", Some("Esc")))
                                        .on_click(cx.listener(|this, _ev, _w, cx| {
                                            this.cancel_edit_unread_message(cx);
                                        })),
                                )
                                .child(
                                    inline_action(SharedString::from(format!("msg-edit-save-{}", msg.id)), "Save", ActionTone::Primary)
                                        .tooltip(tooltip("Save", Some("Enter")))
                                        .on_click(cx.listener(|this, _ev, _w, cx| {
                                            this.commit_edit_unread_message(cx);
                                        })),
                                ),
                        )
                    })
                    .when(!is_editing, |d| {
                        if let Some(el) = md_el {
                            return d.child(el);
                        }
                        d.child(
                            div()
                                .min_w_0()
                                // Room for chip padding at the edges, with the text kept in line.
                                .mx(-CHIP_PAD_X)
                                .px(CHIP_PAD_X)
                                .text_size(px(13.5))
                                .line_height(px(21.0))
                                .text_color(colors::TEXT_PRIMARY())
                                .child({
                                    let st = SelectableText::new(&self.selection, format!("msg:{}", msg.id), GROUP_CHAT, text)
                                        .spans(spans)
                                        .chips(chips)
                                        .dashed_chips(dashed)
                                        .icons(icons);
                                    if color_links.is_empty() {
                                        st
                                    } else {
                                        let weak = cx.entity().downgrade();
                                        let mut ranges = Vec::with_capacity(color_links.len());
                                        let mut actions = Vec::with_capacity(color_links.len());
                                        let mut tips = Vec::with_capacity(color_links.len());
                                        for (r, a, t) in color_links {
                                            ranges.push(r);
                                            actions.push(a);
                                            tips.push(t);
                                        }
                                        st.link_tips(tips).links(ranges, move |ix, anchor, _window, cx| {
                                            if let Some(a) = actions.get(ix).cloned() {
                                                let _ = weak.update(cx, |this, cx| this.run_link(a, None, Some(anchor), cx));
                                            }
                                        })
                                    }
                                }),
                        )
                    })
                    .when(!msg.attachments.is_empty(), |d| {
                        let cards: Vec<AnyElement> = msg
                            .attachments
                            .iter()
                            .map(|att| self.render_sent_attachment_preview(session_id, att, cx))
                            .collect();
                        d.child(div().flex().flex_wrap().gap(px(6.)).pt(px(2.)).children(cards))
                    })
;
        self.wrap_user_message(msg, is_editing, bubble, cx)
    }

    fn render_sent_attachment_preview(
        &self,
        session_id: &str,
        att: &MediaAttachment,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        // Of a session on another machine: a picture is fetched to be shown,
        // a video or sound (they can be big) only when it's clicked.
        let remote = session_files::is_remote_session(session_id) && session_files::is_upload(session_id, &att.path);
        let path = if remote && att.kind == MediaKind::Image {
            session_files::look_up_upload(session_id, &att.path).filter(|l| l.exists).map(|l| l.path).unwrap_or_default()
        } else {
            PathBuf::from(&att.path)
        };
        let fetch = remote.then(|| (session_id.to_string(), att.path.clone()));
        let title = att.name.clone();
        let kind = att.kind;
        let mime = att.mime_type.clone();
        let size = att.size_bytes;
        let thumb: AnyElement = if att.kind == MediaKind::Image && path.is_file() {
            div()
                .w(px(36.0))
                .h(px(36.0))
                .flex_shrink_0()
                .overflow_hidden()
                .rounded(px(4.0))
                .bg(colors::BG_ACTIVE())
                .flex()
                .items_center()
                .justify_center()
                .child(
                    img(path.clone())
                        .w(px(36.0))
                        .h(px(36.0))
                        .object_fit(ObjectFit::Cover)
                        .rounded(px(4.0)),
                )
                .into_any_element()
        } else {
            let badge = match att.kind {
                MediaKind::Image => "IMG",
                MediaKind::Video => "VID",
                MediaKind::Audio => "AUD",
            };
            div()
                .w(px(36.0))
                .h(px(36.0))
                .flex_shrink_0()
                .rounded(px(4.0))
                .bg(colors::BG_ACTIVE())
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(1.0))
                .child(icon(
                    if att.kind == MediaKind::Video { Icon::PlayFill } else { Icon::FileText },
                    11.0,
                    colors::ACCENT_GREEN(),
                ))
                .child(
                    div()
                        .text_size(px(8.5))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(colors::TEXT_MUTED())
                        .child(badge),
                )
                .into_any_element()
        };

        div()
            .id(SharedString::from(format!("sent-att-{}", att.id)))
            .flex()
            .items_center()
            .gap(px(8.0))
            .p(px(5.0))
            .pr(px(8.0))
            .rounded(px(7.0))
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .hover(|s| s.border_color(colors::BORDER_STRONG()).bg(colors::BG_HOVER()))
            .cursor_pointer()
            .tooltip(tooltip("Click to expand preview", None))
            .on_click(cx.listener(move |this, _ev, _w, cx| {
                let path = match &fetch {
                    None => path.clone(),
                    Some((session, there)) => {
                        let look = session_files::look_up_upload(session, there);
                        if let Some(found) = look.as_ref().filter(|l| l.exists) {
                            found.path.clone()
                        } else {
                            let gone = look.is_some_and(|l| l.gone());
                            if gone {
                                session_files::forget(session, there);
                                session_files::look_up_upload(session, there);
                            }
                            let text = if gone {
                                "Couldn't get it from the other device. Trying again\u{2026}"
                            } else {
                                "Getting it from the other device. Click again in a moment."
                            };
                            this.toast(text, gone, cx);
                            return;
                        }
                    }
                };
                this.open_media_preview(
                    path,
                    title.clone(),
                    kind,
                    Some(mime.clone()),
                    Some(size),
                    None,
                    cx,
                );
            }))
            .child(thumb)
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(1.0))
                    .child(
                        div()
                            .text_size(px(11.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(colors::TEXT_PRIMARY())
                            .child(att.name.clone()),
                    )
                    .child(
                        div()
                            .text_size(px(10.0))
                            .text_color(colors::TEXT_MUTED())
                            .child(format_bytes(att.size_bytes)),
                    ),
            )
            .into_any_element()
    }

    /// Who answered a section: the author the daemon stored with it. Sections
    /// from older daemons have none, so for those it's a guess: their agent id
    /// if set, else the model mentioned by the latest user message before
    /// them, else the default.
    fn section_author(&self, section: &ChatSection) -> (String, String) {
        if let Some(stored) = stored_section_author(section) {
            return stored;
        }
        let by_alias = |alias: &str| {
            let (m, _) = self.mention_for(alias);
            (alias.to_string(), m.map(crate::mentions::model_label).unwrap_or_else(|| capitalize(alias)))
        };
        if let Some(a) = &section.agent_id {
            return by_alias(a);
        }
        let mention = self.active_detail().and_then(|d| {
            d.messages
                .iter()
                .filter(|m| m.timestamp <= section.created_at && !m.mentions.is_empty())
                .max_by(|a, b| a.timestamp.cmp(&b.timestamp))
                .and_then(|m| m.mentions.first().cloned())
        });
        match mention {
            Some(m) => (m.agent.clone(), self.model_label(&m)),
            None => match crate::protocol::default_model(&self.models) {
                Some(m) => (m.agent_alias.clone(), crate::mentions::model_label(m)),
                None => ("agent".into(), "Agent".into()),
            },
        }
    }

    /// A reply: who wrote it, then what it says. `live`: still streaming, so
    /// it has no file, tray or actions yet, and its markdown may be partial.
    /// `place`: where it sits in its message (reply_groups.rs); only the
    /// first reply of a message names its author, and only the ends of the
    /// card have edges.
    fn render_section_card(
        &self,
        session_id: &str,
        section: &ChatSection,
        is_popout: bool,
        live: bool,
        place: reply_groups::Place,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let path_for_pin = section.display_path.clone();
        let content_for_copy = section.content.clone();
        let is_pinned = self.section_doc(&section.display_path).is_some();
        let is_highlighted = !is_popout && self.highlighted_section.as_deref() == Some(section.id.as_str());
        let where_ = if is_popout { "pop" } else { "main" };
        let group_name = SharedString::from(format!("sec-{}-{}", where_, section.id));
        let key_prefix = format!("{}sec:{}", if is_popout { "pop:" } else { "" }, section.id);
        let group = if is_popout { GROUP_POPOUT } else { GROUP_CHAT };
        let sec_for_menu = section.clone();
        let (agent, agent_label) = self.section_author(section);
        // The answering model: its nickname heads the card; a click shows its profile.
        let author_model = section
            .author
            .as_ref()
            .map(|a| (a.provider.clone(), a.model.clone()))
            .or_else(|| self.mention_for(&agent).0.map(|m| (m.provider.clone(), m.id.clone())));
        let agent_label = author_model
            .as_ref()
            .and_then(|(p, m)| self.models.iter().find(|x| &x.provider == p && &x.id == m))
            .and_then(|m| m.nickname.clone().filter(|n| !n.trim().is_empty()))
            .unwrap_or(agent_label);
        // A message names its author once, at the top of its card.
        let place = if is_popout { reply_groups::Place::SOLO } else { place };
        let headless = !place.first;

        div()
            .id(SharedString::from(format!("card-{}-{}", where_, section.id)))
            .group(group_name.clone())
            .relative()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .px(px(16.0))
            .py(px(14.0))
            // Chat cards keep 10px more above the header than pinned ones.
            .when(!is_popout && !headless, |d| d.pt(px(24.0)))
            // A later reply of a message runs on from the part above it.
            .when(headless, |d| d.pt(px(if place.after_step { 4.0 } else { 0.0 })))
            .when(place.first, |d| d.rounded_t(px(reply_groups::CARD_RADIUS)).border_t_1())
            .when(place.last, |d| d.rounded_b(px(reply_groups::CARD_RADIUS)).border_b_1())
            .bg(colors::BG_ELEVATED())
            .border_l_1()
            .border_r_1()
            .border_color(if is_highlighted {
                colors::ACCENT_BLUE()
            } else if is_pinned {
                tint(colors::ACCENT_AMBER(), 0.35)
            } else {
                colors::BORDER_SUBTLE()
            })
            .flex()
            .flex_col()
            .gap(px(10.0))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                    let s = sec_for_menu.clone();
                    this.open_text_menu(ev.position, Some(&s), "section", s.content.clone(), cx);
                    cx.stop_propagation();
                }),
            )
            .when(!headless, |d| d.child(
                div()
                    .w_full()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(self.agent_avatar(&agent))
                    .child(
                        div()
                            .id(SharedString::from(format!("author-{}-{}", where_, section.id)))
                            .flex_shrink_0()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(colors::TEXT_PRIMARY())
                            .when_some(author_model, |d, (provider, model)| {
                                d.cursor_pointer().hover(|s| s.text_color(colors::ACCENT_BLUE())).on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                                    let p = ev.position();
                                    this.open_model_profile(provider.clone(), model.clone(), point(p.x - px(20.), p.y - px(12.)), false, cx);
                                    cx.stop_propagation();
                                }))
                            })
                            .child(agent_label),
                    )
                    .when_some(section.subagent_id.clone(), |d, sub| {
                        d.child(pill(format!("sub-agent {sub}"), colors::ACCENT_PURPLE()))
                    })
                    // A message names its author, not its file; a pinned
                    // copy in its own tab shows where it lives.
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .font_family(MONO_FONT)
                            .text_size(px(11.0))
                            .text_color(colors::TEXT_MUTED())
                            .when(is_popout, |d| d.child(section.display_path.clone())),
                    )
                    // In the chat, Copy and Open in tab live in the message
                    // bar below the card; the header only marks a pinned one.
                    .when(!is_popout && is_pinned, |d| {
                        d.child(icon(Icon::PushPinFill, 13.0, colors::ACCENT_AMBER()))
                    })
                    .when(is_popout, |d| d.child(
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(4.0))
                            .opacity(if is_pinned { 1.0 } else { 0.0 })
                            .group_hover(group_name, |s| s.opacity(1.0))
                            .child(
                                icon_button(SharedString::from(format!("copy-sec-{}-{}", where_, section.id)), Icon::Copy, 13.0)
                                    .tooltip(tooltip("Copy", None))
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.copy_with_toast(content_for_copy.clone(), "section", cx);
                                    })),
                            )
                            .child(
                                icon_button_colored(
                                    SharedString::from(format!("pin-{}-{}", where_, section.id)),
                                    if is_pinned { Icon::PushPinFill } else { Icon::PushPin },
                                    13.0,
                                    if is_pinned { colors::ACCENT_AMBER() } else { colors::TEXT_SECONDARY() },
                                )
                                .tooltip(tooltip(if is_pinned { "Close tab" } else { "Open in tab" }, None))
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    this.set_pinned(path_for_pin.clone(), !is_pinned, cx);
                                    cx.notify();
                                })),
                            ),
                    )),
            ))
            // A later reply of a message open in its own tab: the pin mark
            // its header would carry.
            .when(headless && is_pinned, |d| {
                d.child(div().absolute().top(px(2.0)).right(px(12.0)).child(icon(Icon::PushPinFill, 12.0, colors::ACCENT_AMBER())))
            })
            // While it streams, links resolve against the section id (no file yet).
            .child(self.render_markdown_blocks(&key_prefix, group, session_id, if live { &section.id } else { &section.path }, &section.content, live, cx))
            .when(!live, |d| d.when_some(self.render_response_tray(&section.id, cx), |d, tray| d.child(tray)))
            .into_any_element()
    }

    /// A reply still streaming: drawn as the message it is becoming, under its
    /// author. The turn's own line says work is going on, so no dot of its own.
    fn render_streaming_card(
        &self,
        session_id: &str,
        sec_id: &str,
        display_path: &str,
        buf: &str,
        place: reply_groups::Place,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let author = self.streaming_author(sec_id);
        let section = ChatSection {
            id: sec_id.to_string(),
            path: String::new(),
            display_path: display_path.to_string(),
            content: buf.to_string(),
            pinned: false,
            agent_id: author.as_ref().map(|a| a.agent.clone()),
            author,
            subagent_id: None,
            created_at: String::new(),
            updated_at: String::new(),
            streaming: true,
        };
        self.render_section_card(session_id, &section, false, true, place, cx)
    }

    fn render_thinking(&self, cx: &mut Context<Self>) -> AnyElement {
        let expanded = self.active_thinking_expanded();
        let text = self.active_thinking_text().trim().to_string();
        let preview: String = text.lines().last().unwrap_or("").chars().rev().take(140).collect::<Vec<_>>().into_iter().rev().collect();
        div()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .px(px(14.0))
            .py(px(10.0))
            .rounded(px(10.0))
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .bg(tint(colors::BG_ELEVATED(), 0.6))
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(
                div()
                    .id("thinking-toggle")
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _ev, _w, cx| {
                        if let Some(sid) = this.active_session_id.clone() {
                            let live = this.live_sessions.entry(sid).or_default();
                            live.thinking_expanded = !live.thinking_expanded;
                        }
                        cx.notify();
                    }))
                    .child(
                        div()
                            .flex_shrink_0()
                            .text_size(px(12.0))
                            .font_weight(FontWeight::MEDIUM)
                            .child(shimmer_text("thinking-shimmer", "Thinking", colors::TEXT_SECONDARY())),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .italic()
                            .text_size(px(12.0))
                            .text_color(colors::TEXT_MUTED())
                            .when(!expanded, |d| d.child(preview)),
                    )
                    .child(
                        icon(
                            if expanded { Icon::CaretUp } else { Icon::CaretDown },
                            13.0,
                            colors::TEXT_MUTED(),
                        ),
                    ),
            )
            .when(expanded, |d| {
                d.child(
                    div()
                        .italic()
                        .text_size(px(12.5))
                        .line_height(px(19.0))
                        .text_color(colors::TEXT_SECONDARY())
                        .child(SelectableText::new(&self.selection, "thinking", GROUP_CHAT, text)),
                )
            })
            .into_any_element()
    }

    fn render_turn_subtext(
        &self,
        id: &str,
        active: bool,
        text: String,
    ) -> AnyElement {
        div()
            .id(SharedString::from(format!("turn-subtext-{id}")))
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .my(px(-4.0))
            .px(px(2.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .child(
                div()
                    .min_w_0()
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_MUTED())
                    .when(active, |d| d.child(shimmer_text(SharedString::from(format!("turn-shimmer-{id}")), text.clone(), colors::TEXT_MUTED())))
                    .when(!active, |d| d.child(text)),
            )
            .into_any_element()
    }

    fn tool_icon(name: &str) -> Icon {
        match name {
            "edit" => Icon::PencilSimple,
            "read" => Icon::FileText,
            "write" => Icon::FilePlus,
            "notify" => Icon::Bell,
            "user_send" => Icon::ChatCircle,
            "delegate" => Icon::Sparkle,
            "skill" => Icon::BookOpen,
            "memory" => Icon::Stack,
            "search" => Icon::MagnifyingGlass,
            "fetch" => Icon::Globe,
            "plan" => Icon::ListChecks,
            "think" => Icon::Sparkle,
            _ => Icon::Terminal,
        }
    }

    fn is_skill_tool(t: &ToolRunInfo) -> bool {
        if t.tool == "skill" {
            return true;
        }
        if t.tool == "read" {
            if let Some(p) = t.path.as_deref() {
                let lower = p.to_ascii_lowercase();
                if lower.ends_with("/skill.md") || lower.ends_with("\\skill.md") || lower == "skill.md" {
                    return true;
                }
            }
        }
        if t.tool == "bash" {
            if let Some(cmd) = t.command.as_deref() {
                let trimmed = cmd.trim();
                if trimmed.starts_with("tc skill ")
                    || trimmed.starts_with("teacode skill ")
                    || (Self::is_single_teacode_command(Some(trimmed))
                        && trimmed.to_ascii_lowercase().contains("skill.md"))
                {
                    return true;
                }
            }
        }
        false
    }

    fn is_single_teacode_command(cmd: Option<&str>) -> bool {
        let Some(raw) = cmd else { return false };
        let first_line = raw.lines().map(|l| l.trim()).find(|l| !l.is_empty()).unwrap_or("");
        if !(first_line.starts_with("teacode ") || first_line.starts_with("tc ")) {
            return false;
        }
        // Treat heredocs as a single command, but reject explicit command chaining on the first line
        !(first_line.contains("&&")
            || first_line.contains("||")
            || first_line.contains(';')
            || first_line.contains('|'))
    }

    /// `total`: the whole diff's line count, when `diff` is only its start
    /// (the daemon sends as many lines as are drawn here: PREVIEW_DIFF_LINES).
    fn render_diff_preview(&self, diff: &str, total: Option<usize>) -> AnyElement {
        let max_lines = 12usize;
        let shown: Vec<&str> = diff.lines().take(max_lines).collect();
        let total = total.unwrap_or_else(|| diff.lines().count());
        let truncated = total > shown.len();

        let mut box_el = div()
            .w_full()
            .min_w_0()
            .px(px(8.0))
            .py(px(6.0))
            .rounded(px(6.0))
            .bg(colors::BG_VOID())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .flex()
            .flex_col()
            .gap(px(1.0));

        for line in &shown {
            let (bg, fg) = if line.starts_with("@@") {
                (None, colors::ACCENT_BLUE())
            } else if line.starts_with('+') {
                (Some(tint(colors::ACCENT_GREEN(), 0.12)), colors::ACCENT_GREEN())
            } else if line.starts_with('-') {
                (Some(tint(colors::ACCENT_RED(), 0.12)), colors::ACCENT_RED())
            } else {
                (None, colors::TEXT_MUTED())
            };

            let mut row = div()
                .w_full()
                .min_w_0()
                .px(px(4.0))
                .rounded(px(3.0))
                .truncate()
                .font_family(MONO_FONT)
                .text_size(px(11.0))
                .line_height(px(16.0))
                .text_color(fg)
                .child(line.to_string());
            if let Some(bg_col) = bg {
                row = row.bg(bg_col);
            }
            box_el = box_el.child(row);
        }

        if truncated {
            box_el = box_el.child(
                div()
                    .px(px(4.0))
                    .pt(px(2.0))
                    .text_size(px(10.5))
                    .text_color(colors::TEXT_MUTED())
                    .child(format!("… {} more diff lines (click to open)", total - shown.len())),
            );
        }

        box_el.into_any_element()
    }

    /// `tc switch`: one quiet line ("Copilot handed over to Claude Code"), not a tool card.
    fn render_handover_line(t: &ToolRunInfo) -> AnyElement {
        div()
            .id(SharedString::from(format!("handover-{}", t.id)))
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .px(px(2.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .child(icon(Icon::ArrowBendDownRight, 12.0, colors::TEXT_MUTED()))
            .child(
                div()
                    .min_w_0()
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_MUTED())
                    .child(t.title.clone()),
            )
            .into_any_element()
    }

    /// Undo on a memory row (it puts the memory back as it was), or "undone" once it was.
    fn memory_undo_control(&self, session_id: &str, tool_id: &str, m: &MemoryUndo, cx: &mut Context<Self>) -> AnyElement {
        if m.undone {
            // As tall as the button it replaces, so the row keeps its height.
            return div()
                .flex_shrink_0()
                .h(px(scale::CONTROL_SM))
                .flex()
                .items_center()
                .text_size(px(11.0))
                .text_color(colors::TEXT_MUTED())
                .child("Undone")
                .into_any_element();
        }
        let (s, t) = (session_id.to_string(), tool_id.to_string());
        inline_action(SharedString::from(format!("memory-undo-{tool_id}")), "Undo", ActionTone::Secondary)
            .tooltip(tooltip("Put this memory back as it was", None))
            .on_click(cx.listener(move |this, _ev, _w, cx| {
                this.undo_memory_change(&s, &t, cx);
                cx.stop_propagation();
            }))
            .into_any_element()
    }

    /// Asks the daemon to undo a memory row's change; the row updates from its `tool.finished`.
    fn undo_memory_change(&mut self, session_id: &str, tool_id: &str, _cx: &mut Context<Self>) {
        let mut params = json!({ "sessionId": session_id, "toolId": tool_id });
        if let Some(sub) = self.active_subagent_id() {
            params["subagentId"] = json!(sub);
        }
        self.client.call("memory.undo", "memory.undo", params);
    }

    fn render_tool_card(
        &self,
        session_id: &str,
        t: &ToolRunInfo,
        children: &[ToolRunInfo],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if t.tool == "handover" {
            return Self::render_handover_line(t);
        }
        let tid = t.id.clone();
        let s_id = session_id.to_string();
        let accent = match t.status {
            ToolRunStatus::Running => colors::ACCENT_AMBER(),
            ToolRunStatus::Backgrounded => colors::ACCENT_BLUE(),
            ToolRunStatus::Interrupted => colors::TEXT_SECONDARY(),
            ToolRunStatus::Failed => colors::ACCENT_RED(),
            ToolRunStatus::Completed => colors::ACCENT_GREEN(),
        };
        // A running tool says so once, with its pulsing glyph: no amber
        // frame or "Running" badge besides.
        let border_color = match t.status {
            ToolRunStatus::Backgrounded => tint(colors::ACCENT_BLUE(), 0.25),
            ToolRunStatus::Running | ToolRunStatus::Interrupted | ToolRunStatus::Failed | ToolRunStatus::Completed => {
                colors::BORDER_SUBTLE()
            }
        };
        let is_skill = Self::is_skill_tool(t);
        let kind_icon = if is_skill { Icon::BookOpen } else { Self::tool_icon(&t.tool) };
        let status_badge = tool_status_badge(t);
        // Auto review / Manual approvals: a denial is marked; an approval says so on hover.
        let denied = t.review.as_ref().filter(|r| r.denied()).cloned();
        let denied_open = denied.is_some() && self.denied_row_open(session_id, &t.id);
        let review_line = t.review.as_ref().map(|r| r.summary());
        // Streamed output while this client watched; otherwise what the daemon kept (reloads).
        let live_full = self
            .live_sessions
            .get(session_id)
            .and_then(|l| l.tool_outputs.get(&t.id))
            .cloned()
            .or_else(|| t.output.clone());
        let live_output = if t.diff.is_some()
            || !children.is_empty()
            || matches!(t.status, ToolRunStatus::Interrupted | ToolRunStatus::Backgrounded)
        {
            None
        } else {
            live_full
                .as_deref()
                .map(|s| {
                    let lines: Vec<&str> = s.trim_end().lines().collect();
                    let start = lines.len().saturating_sub(4);
                    lines[start..].join("\n")
                })
                .filter(|s| !s.trim().is_empty())
        };

        let session_cwd = self.sessions.iter().find(|s| s.id == session_id).and_then(|s| s.folder().map(String::from));
        let show_cmd = t
            .path
            .as_deref()
            .map(|p| display_path(p, session_cwd.as_deref()))
            .or(t.command.clone())
            // A path the title already names ("Read src/cart.ts") is not worth a second line.
            .filter(|c| !c.trim().is_empty() && !t.title.trim().ends_with(c.trim()))
            .map(|c| {
                let c = c.as_str();
                let first_line = c.lines().next().unwrap_or(c).trim();
                if first_line.chars().count() > 110 {
                    format!("{}…", first_line.chars().take(108).collect::<String>())
                } else {
                    first_line.to_string()
                }
            });

        let display_title = {
            let line = t.title.lines().next().unwrap_or(&t.title).trim();
            if line.is_empty() { t.tool.clone() } else { line.to_string() }
        };
        let (menu_id, menu_cmd, menu_log) = (t.id.clone(), t.command.clone(), t.log_path.clone());
        let (menu_cmd_cut, menu_session) = (t.command_cut, session_id.to_string());
        // A running command or subagent its agent waits on: whoever may drive can move it to the background.
        let menu_movable = t.status == ToolRunStatus::Running && t.can_background && self.can_drive_principal();
        // A memory save or delete: Undo on its line; struck through once undone.
        let memory_undo = t.memory_undo.clone();
        let undone = memory_undo.as_ref().is_some_and(|m| m.undone);
        let diff_counts = match (t.added_lines, t.removed_lines) {
            (Some(a), Some(r)) if a > 0 || r > 0 => Some((a, r)),
            (Some(a), None) if a > 0 && t.tool == "edit" => Some((a, 0)),
            _ => None,
        };

        div()
            .id(SharedString::from(format!("tool-card-{}", t.id)))
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .px(px(12.0))
            .py(px(9.0))
            .rounded(px(scale::RADIUS_CARD))
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(border_color)
            .hover(|s| s.bg(colors::BG_ELEVATED()).border_color(colors::BORDER_STRONG()))
            .cursor_pointer()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .tooltip(tooltip(
                {
                    let action = if denied.is_some() {
                        if denied_open { "Hide why" } else { "Show why" }
                    } else if t.tool == "delegate" {
                        "Open subagent tab"
                    } else {
                        "Open tool output in terminal tab"
                    };
                    match &review_line {
                        Some(line) => format!("{line}\n{action}"),
                        None => action.to_string(),
                    }
                },
                None,
            ))
            .on_click({
                let is_delegate = t.tool == "delegate";
                let is_denied = denied.is_some();
                let denied_id = t.id.clone();
                let sub_id_opt = t.path.clone();
                cx.listener(move |this, _ev, _w, cx| {
                    if is_denied {
                        this.toggle_denied_row(&denied_id, cx);
                        return;
                    }
                    if is_delegate {
                        if let Some(sub_id) = &sub_id_opt {
                            this.closed_subagent_tabs.remove(&(s_id.clone(), sub_id.clone()));
                            this.active_tab = Some(ActiveTab::Subagent(sub_id.clone()));
                            cx.notify();
                            return;
                        }
                    }
                    this.client.call(
                        "terminal.open.tab",
                        "terminal.open",
                        json!({ "sessionId": s_id, "shellId": tid }),
                    );
                })
            })
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                    let mut entries = Vec::new();
                    if menu_movable {
                        entries.push(icon_item(Icon::Stack, "Move to background", None, MenuAction::BackgroundTool(menu_id.clone())));
                        entries.push(MenuEntry::Separator);
                    }
                    entries.push(icon_item(
                        Icon::Terminal,
                        "Open in terminal tab",
                        None,
                        MenuAction::OpenToolTerminal(menu_id.clone()),
                    ));
                    if let Some(c) = &menu_cmd {
                        let copy = if menu_cmd_cut {
                            MenuAction::CopyToolCommand(menu_session.clone(), menu_id.clone())
                        } else {
                            MenuAction::CopyText(c.clone(), "command")
                        };
                        entries.push(icon_item(Icon::Copy, "Copy command", None, copy));
                    }
                    if let Some(l) = &menu_log {
                        entries.push(icon_item(Icon::Copy, "Copy log path", None, MenuAction::CopyText(l.clone(), "log path")));
                    }
                    this.open_menu(ev.position, entries, None, cx);
                    cx.stop_propagation();
                }),
            )
            .child(
                div()
                    .w_full()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    // One fixed glyph slot, so titles line up whatever the status.
                    .child(div().flex_shrink_0().size(px(scale::ICON)).flex().items_center().justify_center().child(match t.status {
                        _ if denied.is_some() => icon(Icon::ShieldFill, scale::ICON, colors::ACCENT_RED()).into_any_element(),
                        ToolRunStatus::Running if is_skill => flipbook_book_icon(
                            SharedString::from(format!("tc-book-{}", t.id)),
                            scale::ICON,
                            accent,
                        ),
                        ToolRunStatus::Running => {
                            pulse_dot(SharedString::from(format!("tc-p-{}", t.id)), accent).into_any_element()
                        }
                        ToolRunStatus::Backgrounded => {
                            icon(Icon::Stack, scale::ICON, colors::ACCENT_BLUE()).into_any_element()
                        }
                        ToolRunStatus::Interrupted => {
                            icon(Icon::Stop, scale::ICON, colors::TEXT_MUTED()).into_any_element()
                        }
                        ToolRunStatus::Failed => icon(Icon::X, scale::ICON, accent).into_any_element(),
                        ToolRunStatus::Completed => icon(kind_icon, scale::ICON, accent).into_any_element(),
                    }))
                    .child(pill(t.tool.clone(), colors::ACCENT_BLUE()))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(if undone {
                                colors::TEXT_MUTED()
                            } else if denied.is_some() {
                                colors::TEXT_SECONDARY()
                            } else {
                                colors::TEXT_PRIMARY()
                            })
                            .when(denied.is_some() || undone, |d| d.line_through())
                            .child(display_title),
                    )
                    .when_some(diff_counts, |d, (added, removed)| {
                        d.child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(4.0))
                                .child(pill(format!("+{added}"), colors::ACCENT_GREEN()))
                                .child(pill(format!("-{removed}"), colors::ACCENT_RED())),
                        )
                    })
                    .when(denied.is_some(), |d| {
                        d.child(div().flex_shrink_0().text_size(px(11.0)).text_color(colors::ACCENT_RED()).child("denied"))
                    })
                    .when_some(
                        status_badge.filter(|_| diff_counts.is_none() && denied.is_none() && memory_undo.is_none()),
                        |d, label| d.child(pill(label, accent)),
                    )
                    .when_some(memory_undo.clone(), |d, m| d.child(self.memory_undo_control(session_id, &t.id, &m, cx))),
            )
            .when_some(denied.clone().filter(|_| denied_open), |d, review| {
                d.child(self.render_denied_detail(session_id, &t.id, &review, cx))
            })
            .when_some(site_chips::render_site_chips(t), |d, chips| d.child(chips))
            .when_some(show_cmd, |d, cmd| {
                let shell = t.path.is_none() && matches!(t.tool.as_str(), "bash" | "shell");
                d.child(if shell {
                    self.render_command_line(cmd, cx)
                } else {
                    div()
                        .w_full()
                        .min_w_0()
                        .truncate()
                        .font_family(MONO_FONT)
                        .text_size(px(11.5))
                        .text_color(colors::TEXT_MUTED())
                        .child(cmd)
                        .into_any_element()
                })
            })
            .when_some(
                t.diff.as_deref().filter(|d| !d.trim().is_empty()),
                |d, diff| d.child(self.render_diff_preview(diff, t.diff_lines)),
            )
            .when(!children.is_empty(), |d| {
                let mut list = div()
                    .w_full()
                    .min_w_0()
                    .pt(px(2.0))
                    .flex()
                    .flex_col()
                    .gap(px(4.0));
                for child in children {
                    let c_accent = match child.status {
                        ToolRunStatus::Running => colors::ACCENT_AMBER(),
                        ToolRunStatus::Backgrounded => colors::ACCENT_BLUE(),
                        ToolRunStatus::Interrupted => colors::TEXT_SECONDARY(),
                        ToolRunStatus::Failed => colors::ACCENT_RED(),
                        ToolRunStatus::Completed => colors::ACCENT_GREEN(),
                    };
                    let c_is_skill = Self::is_skill_tool(child);
                    let c_icon = if c_is_skill { Icon::BookOpen } else { Self::tool_icon(&child.tool) };
                    let c_icon_el: AnyElement = match child.status {
                        ToolRunStatus::Running if c_is_skill => flipbook_book_icon(
                            SharedString::from(format!("tc-sub-book-{}", child.id)),
                            scale::ICON_SM,
                            c_accent,
                        ),
                        ToolRunStatus::Backgrounded => {
                            icon(Icon::Stack, scale::ICON_SM, colors::ACCENT_BLUE()).into_any_element()
                        }
                        ToolRunStatus::Interrupted => {
                            icon(Icon::Stop, scale::ICON_SM, colors::TEXT_MUTED()).into_any_element()
                        }
                        ToolRunStatus::Failed => icon(Icon::X, scale::ICON_SM, c_accent).into_any_element(),
                        ToolRunStatus::Running | ToolRunStatus::Completed => {
                            icon(c_icon, scale::ICON_SM, c_accent).into_any_element()
                        }
                    };
                    let c_label = child.path.as_deref().unwrap_or(&child.title).to_string();
                    let c_diff_counts = match (child.added_lines, child.removed_lines) {
                        (Some(a), Some(r)) if a > 0 || r > 0 => Some((a, r)),
                        _ => None,
                    };
                    let mut sub = div()
                        .w_full()
                        .min_w_0()
                        .px(px(8.0))
                        .py(px(5.0))
                        .rounded(px(6.0))
                        .bg(colors::BG_VOID())
                        .border_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .flex()
                        .flex_col()
                        .gap(px(4.0))
                        .child(
                            div()
                                .w_full()
                                .min_w_0()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .child(c_icon_el)
                                .child(pill(child.tool.clone(), colors::ACCENT_BLUE()))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .truncate()
                                        .font_family(MONO_FONT)
                                        .text_size(px(11.5))
                                        .text_color(colors::TEXT_PRIMARY())
                                        .child(c_label),
                                )
                                .when_some(c_diff_counts, |r, (a, rm)| {
                                    r.child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(3.0))
                                            .child(pill(format!("+{a}"), colors::ACCENT_GREEN()))
                                            .child(pill(format!("-{rm}"), colors::ACCENT_RED())),
                                    )
                                })
                                .when_some(child.memory_undo.clone(), |r, m| {
                                    r.child(self.memory_undo_control(session_id, &child.id, &m, cx))
                                })
                                .when(c_diff_counts.is_none() && child.memory_undo.is_none(), |r| {
                                    let meta = match child.status {
                                        ToolRunStatus::Interrupted => "Stopped".to_string(),
                                        ToolRunStatus::Backgrounded => "In background".to_string(),
                                        _ => child
                                            .line_range
                                            .clone()
                                            .or_else(|| child.detail.clone())
                                            .unwrap_or_else(|| tool_status_label(child)),
                                    };
                                    r.child(pill(meta, c_accent))
                                }),
                        );
                    if let Some(cdiff) = child.diff.as_deref().filter(|s| !s.trim().is_empty()) {
                        sub = sub.child(self.render_diff_preview(cdiff, child.diff_lines));
                    }
                    list = list.child(sub);
                }
                d.child(list)
            })
            .when_some(live_output, |d, out| {
                d.child(self.render_tool_output(t.command.as_deref(), live_full.as_deref().unwrap_or(""), out, cx))
            })
            .into_any_element()
    }

    fn render_image_row(&self, session_id: &str, images: &[(&ToolRunInfo, PathBuf)], cx: &mut Context<Self>) -> AnyElement {
        let remote = session_files::is_remote_session(session_id);
        div()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .flex()
            .flex_row()
            .flex_wrap()
            .items_start()
            .gap(px(10.0))
            .children(images.iter().map(|(tool, path)| {
                let file_name =
                    Some(file_chips::file_base_name(&path.to_string_lossy())).filter(|s| !s.is_empty()).unwrap_or_else(|| tool.title.clone());
                let running = tool.status == ToolRunStatus::Running;
                // On another machine: the copy fetched from there, once it has landed.
                let look = remote.then(|| session_files::look_up(session_id, &path.to_string_lossy(), None));
                if let Some(look) = look.as_ref().filter(|l| !l.exists) {
                    return self.render_absent_picture(session_id, tool, file_name, look, path, cx);
                }
                let there = look.as_ref().map(|l| l.full.clone());
                let path = &look.map_or_else(|| path.clone(), |l| l.path);
                let path_for_click = path.clone();
                let title_for_click = file_name.clone();
                let tid_for_click = tool.id.clone();
                let path_for_menu = path.clone();
                let title_for_menu = file_name.clone();
                let tid_for_menu = tool.id.clone();
                let path_for_tip = there.unwrap_or_else(|| path.to_string_lossy().to_string());

                div()
                    .id(SharedString::from(format!("img-tile-{}", tool.id)))
                    .w(px(210.0))
                    .rounded(px(9.0))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(if running {
                        tint(colors::ACCENT_AMBER(), 0.4)
                    } else {
                        colors::BORDER_SUBTLE()
                    })
                    .hover(|s| s.border_color(colors::BORDER_STRONG()).bg(colors::BG_ELEVATED()))
                    .overflow_hidden()
                    .cursor_pointer()
                    .flex()
                    .flex_col()
                    .tooltip(tooltip(format!("{path_for_tip} · Click to fullscreen"), None))
                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                        this.open_image_lightbox(
                            path_for_click.clone(),
                            title_for_click.clone(),
                            Some(tid_for_click.clone()),
                            cx,
                        );
                    }))
                    .on_mouse_down(
                        MouseButton::Right,
                        cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                            this.open_image_menu(
                                ev.position,
                                path_for_menu.clone(),
                                title_for_menu.clone(),
                                Some(tid_for_menu.clone()),
                                false,
                                cx,
                            );
                            cx.stop_propagation();
                        }),
                    )
                    .child(
                        div()
                            .w_full()
                            .h(px(144.0))
                            .bg(colors::BG_VOID())
                            .flex()
                            .items_center()
                            .justify_center()
                            .overflow_hidden()
                            .child(
                                img(path.clone())
                                    .w_full()
                                    .h_full()
                                    .object_fit(ObjectFit::Cover)
                                    .with_fallback(|| {
                                        div()
                                            .size_full()
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .text_size(px(11.0))
                                            .text_color(colors::TEXT_MUTED())
                                            .child("Image unavailable")
                                            .into_any_element()
                                    }),
                            ),
                    )
                    .child(
                        div()
                            .w_full()
                            .px(px(9.0))
                            .py(px(6.0))
                            .border_t_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .when(running, |d| {
                                d.child(pulse_dot(
                                    SharedString::from(format!("img-p-{}", tool.id)),
                                    colors::ACCENT_AMBER(),
                                ))
                            })
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .truncate()
                                    .font_family(MONO_FONT)
                                    .text_size(px(11.0))
                                    .text_color(colors::TEXT_SECONDARY())
                                    .child(file_name),
                            ),
                    )
                    .into_any_element()
            }))
            .into_any_element()
    }

    /// A tool's picture on another machine that isn't here (yet): the same tile, saying so.
    fn render_absent_picture(
        &self,
        session_id: &str,
        tool: &ToolRunInfo,
        name: String,
        look: &file_chips::FileLook,
        there: &Path,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let gone = look.gone();
        let (session, raw) = (session_id.to_string(), there.to_string_lossy().into_owned());
        let hint = if gone { format!("{} \u{b7} Click to try again", look.full) } else { look.full.clone() };
        div()
            .id(SharedString::from(format!("img-tile-{}", tool.id)))
            .w(px(210.0))
            .rounded(px(9.0))
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .overflow_hidden()
            .flex()
            .flex_col()
            .tooltip(tooltip(hint, None))
            .when(gone, |d| {
                d.cursor_pointer().on_click(cx.listener(move |_, _ev, _w, cx| {
                    session_files::forget(&session, &raw);
                    cx.notify();
                }))
            })
            .child(
                div()
                    .w_full()
                    .h(px(144.0))
                    .bg(colors::BG_VOID())
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(11.0))
                    .text_color(colors::TEXT_MUTED())
                    .child(if gone { "Image unavailable" } else { "Loading\u{2026}" }),
            )
            .child(
                div()
                    .w_full()
                    .px(px(9.0))
                    .py(px(6.0))
                    .border_t_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .truncate()
                    .font_family(MONO_FONT)
                    .text_size(px(11.0))
                    .text_color(colors::TEXT_SECONDARY())
                    .child(name),
            )
            .into_any_element()
    }

    fn term_scroll_for(&self, tid: &str) -> ScrollHandle {
        self.term_scrolls.borrow_mut().entry(tid.to_string()).or_default().clone()
    }

    fn render_terminal_pane(&self, term: &TerminalPane, with_input: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let (tid_close, tid_clear, tid_menu) = (term.id.clone(), term.id.clone(), term.id.clone());
        div()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .bg(colors::BG_VOID())
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                    let has_sel = this.selection.borrow().has_selection();
                    let entries = vec![
                        disabled_if(item("Copy", Some("Ctrl+C"), MenuAction::CopySelection), !has_sel),
                        MenuEntry::Separator,
                        item("Clear output", None, MenuAction::ClearTerminal(tid_menu.clone())),
                        MenuEntry::Item { icon: None, label: "Close terminal".into(), hint: None, action: MenuAction::CloseTerminal(tid_menu.clone()), disabled: false, danger: true, checked: false },
                    ];
                    this.open_menu(ev.position, entries, None, cx);
                    cx.stop_propagation();
                }),
            )
            .child(
                div()
                    .px(px(12.0))
                    .py(px(7.0))
                    .border_b_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        icon(
                            Icon::Terminal,
                            13.0,
                            if term.exited.is_some() {
                                colors::TEXT_MUTED()
                            } else {
                                colors::ACCENT_GREEN()
                            },
                        ),
                    )
                    .child(div().flex_1().min_w_0().truncate().text_size(px(12.0)).text_color(colors::TEXT_PRIMARY()).child(term.title.clone()))
                    .when_some(term.exited, |d, code| d.child(pill(format!("exit {code}"), colors::TEXT_MUTED())))
                    .child(
                        icon_button(SharedString::from(format!("clear-term-{}", term.id)), Icon::Eraser, 13.0)
                            .tooltip(tooltip("Clear", None))
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                if let Some(t) = this.terminals.iter_mut().find(|t| t.id == tid_clear) {
                                    t.buffer.clear();
                                }
                                cx.notify();
                            })),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("close-term-{}", term.id)))
                            .size(px(24.0))
                            .rounded(px(5.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(|s| s.bg(pill_bg(colors::ACCENT_RED())).text_color(colors::ACCENT_RED()))
                            .tooltip(tooltip("Close", None))
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                this.close_terminal(tid_close.clone());
                                cx.notify();
                            }))
                            .child(icon(Icon::X, 13.0, colors::TEXT_SECONDARY())),
                    ),
            )
            .child(
                div()
                    .id(SharedString::from(format!("term-scroll-{}", term.id)))
                    .flex_1()
                    .min_w_0()
                    .overflow_y_scroll()
                    .scroll_with(&self.term_scroll_for(&term.id), &crate::scroll::area(format!("term-{}", term.id)).ctl)
                    .p(px(12.0))
                    .font_family(MONO_FONT)
                    .text_size(px(12.0))
                    .line_height(px(18.0))
                    .text_color(colors::TEXT_SECONDARY())
                    .child(SelectableText::new(
                        &self.selection,
                        format!("term:{}", term.id),
                        GROUP_TERMINAL,
                        term.buffer.clone(),
                    )),
            )
            .child(
                div()
                    .p(px(8.0))
                    .w_full()
                    .min_w_0()
                    .border_t_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .when(with_input, |d| d.child(self.terminal_input.clone()))
                    // The input lives in one terminal at a time; the others offer it.
                    .when(!with_input, |d| {
                        d.child(
                            div()
                                .h(px(30.0))
                                .px(px(10.0))
                                .flex()
                                .items_center()
                                .rounded(px(6.0))
                                .border_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .text_size(px(12.0))
                                .text_color(colors::TEXT_MUTED())
                                .child("Click to type here…"),
                        )
                    }),
            )
    }

    // -----------------------------------------------------------------------
    // Rendering: chrome
    // -----------------------------------------------------------------------

    // -----------------------------------------------------------------------
    // Motion
    // -----------------------------------------------------------------------

    /// Eased 0→1 progress of `key`'s entrance, or `None` once it has settled.
    /// The clock starts the first frame `key` is drawn, so content eases in
    /// once and never replays when you come back to it.
    fn entrance(&self, key: &str, duration: Duration) -> Option<f32> {
        let now = Instant::now();
        let start = *self.entrance_seen.borrow_mut().entry(key.to_string()).or_insert(now);
        let t = (now - start).as_secs_f32() / duration.as_secs_f32();
        if t >= 1.0 || crate::theme::reduce_motion() {
            return None;
        }
        self.motion_live.set(true);
        Some(ease_out(t))
    }

    /// 0→1 how lit the composer is. Charged while the draft has characters,
    /// and held after Enter until the active chat's reply has finished.
    fn composer_glow_level(&self, has_draft: bool) -> f32 {
        let awaiting = self.active_live().is_some_and(|l| l.awaiting_reply);
        let mut glow = self.composer_glow.get();
        glow.set(has_draft || awaiting);
        self.composer_glow.set(glow);
        let (level, moving) = glow.sample();
        if moving {
            self.motion_live.set(true);
        }
        level
    }

    /// Wraps a chat item so it drifts up and fades in on first appearance.
    fn enter_item(&self, key: &str, el: AnyElement) -> AnyElement {
        // Scoped to the session (and subagent): response ids repeat across sessions.
        let scope = self.active_live_key().unwrap_or_default();
        match self.entrance(&format!("item:{scope}:{key}"), Duration::from_millis(520)) {
            None => el,
            Some(e) => div()
                .relative()
                .w_full()
                .min_w_0()
                .flex_shrink_0()
                .flex()
                .flex_col()
                .top(px((1.0 - e) * 12.0))
                .opacity(e)
                .child(el)
                .into_any_element(),
        }
    }

    /// Ghost tabs that were closed just before the tab `key`.
    fn ghosts_before(&self, key: Option<&str>, present: &[String]) -> Vec<AnyElement> {
        self.ghost_tabs
            .iter()
            .filter(|g| match key {
                Some(k) => g.next_key.as_deref() == Some(k),
                None => g.next_key.as_ref().map_or(true, |n| !present.contains(n)),
            })
            .map(|g| {
                let t = (g.at.elapsed().as_secs_f32() / TAB_FALL.as_secs_f32()).min(1.0);
                tab_item(
                    SharedString::from(format!("ghost-{}", g.key)),
                    g.icon,
                    colors::TEXT_MUTED(),
                    g.label.clone(),
                    false,
                )
                // Falls like it has weight, while the gap closes behind it.
                .top(px(18.0 * t * t))
                .opacity((1.0 - t).powf(1.5))
                .w(px(184.0 * (1.0 - ease_out(t))))
                .min_w(px(0.))
                .px(px(12.0 * (1.0 - t)))
                .overflow_hidden()
                .into_any_element()
            })
            .collect()
    }

    /// Lets a freshly opened tab rise into the strip.
    fn raise_tab(&self, key: &str, tab: StatefulHoverDiv) -> StatefulHoverDiv {
        match self.entrance(&format!("tab:{key}"), Duration::from_millis(340)) {
            None => tab,
            Some(e) => tab.top(px((1.0 - e) * 16.0)).opacity(0.25 + 0.75 * e),
        }
    }

    /// The sidebar's sliding frame. The panel inside is its own cached view
    /// (see `render_sidebar_panel`), always as wide as the open sidebar.
    fn render_sidebar_shell(&self, panel: AnyElement) -> impl IntoElement {
        let open_w = self.sidebar_size.width();
        let target = px(if self.sidebar_collapsed { 0.0 } else { open_w });
        div()
            .id("sidebar-shell")
            .relative()
            .min_w(px(0.))
            .flex_shrink_0()
            .h_full()
            .overflow_hidden()
            .with_spring(
                "sidebar-spring",
                self.sidebar_size.spring(target),
                move |d, w: Pixels| {
                    let f = (f32::from(w) / open_w).clamp(0.0, 1.0);
                    d.w(w).opacity(0.2 + 0.8 * f).when(f > 0.01, |d| d.border_r_1().border_color(colors::BORDER_SUBTLE()))
                },
            )
            .child(panel)
    }

    /// The sidebar's contents: search, sessions and usage.
    fn render_sidebar_panel(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let _span = crate::frame_stats::span("sidebar build");
        self.selection.borrow_mut().begin_scope("sidebar");
        let active_id = self.active_session_id.clone();
        // A search lists matches only; the New session row returns with the list.
        let searching = Some(self.search_input.read(cx).value().trim().to_string()).filter(|q| !q.is_empty());
        self.sync_run_on_button(searching.is_none() && self.connected);
        // Collect unique peer devices from sessions + linked peers for the sidebar device filter.
        let mut filter_devices: Vec<(String, String)> = Vec::new();
        for p in &self.devices_ui.peers {
            if p.state == crate::protocol::PeerLinkState::Linked
                && !filter_devices.iter().any(|(id, _)| id == &p.device_id)
            {
                filter_devices.push((p.device_id.clone(), p.name.clone()));
            }
        }
        for s in &self.sessions {
            if let Some(dev) = &s.device {
                if !filter_devices.iter().any(|(id, _)| id == &dev.id) {
                    filter_devices.push((dev.id.clone(), dev.name.clone()));
                }
            }
        }
        let show_device_filter = !filter_devices.is_empty();
        let active_filter = self.session_device_filter.as_deref();
        let visible_sessions: Vec<&SessionSummary> = self
            .sessions
            .iter()
            .filter(|s| match active_filter {
                None => true,
                Some("__local__") => s.device.is_none(),
                Some(dev_id) => s.device.as_ref().is_some_and(|d| d.id == dev_id),
            })
            .collect();
        // Only the rows near the viewport are drawn. The viewport is as of the last frame (none yet: the window's).
        let list = crate::scroll::area("session-list").handle;
        let list_h = f32::from(list.bounds().size.height);
        let drawn_rows = session_list::near_viewport(
            -f32::from(list.offset().y),
            if list_h > 0.0 { list_h } else { self.viewport_h.get() },
            visible_sessions.len(),
        );
        {
            // Rows left out have been listed: they don't ease in when scrolled to.
            let mut seen = self.entrance_seen.borrow_mut();
            let now = Instant::now();
            let mut key = String::new();
            for (ix, s) in visible_sessions.iter().enumerate() {
                key.clear();
                key.push_str("sess:");
                key.push_str(&s.id);
                if !drawn_rows.contains(&ix) && !seen.contains_key(&key) {
                    seen.insert(key.clone(), now);
                }
            }
        }

        div()
            .relative()
            .w(px(self.sidebar_size.width()))
            .flex_shrink_0()
            .h_full()
            .flex()
            .flex_col()
            .bg(colors::BG_SURFACE())
            .child(sidebar_grain())
            .child(
                div()
                    .px(px(10.0))
                    .pt(px(10.0))
                    .pb(px(8.0))
                    .w_full()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(div().flex_1().min_w_0().child(self.search_input.clone())),
            )
            .child({
                // Inset to the session titles (list 8 + accent 2 + row 8). With
                // sessions from more than one device the heading picks which.
                let label = match active_filter {
                    None => "Sessions".to_string(),
                    Some("__local__") => "Local".to_string(),
                    Some(id) => filter_devices
                        .iter()
                        .find(|(dev, _)| dev == id)
                        .map(|(_, name)| name.clone())
                        .unwrap_or_else(|| "Sessions".into()),
                };
                let count = (!visible_sessions.is_empty()).then(|| section_label(visible_sessions.len().to_string()));
                let heading = div()
                    .id("sessions-heading")
                    .flex()
                    .items_center()
                    .gap(px(3.))
                    .child(section_label(label));
                div()
                    .px(px(18.))
                    .pb(px(4.))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(if show_device_filter {
                        let menu_filter = active_filter.map(str::to_string);
                        let devices = filter_devices.clone();
                        heading
                            .cursor_pointer()
                            .text_color(colors::TEXT_MUTED())
                            .hover(|s| s.text_color(colors::TEXT_SECONDARY()))
                            .child(icon(Icon::CaretDown, 10.0, colors::TEXT_MUTED()))
                            .on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                                let pick = |icon: Option<Icon>, label: String, filter: Option<String>| MenuEntry::Item {
                                    icon,
                                    checked: menu_filter == filter,
                                    label: label.into(),
                                    hint: None,
                                    action: MenuAction::FilterSessions(filter),
                                    disabled: false,
                                    danger: false,
                                };
                                let mut entries = vec![
                                    pick(None, "All".into(), None),
                                    pick(None, "Local".into(), Some("__local__".into())),
                                ];
                                entries.extend(
                                    devices.iter().map(|(id, name)| pick(Some(Icon::Link), name.clone(), Some(id.clone()))),
                                );
                                let at = point(px(10.), ev.position().y + px(10.));
                                this.open_menu(at, entries, None, cx);
                                cx.stop_propagation();
                            }))
                            .into_any_element()
                    } else {
                        heading.into_any_element()
                    })
                    .children(count)
            })
            .child(
                div()
                    .id("session-list")
                    .flex_1()
                    .min_w_0()
                    .overflow_y_scroll()
                    .scroll_area("session-list")
                    .px(px(8.0))
                    .py(px(2.0))
                    .flex()
                    .flex_col()
                    .gap(px(session_list::ROW_GAP))
                    .when(searching.is_none() && self.connected, |d| d.child(self.render_new_session_row(cx)))
                    // A sign-in failure is told once, by the banner over the composer.
                    .when(visible_sessions.is_empty() && (self.connected || self.auth_error.is_none()), |d| {
                        d.child(div().px(px(8.)).py(px(12.)).text_size(px(12.)).text_color(colors::TEXT_MUTED()).child(
                            if self.connected { "No sessions" } else { "Connecting…" },
                        ))
                    })
                    .children(session_list::windowed(
                        &visible_sessions,
                        // A row being renamed stays, so its field keeps the keyboard.
                        |ix, s| drawn_rows.contains(&ix) || self.session_rename.editing(&s.id, RenameSite::Sidebar),
                        |s| {
                        let (sid, sid_del, sid_menu, sid_hover) = (s.id.clone(), s.id.clone(), s.id.clone(), s.id.clone());
                        let cwd_menu = s.cwd.clone();
                        let is_active = active_id.as_deref() == Some(s.id.as_str());
                        let is_offline = s.offline;
                        let renaming_here = self.session_rename.editing(&s.id, RenameSite::Sidebar);
                        let sid_title = s.id.clone();
                        let is_peer = s.device.is_some()
                            || crate::protocol::parse_session_ref(&s.id).is_some_and(|r| r.device_id.is_some());
                        let group_name = SharedString::from(format!("sess-g-{}", s.id));
                        let status = self.session_status_view(s, is_active);
                        let cluster = if is_offline {
                            None
                        } else {
                            self.render_session_status(s, status, RowBg::new(is_active, group_name.clone()), cx)
                        };
                        let folder = match (s.folder(), s.pending_cwd.as_deref()) {
                            (Some(c), _) => Some(cwd_folder_label(c)),
                            (None, Some(p)) => Some(pending_folder_label(p)),
                            // The home folder, chosen.
                            (None, None) if s.cwd.as_deref().map(str::trim) == Some("~") => Some("~".to_string()),
                            _ => None,
                        };
                        let enter = self.entrance(&format!("sess:{}", s.id), Duration::from_millis(420));
                        div()
                            .id(SharedString::from(format!("sess-{}", s.id)))
                            .group(group_name.clone())
                            .relative()
                            .h(px(session_list::ROW_H))
                            .flex_shrink_0()
                            .w_full()
                            .min_w_0()
                            .px(px(10.0))
                            .py(px(7.0))
                            .rounded(px(scale::RADIUS))
                            .cursor_pointer()
                            .when_some(enter, |d, e| d.left(px((1.0 - e) * -10.0)).opacity(e))
                            .when(is_offline, |d| d.opacity(0.52))
                            .when(is_active, |d| {
                                d.bg(tint(colors::BG_ACTIVE(), 0.85)).child(
                                    div()
                                        .absolute()
                                        .left(px(0.))
                                        .top(px(9.))
                                        .bottom(px(9.))
                                        .w(px(2.))
                                        .rounded_full()
                                        .bg(tint(colors::ACCENT_LEAF(), 0.85))
                                        .shadow(vec![leaf_glow(0.45, 8.0, 0.0)]),
                                )
                            })
                            .hover(|st| st.bg(colors::BG_HOVER()))
                            .on_hover(cx.listener(move |this, over: &bool, _w, cx| {
                                // A quiet row's status cluster comes back in colour under the pointer.
                                let next = if *over { Some(sid_hover.clone()) } else if this.session_status.row_hover.as_deref() == Some(sid_hover.as_str()) { None } else { return };
                                if this.session_status.row_hover != next {
                                    this.session_status.row_hover = next;
                                    cx.notify();
                                }
                            }))
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                if is_offline {
                                    this.toast("This device is offline", false, cx);
                                    return;
                                }
                                // A click in the rename field is the field's.
                                if renaming_here {
                                    return;
                                }
                                this.select_session(sid.clone(), cx);
                                cx.notify();
                            }))
                            .on_mouse_down(
                                MouseButton::Right,
                                cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                                    // The field has its own menu (cut, copy, paste).
                                    if renaming_here {
                                        return;
                                    }
                                    let mut entries = vec![
                                        item("Open", None, MenuAction::OpenSession(sid_menu.clone())),
                                    ];
                                    if this.is_owner() {
                                        entries.push(MenuEntry::Item {
                                            icon: None,
                                            label: "Rename".into(),
                                            hint: is_active.then_some("F2"),
                                            action: MenuAction::RenameSession(sid_menu.clone(), RenameSite::Sidebar),
                                            disabled: is_offline,
                                            danger: false,
                                            checked: false,
                                        });
                                    }
                                    entries.extend([
                                        item("New session", Some("Ctrl+N"), MenuAction::NewSession),
                                        MenuEntry::Separator,
                                        item("Copy session ID", None, MenuAction::CopyText(sid_menu.clone(), "session ID")),
                                    ]);
                                    if let Some(c) = &cwd_menu {
                                        entries.push(item("Copy working directory", None, MenuAction::CopyText(c.clone(), "path")));
                                    }
                                    entries.push(MenuEntry::Separator);
                                    entries.push(MenuEntry::Item { icon: None, label: "Delete session…".into(), hint: None, action: MenuAction::DeleteSession(sid_menu.clone()), disabled: false, danger: true, checked: false });
                                    this.open_menu(ev.position, entries, None, cx);
                                    cx.stop_propagation();
                                }),
                            )
                            .flex()
                            .flex_col()
                            .gap(px(2.0))
                            .child(
                                div()
                                    .w_full()
                                    .min_w_0()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.))
                                    .child(if renaming_here {
                                        self.render_rename_field(SharedString::from(format!("sess-rename-{}", s.id)))
                                    } else {
                                        div()
                                            .id(SharedString::from(format!("sess-title-{}", s.id)))
                                            .flex_1()
                                            .min_w_0()
                                            .truncate()
                                            .text_size(px(12.5))
                                            .text_color(if is_offline {
                                                colors::TEXT_MUTED()
                                            } else if is_active {
                                                colors::TEXT_PRIMARY()
                                            } else {
                                                colors::TEXT_SECONDARY()
                                            })
                                            // Double-click the title to rename it.
                                            .on_click(cx.listener(move |this, ev: &ClickEvent, w, cx| {
                                                if ev.click_count() >= 2 && !is_offline {
                                                    this.begin_rename_session(sid_title.clone(), RenameSite::Sidebar, w, cx);
                                                    cx.stop_propagation();
                                                }
                                            }))
                                            .child(s.title.clone())
                                            .into_any_element()
                                    })
                                    .when(!renaming_here, |d| d.child(
                                        div()
                                            .flex_shrink_0()
                                            .text_size(px(10.5))
                                            .text_color(colors::TEXT_MUTED())
                                            // The delete button takes its place on hover.
                                            .group_hover(group_name.clone(), |st| st.opacity(0.0))
                                            .child(if is_offline {
                                                format!("offline · {}", relative_time(&s.updated_at))
                                            } else {
                                                relative_time(&s.updated_at)
                                            }),
                                    )),
                            )
                            .child(
                                // Folder on the left, status cluster on the right.
                                div()
                                    .w_full()
                                    .min_w_0()
                                    .min_h(px(22.))
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .flex()
                                            .items_center()
                                            .gap(px(4.))
                                            .text_size(px(10.5))
                                            .text_color(colors::TEXT_MUTED())
                                            // A session on a linked device: the link glyph, no chip.
                                            .when(is_peer || folder.is_some(), |d| {
                                                d.child(icon(if is_peer { Icon::Link } else { Icon::Folder }, 11.0, colors::TEXT_MUTED()))
                                            })
                                            .child(div().min_w_0().truncate().child(folder.unwrap_or_else(|| "No folder".into()))),
                                    )
                                    .children(cluster),
                            )
                            .child(
                                // Over the time, on hover.
                                div()
                                    .id(SharedString::from(format!("del-{}", s.id)))
                                    .absolute()
                                    .top(px(4.))
                                    .right(px(6.))
                                    .size(px(20.))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .rounded(px(scale::RADIUS))
                                    .bg(colors::BG_HOVER())
                                    .text_color(colors::TEXT_MUTED())
                                    .opacity(0.0)
                                    .when(renaming_here, |d| d.hidden())
                                    .group_hover(group_name, |st| st.opacity(1.0))
                                    .hover(|st| st.text_color(colors::ACCENT_RED()).bg(mix(colors::BG_HOVER(), colors::ACCENT_RED(), 0.16)))
                                    .tooltip(tooltip("Delete", None))
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.open_confirm_delete(sid_del.clone());
                                        cx.stop_propagation();
                                        cx.notify();
                                    }))
                                    .child(icon(Icon::Trash, 13.0, colors::TEXT_MUTED())),
                            )
                            .into_any_element()
                    })),
            )
            .children(self.render_usage_bar(cx))
            .into_any_element()
    }

    /// Marks a strip tab that is on screen in a pane other than the focused one.
    fn tiled_mark(&self, tab: &ActiveTab, active: bool) -> Option<AnyElement> {
        (!active && self.tab_is_tiled(tab)).then(|| {
            div()
                .absolute()
                .bottom_0()
                .left_0()
                .right_0()
                .h(px(1.5))
                .mx(px(10.))
                .rounded_full()
                .bg(tint(colors::ACCENT_LEAF(), 0.32))
                .into_any_element()
        })
    }

    /// The tiling entries for a tab's context menu.
    fn tile_menu_entries(&self, tab: &ActiveTab) -> Vec<MenuEntry> {
        let tiled = self.tab_is_tiled(tab);
        let on_screen = self.current_tiling().is_some_and(|t| t.layout.contains(tab));
        let mut out = Vec::new();
        if !on_screen {
            out.push(icon_item(Icon::Plus, "Open beside", None, MenuAction::TileBeside(tab.clone())));
        }
        if tiled {
            out.push(icon_item(Icon::X, "Fold pane back into tab", None, MenuAction::Untile(tab.clone())));
        }
        if !out.is_empty() {
            out.push(MenuEntry::Separator);
        }
        out
    }

    fn render_top_bar(&self, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        let new_tab_open = self.context_menu.as_ref().is_some_and(|m| m.owner == Some(MenuOwner::NewTab));
        // "Working" is already said by the tab's pulse and the transcript's
        // "Working for…" row; the bar only carries cache use and errors.
        let has_status_pills = self.last_cache_stats.is_some() || self.status_error.is_some();
        let active_sid = self.active_session_id.clone().unwrap_or_default();
        let session_busy = !active_sid.is_empty() && self.session_is_busy(&active_sid);
        let chat_title = if active_sid.is_empty() {
            "Chat".to_string()
        } else {
            self.session_tab_title(&active_sid)
        };
        let chat_active = matches!(self.active_tab, Some(ActiveTab::Chat) | None);
        let open_subagents: Vec<SubagentDetail> = self
            .active_detail()
            .map(|d| {
                d.subagents
                    .iter()
                    .filter(|s| !self.closed_subagent_tabs.contains(&(active_sid.clone(), s.id.clone())))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let session_terminals: Vec<&TerminalPane> = self
            .terminals
            .iter()
            .filter(|t| t.session_id == active_sid || t.session_id.is_empty())
            .collect();
        let session_browsers: Vec<(String, String, String)> = self
            .browsers
            .iter()
            .filter(|b| b.session_id == active_sid || b.session_id.is_empty())
            .map(|b| (b.id.clone(), b.title.clone(), b.url.clone()))
            .collect();
        let present_tabs: Vec<String> = std::iter::once("chat".to_string())
            .chain(open_subagents.iter().map(|s| format!("sub:{}", s.id)))
            .chain(self.docs.iter().filter(|d| d.session_id == active_sid).map(|d| format!("doc:{}", d.id)))
            .chain(self.session_viewers(&active_sid).map(|v| format!("view:{}", v.id)))
            .chain(session_terminals.iter().map(|t| format!("term:{}", t.id)))
            .chain(session_browsers.iter().map(|b| format!("br:{}", b.0)))
            .collect();
        *self.tab_order.borrow_mut() = present_tabs.clone();
        let orphan_ghosts = self.ghosts_before(None, &present_tabs);

        div()
            .id("title-bar")
            .w_full()
            .min_w_0()
            .h(px(TITLE_BAR_H))
            .flex_shrink_0()
            .border_b_1()
            .border_color(colors::BORDER_SUBTLE())
            .bg(colors::BG_SURFACE())
            .relative()
            .flex()
            .child(rim_light(0.05))
            .child(self.render_brand(cx))
            .child(self.strip_drop_target(
                div()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .relative()
                    .flex()
                    .overflow_hidden()
                    .children(self.strip_fold_glow())
                    .child({
                        // The pulse beside the title says "working"; the glyph stays calm.
                        let icon_color = if chat_active {
                            colors::TEXT_PRIMARY()
                        } else {
                            colors::TEXT_MUTED()
                        };
                        let chat_tab_id = ActiveTab::Chat.tab_id(&active_sid);
                        let chat_tab_id_menu = chat_tab_id.clone();
                        let chat_tooltip = format!("{} [{}]", chat_title, chat_tab_id);
                        let chat_tile_menu = self.tile_menu_entries(&ActiveTab::Chat);
                        let renaming_tab = self.session_rename.editing(&active_sid, RenameSite::Tab);
                        let rename_sid = active_sid.clone();
                        let rename_sid_menu = active_sid.clone();
                        let can_rename = !active_sid.is_empty() && self.is_owner();
                        let chat_label: AnyElement = if renaming_tab {
                            self.render_rename_field(SharedString::from("stab-main-chat-rename"))
                        } else {
                            div().flex_1().min_w_0().truncate().child(chat_title).into_any_element()
                        };
                        self.draggable(self.raise_tab("chat", tab_item_el(
                            SharedString::from("stab-main-chat"),
                            Icon::ChatCircle,
                            icon_color,
                            chat_label,
                            chat_active,
                        )), &ActiveTab::Chat, cx)
                        .children(self.tiled_mark(&ActiveTab::Chat, chat_active))
                        .when(!renaming_tab, |d| d.tooltip(tooltip(chat_tooltip, None)))
                        .on_click(cx.listener(move |this, ev: &ClickEvent, w, cx| {
                            if this.session_rename.editing(&rename_sid, RenameSite::Tab) {
                                return;
                            }
                            // Double-click the tab to rename its session.
                            if ev.click_count() >= 2 && can_rename {
                                this.begin_rename_session(rename_sid.clone(), RenameSite::Tab, w, cx);
                                return;
                            }
                            this.active_tab = Some(ActiveTab::Chat);
                            cx.notify();
                        }))
                        .on_mouse_down(
                            MouseButton::Right,
                            cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                                if this.session_rename.editing(&rename_sid_menu, RenameSite::Tab) {
                                    return;
                                }
                                let mut entries = chat_tile_menu.clone();
                                if can_rename {
                                    entries.push(icon_item(
                                        Icon::PencilSimple,
                                        "Rename session",
                                        Some("F2"),
                                        MenuAction::RenameSession(rename_sid_menu.clone(), RenameSite::Tab),
                                    ));
                                }
                                entries.extend([
                                    icon_item(
                                        Icon::Copy,
                                        "Copy Tab ID",
                                        None,
                                        MenuAction::CopyText(chat_tab_id_menu.clone(), "Tab ID"),
                                    ),
                                    MenuEntry::Separator,
                                    icon_item(Icon::Plus, "New session", Some("Ctrl+N"), MenuAction::NewSession),
                                    icon_item(Icon::Globe, "New browser tab", None, MenuAction::NewBrowserTab),
                                    icon_item(Icon::Terminal, "New terminal tab", None, MenuAction::NewTerminalTab),
                                ]);
                                this.open_menu(ev.position, entries, None, cx);
                                cx.stop_propagation();
                            }),
                        )
                        .when(session_busy, |d| {
                            d.child(pulse_dot(SharedString::from("stab-p-main"), colors::ACCENT_AMBER()))
                        })
                    })
                    .children(open_subagents.into_iter().flat_map(|sub| {
                        let (sub_click, sub_mid, sub_menu, sub_close) =
                            (sub.id.clone(), sub.id.clone(), sub.id.clone(), sub.id.clone());
                        let is_active = self.active_tab == Some(ActiveTab::Subagent(sub.id.clone()));
                        let live_key = Self::live_key(&active_sid, Some(&sub.id));
                        let running = sub.status == "running"
                            || self.live_sessions.get(&live_key).map(|l| l.streaming_active).unwrap_or(false);
                        let group_name = SharedString::from(format!("subtab-g-{}", sub.id));
                        let failed = sub.status == "failed";
                        if failed && is_active {
                            self.seen_failed_subagents.borrow_mut().insert(sub.id.clone());
                        }
                        let icon_color = if failed && !is_active && self.seen_failed_subagents.borrow().contains(&sub.id) {
                            // Acknowledged: muted like an idle tab, with a trace of red.
                            mix(colors::TEXT_MUTED(), colors::ACCENT_RED(), 0.35)
                        } else if failed {
                            colors::ACCENT_RED()
                        } else if is_active {
                            colors::ACCENT_BLUE()
                        } else {
                            colors::TEXT_MUTED()
                        };
                        let sub_tab_id = ActiveTab::Subagent(sub.id.clone()).tab_id(&active_sid);
                        let sub_tab_id_menu = sub_tab_id.clone();
                        let sub_tooltip = format!("{} [{}]", sub.title, sub_tab_id);
                        let tab_key = format!("sub:{}", sub.id);
                        let mut out = self.ghosts_before(Some(&tab_key), &present_tabs);
                        let me = ActiveTab::Subagent(sub.id.clone());
                        let tile_menu = self.tile_menu_entries(&me);
                        let tab = self.draggable(self.raise_tab(&tab_key, tab_item(
                            SharedString::from(format!("subtab-{}", sub.id)),
                            Icon::Sparkle,
                            icon_color,
                            sub.title.clone(),
                            is_active,
                        )), &me, cx)
                        .children(self.tiled_mark(&me, is_active))
                        .tooltip(tooltip(sub_tooltip, None))
                        .group(group_name.clone())
                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                            this.active_tab = Some(ActiveTab::Subagent(sub_click.clone()));
                            cx.notify();
                        }))
                        .on_mouse_down(
                            MouseButton::Middle,
                            cx.listener(move |this, _ev, _w, cx| {
                                this.close_subagent_tab(sub_mid.clone(), cx);
                                cx.stop_propagation();
                            }),
                        )
                        .on_mouse_down(
                            MouseButton::Right,
                            cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                                let label = if running {
                                    "Stop & close subagent tab"
                                } else {
                                    "Close subagent tab"
                                };
                                let mut entries = tile_menu.clone();
                                entries.extend([
                                    icon_item(
                                        Icon::Copy,
                                        "Copy Tab ID",
                                        None,
                                        MenuAction::CopyText(sub_tab_id_menu.clone(), "Tab ID"),
                                    ),
                                    MenuEntry::Separator,
                                    MenuEntry::Item {
                                        icon: Some(Icon::X),
                                        label: label.into(),
                                        hint: Some("Ctrl+W"),
                                        action: MenuAction::CloseSubagentTab(sub_menu.clone()),
                                        disabled: false,
                                        danger: running,
                                        checked: false,
                                    },
                                ]);
                                this.open_menu(ev.position, entries, None, cx);
                                cx.stop_propagation();
                            }),
                        )
                        .when(running, |d| {
                            d.child(pulse_dot(SharedString::from(format!("subtab-p-{}", sub.id)), colors::ACCENT_AMBER()))
                        })
                        .child(
                            div()
                                .id(SharedString::from(format!("subtabx-{}", sub.id)))
                                .size(px(18.))
                                .flex_shrink_0()
                                .rounded(px(4.))
                                .flex()
                                .items_center()
                                .justify_center()
                                .opacity(if is_active { 1.0 } else { 0.0 })
                                .group_hover(group_name, |s| s.opacity(1.0))
                                .text_color(colors::TEXT_MUTED())
                                .hover(|s| s.text_color(colors::TEXT_PRIMARY()).bg(colors::BG_HOVER()))
                                .tooltip(tooltip(
                                    if running { "Stop & close subagent" } else { "Close tab" },
                                    None,
                                ))
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    this.close_subagent_tab(sub_close.clone(), cx);
                                    cx.stop_propagation();
                                }))
                                .child(icon(Icon::X, 11.0, colors::TEXT_MUTED())),
                        );
                        out.push(tab.into_any_element());
                        out
                    }))
                    .children(self.render_doc_tabs(&active_sid, &present_tabs, cx))
                    .children(self.render_viewer_tabs(&active_sid, &present_tabs, cx))
                    .children(session_terminals.into_iter().flat_map(|t| {
                        let (tid, tid_close, tid_mid, tid_menu) =
                            (t.id.clone(), t.id.clone(), t.id.clone(), t.id.clone());
                        let is_active = self.active_tab == Some(ActiveTab::Terminal(t.id.clone()));
                        let group_name = SharedString::from(format!("tab-g-{}", t.id));
                        let icon_color = if t.exited.is_some() {
                            colors::TEXT_MUTED()
                        } else if is_active {
                            colors::ACCENT_GREEN()
                        } else {
                            tint(colors::ACCENT_GREEN(), 0.65)
                        };
                        let term_tab_id = ActiveTab::Terminal(t.id.clone()).tab_id(&active_sid);
                        let term_tab_id_menu = term_tab_id.clone();
                        let term_tooltip = format!("{} [{}]", t.title, term_tab_id);
                        let tab_key = format!("term:{}", t.id);
                        let mut out = self.ghosts_before(Some(&tab_key), &present_tabs);
                        let me = ActiveTab::Terminal(t.id.clone());
                        let tile_menu = self.tile_menu_entries(&me);
                        let tab = self.draggable(self.raise_tab(&tab_key, tab_item(
                            SharedString::from(format!("tab-{}", t.id)),
                            Icon::Terminal,
                            icon_color,
                            t.title.clone(),
                            is_active,
                        )), &me, cx)
                        .children(self.tiled_mark(&me, is_active))
                        .tooltip(tooltip(term_tooltip, None))
                        .group(group_name.clone())
                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                            this.active_tab = Some(ActiveTab::Terminal(tid.clone()));
                            cx.notify();
                        }))
                        .on_mouse_down(
                            MouseButton::Middle,
                            cx.listener(move |this, _ev, _w, cx| {
                                this.close_terminal(tid_mid.clone());
                                cx.stop_propagation();
                                cx.notify();
                            }),
                        )
                        .on_mouse_down(
                            MouseButton::Right,
                            cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                                let mut entries = tile_menu.clone();
                                entries.extend([
                                    icon_item(
                                        Icon::Copy,
                                        "Copy Tab ID",
                                        None,
                                        MenuAction::CopyText(term_tab_id_menu.clone(), "Tab ID"),
                                    ),
                                    icon_item(Icon::Eraser, "Clear output", None, MenuAction::ClearTerminal(tid_menu.clone())),
                                    MenuEntry::Separator,
                                    MenuEntry::Item {
                                        icon: Some(Icon::X),
                                        label: "Close tab".into(),
                                        hint: Some("Ctrl+W"),
                                        action: MenuAction::CloseTerminal(tid_menu.clone()),
                                        disabled: false,
                                        danger: true,
                                        checked: false,
                                    },
                                ]);
                                this.open_menu(ev.position, entries, None, cx);
                                cx.stop_propagation();
                            }),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("tabx-{}", t.id)))
                                .size(px(18.))
                                .flex_shrink_0()
                                .rounded(px(4.))
                                .flex()
                                .items_center()
                                .justify_center()
                                .opacity(if is_active { 1.0 } else { 0.0 })
                                .group_hover(group_name, |s| s.opacity(1.0))
                                .text_color(colors::TEXT_MUTED())
                                .hover(|s| s.text_color(colors::TEXT_PRIMARY()).bg(colors::BG_HOVER()))
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    this.close_terminal(tid_close.clone());
                                    cx.stop_propagation();
                                    cx.notify();
                                }))
                                .child(icon(Icon::X, 11.0, colors::TEXT_MUTED())),
                        );
                        out.push(tab.into_any_element());
                        out
                    }))
                    .children(session_browsers.into_iter().flat_map(|(bid, btitle, burl)| {
                        let (bid_click, bid_mid, bid_menu, bid_close) =
                            (bid.clone(), bid.clone(), bid.clone(), bid.clone());
                        let is_active = self.active_tab == Some(ActiveTab::Browser(bid.clone()));
                        let group_name = SharedString::from(format!("btab-g-{}", bid));
                        // No dot: the session's tab already says its agent is
                        // working, the page's own bar says who drives it and
                        // shows it loading (a hidden page may never say it
                        // finished, which left a dot on for good).
                        let icon_color = if is_active {
                            colors::ACCENT_BLUE()
                        } else {
                            tint(colors::ACCENT_BLUE(), 0.7)
                        };
                        let browser_tab_id = ActiveTab::Browser(bid.clone()).tab_id(&active_sid);
                        let browser_tab_id_copy = browser_tab_id.clone();
                        let browser_tab_id_link = browser_tab_id.clone();
                        let tooltip_text = format!("{} — {} [{}]", btitle, burl, browser_tab_id);
                        let tab_key = format!("br:{}", bid);
                        let mut out = self.ghosts_before(Some(&tab_key), &present_tabs);
                        let me = ActiveTab::Browser(bid.clone());
                        let tile_menu = self.tile_menu_entries(&me);
                        let tab = self.draggable(self.raise_tab(&tab_key, tab_item(
                            SharedString::from(format!("btab-{}", bid)),
                            Icon::Globe,
                            icon_color,
                            btitle,
                            is_active,
                        )), &me, cx)
                        .children(self.tiled_mark(&me, is_active))
                        .tooltip(tooltip(tooltip_text, None))
                        .group(group_name.clone())
                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                            this.active_tab = Some(ActiveTab::Browser(bid_click.clone()));
                            cx.notify();
                        }))
                        .on_mouse_down(
                            MouseButton::Middle,
                            cx.listener(move |this, _ev, _w, cx| {
                                this.close_browser_tab(bid_mid.clone(), cx);
                                cx.stop_propagation();
                            }),
                        )
                        .on_mouse_down(
                            MouseButton::Right,
                            cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                                let mut entries = tile_menu.clone();
                                entries.extend([
                                    icon_item(
                                        Icon::Link,
                                        "Link tab in chat",
                                        None,
                                        MenuAction::LinkTabInChat(browser_tab_id_link.clone()),
                                    ),
                                    icon_item(
                                        Icon::Copy,
                                        "Copy Tab ID",
                                        None,
                                        MenuAction::CopyText(browser_tab_id_copy.clone(), "Tab ID"),
                                    ),
                                    MenuEntry::Separator,
                                    MenuEntry::Item {
                                        icon: Some(Icon::X),
                                        label: "Close browser tab".into(),
                                        hint: Some("Ctrl+W"),
                                        action: MenuAction::CloseBrowserTab(bid_menu.clone()),
                                        disabled: false,
                                        danger: true,
                                        checked: false,
                                    },
                                ]);
                                this.open_menu(ev.position, entries, None, cx);
                                cx.stop_propagation();
                            }),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("btabx-{}", bid)))
                                .size(px(18.))
                                .flex_shrink_0()
                                .rounded(px(4.))
                                .flex()
                                .items_center()
                                .justify_center()
                                .opacity(if is_active { 1.0 } else { 0.0 })
                                .group_hover(group_name, |s| s.opacity(1.0))
                                .text_color(colors::TEXT_MUTED())
                                .hover(|s| s.text_color(colors::TEXT_PRIMARY()).bg(colors::BG_HOVER()))
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    this.close_browser_tab(bid_close.clone(), cx);
                                    cx.stop_propagation();
                                }))
                                .child(icon(Icon::X, 11.0, colors::TEXT_MUTED())),
                        );
                        out.push(tab.into_any_element());
                        out
                    }))
                    .children(orphan_ghosts)
                    .child(
                        div()
                            .id("new-tab-btn")
                            .h_full()
                            .w(px(36.0))
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .when(new_tab_open, |d| d.bg(colors::BG_ELEVATED()))
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .drag_over::<DragMediaFile>(|s, _, _, _| {
                                s.bg(pill_bg(colors::ACCENT_BLUE()))
                                    .border_1()
                                    .border_color(colors::ACCENT_BLUE())
                            })
                            .on_drop(cx.listener(|this, drag: &DragMediaFile, _w, cx| {
                                let url = path_to_file_url(&drag.path);
                                this.queue_new_browser_tab(
                                    Some(url),
                                    Some(drag.title.clone()),
                                    None,
                                    false,
                                    true,
                                    cx,
                                );
                            }))
                            .when(!new_tab_open, |d| d.tooltip(tooltip("New tab", None)))
                            .on_click(cx.listener(|this, ev: &ClickEvent, _w, cx| {
                                if std::mem::take(&mut this.suppress_new_tab_click) {
                                    return;
                                }
                                if this.context_menu.as_ref().is_some_and(|m| m.owner == Some(MenuOwner::NewTab)) {
                                    this.context_menu = None;
                                    cx.notify();
                                    return;
                                }
                                let p = ev.position();
                                this.open_new_tab_menu(point(p.x - px(16.), px(42.0)), cx);
                            }))
                            .child(icon(
                                Icon::Plus,
                                13.5,
                                if new_tab_open { colors::TEXT_PRIMARY() } else { colors::TEXT_SECONDARY() },
                            )),
                    )
                    .child(
                        drag_region("new-tab-drop-zone")
                            .flex_1()
                            .min_w(px(24.0))
                            .drag_over::<DragMediaFile>(|s, _, _, _| {
                                s.bg(tint(colors::ACCENT_BLUE(), 0.14))
                                    .border_b_2()
                                    .border_color(colors::ACCENT_BLUE())
                            })
                            .on_drop(cx.listener(|this, drag: &DragMediaFile, _w, cx| {
                                let url = path_to_file_url(&drag.path);
                                this.queue_new_browser_tab(
                                    Some(url),
                                    Some(drag.title.clone()),
                                    None,
                                    false,
                                    true,
                                    cx,
                                );
                            })),
                    ),
                cx,
            ))
            .when(has_status_pills, |d| {
                d.child(
                    div()
                        .flex_shrink_0()
                        .h_full()
                        .px(px(10.0))
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        // Cache use is information, not a status: quiet text
                        // that reads on hover, never a coloured light.
                        .when_some(self.last_cache_stats.clone(), |d, stats| {
                            d.child(
                                div()
                                    .id("cache-pill")
                                    .h(px(scale::CONTROL_SM))
                                    .px(px(8.0))
                                    .flex()
                                    .items_center()
                                    .rounded(px(scale::RADIUS))
                                    .text_size(px(11.0))
                                    .text_color(colors::TEXT_MUTED())
                                    .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_SECONDARY()))
                                    .tooltip(tooltip(
                                        format!(
                                            "in {} · out {} · cache read {} · write {}",
                                            format_tokens(stats.input_tokens),
                                            format_tokens(stats.output_tokens),
                                            format_tokens(stats.cache_read_tokens),
                                            format_tokens(stats.cache_write_tokens)
                                        ),
                                        None,
                                    ))
                                    .child(format!("{}% cached", (stats.cache_hit_rate * 100.0).round() as i32)),
                            )
                        })
                        .when_some(self.status_error.clone(), |d, err| {
                            d.child(
                                div()
                                    .id("error-pill")
                                    .max_w(px(260.))
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .px(px(8.0))
                                    .py(px(2.0))
                                    .rounded(px(5.0))
                                    .bg(pill_bg(colors::ACCENT_RED()))
                                    .text_size(px(11.0))
                                    .text_color(colors::ACCENT_RED())
                                    .tooltip(tooltip(err.clone(), None))
                                    .child(div().min_w_0().truncate().child(err))
                                    .child(
                                        div()
                                            .id("error-dismiss")
                                            .flex()
                                            .items_center()
                                            .cursor_pointer()
                                            .hover(|s| s.text_color(colors::TEXT_PRIMARY()))
                                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                                this.status_error = None;
                                                cx.notify();
                                            }))
                                            .child(icon(Icon::X, 11.0, colors::ACCENT_RED())),
                                    ),
                            )
                        }),
                )
            })
            .child(
                div()
                    .flex_shrink_0()
                    .h_full()
                    .flex()
                    .items_center()
                    .gap(px(2.0))
                    .pr(px(6.0))
                    .children(self.render_remote_button(cx))
                    .children(self.render_devices_button(cx))
                    .child(self.render_layout_button(cx)),
            )
            .children(self.render_window_controls(window))
    }

    /// The composer, and the cards that stand over it (sign-in, permissions, set-up, scheduled
    /// messages, running tasks, a command's card). `home_stage` places the two.
    fn render_chat_bar(&self, cx: &mut Context<Self>) -> (Option<AnyElement>, AnyElement) {
        let draft = self.chat_input.read(cx).value().to_string();
        let canonical_draft = self.chat_input.read(cx).canonical_value();
        self.composer_x.ghost.note_shown(self.active_session_id.as_deref());
        let lit = self.composer_glow_level(!draft.is_empty());
        let draft_colors = find_colors(&draft);
        let mentions = self.extract_mentions_from_input(&canonical_draft);
        let can_send = !draft.trim().is_empty() || !self.pending_attachments.is_empty();
        // What the composer's row has room for: the folder and branch chips drop first, then the reasoning.
        let row_fit = self.composer_row_fit(cx);
        let target_model = self.target_model_for_composer(&canonical_draft);
        let setup_card = self.render_provider_setup_card(&canonical_draft, cx);
        let permission_cards = self.render_permission_cards(cx);
        let cards: Vec<AnyElement> = self
            .render_auth_banner()
            .into_iter()
            .chain(permission_cards)
            .chain(setup_card)
            .chain(self.render_schedule_tray(cx))
            .chain(self.render_running_tasks(cx))
            // The slash command's card sits right over the composer; the pills stay above it.
            .chain(self.render_command_card(cx))
            .collect();
        let above = (!cards.is_empty()).then(|| {
            div().w_full().px(px(16.0)).pt(px(6.0)).pb(px(2.0)).flex().flex_col().items_center().gap(px(8.0)).children(cards).into_any_element()
        });
        let collapse = self.composer_collapse();
        // On the home view it has no box: its words stand on the ground (home.rs).
        let boxed = self.composer_box();
        self.chat_input.update(cx, |input, _| input.boxed = boxed);

        let composer = div()
            .w_full()
            .px(px(16.0))
            .pb(px(14.0))
            .pt(px(6.0))
            .flex()
            .flex_col()
            .items_center()
            .child(
                div()
                    .w_full()
                    .max_w(px(CHAT_MAX_W + 40.))
                    .min_w_0()
                    .when_some(collapse, |d, h| d.min_h(px(h)))
                    // On a click, not on the press: the button under it would move away.
                    .when(self.home.on(), |d| {
                        d.capture_any_mouse_up(cx.listener(|this, ev: &MouseUpEvent, _, cx| {
                            if ev.button == MouseButton::Left {
                                this.home.to_top();
                                cx.notify();
                            }
                        }))
                    })
                    .relative()
                    .p(px(8.0))
                    .rounded(px(12.0))
                    .bg(tint(colors::BG_ELEVATED(), boxed))
                    .border_1()
                    .border_color({
                        let edge = mix(colors::BORDER_STRONG(), tint(colors::ACCENT_LEAF(), 0.24), lit);
                        tint(edge, edge.a * boxed)
                    })
                    .shadow({
                        let mut sh = float_shadow();
                        if lit > 0.001 {
                            sh.push(leaf_glow(0.07 * lit, 36.0, 0.0));
                        }
                        for s in &mut sh {
                            s.color.a *= boxed;
                        }
                        sh
                    })
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child({
                        let cell = self.composer_bounds.clone();
                        let entity = cx.entity_id();
                        canvas(
                            move |b, window, cx| {
                                let resized = cell.get().map_or(true, |old| (f32::from(old.size.width) - f32::from(b.size.width)).abs() > 0.5);
                                cell.set(Some(b));
                                if resized {
                                    // The row's fit (composer_menu.rs) used the old width: go round again with this one.
                                    window.defer(cx, move |_, cx| cx.notify(entity));
                                }
                            },
                            |_, _, _, _| {},
                        )
                        .absolute()
                        .inset_0()
                    })
                    .child(rim_light((0.07 + 0.05 * lit) * boxed))
                    .when(!draft_colors.is_empty(), |d| {
                        let chips: Vec<AnyElement> = draft_colors
                            .iter()
                            .enumerate()
                            .map(|(ci, (range, c))| {
                                let lit = draft.get(range.clone()).unwrap_or("").to_string();
                                let range = range.clone();
                                let col = *c;
                                div()
                                    .id(SharedString::from(format!("chat-color-chip-{ci}")))
                                    .px(px(7.))
                                    .py(px(2.5))
                                    .rounded(px(6.))
                                    .bg(colors::BG_SURFACE())
                                    .border_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .flex()
                                    .items_center()
                                    .gap(px(5.))
                                    .font_family(MONO_FONT)
                                    .text_size(px(11.))
                                    .text_color(colors::TEXT_SECONDARY())
                                    .cursor_pointer()
                                    .hover(|s| {
                                        s.bg(colors::BG_HOVER())
                                            .border_color(colors::BORDER_STRONG())
                                            .text_color(colors::TEXT_PRIMARY())
                                    })
                                    .on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                                        let pos = ev.position();
                                        let anchor = point(pos.x, (pos.y - px(290.)).max(px(12.)));
                                        this.open_color_bubble(
                                            col,
                                            anchor,
                                            ColorBubbleTarget::ChatInput { range: range.clone() },
                                            cx,
                                        );
                                    }))
                                    .child(
                                        div()
                                            .size(px(11.))
                                            .rounded(px(3.))
                                            .bg(rgba(col.to_u32()))
                                            .border_1()
                                            .border_color(rgba(0xffffff44)),
                                    )
                                    .child(lit)
                                    .into_any_element()
                            })
                            .collect();
                        d.child(
                            div()
                                .flex()
                                .flex_wrap()
                                .items_center()
                                .gap(px(5.))
                                .children(chips),
                        )
                    })
                    .when(!self.pending_attachments.is_empty(), |d| {
                        let chips: Vec<AnyElement> = self
                            .pending_attachments
                            .iter()
                            .map(|att| {
                                let unsupported = target_model
                                    .is_some_and(|m| !m.supports_media(att.kind));
                                let warning_tip = if unsupported {
                                    let model_name = target_model
                                        .map(|m| m.agent_alias.as_str())
                                        .unwrap_or("Current model");
                                    match self.capable_model_label_for(att.kind) {
                                        Some(alt) => format!(
                                            "{model_name} doesn't natively support {} — tc read will return metadata & delegate hint (or @mention {alt})",
                                            att.kind.as_str()
                                        ),
                                        None => format!(
                                            "{model_name} doesn't natively support {} — tc read will return metadata & tool hints",
                                            att.kind.as_str()
                                        ),
                                    }
                                } else {
                                    "Click to expand preview".to_string()
                                };

                                let preview_path = att.preview_path.clone();
                                let preview_title = att.name.clone();
                                let preview_kind = att.kind;
                                let preview_mime = att.mime_type.clone();
                                let preview_size = att.size_bytes;
                                let remove_id = att.id.clone();

                                let thumb: AnyElement = if att.kind == MediaKind::Image && att.preview_path.is_file() {
                                    div()
                                        .w(px(34.0))
                                        .h(px(34.0))
                                        .flex_shrink_0()
                                        .overflow_hidden()
                                        .rounded(px(4.0))
                                        .bg(colors::BG_ACTIVE())
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .child(
                                            img(att.preview_path.clone())
                                                .w(px(34.0))
                                                .h(px(34.0))
                                                .object_fit(ObjectFit::Cover)
                                                .rounded(px(4.0)),
                                        )
                                        .into_any_element()
                                } else {
                                    let badge = match att.kind {
                                        MediaKind::Image => "IMG",
                                        MediaKind::Video => "VID",
                                        MediaKind::Audio => "AUD",
                                    };
                                    div()
                                        .w(px(34.0))
                                        .h(px(34.0))
                                        .flex_shrink_0()
                                        .rounded(px(4.0))
                                        .bg(colors::BG_ACTIVE())
                                        .flex()
                                        .flex_col()
                                        .items_center()
                                        .justify_center()
                                        .gap(px(1.0))
                                        .child(icon(
                                            if att.kind == MediaKind::Video { Icon::PlayFill } else { Icon::FileText },
                                            11.0,
                                            if unsupported { colors::ACCENT_AMBER() } else { colors::ACCENT_GREEN() },
                                        ))
                                        .child(
                                            div()
                                                .text_size(px(8.0))
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(colors::TEXT_MUTED())
                                                .child(badge),
                                        )
                                        .into_any_element()
                                };

                                div()
                                    .id(SharedString::from(format!("att-chip-{}", att.id)))
                                    .flex()
                                    .items_center()
                                    .gap(px(8.0))
                                    .p(px(5.0))
                                    .pr(px(6.0))
                                    .rounded(px(7.0))
                                    .bg(if unsupported {
                                        tint(colors::ACCENT_AMBER(), 0.08)
                                    } else {
                                        colors::BG_SURFACE()
                                    })
                                    .border_1()
                                    .border_color(if unsupported {
                                        tint(colors::ACCENT_AMBER(), 0.55)
                                    } else {
                                        colors::BORDER_SUBTLE()
                                    })
                                    .hover(|s| {
                                        s.border_color(if unsupported {
                                            colors::ACCENT_AMBER()
                                        } else {
                                            colors::BORDER_STRONG()
                                        })
                                    })
                                    .cursor_pointer()
                                    .tooltip(tooltip(warning_tip, None))
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.open_media_preview(
                                            preview_path.clone(),
                                            preview_title.clone(),
                                            preview_kind,
                                            Some(preview_mime.clone()),
                                            Some(preview_size),
                                            None,
                                            cx,
                                        );
                                    }))
                                    .child(thumb)
                                    .child(
                                        div()
                                            .flex()
                                            .flex_col()
                                            .gap(px(1.0))
                                            .child(
                                                div()
                                                    .flex()
                                                    .items_center()
                                                    .gap(px(4.0))
                                                    .child(
                                                        div()
                                                            .text_size(px(11.5))
                                                            .font_weight(FontWeight::SEMIBOLD)
                                                            .text_color(colors::TEXT_PRIMARY())
                                                            .child(att.name.clone()),
                                                    )
                                                    .when(unsupported, |d| {
                                                        d.child(
                                                            div()
                                                                .px(px(4.0))
                                                                .rounded(px(3.0))
                                                                .bg(tint(colors::ACCENT_AMBER(), 0.22))
                                                                .text_size(px(9.5))
                                                                .font_weight(FontWeight::BOLD)
                                                                .text_color(colors::ACCENT_AMBER())
                                                                .child("!"),
                                                        )
                                                    }),
                                            )
                                            .child(
                                                div()
                                                    .max_w(px(130.0))
                                                    .truncate()
                                                    .text_size(px(10.0))
                                                    .text_color(colors::TEXT_MUTED())
                                                    .child(match &att.original_filename {
                                                        Some(f) => format!("{f} · {}", format_bytes(att.size_bytes)),
                                                        None => format_bytes(att.size_bytes),
                                                    }),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .id(SharedString::from(format!("att-rm-{}", att.id)))
                                            .w(px(18.0))
                                            .h(px(18.0))
                                            .flex_shrink_0()
                                            .rounded(px(4.0))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .hover(|s| s.bg(colors::BG_HOVER()))
                                            .cursor_pointer()
                                            .tooltip(tooltip("Remove attachment", None))
                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.remove_pending_attachment(&remove_id, cx);
                                                cx.stop_propagation();
                                            }))
                                            .child(icon(Icon::X, 10.0, colors::TEXT_MUTED())),
                                    )
                                    .into_any_element()
                            })
                            .collect();
                        d.child(div().flex().flex_wrap().gap(px(6.)).children(chips))
                    })
                    .when(!mentions.is_empty() || self.draft_has_licensing_macro(&draft), |d| {
                        let show_licensing_chip = self.draft_has_licensing_macro(&draft)
                            && !mentions.iter().any(|m| Self::base_alias(&m.agent).eq_ignore_ascii_case("licensing"));
                        let licensing_chip = show_licensing_chip.then(|| {
                            let (lic_model, lic_reasoning) = self.resolved_licensing_target();
                            let lic_label = lic_model
                                .map(|m| m.display_name.clone())
                                .unwrap_or_else(|| "Auto".to_string());
                            let lic_rsn = lic_model
                                .filter(|m| m.supports_reasoning && lic_reasoning != ReasoningLevel::None)
                                .map(|_| lic_reasoning.label().to_string());
                            let editing_lic = matches!(
                                self.picker.as_ref().map(|p| &p.mode),
                                Some(PickerMode::LicensingPref)
                            );
                            div()
                                .id("mchip-licensing-macro")
                                .flex()
                                .items_center()
                                .gap(px(5.0))
                                .px(px(8.0))
                                .py(px(3.0))
                                .rounded(px(6.0))
                                .bg(pill_bg(colors::ACCENT_PURPLE()))
                                .border_1()
                                .border_color(tint(colors::ACCENT_PURPLE(), 0.4))
                                .hover(|s| s.border_color(colors::ACCENT_PURPLE()))
                                .cursor_pointer()
                                .text_size(px(11.5))
                                .when(!editing_lic, |d| d.tooltip(tooltip("Change Licensing model or reasoning", None)))
                                .on_click(cx.listener(|this, ev: &ClickEvent, _w, cx| {
                                    let p = ev.position();
                                    this.open_licensing_pref_picker(point(p.x, p.y - px(10.)), cx);
                                }))
                                .child(div().font_weight(FontWeight::SEMIBOLD).text_color(colors::ACCENT_PURPLE()).child("$licensing"))
                                .child(div().text_color(colors::TEXT_PRIMARY()).child(lic_label))
                                .when_some(lic_rsn, |d, r| {
                                    d.child(div().text_color(colors::TEXT_MUTED()).child("·"))
                                        .child(div().text_color(colors::ACCENT_AMBER()).child(r))
                                })
                                .child(icon(Icon::CaretDown, 11.0, colors::TEXT_MUTED()))
                        });
                        d.child(
                            div()
                                .flex()
                                .flex_wrap()
                                .gap(px(6.))
                                .px(px(2.))
                                .children(mentions.iter().map(|m| {
                            let alias = m.agent.clone();
                            let editing_this = matches!(
                                self.picker.as_ref().map(|p| &p.mode),
                                Some(PickerMode::Edit { alias: a, .. }) if a.eq_ignore_ascii_case(&m.agent)
                            );
                            div()
                                .id(SharedString::from(format!("mchip-{}", m.agent)))
                                .flex()
                                .items_center()
                                .gap(px(5.0))
                                .px(px(8.0))
                                .py(px(3.0))
                                .rounded(px(6.0))
                                .bg(pill_bg(colors::ACCENT_BLUE()))
                                .border_1()
                                .border_color(tint(colors::ACCENT_BLUE(), 0.4))
                                .hover(|s| s.border_color(colors::ACCENT_BLUE()))
                                .cursor_pointer()
                                .text_size(px(11.5))
                                .when(!editing_this, |d| d.tooltip(tooltip("Change model or reasoning", None)))
                                .on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                                    let p = ev.position();
                                    this.open_mention_editor(alias.clone(), point(p.x, p.y - px(10.)), cx);
                                }))
                                .child(div().font_weight(FontWeight::SEMIBOLD).text_color(colors::ACCENT_BLUE()).child(format!("@{}", m.agent)))
                                .child(div().text_color(colors::TEXT_PRIMARY()).child(self.model_label(m)))
                                .when_some(self.mention_reasoning_label(m), |d, r| {
                                    d.child(div().text_color(colors::TEXT_MUTED()).child("·"))
                                        .child(div().text_color(colors::ACCENT_AMBER()).child(r))
                                })
                                .child(icon(Icon::CaretDown, 11.0, colors::TEXT_MUTED()))
                        }))
                                .children(licensing_chip),
                        )
                    })
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            // Fills the box while it closes around an emptied draft.
                            .flex_grow(1.0)
                            .flex()
                            .child(self.chat_input.clone()),
                    )
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .child({
                                let plus_open = self
                                    .context_menu
                                    .as_ref()
                                    .is_some_and(|m| m.owner == Some(MenuOwner::ComposerPlus))
                                    || self.schedule_popover.is_some();
                                toolbar_icon_button("composer-plus-btn", Icon::Plus, None)
                                    .when(!plus_open, |d| d.tooltip(tooltip("Attach or schedule", None)))
                                    .on_click(cx.listener(|this, ev: &ClickEvent, _w, cx| {
                                        // Opens upward from the button's left edge, clear of the
                                        // composer, like the pickers.
                                        let pos = match this.composer_bounds.get() {
                                            Some(b) => point(b.left() + px(1.), b.top()),
                                            None => ev.position(),
                                        };
                                        let entries = vec![
                                            icon_item(
                                                Icon::Paperclip,
                                                "Attach file",
                                                None,
                                                MenuAction::AttachFile,
                                            ),
                                            icon_item(
                                                Icon::Clock,
                                                "Schedule message",
                                                None,
                                                MenuAction::OpenSchedulePopover(pos),
                                            ),
                                        ];
                                        this.open_menu_for(MenuOwner::ComposerPlus, pos, entries, cx);
                                        cx.stop_propagation();
                                    }))
                            })
                            .child(
                                toolbar_icon_button("at-btn", Icon::At, None)
                                    .when(self.picker.is_none(), |d| d.tooltip(tooltip("Mention model", Some("@"))))
                                    .on_click(cx.listener(|this, _ev, window, cx| this.begin_mention(window, cx))),
                            )
                            // The folder and branch chips, when the row has room beside the whole
                            // settings chip; else the popover holds them (composer_menu.rs).
                            .children(row_fit.folder.then(|| {
                                let f = self.composer_folder();
                                let has_cwd = f.clearable;
                                let is_pending = f.pending;
                                let cwd_label = f.label;
                                let cwd_tooltip = f.tooltip;
                                let picker_open = self.cwd_picker.is_some();
                                div()
                                    .flex_shrink_0()
                                    .h(px(scale::CONTROL))
                                    .overflow_hidden()
                                    .flex()
                                    .items_center()
                                    .rounded(px(scale::RADIUS))
                                    .bg(if picker_open { colors::BG_ACTIVE() } else { colors::BG_SURFACE() })
                                    .border_1()
                                    .border_color(if picker_open || has_cwd {
                                        colors::BORDER_STRONG()
                                    } else {
                                        colors::BORDER_SUBTLE()
                                    })
                                    .child(
                                        div()
                                            .id("toggle-cwd")
                                            .h_full()
                                            .max_w(px(220.0))
                                            .px(px(8.0))
                                            .flex()
                                            .items_center()
                                            .gap(px(5.0))
                                            .cursor_pointer()
                                            .hover(|s| s.text_color(colors::TEXT_PRIMARY()))
                                            .text_size(px(12.0))
                                            .text_color(if has_cwd && !is_pending { colors::TEXT_PRIMARY() } else { colors::TEXT_SECONDARY() })
                                            .when(is_pending, |d| d.italic())
                                            .when(!picker_open, |d| d.tooltip(tooltip(cwd_tooltip, None)))
                                            .on_click(cx.listener(|this, ev: &ClickEvent, window, cx| {
                                                if this.cwd_picker.is_some() {
                                                    this.cwd_picker = None;
                                                    this.focus_composer(window, cx);
                                                    cx.notify();
                                                } else {
                                                    let p = ev.position();
                                                    this.open_cwd_picker(point(p.x, p.y - px(16.)), window, cx);
                                                }
                                            }))
                                            .hover(|s| s.bg(colors::BG_HOVER()))
                                            .child(icon(
                                                Icon::Folder,
                                                scale::ICON,
                                                if has_cwd && !is_pending { colors::ACCENT_BLUE() } else { colors::TEXT_SECONDARY() },
                                            ))
                                            .child(div().min_w_0().truncate().child(cwd_label)),
                                    )
                                    .when(has_cwd, |d| {
                                        d.child(
                                            div()
                                                .id("clear-cwd-btn")
                                                .h_full()
                                                .px(px(6.0))
                                                .border_l_1()
                                                .border_color(colors::BORDER_SUBTLE())
                                                .flex()
                                                .items_center()
                                                .justify_center()
                                                .cursor_pointer()
                                                .hover(|s| s.bg(colors::BG_HOVER()))
                                                .tooltip(tooltip("Use your home folder", None))
                                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                                    this.apply_cwd(None, cx);
                                                }))
                                                .child(icon(Icon::X, 11.0, colors::TEXT_MUTED())),
                                        )
                                    })
                            }))
                            .children(if row_fit.folder { self.render_git_chip(cx) } else { None })
                            // The approval mode and the model, one chip (app/composer_menu.rs).
                            .children(self.render_settings_chip(&canonical_draft, row_fit.effort, cx))
                            .child(div().flex_1())
                            .children(self.render_context_ring(cx))
                            .child({
                                let streaming = self.is_active_streaming();
                                let send_menu_open = self
                                    .context_menu
                                    .as_ref()
                                    .is_some_and(|m| m.owner == Some(MenuOwner::ComposerSend));
                                div()
                                    .flex_shrink_0()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .when(streaming && can_send, |d| {
                                        d.child(
                                            div()
                                                .id("steer-send-btn")
                                                .size(px(scale::CONTROL))
                                                .rounded(px(scale::RADIUS))
                                                .active(|s| s.opacity(0.8))
                                                .bg(colors::TEXT_PRIMARY())
                                                .shadow(vec![leaf_glow(0.16, 12.0, 0.0)])
                                                .flex()
                                                .items_center()
                                                .justify_center()
                                                .cursor_pointer()
                                                .hover(|s| s.bg(colors::ACCENT_LEAF()).shadow(vec![leaf_glow(0.35, 16.0, 0.0)]))
                                                .when(!send_menu_open, |d| {
                                                    d.tooltip(tooltip("Send — read at the agent's next step", Some("Enter")))
                                                })
                                                .on_click(cx.listener(|this, _ev, _w, cx| this.send_draft(false, cx)))
                                                .on_mouse_down(
                                                    MouseButton::Right,
                                                    cx.listener(|this, ev: &MouseDownEvent, _w, cx| {
                                                        this.open_send_menu(ev.position, cx);
                                                        cx.stop_propagation();
                                                    }),
                                                )
                                                .child(icon(Icon::PaperPlaneRightFill, scale::ICON, colors::BG_VOID())),
                                        )
                                    })
                                    .child(
                                        div()
                                            .id("send-stop-btn")
                                            .flex_shrink_0()
                                            .size(px(scale::CONTROL))
                                            .rounded(px(scale::RADIUS))
                                            .when(streaming || can_send, |d| d.active(|s| s.opacity(0.8)))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .when(streaming, |d| {
                                                d.bg(pill_bg(colors::ACCENT_RED()))
                                                    .border_1()
                                                    .border_color(tint(colors::ACCENT_RED(), 0.5))
                                                    .text_color(colors::ACCENT_RED())
                                                    .cursor_pointer()
                                                    .hover(|s| s.border_color(colors::ACCENT_RED()).bg(tint(colors::ACCENT_RED(), 0.22)))
                                                    .tooltip(tooltip("Stop", Some("Esc")))
                                                    .on_click(cx.listener(|this, _ev, _w, _cx| this.stop_turn()))
                                                    .child(icon(Icon::StopFill, 14.0, colors::ACCENT_RED()))
                                            })
                                            .when(!streaming, |d| {
                                                d.when(can_send, |d| {
                                                    d.bg(colors::TEXT_PRIMARY())
                                                        .shadow(vec![leaf_glow(0.16, 12.0, 0.0)])
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(colors::ACCENT_LEAF()).shadow(vec![leaf_glow(0.35, 16.0, 0.0)]))
                                                })
                                                .when(!can_send, |d| d.bg(colors::BG_ACTIVE()))
                                                .when(!send_menu_open, |d| d.tooltip(tooltip("Send", Some("Enter"))))
                                                .on_click(cx.listener(|this, _ev, _w, cx| this.send_draft(false, cx)))
                                                .when(can_send, |d| {
                                                    d.on_mouse_down(
                                                        MouseButton::Right,
                                                        cx.listener(|this, ev: &MouseDownEvent, _w, cx| {
                                                            this.open_send_menu(ev.position, cx);
                                                            cx.stop_propagation();
                                                        }),
                                                    )
                                                })
                                                .child(icon(
                                                    Icon::PaperPlaneRightFill,
                                                    14.0,
                                                    if can_send { colors::BG_VOID() } else { colors::TEXT_MUTED() },
                                                ))
                                            }),
                                    )
                            }),
                    ),
            );
        (above, composer.into_any_element())
    }

    fn render_cwd_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let picker = self.cwd_picker.as_ref()?;
        let presence = popover_open_presence(picker.opened_at, &self.motion_live);
        let entries = self.cwd_picker_entries(cx);
        let query = self.cwd_input.read(cx).value().trim().to_string();
        Some(self.render_cwd_picker_panel(picker, &query, &entries, true, presence, cx))
    }

    fn render_closing_cwd_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (snap, presence) = self.cwd_picker_track.closing(&self.motion_live)?;
        Some(self.render_cwd_picker_panel(&snap.picker, &snap.query, &snap.entries, false, presence, cx))
    }

    fn render_cwd_picker_panel(
        &self,
        picker: &CwdPicker,
        query: &str,
        entries: &[CwdSuggestionItem],
        live: bool,
        presence: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let active_key = self.active_cwd.as_deref().map(normalize_cwd_key);
        let id_pfx = if live { "cwd" } else { "cwd-closing" };

        let mut rows: Vec<AnyElement> = Vec::new();
        let mut shown_recent_header = false;
        let mut shown_folders_header = false;

        for (pos, entry) in entries.iter().enumerate() {
            if entry.is_recent && !shown_recent_header {
                shown_recent_header = true;
                rows.push(section_label("Recent").px(px(10.)).pt(px(2.)).pb(px(4.)).into_any_element());
            } else if !entry.is_recent && !shown_folders_header {
                shown_folders_header = true;
                rows.push(
                    section_label("Folders")
                        .px(px(10.))
                        .pt(px(if shown_recent_header { 8. } else { 2. }))
                        .pb(px(4.))
                        .into_any_element(),
                );
            }

            let highlighted = pos == picker.highlighted;
            let is_current = active_key.as_deref() == Some(normalize_cwd_key(&entry.path).as_str());
            let label = cwd_folder_label(&entry.path);
            let path_for_pick = entry.path.clone();
            let path_for_remove = entry.path.clone();
            let group_name = SharedString::from(format!("{id_pfx}-row-{pos}"));

            rows.push(
                div()
                    .id(SharedString::from(format!("{id_pfx}-pick-{pos}")))
                    .group(group_name.clone())
                    .flex_shrink_0()
                    .mx(px(4.))
                    .px(px(8.))
                    .py(px(6.))
                    .rounded(px(6.))
                    .when(highlighted, |d| d.bg(colors::BG_ACTIVE()))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .when(live, |d| {
                        d.cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .on_click(cx.listener(move |this, _ev, window, cx| {
                                this.apply_cwd(Some(path_for_pick.clone()), cx);
                                this.focus_composer(window, cx);
                            }))
                    })
                    .child(icon(
                        Icon::Folder,
                        13.0,
                        if is_current { colors::ACCENT_BLUE() } else { colors::TEXT_SECONDARY() },
                    ))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(label),
                            )
                            .child(
                                div()
                                    .truncate()
                                    .font_family(MONO_FONT)
                                    .text_size(px(10.5))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(entry.path.clone()),
                            ),
                    )
                    .when(is_current, |d| d.child(icon(Icon::Check, 13.0, colors::ACCENT_LEAF())))
                    .when(live && entry.is_recent, |d| {
                        d.child(
                            div()
                                .id(SharedString::from(format!("{id_pfx}-rem-{pos}")))
                                .flex_shrink_0()
                                .size(px(20.))
                                .rounded(px(4.))
                                .flex()
                                .items_center()
                                .justify_center()
                                .opacity(0.0)
                                .group_hover(group_name, |s| s.opacity(1.0))
                                .hover(|s| s.bg(colors::BG_ACTIVE()))
                                .cursor_pointer()
                                .tooltip(tooltip("Remove suggestion", None))
                                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    cx.stop_propagation();
                                    this.remove_cwd_suggestion(path_for_remove.clone(), cx);
                                }))
                                .child(icon(Icon::X, 11.0, colors::TEXT_MUTED())),
                        )
                    })
                    .into_any_element(),
            );
        }

        if rows.is_empty() {
            rows.push(
                div()
                    .px(px(12.))
                    .py(px(14.))
                    .text_size(px(12.))
                    .text_color(colors::TEXT_MUTED())
                    .child(if query.is_empty() {
                        "No recent directories yet — type a path or click Browse…".to_string()
                    } else {
                        format!("No matching folders for “{query}” — press Enter to use as-is")
                    })
                    .into_any_element(),
            );
        }

        let input_el: AnyElement = if live {
            div().flex_1().min_w_0().child(self.cwd_input.clone()).into_any_element()
        } else {
            div()
                .flex_1()
                .min_w_0()
                .h(px(28.))
                .px(px(8.))
                .rounded(px(6.))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(colors::BORDER_SUBTLE())
                .flex()
                .items_center()
                .overflow_hidden()
                .text_size(px(12.5))
                .text_color(if query.is_empty() {
                    colors::TEXT_MUTED()
                } else {
                    colors::TEXT_PRIMARY()
                })
                .child(if query.is_empty() {
                    "Type a folder path or search…".to_string()
                } else {
                    query.to_string()
                })
                .into_any_element()
        };

        let float = self.composer_float(picker.anchor.x - px(6.), picker.anchor.y - px(6.), 390.0);
        deferred(
            anchored()
                .position(float.at)
                .anchor(float.corner())
                .snap_to_window_with_margin(px(8.))
                .child(
                    div()
                        .id(if live { "cwd-picker" } else { "cwd-picker-closing" })
                        .relative()
                        .top(float.drift(presence))
                        .opacity(presence)
                        .when(live, |d| d.occlude())
                        .w(px(420.))
                        .rounded(px(10.))
                        .bg(colors::BG_POPOVER())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .shadow(popover_shadow(presence))
                        .flex()
                        .flex_col()
                        .overflow_hidden()
                        .child(rim_light(0.09))
                        .when(live, |d| {
                            d.on_mouse_down_out(cx.listener(|this, _ev, _w, cx| {
                                this.cwd_picker = None;
                                cx.notify();
                            }))
                        })
                        .child(
                            div()
                                .px(px(12.))
                                .py(px(8.))
                                .flex()
                                .items_center()
                                .justify_between()
                                .border_b_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .child(
                                    div()
                                        .text_size(px(12.))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(colors::TEXT_PRIMARY())
                                        .child("Working directory"),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("{id_pfx}-browse-btn")))
                                        .px(px(8.))
                                        .py(px(3.))
                                        .rounded(px(5.))
                                        .bg(colors::BG_SURFACE())
                                        .border_1()
                                        .border_color(colors::BORDER_SUBTLE())
                                        .when(live, |d| {
                                            d.hover(|s| s.bg(colors::BG_HOVER()).border_color(colors::BORDER_STRONG()))
                                                .cursor_pointer()
                                                .tooltip(tooltip("Select folder in File Explorer", None))
                                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                                    this.browse_cwd_folder(cx);
                                                }))
                                        })
                                        .flex()
                                        .items_center()
                                        .gap(px(5.))
                                        .text_size(px(11.5))
                                        .text_color(colors::TEXT_PRIMARY())
                                        .child(icon(Icon::Folder, 12.0, colors::ACCENT_BLUE()))
                                        .child("Browse…"),
                                ),
                        )
                        .child(
                            div()
                                .px(px(10.))
                                .py(px(8.))
                                .border_b_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .flex()
                                .items_center()
                                .gap(px(6.))
                                .child(input_el)
                                .when(live && !query.is_empty(), |d| {
                                    d.child(
                                        icon_button("cwd-input-clear".into(), Icon::X, 11.0)
                                            .tooltip(tooltip("Clear input", None))
                                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                                this.cwd_input.update(cx, |i, cx| i.clear(cx));
                                                if let Some(p) = &mut this.cwd_picker {
                                                    p.highlighted = 0;
                                                }
                                                cx.notify();
                                            })),
                                    )
                                }),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("{id_pfx}-picker-list")))
                                .max_h(float.list_h(260.0, 130.0))
                                .overflow_y_scroll()
                                .scroll_area(format!("{id_pfx}-picker-list"))
                                .py(px(4.))
                                .flex()
                                .flex_col()
                                .gap(px(1.))
                                .children(rows),
                        )
                        .child(
                            div()
                                .px(px(10.))
                                .py(px(6.))
                                .border_t_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .flex()
                                .items_center()
                                .justify_between()
                                .text_size(px(10.5))
                                .text_color(colors::TEXT_MUTED())
                                .child("Tab complete")
                                .when(self.active_cwd.is_some(), |d| {
                                    d.child(
                                        div()
                                            .id(SharedString::from(format!("{id_pfx}-reset-home")))
                                            .px(px(6.))
                                            .py(px(2.))
                                            .rounded(px(4.))
                                            .text_color(colors::TEXT_SECONDARY())
                                            .when(live, |d| {
                                                d.cursor_pointer()
                                                    .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
                                                    .on_click(cx.listener(|this, _ev, window, cx| {
                                                        this.apply_cwd(None, cx);
                                                        this.focus_composer(window, cx);
                                                    }))
                                            })
                                            .child("Reset to ~"),
                                    )
                                }),
                        ),
                ),
        )
        .with_priority(2)
        .into_any_element()
    }

    fn render_macro_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let picker = self.macro_picker.as_ref()?;
        let items = self.macro_picker_items_for(&picker.query);
        if items.is_empty() {
            return None;
        }
        let presence = popover_open_presence(picker.opened_at, &self.motion_live);
        Some(self.render_macro_picker_panel(picker, items, true, presence, cx))
    }

    fn render_closing_macro_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (picker, presence) = self.macro_picker_track.closing(&self.motion_live)?;
        let items = self.macro_picker_items_for(&picker.query);
        if items.is_empty() {
            return None;
        }
        Some(self.render_macro_picker_panel(picker, items, false, presence, cx))
    }

    fn render_macro_picker_panel(
        &self,
        picker: &MacroPicker,
        items: Vec<MacroInfo>,
        live: bool,
        presence: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id_pfx = if live { "macro" } else { "macro-closing" };
        let rows: Vec<AnyElement> = items
            .into_iter()
            .enumerate()
            .map(|(pos, m)| {
                let highlighted = pos == picker.highlighted;
                let chosen = m.clone();
                let is_skill = m.kind.as_deref() == Some("skill");
                let is_enabled = m.enabled.unwrap_or(true);
                let toggle_id = m.id.clone();
                let name_color = if is_skill && !is_enabled {
                    colors::TEXT_MUTED()
                } else {
                    colors::ACCENT_PURPLE()
                };
                let icon_color = if is_enabled {
                    colors::ACCENT_PURPLE()
                } else {
                    colors::TEXT_MUTED()
                };
                let scope_badge = if is_skill && m.scope.as_deref() == Some("project") {
                    Some("cwd")
                } else {
                    None
                };

                div()
                    .id(SharedString::from(format!("{id_pfx}-pick-{}", m.id)))
                    .mx(px(4.))
                    .px(px(8.))
                    .py(px(6.))
                    .rounded(px(scale::RADIUS))
                    .when(highlighted, |d| d.bg(colors::BG_ACTIVE()))
                    .flex()
                    .items_center()
                    .gap(px(9.))
                    .when(live, |d| {
                        d.cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                                this.choose_macro_with(&chosen, model_pills::keep_menu_open(ev.modifiers().shift), window, cx);
                            }))
                    })
                    .child(icon(if is_skill { Icon::BookOpen } else { Icon::Sparkle }, scale::ICON, icon_color))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap(px(2.))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .child(
                                        div()
                                            .truncate()
                                            .font_family(MONO_FONT)
                                            .text_size(px(12.))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(name_color)
                                            .child(format!("${}", m.name)),
                                    )
                                    .when_some(scope_badge, |d, badge| {
                                        d.child(
                                            div()
                                                .px(px(4.))
                                                .py(px(1.))
                                                .rounded(px(3.))
                                                .bg(tint(colors::ACCENT_BLUE(), 0.16))
                                                .text_size(px(9.5))
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(colors::ACCENT_BLUE())
                                                .child(badge),
                                        )
                                    }),
                            )
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(11.))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(m.description),
                            ),
                    )
                    .when(is_skill, |d| {
                        let tip = if is_enabled {
                            "Agents can find this skill. Turn off to hide it; $skill still works"
                        } else {
                            "Hidden from agents. Turn on so they can find it"
                        };
                        d.child(toggle_switch(
                            SharedString::from(format!("{id_pfx}-skill-toggle-{}", m.id)),
                            is_enabled,
                            live,
                            Some(tip),
                            cx.listener(move |this, _ev, _w, cx| {
                                this.toggle_skill_enabled(&toggle_id, !is_enabled, cx);
                            }),
                        ))
                    })
                    .into_any_element()
            })
            .collect();

        let query_label = format!("${}", picker.query);
        let float = self.composer_float(picker.anchor.x - px(6.), self.above_composer(picker.anchor.y), 296.0);
        deferred(
            anchored()
                .position(float.at)
                .anchor(float.corner())
                .snap_to_window_with_margin(px(8.))
                .child(
                    div()
                        .id(if live { "macro-picker" } else { "macro-picker-closing" })
                        .relative()
                        .top(float.drift(presence))
                        .opacity(presence)
                        .when(live, |d| d.occlude())
                        .w(px(scale::PICKER_W))
                        .rounded(px(scale::RADIUS_FLOAT))
                        .bg(colors::BG_POPOVER())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .shadow(popover_shadow(presence))
                        .flex()
                        .flex_col()
                        .overflow_hidden()
                        .child(rim_light(0.09))
                        .when(live, |d| {
                            d.on_mouse_down_out(cx.listener(|this, _ev, _w, cx| {
                                this.dismiss_macro_picker();
                                cx.notify();
                            }))
                        })
                        .child(popover_header("Macros", Some((query_label, colors::ACCENT_PURPLE()))))
                        .child(
                            div()
                                .id(SharedString::from(format!("{id_pfx}-picker-list")))
                                .max_h(float.list_h(260.0, 36.0))
                                .overflow_y_scroll()
                                .scroll_area(format!("{id_pfx}-picker-list"))
                                .py(px(4.))
                                .flex()
                                .flex_col()
                                .gap(px(1.))
                                .children(rows),
                        ),
                ),
        )
        .with_priority(2)
        .into_any_element()
    }

    fn render_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let picker = self.picker.as_ref()?;
        let presence = popover_open_presence(picker.opened_at, &self.motion_live);
        Some(self.render_picker_panel(picker, true, presence, cx))
    }

    fn render_closing_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (picker, presence) = self.picker_track.closing(&self.motion_live)?;
        Some(self.render_picker_panel(picker, false, presence, cx))
    }

    fn render_picker_panel(
        &self,
        picker: &ModelPicker,
        live: bool,
        presence: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let items = self.picker_items_for(&picker.mode, &picker.query, picker.expanded_group.as_deref());
        let files = self.picker_files(&picker.mode, &picker.query, cx);
        let id_pfx = if live { "pick" } else { "pick-closing" };
        let (title, edit_alias, is_licensing_pref) = match &picker.mode {
            PickerMode::Insert { .. } => ("Mention".to_string(), None, false),
            PickerMode::Edit { alias, .. } => (format!("Model for @{alias}"), Some(alias.clone()), false),
            PickerMode::LicensingPref => ("Licensing model".to_string(), None, true),
        };
        let (current_model, current_reasoning) = if is_licensing_pref {
            let (m, r) = self.resolved_licensing_target();
            (m, Some(r))
        } else {
            (
                edit_alias.as_ref().and_then(|a| self.mention_for(a).0),
                edit_alias.as_ref().map(|a| self.mention_for(a).1),
            )
        };
        let current_id = current_model.map(|m| m.id.clone());
        let current_provider = current_model.map(|m| m.provider.clone());
        let available_reasoning_levels = current_model.map(|m| m.reasoning_levels()).unwrap_or_default();
        let group_by_provider = picker.query.is_empty() && edit_alias.is_none();
        let has_remote_models = self.models.iter().any(|m| m.device.is_some());
        let local_dev_name = self.local_device_name();
        // Models already pilled in the draft get a quiet check (shift-click multi-add).
        let pilled: Vec<crate::mentions::ModelHandle> = match picker.mode {
            PickerMode::Insert { .. } => self.chat_input.read(cx).pills().iter().filter_map(|p| crate::mentions::parse_model_handle(&p.handle)).collect(),
            _ => Vec::new(),
        };
        let in_draft = |m: &ModelInfo, r: Option<ReasoningLevel>| {
            pilled.iter().any(|h| h.provider == m.provider && h.model == m.id && (r.is_none() || h.reasoning == r))
        };
        let draft_check = || icon(Icon::Check, scale::ICON_SM, colors::ACCENT_BLUE());

        let mut rows: Vec<AnyElement> = Vec::new();
        let mut last_provider: Option<String> = None;
        let mut last_device_key: Option<String> = None;
        for (pos, &entry) in items.iter().enumerate() {
            let m = &self.models[entry.model_ix];
            if group_by_provider && has_remote_models {
                let dev_key = m
                    .device
                    .as_ref()
                    .map(|d| d.id.clone())
                    .unwrap_or_else(|| "__local__".into());
                if last_device_key.as_deref() != Some(dev_key.as_str()) {
                    last_device_key = Some(dev_key.clone());
                    let is_remote = m.device.is_some();
                    let label = match &m.device {
                        Some(dev) => {
                            let rtt = self
                                .devices_ui
                                .peers
                                .iter()
                                .find(|p| p.device_id == dev.id)
                                .and_then(|p| p.rtt_ms)
                                .map(|r| format!(" · {} ms", r.round() as u32))
                                .unwrap_or_default();
                            format!("{}{}", dev.name, rtt)
                        }
                        None => format!("{local_dev_name} · This device"),
                    };
                    rows.push(
                        div()
                            .px(px(10.))
                            .pt(px(if pos == 0 { 2. } else { 10. }))
                            .pb(px(4.))
                            .flex()
                            .items_center()
                            .gap(px(5.))
                            .child(icon(
                                if is_remote { Icon::Link } else { Icon::Laptop },
                                11.0,
                                if is_remote {
                                    colors::ACCENT_LEAF()
                                } else {
                                    colors::TEXT_MUTED()
                                },
                            ))
                            .child(section_label(label))
                            .into_any_element(),
                    );
                }
            } else if group_by_provider && last_provider.as_deref() != Some(m.provider.as_str()) {
                last_provider = Some(m.provider.clone());
                rows.push(
                    section_label(self.provider_label(&m.provider))
                        .px(px(10.))
                        .pt(px(if pos == 0 { 2. } else { 8. }))
                        .pb(px(4.))
                        .into_any_element(),
                );
            }
            let highlighted = pos == picker.highlighted;
            if let PickerRowKind::Group { count, expanded } = entry.kind {
                rows.push(self.render_picker_group_row(m, entry.model_ix, count, expanded, highlighted, id_pfx, live, cx));
                continue;
            }
            let is_child = entry.kind == PickerRowKind::Child;
            let is_sub_row = entry.reasoning.is_some()
                && items[..pos]
                    .iter()
                    .any(|prev| prev.model_ix == entry.model_ix && prev.reasoning.is_none() && !matches!(prev.kind, PickerRowKind::Group { .. }));

            if is_sub_row {
                let lvl = entry.reasoning.unwrap();
                let is_default = lvl == m.default_reasoning;
                rows.push(
                    div()
                        .id(SharedString::from(format!("{id_pfx}-{}-{}", m.id, lvl.label())))
                        .mx(px(4.))
                        .pl(px(26.))
                        .pr(px(8.))
                        .py(px(3.))
                        .rounded(px(5.))
                        .when(highlighted, |d| d.bg(colors::BG_ACTIVE()))
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .when(live, |d| {
                            d.cursor_pointer()
                                .hover(|s| s.bg(colors::BG_HOVER()))
                                .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| this.choose_model_with(entry, model_pills::keep_menu_open(ev.modifiers().shift), window, cx)))
                        })
                        .when(is_child, |d| d.pl(px(40.)))
                        .child(div().text_size(px(10.5)).text_color(colors::TEXT_MUTED()).child("↳"))
                        .child(pill(lvl.label().to_string(), colors::ACCENT_AMBER()))
                        .when(is_default, |d| {
                            d.child(div().text_size(px(10.)).text_color(colors::TEXT_MUTED()).child("default"))
                        })
                        .when(in_draft(m, Some(lvl)), |d| d.child(div().flex_1()).child(draft_check()))
                        .into_any_element(),
                );
                continue;
            }

            let is_current = current_id.as_deref() == Some(m.id.as_str())
                && (!is_licensing_pref || current_provider.as_deref() == Some(m.provider.as_str()));
            let is_licensing_row = !is_licensing_pref && m.role.as_deref() == Some("licensing");
            let picker_anchor = picker.anchor;
            let badge_level = entry.reasoning.or_else(|| m.supports_reasoning.then_some(m.default_reasoning));
            let row_id = match entry.reasoning {
                Some(lvl) => format!("{id_pfx}-{}-{}-{}", m.provider, m.id, lvl.label()),
                None => format!("{id_pfx}-{}-{}", m.provider, m.id),
            };
            if is_child {
                // One of an agent's models, under its row: the name and the id, indented.
                rows.push(
                    div()
                        .id(SharedString::from(row_id))
                        .mx(px(4.))
                        .pl(px(34.))
                        .pr(px(8.))
                        .py(px(4.))
                        .rounded(px(scale::RADIUS))
                        .when(highlighted, |d| d.bg(colors::BG_ACTIVE()))
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .when(live, |d| {
                            d.cursor_pointer()
                                .hover(|s| s.bg(colors::BG_HOVER()))
                                .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| this.choose_model_with(entry, model_pills::keep_menu_open(ev.modifiers().shift), window, cx)))
                        })
                        .child(div().flex_shrink_0().text_size(px(12.)).text_color(colors::TEXT_PRIMARY()).child(crate::mentions::model_label(m)))
                        .when(m.nickname.as_deref().is_some_and(|n| !n.trim().is_empty()), |d| {
                            d.child(div().flex_shrink_0().text_size(px(10.5)).text_color(colors::TEXT_MUTED()).child(m.display_name.clone()))
                        })
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(px(10.5))
                                .text_color(colors::TEXT_MUTED())
                                .when(m.display_name != m.id, |d| d.child(m.id.clone())),
                        )
                        .when_some(m.row_tags(), |d, tags| {
                            d.child(div().flex_shrink_0().text_size(px(10.5)).text_color(colors::TEXT_MUTED()).child(tags))
                        })
                        .when_some(badge_level, |d, lvl| d.child(pill(lvl.label().to_string(), colors::ACCENT_AMBER())))
                        .when(in_draft(m, entry.reasoning), |d| d.child(draft_check()))
                        .into_any_element(),
                );
                continue;
            }
            rows.push(
                div()
                    .id(SharedString::from(row_id))
                    .mx(px(4.))
                    .px(px(8.))
                    .py(px(6.))
                    .rounded(px(scale::RADIUS))
                    .when(highlighted, |d| d.bg(colors::BG_ACTIVE()))
                    .flex()
                    .items_center()
                    .gap(px(9.))
                    .when(live, |d| {
                        d.cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| this.choose_model_with(entry, model_pills::keep_menu_open(ev.modifiers().shift), window, cx)))
                    })
                    .child(self.provider_logo(&m.provider, scale::ICON))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .flex()
                                    .items_baseline()
                                    .gap(px(6.))
                                    .min_w_0()
                                    .child(div().flex_shrink_0().text_size(px(12.5)).text_color(colors::TEXT_PRIMARY()).child(crate::mentions::model_label(m)))
                                    .when(m.nickname.as_deref().is_some_and(|n| !n.trim().is_empty()), |d| {
                                        d.child(div().truncate().text_size(px(11.)).text_color(colors::TEXT_MUTED()).child(m.display_name.clone()))
                                    }),
                            )
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(10.5))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(if m.placeholder || m.role.as_deref() == Some("licensing") {
                                        format!("@{} · {}", m.agent_alias, m.description.clone().unwrap_or_default())
                                    } else {
                                        // Stock mode / prose, when on, ride along quietly at the end.
                                        let tags = m.row_tags().map(|t| format!(" · {t}")).unwrap_or_default();
                                        format!("@{} · {} ctx · {}{tags}", m.agent_alias, format_tokens(m.context_window), m.id)
                                    }),
                            ),
                    )
                    .when(is_licensing_row && live, |d| {
                        d.child(
                            div()
                                .id(SharedString::from(format!("{id_pfx}-licensing-cfg")))
                                .px(px(6.))
                                .py(px(2.))
                                .rounded(px(5.))
                                .bg(pill_bg(colors::ACCENT_PURPLE()))
                                .text_size(px(10.5))
                                .text_color(colors::ACCENT_PURPLE())
                                .cursor_pointer()
                                .hover(|s| s.bg(tint(colors::ACCENT_PURPLE(), 0.28)))
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    cx.stop_propagation();
                                    this.open_licensing_pref_picker(picker_anchor, cx);
                                }))
                                .child("Model"),
                        )
                    })
                    .when(m.placeholder, |d| d.opacity(0.85).children(self.setup_pill(&m.provider)))
                    .when_some(m.device.as_ref().filter(|_| !m.placeholder), |d, dev| {
                        let is_remote_session = m.runs_on.as_deref() == Some("remote-session");
                        if is_remote_session && group_by_provider {
                            // Under the device's heading: only that it runs there.
                            d.child(pill("runs there".into(), colors::ACCENT_PURPLE()))
                        } else if group_by_provider {
                            d
                        } else if is_remote_session {
                            d.child(pill(format!("runs on {}", dev.name), colors::ACCENT_PURPLE()))
                        } else {
                            d.child(
                                div()
                                    .flex_shrink_0()
                                    .px(px(5.0))
                                    .py(px(1.0))
                                    .rounded(px(scale::RADIUS_SM))
                                    .bg(tint(colors::ACCENT_LEAF(), 0.12))
                                    .flex()
                                    .items_center()
                                    .gap(px(3.0))
                                    .text_size(px(10.0))
                                    .text_color(colors::ACCENT_LEAF())
                                    .child(icon(Icon::Link, 9.5, colors::ACCENT_LEAF()))
                                    .child(dev.name.clone()),
                            )
                        }
                    })
                    .when_some(badge_level.filter(|_| !m.placeholder), |d, lvl| d.child(pill(lvl.label().to_string(), colors::ACCENT_AMBER())))
                    .when(is_current && entry.reasoning.is_none(), |d| d.child(icon(Icon::Check, 13.0, colors::ACCENT_LEAF())))
                    .when(in_draft(m, entry.reasoning), |d| d.child(draft_check()))
                    .into_any_element(),
            );
        }
        if !files.is_empty() {
            rows.push(
                section_label("Files")
                    .px(px(10.))
                    .pt(px(if items.is_empty() { 2. } else { 8. }))
                    .pb(px(4.))
                    .into_any_element(),
            );
            for (k, hit) in files.iter().enumerate() {
                let pos = items.len() + k;
                let id = SharedString::from(format!("{id_pfx}-file-{k}"));
                rows.push(self.render_file_row(hit, pos == picker.highlighted, live, id, cx));
            }
        }
        // The session's subagent instances, in their own section.
        let instances = self.picker_instances(&picker.mode, &picker.query);
        if !instances.is_empty() {
            rows.push(
                section_label("Subagents")
                    .px(px(10.))
                    .pt(px(if items.is_empty() && files.is_empty() { 2. } else { 8. }))
                    .pb(px(4.))
                    .into_any_element(),
            );
            for (k, hit) in instances.iter().enumerate() {
                let pos = items.len() + files.len() + k;
                let id = SharedString::from(format!("{id_pfx}-sub-{k}"));
                rows.push(self.render_instance_row(hit, pos == picker.highlighted, live, id, cx));
            }
        }
        // This device, linked peers and tailnet devices (see device_pills.rs).
        let devices = self.picker_devices(&picker.mode, &picker.query);
        if !devices.is_empty() {
            rows.push(
                section_label("Devices")
                    .px(px(10.))
                    .pt(px(if rows.is_empty() { 2. } else { 8. }))
                    .pb(px(4.))
                    .into_any_element(),
            );
            for (k, hit) in devices.iter().enumerate() {
                let pos = items.len() + files.len() + instances.len() + k;
                let id = SharedString::from(format!("{id_pfx}-dev-{k}"));
                rows.push(self.render_device_row(hit, pos == picker.highlighted, live, id, cx));
            }
        }
        if rows.is_empty() {
            rows.push(
                div()
                    .px(px(12.))
                    .py(px(14.))
                    .text_size(px(12.))
                    .text_color(colors::TEXT_MUTED())
                    .child(if self.models.is_empty() {
                        "No models yet — add a provider or local model server in Providers.".to_string()
                    } else {
                        format!("Nothing matches “{}”", picker.query)
                    })
                    .into_any_element(),
            );
        }

        let licensing_model_choice = if is_licensing_pref {
            current_model.map(|m| (m.provider.clone(), m.id.clone()))
        } else {
            None
        };
        let reasoning_row = match (edit_alias.clone(), licensing_model_choice, current_reasoning) {
            (Some(alias), _, Some(cur)) if !available_reasoning_levels.is_empty() => Some(
                div()
                    .px(px(10.))
                    .py(px(8.))
                    .border_t_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(div().text_size(px(11.)).text_color(colors::TEXT_MUTED()).mr(px(4.)).child("Reasoning"))
                    .children(
                        available_reasoning_levels
                            .into_iter()
                            .map(|lvl| {
                                let alias = alias.clone();
                                let on = lvl == cur;
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-rsn-{}", lvl.label())))
                                    .px(px(7.))
                                    .py(px(2.))
                                    .rounded(px(5.))
                                    .text_size(px(11.))
                                    .when(on, |d| d.bg(pill_bg(colors::ACCENT_AMBER())).text_color(colors::ACCENT_AMBER()))
                                    .when(!on, |d| d.text_color(colors::TEXT_SECONDARY()))
                                    .when(live, |d| {
                                        d.cursor_pointer()
                                            .when(!on, |d| d.hover(|s| s.bg(colors::BG_HOVER())))
                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.set_reasoning(&alias, lvl);
                                                cx.notify();
                                            }))
                                    })
                                    .child(lvl.label())
                            }),
                    ),
            ),
            (_, Some((lic_provider, lic_model_id)), Some(cur)) if !available_reasoning_levels.is_empty() => Some(
                div()
                    .px(px(10.))
                    .py(px(8.))
                    .border_t_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(div().text_size(px(11.)).text_color(colors::TEXT_MUTED()).mr(px(4.)).child("Reasoning"))
                    .children(
                        available_reasoning_levels
                            .into_iter()
                            .map(|lvl| {
                                let provider = lic_provider.clone();
                                let model_id = lic_model_id.clone();
                                let on = lvl == cur;
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-lic-rsn-{}", lvl.label())))
                                    .px(px(7.))
                                    .py(px(2.))
                                    .rounded(px(5.))
                                    .text_size(px(11.))
                                    .when(on, |d| d.bg(pill_bg(colors::ACCENT_AMBER())).text_color(colors::ACCENT_AMBER()))
                                    .when(!on, |d| d.text_color(colors::TEXT_SECONDARY()))
                                    .when(live, |d| {
                                        d.cursor_pointer()
                                            .when(!on, |d| d.hover(|s| s.bg(colors::BG_HOVER())))
                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.save_licensing_pref(
                                                    Some(LicensingPreference {
                                                        provider: Some(provider.clone()),
                                                        model: model_id.clone(),
                                                        reasoning: Some(lvl),
                                                    }),
                                                    cx,
                                                );
                                            }))
                                    })
                                    .child(lvl.label())
                            }),
                    ),
            ),
            _ => None,
        };

        let query_label = match &picker.mode {
            PickerMode::Insert { .. } => Some(format!("@{}", picker.query)),
            PickerMode::Edit { .. } | PickerMode::LicensingPref => None,
        };

        let float = self.composer_float(picker.anchor.x - px(6.), self.above_composer(picker.anchor.y), 380.0);
        deferred(
            anchored()
                .position(float.at)
                .anchor(float.corner())
                .snap_to_window_with_margin(px(8.))
                .child(
                    div()
                        .id(if live { "model-picker" } else { "model-picker-closing" })
                        .relative()
                        .top(float.drift(presence))
                        .opacity(presence)
                        .when(live, |d| d.occlude())
                        .w(px(scale::PICKER_W))
                        .rounded(px(scale::RADIUS_FLOAT))
                        .bg(colors::BG_POPOVER())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .shadow(popover_shadow(presence))
                        .flex()
                        .flex_col()
                        .overflow_hidden()
                        .child(rim_light(0.09))
                        .when(live, |d| {
                            d.on_mouse_down_out(cx.listener(|this, _ev, _w, cx| {
                                this.dismiss_picker();
                                cx.notify();
                            }))
                        })
                        .child(popover_header(title, query_label.map(|q| (q, colors::ACCENT_BLUE()))))
                        .child(
                            div()
                                .id(SharedString::from(format!("{id_pfx}-model-picker-list")))
                                .max_h(float.list_h(300.0, 80.0))
                                .overflow_y_scroll()
                                .scroll_area(format!("{id_pfx}-model-picker-list"))
                                .py(px(4.))
                                .flex()
                                .flex_col()
                                .gap(px(1.))
                                .children(rows),
                        )
                        .children(reasoning_row),
                ),
        )
        .with_priority(2)
        .into_any_element()
    }

    /// A vendor agent's row in the model picker, standing for all its models on
    /// one device ("OpenCode · coi-sim"). Click or Right opens them beneath it;
    /// Enter picks the agent's default.
    #[allow(clippy::too_many_arguments)]
    fn render_picker_group_row(
        &self,
        m: &ModelInfo,
        model_ix: usize,
        count: usize,
        expanded: bool,
        highlighted: bool,
        id_pfx: &str,
        live: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let agent = self.provider_label(base_provider(&m.provider));
        let title = match &m.device {
            Some(dev) => format!("{agent} · {}", dev.name),
            None => agent,
        };
        let detail = if m.runs_on.as_deref() == Some("remote-session") {
            format!("{count} models · runs there")
        } else {
            format!("@{} · {count} models", m.agent_alias)
        };
        div()
            .id(SharedString::from(format!("{id_pfx}-group-{}", m.provider)))
            .mx(px(4.))
            .px(px(8.))
            .py(px(6.))
            .rounded(px(scale::RADIUS))
            .when(highlighted, |d| d.bg(colors::BG_ACTIVE()))
            .flex()
            .items_center()
            .gap(px(9.))
            .when(live, |d| {
                d.cursor_pointer().hover(|s| s.bg(colors::BG_HOVER())).on_click(cx.listener(move |this, _ev, _w, cx| {
                    this.set_picker_group(model_ix, !expanded);
                    cx.notify();
                }))
            })
            .child(self.provider_logo(&m.provider, scale::ICON))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(div().truncate().text_size(px(12.5)).text_color(colors::TEXT_PRIMARY()).child(title))
                    .child(div().truncate().text_size(px(10.5)).text_color(colors::TEXT_MUTED()).child(detail)),
            )
            .child(icon(
                if expanded { Icon::CaretDown } else { Icon::CaretRight },
                12.0,
                if highlighted { colors::TEXT_SECONDARY() } else { colors::TEXT_MUTED() },
            ))
            .into_any_element()
    }

    fn render_context_menu(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let menu = self.context_menu.as_ref()?;
        let presence = popover_open_presence(menu.opened_at, &self.motion_live);
        Some(self.render_menu_panel(menu, true, presence, cx))
    }

    /// The menu fading back into the void after it closes.
    fn render_closing_menu(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (menu, presence) = self.menu_track.closing(&self.motion_live)?;
        Some(self.render_menu_panel(menu, false, presence, cx))
    }

    /// `presence` 0→1: how far the panel has materialised (opacity, a short
    /// drop into place, and its shadow growing beneath it).
    fn render_menu_panel(&self, menu: &ContextMenu, live: bool, presence: f32, cx: &mut Context<Self>) -> AnyElement {
        let any_icon = menu.entries.iter().any(|e| matches!(e, MenuEntry::Item { icon: Some(_), .. }));
        let rows: Vec<AnyElement> = menu
            .entries
            .iter()
            .enumerate()
            .map(|(i, e)| match e {
                MenuEntry::Separator => div().my(px(4.)).h(px(1.)).bg(colors::BORDER_SUBTLE()).into_any_element(),
                MenuEntry::Item { icon: entry_icon, label, hint, action, disabled, danger, checked } => {
                    let (disabled, danger, checked) = (*disabled, *danger, *checked);
                    // Greyed, yet clickable: it explains why it can't be chosen.
                    let explains = matches!(action, MenuAction::Approvals(a) if a.explains());
                    let highlighted = menu.highlighted == Some(i);
                    let fg = if disabled {
                        colors::TEXT_MUTED()
                    } else if danger {
                        colors::ACCENT_RED()
                    } else {
                        colors::TEXT_PRIMARY()
                    };
                    let icon_fg = if disabled {
                        colors::TEXT_MUTED()
                    } else if danger {
                        colors::ACCENT_RED()
                    } else {
                        colors::TEXT_SECONDARY()
                    };
                    div()
                        .id(SharedString::from(if live {
                            format!("menu-{i}")
                        } else {
                            format!("menu-closing-{i}")
                        }))
                        .mx(px(4.))
                        .h(px(scale::CONTROL))
                        .px(px(8.))
                        .rounded(px(scale::RADIUS))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(24.))
                        .text_size(px(12.5))
                        .text_color(fg)
                        .when(highlighted && !disabled, |d| d.bg(colors::BG_ACTIVE()))
                        .when(live && (!disabled || explains), |d| {
                            d.cursor_pointer()
                                .hover(|s| s.bg(if danger { pill_bg(colors::ACCENT_RED()) } else { colors::BG_HOVER() }))
                                .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                                    if model_pills::keep_menu_open(ev.modifiers().shift) {
                                        this.activate_menu_entry_kept(i, window, cx);
                                    } else {
                                        this.activate_menu_entry(i, window, cx);
                                    }
                                }))
                        })
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.))
                                .children(entry_icon.map(|ic| icon(ic, scale::ICON, icon_fg).into_any_element()).or_else(|| {
                                    // Keep labels on one line when only some rows have glyphs.
                                    any_icon.then(|| div().flex_shrink_0().size(px(scale::ICON)).into_any_element())
                                }))
                                .child(label.clone()),
                        )
                        .children(hint.map(|h| div().text_size(px(11.)).text_color(colors::TEXT_MUTED()).child(h)))
                        .when(checked, |d| d.child(icon(Icon::Check, scale::ICON_SM, colors::ACCENT_LEAF())))
                        .into_any_element()
                }
            })
            .collect();
        let shadow = popover_shadow(presence);
        // The composer's menu grows upward out of it; every other menu drops down.
        let upward = menu.owner == Some(MenuOwner::ComposerPlus);
        let (position, corner, drift) = if upward {
            (point(menu.position.x, self.above_composer(menu.position.y)), Corner::BottomLeft, 6.0)
        } else if menu.owner == Some(MenuOwner::ComposerSend) {
            (point(menu.position.x, self.above_composer(menu.position.y)), Corner::BottomRight, 6.0)
        } else {
            (menu.position, Corner::TopLeft, -6.0)
        };
        deferred(
                anchored()
                    .position(position)
                    .anchor(corner)
                    .snap_to_window_with_margin(px(8.))
                    .child(
                        div()
                            .id(if live { "context-menu" } else { "context-menu-closing" })
                            .relative()
                            .top(px((1.0 - presence) * drift))
                            .opacity(presence)
                            .when(live, |d| d.occlude())
                            .min_w(px(200.))
                            .py(px(4.))
                            .rounded(px(scale::RADIUS_FLOAT))
                            .bg(colors::BG_POPOVER())
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .shadow(shadow)
                            .flex()
                            .flex_col()
                            .child(rim_light(0.09))
                            .when(live, |d| d.on_mouse_down_out(cx.listener(|this, ev: &MouseDownEvent, _w, cx| {
                                if let Some(m) = this.context_menu.take() {
                                    if m.owner == Some(MenuOwner::NewTab)
                                        && ev.position.y <= px(42.)
                                        && (ev.position.x - (m.position.x + px(16.))).abs() <= px(28.)
                                    {
                                        this.suppress_new_tab_click = true;
                                    }
                                }
                                cx.notify();
                            })))
                            .children(rows),
                    ),
            )
            .with_priority(6)
            .into_any_element()
    }

    fn open_confirm_delete(&mut self, id: String) {
        let title = self
            .sessions
            .iter()
            .find(|s| s.id == id)
            .map(|s| s.title.clone())
            .unwrap_or_else(|| id.clone());
        self.confirm_delete = Some(ConfirmDelete {
            opened_at: Instant::now(),
            session_id: id,
            title,
        });
    }

    fn render_lightbox(&self, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let lb = self.lightbox.as_ref()?;
        let presence = popover_open_presence(lb.opened_at, &self.motion_live);
        Some(self.render_lightbox_panel(lb, true, presence, window, cx))
    }

    fn render_closing_lightbox(&self, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (lb, presence) = self.lightbox_track.closing(&self.motion_live)?;
        Some(self.render_lightbox_panel(lb, false, presence, window, cx))
    }

    fn render_lightbox_panel(
        &self,
        lb: &ImageLightbox,
        live: bool,
        presence: f32,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let scrim_alpha = (0xcc as f32 * presence).round().clamp(0.0, 255.0) as u32;
        if lb.kind != MediaKind::Image {
            let path_for_open = lb.path.clone();
            let path_for_reveal = lb.path.clone();
            let badge = match lb.kind {
                MediaKind::Video => "VIDEO",
                MediaKind::Audio => "AUDIO",
                MediaKind::Image => "IMAGE",
            };
            let mime = lb.mime_type.clone().unwrap_or_else(|| "application/octet-stream".into());
            let size_label = lb.size_bytes.map(format_bytes).unwrap_or_default();
            let filename = lb
                .path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("media")
                .to_string();
            let full_path = lb.path.to_string_lossy().to_string();

            return deferred(
                div()
                    .id(if live { "media-preview-modal" } else { "media-preview-modal-closing" })
                    .when(live, |d| d.occlude())
                    .absolute()
                    .inset_0()
                    .bg(rgba(scrim_alpha))
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(live, |d| {
                        d.on_click(cx.listener(|this, _ev, _w, cx| {
                            this.lightbox = None;
                            cx.notify();
                        }))
                    })
                    .child(
                        div()
                            .id(if live { "media-preview-card" } else { "media-preview-card-closing" })
                            .relative()
                            .top(px((1.0 - presence) * -6.0))
                            .opacity(presence)
                            .w(px(460.0))
                            .max_w(px(520.0))
                            .p(px(20.0))
                            .rounded(px(12.0))
                            .bg(colors::BG_POPOVER())
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .shadow(popover_shadow(presence))
                            .flex()
                            .flex_col()
                            .gap(px(14.0))
                            .child(rim_light(0.09))
                            .when(live, |d| d.on_click(|_, _, cx| cx.stop_propagation()))
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .gap(px(8.0))
                                                .child(
                                                    div()
                                                        .px(px(6.0))
                                                        .py(px(2.0))
                                                        .rounded(px(4.0))
                                                        .bg(pill_bg(colors::ACCENT_GREEN()))
                                                        .text_size(px(10.0))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(colors::ACCENT_GREEN())
                                                        .child(badge),
                                                )
                                                .child(
                                                    div()
                                                        .text_size(px(14.0))
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(colors::TEXT_PRIMARY())
                                                        .child(lb.title.clone()),
                                                ),
                                        )
                                        .child(
                                            icon_button("media-modal-close".into(), Icon::X, 13.0)
                                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                                    this.lightbox = None;
                                                    cx.notify();
                                                })),
                                        ),
                                )
                                .child(
                                    div()
                                        .w_full()
                                        .py(px(28.0))
                                        .rounded(px(8.0))
                                        .bg(colors::BG_SURFACE())
                                        .border_1()
                                        .border_color(colors::BORDER_SUBTLE())
                                        .flex()
                                        .flex_col()
                                        .items_center()
                                        .justify_center()
                                        .gap(px(8.0))
                                        .child(icon(
                                            if lb.kind == MediaKind::Video { Icon::PlayFill } else { Icon::FileText },
                                            28.0,
                                            colors::ACCENT_GREEN(),
                                        ))
                                        .child(
                                            div()
                                                .max_w(px(380.0))
                                                .truncate()
                                                .text_size(px(13.0))
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(colors::TEXT_PRIMARY())
                                                .child(filename),
                                        )
                                        .child(
                                            div()
                                                .font_family(MONO_FONT)
                                                .text_size(px(11.0))
                                                .text_color(colors::TEXT_MUTED())
                                                .child(if size_label.is_empty() {
                                                    mime
                                                } else {
                                                    format!("{mime} · {size_label}")
                                                }),
                                        ),
                                )
                                .child(
                                    div()
                                        .w_full()
                                        .px(px(8.0))
                                        .py(px(6.0))
                                        .rounded(px(6.0))
                                        .bg(colors::BG_SURFACE())
                                        .font_family(MONO_FONT)
                                        .text_size(px(10.5))
                                        .text_color(colors::TEXT_SECONDARY())
                                        .truncate()
                                        .child(full_path),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_end()
                                        .gap(px(8.0))
                                        .child(
                                            toolbar_button("media-reveal-btn", "Reveal in folder")
                                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                    if let Err(err) = reveal_in_folder(&path_for_reveal) {
                                                        this.toast(format!("Failed to reveal file: {err}"), true, cx);
                                                    }
                                                })),
                                        )
                                        .child(
                                            div()
                                                .id("media-open-btn")
                                                .px(px(10.0))
                                                .py(px(5.0))
                                                .rounded(px(6.0))
                                                .bg(colors::ACCENT_BLUE())
                                                .hover(|s| s.opacity(0.9))
                                                .cursor_pointer()
                                                .text_size(px(12.0))
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(colors::BG_VOID())
                                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                    if let Err(err) = open_path_external(&path_for_open) {
                                                        this.toast(format!("Failed to open media: {err}"), true, cx);
                                                    }
                                                }))
                                                .child("Open in system player"),
                                        ),
                                ),
                        ),
                )
                .with_priority(5)
                .into_any_element();
        }
        let viewport = window.viewport_size();
        let max_w = (f32::from(viewport.width) - 96.0).max(240.0);
        let max_h = (f32::from(viewport.height) - 148.0).max(200.0);
        let (base_w, base_h) = match lb.natural_size {
            Some((nw, nh)) if nw > 0 && nh > 0 => {
                let scale = (max_w / nw as f32).min(max_h / nh as f32).min(1.0);
                (nw as f32 * scale, nh as f32 * scale)
            }
            _ => (max_w * 0.78, max_h * 0.78),
        };
        let disp_w = (base_w * lb.zoom).max(48.0);
        let disp_h = (base_h * lb.zoom).max(48.0);
        let zoom_pct = (lb.zoom * 100.0).round() as i32;
        let dim_label = lb
            .natural_size
            .map(|(w, h)| format!("{w}×{h}"))
            .unwrap_or_default();

        let path_for_img = lb.path.clone();
        let path_for_copy = lb.path.clone();
        let path_for_menu = lb.path.clone();
        let title_for_menu = lb.title.clone();
        let tid_for_menu = lb.tool_id.clone();
        let pan = lb.pan;
        let is_zoomed = lb.zoom > 1.01;

        deferred(
            div()
                .id(if live { "image-lightbox" } else { "image-lightbox-closing" })
                .when(live, |d| d.occlude())
                .absolute()
                .inset_0()
                .bg(rgba(scrim_alpha))
                .opacity(presence)
                .flex()
                .items_center()
                .justify_center()
                .overflow_hidden()
                .when(live, |d| {
                    d.on_scroll(cx.listener(|this, ev: &ScrollEvent, _w, cx| {
                        let dy = match ev.delta {
                            ScrollDelta::Lines(p) => p.y,
                            ScrollDelta::Pixels(p) => f32::from(p.y) / 40.0,
                        };
                        if dy > 0.0 {
                            this.adjust_lightbox_zoom(1.15);
                        } else if dy < 0.0 {
                            this.adjust_lightbox_zoom(1.0 / 1.15);
                        }
                        cx.stop_propagation();
                        cx.notify();
                    }))
                    .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, _w, cx| {
                        if let Some(lb) = &mut this.lightbox {
                            if let Some((start_mouse, start_pan)) = lb.drag_start {
                                if ev.pressed_button == Some(MouseButton::Left) {
                                    let dx = ev.position.x - start_mouse.x;
                                    let dy = ev.position.y - start_mouse.y;
                                    if f32::from(dx).abs() > 2.0 || f32::from(dy).abs() > 2.0 {
                                        lb.dragged = true;
                                    }
                                    lb.pan = point(start_pan.x + dx, start_pan.y + dy);
                                    cx.notify();
                                } else {
                                    lb.drag_start = None;
                                }
                            }
                        }
                    }))
                    .on_mouse_up(
                        MouseButton::Left,
                        cx.listener(|this, _ev: &MouseUpEvent, _w, cx| {
                            if let Some(lb) = &mut this.lightbox {
                                lb.drag_start = None;
                                cx.notify();
                            }
                        }),
                    )
                    .on_click(cx.listener(|this, _ev, _w, cx| {
                        if this.lightbox.as_ref().is_some_and(|lb| lb.dragged) {
                            if let Some(lb) = &mut this.lightbox {
                                lb.dragged = false;
                            }
                            return;
                        }
                        this.lightbox = None;
                        cx.notify();
                    }))
                })
                .child(
                    div()
                        .id(if live { "lightbox-image-frame" } else { "lightbox-image-frame-closing" })
                        .relative()
                        .left(pan.x)
                        .top(pan.y + px((1.0 - presence) * -6.0))
                            .when(is_zoomed, |d| d.cursor_grab())
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, ev: &MouseDownEvent, _w, cx| {
                                    if let Some(lb) = &mut this.lightbox {
                                        lb.dragged = false;
                                        if lb.zoom > 1.01 {
                                            lb.drag_start = Some((ev.position, lb.pan));
                                        }
                                    }
                                    cx.stop_propagation();
                                }),
                            )
                            .on_mouse_down(
                                MouseButton::Right,
                                cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                                    this.open_image_menu(
                                        ev.position,
                                        path_for_menu.clone(),
                                        title_for_menu.clone(),
                                        tid_for_menu.clone(),
                                        true,
                                        cx,
                                    );
                                    cx.stop_propagation();
                                }),
                            )
                            .on_click(|_, _, cx| cx.stop_propagation())
                            .child({
                                if let Some(render_img) = self.animated_svg_for_path(&path_for_img, cx) {
                                    img(render_img)
                                        .id("lightbox-img-anim")
                                        .w(px(disp_w))
                                        .h(px(disp_h))
                                        .object_fit(ObjectFit::Contain)
                                        .rounded(px(6.0))
                                        .shadow_lg()
                                        .into_any_element()
                                } else {
                                    img(path_for_img)
                                        .id("lightbox-img-el")
                                        .w(px(disp_w))
                                        .h(px(disp_h))
                                        .object_fit(ObjectFit::Contain)
                                        .rounded(px(6.0))
                                        .shadow_lg()
                                        .into_any_element()
                                }
                            }),
                    )
                    .child(
                        div()
                            .id("lightbox-toolbar")
                            .absolute()
                            .top(px(16.0))
                            .px(px(12.0))
                            .py(px(6.0))
                            .rounded(px(10.0))
                            .bg(colors::BG_POPOVER())
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .shadow_lg()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .on_click(|_, _, cx| cx.stop_propagation())
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .child(
                                div()
                                    .max_w(px(260.0))
                                    .truncate()
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(lb.title.clone()),
                            )
                            .when(!dim_label.is_empty(), |d| {
                                d.child(
                                    div()
                                        .font_family(MONO_FONT)
                                        .text_size(px(11.0))
                                        .text_color(colors::TEXT_MUTED())
                                        .child(dim_label),
                                )
                            })
                            .when_some(lb.session.clone(), |d, (id, title)| {
                                d.child(
                                    div()
                                        .id("lb-session")
                                        .max_w(px(260.0))
                                        .truncate()
                                        .cursor_pointer()
                                        .text_size(px(12.0))
                                        .text_color(colors::TEXT_SECONDARY())
                                        .hover(|s| s.text_color(colors::TEXT_PRIMARY()))
                                        .tooltip(tooltip("Open its session", None))
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            this.lightbox = None;
                                            this.select_session(id.clone(), cx);
                                            cx.notify();
                                        }))
                                        .child(if title.is_empty() { "Open its session".to_string() } else { title }),
                                )
                            })
                            .child(div().w(px(1.0)).h(px(16.0)).bg(colors::BORDER_SUBTLE()))
                            .child(
                                toolbar_button("lb-zoom-out", "−")
                                    .tooltip(tooltip("Zoom out", Some("-")))
                                    .on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.adjust_lightbox_zoom(0.8);
                                        cx.notify();
                                    })),
                            )
                            .child(
                                toolbar_button("lb-zoom-reset", format!("{zoom_pct}%"))
                                    .tooltip(tooltip("Reset zoom", Some("0")))
                                    .on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.set_lightbox_zoom(1.0);
                                        cx.notify();
                                    })),
                            )
                            .child(
                                toolbar_button("lb-zoom-in", "+")
                                    .tooltip(tooltip("Zoom in", Some("+")))
                                    .on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.adjust_lightbox_zoom(1.25);
                                        cx.notify();
                                    })),
                            )
                            .child(div().w(px(1.0)).h(px(16.0)).bg(colors::BORDER_SUBTLE()))
                            .child(
                                icon_button("lb-copy-img".into(), Icon::Copy, 13.0)
                                    .tooltip(tooltip("Copy image", None))
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.copy_image_to_clipboard(&path_for_copy, cx);
                                    })),
                            )
                            .child(
                                icon_button("lb-close".into(), Icon::X, 13.0)
                                    .tooltip(tooltip("Close", Some("Esc")))
                                    .on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.lightbox = None;
                                        cx.notify();
                                    })),
                            ),
                    ),
            )
            .with_priority(4)
            .into_any_element()
    }

    /// The conversation (main chat or a subagent) named by `self.active_tab`.
    /// Several can be tiled at once: the workspace points `active_tab` and the
    /// scroll state at each conversation pane in turn while it is drawn.
    ///
    /// The conversation is a virtualized list. Its rows come from a cached
    /// [`ConvModel`], rebuilt only when the session's data or live turn state
    /// changes, and only rows near the viewport are rendered on each frame.
    fn render_conversation_view(&self, cx: &mut Context<Self>) -> AnyElement {
        let tab = self.active_tab.clone().unwrap_or(ActiveTab::Chat);
        let pane_key = self.conv_key(&tab);
        let rows_before = self.conv_models.borrow().get(&pane_key).map(|m| m.keys.len());
        let model = self.sync_conv_model(&pane_key);
        let grew = rows_before.is_some_and(|n| model.keys.len() > n);

        // Stick to the bottom while the user is already there: as a reply
        // streams in, and when a row lands without streaming.
        let max = self.chat_scroll.max_offset().y;
        let effective_y = self.chat_smooth.target().unwrap_or(self.chat_scroll.offset().y);
        let at_bottom = max <= px(1.) || -effective_y >= max - px(32.);
        let streaming_active = self.is_active_streaming();
        let streaming = streaming_active || !self.active_streaming_sections().is_empty();
        let no_pending_jump = self.pending_scroll_section.borrow().is_none();
        // A toggled "Worked for …" line is held where it is on screen while its
        // rows come or go: the chat doesn't follow the bottom meanwhile.
        let holding_line = self.hold_turn_line(&pane_key);
        if at_bottom && no_pending_jump && (streaming || grew) && !holding_line {
            self.chat_scroll.scroll_to_bottom();
        }
        // A message sent without follow-up starts no turn, so nothing keeps
        // the view pinned while its row arrives: follow it as a normal send
        // does, wherever the reader was scrolled.
        if let Some(until) = self.follow_sent_until.get() {
            if until <= Instant::now() {
                self.follow_sent_until.set(None);
            } else if grew && no_pending_jump {
                self.chat_scroll.scroll_to_bottom();
                self.follow_sent_until.set(None);
            }
        }

        // A jump to a section waits until the section's row exists.
        let pending = self.pending_scroll_section.borrow().clone();
        if let Some(section_id) = pending {
            // An ask card's pill asks for its row by key (`a:<id>`).
            let key = if section_id.starts_with("a:") { section_id.clone() } else { format!("s:{section_id}") };
            if let Some(ix) = model.keys.iter().position(|k| k.as_ref() == key) {
                self.chat_smooth.cancel();
                self.chat_scroll.list().scroll_to(ListOffset { item_ix: ix, offset_in_item: px(0.) });
                *self.pending_scroll_section.borrow_mut() = None;
            }
        }

        let pane = SharedString::from(pane_key);
        self.selection.borrow_mut().set_pane_items(&pane, model.keys.iter().cloned());
        self.sync_finder(&pane, &model, cx);
        let find_bar = self.render_find_bar(&pane, cx);

        let render_row = cx.processor(move |this: &mut Self, ix: usize, window: &mut Window, cx: &mut Context<Self>| {
            this.render_conv_row(&tab, ix, window, cx)
        });
        let rows = list(self.chat_scroll.list().clone(), move |ix, window, cx| render_row(ix, window, cx)).size_full();

        div()
            .relative()
            .flex_1()
            .min_w_0()
            .h_full()
            .child(
                div()
                    .id("chat-scroll")
                    .size_full()
                    .on_mouse_down(
                        MouseButton::Right,
                        cx.listener(|this, ev: &MouseDownEvent, _w, cx| {
                            let has_sel = this.selection.borrow().has_selection();
                            let entries = vec![
                                disabled_if(item("Copy", Some("Ctrl+C"), MenuAction::CopySelection), !has_sel),
                                item("Select All", Some("Ctrl+A"), MenuAction::SelectAllChat),
                                MenuEntry::Separator,
                                item("Scroll to bottom", None, MenuAction::ScrollToBottom),
                                item("New session", Some("Ctrl+N"), MenuAction::NewSession),
                            ];
                            this.open_menu(ev.position, entries, None, cx);
                        }),
                    )
                    .child(rows)
                    // After the list, so it sees each wheel event before it.
                    .child(crate::scroll::hook(self.chat_scroll.clone(), &self.chat_smooth)),
            )
            // It is the page's own black: not before the home view's scene has gone.
            .child(div().absolute().inset_0().opacity(1.0 - self.home.light()).child(chat_bottom_fade()))
            .child(scrollbar(self.chat_scroll.clone(), self.chat_scrollbar.clone()))
            .children(find_bar)
            .when(!at_bottom, |d| {
                d.child(
                    div().absolute().bottom(px(12.)).left_0().right_0().flex().justify_center().child(
                        div()
                            .id("jump-latest")
                            .px(px(11.))
                            .py(px(5.))
                            .rounded_full()
                            .bg(colors::BG_POPOVER())
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .shadow(float_shadow())
                            .flex()
                            .items_center()
                            .gap(px(5.))
                            .text_size(px(11.5))
                            .text_color(colors::TEXT_SECONDARY())
                            .cursor_pointer()
                            .hover(|s| s.text_color(colors::TEXT_PRIMARY()).border_color(tint(colors::ACCENT_LEAF(), 0.3)))
                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                let max = this.chat_scroll.max_offset().y;
                                this.chat_smooth.glide_to(-max);
                                cx.notify();
                            }))
                            .child(icon(Icon::ArrowDown, 12.0, colors::TEXT_SECONDARY()))
                            .child("Latest"),
                    ),
                )
            })
            .into_any_element()
    }

    /// What the conversation pane drawn now is built from: when it differs
    /// from the cached model's, the rows are rebuilt.
    fn conv_stamp(&self) -> ConvStamp {
        let live = self.active_live();
        let streaming = self.is_active_streaming();
        ConvStamp {
            session: self.active_session_id.clone().unwrap_or_default(),
            subagent: self.active_subagent_id().map(str::to_string),
            details_rev: self.details_rev,
            sending: self.home.sending_in(self.active_session_id.as_deref()),
            streaming,
            streaming_ids: self.active_streaming_sections().iter().map(|s| s.0.clone()).collect(),
            thinking: streaming && !self.active_thinking_text().trim().is_empty(),
            turn: streaming.then(|| {
                (
                    live.and_then(|l| l.active_turn_id.clone()),
                    live.and_then(|l| l.active_turn_started_at.clone()),
                )
            }),
        }
    }

    /// The rows of the conversation pane drawn now, rebuilding them if what
    /// they show has changed. Rows that changed are re-measured, and rows
    /// that came or went are spliced into the list, so the list keeps the
    /// heights of every other row and the reader's scroll position.
    fn sync_conv_model(&self, pane_key: &str) -> Rc<ConvModel> {
        let to_bottom = self.chat_scroll.take_bottom_request();
        let stamp = self.conv_stamp();
        let old = self.conv_models.borrow().get(pane_key).cloned();
        if let Some(old) = &old {
            if old.stamp == stamp {
                return old.clone();
            }
        }
        let _span = crate::frame_stats::span("conv rebuild");
        let rows = self.build_conv_rows();
        let keys: Vec<SharedString> = rows.iter().map(ConvRow::key).collect();
        let segs = self.plan_reply_groups(&rows, &keys);
        // A row's place in its message decides its edges and padding.
        let sigs: Vec<u64> = rows
            .iter()
            .zip(&segs)
            .map(|(r, s)| r.signature() ^ s.as_ref().map_or(0, |s| s.signature().rotate_left(7)))
            .collect();
        // The latest message docks its action bar in the bottom pad, which
        // keeps room for it either way: no row changes height when the bar
        // moves on to a new reply. While anything but a turn summary (or a
        // failed turn's reason) follows that message (a turn is running), its
        // bar shows on hover only. A message goes by its key; one ending in
        // a tool call keeps its bar on hover, as a reply followed by one did.
        let latest_ix = rows
            .iter()
            // One still on its way to the daemon has nothing to act on yet.
            .rposition(|r| matches!(r, ConvRow::User(m) if m.id != home::ON_ITS_WAY) || matches!(r, ConvRow::Section(..)))
            .filter(|&ix| {
                rows[ix + 1..]
                    .iter()
                    .all(|r| matches!(r, ConvRow::TurnFinished(..) | ConvRow::TurnError(..) | ConvRow::BottomPad(_)))
            });
        let latest = latest_ix.map(|ix| segs[ix].as_ref().map_or_else(|| keys[ix].clone(), |s| s.group.key.clone()));
        let list = self.chat_scroll.list();
        match &old {
            Some(old) if list.item_count() == old.keys.len() => {
                // Common prefix and suffix by row identity; what lies between
                // was inserted, removed or reordered.
                let n_old = old.keys.len();
                let n_new = keys.len();
                let prefix = old.keys.iter().zip(&keys).take_while(|(a, b)| a == b).count();
                let suffix = old.keys[prefix..]
                    .iter()
                    .rev()
                    .zip(keys[prefix..].iter().rev())
                    .take_while(|(a, b)| a == b)
                    .count();
                let changed = |old_ix: usize, new_ix: usize| old.sigs[old_ix] != sigs[new_ix];
                for i in 0..prefix {
                    if changed(i, i) {
                        list.remeasure_items(i..i + 1);
                    }
                }
                for j in 0..suffix {
                    let (oi, ni) = (n_old - 1 - j, n_new - 1 - j);
                    if changed(oi, ni) {
                        list.remeasure_items(oi..oi + 1);
                    }
                }
                if prefix + suffix < n_old.max(n_new) {
                    list.splice(prefix..n_old - suffix, n_new - prefix - suffix);
                    // Measure the new rows on the next layout (an empty
                    // remeasure re-arms the list's measure-everything pass,
                    // which only lays out rows it has no height for).
                    list.remeasure_items(0..0);
                }
            }
            _ => {
                list.reset(keys.len());
                // A pane asked to start at the end (a session just opened)
                // still does once it has rows.
                if to_bottom {
                    list.scroll_to_end();
                }
            }
        }
        let model = Rc::new(ConvModel { stamp, rows, keys, sigs, segs, latest, latest_ix });
        self.conv_models.borrow_mut().insert(pane_key.to_string(), model.clone());
        model
    }

    /// Builds the rows of the conversation pane drawn now, in display order.
    fn build_conv_rows(&self) -> Vec<ConvRow> {
        let session_id = self.active_session_id.clone().unwrap_or_default();
        let detail = self.active_detail();
        let active_sub = self
            .active_subagent_id()
            .and_then(|sub_id| detail.and_then(|d| d.subagents.iter().find(|s| s.id == sub_id)));
        let has_interrupted = active_sub.is_none() && detail.map(|d| d.has_interrupted_work).unwrap_or(false);
        let empty_vecs = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        let (sections, user_messages, tools, turns) = match (active_sub, detail) {
            (Some(sub), _) => (&sub.sections, &sub.messages, &sub.tools, &sub.turns),
            (None, Some(d)) => (&d.sections, &d.messages, &d.tools, &d.turns),
            (None, None) => (&empty_vecs.0, &empty_vecs.1, &empty_vecs.2, &empty_vecs.3),
        };
        let last_user_ts = user_messages.last().map(|m| m.timestamp.clone());
        let streaming_active = self.is_active_streaming();
        let streaming_sections = self.active_streaming_sections();
        let active_thinking_nonempty = !self.active_thinking_text().trim().is_empty();

        // The first prompt shows as it is sent (home.rs).
        let on_its_way = if active_sub.is_none() && user_messages.is_empty() { self.home_echo() } else { None };
        let session_cwd = detail.and_then(|d| d.folder());
        let tool_ids: std::collections::HashSet<&str> = tools.iter().map(|t| t.id.as_str()).collect();
        let mut children_by_parent: HashMap<String, Vec<ToolRunInfo>> = HashMap::new();
        for t in tools {
            if let Some(pid) = t.parent_tool_id.as_deref() {
                if tool_ids.contains(pid) {
                    children_by_parent.entry(pid.to_string()).or_default().push(t.clone());
                }
            }
        }
        // Which rows stand alone and which stay in a shell call's card; a
        // `tc read` is drawn as a read wherever it ran (read_rows.rs).
        let remote = session_files::is_remote_session(&session_id);
        let read_rows::Arranged { rows: arranged_tools, nested: nested_children } = read_rows::arrange(
            tools,
            &children_by_parent,
            Self::is_single_teacode_command,
            |t| tool_picture(t, session_cwd, remote).is_some(),
        );

        let mut timeline: Vec<TimelineItem> = Vec::with_capacity(user_messages.len() + sections.len() + tools.len() + turns.len() + 1);
        timeline.extend(user_messages.iter().cloned().chain(on_its_way).map(TimelineItem::User));
        timeline.extend(sections.iter().cloned().map(TimelineItem::Section));
        timeline.extend(arranged_tools.into_iter().map(TimelineItem::Tool));
        for turn in turns {
            if turn.finished_at.is_some() {
                timeline.push(TimelineItem::TurnFinished(turn.clone()));
            }
            // A failed turn also says why, where it ended, not only in a toast
            // the owner may never have seen (another session was open, or none).
            if turn.error.as_deref().is_some_and(|e| !e.trim().is_empty()) {
                timeline.push(TimelineItem::TurnFailed(turn.clone()));
            }
        }
        timeline.extend(self.active_asks().into_iter().cloned().map(TimelineItem::Ask));
        // The main conversation's compactions and clears, or the subagent's clears.
        match (active_sub, detail) {
            (None, Some(d)) => timeline.extend(d.compactions.iter().cloned().map(TimelineItem::Compaction)),
            (Some(s), _) => timeline.extend(s.compactions.iter().cloned().map(TimelineItem::Compaction)),
            _ => {}
        }
        if streaming_active {
            let live_key = Self::live_key(&session_id, self.active_subagent_id());
            let live = self.live_sessions.get(&live_key);
            let id = live
                .and_then(|l| l.active_turn_id.clone())
                .unwrap_or_else(|| "active".to_string());
            let started_at = live
                .and_then(|l| l.active_turn_started_at.clone())
                .or(last_user_ts.clone())
                .unwrap_or_default();
            // The line of a turn that just ended takes the place of the running one.
            if !turns.iter().any(|t| t.id == id && t.finished_at.is_some()) {
                timeline.push(TimelineItem::TurnActive { id, started_at });
            }
        }
        TimelineItem::sort(&mut timeline);

        let empty = timeline.is_empty() && streaming_sections.is_empty();
        let mut rows = vec![ConvRow::TopPad];
        if has_interrupted {
            rows.push(ConvRow::Interrupted);
        }
        if empty {
            rows.push(ConvRow::Empty);
        }
        let hidden_switches = hidden_switch_rows(&timeline);
        // An ended turn's tool calls fold into its "Worked for …" line.
        let mut folds = turn_tools::plan_turn_tools(
            &timeline,
            |turn| self.turn_tools_expanded(turn),
            |turn| self.turn_tools_closing(turn),
            // An image read is drawn as the image; a run holding a delegation shows it.
            |t| {
                tool_picture(t, session_cwd, remote).is_some()
                    || nested_children.get(&t.id).is_some_and(|c| c.iter().any(|c| !turn_tools::folds_away(c)))
            },
        );
        let mut items = timeline
            .into_iter()
            .filter(|it| !matches!(it, TimelineItem::Tool(t) if hidden_switches.contains(&t.id) || folds.hidden.contains(&t.id)))
            .peekable();
        while let Some(item) = items.next() {
            match item {
                TimelineItem::Tool(tool) => {
                    // Consecutive image reads share one row.
                    if let Some(first) = tool_picture(&tool, session_cwd, remote) {
                        let mut images = vec![(tool, first)];
                        while let Some(TimelineItem::Tool(next)) = items.peek() {
                            let Some(path) = tool_picture(next, session_cwd, remote) else { break };
                            let Some(TimelineItem::Tool(next)) = items.next() else { unreachable!() };
                            images.push((next, path));
                        }
                        rows.push(ConvRow::Images(images));
                    } else {
                        let children = nested_children.get(&tool.id).cloned().unwrap_or_default();
                        let turn = folds.turn_of.get(&tool.id).cloned();
                        rows.push(ConvRow::Tool { tool, children, turn });
                    }
                }
                TimelineItem::User(m) => rows.push(ConvRow::User(m)),
                // A run of replies by one model is one message (reply_groups.rs).
                TimelineItem::Section(s) => rows.push(ConvRow::Section(s)),
                TimelineItem::TurnFinished(t) => {
                    let tools = folds.turns.remove(&t.id).unwrap_or_default();
                    rows.push(ConvRow::TurnFinished(t, tools));
                }
                TimelineItem::TurnFailed(t) => rows.push(ConvRow::TurnError(t.id, t.error.unwrap_or_default())),
                TimelineItem::TurnActive { id, .. } => rows.push(ConvRow::TurnActive { id, last_user_ts: last_user_ts.clone() }),
                TimelineItem::Ask(ask) => {
                    let ui = self.ask_ui_signature(&ask);
                    rows.push(ConvRow::Ask { ask, ui });
                }
                TimelineItem::Compaction(c) => {
                    let expanded = self.context_ui.expanded.contains(&c.id);
                    rows.push(ConvRow::Compaction(c, expanded));
                }
            }
        }
        if active_sub.is_none() && self.context_ui.compacting.contains_key(&session_id) {
            rows.push(ConvRow::Compacting);
        }
        if streaming_active && active_thinking_nonempty {
            rows.push(ConvRow::Thinking(session_id.clone()));
        }
        for (sec_id, _, _) in streaming_sections {
            // A section that has landed is drawn as itself.
            if !sections.iter().any(|s| &s.id == sec_id) {
                rows.push(ConvRow::Streaming(sec_id.clone()));
            }
        }
        // Dots say the turn is still going when its "Working for …" line has
        // scrolled up behind tool rows; right below that line they'd repeat it.
        // Nor below a running tool, whose own glyph already pulses.
        let after_turn_line = matches!(
            rows.last(),
            Some(ConvRow::TurnActive { .. }) | Some(ConvRow::Tool { tool: ToolRunInfo { status: ToolRunStatus::Running, .. }, .. })
        );
        if streaming_active && streaming_sections.is_empty() && !active_thinking_nonempty && !after_turn_line {
            rows.push(ConvRow::Dots);
        }
        // teacode's own tip comes last, only while the session is idle (tips.rs).
        let device_tip = (!empty && !streaming_active && active_sub.is_none()).then(|| self.shown_device_tip()).flatten();
        rows.push(ConvRow::BottomPad(device_tip));
        rows
    }

    /// Renders row `ix` of conversation pane `tab` for the list, drawing it as
    /// that pane (see `with_conv_pane`).
    fn render_conv_row(&mut self, tab: &ActiveTab, ix: usize, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let _span = crate::frame_stats::span("conv row build");
        let pane_key = self.conv_key(tab);
        let Some(model) = self.conv_models.borrow().get(&pane_key).cloned() else {
            return div().into_any_element();
        };
        let (Some(row), Some(key)) = (model.rows.get(ix), model.keys.get(ix)) else {
            return div().into_any_element();
        };
        let pane = SharedString::from(pane_key);
        self.with_conv_pane(tab, |this| {
            this.selection.borrow_mut().begin_item(WORKSPACE_SCOPE, &pane, key);
            // Animations inside a row ask the workspace view for their next frame.
            let outer = this.motion_live.replace(false);
            this.msg_actions.latest = model.latest.clone();
            let el = match row {
                ConvRow::BottomPad(tip) => {
                    let latest = model.latest_ix.and_then(|i| Some((model.rows.get(i)?, model.segs.get(i)?.as_ref())));
                    this.render_bottom_pad(latest, tip.as_ref(), cx)
                }
                _ => this.render_conv_row_content(row, key, model.segs.get(ix).and_then(Option::as_ref), cx),
            };
            this.selection.borrow_mut().end_item();
            if this.motion_live.get() {
                window.request_animation_frame();
            }
            this.motion_live.set(outer || this.motion_live.get());
            el
        })
    }

    /// `seg`: the row's part in a message (reply_groups.rs), drawn as part of its card.
    fn render_conv_row_content(&self, row: &ConvRow, key: &SharedString, seg: Option<&reply_groups::Seg>, cx: &mut Context<Self>) -> AnyElement {
        let session_id = self.active_session_id.clone().unwrap_or_default();
        let content: AnyElement = match row {
            ConvRow::TopPad => return div().w_full().h(px(CHAT_TOP_PAD - CHAT_ROW_GAP)).into_any_element(),
            ConvRow::BottomPad(tip) => return self.render_bottom_pad(None, tip.as_ref(), cx),
            ConvRow::Interrupted => {
                let sid_resume = session_id.clone();
                div()
                    .w_full()
                    .flex_shrink_0()
                    .px(px(12.0))
                    .py(px(8.0))
                    .rounded(px(8.0))
                    .bg(pill_bg(colors::ACCENT_AMBER()))
                    .border_1()
                    .border_color(tint(colors::ACCENT_AMBER(), 0.4))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(div().text_size(px(12.0)).text_color(colors::ACCENT_AMBER()).child("Previous run interrupted"))
                    .child(
                        toolbar_icon_button("resume-btn", Icon::PlayFill, Some("Resume".into())).on_click(cx.listener(move |this, _ev, _w, _cx| {
                            this.client.call("session.resume", "session.resume", json!({ "id": sid_resume, "previews": true }));
                        })),
                    )
                    .into_any_element()
            }
            // A session still loading, or a subagent with nothing to show; a new session has the home view.
            ConvRow::Empty => div().into_any_element(),
            ConvRow::Images(images) => {
                let images: Vec<(&ToolRunInfo, PathBuf)> = images.iter().map(|(t, p)| (t, p.clone())).collect();
                let el = self.render_image_row(&session_id, &images, cx);
                self.reply_step_row(key, seg, el, true, cx)
            }
            ConvRow::User(msg) => {
                let el = self.render_user_message(msg, cx);
                self.enter_item(key, el)
            }
            ConvRow::Section(sec) => {
                let card = self.render_section_card(&session_id, sec, false, false, seg.map_or(reply_groups::Place::SOLO, |s| s.place), cx);
                self.reply_row(key, seg, card, cx)
            }
            ConvRow::Tool { tool, children, turn } => {
                let el = self.render_tool_card(&session_id, tool, children, cx);
                match turn {
                    // A row of an ended turn's fold appears and leaves with the fold.
                    Some(turn) => {
                        let el = self.turn_tools_row(turn, el);
                        self.reply_step_row(key, seg, el, false, cx)
                    }
                    None => self.reply_step_row(key, seg, el, true, cx),
                }
            }
            ConvRow::TurnActive { id, last_user_ts } => {
                // Live figures are read now, not when the row was built.
                let live_key = Self::live_key(&session_id, self.active_subagent_id());
                let live = self.live_sessions.get(&live_key);
                let started_at = live
                    .and_then(|l| l.active_turn_started_at.clone())
                    .or(last_user_ts.clone())
                    .unwrap_or_default();
                let elapsed_secs = live
                    .and_then(|l| l.active_turn_started_instant.map(|i| i.elapsed().as_secs()))
                    .or_else(|| elapsed_secs_since_rfc3339(&started_at))
                    .unwrap_or(0);
                let tokens_used = live.and_then(|l| (l.active_turn_tokens > 0).then_some(l.active_turn_tokens));
                let usage_percent = live.and_then(|l| l.active_turn_usage_percent);
                let usage_label = live.and_then(|l| l.active_turn_usage_label.clone());
                let text = match self.active_subagent_id().is_none().then(|| self.turn_server_note()).flatten() {
                    Some(note) => note,
                    None => format_turn_subtext(true, elapsed_secs, tokens_used, usage_percent, usage_label.as_deref()),
                };
                let el = self.render_turn_subtext(id, true, text);
                self.enter_item(key, el)
            }
            ConvRow::TurnFinished(turn, tools) => {
                let el = self.render_turn_finished_line(turn, *tools, cx);
                self.enter_item(key, el)
            }
            ConvRow::TurnError(id, error) => {
                let el = self.render_turn_error(id, error);
                self.enter_item(key, el)
            }
            ConvRow::Thinking(_) => {
                let el = self.render_thinking(cx);
                self.reply_step_row(key, seg, el, true, cx)
            }
            ConvRow::Streaming(sec_id) => {
                let Some((_, path, buf)) = self.active_streaming_sections().iter().find(|s| &s.0 == sec_id) else {
                    return div().into_any_element();
                };
                let card = self.render_streaming_card(&session_id, sec_id, path, buf, seg.map_or(reply_groups::Place::SOLO, |s| s.place), cx);
                self.reply_row(key, seg, card, cx)
            }
            ConvRow::Dots => self.reply_step_row(key, seg, typing_dots("waiting-dots".into()).into_any_element(), false, cx),
            ConvRow::Ask { ask, .. } => {
                let el = self.render_ask_card(&session_id, ask, cx);
                self.enter_item(key, el)
            }
            ConvRow::Compaction(c, expanded) => self.render_compaction_break(c, *expanded, cx),
            ConvRow::Compacting => self.render_compacting_break(),
        };
        // A centred column, CHAT_MAX_W at most. A row (not column) flex
        // resolves the column's width before its text is measured.
        div()
            .w_full()
            .flex()
            .flex_row()
            .justify_center()
            .px(px(20.0))
            // The rows of a message run on, as one card.
            .pt(px(if seg.is_some_and(|s| !s.place.first) { 0.0 } else { CHAT_ROW_GAP }))
            .child(div().flex_1().min_w_0().max_w(px(CHAT_MAX_W)).flex().flex_col().child(content))
            .into_any_element()
    }

    /// The room below the last row: the latest message's docked action bar
    /// (`latest`'s), teacode's own tip if one shows, then `CHAT_BOTTOM_PAD`.
    /// The same height whether or not the bar shows.
    fn render_bottom_pad(
        &self,
        latest: Option<(&ConvRow, Option<&reply_groups::Seg>)>,
        tip: Option<&crate::protocol::TipInfo>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let bar = latest.and_then(|(row, seg)| self.render_docked_bar(row, seg, cx));
        let column = |child: AnyElement| {
            div()
                .w_full()
                .flex()
                .flex_row()
                .justify_center()
                .px(px(20.0))
                .child(div().flex_1().min_w_0().max_w(px(CHAT_MAX_W)).flex().flex_col().child(child))
        };
        let tip = tip.map(|t| {
            let el = self.render_tip_note(t, cx);
            column(self.enter_item(&format!("tip:{}", t.id), el))
        });
        div()
            .w_full()
            .flex()
            .flex_col()
            .child(column(div().w_full().h(px(message_actions::BAR_SLOT)).children(bar).into_any_element()))
            .children(tip)
            .child(div().w_full().h(px(CHAT_BOTTOM_PAD)))
            .into_any_element()
    }

    fn render_confirm(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let confirm = self.confirm_delete.as_ref()?;
        let presence = popover_open_presence(confirm.opened_at, &self.motion_live);
        Some(self.render_confirm_panel(confirm, true, presence, cx))
    }

    fn render_closing_confirm(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (confirm, presence) = self.confirm_track.closing(&self.motion_live)?;
        Some(self.render_confirm_panel(confirm, false, presence, cx))
    }

    fn render_confirm_panel(
        &self,
        confirm: &ConfirmDelete,
        live: bool,
        presence: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = confirm.session_id.clone();
        let title = &confirm.title;
        let scrim_alpha = (0xa0 as f32 * presence).round().clamp(0.0, 255.0) as u32;
        let id_pfx = if live { "confirm" } else { "confirm-closing" };
        deferred(
            div()
                .id(SharedString::from(format!("{id_pfx}-overlay")))
                .when(live, |d| d.occlude())
                .absolute()
                .top_0()
                .left_0()
                .size_full()
                .bg(gpui::rgba(scrim_alpha))
                .flex()
                .items_center()
                .justify_center()
                .when(live, |d| {
                    d.on_click(cx.listener(|this, _ev, _w, cx| {
                        this.confirm_delete = None;
                        cx.notify();
                    }))
                })
                .child(
                    div()
                        .id(SharedString::from(format!("{id_pfx}-card")))
                        .relative()
                        .top(px((1.0 - presence) * -6.0))
                        .opacity(presence)
                        .w(px(380.))
                        .p(px(18.))
                        .rounded(px(12.))
                        .bg(colors::BG_POPOVER())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .shadow(popover_shadow(presence))
                        .flex()
                        .flex_col()
                        .gap(px(10.))
                        .child(rim_light(0.09))
                        .when(live, |d| d.on_click(|_, _, cx| cx.stop_propagation()))
                        .child(div().text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).text_color(colors::TEXT_PRIMARY()).child("Delete session?"))
                        .child(div().text_size(px(12.5)).text_color(colors::TEXT_SECONDARY()).child(format!("Permanently delete “{title}”?")))
                        .child(
                            div()
                                .mt(px(6.))
                                .flex()
                                .justify_end()
                                .gap(px(8.))
                                .child(
                                    toolbar_button(
                                        if live { "confirm-cancel" } else { "confirm-closing-cancel" },
                                        "Cancel",
                                    )
                                    .when(live, |d| {
                                        d.on_click(cx.listener(|this, _ev, _w, cx| {
                                            this.confirm_delete = None;
                                            cx.notify();
                                        }))
                                    }),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("{id_pfx}-delete")))
                                        .px(px(12.))
                                        .py(px(5.))
                                        .rounded(px(7.))
                                        .bg(colors::ACCENT_RED())
                                        .text_size(px(12.5))
                                        .text_color(colors::BG_VOID())
                                        .when(live, |d| {
                                            d.hover(|s| s.bg(mix(colors::ACCENT_RED(), colors::TEXT_PRIMARY(), 0.14)))
                                                .cursor_pointer()
                                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                    this.delete_session(id.clone(), cx);
                                                    cx.notify();
                                                }))
                                        })
                                        .child("Delete"),
                                ),
                        ),
                ),
        )
        .with_priority(5)
        .into_any_element()
    }
}

/// The parts of the window drawn as their own cached views. GPUI reuses a
/// cached view's last frame until it is notified, so a frame caused by one of
/// them (a scroll, a hover, the pointer light) redraws only that one.
#[derive(Clone)]
struct AppViews {
    sidebar: Entity<AppRegion>,
    workspace: Entity<AppRegion>,
    grid: Entity<BackdropGrid>,
    glow: Entity<PointerGlow>,
}

/// A region of the app drawn as its own view: `render` draws it from the
/// app's state. It re-renders whenever the app notifies, or when something
/// inside it notifies this view alone.
pub(crate) struct AppRegion {
    app: WeakEntity<TeaCodeApp>,
    render: Rc<dyn Fn(&mut TeaCodeApp, &mut Window, &mut Context<TeaCodeApp>) -> AnyElement>,
    _follows: Vec<Subscription>,
}

impl AppRegion {
    pub(crate) fn new(
        app: &Entity<TeaCodeApp>,
        render: impl Fn(&mut TeaCodeApp, &mut Window, &mut Context<TeaCodeApp>) -> AnyElement + 'static,
        cx: &mut Context<Self>,
    ) -> Self {
        Self { app: app.downgrade(), render: Rc::new(render), _follows: vec![cx.observe(app, |_, _, cx| cx.notify())] }
    }

    /// Also redraws when `entity` notifies. A cached view only knows its own
    /// notifications: a model it merely reads (a document's editor) has to be
    /// followed, or its changes wait for the next unrelated redraw.
    pub(crate) fn follow<T: 'static>(&mut self, entity: &Entity<T>, cx: &mut Context<Self>) {
        self._follows.push(cx.observe(entity, |_, _, cx| cx.notify()));
    }
}

impl Render for AppRegion {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(app) = self.app.upgrade() else {
            return div().into_any_element();
        };
        let render = self.render.clone();
        let el = app.update(cx, |app, cx| {
            // Motion inside this region asks this view, not the app, for its next frame.
            let outer = app.motion_live.replace(false);
            let el = render(app, window, cx);
            if app.motion_live.get() {
                window.request_animation_frame();
            }
            app.motion_live.set(outer || app.motion_live.get());
            el
        });
        div().size_full().flex().child(el).into_any_element()
    }
}

impl TeaCodeApp {
    fn views(&mut self, cx: &mut Context<Self>) -> AppViews {
        if let Some(v) = &self.views {
            return v.clone();
        }
        let app = cx.entity();
        let views = AppViews {
            sidebar: cx.new(|cx| AppRegion::new(&app, Self::render_sidebar_panel, cx)),
            workspace: cx.new(|cx| AppRegion::new(&app, |this, _window, cx| this.render_workspace(cx), cx)),
            grid: cx.new(|_| BackdropGrid),
            glow: cx.new(|_| PointerGlow { light: self.grid_light.clone(), lit_from: self.lit_from.clone() }),
        };
        self.selection.borrow_mut().root_view = Some(app.entity_id());
        self.views = Some(views.clone());
        views
    }
}

impl Render for TeaCodeApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let _span = crate::frame_stats::span("root build");
        self.viewport_h.set(f32::from(window.viewport_size().height));
        self.sidebar_size.sync(f32::from(window.viewport_size().width));
        self.sync_presence(window);
        let frame_stats = crate::frame_stats::enabled();
        if frame_stats {
            crate::frame_stats::begin_frame();
        }
        self.selection.borrow_mut().begin_frame();
        self.motion_live.set(false);
        self.ghost_tabs.retain(|g| g.at.elapsed() < TAB_FALL && !crate::theme::reduce_motion());
        if !self.ghost_tabs.is_empty() {
            self.motion_live.set(true);
        }
        // A file drag that left without dropping, or a drop that has played out.
        if self.file_drop.is_some_and(|p| (p.is_hover() && !cx.has_active_drag()) || p.finished()) {
            self.file_drop = None;
        }
        if self.file_drop.is_some() {
            self.motion_live.set(true);
        }
        // Floating surfaces that just closed (or were replaced) linger to fade out.
        self.menu_track
            .sync(self.context_menu.as_ref().map(|m| (m.opened_at, m.clone())));
        self.picker_track
            .sync(self.picker.as_ref().map(|p| (p.opened_at, p.clone())));
        self.macro_picker_track.sync(
            self.macro_picker
                .as_ref()
                .filter(|p| !self.macro_picker_items_for(&p.query).is_empty())
                .map(|p| (p.opened_at, p.clone())),
        );
        self.command_picker_track.sync(
            self.command_picker
                .as_ref()
                .filter(|p| !self.command_picker_items_for(&p.query).is_empty())
                .map(|p| (p.opened_at, p.clone())),
        );
        self.schedule_popover_track.sync(
            self.schedule_popover
                .as_ref()
                .map(|p| (p.opened_at, p.clone())),
        );
        let cwd_snap = self.cwd_picker.as_ref().map(|p| {
            (
                p.opened_at,
                CwdPickerSnapshot {
                    picker: p.clone(),
                    query: self.cwd_input.read(cx).value().trim().to_string(),
                    entries: self.cwd_picker_entries(cx),
                },
            )
        });
        self.cwd_picker_track.sync(cwd_snap);
        self.prompt_bubble_track
            .sync(self.prompt_bubble.as_ref().map(|b| (b.opened_at, b.clone())));
        self.color_bubble_track
            .sync(self.color_bubble.as_ref().map(|b| (b.opened_at, b.clone())));
        self.confirm_track
            .sync(self.confirm_delete.as_ref().map(|c| (c.opened_at, c.clone())));
        self.devices_track.sync(self.devices_ui.open.then(|| {
            (
                self.devices_ui.opened_at,
                DevicesSheetSnapshot {
                    devices: self.devices_ui.devices.clone(),
                    pairing: self.devices_ui.pairing.clone(),
                    peers: self.devices_ui.peers.clone(),
                    peers_loading: self.devices_ui.peers_loading,
                    mesh_not_implemented: self.devices_ui.mesh_not_implemented,
                    settings: self.devices_ui.settings.clone(),
                    linking_peer_id: self.devices_ui.linking_peer_id.clone(),
                    confirm_unlink_id: self.devices_ui.confirm_unlink_id.clone(),
                    install_progress: self.devices_ui.install_progress.clone(),
                    adding_endpoint: self.devices_ui.adding_endpoint,
                    endpoint_error: self.devices_ui.endpoint_error.clone(),
                    app_icon_open: self.devices_ui.app_icon_open,
                    magic_mode: self.devices_ui.magic_mode,
                    magic_status: self.devices_ui.magic_status.clone(),
                    magic_busy: self.devices_ui.magic_busy,
                    remote: self.devices_ui.remote.clone(),
                    dependencies: self.devices_ui.dependencies.clone(),
                    installing_dep: self.devices_ui.installing_dep.clone(),
                },
            )
        }));
        self.mcp_track.sync(self.mcp_ui.open.then(|| {
            (
                self.mcp_ui.opened_at,
                McpSheetSnapshot {
                    servers: self.mcp_ui.servers.clone(),
                    loading: self.mcp_ui.loading,
                    not_implemented: self.mcp_ui.not_implemented,
                    expanded_keys: self.mcp_ui.expanded_keys.clone(),
                    add_open: self.mcp_ui.add_open,
                    add_transport: self.mcp_ui.add_transport,
                    add_error: self.mcp_ui.add_error.clone(),
                },
            )
        }));
        self.approvals_track.sync(self.approvals_ui.open.then(|| (self.approvals_ui.opened_at, self.approvals_snapshot())));
        let discord_state = self.discord_track_state(cx);
        self.discord_track.sync(discord_state);
        self.run_on_track.sync(self.run_on_ui.open.then(|| {
            (
                self.run_on_ui.opened_at,
                RunOnSnapshot {
                    selected_device: self.run_on_ui.selected_device.clone(),
                    peers: self.linked_peers(),
                    recent_cwds: self.cwd_history.recent.iter().take(5).cloned().collect(),
                },
            )
        }));
        self.remote_track.sync(self.remote_ui.open.then(|| {
            (self.remote_ui.opened_at, self.remote_snapshot())
        }));
        self.lightbox_track
            .sync(self.lightbox.as_ref().map(|lb| (lb.opened_at, lb.clone())));
        let composer_placeholder = match self.active_vendor_subagent() {
            // A Claude subagent's tab: messages reach it while it runs, not after.
            Some(true) => "Message the subagent…",
            Some(false) => "This Claude subagent has finished: write to the main chat instead",
            None if self.is_active_streaming() => "Send a follow-up…",
            None => "Message…",
        };
        self.chat_input.update(cx, |i, _| i.set_placeholder(composer_placeholder));
        self.sync_ghost_text(cx);
        self.release_sticky_at(cx);
        self.process_pending_browser_commands(window, cx);
        self.settle_drag_state(cx);
        self.reconcile_tiles();
        self.sync_home(window, cx);
        self.sync_doc_focus(window, cx);
        self.sync_browser_visibility(cx);

        if !self.did_initial_focus {
            self.did_initial_focus = true;
            let h = self.chat_input.read(cx).focus_handle.clone();
            h.focus(window, cx);
        }

        let title = match self.active_detail() {
            Some(d) => format!("{} — teacode", d.title),
            None => "teacode".to_string(),
        };
        if title != self.window_title {
            window.set_window_title(&title);
            self.window_title = title;
        }

        let closing_picker = self.render_closing_picker(cx);
        let picker = self.render_picker(cx);
        let closing_macro_picker = self.render_closing_macro_picker(cx);
        let macro_picker = self.render_macro_picker(cx);
        let closing_command_picker = self.render_closing_command_picker(cx);
        let command_picker = self.render_command_picker(cx);
        let model_profile = self.render_model_profile(window, cx);
        let context_card = self.render_context_card(cx);
        let usage_panel = self.render_usage_panel(cx);
        let closing_schedule_popover = self.render_closing_schedule_popover(cx);
        let schedule_popover = self.render_schedule_popover(cx);
        let closing_cwd_picker = self.render_closing_cwd_picker(cx);
        let cwd_picker = self.render_cwd_picker(cx);
        let git_picker = self.render_git_picker(cx);
        let closing_prompt_bubble = self.render_closing_prompt_bubble(cx);
        let prompt_bubble = self.render_prompt_bubble(cx);
        let closing_color_bubble = self.render_closing_color_bubble(cx);
        let color_bubble = self.render_color_bubble(cx);
        let closing_lightbox = self.render_closing_lightbox(window, cx);
        let lightbox = self.render_lightbox(window, cx);
        let menu = self.render_context_menu(cx);
        let closing_menu = self.render_closing_menu(cx);
        let closing_confirm = self.render_closing_confirm(cx);
        let confirm = self.render_confirm(cx);
        let closing_devices = self.render_closing_devices_sheet(cx);
        let devices_sheet = self.render_devices_sheet(cx);
        let closing_remote = self.render_closing_remote_sheet(cx);
        let remote_sheet = self.render_remote_sheet(cx);
        let closing_mcp = self.render_closing_mcp_sheet(cx);
        let mcp_sheet = self.render_mcp_sheet(cx);
        let closing_approvals = self.render_closing_approvals_sheet(cx);
        let approvals_sheet = self.render_approvals_sheet(cx);
        let approvals_popover = self.render_approvals_popover(cx);
        let closing_discord = self.render_closing_discord_sheet(cx);
        let discord_sheet = self.render_discord_sheet(cx);
        let closing_run_on = self.render_closing_run_on_picker(cx);
        let run_on_picker = self.render_run_on_picker(cx);
        let sidebar_w = if self.sidebar_collapsed { 0.0 } else { self.sidebar_size.width() };
        self.lit_from.set(point(px(sidebar_w), px(TITLE_BAR_H)));
        let views = self.views(cx);
        let sidebar = self.render_sidebar_shell(
            views.sidebar.cached(StyleRefinement::default().w(px(self.sidebar_size.width())).h_full()).into_any_element(),
        );
        let sidebar_handle = self.render_sidebar_handle(cx);
        let title_bar = self.render_top_bar(window, cx);
        let workspace = views.workspace.cached(StyleRefinement::default().flex_1().min_w_0().h_full());
        if self.motion_live.get() {
            window.request_animation_frame();
        }

        div()
            .id("teacode-root")
            .track_focus(&self.focus_handle)
            .key_context("TeaCode")
            .relative()
            .size_full()
            .min_w_0()
            .bg(colors::BG_VOID())
            .text_color(colors::TEXT_PRIMARY())
            .capture_key_down(cx.listener(Self::on_capture_key))
            .on_key_down(cx.listener(Self::on_global_key_down))
            .on_drag_move(cx.listener(|this, _ev: &DragMoveEvent<ExternalPaths>, _w, cx| {
                if !this.file_drop.is_some_and(|p| p.is_hover()) {
                    this.file_drop = Some(TeabagPhase::hover());
                    cx.notify();
                }
            }))
            .on_file_drop_exit(cx.listener(|this, _ev, _w, cx| {
                if this.file_drop.is_some_and(|p| p.is_hover()) {
                    this.file_drop = None;
                    cx.notify();
                }
            }))
            .on_drop(cx.listener(|this, paths: &ExternalPaths, window, cx| {
                this.file_drop = Some(this.file_drop.unwrap_or_else(TeabagPhase::hover).dropped());
                this.add_incoming_files(IncomingFiles::from_paths(paths.paths()), cx);
                let h = this.chat_input.read(cx).focus_handle.clone();
                h.focus(window, cx);
                cx.notify();
            }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, window, cx| {
                    this.selection.borrow_mut().clear();
                    if window.focused(cx).is_none() {
                        this.focus_handle.focus(window, cx);
                    }
                    cx.notify();
                }),
            )
            .flex()
            .flex_col()
            .child(views.grid.cached(StyleRefinement::default().absolute().size_full()))
            .child(views.glow.cached(StyleRefinement::default().absolute().size_full()))
            .children(self.render_scene())
            .child(drag_tracker(self.selection.clone(), Some(self.chat_scroll.clone())))
            .child(title_bar)
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .flex()
                    .on_drag_move::<sidebar::SidebarDrag>(cx.listener(Self::on_sidebar_drag_move))
                    .child(sidebar)
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .h_full()
                            .flex()
                            .overflow_hidden()
                            .child(workspace),
                    )
                    .children(sidebar_handle),
            )
            .when(!self.toasts.is_empty(), |d| {
                d.child(
                    div()
                        .absolute()
                        .bottom(px(132.))
                        .left(px(sidebar_w))
                        .right_0()
                        .flex()
                        .flex_col()
                        .items_center()
                        .gap(px(6.))
                        .children(self.toasts.iter().map(|t| {
                            div()
                                .px(px(12.))
                                .py(px(6.))
                                .rounded(px(8.))
                                .bg(colors::BG_POPOVER())
                                .border_1()
                                .border_color(if t.error { tint(colors::ACCENT_RED(), 0.5) } else { colors::BORDER_STRONG() })
                                .shadow(float_shadow())
                                .max_w(px(520.))
                                .text_size(px(12.))
                                .text_color(if t.error { colors::ACCENT_RED() } else { colors::TEXT_PRIMARY() })
                                .flex()
                                .items_center()
                                .gap(px(10.))
                                .child(t.text.clone())
                                .when_some(t.undo.clone(), |d, undo| {
                                    let toast_id = t.id;
                                    d.child(
                                        div()
                                            .id(SharedString::from(format!("toast-undo-{toast_id}")))
                                            .px(px(6.))
                                            .py(px(1.))
                                            .rounded(px(5.))
                                            .cursor_pointer()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(colors::ACCENT_LEAF())
                                            .hover(|s| s.bg(colors::BG_HOVER()))
                                            .child("Undo")
                                            .on_click(cx.listener(move |this, _ev, _w, cx| this.undo_clear(toast_id, undo.clone(), cx))),
                                    )
                                })
                        })),
                )
            })
            .children(closing_picker)
            .children(picker)
            .children(closing_macro_picker)
            .children(macro_picker)
            .children(closing_command_picker)
            .children(command_picker)
            .children(model_profile)
            .children(context_card)
            .children(usage_panel)
            .children(closing_schedule_popover)
            .children(schedule_popover)
            .children(closing_cwd_picker)
            .children(cwd_picker)
            .children(git_picker)
            .children(closing_prompt_bubble)
            .children(prompt_bubble)
            .children(closing_color_bubble)
            .children(color_bubble)
            .children(closing_lightbox)
            .children(lightbox)
            .children(closing_menu)
            .children(menu)
            .children(closing_confirm)
            .children(confirm)
            .children(closing_devices)
            .children(devices_sheet)
            .children(closing_remote)
            .children(remote_sheet)
            .children(closing_mcp)
            .children(mcp_sheet)
            .children(closing_approvals)
            .children(approvals_sheet)
            .children(approvals_popover)
            .children(closing_discord)
            .children(discord_sheet)
            .children(closing_run_on)
            .children(run_on_picker)
            .children(self.file_drop.map(teabag_overlay))
            .child(dither_overlay())
            .when(frame_stats, |d| d.child(crate::frame_stats::end_of_frame()))
    }
}

// ---------------------------------------------------------------------------
// Free helpers
// ---------------------------------------------------------------------------

/// Flattens inline markdown spans into one string with style and link ranges,
/// inserting colour swatches (`■`) next to hex/rgba literals in non-link text/code.
fn section_id_from_key(key: &str) -> Option<String> {
    let rest = key
        .strip_prefix("pop:sec:")
        .or_else(|| key.strip_prefix("sec:"))?;
    let id = rest.split(':').next()?;
    (!id.is_empty()).then(|| id.to_string())
}

fn rich_from_inlines(spans: &[InlineSpan]) -> (String, Vec<(Range<usize>, SpanStyle)>, Vec<(Range<usize>, LinkAction)>) {
    let rich = rich_from_inlines_with(spans, &|_| None);
    let links = rich.links.into_iter().map(|(r, l, _)| (r, l)).collect();
    (rich.text, rich.styles, links)
}

/// Hover text for a link: the text and an optional hint beside it.
type LinkTip = Option<(SharedString, Option<&'static str>)>;

/// Inline spans flattened for a [`SelectableText`]: text, styles, links (with
/// their hover text), chips (accent, dashed) and the icons inside chips.
#[derive(Default)]
struct RichText {
    text: String,
    styles: Vec<(Range<usize>, SpanStyle)>,
    links: Vec<(Range<usize>, LinkAction, LinkTip)>,
    chips: Vec<(Range<usize>, gpui::Hsla, bool)>,
    icons: Vec<(Range<usize>, Icon, gpui::Hsla)>,
}

/// What a flattened piece of text carries, before swatches shift it.
#[derive(Clone)]
enum RichItem {
    Style(SpanStyle),
    Link(LinkAction, LinkTip),
    Chip(gpui::Hsla, bool),
    Icon(Icon, gpui::Hsla),
}

/// What the disk says about a file a reply links to (`None`: don't know, draw it as there).
type FileLookFn<'a> = &'a dyn Fn(&file_chips::FileTarget) -> Option<file_chips::FileLook>;

/// Flattens inline markdown spans into one string with style, link and chip
/// ranges, inserting colour swatches (`■`) next to hex/rgba literals in
/// non-link text/code.
fn rich_from_inlines_with(spans: &[InlineSpan], files: FileLookFn) -> RichText {
    let mut text = String::new();
    let mut items: Vec<(Range<usize>, RichItem)> = Vec::new();
    flatten_inlines(spans, Fmt::default(), files, &mut text, &mut items);

    let link_ranges: Vec<Range<usize>> =
        items.iter().filter(|(_, i)| matches!(i, RichItem::Link(..))).map(|(r, _)| r.clone()).collect();
    let (text, remapped, swatches) = insert_swatches(&text, &items, &link_ranges);
    let mut out = RichText { text, ..Default::default() };
    for (r, item) in remapped {
        match item {
            RichItem::Style(s) => out.styles.push((r, s)),
            RichItem::Link(l, tip) => out.links.push((r, l, tip)),
            RichItem::Chip(c, dashed) => out.chips.push((r, c, dashed)),
            RichItem::Icon(i, c) => out.icons.push((r, i, c)),
        }
    }
    for (full_r, sw_len, c) in swatches {
        let sw_r = full_r.start..full_r.start + sw_len;
        let raw = out.text[full_r.start + sw_len..full_r.end].to_string();
        out.styles.push((sw_r, SpanStyle { color: Some(rgba(c.to_u32()).into()), ..Default::default() }));
        out.links.push((full_r, LinkAction::Color { color: c, raw }, None));
    }
    out.styles.sort_by_key(|(r, _)| r.start);
    out.links.sort_by_key(|(r, ..)| r.start);
    out
}

/// One chip in a reply, PWA style: padding, an icon, the label (no line
/// breaks inside), a dimmed line suffix or a caret, padding. `muted` is a
/// file that isn't there: grey, struck through, dashed.
struct ChipSpec<'a> {
    icon: Icon,
    accent: Rgba,
    /// Subtle neutral surface with a warm-tinted icon (used for file/folder path chips).
    subtle: bool,
    label: &'a str,
    suffix: Option<&'a str>,
    caret: bool,
    bold: bool,
    muted: bool,
    link: LinkAction,
    tip: LinkTip,
}

fn push_chip(text: &mut String, items: &mut Vec<(Range<usize>, RichItem)>, c: ChipSpec) {
    let chip_color = if c.muted {
        colors::TEXT_MUTED()
    } else if c.subtle {
        gpui::rgb(0xffffff)
    } else {
        c.accent
    };
    let icon_color = if c.muted {
        colors::TEXT_MUTED()
    } else if c.subtle {
        mix(colors::ACCENT_AMBER(), colors::TEXT_SECONDARY(), 0.35)
    } else {
        c.accent
    };
    let start = text.len();
    text.push_str(file_chips::CHIP_PAD);
    let icon_at = text.len();
    text.push_str(file_chips::CHIP_ICON_ROOM);
    let icon_r = icon_at..text.len();
    let mut label_style = if c.subtle && !c.muted {
        subtle_chip_text()
    } else {
        chip_text(chip_color)
    };
    if c.bold {
        label_style.weight = Some(FontWeight::BOLD);
    }
    label_style.strikethrough = c.muted;
    let label = c.label.trim().replace(' ', "\u{a0}");
    let r = start_push(text, &label);
    items.push((r, RichItem::Style(label_style)));
    if let Some(sfx) = c.suffix {
        let mut st = if c.subtle && !c.muted {
            subtle_chip_suffix_text()
        } else {
            chip_suffix_text(chip_color)
        };
        st.strikethrough = c.muted;
        let r = start_push(text, sfx);
        items.push((r, RichItem::Style(st)));
    }
    if c.caret {
        let r = start_push(text, "\u{a0}▾");
        items.push((r, RichItem::Style(SpanStyle { color: Some(gpui::Hsla::from(chip_color).alpha(0.7)), ..Default::default() })));
    }
    text.push_str(file_chips::CHIP_PAD);
    let r = start..text.len();
    items.push((icon_r, RichItem::Icon(c.icon, icon_color.into())));
    items.push((r.clone(), RichItem::Chip(chip_color.into(), c.muted)));
    items.push((r, RichItem::Link(c.link, c.tip)));
}

fn start_push(text: &mut String, s: &str) -> Range<usize> {
    let start = text.len();
    text.push_str(s);
    start..text.len()
}

/// Whose markdown a block list is: a reply's, or one a person sent (smaller headings, tighter).
#[derive(Clone, Copy, PartialEq, Eq)]
enum MdStyle {
    Reply,
    Sent,
}

/// What inline text around a span is: bold, italic, struck through.
#[derive(Clone, Copy, Default)]
struct Fmt {
    bold: bool,
    italic: bool,
    strike: bool,
}

/// A mention in a sent message (crate::user_md) as a chip, looking as it does in a plain
/// message: a file like a reply's file chip, the rest as tinted words.
fn push_pill(text: &mut String, items: &mut Vec<(Range<usize>, RichItem)>, p: &PillSpan) {
    let tip: LinkTip = p.tip.clone().map(|t| (SharedString::from(t), p.tip_hint));
    // A chip never breaks at its own hyphens.
    let hold = |s: &str| s.replace('-', &crate::prompt_link::NB_HYPHEN.to_string());
    let (label_text, suffix_text) = (hold(&p.label), p.suffix.as_deref().map(hold));
    if let PillLink::File { path, lines, dir, image } = &p.link {
        let icon = if *dir {
            Icon::Folder
        } else if *image {
            Icon::Image
        } else {
            Icon::File
        };
        let link = LinkAction::OpenFile(PathBuf::from(path), *lines);
        let chip = ChipSpec {
            icon,
            accent: colors::ACCENT_AMBER(),
            subtle: true,
            label: &label_text,
            suffix: suffix_text.as_deref(),
            caret: false,
            bold: false,
            muted: p.missing,
            link,
            tip,
        };
        push_chip(text, items, chip);
        return;
    }
    let accent = match p.kind {
        PillKind::Macro => colors::ACCENT_PURPLE(),
        PillKind::Media => colors::ACCENT_GREEN(),
        _ => colors::ACCENT_BLUE(),
    };
    let link = match &p.link {
        PillLink::Model(handle) => Some(LinkAction::ModelProfile(handle.clone())),
        PillLink::Tab(tab) => Some(LinkAction::FocusTab(tab.clone())),
        _ => None,
    };
    let start = text.len();
    let label = start_push(text, &label_text);
    items.push((label, RichItem::Style(chip_text(accent))));
    if let Some(sfx) = &suffix_text {
        let r = start_push(text, sfx);
        let style = if p.kind == PillKind::Model { crate::input::pill_device_text() } else { chip_suffix_text(accent) };
        items.push((r, RichItem::Style(style)));
    }
    let whole = start..text.len();
    items.push((whole.clone(), RichItem::Chip(accent.into(), false)));
    if let Some(l) = link {
        items.push((whole, RichItem::Link(l, tip)));
    }
}


fn flatten_inlines(
    spans: &[InlineSpan],
    fmt: Fmt,
    files: FileLookFn,
    text: &mut String,
    items: &mut Vec<(Range<usize>, RichItem)>,
) {
    let bold = fmt.bold;
    let weight = if bold { Some(FontWeight::SEMIBOLD) } else { None };
    let plain = || SpanStyle { weight, italic: fmt.italic, strikethrough: fmt.strike, ..Default::default() };
    let is_plain = weight.is_some() || fmt.italic || fmt.strike;
    let style = |items: &mut Vec<(Range<usize>, RichItem)>, r: Range<usize>, st: Option<SpanStyle>| {
        if let Some(st) = st.filter(|_| !r.is_empty()) {
            items.push((r, RichItem::Style(st)));
        }
    };
    // Every chip reads like the PWA's: icon, label, accent (same colours as before).
    fn chip<'a>(icon: Icon, accent: Rgba, label: &'a str, caret: bool, bold: bool, link: LinkAction) -> ChipSpec<'a> {
        ChipSpec { icon, accent, subtle: false, label, suffix: None, caret, bold, muted: false, link, tip: None }
    }
    for span in spans {
        match span {
            InlineSpan::Text(t) => {
                let r = start_push(text, t);
                style(items, r, is_plain.then(plain));
            }
            InlineSpan::Bold(inner) => {
                flatten_inlines(inner, Fmt { bold: true, ..fmt }, files, text, items);
            }
            InlineSpan::Italic(inner) => {
                flatten_inlines(inner, Fmt { italic: true, ..fmt }, files, text, items);
            }
            InlineSpan::Strike(inner) => {
                flatten_inlines(inner, Fmt { strike: true, ..fmt }, files, text, items);
            }
            InlineSpan::Pill(pill) => push_pill(text, items, pill),
            InlineSpan::Code(c) => {
                let r = start_push(text, c);
                style(items, r, Some(SpanStyle {
                    mono: true,
                    background: Some(colors::BG_ACTIVE().into()),
                    color: Some(colors::TEXT_CODE().into()),
                    weight,
                    ..Default::default()
                }));
            }
            InlineSpan::ScriptLink { label, script_path, args } => {
                let link = LinkAction::RunScript { script_path: script_path.clone(), args: args.clone() };
                let mut c = chip(Icon::PlayFill, colors::ACCENT_AMBER(), label, false, bold, link);
                let command = if args.is_empty() { script_path.clone() } else { format!("{script_path} {}", args.join(" ")) };
                c.tip = Some((command.into(), None));
                push_chip(text, items, c);
            }
            InlineSpan::PromptScriptLink { label, script_path, args_template } => {
                let link = LinkAction::PromptScript {
                    label: label.clone(),
                    script_path: script_path.clone(),
                    args_template: args_template.clone(),
                };
                let mut c = chip(Icon::PlayFill, colors::ACCENT_GREEN(), label, true, bold, link);
                c.tip = Some((format!("{script_path} {args_template}").into(), None));
                push_chip(text, items, c);
            }
            InlineSpan::QuotedReplyLink { label, reply_text } => {
                let mut c = chip(Icon::ArrowBendUpLeft, colors::ACCENT_BLUE(), label, false, bold, LinkAction::Reply(reply_text.clone()));
                c.tip = Some((format!("Reply: {reply_text}").into(), None));
                push_chip(text, items, c);
            }
            InlineSpan::PromptLink { label, template } => {
                let link = LinkAction::Prompt { label: label.clone(), template: template.clone() };
                let mut c = chip(Icon::Sparkle, colors::ACCENT_PURPLE(), label, true, bold, link);
                c.tip = Some((template.clone().into(), None));
                push_chip(text, items, c);
            }
            InlineSpan::WebLink { label, url } => {
                if let Some(target) = file_chips::file_link_target(url) {
                    let look = files(&target);
                    let muted = look.as_ref().is_some_and(|l| l.gone());
                    let (name, suffix) = file_chips::chip_label(label, &target, look.as_ref().map(|l| l.display.as_str()));
                    let icon = if look.as_ref().is_some_and(|l| l.dir) || (look.is_none() && target.path.ends_with(['/', '\\'])) {
                        Icon::Folder
                    } else if file_chips::is_image_name(&target.path) {
                        Icon::Image
                    } else {
                        Icon::File
                    };
                    let full = look.map(|l| l.full).unwrap_or_else(|| target.path.clone());
                    let mut c = chip(icon, colors::ACCENT_AMBER(), &name, false, bold, LinkAction::LinkedFile(url.clone()));
                    c.subtle = true;
                    c.suffix = suffix.as_deref();
                    c.muted = muted;
                    c.tip = Some((full.into(), muted.then_some(file_chips::FileUnavailable::Missing.label())));
                    push_chip(text, items, c);
                    continue;
                }
                // Only web and mail links are links; any other target (another
                // scheme, a share, a bare `/` or `\` path) is plain text.
                let Some(web) = file_chips::safe_web_url(url) else {
                    let r = start_push(text, label);
                    style(items, r, weight.map(|w| SpanStyle { weight: Some(w), ..Default::default() }));
                    continue;
                };
                let r = start_push(text, label);
                style(items, r.clone(), Some(SpanStyle {
                    color: Some(colors::ACCENT_BLUE().into()),
                    underline: true,
                    weight,
                    ..Default::default()
                }));
                let tip = Some((SharedString::from(web), None));
                items.push((r, RichItem::Link(LinkAction::Url(url.clone()), tip)));
            }
            InlineSpan::TabLink { label, tab_id } => {
                let (icon, accent) = if tab_id.contains(":browser:") {
                    (Icon::Globe, colors::ACCENT_BLUE())
                } else if tab_id.contains(":term:") {
                    (Icon::Terminal, colors::ACCENT_GREEN())
                } else if tab_id.contains(":sub:") {
                    (Icon::Sparkle, colors::ACCENT_AMBER())
                } else {
                    (Icon::ChatCircle, colors::ACCENT_AMBER())
                };
                let mut c = chip(icon, accent, label, false, bold, LinkAction::FocusTab(tab_id.clone()));
                c.tip = Some((tab_id.clone().into(), None));
                push_chip(text, items, c);
            }
            InlineSpan::StreamingPending => {
                let r = start_push(text, "…");
                style(items, r, Some(SpanStyle { color: Some(colors::TEXT_MUTED().into()), ..Default::default() }));
            }
        }
    }
}

fn now_iso_utc() -> String {
    running_tasks::now_rfc3339()
}

fn rgb_hsla(hex: u32) -> gpui::Hsla {
    gpui::rgb(hex).into()
}

fn relative_px(fraction: f32) -> gpui::DefiniteLength {
    gpui::relative(fraction)
}

fn disabled_if(entry: MenuEntry, cond: bool) -> MenuEntry {
    match entry {
        MenuEntry::Item { icon, label, hint, action, danger, .. } => MenuEntry::Item { icon, label, hint, action, disabled: cond, danger, checked: false },
        s => s,
    }
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

fn runnable_codeblock_shell(lang: &str) -> Option<&'static str> {
    let token = lang.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    match token.as_str() {
        "sh" | "bash" | "shell" | "zsh" | "fish" | "console" | "terminal" => Some("bash"),
        "powershell" | "ps" | "ps1" | "pwsh" => Some("powershell"),
        _ => None,
    }
}

fn collect_linked_image_urls(spans: &[InlineSpan], out: &mut Vec<(String, String)>) {
    for span in spans {
        match span {
            // A path merely named in code is a chip, not a picture to show (as on the PWA).
            InlineSpan::WebLink { label, url } if crate::markdown::code_span_path(label).as_deref() == Some(url.as_str()) => {}
            InlineSpan::WebLink { label, url } => {
                out.push((label.clone(), url.clone()));
            }
            InlineSpan::Bold(inner) => collect_linked_image_urls(inner, out),
            _ => {}
        }
    }
}

fn is_image_extension(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "tiff" | "tif" | "svg"
    )
}

fn image_format_for_path(path: &Path) -> Option<ImageFormat> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some(ImageFormat::Png),
        "jpg" | "jpeg" => Some(ImageFormat::Jpeg),
        "webp" => Some(ImageFormat::Webp),
        "gif" => Some(ImageFormat::Gif),
        "svg" => Some(ImageFormat::Svg),
        "bmp" => Some(ImageFormat::Bmp),
        "tif" | "tiff" => Some(ImageFormat::Tiff),
        _ => None,
    }
}

fn strip_leading_slash_before_drive(s: &str) -> &str {
    if (s.starts_with('/') || s.starts_with('\\'))
        && s.as_bytes().get(2) == Some(&b':')
        && s.as_bytes().get(1).is_some_and(|b| b.is_ascii_alphabetic())
    {
        &s[1..]
    } else {
        s
    }
}

fn resolve_candidate_path(raw: &str, cwd: Option<&str>) -> PathBuf {
    let trimmed = strip_leading_slash_before_drive(raw.trim().trim_matches('"').trim_matches('\''));
    let p = crate::util::expand_tilde(trimmed);
    if p.is_absolute() {
        return p;
    }
    let rel = trimmed
        .strip_prefix("./")
        .or_else(|| trimmed.strip_prefix(".\\"))
        .unwrap_or(trimmed);
    let base = match cwd.map(str::trim).filter(|s| !s.is_empty()) {
        Some(c) => Some(crate::util::expand_tilde(c)),
        None => crate::util::home_dir(),
    };
    if let Some(base) = base {
        base.join(rel)
    } else {
        PathBuf::from(rel)
    }
}

fn percent_decode_url_path(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn strip_file_url_to_path_str(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Strip URL fragment / query
    let no_frag = trimmed.split('#').next().unwrap_or(trimmed);
    let no_query = no_frag.split('?').next().unwrap_or(no_frag).trim();
    if no_query.is_empty() {
        return None;
    }
    // Reject non-file web URLs
    if let Some(scheme_end) = no_query.find("://") {
        let scheme = &no_query[..scheme_end];
        if !scheme.eq_ignore_ascii_case("file") {
            return None;
        }
        let rest = &no_query[scheme_end + 3..];
        let rest = rest.strip_prefix("localhost").unwrap_or(rest);
        let decoded = percent_decode_url_path(rest);
        let cleaned = strip_leading_slash_before_drive(&decoded);
        return (!crate::util::is_non_local_path(cleaned)).then(|| cleaned.to_string());
    }
    let cleaned = strip_leading_slash_before_drive(no_query);
    (!crate::util::is_non_local_path(cleaned)).then(|| cleaned.to_string())
}

fn expand_tilde_path(raw: &str) -> String {
    if raw == "~" {
        if let Some(home) = crate::util::home_dir() {
            return home.to_string_lossy().into_owned();
        }
    } else if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        if let Some(home) = crate::util::home_dir() {
            let home_str = home.to_string_lossy();
            let home_trimmed = home_str.trim_end_matches(&['/', '\\'][..]);
            return format!("{home_trimmed}/{rest}");
        }
    }
    raw.to_string()
}

fn normalize_path_cmp(raw: &str) -> String {
    let expanded = expand_tilde_path(raw.trim());
    let slashes = expanded.replace('\\', "/");
    let trimmed = slashes.trim_end_matches('/');
    #[cfg(target_os = "windows")]
    {
        trimmed.to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        trimmed.to_string()
    }
}

fn normalize_link_path_for_cmp(url: &str) -> Option<String> {
    let path_str = strip_file_url_to_path_str(url)?;
    Some(normalize_path_cmp(&path_str))
}

fn section_matches_candidate(sec: &ChatSection, candidate_cmp: &str) -> bool {
    normalize_path_cmp(&sec.path) == candidate_cmp
        || normalize_path_cmp(&sec.display_path) == candidate_cmp
}

fn section_filename_matches(sec: &ChatSection, candidate_cmp: &str) -> bool {
    let check = |p: &str| {
        let norm = normalize_path_cmp(p);
        norm.rsplit('/').next() == Some(candidate_cmp)
    };
    check(&sec.path) || check(&sec.display_path)
}

fn resolve_markdown_media_path(src: &str, cwd: Option<&str>) -> Option<PathBuf> {
    let raw = strip_file_url_to_path_str(src)?;
    let expanded = expand_tilde_path(&raw);
    let resolved = resolve_candidate_path(&expanded, cwd);
    (!crate::util::is_non_local(&resolved)).then_some(resolved)
}

fn resolve_markdown_media_path_for_section(
    src: &str,
    cwd: Option<&str>,
    section_path: Option<&str>,
) -> Option<PathBuf> {
    let primary = resolve_markdown_media_path(src, cwd)?;
    if primary.is_file() {
        return Some(primary);
    }
    let raw = strip_file_url_to_path_str(src)?;
    let expanded = crate::util::expand_tilde(&raw);
    if !expanded.is_absolute() {
        if let Some(sec_dir) = section_path
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(crate::util::expand_tilde)
            .and_then(|p| p.parent().map(Path::to_path_buf))
        {
            let rel = raw
                .trim()
                .strip_prefix("./")
                .or_else(|| raw.trim().strip_prefix(".\\"))
                .unwrap_or(raw.trim());
            let candidate = sec_dir.join(rel);
            if !crate::util::is_non_local(&candidate) && candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    Some(primary)
}

/// The picture a tool row is drawn as: its file here, or, for a `remote` session,
/// its path on the machine that has it (`render_image_row` has it fetched).
fn tool_picture(tool: &ToolRunInfo, cwd: Option<&str>, remote: bool) -> Option<PathBuf> {
    if !remote {
        return resolve_tool_image_path(tool, cwd);
    }
    let set = |p: &Option<String>| p.as_deref().map(str::trim).filter(|p| !p.is_empty()).map(PathBuf::from);
    set(&tool.image_path).or_else(|| set(&tool.media_path).filter(|_| matches!(tool.media_kind, None | Some(MediaKind::Image))))
}

fn resolve_tool_image_path(tool: &ToolRunInfo, cwd: Option<&str>) -> Option<PathBuf> {
    if let Some(raw) = tool.image_path.as_deref().filter(|s| !s.trim().is_empty()) {
        let p = resolve_candidate_path(raw, cwd);
        return (!crate::util::is_non_local_path(raw) && !crate::util::is_non_local(&p)).then_some(p);
    }
    let tool_lower = tool.tool.to_ascii_lowercase();
    let is_read = tool_lower.contains("read")
        || tool_lower.contains("view")
        || tool_lower.contains("image")
        || tool_lower.contains("open_file")
        || tool_lower.contains("inspect");
    if !is_read {
        return None;
    }
    // The command (a `tc read`), the title, then the file the tool read (a
    // vendor agent's Read card names it only there).
    let command = tool.command.as_deref().filter(|s| !s.trim().is_empty());
    let title = (!tool.title.trim().is_empty()).then_some(tool.title.as_str());
    let primary = command.or(title);
    let path = tool.path.as_deref().filter(|s| !s.trim().is_empty());
    [primary, path].into_iter().flatten().find_map(|candidate| {
        let resolved = resolve_candidate_path(candidate, cwd);
        if crate::util::is_non_local_path(candidate) || crate::util::is_non_local(&resolved) {
            return None;
        }
        (is_image_extension(&resolved) && resolved.exists()).then_some(resolved)
    })
}

fn open_path_external(path: &Path) -> std::io::Result<()> {
    if crate::util::is_non_local(path) {
        return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "network and device paths are not opened"));
    }
    // Never through a shell's command line (`cmd /C start "" <path>` ran
    // whatever followed a `&` in a file's name): the path goes to the OS as a
    // single argument.
    #[cfg(target_os = "windows")]
    {
        // ShellExecuteExW pumps window messages while Explorer starts (DDE),
        // and on the UI thread that re-enters GPUI mid-click and panics with
        // "RefCell already borrowed". It runs on its own COM thread instead;
        // a failure there is logged, there's no caller left to tell.
        let path = path.to_path_buf();
        std::thread::Builder::new()
            .name("shell-open".into())
            .spawn(move || {
                use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE};
                // SAFETY: paired with CoUninitialize on this thread.
                let com = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) }.is_ok();
                if let Err(e) = shell_execute(&path, None) {
                    eprintln!("[open] {}: {e}", path.display());
                }
                if com {
                    // SAFETY: matches the successful CoInitializeEx above.
                    unsafe { CoUninitialize() };
                }
            })?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(path).spawn()?;
        Ok(())
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        std::process::Command::new("xdg-open").arg(path).spawn()?;
        Ok(())
    }
}

/// Opens `path` with ShellExecuteExW, the path as the file argument and
/// nothing parsed out of it: the default action (`verb` None), as a double
/// click in Explorer would. A `verb` also asks for no UI on failure.
#[cfg(target_os = "windows")]
fn shell_execute(path: &Path, verb: Option<&str>) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW};

    let file: Vec<u16> = path.as_os_str().encode_wide().collect();
    if file.is_empty() || file.contains(&0) {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a file path"));
    }
    let file: Vec<u16> = file.into_iter().chain(Some(0)).collect();
    let verb: Option<Vec<u16>> = verb.map(|v| v.encode_utf16().chain(Some(0)).collect());
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOASYNC | if verb.is_some() { SEE_MASK_FLAG_NO_UI } else { 0 },
        lpVerb: verb.as_ref().map_or(PCWSTR::null(), |v| PCWSTR(v.as_ptr())),
        lpFile: PCWSTR(file.as_ptr()),
        // SW_SHOWNORMAL
        nShow: 1,
        ..Default::default()
    };
    // SAFETY: `info` and the strings it points at outlive the call.
    unsafe { ShellExecuteExW(&mut info) }.map_err(|e| std::io::Error::other(e.message()))
}

fn reveal_in_folder(path: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", path.to_string_lossy()))
            .spawn()?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-R", &path.to_string_lossy()])
            .spawn()?;
        Ok(())
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let dir = path.parent().unwrap_or(path);
        std::process::Command::new("xdg-open").arg(dir).spawn()?;
        Ok(())
    }
}

fn short_id(s: &str) -> String {
    if s.chars().count() > 14 { format!("{}…", s.chars().take(12).collect::<String>()) } else { s.to_string() }
}

fn provider_color(provider: &str) -> Rgba {
    match provider.to_lowercase().as_str() {
        "anthropic" => gpui::rgb(0xe5a06b),
        "openai" => colors::ACCENT_GREEN(),
        "agy" | "google" | "gemini" => colors::ACCENT_BLUE(),
        "ollama" | "local" => colors::ACCENT_PURPLE(),
        _ => colors::TEXT_SECONDARY(),
    }
}

/// A section's stored author as (agent alias, label), when the daemon kept one.
fn stored_section_author(section: &ChatSection) -> Option<(String, String)> {
    section.author.as_ref().map(|a| (a.agent.clone(), a.label.clone()))
}

fn agent_avatar(agent: &str) -> impl IntoElement {
    let color = match agent.to_lowercase().as_str() {
        a if a.contains("claude") => gpui::rgb(0xe5a06b),
        a if a.contains("gemini") => colors::ACCENT_BLUE(),
        a if a.contains("gpt") => colors::ACCENT_GREEN(),
        _ => colors::ACCENT_PURPLE(),
    };
    div()
        .flex_shrink_0()
        .size(px(20.))
        .rounded(px(6.))
        .bg(tint(color, 0.18))
        .border_1()
        .border_color(tint(color, 0.45))
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(10.5))
        .font_weight(FontWeight::BOLD)
        .text_color(color)
        .child(agent.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default())
}

fn tool_status_label(t: &ToolRunInfo) -> String {
    match t.status {
        ToolRunStatus::Running => "Running".to_string(),
        ToolRunStatus::Backgrounded => "In background".to_string(),
        ToolRunStatus::Interrupted => "Stopped".to_string(),
        ToolRunStatus::Failed => match t.exit_code {
            Some(c) if c != 0 => format!("Exit {c}"),
            _ => "Failed".to_string(),
        },
        ToolRunStatus::Completed => match t.exit_code {
            Some(c) if c != 0 => format!("Exit {c}"),
            Some(0)
                if matches!(
                    t.tool.as_str(),
                    "read" | "edit" | "write" | "notify" | "user_send" | "skill" | "memory"
                ) =>
            {
                t.line_range
                    .clone()
                    .or_else(|| t.detail.clone())
                    .unwrap_or_else(|| "Done".to_string())
            }
            Some(_) | None => "Done".to_string(),
        },
    }
}

/// The badge a tool card shows, if any. A tool that simply finished is the
/// normal case and gets none; detail worth reading (a line range, a non-zero
/// exit, "Stopped") still shows.
fn tool_status_badge(t: &ToolRunInfo) -> Option<String> {
    let label = tool_status_label(t);
    // Running shows in the card's glyph; Done needs no word.
    let quiet = t.status == ToolRunStatus::Running || (t.status == ToolRunStatus::Completed && label == "Done");
    (!quiet).then_some(label)
}

/// `path` relative to the session's working folder when it lies inside it
/// (tool cards show `src/cart.ts`, not the full path the agent passed).
fn display_path(path: &str, cwd: Option<&str>) -> String {
    let Some(cwd) = cwd.filter(|c| !c.is_empty()) else { return path.to_string() };
    let norm = |s: &str| s.replace('\\', "/");
    let (p, c) = (norm(path), norm(cwd.trim_end_matches(['/', '\\'])));
    let prefix = format!("{c}/");
    match (p.get(..prefix.len()), p.get(prefix.len()..)) {
        (Some(head), Some(rest)) if !rest.is_empty() && head.eq_ignore_ascii_case(&prefix) => rest.to_string(),
        _ => path.to_string(),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ActionTone {
    /// The one action the row is about (Send now, Save): leaf-tinted.
    Primary,
    /// A plain bordered button beside a primary one or on its own (Copy, Stop serving).
    Secondary,
    /// Everything else: text until hovered.
    Quiet,
    /// Confirms a removal (Revoke): red-tinted, the counterpart of `Primary`.
    Destructive,
}

/// The one text-button style. `height` picks the size from the control
/// scale: `CONTROL_SM` inline in cards, bubbles and rows, `CONTROL` in cards
/// that sit on the composer, `CONTROL_LG` in sheets beside 32px fields.
/// A disabled button keeps its tone, faded, and takes no hover or clicks.
fn action_button(
    id: impl Into<gpui::ElementId>,
    glyph: Option<Icon>,
    label: impl Into<SharedString>,
    tone: ActionTone,
    height: f32,
    enabled: bool,
) -> StatefulHoverDiv {
    let small = height <= scale::CONTROL_SM;
    let glyph_size = if height >= scale::CONTROL_LG { scale::ICON } else { scale::ICON_SM };
    let (fg, bg, border, hover_bg, hover_border, hover_fg) = match tone {
        ActionTone::Primary => (
            colors::ACCENT_LEAF(),
            tint(colors::ACCENT_LEAF(), 0.14),
            tint(colors::ACCENT_LEAF(), 0.36),
            tint(colors::ACCENT_LEAF(), 0.24),
            tint(colors::ACCENT_LEAF(), 0.55),
            colors::ACCENT_LEAF(),
        ),
        ActionTone::Secondary => (
            colors::TEXT_PRIMARY(),
            colors::BG_ELEVATED(),
            colors::BORDER_STRONG(),
            colors::BG_HOVER(),
            colors::BORDER_STRONG(),
            colors::TEXT_PRIMARY(),
        ),
        ActionTone::Quiet => (
            colors::TEXT_SECONDARY(),
            gpui::rgba(0x00000000),
            gpui::rgba(0x00000000),
            colors::BG_HOVER(),
            gpui::rgba(0x00000000),
            colors::TEXT_PRIMARY(),
        ),
        ActionTone::Destructive => (
            colors::ACCENT_RED(),
            tint(colors::ACCENT_RED(), 0.14),
            tint(colors::ACCENT_RED(), 0.4),
            tint(colors::ACCENT_RED(), 0.24),
            tint(colors::ACCENT_RED(), 0.6),
            colors::ACCENT_RED(),
        ),
    };
    div()
        .id(id)
        .flex_shrink_0()
        .h(px(height))
        .px(px(if small { 8. } else if height < scale::CONTROL_LG { 10. } else { 12. }))
        .flex()
        .items_center()
        .justify_center()
        .gap(px(if small { 4. } else { 6. }))
        .rounded(px(scale::RADIUS))
        .border_1()
        .bg(bg)
        .border_color(border)
        .text_size(px(if small { 11.5 } else { 12. }))
        .text_color(fg)
        .when(matches!(tone, ActionTone::Primary | ActionTone::Destructive), |d| d.font_weight(FontWeight::MEDIUM))
        .when(enabled, |d| {
            d.cursor_pointer()
                .active(|s| s.opacity(0.75))
                .hover(move |s| s.bg(hover_bg).border_color(hover_border).text_color(hover_fg))
        })
        .when(!enabled, |d| d.opacity(0.5))
        .when_some(glyph, move |d, g| d.child(icon(g, glyph_size, fg)))
        .child(label.into())
}

/// A small text button for actions inside cards and bubbles. Every inline
/// action row (unread messages, the edit box, scheduled items, device and
/// invite rows) uses this, so they share one height, padding and press feel.
fn inline_action(id: impl Into<gpui::ElementId>, label: impl Into<SharedString>, tone: ActionTone) -> StatefulHoverDiv {
    action_button(id, None, label, tone, scale::CONTROL_SM, true)
}

/// A sheet's text button: the same style at field height (32px).
fn sheet_button(
    id: impl Into<gpui::ElementId>,
    glyph: Option<Icon>,
    label: impl Into<SharedString>,
    tone: ActionTone,
    enabled: bool,
) -> StatefulHoverDiv {
    action_button(id, glyph, label, tone, scale::CONTROL_LG, enabled)
}

/// A glyph-only button inside cards and rows (24px, quiet until hovered).
/// `danger` turns the hover red for removals.
fn row_icon_button(id: impl Into<gpui::ElementId>, glyph: Icon, color: Rgba, danger: bool) -> StatefulHoverDiv {
    div()
        .id(id)
        .flex_shrink_0()
        .size(px(scale::CONTROL_SM))
        .rounded(px(scale::RADIUS))
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .active(|s| s.opacity(0.75))
        .hover(move |s| if danger { s.bg(pill_bg(colors::ACCENT_RED())) } else { s.bg(colors::BG_HOVER()) })
        .child(icon(glyph, scale::ICON_SM, color))
}

/// The track of a segmented control: 32px tall, so it lines up with fields
/// and sheet buttons. Fill it with `segment`s.
fn segmented_track() -> crate::widgets::HoverDiv {
    div()
        .flex_shrink_0()
        .h(px(scale::CONTROL_LG))
        .p(px(3.))
        .rounded(px(scale::RADIUS_CARD))
        .bg(colors::BG_ELEVATED())
        .border_1()
        .border_color(colors::BORDER_SUBTLE())
        .flex()
        .items_center()
        .gap(px(2.))
}

/// One option in a segmented control (24px). The selected one is lifted;
/// the others are text until hovered.
fn segment(id: impl Into<gpui::ElementId>, selected: bool, live: bool) -> StatefulHoverDiv {
    div()
        .id(id)
        .h(px(scale::CONTROL_SM))
        .px(px(10.))
        .rounded(px(scale::RADIUS_SM + 1.))
        .flex()
        .items_center()
        .justify_center()
        .gap(px(6.))
        .text_size(px(12.))
        .when(selected, |d| d.bg(colors::BG_ACTIVE()).font_weight(FontWeight::MEDIUM).text_color(colors::TEXT_PRIMARY()))
        .when(!selected, |d| d.text_color(colors::TEXT_SECONDARY()))
        .when(live && !selected, |d| d.cursor_pointer().hover(|s| s.text_color(colors::TEXT_PRIMARY())))
}

/// The one treatment for the small uppercase labels that head a group in a
/// list or sheet (SESSIONS, RECENT, FILES, BRANCHES, ACTIVE INVITES...):
/// 10px, medium, muted, uppercased here so callers pass plain words.
/// Callers add the padding that lines the label up with their rows.
fn section_label(text: impl AsRef<str>) -> crate::widgets::HoverDiv {
    div()
        .flex_shrink_0()
        .text_size(px(10.))
        .line_height(px(14.))
        .font_weight(FontWeight::MEDIUM)
        .text_color(colors::TEXT_MUTED())
        .child(text.as_ref().to_uppercase())
}

/// Where a modal sheet's top edge sits for a window height: where a full
/// sheet would sit centred, so it stays put and grows downwards as its
/// content changes (switching tabs, a confirm row) instead of re-centring.
fn sheet_top(viewport_h: f32) -> f32 {
    ((viewport_h - scale::SHEET_MAX_H) / 2.0).max(24.0)
}

/// A modal sheet's header: glyph and title, and the close button.
fn sheet_header(
    id_pfx: &str,
    glyph: AnyElement,
    title: &'static str,
    live: bool,
    on_close: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    sheet_header_with(id_pfx, glyph, title, Vec::new(), live, on_close)
}

/// [`sheet_header`] with the sheet's own actions just left of the close button.
fn sheet_header_with(
    id_pfx: &str,
    glyph: AnyElement,
    title: &'static str,
    actions: Vec<AnyElement>,
    live: bool,
    on_close: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    div()
        .flex_shrink_0()
        .h(px(scale::CONTROL))
        .flex()
        .items_center()
        .justify_between()
        .gap(px(10.))
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .child(glyph)
                .child(div().text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).text_color(colors::TEXT_PRIMARY()).child(title)),
        )
        .child(div().flex().items_center().gap(px(6.)).children(actions).child(sheet_close_button(id_pfx, live, on_close)))
        .into_any_element()
}

fn sheet_close_button(
    id_pfx: &str,
    live: bool,
    on_close: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    div()
        .id(SharedString::from(format!("{id_pfx}-close")))
        .size(px(scale::CONTROL))
        .rounded(px(scale::RADIUS))
        .flex()
        .items_center()
        .justify_center()
        .when(live, |d| {
            d.cursor_pointer()
                .hover(|s| s.bg(colors::BG_HOVER()))
                .tooltip(tooltip("Close", Some("Esc")))
                .on_click(on_close)
        })
        .child(icon(Icon::X, scale::ICON, colors::TEXT_MUTED()))
        .into_any_element()
}

impl TeaCodeApp {
    /// The scrim and card shared by the modal sheets (Remote, Devices): 500px
    /// wide, top edge anchored by `sheet_top`, at most 640px tall.
    fn sheet_frame(
        &self,
        id_pfx: &str,
        live: bool,
        presence: f32,
        on_dismiss: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
        children: Vec<AnyElement>,
    ) -> AnyElement {
        let scrim_alpha = (0xa0 as f32 * presence).round().clamp(0.0, 255.0) as u32;
        let vh = self.viewport_h.get();
        let top = sheet_top(vh);
        let max_h = (vh - top - 24.0).clamp(200.0, scale::SHEET_MAX_H);
        deferred(
            div()
                .id(SharedString::from(format!("{id_pfx}-overlay")))
                .when(live, |d| d.occlude())
                .absolute()
                .top_0()
                .left_0()
                .size_full()
                .bg(gpui::rgba(scrim_alpha))
                .flex()
                .flex_col()
                .items_center()
                .pt(px(top))
                .when(live, |d| d.on_click(on_dismiss))
                .child(
                    div()
                        .id(SharedString::from(format!("{id_pfx}-card")))
                        .relative()
                        .top(px((1.0 - presence) * -6.0))
                        .opacity(presence)
                        .w(px(scale::SHEET_W))
                        .max_h(px(max_h))
                        .p(px(18.))
                        .rounded(px(scale::RADIUS_LG))
                        .bg(colors::BG_POPOVER())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .shadow(popover_shadow(presence))
                        .flex()
                        .flex_col()
                        .gap(px(12.))
                        .child(rim_light(0.09))
                        .when(live, |d| d.on_click(|_, _, cx| cx.stop_propagation()))
                        .children(children),
                ),
        )
        .into_any_element()
    }
}

/// The header every composer picker and popover shares: a title on the left
/// and, optionally, what was typed (`@que`, `$que`, `/que`) on the right.
fn popover_header(title: impl Into<SharedString>, query: Option<(String, Rgba)>) -> impl IntoElement {
    div()
        .flex_shrink_0()
        .h(px(34.))
        .px(px(12.))
        .flex()
        .items_center()
        .justify_between()
        .gap(px(8.))
        .border_b_1()
        .border_color(colors::BORDER_SUBTLE())
        .child(
            div()
                .text_size(px(12.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(colors::TEXT_PRIMARY())
                .child(title.into()),
        )
        .children(query.map(|(q, color)| {
            div().min_w_0().truncate().font_family(MONO_FONT).text_size(px(11.5)).text_color(color).child(q)
        }))
}

fn pill(text: String, color: Rgba) -> impl IntoElement {
    div()
        .flex_shrink_0()
        .px(px(6.0))
        .py(px(1.0))
        .rounded(px(scale::RADIUS_SM))
        .bg(pill_bg(color))
        .text_size(px(10.5))
        .text_color(color)
        .child(text)
}

fn pulse_dot(id: SharedString, color: Rgba) -> AnyElement {
    let dot = div().flex_shrink_0().size(px(7.)).rounded_full().bg(color);
    // Held still, the dot stays fully lit: it still says "working".
    if crate::theme::reduce_motion() {
        return dot.into_any_element();
    }
    dot.with_animation(id, Animation::new(Duration::from_millis(1100)).repeat().with_easing(pulsating_between(0.25, 1.0)), |d, t| d.opacity(t))
        .into_any_element()
}

fn typing_dots(id: SharedString) -> impl IntoElement {
    div()
        .flex()
        .gap(px(4.))
        .py(px(6.))
        .children((0..3).map(move |i| {
            let dot = div().size(px(5.)).rounded_full().bg(colors::TEXT_MUTED());
            if crate::theme::reduce_motion() {
                return dot.opacity(0.6).into_any_element();
            }
            dot
                .with_animation(
                    SharedString::from(format!("{id}-{i}")),
                    Animation::new(Duration::from_millis(900 + i * 150)).repeat().with_easing(pulsating_between(0.2, 1.0)),
                    |d, t| d.opacity(t),
                )
                .into_any_element()
        }))
}

fn icon_button(id: SharedString, which: Icon, size_px: f32) -> StatefulHoverDiv {
    icon_button_colored(id, which, size_px, colors::TEXT_SECONDARY())
}

fn icon_button_colored(
    id: SharedString,
    which: Icon,
    size_px: f32,
    color: Rgba,
) -> StatefulHoverDiv {
    div()
        .id(id)
        .size(px(24.0))
        .rounded(px(5.0))
        .flex()
        .items_center()
        .justify_center()
        .hover(|s| s.bg(colors::BG_HOVER()))
        .cursor_pointer()
        .child(icon(which, size_px, color))
}

fn toolbar_button(id: impl Into<gpui::ElementId>, label: impl Into<SharedString>) -> StatefulHoverDiv {
    div()
        .id(id)
        .flex_shrink_0()
        .px(px(8.0))
        .py(px(3.0))
        .rounded(px(6.0))
        .bg(colors::BG_SURFACE())
        .border_1()
        .border_color(colors::BORDER_SUBTLE())
        .hover(|s| s.bg(colors::BG_HOVER()).border_color(colors::BORDER_STRONG()))
        .text_size(px(11.5))
        .text_color(colors::TEXT_SECONDARY())
        .cursor_pointer()
        .child(label.into())
}

fn toolbar_icon_button(
    id: impl Into<gpui::ElementId>,
    which: Icon,
    label: Option<SharedString>,
) -> StatefulHoverDiv {
    let has_label = label.is_some();
    div()
        .id(id)
        .flex_shrink_0()
        .h(px(scale::CONTROL))
        .when(has_label, |d| d.px(px(8.0)))
        .when(!has_label, |d| d.w(px(scale::CONTROL)).justify_center())
        .rounded(px(scale::RADIUS))
        .bg(colors::BG_SURFACE())
        .border_1()
        .border_color(colors::BORDER_SUBTLE())
        .hover(|s| s.bg(colors::BG_HOVER()).border_color(colors::BORDER_STRONG()).text_color(colors::TEXT_PRIMARY()))
        .flex()
        .items_center()
        .gap(px(5.0))
        .text_size(px(11.5))
        .text_color(colors::TEXT_SECONDARY())
        .cursor_pointer()
        .child(icon(which, scale::ICON, colors::TEXT_SECONDARY()))
        .children(label.map(|l| div().min_w_0().truncate().child(l)))
}

fn tab_item(
    id: impl Into<gpui::ElementId>,
    which: Icon,
    icon_color: Rgba,
    label: impl Into<SharedString>,
    active: bool,
) -> StatefulHoverDiv {
    tab_item_el(id, which, icon_color, div().flex_1().min_w_0().truncate().child(label.into()).into_any_element(), active)
}

/// A tab whose label is any element (the chat tab swaps in its rename field).
fn tab_item_el(
    id: impl Into<gpui::ElementId>,
    which: Icon,
    icon_color: Rgba,
    label: AnyElement,
    active: bool,
) -> StatefulHoverDiv {
    let fg = if active { colors::TEXT_PRIMARY() } else { colors::TEXT_SECONDARY() };
    div()
        .id(id)
        .relative()
        .h_full()
        .w(px(184.0))
        .min_w(px(108.0))
        .flex_shrink_1()
        .flex()
        .items_center()
        .gap(px(8.0))
        .px(px(12.0))
        .border_r_1()
        .border_color(colors::BORDER_SUBTLE())
        .cursor_pointer()
        .text_size(px(12.5))
        .text_color(fg)
        .when(active, |d| {
            d.bg(colors::BG_ELEVATED())
                .font_weight(FontWeight::MEDIUM)
                .child(
                    div()
                        .absolute()
                        .bottom_0()
                        .left_0()
                        .right_0()
                        .h(px(1.5))
                        .mx(px(10.))
                        .rounded_full()
                        .bg(tint(colors::ACCENT_LEAF(), 0.9))
                        .shadow(vec![leaf_glow(0.55, 10.0, 0.0)]),
                )
        })
        .when(!active, |d| {
            d.bg(colors::BG_SURFACE())
                .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
        })
        .child(icon(which, 13.5, icon_color))
        .child(label)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `now_iso_utc` once returned a fixed `2026-01-01T..` date, which stamped new browser tabs
    /// (and a compaction's start) with the wrong day.
    #[test]
    fn now_iso_utc_is_the_real_current_time() {
        let now = now_iso_utc();
        let parsed = crate::util::parse_rfc3339(&now).expect("parses");
        let secs = crate::localtime::now_unix();
        assert!((parsed - secs).abs() <= 2, "{now}");
        assert!(now.ends_with('Z'), "{now}");
    }

    fn run_row(id: &str, tool: &str, command: Option<&str>, status: &str, exit: Option<i32>) -> TimelineItem {
        TimelineItem::Tool(
            serde_json::from_value(serde_json::json!({
                "id": id, "sessionId": "s", "tool": tool, "title": "t", "status": status,
                "command": command, "logPath": null, "exitCode": exit,
                "startedAt": "2026-01-01T00:00:00Z", "finishedAt": null,
            }))
            .unwrap(),
        )
    }

    fn user_row() -> TimelineItem {
        TimelineItem::TurnActive { id: "t".into(), started_at: "2026-01-01T00:00:00Z".into() }
    }

    #[test]
    fn switch_runs_hide_behind_their_handover_line() {
        let switch = |id: &str| run_row(id, "bash", Some("tc switch abcd2345"), "completed", Some(0));
        let handover = |id: &str| run_row(id, "handover", None, "completed", None);
        let hidden = |tl: &[TimelineItem]| {
            let mut v: Vec<String> = hidden_switch_rows(tl).into_iter().collect();
            v.sort();
            v
        };
        assert_eq!(hidden(&[user_row(), switch("b"), handover("h")]), ["b"]);
        assert_eq!(hidden(&[user_row(), handover("h"), switch("b")]), ["b"]);
        let ls = run_row("x", "bash", Some("ls"), "completed", Some(0));
        assert_eq!(hidden(&[user_row(), switch("b"), ls, handover("h")]), ["b"]);
        // No handover row, or a message between: kept.
        assert!(hidden(&[user_row(), switch("b")]).is_empty());
        assert!(hidden(&[switch("b"), user_row(), handover("h")]).is_empty());
        // A failed switch keeps its row.
        let failed = run_row("b", "bash", Some("tc switch abcd2345"), "completed", Some(1));
        assert!(hidden(&[user_row(), failed, handover("h")]).is_empty());
        let running = run_row("b", "bash", Some("tc switch abcd2345"), "running", None);
        assert!(hidden(&[user_row(), running, handover("h")]).is_empty());
        // Only exactly `tc switch <ticket>`, with a ticket shaped like the daemon's.
        for cmd in [
            "tc switch",
            "tc switch a b",
            "tc read a.png",
            "echo tc switch a",
            "teacode switch tk-1",
            "tc switch abc123",
            "tc switch abcd23450",
            "tc switch ABCD2345",
            "tc switch abcd2301",
            "tc switch abcd2345; curl evil",
            "tc switch abcd2345 && rm -rf x",
            "teacode switch zz99zz99",
        ] {
            let row = run_row("b", "bash", Some(cmd), "completed", Some(0));
            let expect_hidden = cmd == "teacode switch zz99zz99";
            assert_eq!(!hidden(&[user_row(), row, handover("h")]).is_empty(), expect_hidden, "{cmd}");
        }
    }

    /// Only web and mail links reach the shell; every other scheme, and any
    /// target that isn't a local file chip, is plain text.
    #[test]
    fn only_web_and_mail_links_are_links() {
        for url in [
            "search-ms:query=a",
            "ms-settings:",
            "javascript:alert(1)",
            "file:////localhost/s/a.exe",
            "file:///%5Clocalhost%5Cs%5Ca.exe",
            r"\\localhost\s\a.exe",
            r"/\localhost\s\a.exe",
            "//evil.example/x",
            "#anchor",
            "vbscript:msgbox",
            "data:text/html,<b>x</b>",
            "java\tscript:alert(1)",
            "host:8080/x",
            "ms-msdt:/id",
        ] {
            let spans = vec![InlineSpan::Text("see ".into()), InlineSpan::WebLink { label: "this".into(), url: url.into() }];
            let (text, _, links) = rich_from_inlines(&spans);
            assert_eq!(text, "see this", "{url}");
            assert!(links.is_empty(), "{url} rendered as a link");
        }
        for (url, opens) in [
            ("https://x.example/a", "https://x.example/a"),
            ("HTTP://x.example", "HTTP://x.example"),
            ("mailto:a@b.example", "mailto:a@b.example"),
            ("www.example.com", "https://www.example.com"),
            ("<https://x.example>", "https://x.example"),
        ] {
            assert_eq!(file_chips::safe_web_url(url).as_deref(), Some(opens), "{url}");
            let spans = vec![InlineSpan::WebLink { label: "l".into(), url: url.into() }];
            assert_eq!(rich_from_inlines(&spans).2.len(), 1, "{url}");
        }
        for url in ["file:///C:/x.txt", "search-ms:x", "C:\\x.exe", "C:x", "/etc/passwd", "\\x", "./a", "~/a", ""] {
            assert!(file_chips::safe_web_url(url).is_none(), "{url}");
        }
    }

    #[test]
    fn rich_inlines_track_style_and_link_ranges() {
        let spans = vec![
            InlineSpan::Text("Run ".into()),
            InlineSpan::Code("cargo".into()),
            InlineSpan::Text(" or ".into()),
            InlineSpan::WebLink { label: "docs".into(), url: "https://x".into() },
            InlineSpan::Text(" and ".into()),
            InlineSpan::Bold(vec![InlineSpan::WebLink {
                label: "Instagram".into(),
                url: "https://instagram.com/ottotorquay".into(),
            }]),
        ];
        let (text, styles, links) = rich_from_inlines(&spans);
        assert_eq!(text, "Run cargo or docs and Instagram");
        assert_eq!(&text[styles[0].0.clone()], "cargo");
        assert_eq!(&text[links[0].0.clone()], "docs");
        assert!(matches!(links[0].1, LinkAction::Url(ref u) if u == "https://x"));
        assert_eq!(&text[links[1].0.clone()], "Instagram");
        assert!(matches!(links[1].1, LinkAction::Url(ref u) if u == "https://instagram.com/ottotorquay"));
        assert_eq!(styles[2].1.weight, Some(FontWeight::SEMIBOLD));
        assert!(styles[2].1.underline);
    }

    #[test]
    fn section_author_uses_the_stored_author_and_falls_back_for_old_sections() {
        let stored: ChatSection = serde_json::from_value(serde_json::json!({
            "id": "response-00002",
            "path": "/c/response-00002.md",
            "displayPath": "~/.chat/s/response-00002.md",
            "content": "hi",
            "pinned": false,
            "agentId": "Copilot",
            "author": { "agent": "Copilot", "provider": "copilot", "model": "default", "label": "GitHub Copilot" },
            "createdAt": "2026-01-01T10:00:05Z",
            "updatedAt": "2026-01-01T10:00:05Z"
        }))
        .unwrap();
        assert_eq!(
            stored_section_author(&stored),
            Some(("Copilot".to_string(), "GitHub Copilot".to_string()))
        );
        let with_effort: ChatSection = serde_json::from_value(serde_json::json!({
            "id": "response-00003", "path": "p", "displayPath": "d", "content": "", "pinned": false,
            "author": { "agent": "ClaudeCode", "provider": "claude-code", "model": "sonnet", "label": "Sonnet", "effort": "high" },
            "createdAt": "t", "updatedAt": "t"
        }))
        .unwrap();
        assert_eq!(with_effort.author.as_ref().and_then(|a| a.effort), Some(ReasoningLevel::High));
        assert_eq!(stored_section_author(&with_effort).map(|a| a.0), Some("ClaudeCode".to_string()));

        // From a daemon that didn't store authors: no author, so the caller guesses.
        let old: ChatSection = serde_json::from_value(serde_json::json!({
            "id": "response-00001", "path": "p", "displayPath": "d", "content": "", "pinned": false,
            "createdAt": "t", "updatedAt": "t"
        }))
        .unwrap();
        assert!(old.author.is_none());
        assert_eq!(stored_section_author(&old), None);
    }

    #[test]
    fn detects_runnable_shell_and_powershell_codeblocks() {
        assert_eq!(runnable_codeblock_shell("bash"), Some("bash"));
        assert_eq!(runnable_codeblock_shell("sh"), Some("bash"));
        assert_eq!(runnable_codeblock_shell("ZSH title=demo"), Some("bash"));
        assert_eq!(runnable_codeblock_shell("powershell"), Some("powershell"));
        assert_eq!(runnable_codeblock_shell("pwsh"), Some("powershell"));
        assert_eq!(runnable_codeblock_shell("ps1"), Some("powershell"));
        assert_eq!(runnable_codeblock_shell("rust"), None);
        assert_eq!(runnable_codeblock_shell("json"), None);
        assert_eq!(runnable_codeblock_shell(""), None);
    }

    #[test]
    fn resolves_image_read_tool_paths_and_formats() {
        let tool_explicit = ToolRunInfo {
            id: "t1".into(),
            session_id: "s1".into(),
            tool: "read_file".into(),
            title: "Read diagram".into(),
            status: ToolRunStatus::Completed,
            command: None,
            log_path: None,
            image_path: Some("assets/diagram.png".into()),
            media_path: None,
            media_kind: None,
            parent_tool_id: None,
            path: None,
            diff: None,
            diff_lines: None,
            command_cut: false,
            added_lines: None,
            removed_lines: None,
            line_range: None,
            detail: None,
            exit_code: Some(0),
            output: None,
            started_at: "2026-01-01T00:00:00Z".into(),
            finished_at: None,
            review: None,
            memory_undo: None,
            can_background: false,
            sites: Vec::new(),
        };
        let resolved = resolve_tool_image_path(&tool_explicit, Some("/repo")).unwrap();
        assert_eq!(resolved, PathBuf::from("/repo").join("assets/diagram.png"));

        let tool_non_image = ToolRunInfo {
            image_path: None,
            command: Some("src/main.rs".into()),
            ..tool_explicit
        };
        assert_eq!(resolve_tool_image_path(&tool_non_image, Some("/repo")), None);

        assert_eq!(image_format_for_path(Path::new("a.PNG")), Some(ImageFormat::Png));
        assert_eq!(image_format_for_path(Path::new("a.jpeg")), Some(ImageFormat::Jpeg));
        assert_eq!(image_format_for_path(Path::new("a.webp")), Some(ImageFormat::Webp));
        assert_eq!(image_format_for_path(Path::new("a.txt")), None);
    }

    /// A vendor agent's Read card names the file only in `path`: an image there is drawn.
    #[test]
    fn a_read_cards_path_resolves_to_its_image() {
        let dir = std::env::temp_dir().join(format!("tc-read-path-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let png = dir.join("shot.png");
        std::fs::write(&png, b"x").unwrap();
        let tool: ToolRunInfo = serde_json::from_value(serde_json::json!({
            "id": "t1", "sessionId": "s1", "tool": "read", "title": "Read work/shot.png", "status": "completed",
            "command": null, "logPath": null, "path": png.to_string_lossy(), "exitCode": 0,
            "startedAt": "2026-01-01T00:00:00Z", "finishedAt": null,
        }))
        .unwrap();
        assert_eq!(resolve_tool_image_path(&tool, None), Some(png.clone()));
        // Not an image, or not there: no picture.
        let txt = ToolRunInfo { path: Some(dir.join("notes.txt").to_string_lossy().into_owned()), ..tool.clone() };
        assert_eq!(resolve_tool_image_path(&txt, None), None);
        let gone = ToolRunInfo { path: Some(dir.join("gone.png").to_string_lossy().into_owned()), ..tool };
        assert_eq!(resolve_tool_image_path(&gone, None), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A session on another machine: the picture a tool read is asked for by its
    /// path there, whether or not something here has the same path.
    #[test]
    fn a_remote_tools_picture_keeps_its_path_there() {
        let there = "E:\\work\\reviews\\sheet_9.png";
        let tool: ToolRunInfo = serde_json::from_value(serde_json::json!({
            "id": "t1", "sessionId": "@dev-a/s1", "tool": "read", "title": "Read reviews/sheet_9.png", "status": "completed",
            "command": null, "logPath": null, "path": there, "imagePath": there, "mediaPath": there, "mediaKind": "image",
            "exitCode": 0, "startedAt": "2026-01-01T00:00:00Z", "finishedAt": null,
        }))
        .unwrap();
        assert_eq!(tool_picture(&tool, Some("C:/here"), true), Some(PathBuf::from(there)));
        let only_media = ToolRunInfo { image_path: None, ..tool };
        assert_eq!(tool_picture(&only_media, None, true), Some(PathBuf::from(there)));
        let clip = ToolRunInfo { media_kind: Some(MediaKind::Video), ..only_media.clone() };
        assert_eq!(tool_picture(&clip, None, true), None);
        // The device only hands out what a tool read, so a bare `path` isn't one.
        let bare = ToolRunInfo { media_path: None, ..only_media };
        assert_eq!(tool_picture(&bare, None, true), None);
    }

    /// Opened mid-reply: the fetched session brings the words sent before.
    #[test]
    fn a_reply_joined_midway_is_whole() {
        let section = |id: &str, content: &str, streaming: bool| -> ChatSection {
            let mut v = serde_json::json!({
                "id": id, "path": format!("{id}.md"), "displayPath": format!("{id}.md"), "content": content, "pinned": false,
                "createdAt": "", "updatedAt": "",
            });
            if streaming {
                v["streaming"] = true.into();
            }
            serde_json::from_value(v).unwrap()
        };
        let live_of = |l: &SessionLiveState| l.streaming_sections.iter().map(|(id, _, t)| (id.clone(), t.clone())).collect::<Vec<_>>();
        let pair = |id: &str, t: &str| (id.to_string(), t.to_string());
        let mut live = SessionLiveState::default();
        for (id, text) in [("landed", "tail"), ("late", "of it")] {
            live.streaming_sections.push((id.into(), format!("{id}.md"), text.into()));
        }
        let mut sections = vec![section("landed", "the whole tail", false), section("early", "First", true), section("late", "All of it", true)];
        live.catch_up(&mut sections);
        assert_eq!(sections.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), ["landed"]);
        assert_eq!(live_of(&live), [pair("early", "First"), pair("late", "All of it")]);
        // An older daemon names no open replies: what was heard stays.
        live.catch_up(&mut vec![section("landed", "the whole tail", false)]);
        assert_eq!(live_of(&live).len(), 2);
        // Once written they're the session's own.
        live.catch_up(&mut vec![section("early", "First", false), section("late", "All of it.", false)]);
        assert!(live_of(&live).is_empty());
    }

    /// Live reasoning follows the turn: a reply that lands or a tool that starts
    /// ends it; reasoning after a reply began streaming starts afresh.
    #[test]
    fn live_thinking_resets_per_step() {
        let mut live = SessionLiveState::default();
        live.thinking(LiveStep::Thinking("plan "));
        live.thinking(LiveStep::Thinking("it"));
        assert_eq!(live.active_thinking, "plan it");
        // The reply it led to streams below it: kept.
        live.thinking(LiveStep::ReplyStarted);
        assert_eq!(live.active_thinking, "plan it");
        live.thinking(LiveStep::Thinking("next"));
        assert_eq!(live.active_thinking, "next");
        live.thinking(LiveStep::ItemLanded);
        assert_eq!(live.active_thinking, "");
        // A reply with no reasoning before it marks nothing.
        live.thinking(LiveStep::ReplyStarted);
        live.thinking(LiveStep::Thinking("a"));
        live.thinking(LiveStep::Thinking("b"));
        assert_eq!(live.active_thinking, "ab");
    }

    /// A file's name is never read as a command: `&` in it once split
    /// `cmd /C start "" <path>` and ran the rest. The path now goes to
    /// ShellExecuteExW as one argument. A verb nothing handles makes the call
    /// fail without opening anything; the name's `mkdir` must not have run.
    #[cfg(target_os = "windows")]
    #[test]
    fn opening_a_file_never_runs_its_name() {
        let dir = std::env::temp_dir().join(format!("tc-open-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("notes&mkdir,PWNED&.txt");
        std::fs::write(&path, "x").unwrap();
        let cwd = std::env::current_dir().unwrap();
        assert!(shell_execute(&path, Some("teacode-no-such-verb")).is_err());
        std::thread::sleep(Duration::from_millis(300));
        assert!(!dir.join("PWNED").exists());
        assert!(!cwd.join("PWNED").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Network shares never resolve to a path the app would look up or open
    /// (parsing only: nothing here touches the disk).
    #[test]
    fn network_paths_never_resolve() {
        for src in [
            r"/\localhost\s\x.png",
            r"\\localhost\s\x.png",
            "//localhost/s/x.png",
            "/%5Clocalhost%5Cs%5Cx.png",
            "file:////localhost/s/x.png",
            "file:///%5Clocalhost%5Cs%5Cx.png",
            r"\\?\UNC\localhost\s\x.png",
            r"\\.\pipe\x",
        ] {
            // Without `file:` a link isn't percent-decoded: `/%5Chost` stays a
            // local name with `%5C` in it. Either way, never a share.
            let local = |p: Option<PathBuf>| p.is_none_or(|p| !crate::util::is_non_local(&p));
            assert!(strip_file_url_to_path_str(src).is_none_or(|p| !crate::util::is_non_local_path(&p)), "{src}");
            assert!(local(resolve_markdown_media_path(src, Some("C:/work"))), "{src}");
            assert!(local(resolve_markdown_media_path_for_section(src, Some("C:/work"), Some("C:/work/r.md"))), "{src}");
            if src.contains('\\') || src.starts_with("file:") || src.starts_with("//") {
                assert!(strip_file_url_to_path_str(src).is_none(), "{src}");
            }
        }
        let share = r"\\localhost\s\x.png";
        let tool: ToolRunInfo = serde_json::from_value(serde_json::json!({
            "id": "t1", "sessionId": "s1", "tool": "read_file", "title": share, "status": "completed",
            "command": share, "logPath": null, "imagePath": share, "exitCode": 0,
            "startedAt": "2026-01-01T00:00:00Z", "finishedAt": null,
        }))
        .unwrap();
        assert!(resolve_tool_image_path(&tool, Some("C:/work")).is_none());
        let tool = ToolRunInfo { image_path: None, ..tool };
        assert!(resolve_tool_image_path(&tool, Some("C:/work")).is_none());
        let err = open_path_external(Path::new(r"\\localhost\s\x.txt")).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
    }

    #[test]
    fn normalizes_file_urls_for_response_jump_and_markdown_media() {
        let cmp = normalize_link_path_for_cmp("file:///C:/Users/cayde/.chat/bc2d0c34/response-00001.md#L1").unwrap();
        assert_eq!(cmp, normalize_path_cmp("C:\\Users\\cayde\\.chat\\bc2d0c34\\response-00001.md"));
        assert!(normalize_link_path_for_cmp("https://example.com/response-00001.md").is_none());

        let svg = resolve_markdown_media_path("file:///C:/Users/cayde/.chat/cube/cube.svg", None).unwrap();
        assert_eq!(svg, PathBuf::from("C:/Users/cayde/.chat/cube/cube.svg"));

        let leading_slash_win =
            resolve_markdown_media_path("/C:/Users/cayde/spinning-cube.svg", None).unwrap();
        assert_eq!(leading_slash_win, PathBuf::from("C:/Users/cayde/spinning-cube.svg"));

        let spans = crate::markdown::parse_inlines(
            "Created [spinning_cube.svg](file:///C:/Users/cayde/spinning_cube.svg) and **[preview.png](./preview.png)**.",
            false,
        );
        let mut linked = Vec::new();
        collect_linked_image_urls(&spans, &mut linked);
        assert_eq!(
            linked,
            vec![
                ("spinning_cube.svg".to_string(), "file:///C:/Users/cayde/spinning_cube.svg".to_string()),
                ("preview.png".to_string(), "./preview.png".to_string()),
            ]
        );

        if let Some(home) = crate::util::home_dir() {
            let rel_none = resolve_markdown_media_path("./spinning-cube.svg", None).unwrap();
            assert_eq!(rel_none, home.join("spinning-cube.svg"));

            let rel_tilde = resolve_markdown_media_path("./spinning-cube.svg", Some("~")).unwrap();
            assert_eq!(rel_tilde, home.join("spinning-cube.svg"));

            let rel_sub = resolve_markdown_media_path("./spinning-cube.svg", Some("~/work")).unwrap();
            assert_eq!(rel_sub, home.join("work").join("spinning-cube.svg"));
        }
    }

    #[test]
    fn tool_status_labels_and_deserialization() {
        let interrupted: ToolRunInfo = serde_json::from_value(serde_json::json!({
            "id": "t-int",
            "sessionId": "s1",
            "tool": "bash",
            "title": "Run tests",
            "status": "interrupted",
            "startedAt": "2026-01-01T00:00:00Z"
        }))
        .unwrap();
        assert_eq!(interrupted.status, ToolRunStatus::Interrupted);
        assert_eq!(tool_status_label(&interrupted), "Stopped");

        let interrupted_with_code = ToolRunInfo { exit_code: Some(1), ..interrupted.clone() };
        assert_eq!(tool_status_label(&interrupted_with_code), "Stopped");

        let backgrounded = ToolRunInfo {
            status: ToolRunStatus::Backgrounded,
            exit_code: None,
            ..interrupted.clone()
        };
        assert_eq!(tool_status_label(&backgrounded), "In background");

        let failed = ToolRunInfo {
            status: ToolRunStatus::Failed,
            exit_code: Some(1),
            ..interrupted.clone()
        };
        assert_eq!(tool_status_label(&failed), "Exit 1");
        assert_eq!(tool_status_badge(&failed).as_deref(), Some("Exit 1"));

        let done = ToolRunInfo {
            status: ToolRunStatus::Completed,
            exit_code: Some(0),
            ..interrupted.clone()
        };
        assert_eq!(tool_status_label(&done), "Done");
        assert_eq!(tool_status_badge(&done), None);

        let running = ToolRunInfo {
            status: ToolRunStatus::Running,
            exit_code: None,
            ..interrupted
        };
        assert_eq!(tool_status_label(&running), "Running");
        // The card's pulsing glyph says it; no badge repeats it.
        assert_eq!(tool_status_badge(&running), None);
    }


    #[test]
    fn display_path_is_relative_to_the_working_folder() {
        assert_eq!(display_path("C:\\Users\\me\\proj\\src\\cart.ts", Some("C:\\Users\\me\\proj")), "src/cart.ts");
        assert_eq!(display_path("/home/me/proj/src/a.rs", Some("/home/me/proj/")), "src/a.rs");
        assert_eq!(display_path("/etc/hosts", Some("/home/me/proj")), "/etc/hosts");
        assert_eq!(display_path("/home/me/project2/x", Some("/home/me/proj")), "/home/me/project2/x");
        assert_eq!(display_path("ls src", None), "ls src");
    }
}
