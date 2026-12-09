//! Approval modes and reviewers: the mirror of `ApprovalModeSchema`,
//! `ReviewerConfigSchema`, `ApprovalsInfoSchema` and `ToolReviewSchema` in
//! packages/protocol/src/messages.ts.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// How much an agent does on its own (see `ApprovalModeSchema`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalMode {
    /// No gating, no sandbox. The default.
    #[default]
    Unrestricted,
    /// Auto review: a reviewer decides each action.
    Auto,
    /// Manual approvals: every gated action waits for the user.
    Manual,
}

impl ApprovalMode {
    pub const ALL: [ApprovalMode; 3] = [ApprovalMode::Unrestricted, ApprovalMode::Auto, ApprovalMode::Manual];

    pub fn label(self) -> &'static str {
        match self {
            ApprovalMode::Unrestricted => "Unrestricted",
            ApprovalMode::Auto => "Auto review",
            ApprovalMode::Manual => "Manual approvals",
        }
    }

    /// One line under the label in the picker.
    pub fn blurb(self) -> &'static str {
        match self {
            ApprovalMode::Unrestricted => "No checks. teacode's default.",
            ApprovalMode::Auto => "A reviewer allows safe actions, asks you about the rest.",
            ApprovalMode::Manual => "Every action waits for you.",
        }
    }

    pub fn wire(self) -> &'static str {
        match self {
            ApprovalMode::Unrestricted => "unrestricted",
            ApprovalMode::Auto => "auto",
            ApprovalMode::Manual => "manual",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewerModel {
    pub provider: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewerConfig {
    /// "own" (the agent's own reviewer) or "teacode".
    pub engine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ReviewerModel>,
    /// "teacode" or "claude-code".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<String>,
}

impl Default for ReviewerConfig {
    fn default() -> Self {
        Self { engine: "own".into(), model: None, rules: None }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalsConfig {
    #[serde(default)]
    pub mode: ApprovalMode,
    #[serde(default)]
    pub agent_modes: BTreeMap<String, ApprovalMode>,
    #[serde(default)]
    pub reviewer: ReviewerConfig,
    #[serde(default)]
    pub agent_reviewers: BTreeMap<String, ReviewerConfig>,
    #[serde(default)]
    pub protected_processes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalAgentInfo {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub own_reviewer: Option<String>,
    /// Its own reviewer takes no model (Codex's guardian): model choices are greyed out, and this says why.
    #[serde(default)]
    pub model_note: Option<String>,
    /// Why its own reviewer can't run as set up (e.g. Claude Code too old); teacode's stands in.
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionApprovals {
    pub session_id: String,
    pub agent_id: String,
    #[serde(default)]
    pub mode: Option<ApprovalMode>,
    #[serde(default)]
    pub reviewer: Option<ReviewerConfig>,
    pub effective_mode: ApprovalMode,
    pub reviewer_label: String,
    #[serde(default)]
    pub reviewer_note: Option<String>,
}

/// `approvals.get` / `approvals.set` / `approvals.configure` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalsInfo {
    #[serde(default)]
    pub enabled: bool,
    pub config: ApprovalsConfig,
    #[serde(default)]
    pub agents: Vec<ApprovalAgentInfo>,
    #[serde(default)]
    pub session: Option<SessionApprovals>,
}

/// How a tool call was reviewed before it ran (absent in Unrestricted).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolReview {
    /// "teacode", "user", "claude-code", "codex".
    pub by: String,
    #[serde(default)]
    pub model: Option<String>,
    /// "allow", "deny" or "ask".
    pub decision: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub ms: Option<f64>,
    #[serde(default)]
    pub cached: bool,
    #[serde(default)]
    pub fast_path: Option<String>,
}

impl ToolReview {
    pub fn denied(&self) -> bool {
        self.decision == "deny"
    }

    /// "Strata reviewer", "Claude Code's classifier"... (reviewerLabel in the daemon's permissions.ts).
    pub fn reviewer_label(&self) -> String {
        match self.by.as_str() {
            "teacode" => self.model.as_ref().map(|m| format!("{m} reviewer")).unwrap_or_else(|| "teacode reviewer".into()),
            "user" => "You".into(),
            "claude-code" => "Claude Code's classifier".into(),
            "codex" => "Codex auto-review".into(),
            other => self.model.clone().unwrap_or_else(|| other.to_string()),
        }
    }

    /// "Strata reviewer · 210 ms" (or "· cached", "· read-only").
    pub fn detail(&self) -> String {
        format!("{}{}", self.reviewer_label(), self.tail())
    }

    /// "Approved by Strata reviewer · 210 ms" (or "· cached", "· read-only").
    pub fn summary(&self) -> String {
        let verb = match self.decision.as_str() {
            "deny" => "Denied by",
            "ask" => "Asked you via",
            _ => "Approved by",
        };
        format!("{verb} {}", self.detail())
    }

    fn tail(&self) -> String {
        if let Some(fp) = &self.fast_path {
            format!(" · {fp}")
        } else if self.cached {
            " · cached".to_string()
        } else if let Some(ms) = self.ms {
            format!(" · {} ms", ms.round() as i64)
        } else {
            String::new()
        }
    }
}

/// One session's mode change in `approvals.updated`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ApprovalsSessionChange {
    pub id: String,
    pub mode: ApprovalMode,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modes_round_trip_and_info_parses() {
        let info: ApprovalsInfo = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "config": { "mode": "auto", "agentModes": { "codex": "manual" }, "reviewer": { "engine": "own" }, "agentReviewers": {}, "protectedProcesses": [] },
            "agents": [{ "id": "teacode", "label": "teacode" }],
            "session": { "sessionId": "s", "agentId": "teacode", "effectiveMode": "manual", "reviewerLabel": "teacode reviewer" }
        }))
        .unwrap();
        assert_eq!(info.config.mode, ApprovalMode::Auto);
        assert_eq!(info.config.agent_modes.get("codex"), Some(&ApprovalMode::Manual));
        assert_eq!(info.session.unwrap().effective_mode, ApprovalMode::Manual);
        assert_eq!(serde_json::to_value(ApprovalMode::Unrestricted).unwrap(), "unrestricted");
    }

    #[test]
    fn review_summary_reads_short() {
        let r = ToolReview { by: "teacode".into(), model: Some("Strata".into()), decision: "allow".into(), reason: None, ms: Some(210.4), cached: false, fast_path: None };
        assert_eq!(r.summary(), "Approved by Strata reviewer · 210 ms");
        let ro = ToolReview { fast_path: Some("read-only".into()), ..r.clone() };
        assert_eq!(ro.summary(), "Approved by Strata reviewer · read-only");
    }
}
