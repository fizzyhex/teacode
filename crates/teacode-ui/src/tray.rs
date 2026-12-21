//! The system tray icon and its menu (Windows; a no-op stub elsewhere for now).
//!
//! The tray exists only while it's wanted: when "Run in background" or "Launch
//! at startup" is on, or when teacode was started with `--background`. Nobody
//! who leaves those off ever sees it.
//!
//! GPUI integration: `tray-icon` creates a hidden message window on the main
//! thread, and GPUI's Windows loop (`GetMessageW(None, ..)` + `DispatchMessageW`)
//! already pumps every window on that thread, so tray clicks and the context
//! menu work without a loop of our own. Clicks land in tray-icon's global
//! channels; a GPUI foreground task drains them (and the tray's own daemon
//! connection) a few times a second, so nothing re-enters GPUI from a window
//! procedure.

use gpui::App;

/// Turns "Run in background" on or off, saves it, and shows or hides the tray to match.
pub fn set_run_in_background(cx: &mut App, on: bool) {
    crate::update_prefs(cx, |p| p.run_in_background = on);
    sync(cx);
}

/// Turns "Launch at startup" on or off: saves it, writes or removes the OS
/// autostart entry, and shows or hides the tray to match.
pub fn set_launch_at_startup(cx: &mut App, on: bool) {
    crate::update_prefs(cx, |p| p.launch_at_startup = on);
    if let Err(err) = crate::ui_prefs::reconcile_startup(on) {
        eprintln!("[tray] could not update launch at startup: {err}");
    }
    sync(cx);
}

/// Turns notifications on or off (the sound follows: it can't play without them).
pub fn set_notifications(cx: &mut App, on: bool) {
    crate::update_prefs(cx, |p| p.notifications = on);
    sync(cx);
}

/// Turns the notification sound on or off.
pub fn set_notification_sound(cx: &mut App, on: bool) {
    crate::update_prefs(cx, |p| p.notification_sound = on);
    sync(cx);
}

/// Turns the "agent finished" flash on or off.
pub fn set_flash_on_done(cx: &mut App, on: bool) {
    crate::update_prefs(cx, |p| p.flash_on_done = on);
    if !on {
        crate::notify::user_returned(cx);
    }
    sync(cx);
}

/// The status line for the menu and tooltip.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DaemonState {
    Connecting,
    Running,
    Down(String),
    SignInFailed(String),
}

/// Formats the tray status line, e.g. "Daemon running · 1 device linked".
pub fn status_line(state: &DaemonState, linked: Option<usize>) -> String {
    match state {
        DaemonState::Connecting => "Daemon starting…".to_string(),
        DaemonState::Running => match linked {
            Some(0) | None => "Daemon running".to_string(),
            Some(1) => "Daemon running · 1 device linked".to_string(),
            Some(n) => format!("Daemon running · {n} devices linked"),
        },
        DaemonState::Down(_) => "Daemon not running".to_string(),
        DaemonState::SignInFailed(why) => format!("Daemon: {why}"),
    }
}

#[cfg(target_os = "windows")]
pub use imp::{call_daemon, is_active, set_app_icon, set_badge, sync};

#[cfg(not(target_os = "windows"))]
pub fn sync(_cx: &mut App) {}

#[cfg(not(target_os = "windows"))]
pub fn set_badge(_cx: &mut App, _on: bool) {}

#[cfg(not(target_os = "windows"))]
pub fn set_app_icon(_cx: &mut App, _png32: &'static [u8]) {}

#[cfg(not(target_os = "windows"))]
pub fn call_daemon(_cx: &mut App, _tag: &str, _method: &str, _params: serde_json::Value) -> bool {
    false
}

/// No tray on this platform yet, so `--background` falls back to a window.
#[cfg(not(target_os = "windows"))]
pub fn is_active(_cx: &App) -> bool {
    false
}

#[cfg(target_os = "windows")]
mod imp {
    use std::sync::mpsc::Receiver;
    use std::time::{Duration, Instant};

    use gpui::{App, Global};
    use serde_json::json;
    use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
    use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};

    use super::{status_line, DaemonState};
    use crate::app::{AppCommand, Sheet};
    use crate::protocol::{DaemonEvent, DaemonSettingsInfo, PeerInfo, PeerLinkState};
    use crate::rpc::{DaemonClient, RpcInbox};
    use crate::Shell;

    const POLL: Duration = Duration::from_millis(150);
    const PEERS_REFRESH: Duration = Duration::from_secs(30);

    struct Items {
        open: MenuItem,
        status: MenuItem,
        run_in_background: CheckMenuItem,
        launch_at_startup: CheckMenuItem,
        notifications: CheckMenuItem,
        sound: CheckMenuItem,
        flash: CheckMenuItem,
        available: CheckMenuItem,
        devices: MenuItem,
        mcp: MenuItem,
        quit: MenuItem,
    }

    struct Live {
        icon: TrayIcon,
        items: Items,
        /// The badged variant ("an agent is done"), and whether it's showing.
        badge: Option<Icon>,
        badged: bool,
    }

    /// The tray's own connection to the daemon, so it works with no window open.
    struct Link {
        client: DaemonClient,
        rx: Receiver<RpcInbox>,
        state: DaemonState,
        linked: Option<usize>,
        available: Option<bool>,
        is_owner: bool,
        peers_asked_at: Option<Instant>,
    }

    #[derive(Default)]
    struct TrayGlobal {
        live: Option<Live>,
        link: Option<Link>,
        /// The chosen app icon at 32px (see app_icon); None: the exe's own.
        app_png: Option<&'static [u8]>,
    }

    impl Global for TrayGlobal {}

    pub fn is_active(cx: &App) -> bool {
        cx.try_global::<TrayGlobal>().is_some_and(|t| t.live.is_some())
    }

    /// Shows or removes the tray to match the prefs and `--background`.
    pub fn sync(cx: &mut App) {
        if !cx.has_global::<TrayGlobal>() {
            cx.set_global(TrayGlobal::default());
        }
        let wanted = cx.global::<Shell>().tray_wanted();
        let active = is_active(cx);
        if wanted && !active {
            match build(cx) {
                Ok(live) => {
                    eprintln!("[tray] icon shown");
                    cx.global_mut::<TrayGlobal>().live = Some(live);
                    ensure_link(cx);
                    refresh(cx);
                }
                Err(err) => eprintln!("[tray] could not create the tray icon: {err}"),
            }
        } else if !wanted && active {
            // Never leave teacode running with neither a window nor a tray.
            crate::show_main_window(cx);
            cx.global_mut::<TrayGlobal>().live = None;
        } else if active {
            refresh(cx);
        }
    }

    /// The tray icon without the badge: the chosen app icon, else the exe's own.
    fn plain_icon(png: Option<&'static [u8]>) -> Option<Icon> {
        match png {
            Some(png) => {
                let img = image::load_from_memory(png).ok()?.to_rgba8();
                let (w, h) = img.dimensions();
                Icon::from_rgba(img.into_raw(), w, h).ok()
            }
            None => Icon::from_resource(1, None).ok(),
        }
    }

    /// Shows the chosen app icon in the tray (and its badged form when an agent is done).
    pub fn set_app_icon(cx: &mut App, png32: &'static [u8]) {
        if !cx.has_global::<TrayGlobal>() {
            cx.set_global(TrayGlobal::default());
        }
        let tray = cx.global_mut::<TrayGlobal>();
        tray.app_png = Some(png32);
        let Some(live) = tray.live.as_mut() else {
            return;
        };
        live.badge = badge_icon(png32);
        let icon = if live.badged { live.badge.clone() } else { plain_icon(Some(png32)) };
        if let Some(icon) = icon {
            let _ = live.icon.set_icon(Some(icon));
        }
    }

    fn build(cx: &App) -> anyhow::Result<Live> {
        let prefs = cx.global::<Shell>().prefs;
        let items = Items {
            open: MenuItem::new("Open teacode", true, None),
            status: MenuItem::new("Daemon starting…", false, None),
            run_in_background: CheckMenuItem::new("Run in background", true, prefs.run_in_background, None),
            launch_at_startup: CheckMenuItem::new("Launch at startup", true, prefs.launch_at_startup, None),
            notifications: CheckMenuItem::new("Notifications", true, prefs.notifications, None),
            sound: CheckMenuItem::new("Notification sound", prefs.notifications, prefs.notification_sound, None),
            flash: CheckMenuItem::new("Flash when an agent finishes", true, prefs.flash_on_done, None),
            available: CheckMenuItem::new("Available to my devices", false, false, None),
            devices: MenuItem::new("Devices…", true, None),
            mcp: MenuItem::new("MCP servers…", true, None),
            quit: MenuItem::new("Quit teacode", true, None),
        };
        let menu = Menu::new();
        menu.append_items(&[
            &items.open,
            &items.status,
            &PredefinedMenuItem::separator(),
            &items.run_in_background,
            &items.launch_at_startup,
            &items.available,
            &PredefinedMenuItem::separator(),
            &items.notifications,
            &items.sound,
            &items.flash,
            &PredefinedMenuItem::separator(),
            &items.devices,
            &items.mcp,
            &PredefinedMenuItem::separator(),
            &items.quit,
        ])?;
        // The chosen app icon, else resource 1 (assets/icon/teacode.ico, embedded by build.rs).
        let png = cx.global::<TrayGlobal>().app_png;
        let icon = match plain_icon(png) {
            Some(icon) => icon,
            None => Icon::from_resource(1, None)?,
        };
        let icon = TrayIconBuilder::new()
            .with_id("teacode")
            .with_icon(icon)
            .with_tooltip("teacode")
            .with_menu(Box::new(menu))
            .with_menu_on_left_click(false)
            .build()?;
        Ok(Live { icon, items, badge: badge_icon(png.unwrap_or(crate::notify::TRAY_PNG)), badged: false })
    }

    /// The tray icon with the amber "done" dot, drawn on the 32px teacode icon.
    fn badge_icon(png: &[u8]) -> Option<Icon> {
        let img = image::load_from_memory(png).ok()?.to_rgba8();
        let (w, h) = img.dimensions();
        if w != h {
            return None;
        }
        let rgba = crate::notify::flash::badge_rgba(img.as_raw(), w, crate::notify::BADGE_DOT);
        Icon::from_rgba(rgba, w, h).ok()
    }

    /// Shows the badged icon or the normal one.
    pub fn set_badge(cx: &mut App, on: bool) {
        if !cx.has_global::<TrayGlobal>() {
            return;
        }
        let tray = cx.global_mut::<TrayGlobal>();
        let png = tray.app_png;
        let Some(live) = tray.live.as_mut() else {
            return;
        };
        if live.badged == on {
            return;
        }
        let icon = if on { live.badge.clone() } else { plain_icon(png) };
        if let Some(icon) = icon {
            if live.icon.set_icon(Some(icon)).is_ok() {
                live.badged = on;
            }
        }
    }

    /// Sends an RPC on the tray's own daemon connection; false when there is none.
    pub fn call_daemon(cx: &mut App, tag: &str, method: &str, params: serde_json::Value) -> bool {
        match cx.try_global::<TrayGlobal>().and_then(|t| t.link.as_ref()) {
            Some(link) => {
                link.client.call(tag, method, params);
                true
            }
            None => false,
        }
    }

    fn ensure_link(cx: &mut App) {
        if cx.global::<TrayGlobal>().link.is_some() {
            return;
        }
        let url = cx.global::<Shell>().daemon_url.clone();
        let (client, rx) = DaemonClient::spawn_with_capabilities(url, &[]);
        cx.global_mut::<TrayGlobal>().link = Some(Link {
            client,
            rx,
            state: DaemonState::Connecting,
            linked: None,
            available: None,
            is_owner: false,
            peers_asked_at: None,
        });
        cx.spawn(async move |cx| loop {
            cx.background_executor().timer(POLL).await;
            cx.update(poll);
        })
        .detach();
    }

    /// Drains tray clicks, menu picks and the daemon connection.
    fn poll(cx: &mut App) {
        while let Ok(event) = TrayIconEvent::receiver().try_recv() {
            match event {
                TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. }
                | TrayIconEvent::DoubleClick { button: MouseButton::Left, .. } => {
                    crate::notify::user_returned(cx);
                    crate::show_main_window(cx);
                }
                // The context menu opens: the user has seen the badge.
                TrayIconEvent::Click { button: MouseButton::Right, button_state: MouseButtonState::Up, .. } => {
                    crate::notify::user_returned(cx);
                }
                _ => {}
            }
        }
        while let Ok(event) = MenuEvent::receiver().try_recv() {
            on_menu(cx, event);
        }
        poll_link(cx);
    }

    enum Pick {
        Open,
        Sheet(Sheet),
        Quit,
        RunInBackground(bool),
        LaunchAtStartup(bool),
        Notifications(bool),
        Sound(bool),
        Flash(bool),
        Available(bool),
    }

    fn on_menu(cx: &mut App, event: MenuEvent) {
        let pick = {
            let Some(live) = cx.global::<TrayGlobal>().live.as_ref() else {
                return;
            };
            let items = &live.items;
            let id = event.id();
            // For check items muda has already flipped the check when the click arrives.
            if id == items.open.id() {
                Pick::Open
            } else if id == items.devices.id() {
                Pick::Sheet(Sheet::Devices)
            } else if id == items.mcp.id() {
                Pick::Sheet(Sheet::Mcp)
            } else if id == items.quit.id() {
                Pick::Quit
            } else if id == items.run_in_background.id() {
                Pick::RunInBackground(items.run_in_background.is_checked())
            } else if id == items.launch_at_startup.id() {
                Pick::LaunchAtStartup(items.launch_at_startup.is_checked())
            } else if id == items.notifications.id() {
                Pick::Notifications(items.notifications.is_checked())
            } else if id == items.sound.id() {
                Pick::Sound(items.sound.is_checked())
            } else if id == items.flash.id() {
                Pick::Flash(items.flash.is_checked())
            } else if id == items.available.id() {
                Pick::Available(items.available.is_checked())
            } else {
                return;
            }
        };
        match pick {
            Pick::Open => {
                crate::show_main_window(cx);
            }
            Pick::Sheet(sheet) => crate::run_app_command(cx, AppCommand::OpenSheet(sheet)),
            Pick::Quit => cx.quit(),
            Pick::RunInBackground(on) => super::set_run_in_background(cx, on),
            Pick::LaunchAtStartup(on) => super::set_launch_at_startup(cx, on),
            Pick::Notifications(on) => super::set_notifications(cx, on),
            Pick::Sound(on) => super::set_notification_sound(cx, on),
            Pick::Flash(on) => super::set_flash_on_done(cx, on),
            Pick::Available(on) => {
                if let Some(link) = cx.global::<TrayGlobal>().link.as_ref() {
                    link.client.call("tray.settings.set", "settings.set", json!({ "availableToDevices": on }));
                }
                // Until the daemon confirms, show the last known value.
                refresh(cx);
            }
        }
    }

    fn poll_link(cx: &mut App) {
        let mut changed = false;
        // With no window, the tray's connection is the one notifications listen to.
        let feed_notify = !cx.global::<Shell>().has_window();
        let mut for_notify: Vec<DaemonEvent> = Vec::new();
        {
            let tray = cx.global_mut::<TrayGlobal>();
            let Some(link) = tray.link.as_mut() else {
                return;
            };
            while let Ok(msg) = link.rx.try_recv() {
                changed |= !matches!(
                    msg,
                    RpcInbox::Event(ref ev)
                        if !matches!(ev, DaemonEvent::SettingsUpdated { .. } | DaemonEvent::PeersUpdated { .. })
                );
                match msg {
                    RpcInbox::Authenticated(hello) => {
                        link.is_owner = hello.principal.kind == crate::protocol::AuthorKind::Owner;
                    }
                    RpcInbox::Connected => {
                        link.state = DaemonState::Running;
                        link.client.call("tray.settings.get", "settings.get", json!({}));
                        link.client.call("tray.peers.list", "peers.list", json!({}));
                        link.peers_asked_at = Some(Instant::now());
                    }
                    RpcInbox::Disconnected(why) => {
                        link.state = DaemonState::Down(why);
                        link.available = None;
                        link.linked = None;
                    }
                    RpcInbox::AuthFailed(why) => {
                        link.state = DaemonState::SignInFailed(why);
                        link.available = None;
                    }
                    RpcInbox::Event(DaemonEvent::SettingsUpdated { settings }) => {
                        link.available = Some(settings.available_to_devices);
                    }
                    RpcInbox::Event(DaemonEvent::PeersUpdated { peers }) => {
                        link.linked = Some(count_linked(&peers));
                    }
                    RpcInbox::Event(ev) => {
                        if feed_notify {
                            for_notify.push(ev);
                        }
                    }
                    // The tray opens no sessions.
                    RpcInbox::Session(_) => {}
                    RpcInbox::Response { tag, result } => match tag.as_str() {
                        "tray.settings.get" | "tray.settings.set" => match result {
                            Ok(val) => {
                                if let Ok(s) = serde_json::from_value::<DaemonSettingsInfo>(val) {
                                    link.available = Some(s.available_to_devices);
                                }
                            }
                            // A failed set leaves the old value; refresh() puts the check back.
                            Err(err) => eprintln!("[tray] {tag}: {err}"),
                        },
                        "tray.peers.list" => {
                            // Older daemons answer -32010 "not implemented": just show no count.
                            link.linked = result
                                .ok()
                                .and_then(|v| serde_json::from_value::<Vec<PeerInfo>>(v).ok())
                                .map(|peers| count_linked(&peers));
                        }
                        _ => {}
                    },
                }
            }
            if link.state == DaemonState::Running
                && link.peers_asked_at.is_none_or(|t| t.elapsed() >= PEERS_REFRESH)
            {
                link.client.call("tray.peers.list", "peers.list", json!({}));
                link.peers_asked_at = Some(Instant::now());
            }
        }
        for ev in &for_notify {
            crate::notify::observe(cx, ev);
        }
        if cx.global_mut::<Shell>().daemon_exited() {
            if let Some(link) = cx.global_mut::<TrayGlobal>().link.as_mut() {
                if !matches!(link.state, DaemonState::Down(_)) {
                    link.state = DaemonState::Down("exited".into());
                    changed = true;
                }
            }
        }
        if changed {
            refresh(cx);
        }
    }

    fn count_linked(peers: &[PeerInfo]) -> usize {
        peers.iter().filter(|p| p.state == PeerLinkState::Linked).count()
    }

    /// Pushes prefs and daemon state into the menu and tooltip.
    fn refresh(cx: &mut App) {
        let prefs = cx.global::<Shell>().prefs;
        let tray = cx.global::<TrayGlobal>();
        let Some(live) = tray.live.as_ref() else {
            return;
        };
        let items = &live.items;
        items.run_in_background.set_checked(prefs.run_in_background);
        items.launch_at_startup.set_checked(prefs.launch_at_startup);
        items.notifications.set_checked(prefs.notifications);
        items.sound.set_checked(prefs.notification_sound);
        items.sound.set_enabled(prefs.notifications);
        items.flash.set_checked(prefs.flash_on_done);
        let (line, available, can_toggle) = match tray.link.as_ref() {
            Some(link) => (
                status_line(&link.state, link.linked),
                link.available.unwrap_or(false),
                link.is_owner && link.available.is_some(),
            ),
            None => (status_line(&DaemonState::Connecting, None), false, false),
        };
        items.status.set_text(&line);
        items.available.set_checked(available);
        items.available.set_enabled(can_toggle);
        let _ = live.icon.set_tooltip(Some(format!("teacode\n{line}")));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_line_counts_devices() {
        assert_eq!(status_line(&DaemonState::Running, Some(1)), "Daemon running · 1 device linked");
        assert_eq!(status_line(&DaemonState::Running, Some(3)), "Daemon running · 3 devices linked");
        assert_eq!(status_line(&DaemonState::Running, None), "Daemon running");
        assert_eq!(status_line(&DaemonState::Running, Some(0)), "Daemon running");
        assert_eq!(status_line(&DaemonState::Down("x".into()), Some(2)), "Daemon not running");
        assert_eq!(status_line(&DaemonState::Connecting, None), "Daemon starting…");
    }
}
