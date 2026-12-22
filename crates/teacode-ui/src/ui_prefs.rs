//! Desktop-shell preferences (`<TEACODE_HOME>/ui.json`) and launch-at-startup.
//!
//! Both options are off by default, so nothing changes for anyone who never
//! opens the tray:
//! - `runInBackground`: closing the window hides it to the tray.
//! - `launchAtStartup`: the OS starts `teacode-ui --background` at sign-in
//!   (HKCU `...\CurrentVersion\Run` on Windows; an XDG autostart entry on Linux
//!   and a LaunchAgent on macOS, which are written but not yet tested).
//!
//! The notification options (`notifications`, `notificationSound`,
//! `flashOnDone`; see `crate::notify`) are on by default.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::palette::Scheme;

/// The sidebar's width as it comes, and the narrowest and widest it can be made.
pub const SIDEBAR_W: u32 = 260;
pub const SIDEBAR_MIN: u32 = 220;
pub const SIDEBAR_MAX: u32 = 480;

/// The command-line flag that starts teacode in the tray with no window.
pub const BACKGROUND_FLAG: &str = "--background";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UiPrefs {
    pub run_in_background: bool,
    pub launch_at_startup: bool,
    /// Toasts for handoffs, questions and failures while teacode isn't in front (on by default).
    pub notifications: bool,
    /// The toasts' sound cue (on by default).
    pub notification_sound: bool,
    /// The tray icon and taskbar button flash when an agent finishes (on by default).
    pub flash_on_done: bool,
    /// The app's colours (crate::palette).
    pub scheme: Scheme,
    /// The sidebar's width in logical pixels.
    #[serde(deserialize_with = "sidebar_width")]
    pub sidebar_width: u32,
}

/// Any number is brought within reach; anything else is the default. Never an error, which would
/// lose the other prefs with it.
fn sidebar_width<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u32, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(value.as_f64().map_or(SIDEBAR_W, |w| w.round().clamp(SIDEBAR_MIN as f64, SIDEBAR_MAX as f64) as u32))
}

impl Default for UiPrefs {
    fn default() -> Self {
        Self {
            run_in_background: false,
            launch_at_startup: false,
            notifications: true,
            notification_sound: true,
            flash_on_done: true,
            scheme: Scheme::default(),
            sidebar_width: SIDEBAR_W,
        }
    }
}

impl UiPrefs {
    /// `<TEACODE_HOME or ~/.teacode>/ui.json`.
    pub fn default_path() -> Option<PathBuf> {
        crate::rpc::teacode_home().map(|home| home.join("ui.json"))
    }

    /// Reads the prefs, falling back to the defaults when the file is missing or unreadable.
    pub fn load(path: &Path) -> Self {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    /// Writes the prefs through a temp file so a crash never leaves half a file.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        let json = serde_json::to_string_pretty(self).map_err(std::io::Error::other)?;
        std::fs::write(&tmp, format!("{json}\n"))?;
        std::fs::rename(&tmp, path)
    }
}

// ---- Launch at startup ------------------------------------------------------------

/// The command the OS runs at sign-in: the quoted exe path plus `--background`.
pub fn startup_command(exe: &Path) -> String {
    format!("\"{}\" {BACKGROUND_FLAG}", exe.display())
}

/// Why this process may not touch the OS autostart entry, or `None` when it may.
///
/// The entry is per user, not per teacode home, so only the user's real install
/// owns it: `TEACODE_HOME` unset or the default `~/.teacode`, and no
/// `TEACODE_AUTOMATION` script. A scratch home (tests, agents, demos) would
/// otherwise delete or repoint the user's launch-at-startup entry.
pub fn startup_entry_blocked() -> Option<&'static str> {
    if cfg!(test) {
        return Some("tests never touch the real autostart entry");
    }
    startup_entry_blocked_for(
        std::env::var_os("TEACODE_HOME").as_deref(),
        std::env::var_os("TEACODE_AUTOMATION").as_deref(),
        crate::util::home_dir().as_deref(),
    )
}

/// [`startup_entry_blocked`] over explicit inputs.
pub fn startup_entry_blocked_for(
    teacode_home: Option<&std::ffi::OsStr>,
    automation: Option<&std::ffi::OsStr>,
    user_home: Option<&Path>,
) -> Option<&'static str> {
    if automation.is_some_and(|v| !v.is_empty()) {
        return Some("TEACODE_AUTOMATION is set");
    }
    let Some(home) = teacode_home.filter(|v| !v.is_empty()) else {
        return None;
    };
    let Some(default) = user_home.map(|h| h.join(".teacode")) else {
        return Some("TEACODE_HOME is set and the default home is unknown");
    };
    if same_dir(Path::new(home), &default) {
        None
    } else {
        Some("TEACODE_HOME is not the default ~/.teacode")
    }
}

/// Path equality that ignores trailing separators, `.` parts, separator style
/// and (on Windows) case; resolves both sides when they exist.
fn same_dir(a: &Path, b: &Path) -> bool {
    if let (Ok(ca), Ok(cb)) = (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        return ca == cb;
    }
    fn norm(p: &Path) -> String {
        let parts: Vec<String> = p
            .components()
            .filter(|c| !matches!(c, std::path::Component::CurDir))
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        let joined = parts.join("/");
        if cfg!(windows) {
            joined.to_lowercase()
        } else {
            joined
        }
    }
    norm(a) == norm(b)
}

/// Makes the OS autostart entry match `enabled`: written (or rewritten, if the exe
/// moved) when on, removed when off. Errors are returned for logging only.
///
/// Refuses (and leaves the entry alone) unless [`startup_entry_blocked`] allows it.
pub fn reconcile_startup(enabled: bool) -> std::io::Result<()> {
    if let Some(why) = startup_entry_blocked() {
        return Err(std::io::Error::other(format!("left the autostart entry alone: {why}")));
    }
    let exe = std::env::current_exe()?;
    autostart::apply(enabled, &exe)
}

#[cfg(target_os = "windows")]
mod autostart {
    use std::path::Path;

    use super::registry;

    pub const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    pub const RUN_VALUE: &str = "teacode";

    pub fn apply(enabled: bool, exe: &Path) -> std::io::Result<()> {
        apply_in(RUN_KEY, RUN_VALUE, enabled, exe)
    }

    /// Same as [`apply`] against any HKCU subkey (tests use a scratch key).
    pub fn apply_in(subkey: &str, name: &str, enabled: bool, exe: &Path) -> std::io::Result<()> {
        let current = registry::get_string(subkey, name);
        if enabled {
            let want = super::startup_command(exe);
            if current.as_deref() != Some(want.as_str()) {
                registry::set_string(subkey, name, &want)?;
            }
        } else if current.is_some() {
            registry::delete_value(subkey, name)?;
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod autostart {
    use std::path::{Path, PathBuf};

    fn entry_path() -> Option<PathBuf> {
        let config = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| crate::util::home_dir().map(|h| h.join(".config")))?;
        Some(config.join("autostart").join("teacode.desktop"))
    }

    pub fn apply(enabled: bool, exe: &Path) -> std::io::Result<()> {
        let path = entry_path().ok_or_else(|| std::io::Error::other("no config dir"))?;
        if enabled {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            std::fs::write(&path, super::xdg_desktop_entry(exe))
        } else if path.exists() {
            std::fs::remove_file(&path)
        } else {
            Ok(())
        }
    }
}

#[cfg(target_os = "macos")]
mod autostart {
    use std::path::{Path, PathBuf};

    pub const LABEL: &str = "dev.teacode.ui";

    fn plist_path() -> Option<PathBuf> {
        crate::util::home_dir()
            .map(|h| h.join("Library").join("LaunchAgents").join(format!("{LABEL}.plist")))
    }

    pub fn apply(enabled: bool, exe: &Path) -> std::io::Result<()> {
        let path = plist_path().ok_or_else(|| std::io::Error::other("no home dir"))?;
        if enabled {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            std::fs::write(&path, super::launch_agent_plist(LABEL, exe))
        } else if path.exists() {
            std::fs::remove_file(&path)
        } else {
            Ok(())
        }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
mod autostart {
    pub fn apply(_enabled: bool, _exe: &std::path::Path) -> std::io::Result<()> {
        Ok(())
    }
}

/// XDG autostart entry (`~/.config/autostart/teacode.desktop`).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn xdg_desktop_entry(exe: &Path) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=teacode\nComment=teacode agent harness\nExec={}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n",
        startup_command(exe)
    )
}

/// LaunchAgent plist (`~/Library/LaunchAgents/<label>.plist`).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn launch_agent_plist(label: &str, exe: &Path) -> String {
    fn esc(s: &str) -> String {
        s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
    }
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n<dict>\n\
  <key>Label</key><string>{}</string>\n\
  <key>ProgramArguments</key>\n  <array>\n    <string>{}</string>\n    <string>{BACKGROUND_FLAG}</string>\n  </array>\n\
  <key>RunAtLoad</key><true/>\n\
</dict>\n</plist>\n",
        esc(label),
        esc(&exe.display().to_string())
    )
}

/// Minimal HKCU string-value helpers (also used by the toast registration).
#[cfg(target_os = "windows")]
pub(crate) mod registry {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, WIN32_ERROR};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteKeyValueW, RegGetValueW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ, RRF_RT_REG_SZ,
    };

    fn check(err: WIN32_ERROR) -> std::io::Result<()> {
        if err == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(std::io::Error::from_raw_os_error(err.0 as i32))
        }
    }

    pub fn get_string(subkey: &str, name: &str) -> Option<String> {
        let subkey = HSTRING::from(subkey);
        let name = HSTRING::from(name);
        unsafe {
            let mut bytes: u32 = 0;
            let err = RegGetValueW(HKEY_CURRENT_USER, &subkey, &name, RRF_RT_REG_SZ, None, None, Some(&mut bytes));
            if err != ERROR_SUCCESS || bytes == 0 {
                return None;
            }
            let mut buf = vec![0u16; (bytes as usize).div_ceil(2)];
            let err = RegGetValueW(
                HKEY_CURRENT_USER,
                &subkey,
                &name,
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr().cast()),
                Some(&mut bytes),
            );
            if err != ERROR_SUCCESS {
                return None;
            }
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            Some(String::from_utf16_lossy(&buf[..len]))
        }
    }

    pub fn set_string(subkey: &str, name: &str, value: &str) -> std::io::Result<()> {
        let subkey = HSTRING::from(subkey);
        let name = HSTRING::from(name);
        let data: Vec<u8> = value
            .encode_utf16()
            .chain(std::iter::once(0))
            .flat_map(|c| c.to_le_bytes())
            .collect();
        unsafe {
            let mut key = HKEY::default();
            check(RegCreateKeyExW(
                HKEY_CURRENT_USER,
                &subkey,
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                None,
                &mut key,
                None,
            ))?;
            let res = check(RegSetValueExW(key, &name, None, REG_SZ, Some(&data)));
            let _ = RegCloseKey(key);
            res
        }
    }

    pub fn delete_value(subkey: &str, name: &str) -> std::io::Result<()> {
        let subkey = HSTRING::from(subkey);
        let name = HSTRING::from(name);
        let err = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, &subkey, &name) };
        if err == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        check(err)
    }

    /// Test-only: removes a scratch subkey and everything under it.
    #[cfg(test)]
    pub fn delete_tree(subkey: &str) {
        let subkey = HSTRING::from(subkey);
        unsafe {
            let _ = windows::Win32::System::Registry::RegDeleteTreeW(HKEY_CURRENT_USER, &subkey);
            let _ = windows::Win32::System::Registry::RegDeleteKeyW(HKEY_CURRENT_USER, &subkey);
        }
    }

    /// Test-only: removes a key only when it has no subkeys left.
    #[cfg(test)]
    pub fn delete_key_if_empty(subkey: &str) {
        let subkey = HSTRING::from(subkey);
        unsafe {
            let _ = windows::Win32::System::Registry::RegDeleteKeyW(HKEY_CURRENT_USER, &subkey);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("teacode-ui-prefs-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn sidebar_width_loads_whatever_the_file_says() {
        let dir = scratch_dir("sidebar");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ui.json");
        let load = |width: &str| {
            std::fs::write(&path, format!("{{\"runInBackground\": true{width}}}")).unwrap();
            let prefs = UiPrefs::load(&path);
            assert!(prefs.run_in_background, "the other prefs were lost over {width:?}");
            prefs.sidebar_width
        };
        // A file from before there was one.
        assert_eq!(load(""), SIDEBAR_W);
        assert_eq!(load(", \"sidebarWidth\": 320"), 320);
        assert_eq!(load(", \"sidebarWidth\": 320.4"), 320);
        assert_eq!(load(", \"sidebarWidth\": -5"), SIDEBAR_MIN);
        assert_eq!(load(", \"sidebarWidth\": 1e12"), SIDEBAR_MAX);
        for silly in ["null", "\"wide\"", "[1]", "{}", "true"] {
            assert_eq!(load(&format!(", \"sidebarWidth\": {silly}")), SIDEBAR_W);
        }
        let prefs = UiPrefs { sidebar_width: 333, ..UiPrefs::default() };
        prefs.save(&path).unwrap();
        assert_eq!(UiPrefs::load(&path), prefs);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prefs_default_off_and_round_trip() {
        let dir = scratch_dir("rt");
        let path = dir.join("ui.json");
        assert_eq!(UiPrefs::load(&path), UiPrefs::default());
        assert!(!UiPrefs::default().run_in_background);
        assert!(!UiPrefs::default().launch_at_startup);

        let prefs = UiPrefs { run_in_background: true, notification_sound: false, ..UiPrefs::default() };
        prefs.save(&path).unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("\"runInBackground\": true"), "{raw}");
        assert!(raw.contains("\"launchAtStartup\": false"), "{raw}");
        assert!(raw.contains("\"notifications\": true"), "{raw}");
        assert!(raw.contains("\"notificationSound\": false"), "{raw}");
        assert!(raw.contains("\"flashOnDone\": true"), "{raw}");
        assert_eq!(UiPrefs::load(&path), prefs);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prefs_tolerate_partial_and_bad_files() {
        let dir = scratch_dir("partial");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ui.json");
        std::fs::write(&path, r#"{"launchAtStartup":true,"somethingElse":1}"#).unwrap();
        assert_eq!(UiPrefs::load(&path), UiPrefs { launch_at_startup: true, ..UiPrefs::default() });
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(UiPrefs::load(&path), UiPrefs::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn notification_prefs_default_on_and_persist() {
        let d = UiPrefs::default();
        assert!(d.notifications && d.notification_sound && d.flash_on_done);
        let dir = scratch_dir("notify");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ui.json");
        // A file from before these options keeps them on.
        std::fs::write(&path, r#"{"runInBackground":true,"launchAtStartup":false}"#).unwrap();
        let old = UiPrefs::load(&path);
        assert!(old.run_in_background && old.notifications && old.notification_sound && old.flash_on_done);
        // Turning them off sticks.
        let off = UiPrefs { notifications: false, notification_sound: false, flash_on_done: false, ..old };
        off.save(&path).unwrap();
        assert_eq!(UiPrefs::load(&path), off);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unknown_scheme_leaves_the_other_prefs_alone() {
        let dir = scratch_dir("scheme");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ui.json");
        std::fs::write(&path, r#"{"runInBackground":true,"scheme":"neon"}"#).unwrap();
        assert_eq!(UiPrefs::load(&path), UiPrefs { run_in_background: true, ..UiPrefs::default() });
        let adaptive = UiPrefs { scheme: Scheme::Adaptive, ..UiPrefs::default() };
        adaptive.save(&path).unwrap();
        assert!(std::fs::read_to_string(&path).unwrap().contains("\"scheme\": \"adaptive\""));
        assert_eq!(UiPrefs::load(&path), adaptive);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn startup_command_quotes_the_exe() {
        let exe = Path::new(r"C:\Program Files\teacode\teacode-ui.exe");
        assert_eq!(
            startup_command(exe),
            r#""C:\Program Files\teacode\teacode-ui.exe" --background"#
        );
    }

    #[test]
    fn autostart_files_name_the_exe() {
        let exe = Path::new("/opt/tea code/teacode-ui");
        let desktop = xdg_desktop_entry(exe);
        assert!(desktop.contains("Exec=\"/opt/tea code/teacode-ui\" --background\n"));
        let plist = launch_agent_plist("dev.teacode.ui", exe);
        assert!(plist.contains("<string>/opt/tea code/teacode-ui</string>"));
        assert!(plist.contains("<string>--background</string>"));
        assert!(plist.contains("<key>RunAtLoad</key><true/>"));
    }

    #[test]
    fn autostart_entry_only_for_the_default_home() {
        use std::ffi::OsStr;
        let user = Path::new(r"C:\Users\someone");
        let default = user.join(".teacode");
        // Unset or empty home: the real install.
        assert_eq!(startup_entry_blocked_for(None, None, Some(user)), None);
        assert_eq!(startup_entry_blocked_for(Some(OsStr::new("")), None, Some(user)), None);
        // Explicitly the default home, in any spelling.
        assert_eq!(startup_entry_blocked_for(Some(default.as_os_str()), None, Some(user)), None);
        let trailing = format!("{}{}", default.display(), std::path::MAIN_SEPARATOR);
        assert_eq!(startup_entry_blocked_for(Some(OsStr::new(&trailing)), None, Some(user)), None);
        #[cfg(windows)]
        assert_eq!(
            startup_entry_blocked_for(Some(OsStr::new(r"c:\users\SOMEONE\.TeaCode")), None, Some(user)),
            None
        );
        // A scratch home never touches the entry.
        assert!(startup_entry_blocked_for(Some(OsStr::new(r"C:\Temp\scratch-home")), None, Some(user)).is_some());
        assert!(startup_entry_blocked_for(Some(default.as_os_str()), None, None).is_some());
        // Neither does an automation run, even on the default home.
        assert!(startup_entry_blocked_for(None, Some(OsStr::new("script.txt")), Some(user)).is_some());
        assert_eq!(startup_entry_blocked_for(None, Some(OsStr::new("")), Some(user)), None);
    }

    #[test]
    fn reconcile_refuses_under_test() {
        assert!(startup_entry_blocked().is_some());
        assert!(reconcile_startup(true).is_err());
        assert!(reconcile_startup(false).is_err());
    }

    /// Exercises the real registry code against a scratch HKCU key, never the Run key.
    #[cfg(target_os = "windows")]
    #[test]
    fn registry_run_value_round_trip_on_scratch_key() {
        let subkey = format!(r"Software\teacode-test\run-{}", std::process::id());
        let exe = Path::new(r"C:\tools\teacode-ui.exe");

        autostart::apply_in(&subkey, "teacode", true, exe).unwrap();
        assert_eq!(registry::get_string(&subkey, "teacode").as_deref(), Some(startup_command(exe).as_str()));

        // A moved exe is rewritten.
        let moved = Path::new(r"D:\new place\teacode-ui.exe");
        autostart::apply_in(&subkey, "teacode", true, moved).unwrap();
        assert_eq!(registry::get_string(&subkey, "teacode").as_deref(), Some(startup_command(moved).as_str()));

        autostart::apply_in(&subkey, "teacode", false, moved).unwrap();
        assert_eq!(registry::get_string(&subkey, "teacode"), None);
        // Removing twice is fine.
        autostart::apply_in(&subkey, "teacode", false, moved).unwrap();

        registry::delete_tree(&subkey);
        registry::delete_key_if_empty(r"Software\teacode-test");
    }
}
