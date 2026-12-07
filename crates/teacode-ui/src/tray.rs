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
pub use imp::{is_active, sync};

#[cfg(not(target_os = "windows"))]
pub fn sync(_cx: &mut App) {}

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
        available: CheckMenuItem,
        devices: MenuItem,
        mcp: MenuItem,
        quit: MenuItem,
    }

    struct Live {
        icon: TrayIcon,
        items: Items,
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

    fn build(cx: &App) -> anyhow::Result<Live> {
        let prefs = cx.global::<Shell>().prefs;
        let items = Items {
            open: MenuItem::new("Open teacode", true, None),
            status: MenuItem::new("Daemon starting…", false, None),
            run_in_background: CheckMenuItem::new("Run in background", true, prefs.run_in_background, None),
            launch_at_startup: CheckMenuItem::new("Launch at startup", true, prefs.launch_at_startup, None),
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
            &items.devices,
            &items.mcp,
            &PredefinedMenuItem::separator(),
            &items.quit,
        ])?;
        // Resource 1 is assets/icon/teacode.ico, embedded by build.rs.
        let icon = Icon::from_resource(1, None)?;
        let icon = TrayIconBuilder::new()
            .with_id("teacode")
            .with_icon(icon)
            .with_tooltip("teacode")
            .with_menu(Box::new(menu))
            .with_menu_on_left_click(false)
            .build()?;
        Ok(Live { icon, items })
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
                    crate::show_main_window(cx);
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
                    RpcInbox::Event(_) => {}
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
