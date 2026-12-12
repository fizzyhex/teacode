//! What installing and uninstalling do (no UI: the window and `--silent` both drive this).
//!
//! Install, in order, each step reported as progress:
//! 1. close teacode running from the install folder (by exact path; the daemon's
//!    logon task is ended and restarted afterwards if it was running)
//! 2. unpack the payload beside the old files as `<name>.new`, and the app (this
//!    exe's own first bytes) as `teacode-ui.exe.new`
//! 3. swap them in; write `bin\tc.cmd`, `bin\teacode.cmd` and `install.json`
//! 4. the Apps entry, `bin` on the user PATH, the Start-menu shortcut (and the
//!    desktop one when asked), launch at sign-in when asked
//! 5. the sandbox for Discord friends, only when asked (or, on an update, when an
//!    earlier release's install needs upgrading): `teacode-daemon sandbox install`,
//!    which makes Windows ask for permission once. It never fails the install.
//!
//! Nothing in `~/.teacode`, `~/.chat` or the sessions folders is touched, so an
//! upgrade keeps every session, setting, endpoint, paired device and peer link.

use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::layout::{Layout, Marker, AUMID, MARKER};
use super::payload::{self, Footer};
use super::win;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const PUBLISHER: &str = "teacode";
pub const HOMEPAGE: &str = "https://github.com/fizzyhex/teacode";

#[derive(Debug, Clone, Default)]
pub struct InstallOptions {
    /// Launch at sign-in: Some to set it, None to leave the current choice (updates).
    pub launch_at_login: Option<bool>,
    pub desktop_shortcut: bool,
    pub sandbox: SandboxStep,
}

/// What the install does about the optional sandbox (srt, for Discord friends).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SandboxStep {
    /// Leave it alone (silent installs).
    #[default]
    Skip,
    /// Install it: the user ticked the box.
    Install,
    /// Upgrade it when an earlier release installed it and the setup version moved on; never add it.
    UpgradeIfStale,
}

impl SandboxStep {
    /// The `teacode-daemon sandbox …` arguments, None for nothing to do.
    pub fn args(self) -> Option<&'static [&'static str]> {
        match self {
            SandboxStep::Skip => None,
            SandboxStep::Install => Some(&["sandbox", "install", "--json"]),
            SandboxStep::UpgradeIfStale => Some(&["sandbox", "install", "--if-outdated", "--json"]),
        }
    }
}

/// The note to show for a `sandbox install --json` run: Some(message) when it needs saying
/// (it failed, or the user declined the prompt), None when it went fine or had nothing to do.
pub fn sandbox_note(step: SandboxStep, code: i32, stdout: &str) -> Option<String> {
    let message = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .and_then(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(str::to_string));
    match code {
        0 => None,
        3 => Some("The sandbox wasn't set up: the Windows prompt was declined. Run `teacode-daemon sandbox install` when you're ready.".into()),
        _ if step == SandboxStep::UpgradeIfStale => {
            Some(format!("The sandbox needs an upgrade and it didn't finish: {} Run `teacode-daemon sandbox install`.", message.unwrap_or_default()))
        }
        _ => Some(format!("The sandbox wasn't set up: {} Run `teacode-daemon sandbox install` to try again.", message.unwrap_or_default())),
    }
}

/// Progress: how far (0..1) and what's happening, for the window or the log.
pub type Report<'a> = &'a (dyn Fn(f32, &str) + Sync);

#[derive(Debug, Clone, Default)]
pub struct Stopped {
    pub ui: Vec<u32>,
    pub daemon: Vec<u32>,
    /// The daemon's logon task was running it: start it again afterwards.
    pub task_was_running: bool,
}

#[derive(Debug, Clone)]
pub struct Outcome {
    pub exe: PathBuf,
    pub stopped: Stopped,
    /// Something to tell the user about the optional sandbox step (it failed or was declined).
    pub sandbox_note: Option<String>,
}

/// Closes teacode-ui and stops the daemon, both only when they run from `layout.dir`.
pub fn stop_running(layout: &Layout, spare: Option<u32>) -> Result<Stopped, String> {
    let exe = layout.exe();
    let daemon = layout.daemon();
    let ui: Vec<u32> = win::pids_of(&exe).into_iter().filter(|p| Some(*p) != spare).collect();
    let mut stopped = Stopped { ui, daemon: win::pids_of(&daemon), task_was_running: false };
    if !stopped.ui.is_empty() {
        for &pid in &stopped.ui {
            win::close_windows_of(pid);
        }
        // A window set to hide to the tray stays running: end it after a moment.
        if !win::wait_gone(&stopped.ui, Duration::from_secs(3)) {
            for &pid in &stopped.ui {
                win::terminate_if(pid, &exe);
            }
        }
    }
    if !stopped.daemon.is_empty() {
        if let Some(task) = layout.task.as_deref().filter(|t| task_runs(t, &daemon)) {
            stopped.task_was_running = true;
            let _ = win::run_hidden("schtasks.exe", &["/End", "/TN", task]);
            win::wait_gone(&stopped.daemon, Duration::from_secs(5));
        }
        for &pid in &stopped.daemon {
            win::terminate_if(pid, &daemon);
        }
    }
    let all: Vec<u32> = stopped.ui.iter().chain(&stopped.daemon).copied().collect();
    if !win::wait_gone(&all, Duration::from_secs(10)) {
        return Err("teacode is still running and wouldn't close. Quit it from the tray, then try again.".into());
    }
    Ok(stopped)
}

/// Whether the logon task `name` exists and starts exactly `exe`.
fn task_runs(name: &str, exe: &Path) -> bool {
    let Some(xml) = win::output_hidden("schtasks.exe", &["/Query", "/TN", name, "/XML"]) else { return false };
    let text = if xml.starts_with(&[0xff, 0xfe]) {
        let wide: Vec<u16> = xml[2..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&wide)
    } else {
        String::from_utf8_lossy(&xml).into_owned()
    };
    text.to_lowercase().contains(&win::norm(exe))
}

/// The record path `pwa/index.html` staged as `pwa.new/index.html`.
pub fn staged_path(dir: &Path, name: &str) -> PathBuf {
    let mut parts = name.split('/');
    let top = parts.next().unwrap_or(name);
    let mut path = dir.join(format!("{top}.new"));
    for part in parts {
        path.push(part);
    }
    path
}

fn top_level(name: &str) -> &str {
    name.split('/').next().unwrap_or(name)
}

/// Renames with a few retries: a virus scanner often holds a fresh file for a moment.
fn rename_retrying(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last = None;
    for _ in 0..40 {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) => last = Some(err),
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    Err(last.unwrap())
}

/// Moves `<top>.new` over `<top>`: a file is replaced, a folder swapped whole.
fn swap_in(dir: &Path, top: &str) -> std::io::Result<()> {
    let new = dir.join(format!("{top}.new"));
    let cur = dir.join(top);
    if new.is_dir() {
        let old = dir.join(format!("{top}.old"));
        let _ = std::fs::remove_dir_all(&old);
        if cur.exists() {
            rename_retrying(&cur, &old)?;
        }
        rename_retrying(&new, &cur)?;
        let _ = std::fs::remove_dir_all(&old);
        Ok(())
    } else {
        rename_retrying(&new, &cur)
    }
}

pub const TC_CMD: &str = "@echo off\r\n\"%~dp0..\\teacode-daemon.exe\" tc %*\r\n";
pub const TEACODE_CMD: &str = "@echo off\r\n\
if /i \"%~1\"==\"--version\" goto version\r\n\
if /i \"%~1\"==\"-v\" goto version\r\n\
start \"\" \"%~dp0..\\teacode-ui.exe\" %*\r\n\
exit /b 0\r\n\
:version\r\n\
\"%~dp0..\\teacode-daemon.exe\" --version\r\n";

/// `<dir>\bin` added to the user's PATH (kept as it was stored, expandable or not).
pub fn path_with(current: &str, bin: &str) -> Option<String> {
    let has = current.split(';').any(|p| p.trim().trim_end_matches('\\').eq_ignore_ascii_case(bin.trim_end_matches('\\')));
    if has {
        return None;
    }
    let trimmed = current.trim_end_matches(';');
    Some(if trimmed.is_empty() { bin.to_string() } else { format!("{trimmed};{bin}") })
}

/// The user's PATH without `bin` (None when it wasn't there).
pub fn path_without(current: &str, bin: &str) -> Option<String> {
    let parts: Vec<&str> = current.split(';').collect();
    let kept: Vec<&str> = parts
        .iter()
        .copied()
        .filter(|p| !p.trim().trim_end_matches('\\').eq_ignore_ascii_case(bin.trim_end_matches('\\')))
        .collect();
    (kept.len() != parts.len()).then(|| kept.join(";"))
}

fn add_to_path(layout: &Layout) -> std::io::Result<()> {
    let bin = layout.bin().to_string_lossy().into_owned();
    let (current, expand) = win::get_string(&layout.env_key, "Path").unwrap_or_default();
    if let Some(next) = path_with(&current, &bin) {
        win::set_string(&layout.env_key, "Path", &next, expand || current.is_empty())?;
        win::broadcast_environment();
    }
    Ok(())
}

fn remove_from_path(layout: &Layout) {
    let bin = layout.bin().to_string_lossy().into_owned();
    if let Some((current, expand)) = win::get_string(&layout.env_key, "Path") {
        if let Some(next) = path_without(&current, &bin) {
            let _ = win::set_string(&layout.env_key, "Path", &next, expand);
            win::broadcast_environment();
        }
    }
}

fn folder_size(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    entries
        .flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => folder_size(&e.path()),
            Ok(_) => e.metadata().map(|m| m.len()).unwrap_or(0),
            Err(_) => 0,
        })
        .sum()
}

fn register_uninstall(layout: &Layout) -> std::io::Result<()> {
    let key = layout.uninstall_key.as_str();
    let exe = layout.exe().to_string_lossy().into_owned();
    let dir = layout.dir.to_string_lossy().into_owned();
    win::set_string(key, "DisplayName", "teacode", false)?;
    win::set_string(key, "DisplayVersion", VERSION, false)?;
    win::set_string(key, "Publisher", PUBLISHER, false)?;
    win::set_string(key, "DisplayIcon", &format!("{exe},0"), false)?;
    win::set_string(key, "InstallLocation", &dir, false)?;
    win::set_string(key, "UninstallString", &format!("\"{exe}\" --uninstall"), false)?;
    win::set_string(key, "QuietUninstallString", &format!("\"{exe}\" --uninstall --silent"), false)?;
    win::set_string(key, "URLInfoAbout", HOMEPAGE, false)?;
    win::set_string(key, "InstallDate", &today_yyyymmdd(), false)?;
    win::set_dword(key, "NoModify", 1)?;
    win::set_dword(key, "NoRepair", 1)?;
    win::set_dword(key, "EstimatedSize", (folder_size(&layout.dir) / 1024).min(u32::MAX as u64) as u32)?;
    Ok(())
}

/// Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

fn now_secs() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn today_yyyymmdd() -> String {
    let (y, m, d) = civil(now_secs().div_euclid(86_400));
    format!("{y:04}{m:02}{d:02}")
}

pub fn now_rfc3339() -> String {
    let secs = now_secs();
    let (y, m, d) = civil(secs.div_euclid(86_400));
    let t = secs.rem_euclid(86_400);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", t / 3600, t / 60 % 60, t % 60)
}

/// Sets "launch at sign-in" the way the app itself does: `ui.json` (merged, so other
/// prefs stay) and the Run entry `teacode-ui.exe --background`.
fn set_launch_at_login(layout: &Layout, on: bool) -> std::io::Result<()> {
    if let Some(path) = crate::ui_prefs::UiPrefs::default_path() {
        let mut prefs = crate::ui_prefs::UiPrefs::load(&path);
        prefs.launch_at_startup = on;
        prefs.save(&path)?;
    }
    let exe = layout.exe();
    if on {
        win::set_string(&layout.run_key, "teacode", &crate::ui_prefs::startup_command(&exe), false)
    } else {
        win::delete_value(&layout.run_key, "teacode")
    }
}

/// Installs from the setup at `setup` (this exe) with `footer`.
pub fn install(layout: &Layout, setup: &Path, footer: &Footer, opts: &InstallOptions, report: Report) -> Result<Outcome, String> {
    let dir = &layout.dir;
    std::fs::create_dir_all(dir).map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;

    report(0.02, "Closing teacode");
    let stopped = stop_running(layout, None)?;

    // 2. unpack beside the running files
    report(0.05, "Unpacking");
    let total = footer.unpacked.max(1) + footer.app_len;
    let mut done: u64 = 0;
    let mut tops: Vec<String> = Vec::new();
    for top in ["pwa"] {
        let _ = std::fs::remove_dir_all(dir.join(format!("{top}.new")));
    }
    let unpack = payload::unpack(setup, footer, |name, _size, r| {
        let top = top_level(name).to_string();
        if !tops.contains(&top) {
            let staged_top = dir.join(format!("{top}.new"));
            if staged_top.is_dir() {
                std::fs::remove_dir_all(&staged_top)?;
            }
            tops.push(top);
        }
        let to = staged_path(dir, name);
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut out = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&to)?);
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = r.read(&mut buf)?;
            if n == 0 {
                break;
            }
            out.write_all(&buf[..n])?;
            done += n as u64;
            report(0.05 + 0.75 * (done as f32 / total as f32), "Unpacking");
        }
        out.flush()
    });
    unpack.map_err(|e| format!("Couldn't unpack teacode: {e}"))?;

    // the app: this exe's own first app_len bytes
    report(0.05 + 0.75 * (done as f32 / total as f32), "Unpacking");
    (|| -> std::io::Result<()> {
        let mut src = std::fs::File::open(setup)?;
        src.seek(SeekFrom::Start(0))?;
        let mut out = std::io::BufWriter::new(std::fs::File::create(dir.join("teacode-ui.exe.new"))?);
        std::io::copy(&mut src.take(footer.app_len), &mut out)?;
        out.flush()?;
        drop(out);
        payload::clear_dangling_signature(&dir.join("teacode-ui.exe.new")).map(|_| ())
    })()
    .map_err(|e| format!("Couldn't write teacode-ui.exe: {e}"))?;
    tops.push("teacode-ui.exe".into());

    // 3. swap in
    report(0.85, "Putting things in place");
    for top in &tops {
        swap_in(dir, top).map_err(|e| format!("Couldn't replace {top}: {e}"))?;
    }
    let bin = layout.bin();
    std::fs::create_dir_all(&bin).map_err(|e| e.to_string())?;
    std::fs::write(bin.join("tc.cmd"), TC_CMD).map_err(|e| e.to_string())?;
    std::fs::write(bin.join("teacode.cmd"), TEACODE_CMD).map_err(|e| e.to_string())?;
    let marker = Marker { channel: "release".into(), version: VERSION.into(), installed_at: now_rfc3339() };
    std::fs::write(dir.join(MARKER), serde_json::to_string_pretty(&marker).unwrap_or_default() + "\n").map_err(|e| e.to_string())?;

    // 4. where Windows finds it
    report(0.92, "Adding teacode to Start");
    let exe = layout.exe();
    win::write_shortcut(&layout.start_menu_lnk(), &exe, AUMID, "teacode").map_err(|e| format!("Couldn't add the Start menu shortcut: {e}"))?;
    if opts.desktop_shortcut {
        win::write_shortcut(&layout.desktop_lnk(), &exe, AUMID, "teacode").map_err(|e| format!("Couldn't add the desktop shortcut: {e}"))?;
    }
    win::refresh_shell_icons();
    register_uninstall(layout).map_err(|e| format!("Couldn't register teacode in Settings > Apps: {e}"))?;
    add_to_path(layout).map_err(|e| format!("Couldn't add teacode to your PATH: {e}"))?;
    if let Some(on) = opts.launch_at_login {
        set_launch_at_login(layout, on).map_err(|e| format!("Couldn't set launch at sign-in: {e}"))?;
    }

    // 5. the optional sandbox (never in a test sandbox install)
    let mut note = None;
    if let (Some(args), false) = (opts.sandbox.args(), layout.sandbox) {
        report(0.94, "Setting up the sandbox");
        let daemon = layout.daemon();
        if daemon.exists() {
            match win::run_capture_hidden(&daemon, args) {
                Some((code, out)) => note = sandbox_note(opts.sandbox, code, &out),
                None => note = Some("The sandbox wasn't set up: teacode-daemon didn't start. Run `teacode-daemon sandbox install` to try again.".into()),
            }
        }
    }

    if stopped.task_was_running {
        if let Some(task) = layout.task.as_deref() {
            report(0.97, "Starting teacode");
            let _ = win::run_hidden("schtasks.exe", &["/Run", "/TN", task]);
        }
    }
    report(1.0, "Done");
    Ok(Outcome { exe, stopped, sandbox_note: note })
}

#[derive(Debug, Clone, Default)]
pub struct UninstallOptions {
    /// The installed teacode-ui.exe that started this uninstaller and waits for it (`--uninstall
    /// --silent`): left running, and its exe moved out of the way instead of deleted.
    pub parent: Option<u32>,
    /// Also delete ~/.teacode and ~/.chat (sessions, settings, device identity).
    pub purge: bool,
}

/// Removes the install at `layout`. Run from a copy outside the install folder.
pub fn uninstall(layout: &Layout, opts: &UninstallOptions, report: Report) -> Result<(), String> {
    report(0.05, "Closing teacode");
    stop_running(layout, opts.parent)?;
    let exe = layout.exe();
    let exe_norm = win::norm(&exe);

    report(0.2, "Removing shortcuts");
    for lnk in [layout.start_menu_lnk(), layout.desktop_lnk()] {
        if lnk.exists() && win::shortcut_target(&lnk).is_none_or(|t| win::norm(&t) == exe_norm) {
            let _ = std::fs::remove_file(&lnk);
        }
    }
    win::refresh_shell_icons();
    // The daemon's logon task (peer.install made it) and the sign-in entry, when they're this install's.
    if let Some(task) = layout.task.as_deref() {
        if task_runs(task, &layout.daemon()) {
            let _ = win::run_hidden("schtasks.exe", &["/Delete", "/TN", task, "/F"]);
        }
    }
    if win::get_string(&layout.run_key, "teacode").is_some_and(|(v, _)| v.to_lowercase().contains(&exe_norm)) {
        let _ = win::delete_value(&layout.run_key, "teacode");
    }
    remove_from_path(layout);

    report(0.4, "Removing files");
    // A running exe can't be deleted, but it can be moved: the waiting parent's goes to the
    // temp folder and is deleted once it has exited.
    if opts.parent.is_some() && exe.exists() {
        let _ = std::fs::create_dir_all(&layout.temp);
        let parked = layout.temp.join(format!("teacode-removed-{}.exe", std::process::id()));
        if std::fs::rename(&exe, &parked).is_ok() {
            delete_later(&parked);
        }
    }
    if layout.dir.exists() {
        let mut last = None;
        for _ in 0..20 {
            match std::fs::remove_dir_all(&layout.dir) {
                Ok(()) => {
                    last = None;
                    break;
                }
                Err(e) => last = Some(e),
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        if let Some(e) = last {
            return Err(format!("Couldn't remove {}: {e}", layout.dir.display()));
        }
    }
    win::delete_tree(&layout.uninstall_key);

    if opts.purge {
        report(0.8, "Removing your sessions and settings");
        for dir in user_data_dirs() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
    report(1.0, "Done");
    Ok(())
}

/// Deletes `file` a few seconds from now, after whoever holds it has exited.
pub fn delete_later(file: &Path) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    let script = format!(
        "for /l %i in (1,1,30) do @(ping 127.0.0.1 -n 2 > nul & del /f /q \"{0}\" 2> nul & if not exist \"{0}\" exit /b 0)",
        file.display()
    );
    let _ = std::process::Command::new("cmd.exe")
        .raw_arg(format!("/d /c {script}"))
        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
        .spawn();
}

/// ~/.teacode and ~/.chat (or TEACODE_HOME / TEACODE_CHAT_DIR). Never the sessions' work folders.
pub fn user_data_dirs() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = crate::rpc::teacode_home() {
        out.push(home);
    }
    if let Some(chat) = std::env::var_os("TEACODE_CHAT_DIR").map(PathBuf::from).or_else(|| crate::util::home_dir().map(|h| h.join(".chat"))) {
        out.push(chat);
    }
    out
}

/// Starts the installed app, as the user would from Start.
pub fn launch(exe: &Path) -> Result<(), String> {
    win::launch_detached(exe, &[]).map_err(|e| format!("Couldn't start teacode: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sandbox_step_runs_only_when_asked_and_upgrades_never_add() {
        assert_eq!(SandboxStep::default(), SandboxStep::Skip);
        assert_eq!(SandboxStep::Skip.args(), None);
        assert_eq!(SandboxStep::Install.args(), Some(&["sandbox", "install", "--json"][..]));
        assert_eq!(SandboxStep::UpgradeIfStale.args(), Some(&["sandbox", "install", "--if-outdated", "--json"][..]));
    }

    #[test]
    fn the_sandbox_note_says_what_went_wrong_and_only_then() {
        assert_eq!(sandbox_note(SandboxStep::Install, 0, "{\"ok\":true,\"message\":\"The sandbox is installed.\"}"), None);
        assert!(sandbox_note(SandboxStep::Install, 3, "").unwrap().contains("declined"));
        let failed = sandbox_note(SandboxStep::Install, 1, "{\"ok\":false,\"message\":\"boom\"}").unwrap();
        assert!(failed.contains("boom") && failed.contains("teacode-daemon sandbox install"));
        assert!(sandbox_note(SandboxStep::UpgradeIfStale, 1, "").unwrap().contains("needs an upgrade"));
    }

    #[test]
    fn staged_paths_sit_beside_the_live_ones() {
        let dir = Path::new(r"C:\x\teacode");
        assert_eq!(staged_path(dir, "teacode-daemon.exe"), dir.join("teacode-daemon.exe.new"));
        assert_eq!(staged_path(dir, "pwa/assets/a.js"), dir.join("pwa.new").join("assets").join("a.js"));
    }

    #[test]
    fn path_edits_are_idempotent_and_keep_the_rest() {
        let bin = r"C:\Users\u\AppData\Local\teacode\bin";
        assert_eq!(path_with("", bin).as_deref(), Some(bin));
        assert_eq!(path_with(r"%USERPROFILE%\.bun\bin;", bin).as_deref(), Some(&*format!(r"%USERPROFILE%\.bun\bin;{bin}")));
        assert_eq!(path_with(&format!(r"a;{}\", bin.to_uppercase()), bin), None);
        assert_eq!(path_without(&format!("a;{bin};b"), bin).as_deref(), Some("a;b"));
        assert_eq!(path_without("a;b", bin), None);
    }

    #[test]
    fn dates_are_civil() {
        assert_eq!(civil(0), (1970, 1, 1));
        assert_eq!(civil(20_796), (2026, 12, 9));
        assert_eq!(civil(11_016), (2000, 2, 29));
    }

    #[test]
    fn the_shims_call_the_installed_binaries() {
        assert!(TC_CMD.contains(r#""%~dp0..\teacode-daemon.exe" tc %*"#));
        assert!(TEACODE_CMD.contains("--version"));
        assert!(TEACODE_CMD.contains(r#"start "" "%~dp0..\teacode-ui.exe" %*"#));
    }

    /// The whole flow in a sandbox (real files, a scratch registry key; no processes).
    #[test]
    fn install_then_uninstall_in_a_sandbox() {
        let root = std::env::temp_dir().join(format!("teacode-setup-engine-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let mut layout = Layout::sandbox(&root);
        // A key no other test (or real install) uses.
        let reg = format!(r"Software\teacode-sandbox-test-{}", std::process::id());
        layout.uninstall_key = format!(r"{reg}\Uninstall\teacode");
        layout.env_key = format!(r"{reg}\Environment");
        layout.run_key = format!(r"{reg}\Run");

        let app = vec![0x4du8; 2048];
        let setup = root.join("setup.exe");
        std::fs::write(&setup, payload::build_setup(&app, &[("teacode-daemon.exe", b"daemon"), ("pwa/index.html", b"<html>")])).unwrap();
        let footer = payload::read_footer(&setup).unwrap().unwrap();
        // An older install with a stale file in pwa/.
        std::fs::create_dir_all(layout.dir.join("pwa")).unwrap();
        std::fs::write(layout.dir.join("pwa").join("stale.js"), b"old").unwrap();

        let out = install(&layout, &setup, &footer, &InstallOptions { launch_at_login: None, desktop_shortcut: true, sandbox: SandboxStep::Skip }, &|_, _| {}).unwrap();
        assert_eq!(std::fs::read(&out.exe).unwrap(), app);
        assert_eq!(std::fs::read(layout.daemon()).unwrap(), b"daemon");
        assert!(layout.dir.join("pwa").join("index.html").is_file());
        assert!(!layout.dir.join("pwa").join("stale.js").exists());
        assert!(!layout.dir.join("pwa.new").exists());
        assert!(layout.bin().join("tc.cmd").is_file());
        assert_eq!(super::super::layout::existing(&layout.dir), super::super::layout::Existing::Release(VERSION.into()));
        assert!(layout.start_menu_lnk().is_file());
        assert!(layout.desktop_lnk().is_file());
        assert_eq!(win::shortcut_target(&layout.start_menu_lnk()).map(|p| win::norm(&p)), Some(win::norm(&out.exe)));
        assert_eq!(win::get_string(&layout.uninstall_key, "DisplayVersion").map(|v| v.0).as_deref(), Some(VERSION));
        let path = win::get_string(&layout.env_key, "Path").unwrap().0;
        assert!(path.contains(&*layout.bin().to_string_lossy()));

        // Again (an upgrade): still one PATH entry.
        install(&layout, &setup, &footer, &InstallOptions::default(), &|_, _| {}).unwrap();
        let path = win::get_string(&layout.env_key, "Path").unwrap().0;
        assert_eq!(path.matches(&*layout.bin().to_string_lossy()).count(), 1, "{path}");

        uninstall(&layout, &UninstallOptions { purge: false, parent: None }, &|_, _| {}).unwrap();
        assert!(!layout.dir.exists());
        assert!(!layout.start_menu_lnk().exists());
        assert!(!layout.desktop_lnk().exists());
        assert!(win::get_string(&layout.uninstall_key, "DisplayName").is_none());
        assert!(!win::get_string(&layout.env_key, "Path").map(|v| v.0).unwrap_or_default().contains(&*layout.bin().to_string_lossy()));
        win::delete_tree(&reg);
        let _ = std::fs::remove_dir_all(&root);
    }
}
