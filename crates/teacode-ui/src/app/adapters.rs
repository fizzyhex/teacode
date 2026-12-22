//! A model's adapters in a session (`ModelInfo::adapters`): in the composer's
//! settings popover each is off, or on at a strength from 0 to 1. The session
//! keeps the strengths per model (`session.setAdapters`), from its next reply on.
//! The PWA's AdapterControl.tsx and lib/adapters.ts match it.

use super::*;
use crate::protocol::AdapterScales;
use std::cell::Cell;
use std::rc::Rc;

/// The slider's thumb.
const THUMB: f32 = 14.0;
const STEP: f64 = 0.05;

/// The thumb in flight.
#[derive(Clone)]
pub(super) struct AdapterDrag(SharedString);

/// Where a slider is dragged to; the session hears of it when it is let go.
pub(super) struct ScaleDrag {
    adapter: String,
    model: ModelInfo,
    at: f64,
}

pub(super) fn adapter_key(m: &ModelInfo) -> String {
    format!("{}/{}", m.provider, m.id)
}

/// `scales` with one adapter's strength changed, to two decimals; off ones are left out.
fn with_scale(mut scales: AdapterScales, name: &str, scale: f64) -> AdapterScales {
    let next = (scale.clamp(0.0, 1.0) * 100.0).round() / 100.0;
    if next > 0.0 {
        scales.insert(name.to_string(), next);
    } else {
        scales.remove(name);
    }
    scales
}

/// The strength at `x` on a track, on the slider's steps. Never off: that is the switch's.
fn scale_at(x: f32, left: f32, width: f32) -> f64 {
    let run = (width - THUMB).max(1.0);
    let at = f64::from(((x - left - THUMB / 2.0) / run).clamp(0.0, 1.0));
    ((at / STEP).round() * STEP).max(STEP)
}

/// What is on: "OpenUncensored 0.5".
fn on_text(m: &ModelInfo, scales: Option<&AdapterScales>) -> Option<String> {
    let on: Vec<String> = m
        .adapters
        .iter()
        .filter_map(|a| scales?.get(&a.name).filter(|s| **s > 0.0).map(|s| format!("{} {s}", a.label)))
        .collect();
    (!on.is_empty()).then(|| on.join(", "))
}

impl TeaCodeApp {
    fn adapter_scales(&self, m: &ModelInfo) -> Option<&AdapterScales> {
        let sid = self.active_session_id.as_deref()?;
        self.sessions.iter().find(|s| s.id == sid)?.adapters.get(&adapter_key(m))
    }

    pub(super) fn adapters_text(&self, m: &ModelInfo) -> Option<String> {
        on_text(m, self.adapter_scales(m))
    }

    /// What the running turn is held up by, when that is its model's server.
    pub(super) fn turn_server_note(&self) -> Option<String> {
        let agent = self.active_detail()?.active_agents.first()?;
        let m = self.models.iter().find(|m| Some(&m.provider) == agent.provider.as_ref() && Some(&m.id) == agent.model.as_ref())?;
        let name = crate::mentions::model_label(m);
        match m.server_state.as_deref()? {
            "starting" => Some(format!("Starting {name}…")),
            "waiting" => Some(format!("{name} starts when another model's turn ends…")),
            _ => None,
        }
    }

    fn set_adapter(&mut self, m: &ModelInfo, name: &str, scale: f64, cx: &mut Context<Self>) {
        let Some(sid) = self.active_session_id.clone() else { return };
        let scales = with_scale(self.adapter_scales(m).cloned().unwrap_or_default(), name, scale);
        self.client.call(
            "session.setAdapters",
            "session.setAdapters",
            json!({ "sessionId": sid, "provider": m.provider, "model": m.id, "adapters": scales }),
        );
        // Shown at once; the daemon's `session.updated` confirms it.
        if let Some(s) = self.sessions.iter_mut().find(|s| s.id == sid) {
            s.adapters.insert(adapter_key(m), scales);
        }
        cx.notify();
    }

    pub(super) fn on_adapters_failed(&mut self, err: &str, cx: &mut Context<Self>) {
        self.toast(format!("Could not change the adapter: {err}"), true, cx);
        self.client.call("session.list", "session.list", json!({ "includePeers": true }));
    }

    /// The thumb was let go, wherever that was.
    pub(super) fn end_adapter_drag(&mut self, cx: &mut Context<Self>) {
        if let Some(d) = self.adapter_drag.take() {
            self.set_adapter(&d.model, &d.adapter, d.at, cx);
        }
    }

    /// The model's adapters in the settings popover; nothing for a model without any, or before a session exists.
    pub(super) fn render_adapters(&self, m: &ModelInfo, cx: &mut Context<Self>) -> Option<AnyElement> {
        self.active_session_id.as_ref()?;
        if m.adapters.is_empty() {
            return None;
        }
        let scales = self.adapter_scales(m);
        let rows = m.adapters.iter().map(|a| {
            let dragged = self.adapter_drag.as_ref().filter(|d| d.adapter == a.name).map(|d| d.at);
            let scale = scales.and_then(|s| s.get(&a.name)).copied().unwrap_or(0.0);
            self.render_adapter(m, a, dragged.unwrap_or(scale), scale > 0.0, cx)
        });
        Some(div().px(px(10.0)).pb(px(4.0)).flex().flex_col().gap(px(4.0)).children(rows).into_any_element())
    }

    fn render_adapter(&self, m: &ModelInfo, a: &crate::protocol::ModelAdapter, shown: f64, on: bool, cx: &mut Context<Self>) -> AnyElement {
        let entity = cx.entity().downgrade();
        let id = SharedString::from(format!("adapter-{}", a.name));
        let head = div()
            .flex()
            .items_center()
            .gap(px(8.0))
            .h(px(24.0))
            .child(div().flex_1().min_w_0().truncate().text_size(px(11.5)).text_color(colors::TEXT_SECONDARY()).child(a.label.clone()))
            .child(div().text_size(px(11.5)).text_color(colors::TEXT_MUTED()).child(if shown > 0.0 { format!("{shown:.2}") } else { "Off".into() }))
            .child(toggle_switch(id.clone(), on, true, None, {
                let (m, name) = (m.clone(), a.name.clone());
                move |_ev, _w, cx| {
                    let _ = entity.update(cx, |this, cx| this.set_adapter(&m, &name, if on { 0.0 } else { 1.0 }, cx));
                }
            }));
        // The slider keeps its place while off (the popover grows upwards: the switch would move
        // from under the pointer); dragging it turns the adapter on.
        let slider = self.render_scale_slider(id, m, &a.name, shown, cx);
        div().flex().flex_col().child(head).child(div().when(shown <= 0.0, |d| d.opacity(0.45)).child(slider)).into_any_element()
    }

    fn render_scale_slider(&self, id: SharedString, m: &ModelInfo, name: &str, at: f64, cx: &mut Context<Self>) -> AnyElement {
        // Where the track is this frame, for a click on it.
        let bounds: Rc<Cell<Bounds<Pixels>>> = Rc::default();
        let seen = bounds.clone();
        let line = |c: Rgba| div().absolute().top(px(8.0)).h(px(4.0)).rounded_full().bg(c);
        div()
            .id(SharedString::from(format!("{id}-scale")))
            .relative()
            .h(px(20.0))
            .w_full()
            .cursor_pointer()
            .child(canvas(move |b, _, _| seen.set(b), |_, _, _, _| {}).absolute().size_full())
            .child(line(colors::BORDER_STRONG()).left_0().right_0())
            .child(line(colors::ACCENT_PURPLE()).left_0().w(relative(at as f32)))
            .child(
                // The thumb's run is the track less its own width.
                div().absolute().top(px(3.0)).left_0().right(px(THUMB)).h(px(THUMB)).child(
                    div().absolute().left(relative(at as f32)).size(px(THUMB)).rounded_full().bg(colors::TEXT_PRIMARY()),
                ),
            )
            .on_drag(AdapterDrag(name.to_string().into()), |_, _, _, cx: &mut App| cx.new(|_| workspace::NoPreview))
            .on_drag_move(cx.listener({
                let (m, name) = (m.clone(), name.to_string());
                move |this, ev: &DragMoveEvent<AdapterDrag>, _w, cx| {
                    // Every slider hears of every slider's drag.
                    if ev.drag(cx).0.as_ref() != name {
                        return;
                    }
                    let at = scale_at(ev.event.position.x.into(), ev.bounds.left().into(), ev.bounds.size.width.into());
                    if this.adapter_drag.as_ref().is_none_or(|d| d.at != at) {
                        this.adapter_drag = Some(ScaleDrag { adapter: name.clone(), model: m.clone(), at });
                        cx.notify();
                    }
                }
            }))
            .on_click(cx.listener({
                let (m, name) = (m.clone(), name.to_string());
                move |this, ev: &ClickEvent, _w, cx| {
                    let b = bounds.get();
                    this.set_adapter(&m, &name, scale_at(ev.position().x.into(), b.left().into(), b.size.width.into()), cx);
                    cx.stop_propagation();
                }
            }))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nano() -> ModelInfo {
        serde_json::from_value(json!({
            "id": "nano", "provider": "local", "transport": "pi-ai", "displayName": "Mistral Nano", "agentAlias": "Nano",
            "contextWindow": 131072, "supportsReasoning": false, "defaultReasoning": "none", "supportsPromptCache": true,
            "adapters": [{ "name": "Nano-Open", "label": "Open" }, { "name": "Nano-Terse", "label": "Terse" }],
            "serverState": "stopped"
        }))
        .unwrap()
    }

    #[test]
    fn the_track_gives_steps_and_never_off() {
        // A 214px track: the thumb's middle runs from 7 to 207.
        assert_eq!(scale_at(107.0, 0.0, 214.0), 0.5);
        assert_eq!(scale_at(900.0, 0.0, 214.0), 1.0);
        assert_eq!(scale_at(-50.0, 0.0, 214.0), STEP);
        assert!((scale_at(118.0, 0.0, 214.0) - 0.55).abs() < 1e-9);
    }

    #[test]
    fn strengths_are_rounded_and_off_ones_left_out() {
        let half = with_scale(AdapterScales::new(), "Nano-Open", 0.30000000000000004);
        assert_eq!(half.get("Nano-Open"), Some(&0.3));
        assert_eq!(on_text(&nano(), Some(&half)).as_deref(), Some("Open 0.3"));
        assert!(with_scale(half, "Nano-Open", 0.0).is_empty());
        assert_eq!(on_text(&nano(), None), None);
    }

    #[test]
    fn rows_say_when_the_server_starts_and_older_daemons_send_neither() {
        assert_eq!(nano().row_tags().as_deref(), Some("starts when used"));
        let mut old = serde_json::to_value(nano()).unwrap();
        old.as_object_mut().unwrap().retain(|k, _| k != "adapters" && k != "serverState");
        let old: ModelInfo = serde_json::from_value(old).unwrap();
        assert!(old.adapters.is_empty() && old.row_tags().is_none());
    }
}
