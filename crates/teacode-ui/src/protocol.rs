#![allow(dead_code)]

use serde::{Deserialize, Serialize};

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
}

impl ModelInfo {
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
    #[serde(default)]
    pub added_lines: Option<u32>,
    #[serde(default)]
    pub removed_lines: Option<u32>,
    #[serde(default)]
    pub line_range: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    pub exit_code: Option<i32>,
    pub started_at: String,
    pub finished_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub title: String,
    pub cwd: Option<String>,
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
    /// Scheduled messages queued to send in this session.
    #[serde(default)]
    pub scheduled_count: u32,
    /// The latest turn or subagent ended in an error.
    #[serde(default)]
    pub has_error: bool,
    /// The session has a live guest invite or shared link.
    #[serde(default)]
    pub shared: bool,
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
}

impl UserMessage {
    pub fn is_unread(&self) -> bool {
        self.delivery == Some(DeliveryState::Unread)
    }

    /// Delivery ticks only say something for messages that waited: unread now,
    /// or read later (`read_at`). A message that started a turn shows its time only.
    pub fn shows_delivery_ticks(&self) -> bool {
        self.is_unread() || self.read_at.is_some()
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentDetail {
    pub id: String,
    pub session_id: String,
    pub title: String,
    pub model: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub effort: Option<ReasoningLevel>,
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabInfo {
    pub id: String,
    pub tab_id: String,
    pub session_id: String,
    pub title: String,
    pub url: String,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    #[serde(default)]
    pub ephemeral: Option<bool>,
    #[serde(default)]
    pub paused: Option<bool>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    pub id: String,
    pub title: String,
    pub cwd: Option<String>,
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
    pub has_interrupted_work: bool,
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
    /// Vendor agents ask before running tools. Off by default; toggled with /approvals.
    #[serde(default)]
    pub approvals: bool,
    /// Saved concrete model & reasoning preference for the Licensing subagent.
    #[serde(default)]
    pub licensing: Option<LicensingPreference>,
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
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type")]
pub enum DaemonEvent {
    #[serde(rename = "session.updated")]
    SessionUpdated { session: SessionSummary },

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
        subagent_id: Option<String>,
    },

    #[serde(rename = "section.updated", rename_all = "camelCase")]
    SectionUpdated {
        session_id: String,
        section: ChatSection,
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
        title: Option<String>,
        model: String,
        #[serde(default)]
        display_name: Option<String>,
        #[serde(default)]
        effort: Option<ReasoningLevel>,
        prompt: String,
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
    CompactionStarted { session_id: String },

    #[serde(rename = "compaction.finished", rename_all = "camelCase")]
    CompactionFinished {
        session_id: String,
        compacted_entries: u32,
        summary_preview: String,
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

    #[serde(rename = "models.updated")]
    ModelsUpdated { models: Vec<ModelInfo> },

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
    ApprovalsUpdated { enabled: bool },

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
        let ev = parse_daemon_event(serde_json::json!({
            "type": "remote.updated",
            "status": { "tailscale": { "installed": true, "running": true, "dnsName": "pc.ts.net" },
                        "serve": { "active": true, "url": "https://pc.ts.net" },
                        "share": { "active": false } }
        }));
        assert!(matches!(ev, Some(DaemonEvent::RemoteUpdated { status }) if status.serve.active));
    }
}