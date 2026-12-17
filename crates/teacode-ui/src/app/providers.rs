//! Native agent providers in the UI: vendor logos, the setup card that sits
//! above the composer while the targeted agent still needs installing or
//! signing in to, and approval cards for vendor-run tool calls.

use super::*;
use crate::protocol::{
    PermissionOptionKind, PermissionRequest, ProviderInfo, ProviderInstallPhase, ProviderStatus,
};
use crate::svg_anim::{rasterize_svg_at, rasterize_svg_at_grey};

/// Official vendor marks (see `assets/providers/NOTICE.md`).
const LOGOS: &[(&str, &[u8])] = &[
    ("anthropic", include_bytes!("../../assets/providers/anthropic.svg")),
    ("antigravity", include_bytes!("../../assets/providers/antigravity.svg")),
    ("claude", include_bytes!("../../assets/providers/claude.svg")),
    ("cline", include_bytes!("../../assets/providers/cline.svg")),
    ("codebuddy", include_bytes!("../../assets/providers/codebuddy.svg")),
    ("codex", include_bytes!("../../assets/providers/codex.svg")),
    ("copilot", include_bytes!("../../assets/providers/copilot.svg")),
    ("cursor", include_bytes!("../../assets/providers/cursor.svg")),
    ("deepseek", include_bytes!("../../assets/providers/deepseek.svg")),
    ("devin", include_bytes!("../../assets/providers/devin.svg")),
    ("droid", include_bytes!("../../assets/providers/droid.svg")),
    ("dsh", include_bytes!("../../assets/providers/dsh.svg")),
    ("gemini", include_bytes!("../../assets/providers/gemini.svg")),
    ("google", include_bytes!("../../assets/providers/google.svg")),
    ("goose", include_bytes!("../../assets/providers/goose.svg")),
    ("grok", include_bytes!("../../assets/providers/grok.svg")),
    ("groq", include_bytes!("../../assets/providers/groq.svg")),
    ("hermes", include_bytes!("../../assets/providers/hermes.svg")),
    ("kilo", include_bytes!("../../assets/providers/kilo.svg")),
    ("kimi", include_bytes!("../../assets/providers/kimi.svg")),
    ("kiro", include_bytes!("../../assets/providers/kiro.svg")),
    ("mimo", include_bytes!("../../assets/providers/mimo.svg")),
    ("mistral", include_bytes!("../../assets/providers/mistral.svg")),
    ("ollama", include_bytes!("../../assets/providers/ollama.svg")),
    ("omp", include_bytes!("../../assets/providers/omp.svg")),
    ("openai", include_bytes!("../../assets/providers/openai.svg")),
    ("opencode", include_bytes!("../../assets/providers/opencode.svg")),
    ("openrouter", include_bytes!("../../assets/providers/openrouter.svg")),
    ("qoder-cn", include_bytes!("../../assets/providers/qoder-cn.svg")),
    ("qwen-code", include_bytes!("../../assets/providers/qwen-code.svg")),
    ("xai", include_bytes!("../../assets/providers/xai.svg")),
];

/// Raster size for logos: enough for 2-3x displays at the sizes we draw.
const LOGO_RASTER_PX: u32 = 96;

/// UI state for providers, kept on `TeaCodeApp`.
#[derive(Default)]
pub(super) struct ProviderUiState {
    pub providers: Vec<ProviderInfo>,
    /// Open approval prompts from vendor agents, oldest first.
    pub permissions: Vec<PermissionRequest>,
    /// The provider the user last acted on (install, sign in) keeps its card
    /// visible until dismissed, even after the mention is gone.
    pub focus: Option<String>,
    /// Cards closed with ×, per provider and status, so a later status change shows them again.
    pub dismissed: std::collections::HashSet<(String, ProviderStatus)>,
    /// Providers whose installer log is expanded.
    pub log_open: std::collections::HashSet<String>,
    /// Sign-in terminals: terminal id -> provider id, so we re-check when one exits.
    pub login_terminals: HashMap<String, String>,
    /// Sign-in runs whose terminal id hasn't come back yet: run key -> provider id.
    pub login_runs: HashMap<String, String>,
    pub logo_cache: RefCell<HashMap<(String, u32), Option<Arc<RenderImage>>>>,
}

fn rgb_hex(color: &str) -> Option<Rgba> {
    let hex = color.trim().trim_start_matches('#');
    if hex.len() != 6 {
        return None;
    }
    u32::from_str_radix(hex, 16).ok().map(gpui::rgb)
}

fn color_key(c: Rgba) -> u32 {
    let to = |v: f32| (v.clamp(0.0, 1.0) * 255.0).round() as u32;
    (to(c.r) << 16) | (to(c.g) << 8) | to(c.b)
}

/// Logo key for API providers that aren't in the native catalog.
fn fallback_logo_key(provider: &str) -> Option<&'static str> {
    Some(match provider.to_ascii_lowercase().as_str() {
        "anthropic" => "anthropic",
        "openai" | "azure-openai" | "openai-codex" => "openai",
        "google" | "google-vertex" | "gemini" => "google",
        "agy" => "antigravity",
        "xai" => "xai",
        "deepseek" => "deepseek",
        "mistral" => "mistral",
        "openrouter" => "openrouter",
        "groq" => "groq",
        "ollama" => "ollama",
        "github-copilot" => "copilot",
        _ => return None,
    })
}

/// A provider's vendor mark (SVG) without the app's provider list: the id
/// itself when it names a mark, else the API-provider fallback. For toasts.
/// Each provider's logo key from the daemon's catalog (`ProviderInfo::logo`), so
/// code without the app (toasts) picks the same mark the chat shows.
static CATALOG_LOGOS: std::sync::Mutex<Vec<(String, String)>> = std::sync::Mutex::new(Vec::new());

/// The logo key the chat uses for `provider`: the catalog's, else the built-in fallback.
pub(crate) fn provider_logo_key(provider: &str) -> Option<String> {
    let effective = match provider.strip_prefix("remote:") {
        Some(rest) => rest.split_once(':').map(|(_, p)| p).unwrap_or(provider),
        None => provider,
    };
    let from_catalog = CATALOG_LOGOS
        .lock()
        .ok()
        .and_then(|m| m.iter().find(|(id, _)| id == effective).map(|(_, k)| k.clone()));
    from_catalog
        .or_else(|| LOGOS.iter().any(|(k, _)| *k == effective).then(|| effective.to_string()))
        .or_else(|| fallback_logo_key(effective).map(str::to_string))
        .filter(|k| LOGOS.iter().any(|(l, _)| l == k))
}

/// The SVG of the mark the chat shows for `provider`.
pub(crate) fn provider_logo_svg(provider: &str) -> Option<&'static [u8]> {
    let key = provider_logo_key(provider)?;
    LOGOS.iter().find(|(k, _)| *k == key).map(|(_, b)| *b)
}

fn fmt_bytes(n: u64) -> String {
    const MB: f64 = 1024.0 * 1024.0;
    if n as f64 >= MB {
        format!("{:.1} MB", n as f64 / MB)
    } else {
        format!("{} KB", (n / 1024).max(1))
    }
}

fn monogram(name: &str, color: Rgba, size: f32) -> AnyElement {
    div()
        .flex_shrink_0()
        .size(px(size))
        .rounded(px(size * 0.28))
        .bg(tint(color, 0.18))
        .border_1()
        .border_color(tint(color, 0.45))
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(size * 0.52))
        .font_weight(FontWeight::BOLD)
        .text_color(color)
        .child(name.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default())
        .into_any_element()
}

/// A setup or approval card's button: the shared action-button shape at
/// `CONTROL` height (these cards sit on the composer), tinted with the
/// provider's brand colour when primary. The glyph leads the label.
pub(super) fn button(id: impl Into<SharedString>, glyph: Option<Icon>, label: impl Into<SharedString>, primary: bool, brand: Rgba) -> StatefulHoverDiv {
    let (id, label): (SharedString, SharedString) = (id.into(), label.into());
    let glyph_color = if primary { colors::TEXT_PRIMARY() } else { colors::TEXT_SECONDARY() };
    div()
        .id(id)
        .flex_shrink_0()
        .h(px(scale::CONTROL))
        .px(px(10.))
        .rounded(px(scale::RADIUS))
        .cursor_pointer()
        .active(|s| s.opacity(0.75))
        .text_size(px(12.))
        .font_weight(FontWeight::MEDIUM)
        .flex()
        .items_center()
        .justify_center()
        .gap(px(6.))
        .when_some(glyph, move |d, g| d.child(icon(g, scale::ICON_SM, glyph_color)))
        .when(primary, |d| {
            d.bg(tint(brand, 0.22))
                .border_1()
                .border_color(tint(brand, 0.55))
                .text_color(colors::TEXT_PRIMARY())
                .hover(|s| s.bg(tint(brand, 0.32)))
        })
        .when(!primary, |d| {
            d.border_1()
                .border_color(colors::BORDER_SUBTLE())
                .text_color(colors::TEXT_SECONDARY())
                .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
        })
        .child(label)
}

impl TeaCodeApp {
    // ---- Data --------------------------------------------------------------

    pub(super) fn provider_info(&self, id: &str) -> Option<&ProviderInfo> {
        self.provider_ui.providers.iter().find(|p| p.id == id)
    }

    /// Display name for a provider id: the name its server gives it (an owner's
    /// endpoint is named in Devices), else the catalog's, else the id upper-cased.
    pub(super) fn provider_label(&self, id: &str) -> String {
        if let Some(label) = self
            .models
            .iter()
            .find(|m| m.provider == id && m.provider_label.is_some())
            .and_then(|m| m.provider_label.clone())
        {
            return label;
        }
        match self.provider_info(id) {
            Some(p) => p.display_name.clone(),
            None => match id.to_ascii_lowercase().as_str() {
                "agy" => "Antigravity".into(),
                "openai" => "OpenAI".into(),
                "xai" => "xAI".into(),
                "openrouter" => "OpenRouter".into(),
                "deepseek" => "DeepSeek".into(),
                _ => capitalize(id),
            },
        }
    }

    pub(super) fn provider_brand(&self, id: &str) -> Rgba {
        self.provider_info(id)
            .and_then(|p| rgb_hex(&p.brand_color))
            .unwrap_or_else(|| provider_color(id))
    }

    pub(super) fn upsert_provider(&mut self, info: ProviderInfo) {
        // A status change brings a dismissed card back.
        self.provider_ui.dismissed.retain(|(id, st)| id != &info.id || *st == info.status);
        if let Ok(mut m) = CATALOG_LOGOS.lock() {
            m.retain(|(id, _)| id != &info.id);
            m.push((info.id.clone(), info.logo.clone()));
        }
        match self.provider_ui.providers.iter_mut().find(|p| p.id == info.id) {
            Some(existing) => *existing = info,
            None => self.provider_ui.providers.push(info),
        }
    }

    pub(super) fn set_providers(&mut self, list: Vec<ProviderInfo>) {
        for p in list {
            self.upsert_provider(p);
        }
    }

    /// The model rows the picker and mention matching use, after an update.
    pub(super) fn apply_models(&mut self, mut models: Vec<ModelInfo>, cx: &mut Context<Self>) {
        if super::mesh_demo::is_demo_mesh() {
            for rm in super::mesh_demo::demo_remote_models() {
                if !models.iter().any(|m| m.provider == rm.provider && m.id == rm.id) {
                    models.push(rm);
                }
            }
        }
        let mut limits: Vec<UsageLimit> = Vec::new();
        for l in models.iter().filter_map(|m| m.usage_limits.as_ref()).flatten() {
            if !limits.iter().any(|x| x.label == l.label) {
                limits.push(l.clone());
            }
        }
        if !limits.is_empty() {
            self.usage_limits = limits;
        }
        self.models = models;
        // Aliases and single-word nicknames highlight; pills follow new labels.
        self.after_nickname_change(cx);
        cx.notify();
    }

    // ---- Logos -------------------------------------------------------------

    pub(super) fn logo_key(&self, provider: &str) -> Option<String> {
        let effective = if let Some(rest) = provider.strip_prefix("remote:") {
            rest.split_once(':').map(|(_, p)| p).unwrap_or(provider)
        } else {
            provider
        };
        if let Some(p) = self.provider_info(effective) {
            return Some(p.logo.clone());
        }
        fallback_logo_key(effective).map(str::to_string)
    }

    /// The SVG source of vendor mark `key`.
    pub(super) fn logo_svg(key: &str) -> Option<&'static str> {
        LOGOS.iter().find(|(k, _)| *k == key).and_then(|(_, b)| std::str::from_utf8(b).ok())
    }

    fn logo_image(&self, key: &str) -> Option<Arc<RenderImage>> {
        self.logo_image_in(key, false)
    }

    /// The raster of logo `key`; `grey` desaturates it (the "out of focus" form).
    fn logo_image_in(&self, key: &str, grey: bool) -> Option<Arc<RenderImage>> {
        let fg = colors::TEXT_PRIMARY();
        let cache_key = (if grey { format!("{key}#grey") } else { key.to_string() }, color_key(fg));
        if let Some(hit) = self.provider_ui.logo_cache.borrow().get(&cache_key) {
            return hit.clone();
        }
        let image = LOGOS.iter().find(|(k, _)| *k == key).and_then(|(_, bytes)| {
            // Monochrome marks follow the theme's text colour.
            let text = std::str::from_utf8(bytes).ok()?;
            let svg = text.replace("currentColor", &format!("#{:06x}", color_key(fg)));
            if grey {
                rasterize_svg_at_grey(svg.as_bytes(), LOGO_RASTER_PX)
            } else {
                rasterize_svg_at(svg.as_bytes(), LOGO_RASTER_PX)
            }
        });
        self.provider_ui.logo_cache.borrow_mut().insert(cache_key, image.clone());
        image
    }

    /// Whether `provider` has a vendor mark (else callers draw a monogram).
    pub(super) fn provider_has_logo(&self, provider: &str) -> bool {
        self.logo_key(provider).and_then(|k| self.logo_image(&k)).is_some()
    }

    /// A provider's mark at `size` px, or a brand-coloured monogram without one.
    pub(super) fn provider_logo(&self, provider: &str, size: f32) -> AnyElement {
        if let Some(image) = self.logo_key(provider).and_then(|k| self.logo_image(&k)) {
            return img(image)
                .size(px(size))
                .flex_shrink_0()
                .object_fit(ObjectFit::Contain)
                .into_any_element();
        }
        monogram(&self.provider_label(provider), self.provider_brand(provider), size)
    }

    /// A provider's mark at `size` px in greyscale, or `None` without vendor artwork
    /// (callers draw their own muted monogram). GPUI has no colour filter, so this is a
    /// second raster of the same SVG with its pixels desaturated, cached like the original.
    pub(super) fn provider_logo_grey(&self, provider: &str, size: f32) -> Option<AnyElement> {
        let image = self.logo_key(provider).and_then(|k| self.logo_image_in(&k, true))?;
        Some(img(image).size(px(size)).flex_shrink_0().object_fit(ObjectFit::Contain).into_any_element())
    }

    /// The tile beside a reply: the answering agent's vendor mark.
    pub(super) fn agent_avatar(&self, agent: &str) -> AnyElement {
        let provider = self.mention_for(agent).0.map(|m| m.provider.clone());
        match provider {
            Some(p) if self.logo_key(&p).is_some_and(|k| LOGOS.iter().any(|(l, _)| *l == k)) => div()
                .flex_shrink_0()
                .size(px(20.))
                .rounded(px(6.))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(colors::BORDER_SUBTLE())
                .flex()
                .items_center()
                .justify_center()
                .child(self.provider_logo(&p, 13.0))
                .into_any_element(),
            Some(p) => monogram(agent, self.provider_brand(&p), 20.0),
            None => agent_avatar(agent).into_any_element(),
        }
    }

    // ---- Actions -----------------------------------------------------------

    pub(super) fn provider_install(&mut self, id: &str, cx: &mut Context<Self>) {
        self.provider_ui.focus = Some(id.to_string());
        self.client.call(format!("providers.install:{id}"), "providers.install", json!({ "providerId": id }));
        cx.notify();
    }

    fn provider_cancel_install(&mut self, id: &str) {
        self.client.call("providers.cancelInstall", "providers.cancelInstall", json!({ "providerId": id }));
    }

    pub(super) fn provider_refresh(&mut self, id: &str) {
        self.client.call(format!("providers.refresh:{id}"), "providers.refresh", json!({ "providerId": id }));
    }

    fn provider_authenticate(&mut self, id: &str, method_id: &str, cx: &mut Context<Self>) {
        self.provider_ui.focus = Some(id.to_string());
        self.client.call(
            format!("providers.authenticate:{id}"),
            "providers.authenticate",
            json!({ "providerId": id, "methodId": method_id }),
        );
        cx.notify();
    }

    /// Runs the vendor's own sign-in command in a terminal tab, then re-checks when it exits.
    fn provider_sign_in(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(login) = self.provider_info(id).and_then(|p| p.login.clone()) else {
            return;
        };
        let Some(session_id) = self.active_session_id.clone() else {
            self.toast("Open a session first, then sign in.", true, cx);
            return;
        };
        self.provider_ui.focus = Some(id.to_string());
        let run_key = format!("login-{id}");
        self.provider_ui.login_runs.insert(run_key.clone(), id.to_string());
        let title = format!("Sign in · {}", self.provider_label(id));
        self.client.call(
            format!("terminal.run:{run_key}"),
            "terminal.run",
            json!({ "sessionId": session_id, "code": login.command, "shell": login.shell, "title": title }),
        );
        cx.notify();
    }

    /// Hooked into `terminal.run` replies: remembers which terminal is a sign-in.
    pub(super) fn note_login_terminal(&mut self, run_key: &str, terminal_id: &str) -> bool {
        match self.provider_ui.login_runs.remove(run_key) {
            Some(provider) => {
                self.provider_ui.login_terminals.insert(terminal_id.to_string(), provider);
                true
            }
            None => false,
        }
    }

    /// Hooked into `terminal.exit`: a finished sign-in triggers a re-check.
    pub(super) fn on_terminal_exit_for_login(&mut self, terminal_id: &str) {
        if let Some(provider) = self.provider_ui.login_terminals.remove(terminal_id) {
            self.provider_refresh(&provider);
        }
    }

    fn respond_permission(&mut self, request_id: &str, option_id: Option<&str>, cx: &mut Context<Self>) {
        self.client.call(
            "permission.respond",
            "permission.respond",
            json!({ "requestId": request_id, "optionId": option_id }),
        );
        // Optimistic: the `permission.resolved` event confirms it.
        self.provider_ui.permissions.retain(|r| r.request_id != request_id);
        cx.notify();
    }

    /// After a send, a "ready" card has done its job.
    pub(super) fn clear_ready_setup_focus(&mut self) {
        let ready = self
            .provider_ui
            .focus
            .as_deref()
            .and_then(|id| self.provider_info(id))
            .is_some_and(|p| p.status == ProviderStatus::Ready);
        if ready {
            self.provider_ui.focus = None;
        }
    }

    /// Placeholder rows (provider not ready) can't take a turn; say why instead of sending.
    pub(super) fn blocked_by_setup(&self, text: &str) -> Option<String> {
        let mut mentions = self.pill_mentions(text);
        mentions.extend(self.extract_mentions_from_input(text));
        let target = mentions
            .iter()
            .filter_map(|m| m.model.as_ref().and_then(|id| self.models.iter().find(|x| &x.id == id && Some(&x.provider) == m.provider.as_ref())))
            .find(|m| m.placeholder)?;
        let name = self.provider_label(&target.provider);
        Some(match self.provider_info(&target.provider).map(|p| p.status) {
            Some(ProviderStatus::NeedsLogin) => format!("Sign in to {name} first, using the card above the composer."),
            Some(ProviderStatus::Installing) => format!("{name} is still installing."),
            Some(ProviderStatus::Checking) => format!("Still checking {name}, try again in a moment."),
            _ => format!("Set up {name} first, using the card above the composer."),
        })
    }

    // ---- Setup card --------------------------------------------------------

    /// Which provider (if any) the setup card should show for the current draft.
    fn setup_card_target(&self, draft: &str) -> Option<&ProviderInfo> {
        let mut mentions = self.pill_mentions(draft);
        mentions.extend(self.extract_mentions_from_input(draft));
        let mentioned = mentions
            .into_iter()
            .filter_map(|m| {
                let id = m.model?;
                self.models.iter().find(|x| x.id == id && Some(&x.provider) == m.provider.as_ref())
            })
            .find(|m| m.placeholder)
            .map(|m| m.provider.clone());
        let id = mentioned.or_else(|| self.provider_ui.focus.clone())?;
        let info = self.provider_info(&id)?;
        if self.provider_ui.dismissed.contains(&(info.id.clone(), info.status)) {
            return None;
        }
        Some(info)
    }

    pub(super) fn render_provider_setup_card(&self, draft: &str, cx: &mut Context<Self>) -> Option<AnyElement> {
        let p = self.setup_card_target(draft)?;
        let id = p.id.clone();
        let brand = rgb_hex(&p.brand_color).unwrap_or_else(colors::ACCENT_BLUE);
        let name = p.display_name.clone();
        let progress = p.progress.clone();
        let failed = progress.as_ref().is_some_and(|g| g.phase == ProviderInstallPhase::Failed);
        let installing = p.status == ProviderStatus::Installing;

        let (headline, detail): (String, Option<String>) = match p.status {
            ProviderStatus::Checking => (format!("Checking {name}…"), None),
            ProviderStatus::Ready => (
                format!("{name} is ready!"),
                Some(match (&p.version, p.model_count) {
                    (Some(v), n) if n > 0 => format!("v{v} · {n} model{}", if n == 1 { "" } else { "s" }),
                    (Some(v), _) => format!("v{v}"),
                    _ => "Mention it to start.".into(),
                }),
            ),
            ProviderStatus::NotInstalled if failed => (
                format!("Couldn't install {name}"),
                progress.as_ref().and_then(|g| g.error.clone()),
            ),
            ProviderStatus::NotInstalled => (format!("Install {name}"), Some(p.description.clone())),
            ProviderStatus::Installing => (format!("Installing {name}"), None),
            ProviderStatus::NeedsLogin => (
                format!("Sign in to {name}"),
                p.login
                    .as_ref()
                    .and_then(|l| l.hint.clone())
                    .or_else(|| p.status_detail.clone())
                    .or_else(|| Some(format!("{name} needs your account before it can answer."))),
            ),
            ProviderStatus::Outdated => (
                format!("Update {name}"),
                Some(match (&p.version, &p.min_version) {
                    (Some(v), Some(min)) => format!("Version {v} is installed; TeaCode needs {min} or newer."),
                    _ => p.status_detail.clone().unwrap_or_else(|| "This version is too old.".into()),
                }),
            ),
            ProviderStatus::Error => (format!("{name} isn't working"), p.status_detail.clone()),
            ProviderStatus::Unsupported => (format!("{name} isn't available here"), p.status_detail.clone()),
        };

        // Action buttons.
        let mut actions: Vec<AnyElement> = Vec::new();
        let blocked = p.install.as_ref().and_then(|i| i.blocked_by.clone());
        match p.status {
            ProviderStatus::NotInstalled | ProviderStatus::Outdated if blocked.is_none() && p.install.is_some() => {
                let updating = p.status == ProviderStatus::Outdated || p.install.as_ref().is_some_and(|i| i.update);
                let label = match (failed, updating) {
                    (true, _) => "Retry",
                    (false, true) => "Update",
                    (false, false) => "Install",
                };
                let pid = id.clone();
                actions.push(
                    button(format!("prov-install-{id}"), Some(Icon::DownloadSimple), label, true, brand)
                        .on_click(cx.listener(move |this, _e, _w, cx| this.provider_install(&pid, cx)))
                        .into_any_element(),
                );
            }
            ProviderStatus::NotInstalled | ProviderStatus::Outdated if blocked.is_some() => {
                if blocked.as_deref().is_some_and(|b| b.starts_with("Node.js")) {
                    actions.push(
                        button(format!("prov-node-{id}"), None, "Get Node.js", true, brand)
                            .on_click(cx.listener(|_this, _e, _w, cx| cx.open_url("https://nodejs.org/en/download")))
                            .into_any_element(),
                    );
                }
                let pid = id.clone();
                actions.push(
                    button(format!("prov-recheck-{id}"), Some(Icon::ArrowClockwise), "Check again", false, brand)
                        .on_click(cx.listener(move |this, _e, _w, cx| {
                            this.provider_refresh(&pid);
                            cx.notify();
                        }))
                        .into_any_element(),
                );
            }
            ProviderStatus::Installing => {
                let pid = id.clone();
                actions.push(
                    button(format!("prov-cancel-{id}"), None, "Cancel", false, brand)
                        .on_click(cx.listener(move |this, _e, _w, cx| {
                            this.provider_cancel_install(&pid);
                            cx.notify();
                        }))
                        .into_any_element(),
                );
            }
            ProviderStatus::NeedsLogin => {
                for m in &p.auth_methods {
                    let (pid, mid) = (id.clone(), m.id.clone());
                    actions.push(
                        button(format!("prov-auth-{id}-{}", m.id), None, m.name.clone(), true, brand)
                            .on_click(cx.listener(move |this, _e, _w, cx| this.provider_authenticate(&pid, &mid, cx)))
                            .into_any_element(),
                    );
                }
                if p.login.is_some() {
                    let pid = id.clone();
                    actions.push(
                        button(format!("prov-login-{id}"), Some(Icon::SignIn), "Sign in", p.auth_methods.is_empty(), brand)
                            .on_click(cx.listener(move |this, _e, _w, cx| this.provider_sign_in(&pid, cx)))
                            .into_any_element(),
                    );
                }
                let pid = id.clone();
                actions.push(
                    button(format!("prov-recheck-{id}"), None, "I've signed in", false, brand)
                        .on_click(cx.listener(move |this, _e, _w, cx| {
                            this.provider_refresh(&pid);
                            cx.notify();
                        }))
                        .into_any_element(),
                );
            }
            ProviderStatus::Error => {
                let pid = id.clone();
                actions.push(
                    button(format!("prov-retry-{id}"), Some(Icon::ArrowClockwise), "Check again", true, brand)
                        .on_click(cx.listener(move |this, _e, _w, cx| {
                            this.provider_refresh(&pid);
                            cx.notify();
                        }))
                        .into_any_element(),
                );
            }
            _ => {}
        }
        // The title links to the vendor's site.
        let homepage = Some(p.homepage.clone()).filter(|u| !u.is_empty());

        // What the installer will run, or why it can't yet.
        let install_line = match (p.status, &p.install, &blocked) {
            (ProviderStatus::NotInstalled | ProviderStatus::Outdated, _, Some(b)) => Some(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .text_size(px(11.))
                    .text_color(colors::ACCENT_AMBER())
                    .child(icon(Icon::Warning, 12.0, colors::ACCENT_AMBER()))
                    .child(format!("Needs {b}."))
                    .into_any_element(),
            ),
            (ProviderStatus::NotInstalled | ProviderStatus::Outdated, Some(opt), None) if !failed => Some(
                div()
                    .min_w_0()
                    .truncate()
                    .text_size(px(10.5))
                    .text_color(colors::TEXT_MUTED())
                    .child(match (&opt.command, opt.update) {
                        (Some(cmd), true) => format!("Updates your existing copy · {cmd}"),
                        (Some(cmd), false) => format!("Installs globally · {cmd}"),
                        (None, _) => opt.label.clone(),
                    })
                    .into_any_element(),
            ),
            _ => None,
        };

        let progress_el = progress.as_ref().filter(|_| installing).map(|g| {
            let frac = g.fraction();
            let mut status = g.phase.label().to_string();
            if let (Some(done), Some(total)) = (g.downloaded_bytes, g.total_bytes) {
                status = format!("{status} · {} of {}", fmt_bytes(done), fmt_bytes(total));
            } else if let Some(pc) = g.percent {
                status = format!("{status} · {pc:.0}%");
            }
            if let Some(msg) = g.message.as_ref().filter(|m| !m.is_empty()) {
                status = format!("{status} — {msg}");
            }
            let bar_inner: AnyElement = match frac {
                Some(f) => div()
                    .h_full()
                    .rounded_full()
                    .bg(brand)
                    .w(relative(f.max(0.02)))
                    .into_any_element(),
                None if crate::theme::reduce_motion() => div()
                    .absolute()
                    .top_0()
                    .left(relative(0.35))
                    .h_full()
                    .w(relative(0.3))
                    .rounded_full()
                    .bg(brand)
                    .into_any_element(),
                None => div()
                    .absolute()
                    .top_0()
                    .h_full()
                    .w(relative(0.3))
                    .rounded_full()
                    .bg(brand)
                    .with_animation(
                        SharedString::from(format!("prov-indet-{id}")),
                        Animation::new(Duration::from_millis(1300)).repeat(),
                        |d, t| d.left(relative(-0.3 + 1.3 * t)),
                    )
                    .into_any_element(),
            };
            div()
                .flex()
                .flex_col()
                .gap(px(5.))
                .child(
                    div()
                        .relative()
                        .w_full()
                        .h(px(5.))
                        .rounded_full()
                        .overflow_hidden()
                        .bg(tint(brand, 0.14))
                        .child(bar_inner),
                )
                .child(div().truncate().text_size(px(11.)).text_color(colors::TEXT_SECONDARY()).child(status))
                .into_any_element()
        });

        let log_lines: Vec<String> = progress.as_ref().map(|g| g.log.clone()).unwrap_or_default();
        let log_open = self.provider_ui.log_open.contains(&id);
        let log_toggle = (!log_lines.is_empty() && (installing || failed)).then(|| {
            let pid = id.clone();
            div()
                .id(SharedString::from(format!("prov-log-toggle-{id}")))
                .flex()
                .items_center()
                .gap(px(4.))
                .cursor_pointer()
                .text_size(px(10.5))
                .text_color(colors::TEXT_MUTED())
                .hover(|s| s.text_color(colors::TEXT_SECONDARY()))
                .child(icon(if log_open { Icon::CaretUp } else { Icon::CaretDown }, 10.0, colors::TEXT_MUTED()))
                .child(if log_open { "Hide details" } else { "Show details" })
                .on_click(cx.listener(move |this, _e, _w, cx| {
                    if !this.provider_ui.log_open.remove(&pid) {
                        this.provider_ui.log_open.insert(pid.clone());
                    }
                    cx.notify();
                }))
                .into_any_element()
        });
        let log_el = (log_open && !log_lines.is_empty() && (installing || failed)).then(|| {
            let tail: Vec<String> = log_lines.iter().rev().take(12).rev().cloned().collect();
            div()
                .id(SharedString::from(format!("prov-log-{id}")))
                .max_h(px(140.))
                .overflow_y_scroll()
                .scroll_area(format!("prov-log-{id}"))
                .p(px(8.))
                .rounded(px(6.))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(colors::BORDER_SUBTLE())
                .font_family(MONO_FONT)
                .text_size(px(10.5))
                .text_color(colors::TEXT_SECONDARY())
                .flex()
                .flex_col()
                .children(tail.into_iter().map(|l| div().child(l)))
                .into_any_element()
        });

        let close_id = id.clone();
        let close_status = p.status;
        let ready = p.status == ProviderStatus::Ready;
        let checking = p.status == ProviderStatus::Checking;

        Some(
            div()
                .id(SharedString::from(format!("provider-setup-{id}")))
                .w_full()
                .max_w(px(CHAT_MAX_W + 40.))
                .min_w_0()
                .relative()
                .p(px(12.))
                .rounded(px(12.))
                .bg(colors::BG_ELEVATED())
                .border_1()
                .border_color(if ready { tint(colors::ACCENT_GREEN(), 0.45) } else { tint(brand, 0.4) })
                .shadow(float_shadow())
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(rim_light(0.06))
                .child(
                    div()
                        .flex()
                        .items_start()
                        .gap(px(10.))
                        .child(
                            div()
                                .flex_shrink_0()
                                .size(px(scale::CONTROL_LG))
                                .rounded(px(scale::RADIUS_CARD))
                                .bg(colors::BG_SURFACE())
                                .border_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .flex()
                                .items_center()
                                .justify_center()
                                .child(self.provider_logo(&id, 18.0)),
                        )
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
                                        .gap(px(7.))
                                        .child(match homepage {
                                            Some(url) => div()
                                                .id(SharedString::from(format!("prov-site-{id}")))
                                                .flex()
                                                .items_center()
                                                .gap(px(5.))
                                                .cursor_pointer()
                                                .text_size(px(13.))
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(colors::TEXT_PRIMARY())
                                                .hover(|s| s.underline())
                                                .tooltip(tooltip("Open website", None))
                                                .on_click(cx.listener(move |_this, _e, _w, cx| {
                                                    if let Some(url) = super::file_chips::safe_web_url(&url) {
                                                        cx.open_url(&url);
                                                    }
                                                }))
                                                .child(headline)
                                                .child(icon(Icon::ArrowSquareOut, scale::ICON_SM, colors::TEXT_MUTED()))
                                                .into_any_element(),
                                            None => div()
                                                .text_size(px(13.))
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(colors::TEXT_PRIMARY())
                                                .child(headline)
                                                .into_any_element(),
                                        })
                                        .when(ready, |d| d.child(icon(Icon::Check, scale::ICON, colors::ACCENT_GREEN())))
                                        .when(checking, |d| d.child(icon(Icon::ArrowClockwise, scale::ICON_SM, brand))),
                                )
                                .when_some(detail, |d, text| {
                                    d.child(
                                        div()
                                            .text_size(px(11.5))
                                            .text_color(if failed { colors::ACCENT_RED() } else { colors::TEXT_SECONDARY() })
                                            .child(text),
                                    )
                                }),
                        )
                        .child(
                            row_icon_button(SharedString::from(format!("prov-close-{id}")), Icon::X, colors::TEXT_MUTED(), false)
                                .mt(px(-2.))
                                .mr(px(-2.))
                                .tooltip(tooltip("Dismiss", None))
                                .on_click(cx.listener(move |this, _e, _w, cx| {
                                    this.provider_ui.dismissed.insert((close_id.clone(), close_status));
                                    if this.provider_ui.focus.as_deref() == Some(close_id.as_str()) {
                                        this.provider_ui.focus = None;
                                    }
                                    cx.notify();
                                })),
                        ),
                )
                .children(progress_el)
                .children(install_line)
                .when(!actions.is_empty() || log_toggle.is_some(), |d| {
                    d.child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .children(actions)
                            .child(div().flex_1())
                            .children(log_toggle),
                    )
                })
                .children(log_el)
                .into_any_element(),
        )
    }

    // ---- Permission cards --------------------------------------------------

    /// Approval prompts for the conversation the composer is attached to.
    pub(super) fn render_permission_cards(&self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let Some(session_id) = self.active_session_id.as_deref() else {
            return Vec::new();
        };
        let sub = self.active_subagent_id();
        self.provider_ui
            .permissions
            .iter()
            .filter(|r| r.session_id == session_id && r.subagent_id.as_deref() == sub)
            .map(|r| self.render_permission_card(r, cx))
            .collect()
    }

    fn render_permission_card(&self, r: &PermissionRequest, cx: &mut Context<Self>) -> AnyElement {
        let provider = self.provider_label(&r.provider_id);
        let mut buttons: Vec<AnyElement> = Vec::new();
        for o in &r.options {
            let allow = matches!(o.kind, PermissionOptionKind::AllowOnce | PermissionOptionKind::AllowAlways);
            let primary = o.kind == PermissionOptionKind::AllowOnce;
            let accent = if allow { colors::ACCENT_GREEN() } else { colors::ACCENT_RED() };
            let (rid, oid) = (r.request_id.clone(), o.option_id.clone());
            buttons.push(
                button(format!("perm-{}-{}", r.request_id, o.option_id), None, o.name.clone(), primary, accent)
                    .on_click(cx.listener(move |this, _e, _w, cx| this.respond_permission(&rid, Some(&oid), cx)))
                    .into_any_element(),
            );
        }
        let detail_text = r
            .command
            .clone()
            .or_else(|| r.path.clone())
            .filter(|t| !t.trim().is_empty() && t.trim() != r.title.trim());
        let diff_preview: Option<String> = r.diff.as_ref().map(|d| d.lines().take(14).collect::<Vec<_>>().join("\n"));

        div()
            .id(SharedString::from(format!("perm-card-{}", r.request_id)))
            .w_full()
            .max_w(px(CHAT_MAX_W + 40.))
            .min_w_0()
            .relative()
            .p(px(12.))
            .rounded(px(12.))
            .bg(colors::BG_ELEVATED())
            .border_1()
            .border_color(tint(colors::ACCENT_AMBER(), 0.45))
            .shadow(float_shadow())
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(9.))
                    .child(self.provider_logo(&r.provider_id, 16.0))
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
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(r.title.clone()),
                            )
                            .child(
                                div()
                                    .text_size(px(10.5))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(format!("{provider} wants approval{}", r.kind.as_ref().map(|k| format!(" · {k}")).unwrap_or_default())),
                            ),
                    )
                    .child(icon(Icon::ShieldCheck, 15.0, colors::ACCENT_AMBER())),
            )
            // The reviewer's reason for asking (Auto review escalations).
            .when_some(r.review_reason.clone().filter(|t| !t.trim().is_empty()), |d, why| {
                d.child(
                    div()
                        .text_size(px(11.5))
                        .text_color(colors::TEXT_SECONDARY())
                        .child(format!("Reviewer: {why}")),
                )
            })
            .when_some(detail_text, |d, t| {
                d.child(
                    div()
                        .p(px(7.))
                        .rounded(px(6.))
                        .bg(colors::BG_SURFACE())
                        .font_family(MONO_FONT)
                        .text_size(px(11.))
                        .text_color(colors::TEXT_SECONDARY())
                        .child(t),
                )
            })
            .when_some(diff_preview, |d, diff| {
                d.child(
                    div()
                        .p(px(7.))
                        .rounded(px(6.))
                        .bg(colors::BG_SURFACE())
                        .font_family(MONO_FONT)
                        .text_size(px(10.5))
                        .flex()
                        .flex_col()
                        .children(diff.lines().map(|l| {
                            let color = if l.starts_with('+') {
                                colors::ACCENT_GREEN()
                            } else if l.starts_with('-') {
                                colors::ACCENT_RED()
                            } else {
                                colors::TEXT_MUTED()
                            };
                            div().text_color(color).child(l.to_string())
                        })),
                )
            })
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap(px(6.))
                    .children(buttons)
                    // Who escalated it, muted at the right (an Auto review escalation).
                    .when_some(r.reviewer.clone(), |d, who| {
                        d.child(div().flex_1()).child(div().text_size(px(10.5)).text_color(colors::TEXT_MUTED()).child(who))
                    }),
            )
            .into_any_element()
    }

    // ---- Picker helpers ----------------------------------------------------

    /// Status pill for a picker row whose provider still needs setup.
    pub(super) fn setup_pill(&self, provider: &str) -> Option<AnyElement> {
        let p = self.provider_info(provider)?;
        let (text, color) = match p.status {
            ProviderStatus::Ready => return None,
            ProviderStatus::Checking => ("Checking…".to_string(), colors::TEXT_MUTED()),
            ProviderStatus::Installing => (
                match p.progress.as_ref().and_then(|g| g.fraction()) {
                    Some(f) => format!("Installing {:.0}%", f * 100.0),
                    None => "Installing…".into(),
                },
                colors::ACCENT_BLUE(),
            ),
            ProviderStatus::NotInstalled => ("Install".into(), colors::ACCENT_GREEN()),
            ProviderStatus::NeedsLogin => ("Sign in".into(), colors::ACCENT_AMBER()),
            ProviderStatus::Outdated => ("Update".into(), colors::ACCENT_AMBER()),
            ProviderStatus::Error => ("Error".into(), colors::ACCENT_RED()),
            ProviderStatus::Unsupported => ("Unavailable".into(), colors::TEXT_MUTED()),
        };
        Some(pill(text, color).into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::DaemonEvent;

    #[test]
    fn every_bundled_logo_rasterizes() {
        for (key, bytes) in LOGOS {
            let svg = std::str::from_utf8(bytes).unwrap().replace("currentColor", "#ffffff");
            assert!(rasterize_svg_at(svg.as_bytes(), LOGO_RASTER_PX).is_some(), "logo {key} failed to render");
        }
    }

    #[test]
    fn provider_events_deserialize() {
        let ev: DaemonEvent = serde_json::from_value(serde_json::json!({
            "type": "provider.updated",
            "provider": {
                "id": "codex", "displayName": "Codex", "vendor": "OpenAI", "description": "d",
                "homepage": "https://x", "logo": "codex", "brandColor": "#10a37f", "agentAlias": "Codex",
                "protocol": "codex-app-server", "status": "installing",
                "install": { "kind": "npm", "label": "npm · @openai/codex", "update": false },
                "progress": { "phase": "downloading", "downloadedBytes": 50, "totalBytes": 200, "log": [], "startedAt": "t" },
                "modelCount": 0
            }
        }))
        .unwrap();
        let DaemonEvent::ProviderUpdated { provider } = ev else { panic!("wrong variant") };
        assert_eq!(provider.status, ProviderStatus::Installing);
        assert_eq!(provider.progress.unwrap().fraction(), Some(0.25));

        let ev: DaemonEvent = serde_json::from_value(serde_json::json!({
            "type": "permission.requested",
            "sessionId": "s",
            "request": {
                "requestId": "r", "sessionId": "s", "providerId": "gemini", "title": "Run ls",
                "options": [{ "optionId": "a", "name": "Allow", "kind": "allow_once" }],
                "createdAt": "t"
            }
        }))
        .unwrap();
        assert!(matches!(ev, DaemonEvent::PermissionRequested { .. }));
    }

    #[test]
    fn placeholder_models_deserialize() {
        let m: ModelInfo = serde_json::from_value(serde_json::json!({
            "id": "setup", "provider": "kimi", "transport": "acp", "displayName": "Kimi", "agentAlias": "Kimi",
            "contextWindow": 1, "supportsReasoning": false, "defaultReasoning": "none",
            "supportsPromptCache": false, "placeholder": true
        }))
        .unwrap();
        assert!(m.placeholder);
    }
}
