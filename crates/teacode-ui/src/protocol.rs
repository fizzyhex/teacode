#![allow(dead_code)]

use serde::{Deserialize, Serialize};

pub use crate::protocol_approvals::*;

/// The daemon protocol this build speaks (see `PROTOCOL_VERSION` in packages/protocol).
/// Version 2 added teacode Mesh; every new field is optional so version 1 daemons still parse.
pub const PROTOCOL_VERSION: u32 = 2;

// ---- teacode Mesh: devices, identity, session refs -----------------------------

/// Which teacode device something belongs to (a session, a model, an MCP server).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRef {
    pub id: String,
    pub name: String,
}

/// Who a daemon is (`GET /health`, `auth.hello`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonIdentity {
    #[serde(default)]
    pub teacode: bool,
    pub version: String,
    pub protocol: u32,
    pub device_id: String,
    pub device_name: String,
    pub os: String,
    #[serde(default)]
    pub arch: Option<String>,
    /// "mesh", "mcp", "model-stream".
    #[serde(default)]
    pub capabilities: Vec<String>,
}

fn is_safe_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// A session id that may name a session on a linked device: `<id>` or `@<deviceId>/<id>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionRef {
    /// `None` for a session on the daemon we talk to.
    pub device_id: Option<String>,
    pub session_id: String,
}

/// Parses a plain or namespaced (`@<deviceId>/<id>`) session id; `None` if it's neither.
pub fn parse_session_ref(s: &str) -> Option<SessionRef> {
    if is_safe_id(s) {
        return Some(SessionRef { device_id: None, session_id: s.to_string() });
    }
    let rest = s.strip_prefix('@')?;
    let (device, id) = rest.split_once('/')?;
    if is_safe_id(device) && is_safe_id(id) {
        Some(SessionRef { device_id: Some(device.to_string()), session_id: id.to_string() })
    } else {
        None
    }
}

/// `@<deviceId>/<id>`, or the plain id for a local session.
pub fn format_session_ref(device_id: Option<&str>, session_id: &str) -> String {
    match device_id {
        Some(d) => format!("@{d}/{session_id}"),
        None => session_id.to_string(),
    }
}

/// How this daemon stands with a tailnet device.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PeerLinkState {
    Linked,
    Linkable,
    Installable,
    Offline,
    Incompatible,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerTailscale {
    pub dns_name: String,
    #[serde(default)]
    pub ips: Vec<String>,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub user: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerTeacode {
    pub version: String,
    pub protocol: u32,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerSsh {
    #[serde(default)]
    pub alias: Option<String>,
    pub host: String,
    #[serde(default)]
    pub installable: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerInfo {
    pub device_id: String,
    /// What the device is called here: ssh alias, else tailnet name.
    pub name: String,
    /// The name it reports for itself (its host name), when that differs.
    #[serde(default)]
    pub host_name: Option<String>,
    #[serde(default)]
    pub os: Option<String>,
    #[serde(default)]
    pub tailscale: Option<PeerTailscale>,
    #[serde(default)]
    pub teacode: Option<PeerTeacode>,
    #[serde(default)]
    pub ssh: Option<PeerSsh>,
    pub state: PeerLinkState,
    #[serde(default)]
    pub rtt_ms: Option<f64>,
    #[serde(default)]
    pub last_seen: Option<String>,
    #[serde(default)]
    pub same_user: bool,
}

/// One step of `peer.install` (`peer.install.progress`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerInstallProgress {
    pub target: String,
    /// connect, detect, build, upload, configure, autostart, start, serve, link, done.
    pub step: String,
    /// running, done, failed, skipped.
    pub status: String,
    #[serde(default)]
    pub message: Option<String>,
}

// ---- MCP servers ----------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpServerStatus {
    Idle,
    Connecting,
    Ready,
    Error,
    Disabled,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub input_schema: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerInfo {
    pub id: String,
    pub name: String,
    pub device: DeviceRef,
    /// teacode, claude, claude-project, project, codex.
    pub source: String,
    #[serde(default)]
    pub project_path: Option<String>,
    /// stdio, http, sse.
    pub transport: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Option<Vec<String>>,
    #[serde(default)]
    pub env_keys: Option<Vec<String>>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub header_keys: Option<Vec<String>>,
    pub enabled: bool,
    pub status: McpServerStatus,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub tools: Vec<McpToolInfo>,
}

// ---- Daemon settings ------------------------------------------------------------

/// What starts a local model server at sign-in (settings.json), so the daemon
/// can offer a tip to turn it on. `kind`: "scheduled-task", "systemd-user",
/// "startup-shortcut" or "run-key".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointAutostart {
    pub kind: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAICompatEndpointInfo {
    /// The provider id of its models; it never changes. Empty from a daemon older than ids
    /// (whose `name` is the id) and on a row just added, until the daemon answers.
    #[serde(default)]
    pub id: String,
    /// What people see; renaming changes only this.
    pub name: String,
    pub base_url: String,
    #[serde(default)]
    pub has_api_key: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autostart: Option<EndpointAutostart>,
}

impl OpenAICompatEndpointInfo {
    /// What identifies it: its id, or (from an older daemon) its name.
    pub fn key(&self) -> &str {
        if self.id.is_empty() {
            &self.name
        } else {
            &self.id
        }
    }
}

// ---- Tips: decisions left for the owner (`tips.list`, `tips.updated`) -----------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TipAction {
    /// The button, e.g. "Start at sign-in".
    pub label: String,
    /// Exactly what accepting runs; the card shows it.
    pub command: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TipState {
    Open,
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TipResult {
    pub ok: bool,
    #[serde(default)]
    pub exit_code: Option<i64>,
    #[serde(default)]
    pub output: String,
    #[serde(default)]
    pub finished_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TipInfo {
    pub id: String,
    #[serde(default)]
    pub key: String,
    pub title: String,
    #[serde(default)]
    pub why: Option<String>,
    #[serde(default)]
    pub action: Option<TipAction>,
    pub state: TipState,
    #[serde(default)]
    pub result: Option<TipResult>,
    #[serde(default)]
    pub created_at: String,
}

/// The one tip (teacode's own, for this device) a transcript shows at its
/// end (protocol tip-pick.ts): one being run or just run first, then the
/// newest. Only in a session on this device, never a linked device's
/// (`@device/id`).
pub fn device_tip<'a>(tips: &'a [TipInfo], session_id: Option<&str>) -> Option<&'a TipInfo> {
    let session_id = session_id?;
    if session_id.starts_with('@') {
        return None;
    }
    let newest = |pred: &dyn Fn(&TipInfo) -> bool| {
        tips.iter().filter(|t| pred(t)).fold(None::<&TipInfo>, |best, t| match best {
            Some(b) if b.created_at >= t.created_at => Some(b),
            _ => Some(t),
        })
    };
    newest(&|t| t.state != TipState::Open).or_else(|| newest(&|_| true))
}

/// `settings.get` / `settings.updated`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonSettingsInfo {
    #[serde(default)]
    pub approvals: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_mode: Option<ApprovalMode>,
    #[serde(default)]
    pub licensing: Option<LicensingPreference>,
    /// "Available to my devices" (keep `tailscale serve` on). Off by default.
    #[serde(default)]
    pub available_to_devices: bool,
    #[serde(default)]
    pub endpoints: Vec<OpenAICompatEndpointInfo>,
    /// Phone notifications wait until this machine has had no input for this many minutes (default 3).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_idle_minutes: Option<u32>,
    /// This device's app icon (Devices -> This device -> App icon). None: the default (or an older daemon).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_icon: Option<AppIcon>,
    /// Agents keep memory across sessions (`tc memory`). Off by default (and from an older daemon).
    #[serde(default)]
    pub memory: bool,
    /// Where the daemon keeps memory (`<TEACODE_HOME>/memory`), for "Open memory folder".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_dir: Option<String>,
    /// Web search backend configuration (SearXNG URL or peer, donsetch, none/auto, opt-in mesh sharing).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_search: Option<WebSearchSettingsInfo>,
    /// Magic images (Openverse stock photo illustration). Secrets never leave the daemon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub magic_images: Option<MagicImagesInfo>,
    /// Sandboxed sessions open the sites a web search returned without asking. None: an older daemon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_search_results: Option<bool>,
    /// Opt-in sandbox tools (toolchain + uv Python/yt-dlp). Off by default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_tools: Option<SandboxToolsSettings>,
    /// Discord voice calls. None: an older daemon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<VoiceSettingsInfo>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxToolsSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub toolchain: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub python: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDependenciesInfo {
    pub git: GitDependencyInfo,
    pub web_search: WebSearchDependencyInfo,
    pub headless_browser: HeadlessBrowserDependencyInfo,
    pub sandbox: SandboxDependencyInfo,
    pub sandbox_toolchain: SandboxToolchainDependencyInfo,
    pub sandbox_python: SandboxPythonDependencyInfo,
    /// Discord voice calls. None: an older daemon (no voice).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<VoiceDependencyInfo>,
}

/// Discord voice calls' opt-in downloads (`dependencies.status` `voice`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceDependencyInfo {
    /// off | installing | ready | failed.
    #[serde(default)]
    pub state: String,
    /// 0..1 while installing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fraction: Option<f64>,
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub download_mb: f64,
    #[serde(default)]
    pub speaks: bool,
}

/// Discord voice settings (`settings.get` `voice`). The ElevenLabs key never leaves the daemon.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceSettingsInfo {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub asr: String,
    #[serde(default)]
    pub tts: String,
    #[serde(default)]
    pub has_eleven_labs_key: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDependencyInfo {
    #[serde(default)]
    pub installed: bool,
    #[serde(default)]
    pub shell_kind: String,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchDependencyInfo {
    #[serde(default)]
    pub available: bool,
    #[serde(default)]
    pub active_backend: String,
    #[serde(default)]
    pub donsetch_installed: bool,
    #[serde(default)]
    pub detail: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadlessBrowserDependencyInfo {
    #[serde(default)]
    pub installed: bool,
    #[serde(default)]
    pub managed_path: String,
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub detail: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxDependencyInfo {
    #[serde(default)]
    pub available: bool,
    #[serde(default)]
    pub detail: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxToolchainDependencyInfo {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub pandoc: String,
    #[serde(default)]
    pub imagemagick: String,
    #[serde(default)]
    pub ripgrep: String,
    #[serde(default)]
    pub ffmpeg: String,
    /// Empty: an older daemon.
    #[serde(default)]
    pub remotion: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxPythonDependencyInfo {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub uv_installed: bool,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub detail: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchSettingsInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub searxng_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_searxng: Option<bool>,
}

fn default_magic_licence() -> String {
    "any".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MagicImagesInfo {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub has_key: bool,
    #[serde(default)]
    pub verified: bool,
    #[serde(default = "default_magic_licence")]
    pub licence: String,
    #[serde(default = "default_true")]
    pub hide_sensitive: bool,
}

impl Default for MagicImagesInfo {
    fn default() -> Self {
        Self {
            enabled: false,
            has_key: false,
            verified: false,
            licence: default_magic_licence(),
            hide_sensitive: true,
        }
    }
}

/// An app icon option: one of the nine variants (`crate::app_icon::GROUPS`) in a form.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppIcon {
    pub variant: String,
    pub form: AppIconForm,
}

/// "detailed" textures from 128px up (oil: on a canvas tile); "simple" is the flat
/// drawing at every size (not oil); "shape" is the art alone (enamel, oil).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppIconForm {
    Detailed,
    Simple,
    Shape,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReasoningLevel {
    None,
    Low,
    Medium,
    High,
    Xhigh,
}

impl ReasoningLevel {
    pub fn next(self) -> Self {
        match self {
            Self::None => Self::Low,
            Self::Low => Self::Medium,
            Self::Medium => Self::High,
            Self::High => Self::Xhigh,
            Self::Xhigh => Self::None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::None => "off",
            Self::Low => "low",
            Self::Medium => "med",
            Self::High => "high",
            Self::Xhigh => "xhigh",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaModality {
    Text,
    Image,
    Audio,
    Video,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Image,
    Video,
    Audio,
}

impl MediaKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Video => "video",
            Self::Audio => "audio",
        }
    }

    pub fn to_modality(self) -> MediaModality {
        match self {
            Self::Image => MediaModality::Image,
            Self::Video => MediaModality::Video,
            Self::Audio => MediaModality::Audio,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaAttachment {
    pub id: String,
    pub name: String,
    pub kind: MediaKind,
    pub mime_type: String,
    pub path: String,
    pub display_path: String,
    pub size_bytes: u64,
    #[serde(default)]
    pub original_filename: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimit {
    pub label: String,
    pub used: Option<f64>,
    pub limit: Option<f64>,
    pub remaining_percent: Option<f64>,
    pub resets_at: Option<String>,
}

/// One of an account's usage limits: how much is used and when it starts over.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    #[allow(dead_code)]
    pub id: String,
    pub label: String,
    /// The models it covers, when a provider has separate limits for several sets.
    pub group: Option<String>,
    pub used_percent: f64,
    pub resets_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UsageFact {
    pub label: String,
    pub value: String,
}

/// Resets the user can spend to clear their limits early.
#[derive(Debug, Clone, Deserialize)]
pub struct UsageResets {
    pub available: u64,
    /// Soonest to expire first; may be fewer than `available`.
    pub credits: Vec<UsageResetCredit>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageResetCredit {
    pub id: String,
    pub expires_at: Option<String>,
}

/// A provider account's usage (`usage.list`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsage {
    pub provider_id: String,
    pub plan: Option<String>,
    pub windows: Vec<UsageWindow>,
    pub facts: Vec<UsageFact>,
    pub resets: Option<UsageResets>,
    pub checked_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacroInfo {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    pub description: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub skill_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub provider: String,
    pub transport: String,
    pub display_name: String,
    pub agent_alias: String,
    pub context_window: u64,
    pub max_output_tokens: Option<u64>,
    pub supports_reasoning: bool,
    pub default_reasoning: ReasoningLevel,
    #[serde(default)]
    pub supported_reasoning_levels: Vec<ReasoningLevel>,
    pub supports_prompt_cache: bool,
    #[serde(default)]
    pub input_modalities: Vec<MediaModality>,
    pub usage_limits: Option<Vec<UsageLimit>>,
    #[serde(default)]
    pub role: Option<String>,
    /// A setup row for a provider that isn't installed or signed in yet.
    #[serde(default)]
    pub placeholder: bool,
    #[serde(default)]
    pub description: Option<String>,
    /// The name an OpenAI-compatible server gives the model's source ("Ollama", or the
    /// name the owner gave an endpoint), where the provider id has none of its own.
    #[serde(default)]
    pub provider_label: Option<String>,
    /// The linked device the model lives on; `None` for this daemon's own.
    #[serde(default)]
    pub device: Option<DeviceRef>,
    /// "local" (default), "remote-stream" (output streams from the device, tools run locally)
    /// or "remote-session" (a vendor agent that runs on the device: "runs on <device>").
    #[serde(default)]
    pub runs_on: Option<String>,
    /// The owner's name for the model (`models.setNickname`), shown in place of
    /// `display_name` in pills and headers.
    #[serde(default)]
    pub nickname: Option<String>,
    /// Stock mode is on (`models.setBehavior`): a vendor agent keeps its own
    /// prompt and tools; teacode appends only what it lacks.
    #[serde(default)]
    pub stock: bool,
    /// Optional prose is on (`models.setBehavior`).
    #[serde(default)]
    pub prose: bool,
    /// The behaviour settings this model offers: "stock" (vendor agents only), "prose".
    #[serde(default)]
    pub behaviors: Vec<String>,
    /// The owner's default model (`models.setDefault`): a message that names no
    /// model, in a session without one, goes to it.
    #[serde(default)]
    pub is_default: bool,
    /// Adapters its server applies per request, at a strength each session sets (app/adapters.rs).
    #[serde(default)]
    pub adapters: Vec<ModelAdapter>,
    /// Its server isn't up: "stopped" (starts when the model is used), "waiting" (for a turn on
    /// another model) or "starting". `None`: up, or not teacode's to start.
    #[serde(default)]
    pub server_state: Option<String>,
}

/// An adapter a model's server has loaded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelAdapter {
    /// What a session's strengths are kept under.
    pub name: String,
    /// What people see.
    pub label: String,
}

/// Strengths from 0 (off) to 1, by adapter name; one left out is off.
pub type AdapterScales = std::collections::BTreeMap<String, f64>;

/// Who a message that names no model goes to: the owner's default model, else
/// the first usable one (as the daemon picks).
pub fn default_model(models: &[ModelInfo]) -> Option<&ModelInfo> {
    let mut usable = models.iter().filter(|m| !m.placeholder);
    usable.clone().find(|m| m.is_default).or_else(|| usable.next())
}

/// A vendor agent's slash command or skill (`agentCommands.list`).
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentCommand {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub argument_hint: Option<String>,
}

impl ModelInfo {
    /// Whether the model offers the behaviour setting `key` ("stock" or "prose").
    pub fn offers(&self, key: &str) -> bool {
        self.behaviors.iter().any(|b| b == key)
    }

    /// The behaviour settings that are on, as a quiet tag ("stock · prose"); None when none is.
    pub fn behavior_tags(&self) -> Option<String> {
        let tags: Vec<&str> = [(self.stock, "stock"), (self.prose, "prose")]
            .into_iter()
            .filter_map(|(on, tag)| on.then_some(tag))
            .collect();
        (!tags.is_empty()).then(|| tags.join(" · "))
    }

    /// What to say of a model whose server isn't up (lib/adapters.ts `serverNote`).
    pub fn server_note(&self) -> Option<&'static str> {
        match self.server_state.as_deref()? {
            "stopped" => Some("starts when used"),
            "waiting" => Some("waiting to start"),
            "starting" => Some("starting"),
            _ => None,
        }
    }

    /// The quiet end of a picker row: [`Self::behavior_tags`], then the server's state.
    pub fn row_tags(&self) -> Option<String> {
        let tags: Vec<String> = self.behavior_tags().into_iter().chain(self.server_note().map(str::to_string)).collect();
        (!tags.is_empty()).then(|| tags.join(" · "))
    }

    pub fn reasoning_levels(&self) -> Vec<ReasoningLevel> {
        if !self.supports_reasoning {
            return Vec::new();
        }
        if !self.supported_reasoning_levels.is_empty() {
            return self.supported_reasoning_levels.clone();
        }
        vec![
            ReasoningLevel::None,
            ReasoningLevel::Low,
            ReasoningLevel::Medium,
            ReasoningLevel::High,
            ReasoningLevel::Xhigh,
        ]
    }

    pub fn clamp_reasoning(&self, level: ReasoningLevel) -> ReasoningLevel {
        if !self.supports_reasoning {
            return ReasoningLevel::None;
        }
        let levels = self.reasoning_levels();
        if levels.contains(&level) {
            return level;
        }
        if levels.contains(&self.default_reasoning) {
            return self.default_reasoning;
        }
        levels.first().copied().unwrap_or(self.default_reasoning)
    }

    pub fn supports_media(&self, kind: MediaKind) -> bool {
        if self.input_modalities.is_empty() {
            // Conservative default if a server omits modalities: images supported, video/audio only for Gemini.
            return match kind {
                MediaKind::Image => true,
                MediaKind::Audio | MediaKind::Video => {
                    let lower = format!("{}/{} {}", self.provider, self.id, self.agent_alias).to_lowercase();
                    lower.contains("gemini") || self.provider.eq_ignore_ascii_case("google")
                }
            };
        }
        self.input_modalities.contains(&kind.to_modality())
    }
}

/// A file mentioned in a message as `@label`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRef {
    pub label: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mention {
    pub agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<ReasoningLevel>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub cache_hit_rate: f64,
    /// Of `output_tokens`, the reasoning tokens, when the provider reported them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u64>,
}

/// The agent that wrote a section, as the daemon stored it. Sections from
/// daemons before this was kept have none.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionAuthor {
    /// Agent alias, e.g. "ClaudeCode".
    pub agent: String,
    pub provider: String,
    pub model: String,
    /// What to show, e.g. "Sonnet".
    pub label: String,
    #[serde(default)]
    pub effort: Option<ReasoningLevel>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSection {
    pub id: String,
    pub path: String,
    pub display_path: String,
    pub content: String,
    pub pinned: bool,
    pub agent_id: Option<String>,
    #[serde(default)]
    pub author: Option<SectionAuthor>,
    pub subagent_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    /// Still being written: `content` is what there is so far (`session.get` with `openReplies`).
    #[serde(default)]
    pub streaming: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolRunStatus {
    Running,
    Backgrounded,
    Completed,
    Failed,
    Interrupted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolRunInfo {
    pub id: String,
    pub session_id: String,
    pub tool: String,
    pub title: String,
    pub status: ToolRunStatus,
    pub command: Option<String>,
    pub log_path: Option<String>,
    #[serde(default)]
    pub image_path: Option<String>,
    #[serde(default)]
    pub media_path: Option<String>,
    #[serde(default)]
    pub media_kind: Option<MediaKind>,
    #[serde(default)]
    pub parent_tool_id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub diff: Option<String>,
    /// Loaded with `previews`: `diff` holds only the start of a diff this many lines long.
    #[serde(default)]
    pub diff_lines: Option<usize>,
    /// Loaded with `previews`: `command` holds only the start; `tool.command` has all of it.
    #[serde(default)]
    pub command_cut: bool,
    #[serde(default)]
    pub added_lines: Option<u32>,
    #[serde(default)]
    pub removed_lines: Option<u32>,
    #[serde(default)]
    pub line_range: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    pub exit_code: Option<i32>,
    /// The end of a finished command's output, kept for reloads (live output comes as tool.output).
    #[serde(default)]
    pub output: Option<String>,
    pub started_at: String,
    pub finished_at: Option<String>,
    /// How it was reviewed before it ran (absent in Unrestricted).
    #[serde(default)]
    pub review: Option<ToolReview>,
    /// A `tc memory` save or delete the owner can undo from its row (`memory.undo`).
    #[serde(default)]
    pub memory_undo: Option<MemoryUndo>,
    /// While it runs, the user can move it to the background (`tool.background`):
    /// absent on tools no request can move (a Codex or ACP agent's own commands).
    #[serde(default)]
    pub can_background: bool,
    /// The sites a web_search returned, or a web_fetch or browser call opened
    /// (favicon chips under the card); in a sandboxed session, how each was approved.
    #[serde(default)]
    pub sites: Vec<ToolSite>,
}

/// A site a tool card names (`GET /favicon/<host>` for its icon).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSite {
    pub host: String,
    /// "default", "search" or "person" (sandboxed sessions only).
    #[serde(default)]
    pub via: Option<String>,
    /// With `via: "person"`: who approved it. None: not known (an older grant).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryUndo {
    pub id: String,
    /// It was undone: the row says so.
    #[serde(default)]
    pub undone: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub title: String,
    /// The working folder as set; `~` when the user chose the home folder.
    pub cwd: Option<String>,
    /// A new session's default folder (`~/teacode/<name>`), made when the first message is sent.
    #[serde(default)]
    pub pending_cwd: Option<String>,
    /// `cwd` is the folder teacode made for the session, not one the user picked.
    #[serde(default)]
    pub cwd_auto: bool,
    pub created_at: String,
    pub updated_at: String,
    pub pinned_sections: Vec<String>,
    pub active_agents: Vec<Mention>,
    pub delegate_unlocked: bool,
    pub running_tools: u32,
    pub running_subagents: u32,
    #[serde(default)]
    pub active_turn: bool,
    pub cache_stats: Option<CacheStats>,
    /// Main agent, subagents and terminals, for the sidebar's status icons.
    #[serde(default)]
    pub agents: Vec<SessionAgentSummary>,
    /// Approval prompts waiting on the user in this session.
    #[serde(default)]
    pub pending_approvals: u32,
    /// The approval mode that applies to the session's agent; `None` is Unrestricted.
    #[serde(default)]
    pub approval_mode: Option<ApprovalMode>,
    /// Agents' questions (`tc ask`) waiting on the user in this session.
    #[serde(default)]
    pub pending_asks: u32,
    /// Scheduled messages queued to send in this session.
    #[serde(default)]
    pub scheduled_count: u32,
    /// The latest turn or subagent ended in an error.
    #[serde(default)]
    pub has_error: bool,
    /// The session has a live guest invite or shared link.
    #[serde(default)]
    pub shared: bool,
    /// The linked device it lives on (its id is then `@<deviceId>/<id>`); `None` for local sessions.
    #[serde(default)]
    pub device: Option<DeviceRef>,
    /// Peer sessions only: the device is unreachable right now.
    #[serde(default)]
    pub offline: bool,
    /// The adapters turned on in the session, by model (`provider/id`).
    #[serde(default)]
    pub adapters: std::collections::BTreeMap<String, AdapterScales>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionAgentKind {
    Main,
    Subagent,
    Terminal,
}

/// One agent or terminal in a session summary.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionAgentSummary {
    #[serde(default)]
    pub id: Option<String>,
    pub kind: SessionAgentKind,
    /// Provider id; absent for terminals.
    #[serde(default)]
    pub provider: Option<String>,
    pub label: String,
    pub working: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserMessage {
    pub id: String,
    pub text: String,
    pub mentions: Vec<Mention>,
    #[serde(default)]
    pub attachments: Vec<MediaAttachment>,
    #[serde(default)]
    pub files: Vec<FileRef>,
    pub timestamp: String,
    #[serde(default)]
    pub sender: Option<String>,
    #[serde(default)]
    pub author: Option<Author>,
    /// `None` on messages that started a turn (and older ones): read.
    #[serde(default)]
    pub delivery: Option<DeliveryState>,
    #[serde(default)]
    pub read_at: Option<String>,
    #[serde(default)]
    pub steered: bool,
    /// Sent without follow-up: a note for the agent's next turn that never starts one.
    #[serde(default)]
    pub no_follow_up: bool,
    /// Devices its text names (`@device:"<id>"`), once each, in order.
    #[serde(default)]
    pub devices: Vec<String>,
}

impl UserMessage {
    pub fn is_unread(&self) -> bool {
        self.delivery == Some(DeliveryState::Unread)
    }

    pub fn is_queued(&self) -> bool {
        self.delivery == Some(DeliveryState::Queued)
    }

    /// Delivery ticks only say something for messages that waited: unread or
    /// queued now, or read later (`read_at`). A message that started a turn shows its time only.
    pub fn shows_delivery_ticks(&self) -> bool {
        self.is_unread() || self.is_queued() || self.read_at.is_some()
    }

    /// Whether "Send now" applies: unread, and not sent without follow-up
    /// (sending that now would defeat the point).
    pub fn can_send_now(&self) -> bool {
        self.is_unread() && !self.no_follow_up
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnInfo {
    pub id: String,
    pub started_at: String,
    #[serde(default)]
    pub finished_at: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub tokens_used: Option<u64>,
    #[serde(default)]
    pub usage_percent: Option<f64>,
    #[serde(default)]
    pub usage_label: Option<String>,
    #[serde(default)]
    pub subagent_id: Option<String>,
    /// `provider/id` of the model that ran it; absent on older turns.
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub perf: Option<TurnPerf>,
    /// Why the turn failed (a provider or linked-device error).
    #[serde(default)]
    pub error: Option<String>,
}

/// How one turn ran (the model profile's Performance section). Mirrors
/// `TurnPerfSchema`: sums over the turn's model calls; absent = not measured.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnPerf {
    #[serde(default)]
    pub steps: f64,
    #[serde(default)]
    pub tool_calls: f64,
    #[serde(default)]
    pub input_tokens: f64,
    #[serde(default)]
    pub output_tokens: f64,
    #[serde(default)]
    pub cache_read_tokens: f64,
    #[serde(default)]
    pub cache_write_tokens: f64,
    /// Codex turns whose tokens are all counted; older ones hold only the last call's.
    #[serde(default)]
    pub whole_turn: bool,
    #[serde(default)]
    pub prompt_tokens: Option<f64>,
    #[serde(default)]
    pub decode_tps: Option<f64>,
    /// "server" or "client".
    #[serde(default)]
    pub decode_source: Option<String>,
    #[serde(default)]
    pub ttft_ms: Option<f64>,
    #[serde(default)]
    pub prefill_tps: Option<f64>,
    #[serde(default)]
    pub draft_tokens: Option<f64>,
    #[serde(default)]
    pub draft_accepted: Option<f64>,
    #[serde(default)]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentDetail {
    pub id: String,
    pub session_id: String,
    #[serde(default)]
    pub parent_subagent_id: Option<String>,
    pub title: String,
    pub model: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub effort: Option<ReasoningLevel>,
    /// A vendor agent's own subagent, mirrored (Claude Code's Agent tool): its
    /// tab takes messages while it runs; they go through its agent.
    #[serde(default)]
    pub vendor: Option<String>,
    /// The vendor's name for its kind ("general-purpose").
    #[serde(default)]
    pub agent_type: Option<String>,
    pub prompt: String,
    pub status: String,
    pub created_at: String,
    #[serde(default)]
    pub finished_at: Option<String>,
    #[serde(default)]
    pub messages: Vec<UserMessage>,
    #[serde(default)]
    pub sections: Vec<ChatSection>,
    #[serde(default)]
    pub tools: Vec<ToolRunInfo>,
    #[serde(default)]
    pub turns: Vec<TurnInfo>,
    /// Where the subagent's context was cleared (`/clear` on its tab).
    #[serde(default)]
    pub compactions: Vec<CompactionInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabInfo {
    pub id: String,
    pub tab_id: String,
    pub session_id: String,
    pub title: String,
    pub url: String,
    // Absent, never `null`: the daemon validates these as optional numbers/booleans.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ephemeral: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<bool>,
    pub created_at: String,
}

/// Where a session's context was compacted (mirrors `CompactionInfoSchema`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CompactionInfo {
    pub id: String,
    pub timestamp: String,
    /// "clear" for `/clear` (no summary); absent or "compact" for a compaction.
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default = "default_compaction_trigger")]
    pub trigger: String,
    /// "teacode" or "vendor" (the agent's own compaction).
    #[serde(default = "default_compaction_source")]
    pub source: String,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub compacted_count: u32,
    #[serde(default)]
    pub tokens_before: Option<u64>,
    #[serde(default)]
    pub tokens_after: Option<u64>,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub instructions: Option<String>,
}

fn default_compaction_trigger() -> String {
    "auto".into()
}

fn default_compaction_source() -> String {
    "teacode".into()
}

/// One kind of thing in the context (mirrors `ContextUsageSchema.categories`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextCategory {
    /// system, tools, skills, user, assistant, thinking, toolResults, attachments, summary, other
    pub key: String,
    pub label: String,
    pub tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextToolUse {
    pub name: String,
    pub tokens: u64,
}

/// How full a session's context is, and with what (`context.usage`, `context.updated`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsage {
    pub session_id: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    pub context_window: u64,
    pub used_tokens: u64,
    #[serde(default)]
    pub auto_compact_at: Option<u64>,
    /// "provider" or "estimate".
    pub source: String,
    #[serde(default)]
    pub approximate: bool,
    #[serde(default)]
    pub vendor: bool,
    #[serde(default)]
    pub categories: Vec<ContextCategory>,
    #[serde(default)]
    pub top_tools: Vec<ContextToolUse>,
    #[serde(default)]
    pub updated_at: String,
}

/// One path of a `files.stat` answer (mirrors `FileStatEntrySchema`). The
/// desktop checks its own disk; this is for completeness of the protocol.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileStatEntry {
    pub path: String,
    #[serde(default)]
    pub absolute_path: Option<String>,
    pub exists: bool,
    pub dir: bool,
}

/// `files.stat` (owner only): whether paths a transcript names are there,
/// and the folders path chips read relative to (mirrors `FilesStatResultSchema`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FilesStatResult {
    pub home: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub repo_root: Option<String>,
    #[serde(default)]
    pub entries: Vec<FileStatEntry>,
}

/// The folder a session's `cwd` names: a path, or `None` for no folder and for `~` (the
/// home folder the user chose), which path resolution reads as "no folder" anyway.
pub fn session_folder(cwd: Option<&str>) -> Option<&str> {
    cwd.map(str::trim).filter(|c| !c.is_empty() && *c != "~")
}

impl SessionSummary {
    pub fn folder(&self) -> Option<&str> {
        session_folder(self.cwd.as_deref())
    }
}

impl SessionDetail {
    pub fn folder(&self) -> Option<&str> {
        session_folder(self.cwd.as_deref())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    /// Where the main conversation's context was compacted.
    #[serde(default)]
    pub compactions: Vec<CompactionInfo>,
    pub id: String,
    pub title: String,
    pub cwd: Option<String>,
    #[serde(default)]
    pub pending_cwd: Option<String>,
    #[serde(default)]
    pub cwd_auto: bool,
    pub created_at: String,
    pub updated_at: String,
    pub pinned_sections: Vec<String>,
    pub active_agents: Vec<Mention>,
    pub delegate_unlocked: bool,
    pub running_tools: u32,
    pub running_subagents: u32,
    #[serde(default)]
    pub active_turn: bool,
    pub cache_stats: Option<CacheStats>,
    #[serde(default)]
    pub messages: Vec<UserMessage>,
    pub sections: Vec<ChatSection>,
    pub tools: Vec<ToolRunInfo>,
    #[serde(default)]
    pub turns: Vec<TurnInfo>,
    #[serde(default)]
    pub subagents: Vec<SubagentDetail>,
    #[serde(default)]
    pub browsers: Vec<BrowserTabInfo>,
    #[serde(default)]
    pub schedules: Vec<ScheduleState>,
    /// Agents' questions (`tc ask`), the session's and its subagents'.
    #[serde(default)]
    pub asks: Vec<AskInfo>,
    pub has_interrupted_work: bool,
}

// ---- Asks: agents' multiple-choice questions (`tc ask`) ---------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskOption {
    pub label: String,
    #[serde(default)]
    pub description: String,
    /// Monospace or markdown shown beside the options (mockups, code).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskQuestion {
    pub question: String,
    pub header: String,
    pub options: Vec<AskOption>,
    #[serde(default)]
    pub multi_select: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AskStatus {
    Pending,
    Answered,
    Dismissed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskInfo {
    pub id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_id: Option<String>,
    pub questions: Vec<AskQuestion>,
    pub status: AskStatus,
    /// The agent kept working while it waits (`tc ask --needed-to-continue=false`).
    #[serde(default)]
    pub background: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_by: Option<String>,
    /// Per question text: chosen labels plus any free text ("Other").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers: Option<std::collections::BTreeMap<String, Vec<String>>>,
    /// Per question text: the user's notes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<std::collections::BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub path: String,
}

// ---- Access & chat queue/steer ---------------------------------------------

pub const RPC_ERR_UNAUTHENTICATED: i64 = -32001;
pub const RPC_ERR_FORBIDDEN: i64 = -32003;
pub const RPC_ERR_RATE_LIMITED: i64 = -32029;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccessLevel {
    View,
    Chat,
    Drive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClientKind {
    Desktop,
    Browser,
    Phone,
    Cli,
    /// Another teacode daemon linked as a peer.
    Daemon,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClientCapability {
    Browser,
    Tabs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthorKind {
    Owner,
    Guest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Author {
    pub id: String,
    pub kind: AuthorKind,
    pub name: String,
    /// Where it was written, when not in a teacode client: `"discord"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
    /// The Discord user id, with `via: "discord"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discord_id: Option<String>,
    /// Their Discord avatar, with `via: "discord"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
}

/// `discord.status` / `discord.disable` / `discord.forget`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordStatus {
    pub enabled: bool,
    #[serde(default)]
    pub has_token: bool,
    /// The gateway is up on this device.
    #[serde(default)]
    pub running: bool,
    /// This device runs the bot (only one device of a mesh does).
    #[serde(default)]
    pub is_host: bool,
    #[serde(default)]
    pub host_device_id: Option<String>,
    #[serde(default)]
    pub bot_name: Option<String>,
    #[serde(default)]
    pub application_id: Option<String>,
    #[serde(default)]
    pub install_url: Option<String>,
    /// The models guests may use from Discord (`provider/id`, the first is their default): the owner's list, else the daemon's default model.
    #[serde(default)]
    pub guest_models: Vec<String>,
    /// Whether sandboxed sessions can run on this device, and the folder grants in force.
    #[serde(default)]
    pub sandbox: Option<DiscordSandbox>,
}

/// The sandbox part of `discord.status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordSandbox {
    pub available: bool,
    /// When not available: why, with the command that sets it up.
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub grants: u32,
}

/// One folder network grant (`sandbox.grants.list`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxGrantInfo {
    pub cwd: String,
    pub host: String,
    /// None: any port.
    #[serde(default)]
    pub port: Option<u16>,
}

/// `sandbox.grants.list` / `sandbox.grants.revoke`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxGrantsResult {
    #[serde(default)]
    pub grants: Vec<SandboxGrantInfo>,
}

/// `discord.configure` / `discord.enable`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordConfigureResult {
    pub bot_name: String,
    pub application_id: String,
    pub install_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Principal {
    pub id: String,
    pub kind: AuthorKind,
    pub name: String,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub level: Option<AccessLevel>,
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub kind: ClientKind,
    pub created_at: String,
    #[serde(default)]
    pub last_seen_at: Option<String>,
    #[serde(default)]
    pub online: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteInfo {
    pub id: String,
    pub session_id: String,
    pub level: AccessLevel,
    #[serde(default)]
    pub label: Option<String>,
    pub created_at: String,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub online: Vec<String>,
}

// ---- Sending, steering and scheduled messages --------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeliveryState {
    Unread,
    /// Handed to the agent mid-turn, which takes it in at its next step
    /// (a Claude Code steer): no longer editable, read once taken in.
    Queued,
    Read,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ScheduleTrigger {
    /// When the current turn (and any turnEnd message ahead) finishes.
    TurnEnd,
    /// `minutes` after it was scheduled.
    Delay { minutes: u32 },
    /// At an ISO date-time.
    At { at: String },
    /// When the target agent's usage limit resets; `None` = the session's active agent.
    UsageReset {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScheduleItemState {
    Waiting,
    Missed,
}

impl Default for ScheduleItemState {
    fn default() -> Self {
        Self::Waiting
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledMessage {
    pub id: String,
    pub text: String,
    pub author: Author,
    pub created_at: String,
    pub trigger: ScheduleTrigger,
    #[serde(default)]
    pub fire_at: Option<String>,
    #[serde(default)]
    pub state: ScheduleItemState,
    #[serde(default)]
    pub attachment_count: u32,
    #[serde(default)]
    pub file_count: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleState {
    #[serde(default)]
    pub subagent_id: Option<String>,
    #[serde(default)]
    pub items: Vec<ScheduledMessage>,
    #[serde(default)]
    pub paused: bool,
}

// ---- Remote access (Tailscale) ------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleStatus {
    pub installed: bool,
    pub running: bool,
    #[serde(default)]
    pub dns_name: Option<String>,
    #[serde(default)]
    pub https_enabled: Option<bool>,
    #[serde(default)]
    pub funnel_allowed: Option<bool>,
    #[serde(default)]
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteServeStatus {
    pub active: bool,
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteShareStatus {
    pub active: bool,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatus {
    pub tailscale: TailscaleStatus,
    pub serve: RemoteServeStatus,
    pub share: RemoteShareStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LicensingPreference {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<ReasoningLevel>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthHelloResult {
    pub principal: Principal,
    pub protocol_version: u32,
    pub host: String,
    /// The default approval mode isn't Unrestricted (older daemons only send this).
    #[serde(default)]
    pub approvals: bool,
    /// The default approval mode; set with /approvals.
    #[serde(default)]
    pub approval_mode: Option<ApprovalMode>,
    /// Saved concrete model & reasoning preference for the Licensing subagent.
    #[serde(default)]
    pub licensing: Option<LicensingPreference>,
    /// Feature sets the daemon supports ("mesh", "mcp", "model-stream"); empty from version 1 daemons.
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// The daemon's identity; absent from version 1 daemons.
    #[serde(default)]
    pub identity: Option<DaemonIdentity>,
}

impl AuthHelloResult {
    pub fn has_capability(&self, cap: &str) -> bool {
        self.capabilities.iter().any(|c| c == cap)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingCode {
    pub code: String,
    pub expires_at: String,
    #[serde(default)]
    pub addresses: Vec<String>,
}

// ---- Native agent providers -------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderStatus {
    Checking,
    Ready,
    NotInstalled,
    NeedsLogin,
    Outdated,
    Installing,
    Error,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderInstallPhase {
    Queued,
    Resolving,
    Downloading,
    Verifying,
    Extracting,
    Installing,
    Finalizing,
    Succeeded,
    Failed,
    Cancelled,
}

impl ProviderInstallPhase {
    pub fn label(self) -> &'static str {
        match self {
            Self::Queued => "Queued",
            Self::Resolving => "Resolving",
            Self::Downloading => "Downloading",
            Self::Verifying => "Verifying",
            Self::Extracting => "Extracting",
            Self::Installing => "Installing",
            Self::Finalizing => "Finishing up",
            Self::Succeeded => "Installed",
            Self::Failed => "Failed",
            Self::Cancelled => "Cancelled",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInstallProgress {
    pub phase: ProviderInstallPhase,
    #[serde(default)]
    pub downloaded_bytes: Option<u64>,
    #[serde(default)]
    pub total_bytes: Option<u64>,
    #[serde(default)]
    pub percent: Option<f64>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub log: Vec<String>,
    #[serde(default)]
    pub version: Option<String>,
    pub started_at: String,
    #[serde(default)]
    pub finished_at: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

impl ProviderInstallProgress {
    /// 0..=1 when progress is measurable.
    pub fn fraction(&self) -> Option<f32> {
        if let (Some(done), Some(total)) = (self.downloaded_bytes, self.total_bytes) {
            if total > 0 {
                return Some((done as f64 / total as f64).clamp(0.0, 1.0) as f32);
            }
        }
        self.percent.map(|p| (p / 100.0).clamp(0.0, 1.0) as f32)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInstallOption {
    pub kind: String,
    pub label: String,
    /// Replaces an existing copy in place rather than installing a first one.
    #[serde(default)]
    pub update: bool,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub blocked_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthMethod {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderLogin {
    pub command: String,
    pub shell: String,
    #[serde(default)]
    pub hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInfo {
    pub id: String,
    pub display_name: String,
    pub vendor: String,
    pub description: String,
    pub homepage: String,
    pub logo: String,
    pub brand_color: String,
    pub agent_alias: String,
    pub protocol: String,
    pub status: ProviderStatus,
    #[serde(default)]
    pub status_detail: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub min_version: Option<String>,
    #[serde(default)]
    pub latest_version: Option<String>,
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub install: Option<ProviderInstallOption>,
    #[serde(default)]
    pub login: Option<ProviderLogin>,
    #[serde(default)]
    pub auth_methods: Vec<ProviderAuthMethod>,
    #[serde(default)]
    pub progress: Option<ProviderInstallProgress>,
    #[serde(default)]
    pub model_count: u32,
    #[serde(default)]
    pub usage_limits: Option<Vec<UsageLimit>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionOptionKind {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub option_id: String,
    pub name: String,
    pub kind: PermissionOptionKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequest {
    pub request_id: String,
    pub session_id: String,
    #[serde(default)]
    pub subagent_id: Option<String>,
    pub provider_id: String,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub diff: Option<String>,
    pub options: Vec<PermissionOption>,
    pub created_at: String,
    /// Auto review escalated it: the reviewer's reason.
    #[serde(default)]
    pub review_reason: Option<String>,
    /// Who escalated it, e.g. "Strata reviewer".
    #[serde(default)]
    pub reviewer: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type")]
pub enum DaemonEvent {
    #[serde(rename = "session.updated")]
    SessionUpdated { session: SessionSummary },

    /// A session was deleted, by anyone: drop it from lists, panes and drafts.
    #[serde(rename = "session.deleted", rename_all = "camelCase")]
    SessionDeleted { session_id: String },

    #[serde(rename = "user.message", rename_all = "camelCase")]
    UserMessage {
        session_id: String,
        message: UserMessage,
        #[serde(default)]
        subagent_id: Option<String>,
    },

    #[serde(rename = "turn.started", rename_all = "camelCase")]
    TurnStarted {
        session_id: String,
        turn_id: String,
        agent: String,
        model: String,
        #[serde(default)]
        started_at: Option<String>,
        subagent_id: Option<String>,
    },

    #[serde(rename = "turn.usage", rename_all = "camelCase")]
    TurnUsage {
        session_id: String,
        turn_id: String,
        tokens_used: u64,
        #[serde(default)]
        usage_percent: Option<f64>,
        #[serde(default)]
        usage_label: Option<String>,
        #[serde(default)]
        subagent_id: Option<String>,
    },

    #[serde(rename = "turn.finished", rename_all = "camelCase")]
    TurnFinished {
        session_id: String,
        turn_id: String,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        perf: Option<TurnPerf>,
        #[serde(default)]
        started_at: Option<String>,
        #[serde(default)]
        finished_at: Option<String>,
        #[serde(default)]
        duration_ms: Option<u64>,
        #[serde(default)]
        tokens_used: Option<u64>,
        #[serde(default)]
        usage_percent: Option<f64>,
        #[serde(default)]
        usage_label: Option<String>,
        cache_stats: Option<CacheStats>,
        usage_limits: Option<Vec<UsageLimit>>,
        stopped: Option<bool>,
        error: Option<String>,
        subagent_id: Option<String>,
    },

    #[serde(rename = "thinking.delta", rename_all = "camelCase")]
    ThinkingDelta {
        session_id: String,
        turn_id: String,
        delta: String,
        subagent_id: Option<String>,
    },

    #[serde(rename = "section.delta", rename_all = "camelCase")]
    SectionDelta {
        session_id: String,
        section_id: String,
        display_path: String,
        delta: String,
        /// Who is writing it; daemons before this was sent have none.
        #[serde(default)]
        author: Option<SectionAuthor>,
        subagent_id: Option<String>,
    },

    #[serde(rename = "section.updated", rename_all = "camelCase")]
    SectionUpdated {
        session_id: String,
        section: ChatSection,
    },

    /// A streamed reply that will never be written (cut off at the token limit); remove it.
    #[serde(rename = "section.dropped", rename_all = "camelCase")]
    SectionDropped {
        session_id: String,
        section_id: String,
        subagent_id: Option<String>,
    },

    #[serde(rename = "section.pinned", rename_all = "camelCase")]
    SectionPinned {
        session_id: String,
        section_path: String,
        pinned: bool,
    },

    #[serde(rename = "tool.started", rename_all = "camelCase")]
    ToolStarted {
        session_id: String,
        tool: ToolRunInfo,
        subagent_id: Option<String>,
    },

    #[serde(rename = "tool.output", rename_all = "camelCase")]
    ToolOutput {
        session_id: String,
        tool_id: String,
        chunk: String,
        subagent_id: Option<String>,
    },

    #[serde(rename = "tool.backgrounded", rename_all = "camelCase")]
    ToolBackgrounded {
        session_id: String,
        tool_id: String,
        log_path: String,
        subagent_id: Option<String>,
    },

    #[serde(rename = "tool.finished", rename_all = "camelCase")]
    ToolFinished {
        session_id: String,
        tool: ToolRunInfo,
        subagent_id: Option<String>,
    },

    #[serde(rename = "subagent.spawned", rename_all = "camelCase")]
    SubagentSpawned {
        session_id: String,
        subagent_id: String,
        #[serde(default)]
        parent_subagent_id: Option<String>,
        #[serde(default)]
        title: Option<String>,
        model: String,
        #[serde(default)]
        display_name: Option<String>,
        #[serde(default)]
        effort: Option<ReasoningLevel>,
        prompt: String,
        #[serde(default)]
        created_at: Option<String>,
        #[serde(default)]
        vendor: Option<String>,
        #[serde(default)]
        agent_type: Option<String>,
    },

    #[serde(rename = "subagent.finished", rename_all = "camelCase")]
    SubagentFinished {
        session_id: String,
        subagent_id: String,
        summary: String,
        #[serde(default)]
        stopped: Option<bool>,
        #[serde(default)]
        closed_by_user: Option<bool>,
        error: Option<String>,
    },

    #[serde(rename = "terminal.data", rename_all = "camelCase")]
    TerminalData {
        session_id: String,
        terminal_id: String,
        data: String,
    },

    #[serde(rename = "terminal.exit", rename_all = "camelCase")]
    TerminalExit {
        session_id: String,
        terminal_id: String,
        exit_code: Option<i32>,
        #[serde(default)]
        run_id: Option<String>,
    },

    #[serde(rename = "compaction.started", rename_all = "camelCase")]
    CompactionStarted {
        session_id: String,
        #[serde(default)]
        started_at: Option<String>,
    },

    #[serde(rename = "compaction.finished", rename_all = "camelCase")]
    CompactionFinished {
        session_id: String,
        compacted_entries: u32,
        summary_preview: String,
        /// The divider to draw (absent when nothing was compacted).
        #[serde(default)]
        compaction: Option<CompactionInfo>,
        #[serde(default)]
        note: Option<String>,
    },

    #[serde(rename = "context.updated", rename_all = "camelCase")]
    ContextUpdated { session_id: String, usage: ContextUsage },

    /// `/clear` cut a session's context (or a subagent's): draw `compaction` there.
    #[serde(rename = "context.cleared", rename_all = "camelCase")]
    ContextCleared {
        session_id: String,
        #[serde(default)]
        subagent_id: Option<String>,
        compaction: CompactionInfo,
    },

    /// A default `/clear` started the conversation over (or its Undo brought it back): reload the session.
    #[serde(rename = "session.cleared", rename_all = "camelCase")]
    SessionCleared {
        session_id: String,
        #[serde(default)]
        subagent_id: Option<String>,
        archive_id: String,
        #[serde(default)]
        restored: Option<bool>,
    },

    /// A `/clear keep` was undone: its divider goes.
    #[serde(rename = "context.restored", rename_all = "camelCase")]
    ContextRestored {
        session_id: String,
        #[serde(default)]
        subagent_id: Option<String>,
        clear_id: String,
    },

    #[serde(rename = "note.injected", rename_all = "camelCase")]
    NoteInjected { session_id: String, note: String },

    #[serde(rename = "browser.command", rename_all = "camelCase")]
    BrowserCommand {
        request_id: String,
        session_id: String,
        #[serde(default)]
        subagent_id: Option<String>,
        action: String,
        #[serde(default)]
        tab_id: Option<String>,
        #[serde(default)]
        params: serde_json::Value,
    },

    #[serde(rename = "browser.updated", rename_all = "camelCase")]
    BrowserUpdated {
        session_id: String,
        browser: BrowserTabInfo,
    },

    #[serde(rename = "browser.closed", rename_all = "camelCase")]
    BrowserClosed {
        session_id: String,
        browser_id: String,
        tab_id: String,
    },

    #[serde(rename = "provider.updated")]
    ProviderUpdated { provider: ProviderInfo },

    #[serde(rename = "usage.updated")]
    UsageUpdated { usage: Vec<ProviderUsage> },

    #[serde(rename = "models.updated")]
    ModelsUpdated { models: Vec<ModelInfo> },

    #[serde(rename = "agentCommands.updated", rename_all = "camelCase")]
    AgentCommandsUpdated { provider: String, commands: Vec<AgentCommand> },

    #[serde(rename = "prompt.suggestion", rename_all = "camelCase")]
    PromptSuggestion { session_id: String, suggestion: Option<String> },

    #[serde(rename = "ask.created", rename_all = "camelCase")]
    AskCreated { session_id: String, ask: AskInfo },

    #[serde(rename = "ask.updated", rename_all = "camelCase")]
    AskUpdated { session_id: String, ask: AskInfo },

    #[serde(rename = "ask.answered", rename_all = "camelCase")]
    AskAnswered { session_id: String, ask: AskInfo },

    #[serde(rename = "permission.requested", rename_all = "camelCase")]
    PermissionRequested {
        session_id: String,
        request: PermissionRequest,
    },

    #[serde(rename = "permission.resolved", rename_all = "camelCase")]
    PermissionResolved {
        session_id: String,
        request_id: String,
        #[serde(default)]
        option_id: Option<String>,
    },

    #[serde(rename = "tab.command", rename_all = "camelCase")]
    TabCommand {
        request_id: String,
        session_id: String,
        action: String,
        #[serde(default)]
        tab_id: Option<String>,
        #[serde(default)]
        path: Option<String>,
    },

    #[serde(rename = "schedule.updated", rename_all = "camelCase")]
    ScheduleUpdated {
        session_id: String,
        schedule: ScheduleState,
    },

    /// An unread message was read, edited or retracted (`message` is `None` when retracted).
    #[serde(rename = "message.updated", rename_all = "camelCase")]
    MessageUpdated {
        session_id: String,
        #[serde(default)]
        subagent_id: Option<String>,
        message_id: String,
        #[serde(default)]
        message: Option<UserMessage>,
    },

    #[serde(rename = "remote.updated", rename_all = "camelCase")]
    RemoteUpdated { status: RemoteStatus },

    #[serde(rename = "approvals.updated", rename_all = "camelCase")]
    ApprovalsUpdated {
        enabled: bool,
        #[serde(default)]
        mode: Option<ApprovalMode>,
        #[serde(default)]
        session: Option<ApprovalsSessionChange>,
    },

    #[serde(rename = "licensing.updated", rename_all = "camelCase")]
    LicensingUpdated { licensing: Option<LicensingPreference> },

    #[serde(rename = "devices.updated", rename_all = "camelCase")]
    DevicesUpdated { devices: Vec<DeviceInfo> },

    #[serde(rename = "pair.completed", rename_all = "camelCase")]
    PairCompleted { device: DeviceInfo },

    #[serde(rename = "invites.updated", rename_all = "camelCase")]
    InvitesUpdated { invites: Vec<InviteInfo> },

    #[serde(rename = "access.revoked", rename_all = "camelCase")]
    AccessRevoked { reason: String },

    #[serde(rename = "access.changed", rename_all = "camelCase")]
    AccessChanged { principal: Principal },

    #[serde(rename = "settings.updated", rename_all = "camelCase")]
    SettingsUpdated { settings: DaemonSettingsInfo },

    #[serde(rename = "peers.updated", rename_all = "camelCase")]
    PeersUpdated { peers: Vec<PeerInfo> },

    #[serde(rename = "peer.install.progress", rename_all = "camelCase")]
    PeerInstallProgress {
        target: String,
        step: String,
        status: String,
        #[serde(default)]
        message: Option<String>,
    },

    #[serde(rename = "mcp.updated", rename_all = "camelCase")]
    McpUpdated { servers: Vec<McpServerInfo> },

    /// Owner only: every tip `tips.list` would return.
    #[serde(rename = "tips.updated", rename_all = "camelCase")]
    TipsUpdated { tips: Vec<TipInfo> },
}

/// Parses a `DaemonEvent` from a JSON value, returning `None` for unknown event
/// types so future daemon events never break older UI builds.
pub fn parse_daemon_event(val: serde_json::Value) -> Option<DaemonEvent> {
    serde_json::from_value::<DaemonEvent>(val).ok()
}

// ---------------------------------------------------------------------------
// Git (branch / worktree switcher)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktree {
    pub path: String,
    pub branch: Option<String>,
    #[serde(default)]
    pub head: String,
    #[serde(default)]
    pub is_main: bool,
    #[serde(default)]
    pub is_current: bool,
    #[serde(default)]
    pub locked: bool,
    #[serde(default)]
    pub prunable: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranch {
    pub name: String,
    #[serde(default)]
    pub is_current: bool,
    pub worktree_path: Option<String>,
    pub upstream: Option<String>,
    #[serde(default)]
    pub committed_at: i64,
    #[serde(default)]
    pub subject: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub cwd: Option<String>,
    pub is_repo: bool,
    pub root: Option<String>,
    #[serde(default)]
    pub prefix: String,
    pub main_root: Option<String>,
    #[serde(default)]
    pub is_linked_worktree: bool,
    pub branch: Option<String>,
    #[serde(default)]
    pub head: String,
    pub upstream: Option<String>,
    #[serde(default)]
    pub ahead: u32,
    #[serde(default)]
    pub behind: u32,
    #[serde(default)]
    pub dirty: u32,
    #[serde(default)]
    pub worktrees: Vec<GitWorktree>,
    #[serde(default)]
    pub branches: Vec<GitBranch>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn browser_tab_info_leaves_out_absent_fields() {
        // The daemon rejects `null` for these, and with it the whole `browser.opened`.
        let info = BrowserTabInfo {
            id: "b-0001".into(),
            tab_id: "s1:browser:b-0001".into(),
            session_id: "s1".into(),
            title: "Page".into(),
            url: "about:blank".into(),
            width: None,
            height: None,
            ephemeral: Some(false),
            paused: None,
            created_at: "2026-12-08T00:00:00Z".into(),
        };
        let v = serde_json::to_value(&info).unwrap();
        for key in ["width", "height", "paused"] {
            assert!(v.get(key).is_none(), "{key} should be left out");
        }
        assert_eq!(v["ephemeral"], json!(false));
        let back: BrowserTabInfo = serde_json::from_value(v).unwrap();
        assert_eq!(back.width, None);
    }

    #[test]
    fn a_running_tool_says_whether_it_can_move_to_the_background() {
        let base = json!({
            "id": "sh-1", "sessionId": "s1", "tool": "bash", "title": "Build", "status": "running",
            "startedAt": "2026-12-16T00:00:00Z",
        });
        let plain: ToolRunInfo = serde_json::from_value(base.clone()).unwrap();
        assert!(!plain.can_background);
        let mut movable = base;
        movable["canBackground"] = json!(true);
        let movable: ToolRunInfo = serde_json::from_value(movable).unwrap();
        assert!(movable.can_background);
    }

    #[test]
    fn claude_subagents_say_so() {
        // `subagent.spawned` and the session detail carry it, so the tab's composer knows.
        let ev: DaemonEvent = serde_json::from_value(json!({
            "type": "subagent.spawned", "sessionId": "s1", "subagentId": "a1", "model": "claude-code/default",
            "prompt": "p", "vendor": "claude-code", "agentType": "general-purpose",
        }))
        .unwrap();
        assert!(matches!(ev, DaemonEvent::SubagentSpawned { vendor: Some(v), agent_type: Some(t), .. } if v == "claude-code" && t == "general-purpose"));
        let sub: SubagentDetail = serde_json::from_value(json!({
            "id": "a1", "sessionId": "s1", "title": "Run echo", "model": "m", "prompt": "p",
            "status": "running", "createdAt": "2026-12-13T00:00:00Z", "vendor": "claude-code",
        }))
        .unwrap();
        assert_eq!(sub.vendor.as_deref(), Some("claude-code"));
        let plain: SubagentDetail = serde_json::from_value(json!({
            "id": "t1", "sessionId": "s1", "title": "T", "model": "m", "prompt": "p",
            "status": "running", "createdAt": "2026-12-13T00:00:00Z",
        }))
        .unwrap();
        assert!(plain.vendor.is_none());
    }

    #[test]
    fn deserializes_session_deleted() {
        let ev: DaemonEvent =
            serde_json::from_value(json!({ "type": "session.deleted", "sessionId": "@dev1/abc" })).unwrap();
        assert!(matches!(ev, DaemonEvent::SessionDeleted { session_id } if session_id == "@dev1/abc"));
    }

    #[test]
    fn deserializes_tips_and_picks_one() {
        let ev = parse_daemon_event(json!({
            "type": "tips.updated",
            "tips": [
                { "id": "dev1", "key": "autostart:strata", "title": "Start strata when you sign in?",
                  "why": "It's answering at 127.0.0.1:8080, but nothing starts it after a restart.",
                  "action": { "label": "Start at sign-in", "command": "schtasks /Change /TN \\strata-gsq /ENABLE" },
                  "state": "open", "createdAt": "2026-12-09T10:00:05Z" },
                { "id": "ran", "key": "claude-update:2.1.302", "title": "Update Claude Code?",
                  "state": "failed", "createdAt": "2026-12-09T10:00:00Z",
                  "result": { "ok": false, "exitCode": 5, "output": "Access is denied.", "finishedAt": "x" } }
            ]
        }));
        let Some(DaemonEvent::TipsUpdated { tips }) = ev else { panic!("wrong variant") };
        assert_eq!(tips[0].action.as_ref().unwrap().command, "schtasks /Change /TN \\strata-gsq /ENABLE");
        assert_eq!(tips[1].result.as_ref().unwrap().exit_code, Some(5));
        // One, in any session on this device, never a linked one's: a run's outcome first, then the newest.
        assert!(device_tip(&tips, Some("@laptop/s1")).is_none());
        assert!(device_tip(&tips, None).is_none());
        assert_eq!(device_tip(&tips, Some("s9")).map(|t| t.id.as_str()), Some("ran"));
        assert_eq!(device_tip(&tips[..1], Some("s9")).map(|t| t.id.as_str()), Some("dev1"));
        assert!(device_tip(&[], Some("s9")).is_none());
        // An endpoint's autostart round-trips; one without it doesn't send null (that would clear it).
        let ep: OpenAICompatEndpointInfo = serde_json::from_value(json!({
            "name": "strata", "baseUrl": "http://127.0.0.1:8080/v1", "hasApiKey": false,
            "autostart": { "kind": "scheduled-task", "name": "\\strata-gsq" }
        }))
        .unwrap();
        assert_eq!(ep.autostart.as_ref().map(|a| a.name.as_str()), Some("\\strata-gsq"));
        let plain = OpenAICompatEndpointInfo { autostart: None, ..ep };
        assert!(serde_json::to_value(&plain).unwrap().get("autostart").is_none());
    }

    #[test]
    fn deserializes_ask_events() {
        let ev: DaemonEvent = serde_json::from_value(json!({
            "type": "ask.answered",
            "sessionId": "s1",
            "ask": {
                "id": "abcd23",
                "sessionId": "s1",
                "subagentId": "sub1",
                "questions": [{
                    "question": "Which database?",
                    "header": "Database",
                    "multiSelect": false,
                    "options": [
                        { "label": "SQLite", "description": "File", "preview": "db" },
                        { "label": "Postgres", "description": "Server" }
                    ]
                }],
                "status": "answered",
                "background": true,
                "createdAt": "2026-01-01T00:00:00Z",
                "answers": { "Which database?": ["SQLite"] },
                "notes": { "Which database?": "keep it simple" },
                "path": "~/.chat/s1/sub-sub1/ask-abcd23.md"
            }
        }))
        .unwrap();
        let DaemonEvent::AskAnswered { session_id, ask } = ev else { panic!("wrong variant") };
        assert_eq!(session_id, "s1");
        assert_eq!(ask.status, AskStatus::Answered);
        assert_eq!(ask.subagent_id.as_deref(), Some("sub1"));
        assert_eq!(ask.questions[0].options[0].preview.as_deref(), Some("db"));
        assert_eq!(ask.answers.unwrap()["Which database?"], vec!["SQLite".to_string()]);
    }

    #[test]
    fn deserializes_access_and_queue_types() {
        let hello: AuthHelloResult = serde_json::from_value(json!({
            "principal": {
                "id": "owner",
                "kind": "owner",
                "name": "cayde",
                "deviceId": "dev-1"
            },
            "protocolVersion": 1,
            "host": "workstation"
        }))
        .expect("AuthHelloResult");
        assert_eq!(hello.principal.kind, AuthorKind::Owner);
        assert_eq!(hello.protocol_version, 1);
        assert_eq!(hello.host, "workstation");

        let pairing: PairingCode = serde_json::from_value(json!({
            "code": "ABCD-EFGH",
            "expiresAt": "2026-12-06T18:15:00Z",
            "addresses": ["ws://127.0.0.1:4789"]
        }))
        .expect("PairingCode");
        assert_eq!(pairing.code, "ABCD-EFGH");
        assert_eq!(pairing.addresses.len(), 1);

        let dev_ev = parse_daemon_event(json!({
            "type": "pair.completed",
            "device": {
                "id": "d-1",
                "name": "iPhone",
                "kind": "phone",
                "createdAt": "2026-12-06T18:10:00Z",
                "online": true
            }
        }))
        .expect("pair.completed");
        assert!(matches!(dev_ev, DaemonEvent::PairCompleted { .. }));

        let rev_ev = parse_daemon_event(json!({
            "type": "access.revoked",
            "reason": "device_revoked"
        }))
        .expect("access.revoked");
        assert!(matches!(rev_ev, DaemonEvent::AccessRevoked { .. }));

        let msg: UserMessage = serde_json::from_value(json!({
            "id": "m-1",
            "text": "hi",
            "mentions": [],
            "timestamp": "2026-12-06T18:10:00Z",
            "author": { "id": "inv-1", "kind": "guest", "name": "Alex" },
            "steered": true
        }))
        .expect("UserMessage");
        assert!(msg.steered);
        assert_eq!(msg.author.as_ref().map(|a| a.name.as_str()), Some("Alex"));
        assert!(!msg.no_follow_up);
    }

    #[test]
    fn messages_sent_without_follow_up_show_ticks_but_no_send_now() {
        let mut msg: UserMessage = serde_json::from_value(json!({
            "id": "m-2",
            "text": "fyi",
            "mentions": [],
            "timestamp": "2026-12-06T18:10:00Z",
            "delivery": "unread",
            "noFollowUp": true
        }))
        .expect("UserMessage");
        assert!(msg.no_follow_up);
        assert!(msg.shows_delivery_ticks());
        assert!(!msg.can_send_now());
        msg.no_follow_up = false;
        assert!(msg.can_send_now());
        msg.no_follow_up = true;
        msg.delivery = Some(DeliveryState::Read);
        msg.read_at = Some("2026-12-06T18:12:00Z".into());
        assert!(msg.shows_delivery_ticks());
    }

    #[test]
    fn parses_mesh_types_and_session_refs() {
        // A version 1 daemon's hello still parses; a version 2 one carries capabilities and identity.
        let v2: AuthHelloResult = serde_json::from_value(json!({
            "principal": { "id": "owner", "kind": "owner", "name": "me" },
            "protocolVersion": 2,
            "host": "laptop",
            "capabilities": ["mesh"],
            "identity": { "teacode": true, "version": "0.1.0", "protocol": 2,
                          "deviceId": "dev-1", "deviceName": "laptop", "os": "win32" }
        }))
        .expect("v2 hello");
        assert_eq!(v2.protocol_version, PROTOCOL_VERSION);
        assert!(v2.has_capability("mesh"));
        assert_eq!(v2.identity.as_ref().map(|i| i.device_id.as_str()), Some("dev-1"));

        assert_eq!(
            parse_session_ref("@dev-1/abc"),
            Some(SessionRef { device_id: Some("dev-1".into()), session_id: "abc".into() })
        );
        assert_eq!(parse_session_ref("abc").and_then(|r| r.device_id), None);
        assert!(parse_session_ref("@dev-1/../x").is_none());
        assert!(parse_session_ref("a/b").is_none());
        assert_eq!(format_session_ref(Some("dev-1"), "abc"), "@dev-1/abc");

        let ev = parse_daemon_event(json!({
            "type": "peers.updated",
            "peers": [{ "deviceId": "dev-2", "name": "coi-sim", "os": "win32",
                        "tailscale": { "dnsName": "coi-sim.ts.net", "ips": ["100.1.2.3"], "online": true },
                        "teacode": null, "ssh": { "alias": "coi-sim", "host": "coi-sim", "installable": true },
                        "state": "installable", "sameUser": true }]
        }));
        match ev {
            Some(DaemonEvent::PeersUpdated { peers }) => {
                assert_eq!(peers[0].state, PeerLinkState::Installable);
                assert!(peers[0].teacode.is_none());
            }
            other => panic!("unexpected {other:?}"),
        }
        let ev = parse_daemon_event(json!({
            "type": "mcp.updated",
            "servers": [{ "id": "claude:blender", "name": "blender", "device": { "id": "dev-1", "name": "pc" },
                          "source": "claude", "transport": "stdio", "command": "uvx", "enabled": true,
                          "status": "ready", "tools": [{ "name": "get_scene_info" }] }]
        }));
        assert!(matches!(ev, Some(DaemonEvent::McpUpdated { servers }) if servers[0].tools.len() == 1));
        let summary: SessionSummary = serde_json::from_value(json!({
            "id": "@dev-2/s1", "title": "t", "createdAt": "x", "updatedAt": "x", "pinnedSections": [],
            "activeAgents": [], "delegateUnlocked": false, "runningTools": 0, "runningSubagents": 0,
            "device": { "id": "dev-2", "name": "coi-sim" }
        }))
        .expect("peer summary");
        assert_eq!(summary.device.map(|d| d.name), Some("coi-sim".into()));
    }

    #[test]
    fn unknown_events_are_ignored_gracefully() {
        let ev = parse_daemon_event(json!({
            "type": "future.unknown.event",
            "foo": "bar"
        }));
        assert!(ev.is_none());
    }

    #[test]
    fn parses_schedule_delivery_and_remote_events() {
        let ev = parse_daemon_event(serde_json::json!({
            "type": "schedule.updated",
            "sessionId": "s1",
            "schedule": { "items": [{
                "id": "sch1", "text": "hi", "createdAt": "2026-12-06T00:00:00Z",
                "author": { "id": "owner", "kind": "owner", "name": "me" },
                "trigger": { "kind": "delay", "minutes": 25 },
                "fireAt": "2026-12-06T00:25:00Z"
            }, {
                "id": "sch2", "text": "later", "createdAt": "2026-12-06T00:00:00Z",
                "author": { "id": "owner", "kind": "owner", "name": "me" },
                "trigger": { "kind": "usageReset" }, "state": "missed"
            }], "paused": false }
        }));
        match ev {
            Some(DaemonEvent::ScheduleUpdated { schedule, .. }) => {
                assert_eq!(schedule.items[0].trigger, ScheduleTrigger::Delay { minutes: 25 });
                assert_eq!(schedule.items[1].trigger, ScheduleTrigger::UsageReset { agent: None });
                assert_eq!(schedule.items[1].state, ScheduleItemState::Missed);
            }
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(
            serde_json::to_value(ScheduleTrigger::TurnEnd).unwrap(),
            serde_json::json!({ "kind": "turnEnd" })
        );
        let ev = parse_daemon_event(serde_json::json!({
            "type": "message.updated", "sessionId": "s1", "messageId": "m1",
            "message": { "id": "m1", "text": "x", "mentions": [], "timestamp": "t",
                         "delivery": "read", "readAt": "t2" }
        }));
        match ev {
            Some(DaemonEvent::MessageUpdated { message: Some(m), .. }) => {
                assert!(!m.is_unread());
                assert!(m.shows_delivery_ticks());
            }
            other => panic!("unexpected {other:?}"),
        }
        let msg = |extra: serde_json::Value| -> UserMessage {
            let mut v = serde_json::json!({ "id": "m", "text": "x", "mentions": [], "timestamp": "t" });
            v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            serde_json::from_value(v).unwrap()
        };
        assert!(!msg(serde_json::json!({})).shows_delivery_ticks());
        assert!(!msg(serde_json::json!({ "delivery": "read" })).shows_delivery_ticks());
        assert!(msg(serde_json::json!({ "delivery": "unread" })).shows_delivery_ticks());
        let queued = msg(serde_json::json!({ "delivery": "queued" }));
        assert!(queued.is_queued() && !queued.is_unread() && queued.shows_delivery_ticks());
        let ev = parse_daemon_event(serde_json::json!({
            "type": "remote.updated",
            "status": { "tailscale": { "installed": true, "running": true, "dnsName": "pc.ts.net" },
                        "serve": { "active": true, "url": "https://pc.ts.net" },
                        "share": { "active": false } }
        }));
        assert!(matches!(ev, Some(DaemonEvent::RemoteUpdated { status }) if status.serve.active));
    }

    #[test]
    fn session_folder_reads_home_and_blank_as_no_folder() {
        assert_eq!(session_folder(Some(" /work/proj ")), Some("/work/proj"));
        assert_eq!(session_folder(Some("~")), None);
        assert_eq!(session_folder(Some("  ")), None);
        assert_eq!(session_folder(None), None);
    }

    #[test]
    fn a_new_session_carries_its_pending_folder() {
        let s: SessionSummary = serde_json::from_value(serde_json::json!({
            "id": "s1", "title": "t", "pendingCwd": "~/teacode/s1",
            "createdAt": "2026-12-08T10:00:00Z", "updatedAt": "2026-12-08T10:00:00Z",
            "pinnedSections": [], "activeAgents": [], "delegateUnlocked": false,
            "runningTools": 0, "runningSubagents": 0
        }))
        .unwrap();
        assert_eq!(s.cwd, None);
        assert_eq!(s.pending_cwd.as_deref(), Some("~/teacode/s1"));
        assert!(!s.cwd_auto);
        assert_eq!(s.folder(), None);
    }
}