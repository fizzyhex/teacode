//! Where an install goes: the real per-user places, or a sandbox for tests.
//!
//! Real (per user, no admin):
//! - the app in `%LOCALAPPDATA%\teacode\` (where `peer.install` and `stack deploy`
//!   already put it, so the daemon's `teacode-daemon` logon task keeps working)
//! - `teacode.lnk` in the Start menu (AppUserModelID `dev.teacode.ui`), and
//!   optionally on the desktop
//! - `HKCU\…\Uninstall\teacode` (Settings → Apps), `<dir>\bin` on the user PATH
//!
//! `TEACODE_INSTALL_SANDBOX=<folder>` puts every one of those inside that folder
//! and under `HKCU\Software\teacode-sandbox\…`, and never touches the scheduled
//! task or the Run key: an install there can't disturb the machine's real teacode.

use std::path::{Path, PathBuf};

pub const APP_EXE: &str = "teacode-ui.exe";
pub const DAEMON_EXE: &str = "teacode-daemon.exe";
pub const SHORTCUT: &str = "teacode.lnk";
pub const AUMID: &str = "dev.teacode.ui";
/// The daemon's logon task, as `peer.install` registers it.
pub const DAEMON_TASK: &str = "teacode-daemon";
/// `install.json` in the install dir: what installed it, and which version.
pub const MARKER: &str = "install.json";
pub const SANDBOX_ENV: &str = "TEACODE_INSTALL_SANDBOX";
pub const SANDBOX_REG: &str = r"Software\teacode-sandbox";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    pub dir: PathBuf,
    /// The Start menu's Programs folder.
    pub start_menu: PathBuf,
    pub desktop: PathBuf,
    /// HKCU subkey of the Apps entry.
    pub uninstall_key: String,
    /// HKCU subkey holding the user's `Path`.
    pub env_key: String,
    /// HKCU subkey of the sign-in Run entries.
    pub run_key: String,
    /// The daemon's logon task, when this install may stop and start it.
    pub task: Option<String>,
    /// Where the uninstaller copies itself to run.
    pub temp: PathBuf,
    pub sandbox: bool,
}

impl Layout {
    pub fn exe(&self) -> PathBuf {
        self.dir.join(APP_EXE)
    }

    pub fn daemon(&self) -> PathBuf {
        self.dir.join(DAEMON_EXE)
    }

    pub fn bin(&self) -> PathBuf {
        self.dir.join("bin")
    }

    pub fn start_menu_lnk(&self) -> PathBuf {
        self.start_menu.join(SHORTCUT)
    }

    pub fn desktop_lnk(&self) -> PathBuf {
        self.desktop.join(SHORTCUT)
    }

    /// Everything inside `root` (`TEACODE_INSTALL_SANDBOX`).
    pub fn sandbox(root: &Path) -> Layout {
        Layout {
            dir: root.join("LocalAppData").join("teacode"),
            start_menu: root.join("Start Menu").join("Programs"),
            desktop: root.join("Desktop"),
            uninstall_key: format!(r"{SANDBOX_REG}\Uninstall\teacode"),
            env_key: format!(r"{SANDBOX_REG}\Environment"),
            run_key: format!(r"{SANDBOX_REG}\Run"),
            task: None,
            temp: root.join("Temp"),
            sandbox: true,
        }
    }

    /// The real per-user layout, `dir` overriding the install folder.
    pub fn real(dir: Option<PathBuf>) -> Option<Layout> {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from)?;
        let appdata = std::env::var_os("APPDATA").map(PathBuf::from)?;
        let profile = std::env::var_os("USERPROFILE").map(PathBuf::from)?;
        Some(Layout {
            dir: dir.unwrap_or_else(|| local.join("teacode")),
            start_menu: known_folder_programs().unwrap_or_else(|| appdata.join(r"Microsoft\Windows\Start Menu\Programs")),
            desktop: known_folder_desktop().unwrap_or_else(|| profile.join("Desktop")),
            uninstall_key: r"Software\Microsoft\Windows\CurrentVersion\Uninstall\teacode".into(),
            env_key: "Environment".into(),
            run_key: r"Software\Microsoft\Windows\CurrentVersion\Run".into(),
            task: Some(DAEMON_TASK.into()),
            temp: std::env::temp_dir(),
            sandbox: false,
        })
    }

    /// The sandbox when `TEACODE_INSTALL_SANDBOX` is set, else the real layout.
    pub fn detect(dir: Option<PathBuf>) -> Option<Layout> {
        match std::env::var_os(SANDBOX_ENV).filter(|v| !v.is_empty()) {
            Some(root) => {
                let mut layout = Layout::sandbox(Path::new(&root));
                if let Some(dir) = dir {
                    layout.dir = dir;
                }
                Some(layout)
            }
            None => Layout::real(dir),
        }
    }
}

#[cfg(target_os = "windows")]
fn known_folder(id: &windows::core::GUID) -> Option<PathBuf> {
    use windows::Win32::UI::Shell::{SHGetKnownFolderPath, KF_FLAG_DEFAULT};
    unsafe {
        let p = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
        let s = p.to_string().ok();
        windows::Win32::System::Com::CoTaskMemFree(Some(p.0 as *const _));
        s.map(PathBuf::from)
    }
}

#[cfg(target_os = "windows")]
fn known_folder_programs() -> Option<PathBuf> {
    known_folder(&windows::Win32::UI::Shell::FOLDERID_Programs)
}

#[cfg(target_os = "windows")]
fn known_folder_desktop() -> Option<PathBuf> {
    known_folder(&windows::Win32::UI::Shell::FOLDERID_Desktop)
}

#[cfg(not(target_os = "windows"))]
fn known_folder_programs() -> Option<PathBuf> {
    None
}

#[cfg(not(target_os = "windows"))]
fn known_folder_desktop() -> Option<PathBuf> {
    None
}

/// `install.json`: written by the installer; `stack deploy` removes it (a dev build isn't the release).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    pub channel: String,
    pub version: String,
    pub installed_at: String,
}

pub fn read_marker(dir: &Path) -> Option<Marker> {
    serde_json::from_str(&std::fs::read_to_string(dir.join(MARKER)).ok()?).ok()
}

/// What's in `dir` now: nothing, a release (with its version), or another build (a dev deploy).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Existing {
    None,
    Release(String),
    Other,
}

pub fn existing(dir: &Path) -> Existing {
    if let Some(m) = read_marker(dir) {
        return Existing::Release(m.version);
    }
    if dir.join(APP_EXE).is_file() || dir.join(DAEMON_EXE).is_file() {
        Existing::Other
    } else {
        Existing::None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sandbox_keeps_everything_inside_and_off_the_real_registry() {
        let l = Layout::sandbox(Path::new(r"C:\scratch\box"));
        assert!(l.dir.starts_with(r"C:\scratch\box"));
        assert!(l.start_menu_lnk().starts_with(r"C:\scratch\box"));
        assert!(l.desktop_lnk().starts_with(r"C:\scratch\box"));
        for key in [&l.uninstall_key, &l.env_key, &l.run_key] {
            assert!(key.starts_with(SANDBOX_REG), "{key}");
        }
        assert_eq!(l.task, None);
        assert!(l.sandbox);
    }

    #[test]
    fn existing_tells_release_from_dev() {
        let dir = std::env::temp_dir().join(format!("teacode-layout-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(existing(&dir), Existing::None);
        std::fs::write(dir.join(DAEMON_EXE), b"x").unwrap();
        assert_eq!(existing(&dir), Existing::Other);
        std::fs::write(dir.join(MARKER), r#"{"channel":"release","version":"0.0.1","installedAt":"2026-12-09T00:00:00Z"}"#).unwrap();
        assert_eq!(existing(&dir), Existing::Release("0.0.1".into()));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
