//! Desktop-shell preferences (`<TEACODE_HOME>/ui.json`) and launch-at-startup.
//!
//! Both options are off by default, so nothing changes for anyone who never
//! opens the tray:
//! - `runInBackground`: closing the window hides it to the tray.
//! - `launchAtStartup`: the OS starts `teacode-ui --background` at sign-in
//!   (HKCU `...\CurrentVersion\Run` on Windows; an XDG autostart entry on Linux
//!   and a LaunchAgent on macOS, which are written but not yet tested).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// The command-line flag that starts teacode in the tray with no window.
pub const BACKGROUND_FLAG: &str = "--background";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UiPrefs {
    pub run_in_background: bool,
    pub launch_at_startup: bool,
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

/// Makes the OS autostart entry match `enabled`: written (or rewritten, if the exe
/// moved) when on, removed when off. Errors are returned for logging only.
pub fn reconcile_startup(enabled: bool) -> std::io::Result<()> {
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

/// Minimal HKCU string-value helpers.
#[cfg(target_os = "windows")]
mod registry {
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
    fn prefs_default_off_and_round_trip() {
        let dir = scratch_dir("rt");
        let path = dir.join("ui.json");
        assert_eq!(UiPrefs::load(&path), UiPrefs::default());
        assert!(!UiPrefs::default().run_in_background);
        assert!(!UiPrefs::default().launch_at_startup);

        let prefs = UiPrefs { run_in_background: true, launch_at_startup: false };
        prefs.save(&path).unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("\"runInBackground\": true"), "{raw}");
        assert!(raw.contains("\"launchAtStartup\": false"), "{raw}");
        assert_eq!(UiPrefs::load(&path), prefs);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prefs_tolerate_partial_and_bad_files() {
        let dir = scratch_dir("partial");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ui.json");
        std::fs::write(&path, r#"{"launchAtStartup":true,"somethingElse":1}"#).unwrap();
        assert_eq!(UiPrefs::load(&path), UiPrefs { run_in_background: false, launch_at_startup: true });
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(UiPrefs::load(&path), UiPrefs::default());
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
