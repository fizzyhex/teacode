//! A model's profile card: opened by clicking a model pill (in the composer
//! or a sent message) or the name over an answer. A banner of the provider's
//! mark tiled on the diagonal in its tint, fading into the card; the model's
//! nickname (editable by the owner) and name; a few facts; and how it has run
//! in this session (Performance, see session_perf.rs).

use super::*;
use crate::mentions::{self, ModelHandle};

const CARD_W: f32 = 308.0;
const BANNER_H: f32 = 84.0;
const AVATAR: f32 = 44.0;

/// A nickname shown before the daemon confirmed it, and the one it replaced.
pub(super) struct NicknameUndo {
    provider: String,
    model: String,
    previous: Option<String>,
    shown: Option<String>,
}

/// A behaviour setting shown before the daemon confirmed it, and the value it replaced.
pub(super) struct BehaviorUndo {
    provider: String,
    model: String,
    key: Behavior,
    previous: bool,
    shown: bool,
}

/// A default model shown before the daemon confirmed it, and the one it replaced
/// (`(provider, model id)`; None: no default).
pub(super) struct DefaultUndo {
    previous: Option<(String, String)>,
    shown: Option<(String, String)>,
}

/// The owner's default model, as `(provider, model id)`.
fn default_key(models: &[ModelInfo]) -> Option<(String, String)> {
    models.iter().find(|m| m.is_default).map(|m| (m.provider.clone(), m.id.clone()))
}

/// Marks `key` as the default model and unmarks the rest (one default at most).
fn mark_default(models: &mut [ModelInfo], key: Option<&(String, String)>) {
    for m in models {
        m.is_default = key.is_some_and(|(p, id)| &m.provider == p && &m.id == id);
    }
}

/// A per-model behaviour setting (`models.setBehavior`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Behavior {
    /// The vendor agent's own prompt and tools; teacode appends only what it lacks.
    Stock,
    /// The owner's prose guidance appended to the prompt.
    Prose,
}

impl Behavior {
    fn key(self) -> &'static str {
        match self {
            Behavior::Stock => "stock",
            Behavior::Prose => "prose",
        }
    }

    fn value(self, m: &ModelInfo) -> bool {
        match self {
            Behavior::Stock => m.stock,
            Behavior::Prose => m.prose,
        }
    }

    fn slot(self, m: &mut ModelInfo) -> &mut bool {
        match self {
            Behavior::Stock => &mut m.stock,
            Behavior::Prose => &mut m.prose,
        }
    }

    /// Row label, one-line hint, and the toggle's tooltip.
    fn text(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Behavior::Stock => (
                "Stock mode",
                "Its own prompt and tools",
                "Keeps the agent's own system prompt and tools; teacode adds only what it lacks",
            ),
            Behavior::Prose => ("Prose", "Tone and formatting guidance", "Appends the prose guidance to its system prompt"),
        }
    }
}

pub(super) struct ProfileCard {
    pub provider: String,
    pub model: String,
    pub anchor: Point<Pixels>,
    /// Opens upward (from the composer) instead of down.
    pub above: bool,
    pub opened_at: Instant,
    /// The nickname field while it is being edited.
    pub editing: Option<(Entity<TextInput>, Subscription)>,
    /// What was just copied (the name, or the model id) and when: shows a check for a moment.
    pub copied: Option<(CopyKind, Instant)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum CopyKind {
    Name,
    Id,
}

const COPIED_FOR: Duration = Duration::from_millis(1500);

/// Banner rasters, by logo, tint, size and scale.
#[derive(Default)]
pub(super) struct BannerCache {
    images: RefCell<HashMap<(String, u32, u32, u32, u32), Option<Arc<RenderImage>>>>,
}

fn hex(c: Rgba) -> String {
    let to = |v: f32| (v.clamp(0.0, 1.0) * 255.0).round() as u32;
    format!("#{:02x}{:02x}{:02x}", to(c.r), to(c.g), to(c.b))
}

fn attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let at = tag.find(&format!(" {name}=\""))? + name.len() + 3;
    tag[at..].split('"').next()
}

/// The banner as SVG: a tinted wash with `logo` (an SVG document) tiled on
/// a -30° diagonal in `tint`, both fading out toward the bottom (into the card it is on).
/// Without a logo, only the wash.
pub(super) fn banner_svg(logo: Option<&str>, tint: Rgba, w: f32, h: f32) -> String {
    let tint = hex(tint);
    let mut defs = String::new();
    let mut tiles = String::new();
    if let Some(src) = logo {
        let open_at = src.find("<svg").unwrap_or(0);
        let open_end = src[open_at..].find('>').map(|i| open_at + i + 1).unwrap_or(0);
        let tag = &src[open_at..open_end];
        let close = src.rfind("</svg>").unwrap_or(src.len());
        let inner = src.get(open_end..close).unwrap_or("").replace("currentColor", &tint);
        let view_box = attr(tag, "viewBox").unwrap_or("0 0 24 24");
        let rule = attr(tag, "fill-rule").map(|r| format!(" fill-rule=\"{r}\"")).unwrap_or_default();
        // Two marks per tile, offset half a tile, so rows interleave.
        let (tile, size) = (52.0, 19.0);
        defs.push_str(&format!(
            "<symbol id=\"logo\" viewBox=\"{view_box}\"><g fill=\"{tint}\"{rule}>{inner}</g></symbol>\
             <pattern id=\"tiles\" patternUnits=\"userSpaceOnUse\" width=\"{tile}\" height=\"{tile}\" patternTransform=\"rotate(-30)\">\
             <use xlink:href=\"#logo\" x=\"4\" y=\"4\" width=\"{size}\" height=\"{size}\"/>\
             <use xlink:href=\"#logo\" x=\"{hx}\" y=\"{hx}\" width=\"{size}\" height=\"{size}\"/></pattern>\
             <filter id=\"tint\" x=\"0\" y=\"0\" width=\"1\" height=\"1\"><feFlood flood-color=\"{tint}\"/><feComposite in2=\"SourceAlpha\" operator=\"in\"/></filter>",
            hx = 4.0 + tile / 2.0,
        ));
        tiles = format!("<rect width=\"{w}\" height=\"{h}\" fill=\"url(#tiles)\" filter=\"url(#tint)\" opacity=\"0.34\"/>");
    }
    // The wash and the marks fade out toward the bottom, whatever the card's colour is now,
    // with a soft radial spotlight so the banner feels like an ID card header.
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" width=\"{w}\" height=\"{h}\" viewBox=\"0 0 {w} {h}\">\
         <defs>{defs}\
         <radialGradient id=\"glow\" cx=\"0.22\" cy=\"0.15\" r=\"0.85\">\
         <stop offset=\"0\" stop-color=\"{tint}\" stop-opacity=\"0.28\"/><stop offset=\"1\" stop-color=\"{tint}\" stop-opacity=\"0\"/></radialGradient>\
         <linearGradient id=\"fade\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"{h}\" gradientUnits=\"userSpaceOnUse\">\
         <stop offset=\"0\" stop-color=\"#fff\"/><stop offset=\"0.45\" stop-color=\"#fff\" stop-opacity=\"0.82\"/>\
         <stop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/></linearGradient>\
         <mask id=\"out\" maskUnits=\"userSpaceOnUse\" x=\"0\" y=\"0\" width=\"{w}\" height=\"{h}\" mask-type=\"alpha\">\
         <rect width=\"{w}\" height=\"{h}\" fill=\"url(#fade)\"/></mask></defs>\
         <g mask=\"url(#out)\"><rect width=\"{w}\" height=\"{h}\" fill=\"{tint}\" opacity=\"0.10\"/>\
         <rect width=\"{w}\" height=\"{h}\" fill=\"url(#glow)\"/>{tiles}</g></svg>"
    )
}

impl TeaCodeApp {
    pub(super) fn open_model_profile(&mut self, provider: String, model: String, anchor: Point<Pixels>, above: bool, cx: &mut Context<Self>) {
        self.composer_x.profile = Some(ProfileCard { provider, model, anchor, above, opened_at: Instant::now(), editing: None, copied: None });
        cx.notify();
    }

    /// `profile` in a TEACODE_AUTOMATION script.
    pub(crate) fn automation_open_profile(&mut self, provider: String, model: String, anchor: Point<Pixels>, cx: &mut Context<Self>) {
        self.open_model_profile(provider, model, anchor, false, cx);
    }

    pub(super) fn open_profile_for_handle(&mut self, handle: &str, anchor: Point<Pixels>, above: bool, cx: &mut Context<Self>) {
        if let Some(h) = mentions::parse_model_handle(handle) {
            self.open_model_profile(h.provider, h.model, anchor, above, cx);
        } else if let Some(id) = mentions::parse_device_handle(handle) {
            self.open_devices_focused(&id, cx);
        }
    }

    pub(super) fn close_model_profile(&mut self, cx: &mut Context<Self>) {
        self.composer_x.profile = None;
        cx.notify();
    }

    /// Escape in the card: stop editing, else close it.
    pub(super) fn profile_key(&mut self, key: &str, cx: &mut Context<Self>) -> bool {
        let Some(card) = self.composer_x.profile.as_mut() else { return false };
        if key != "escape" {
            return false;
        }
        if card.editing.take().is_none() {
            self.composer_x.profile = None;
        }
        cx.notify();
        true
    }

    /// Copies the card's name or model id; a check beside it says so for a moment.
    fn copy_from_profile(&mut self, kind: CopyKind, text: String, cx: &mut Context<Self>) {
        let Some(card) = self.composer_x.profile.as_mut() else { return };
        cx.write_to_clipboard(ClipboardItem::new_string(text));
        let at = Instant::now();
        card.copied = Some((kind, at));
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(COPIED_FOR).await;
            let _ = this.update(cx, |app, cx| {
                if let Some(card) = app.composer_x.profile.as_mut().filter(|c| c.copied.is_some_and(|(_, t)| t == at)) {
                    card.copied = None;
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn begin_nickname_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(card) = self.composer_x.profile.as_ref() else { return };
        let current = self
            .models
            .iter()
            .find(|m| m.provider == card.provider && m.id == card.model)
            .and_then(|m| m.nickname.clone())
            .unwrap_or_default();
        let default_name = self
            .models
            .iter()
            .find(|m| m.provider == card.provider && m.id == card.model)
            .map(|m| m.display_name.clone())
            .unwrap_or_else(|| "Nickname".to_string());
        let input = cx.new(|cx| TextInput::new(default_name, false, cx).with_field_height());
        input.update(cx, |i, cx| {
            i.set_value(&current, cx);
            i.select_all(cx);
        });
        let sub = cx.subscribe(&input, |this, input, ev, cx| {
            if let TextInputEvent::Submit(_) = ev {
                let value = input.read(cx).value().trim().to_string();
                this.save_nickname(value, cx);
            }
        });
        input.read(cx).focus_handle.clone().focus(window, cx);
        if let Some(card) = self.composer_x.profile.as_mut() {
            card.editing = Some((input, sub));
        }
        cx.notify();
    }

    /// Saves (or, empty, clears) the card's model's nickname on every client.
    fn save_nickname(&mut self, value: String, cx: &mut Context<Self>) {
        let Some(card) = self.composer_x.profile.as_mut() else { return };
        card.editing = None;
        let (provider, model) = (card.provider.clone(), card.model.clone());
        let nickname: String = value.chars().take(40).collect();
        let nickname = (!nickname.is_empty()).then_some(nickname);
        self.composer_x.nickname_seq += 1;
        let tag = format!("composer.nickname:{}", self.composer_x.nickname_seq);
        self.client.call(
            tag.clone(),
            "models.setNickname",
            json!({ "provider": provider, "model": model, "nickname": nickname }),
        );
        // Shown at once; models.updated confirms it, a failed save undoes it.
        if let Some(m) = self.models.iter_mut().find(|m| m.provider == provider && m.id == model) {
            let previous = std::mem::replace(&mut m.nickname, nickname.clone());
            self.composer_x.nickname_undo.insert(tag, NicknameUndo { provider, model, previous, shown: nickname });
        }
        self.after_nickname_change(cx);
        cx.notify();
    }

    /// Puts back the nickname a failed save replaced, unless something newer
    /// (another save, a models.updated) has changed it since.
    pub(super) fn undo_nickname(&mut self, tag: &str, cx: &mut Context<Self>) {
        let Some(u) = self.composer_x.nickname_undo.remove(tag) else { return };
        let Some(m) = self.models.iter_mut().find(|m| m.provider == u.provider && m.id == u.model) else { return };
        if m.nickname == u.shown {
            m.nickname = u.previous;
            self.after_nickname_change(cx);
        }
    }

    /// Turns one of the card's model's behaviour settings on or off on every client.
    fn set_model_behavior(&mut self, key: Behavior, on: bool, cx: &mut Context<Self>) {
        let Some(card) = self.composer_x.profile.as_ref() else { return };
        let (provider, model) = (card.provider.clone(), card.model.clone());
        self.composer_x.nickname_seq += 1;
        let tag = format!("composer.behavior:{}", self.composer_x.nickname_seq);
        let mut params = json!({ "provider": provider, "model": model });
        params[key.key()] = json!(on);
        self.client.call(tag.clone(), "models.setBehavior", params);
        // Shown at once; models.updated confirms it, a failed save undoes it.
        if let Some(m) = self.models.iter_mut().find(|m| m.provider == provider && m.id == model) {
            let previous = std::mem::replace(key.slot(m), on);
            self.composer_x.behavior_undo.insert(tag, BehaviorUndo { provider, model, key, previous, shown: on });
        }
        cx.notify();
    }

    /// Puts back the setting a failed save replaced, unless something newer changed it since.
    pub(super) fn undo_behavior(&mut self, tag: &str) {
        let Some(u) = self.composer_x.behavior_undo.remove(tag) else { return };
        let Some(m) = self.models.iter_mut().find(|m| m.provider == u.provider && m.id == u.model) else { return };
        if u.key.value(m) == u.shown {
            *u.key.slot(m) = u.previous;
        }
    }

    /// Makes the card's model the default for messages that name none, or stops it being the default.
    fn set_default_model(&mut self, on: bool, cx: &mut Context<Self>) {
        let Some(card) = self.composer_x.profile.as_ref() else { return };
        let key = (card.provider.clone(), card.model.clone());
        self.composer_x.nickname_seq += 1;
        let tag = format!("composer.default:{}", self.composer_x.nickname_seq);
        self.client.call(tag.clone(), "models.setDefault", json!({ "provider": key.0, "model": key.1, "isDefault": on }));
        // Shown at once; models.updated confirms it, a failed save undoes it.
        let previous = default_key(&self.models);
        let shown = if on { Some(key) } else { previous.clone().filter(|p| *p != key) };
        mark_default(&mut self.models, shown.as_ref());
        self.composer_x.default_undo.insert(tag, DefaultUndo { previous, shown });
        cx.notify();
    }

    /// Puts back the default a failed save replaced, unless something newer changed it since.
    pub(super) fn undo_default_model(&mut self, tag: &str) {
        let Some(u) = self.composer_x.default_undo.remove(tag) else { return };
        if default_key(&self.models) == u.shown {
            mark_default(&mut self.models, u.previous.as_ref());
        }
    }

    pub(super) fn after_nickname_change(&mut self, cx: &mut Context<Self>) {
        let mut aliases = unique_aliases(&self.models);
        for m in &self.models {
            if let Some(n) = m.nickname.as_deref().map(str::trim).filter(|n| !n.is_empty() && !n.contains(char::is_whitespace)) {
                if !aliases.iter().any(|a| a.eq_ignore_ascii_case(n)) {
                    aliases.push(n.to_string());
                }
            }
        }
        self.chat_input.update(cx, |i, _| i.set_mention_aliases(aliases));
        self.relabel_composer_pills(cx);
    }

    fn banner_image(&self, provider: &str, w: f32, h: f32, scale_factor: f32) -> Option<Arc<RenderImage>> {
        let key = self.logo_key(provider);
        let tint = self.provider_brand(base_provider(provider));
        let tint_key = {
            let to = |v: f32| (v.clamp(0.0, 1.0) * 255.0).round() as u32;
            (to(tint.r) << 16) | (to(tint.g) << 8) | to(tint.b)
        };
        let cache_key = (key.clone().unwrap_or_default(), tint_key, w as u32, h as u32, (scale_factor * 100.0) as u32);
        if let Some(hit) = self.composer_x.banners.images.borrow().get(&cache_key) {
            return hit.clone();
        }
        let svg = banner_svg(key.as_deref().and_then(Self::logo_svg), tint, w, h);
        let image = crate::svg_anim::rasterize_svg_scaled(svg.as_bytes(), scale_factor.max(1.0));
        self.composer_x.banners.images.borrow_mut().insert(cache_key, image.clone());
        image
    }

    pub(super) fn render_model_profile(&self, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let card = self.composer_x.profile.as_ref()?;
        let presence = popover_open_presence(card.opened_at, &self.motion_live);
        let handle = ModelHandle { provider: card.provider.clone(), model: card.model.clone(), reasoning: None };
        let model = mentions::model_for_handle(&self.models, &handle);
        let brand = self.provider_brand(base_provider(&card.provider));
        let banner = self.banner_image(&card.provider, CARD_W, BANNER_H, window.scale_factor());
        let owner = self.is_owner_principal();

        let (title, subtitle) = match model {
            Some(m) => match m.nickname.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
                Some(n) => (n.to_string(), Some(m.display_name.clone())),
                None => (m.display_name.clone(), None),
            },
            None => (mentions::fallback_handle_label(&handle), Some("Not available now".to_string())),
        };

        let name_copied = card.copied.is_some_and(|(k, t)| k == CopyKind::Name && t.elapsed() < COPIED_FOR);
        let name_text = title.clone();
        let label = |t: &'static str| div().w(px(76.)).flex_shrink_0().text_size(px(11.)).text_color(colors::TEXT_MUTED()).child(t);
        let row = |t: &'static str, v: AnyElement| {
            div().flex().items_baseline().gap(px(8.)).min_w_0().child(label(t)).child(div().flex_1().min_w_0().child(v)).into_any_element()
        };
        let text = |s: String| div().truncate().text_size(px(12.)).text_color(colors::TEXT_SECONDARY()).child(s).into_any_element();

        let mut facts: Vec<AnyElement> = Vec::new();
        let id_copied = card.copied.is_some_and(|(k, t)| k == CopyKind::Id && t.elapsed() < COPIED_FOR);
        let id_text = card.model.clone();
        facts.push(row(
            "Model",
            div()
                .id("profile-copy-id")
                .flex()
                .items_center()
                .gap(px(5.))
                .max_w_full()
                .px(px(6.))
                .py(px(1.5))
                .rounded(px(scale::RADIUS_SM))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(colors::BORDER_SUBTLE())
                .cursor_pointer()
                .tooltip(tooltip(if id_copied { "Copied" } else { "Copy" }, None))
                .on_click(cx.listener(move |this, _ev, _w, cx| {
                    this.copy_from_profile(CopyKind::Id, id_text.clone(), cx);
                    cx.stop_propagation();
                }))
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .font_family(MONO_FONT)
                        .text_size(px(11.))
                        .text_color(colors::TEXT_PRIMARY())
                        .child(format!("{}/{}", base_provider(&card.provider), card.model)),
                )
                .when(id_copied, |d| d.child(icon(Icon::Check, 11.0, colors::ACCENT_GREEN())))
                .into_any_element(),
        ));
        if let Some(m) = model {
            let device = match &m.device {
                Some(d) => {
                    let how = match m.runs_on.as_deref() {
                        Some("remote-session") => " · runs there",
                        Some("remote-stream") => " · tools run locally",
                        _ => "",
                    };
                    format!("{}{how}", d.name)
                }
                None => "This device".to_string(),
            };
            facts.push(row("Device", text(device)));
            if m.context_window > 0 {
                let ctx = match m.max_output_tokens {
                    Some(out) if out > 0 => format!("{} · {} out", format_tokens(m.context_window), format_tokens(out)),
                    _ => format_tokens(m.context_window),
                };
                facts.push(row(
                    "Context",
                    div()
                        .truncate()
                        .font_family(MONO_FONT)
                        .text_size(px(11.5))
                        .text_color(colors::TEXT_SECONDARY())
                        .child(ctx)
                        .into_any_element(),
                ));
            }
            let levels = m.reasoning_levels();
            if !levels.is_empty() {
                let chips = div().flex().flex_wrap().gap(px(4.)).children(levels.into_iter().map(|l| {
                    div()
                        .px(px(6.))
                        .py(px(1.))
                        .rounded(px(scale::RADIUS_SM))
                        .border_1()
                        .text_size(px(10.5))
                        .border_color(colors::BORDER_SUBTLE())
                        .text_color(colors::TEXT_MUTED())
                        .child(l.label())
                }));
                // The model's default shows on hovering the label, so no level looks like the one in use.
                let hint = format!("Default: {}", m.default_reasoning.label());
                facts.push(
                    div()
                        .flex()
                        .items_baseline()
                        .gap(px(8.))
                        .min_w_0()
                        .child(label("Reasoning").id("profile-reasoning-label").tooltip(tooltip(hint, None)))
                        .child(div().flex_1().min_w_0().child(chips))
                        .into_any_element(),
                );
            }
            facts.push(row("Transport", text(m.transport.clone())));
            // The default model: the owner switches it; others see it only when on.
            if !m.placeholder && (owner || m.is_default) {
                let on = m.is_default;
                facts.push(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .min_w_0()
                        .child(label("Default model"))
                        .child(toggle_switch(
                            SharedString::from("profile-default-model"),
                            on,
                            owner,
                            Some("Messages that name no model, in a session without one, go to this model"),
                            cx.listener(move |this, _ev, _w, cx| this.set_default_model(!on, cx)),
                        ))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(px(11.))
                                .text_color(colors::TEXT_MUTED())
                                .child("When no model is named"),
                        )
                        .into_any_element(),
                );
            }
            // Behaviour settings: the owner toggles them; others see the ones that are on.
            for key in [Behavior::Stock, Behavior::Prose] {
                let on = key.value(m);
                if !m.offers(key.key()) || !(owner || on) {
                    continue;
                }
                let (name, hint, tip) = key.text();
                facts.push(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .min_w_0()
                        .child(label(name))
                        .child(toggle_switch(
                            SharedString::from(format!("profile-behavior-{}", key.key())),
                            on,
                            owner,
                            Some(tip),
                            cx.listener(move |this, _ev, _w, cx| this.set_model_behavior(key, !on, cx)),
                        ))
                        .child(div().flex_1().min_w_0().truncate().text_size(px(11.)).text_color(colors::TEXT_MUTED()).child(hint))
                        .into_any_element(),
                );
            }
        }
        let perf = self.render_perf_section(&card.provider, &card.model, model.and_then(|m| m.usage_limits.as_deref()), CARD_W - 30.0, cx);

        let name_block: AnyElement = match card.editing.as_ref() {
            Some((input, _)) => input.clone().into_any_element(),
            None => div()
                .flex()
                .items_start()
                .gap(px(6.))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .child(
                            div()
                                .id("profile-copy-name")
                                .self_start()
                                .max_w_full()
                                .min_w_0()
                                .flex()
                                .items_center()
                                .gap(px(5.))
                                .cursor_pointer()
                                .tooltip(tooltip(if name_copied { "Copied" } else { "Copy" }, None))
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    this.copy_from_profile(CopyKind::Name, name_text.clone(), cx);
                                    cx.stop_propagation();
                                }))
                                .child(div().min_w_0().truncate().text_size(px(16.)).font_weight(FontWeight::SEMIBOLD).text_color(colors::TEXT_PRIMARY()).child(title))
                                .when(name_copied, |d| d.child(icon(Icon::Check, 12.0, colors::ACCENT_GREEN()))),
                        )
                        .when_some(subtitle, |d, s| d.child(div().truncate().text_size(px(12.)).text_color(colors::TEXT_MUTED()).child(s))),
                )
                .when(owner && model.is_some(), |d| {
                    d.child(
                        icon_button("profile-nickname-edit".into(), Icon::PencilSimple, 13.0)
                            .tooltip(tooltip("Nickname", None))
                            .on_click(cx.listener(|this, _ev, window, cx| this.begin_nickname_edit(window, cx))),
                    )
                })
                .into_any_element(),
        };

        let avatar = div()
            .absolute()
            .left(px(15.))
            .top(px(BANNER_H - AVATAR / 2.0 - 4.0))
            .size(px(AVATAR))
            .rounded(px(11.))
            .bg(colors::BG_ELEVATED())
            .border_1()
            .border_color(tint(brand, 0.48))
            .shadow(vec![
                gpui::BoxShadow {
                    color: gpui::hsla(0., 0., 0., 0.55),
                    offset: point(px(0.), px(4.)),
                    blur_radius: px(12.),
                    spread_radius: px(-2.),
                    inset: false,
                },
                gpui::BoxShadow {
                    color: tint(brand, 0.16).into(),
                    offset: point(px(0.), px(0.)),
                    blur_radius: px(10.),
                    spread_radius: px(0.),
                    inset: false,
                },
            ])
            .flex()
            .items_center()
            .justify_center()
            .child(self.provider_logo(&card.provider, 24.0));

        let panel = div()
            .id("model-profile")
            .relative()
            .top(px((1.0 - presence) * if card.above { 6.0 } else { -6.0 }))
            .opacity(presence)
            .occlude()
            .w(px(CARD_W))
            .rounded(px(scale::RADIUS_LG))
            .bg(colors::BG_POPOVER())
            .border_1()
            .border_color(colors::BORDER_STRONG())
            .shadow(popover_shadow(presence))
            .overflow_hidden()
            .on_mouse_down_out(cx.listener(|this, _ev, _w, cx| this.close_model_profile(cx)))
            .child(
                div()
                    .relative()
                    .w_full()
                    .h(px(BANNER_H))
                    .rounded_tl(px(scale::RADIUS_LG - 1.0))
                    .rounded_tr(px(scale::RADIUS_LG - 1.0))
                    .overflow_hidden()
                    .when_some(banner, |d, image| {
                        // Rounded to the card's inner corners (gpui clips to rectangles), so the tiles stay inside the border.
                        d.child(
                            img(image)
                                .absolute()
                                .inset_0()
                                .size_full()
                                .rounded_tl(px(scale::RADIUS_LG - 1.0))
                                .rounded_tr(px(scale::RADIUS_LG - 1.0))
                                .object_fit(ObjectFit::Fill),
                        )
                    }),
            )
            .child(rim_light(0.14))
            .child(avatar)
            .child(
                div()
                    .px(px(15.))
                    .pt(px(AVATAR / 2.0))
                    .pb(px(15.))
                    .flex()
                    .flex_col()
                    .gap(px(11.))
                    .child(name_block)
                    .child(
                        div()
                            .pt(px(10.))
                            .border_t_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .flex()
                            .flex_col()
                            .gap(px(7.))
                            .children(facts),
                    )
                    .children(perf),
            );

        let (position, corner) = if card.above {
            let float = self.composer_float(card.anchor.x - px(8.), self.above_composer(card.anchor.y), 360.0);
            (float.at, float.corner())
        } else {
            (point(card.anchor.x - px(8.), card.anchor.y + px(24.)), Corner::TopLeft)
        };
        Some(
            deferred(anchored().position(position).anchor(corner).snap_to_window_with_margin(px(8.)).child(panel))
                .with_priority(3)
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn behaviour_settings_read_from_the_daemon_row() {
        let row = |extra: serde_json::Value| -> ModelInfo {
            let mut v = serde_json::json!({
                "id": "opus", "provider": "claude-code", "transport": "claude-code", "displayName": "Opus", "agentAlias": "ClaudeCode",
                "contextWindow": 1000, "supportsReasoning": false, "defaultReasoning": "medium", "supportsPromptCache": true,
            });
            v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            serde_json::from_value(v).unwrap()
        };
        // An older daemon sends none of it: nothing offered, nothing on.
        let old = row(serde_json::json!({}));
        assert!(!old.offers("stock") && old.behavior_tags().is_none());
        let on = row(serde_json::json!({ "stock": true, "prose": true, "behaviors": ["stock", "prose"] }));
        assert!(on.offers("stock") && on.offers("prose"));
        assert_eq!(on.behavior_tags().as_deref(), Some("stock · prose"));
        assert!(Behavior::Stock.value(&on) && Behavior::Prose.value(&on));
        let api = row(serde_json::json!({ "prose": true, "behaviors": ["prose"] }));
        assert!(!api.offers("stock"));
        assert_eq!(api.behavior_tags().as_deref(), Some("prose"));
    }

    #[test]
    fn one_default_model_at_most_and_the_composer_prefers_it() {
        let row = |provider: &str, id: &str, extra: serde_json::Value| -> ModelInfo {
            let mut v = serde_json::json!({
                "id": id, "provider": provider, "transport": "pi-ai", "displayName": id, "agentAlias": provider,
                "contextWindow": 1000, "supportsReasoning": false, "defaultReasoning": "none", "supportsPromptCache": true,
            });
            v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            serde_json::from_value(v).unwrap()
        };
        let mut models = vec![
            row("setup", "x", serde_json::json!({ "placeholder": true })),
            row("ollama", "llama", serde_json::json!({})),
            row("anthropic", "opus", serde_json::json!({ "isDefault": true })),
        ];
        // An older daemon sends no mark: the first usable model, as before.
        assert!(!models[1].is_default);
        assert_eq!(crate::protocol::default_model(&models).map(|m| m.id.as_str()), Some("opus"));
        let llama = ("ollama".to_string(), "llama".to_string());
        mark_default(&mut models, Some(&llama));
        assert_eq!(default_key(&models), Some(llama));
        assert!(!models[2].is_default);
        mark_default(&mut models, None);
        assert_eq!(crate::protocol::default_model(&models).map(|m| m.id.as_str()), Some("llama"));
    }

    #[test]
    fn banner_svg_tiles_the_logo_and_parses() {
        let logo = r##"<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M2 2h20v20H2z"/></svg>"##;
        let svg = banner_svg(Some(logo), gpui::rgb(0x336699), 300.0, 80.0);
        assert!(svg.contains("rotate(-30)") && svg.contains("#336699") && svg.contains("fill-rule=\"evenodd\""));
        assert!(!svg.contains("currentColor"));
        assert!(crate::svg_anim::rasterize_svg_scaled(svg.as_bytes(), 1.0).is_some());
        assert!(crate::svg_anim::rasterize_svg_scaled(banner_svg(None, gpui::rgb(0x336699), 300.0, 80.0).as_bytes(), 2.0).is_some());
    }
}
