//! teacode's installer and uninstaller, built into teacode-ui.exe.
//!
//! `teacode-setup-<version>-x64.exe` is this same program with the rest of
//! the app appended (see `payload`). Started like that, it shows the installer
//! instead of the app; `teacode-ui.exe --uninstall` (Settings → Apps) shows the
//! uninstaller. Both draw with teacode's own theme and brewing throbber.
//!
//! ```text
//! teacode-setup.exe                      the installer window
//! teacode-setup.exe --silent [--no-launch] [--desktop-shortcut] [--launch-at-login] [--dir <folder>]
//! teacode-setup.exe --update             install at once and reopen teacode (the in-app update)
//! teacode-ui.exe --uninstall [--silent] [--purge]
//! ```
//!
//! A setup renamed `teacode-update…exe` behaves as `--update`, so the update
//! tip can start it through the shell with no arguments. `TEACODE_INSTALL_SANDBOX`
//! (see `layout`) keeps a test install off the real Start menu, registry and PATH.

pub mod layout;
pub mod payload;

#[cfg(target_os = "windows")]
pub mod engine;
#[cfg(target_os = "windows")]
mod ui;
#[cfg(target_os = "windows")]
mod win;

use std::path::PathBuf;

/// What this start of the program is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mode {
    Install { silent: bool, update: bool, no_launch: bool, desktop: bool, login: bool, dir: Option<PathBuf> },
    Uninstall { silent: bool, purge: bool, from_temp: bool, dir: Option<PathBuf> },
}

/// Reads the mode from the arguments, the exe's name and whether it carries a payload.
pub fn parse(args: &[String], exe_name: &str, has_payload: bool) -> Option<Mode> {
    let has = |f: &str| args.iter().any(|a| a == f);
    let dir = args.iter().position(|a| a == "--dir").and_then(|i| args.get(i + 1)).map(PathBuf::from);
    if has("--uninstall") {
        return Some(Mode::Uninstall { silent: has("--silent"), purge: has("--purge"), from_temp: has("--from-temp"), dir });
    }
    if !has_payload {
        return None;
    }
    let update = has("--update") || exe_name.to_ascii_lowercase().starts_with("teacode-update");
    Some(Mode::Install {
        silent: has("--silent"),
        update,
        no_launch: has("--no-launch"),
        desktop: has("--desktop-shortcut"),
        login: has("--launch-at-login"),
        dir,
    })
}

/// Runs the installer or uninstaller when this start is one. True when it ran
/// (the caller then exits); false to start teacode as usual.
pub fn run_if_requested() -> bool {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Ok(exe) = std::env::current_exe() else { return false };
    if !args.iter().any(|a| a == "--uninstall") && args.iter().any(|a| a == "--version" || a == "--background") {
        return false;
    }
    let footer = payload::read_footer(&exe).ok().flatten();
    let name = exe.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let Some(mode) = parse(&args, &name, footer.is_some()) else { return false };
    #[cfg(target_os = "windows")]
    {
        let code = run(mode, exe, footer);
        std::process::exit(code);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (mode, footer);
        eprintln!("teacode's installer is for Windows; on this system run teacode-ui directly.");
        std::process::exit(2);
    }
}

#[cfg(target_os = "windows")]
fn log_line(line: &str) {
    use std::io::Write;
    eprintln!("[setup] {line}");
    let path = std::env::temp_dir().join("teacode-setup.log");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{} {line}", engine::now_rfc3339());
    }
}

#[cfg(target_os = "windows")]
fn run(mode: Mode, exe: PathBuf, footer: Option<payload::Footer>) -> i32 {
    match mode {
        Mode::Install { silent, update, no_launch, desktop, login, dir } => {
            let Some(layout) = layout::Layout::detect(dir) else {
                log_line("no LOCALAPPDATA: can't tell where to install");
                return 1;
            };
            let Some(footer) = footer else { return 1 };
            if silent {
                let opts = engine::InstallOptions { launch_at_login: login.then_some(true), desktop_shortcut: desktop };
                log_line(&format!("installing {} into {}", engine::VERSION, layout.dir.display()));
                match engine::install(&layout, &exe, &footer, &opts, &|_, _| {}) {
                    Ok(out) => {
                        log_line("installed");
                        if !no_launch && (update || !out.stopped.ui.is_empty()) {
                            let _ = engine::launch(&out.exe);
                        }
                        0
                    }
                    Err(err) => {
                        log_line(&format!("install failed: {err}"));
                        1
                    }
                }
            } else {
                ui::run(ui::Start::Install { layout, setup: exe, footer, update });
                0
            }
        }
        Mode::Uninstall { silent, purge, from_temp, dir } => {
            let dir = dir.or_else(|| exe.parent().map(PathBuf::from));
            let Some(layout) = layout::Layout::detect(dir) else { return 1 };
            // A program can't delete itself: run from a copy in the temp folder.
            if !from_temp && win::norm(&exe).starts_with(&win::norm(&layout.dir)) {
                let _ = std::fs::create_dir_all(&layout.temp);
                let copy = layout.temp.join(format!("teacode-uninstall-{}.exe", std::process::id()));
                if let Err(err) = std::fs::copy(&exe, &copy) {
                    log_line(&format!("couldn't copy the uninstaller: {err}"));
                    return 1;
                }
                let mut args: Vec<String> = vec!["--uninstall".into(), "--from-temp".into(), "--dir".into(), layout.dir.to_string_lossy().into_owned()];
                if silent {
                    args.push("--silent".into());
                }
                if purge {
                    args.push("--purge".into());
                }
                let mut cmd = std::process::Command::new(&copy);
                cmd.args(&args);
                return match cmd.spawn() {
                    Ok(mut child) if silent => child.wait().ok().and_then(|s| s.code()).unwrap_or(1),
                    Ok(_) => 0,
                    Err(err) => {
                        log_line(&format!("couldn't start the uninstaller: {err}"));
                        1
                    }
                };
            }
            let code = if silent {
                match engine::uninstall(&layout, &engine::UninstallOptions { purge }, &|_, _| {}) {
                    Ok(()) => {
                        log_line(&format!("uninstalled {}", layout.dir.display()));
                        0
                    }
                    Err(err) => {
                        log_line(&format!("uninstall failed: {err}"));
                        1
                    }
                }
            } else {
                ui::run(ui::Start::Uninstall { layout });
                0
            };
            if from_temp {
                delete_self_later(&exe);
            }
            code
        }
    }
}

/// The temp uninstaller removes itself once it has exited.
#[cfg(target_os = "windows")]
fn delete_self_later(exe: &std::path::Path) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    let script = format!("ping 127.0.0.1 -n 3 > nul & del /f /q \"{}\"", exe.display());
    let _ = std::process::Command::new("cmd.exe")
        .raw_arg(format!("/d /c {script}"))
        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
        .spawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_plain_app_start_is_not_setup() {
        assert_eq!(parse(&args(&[]), "teacode-ui.exe", false), None);
        assert_eq!(parse(&args(&["--background"]), "teacode-ui.exe", false), None);
    }

    #[test]
    fn a_setup_installs_and_its_flags_are_read() {
        assert_eq!(
            parse(&args(&["--silent", "--no-launch", "--dir", r"C:\x"]), "teacode-setup-0.0.1-x64.exe", true),
            Some(Mode::Install { silent: true, update: false, no_launch: true, desktop: false, login: false, dir: Some(PathBuf::from(r"C:\x")) })
        );
        let Some(Mode::Install { update, .. }) = parse(&args(&[]), "teacode-update-0.0.2.exe", true) else { panic!() };
        assert!(update, "the update tip's copy updates without asking");
    }

    #[test]
    fn uninstall_wins_over_a_payload() {
        let m = parse(&args(&["--uninstall", "--purge"]), "teacode-ui.exe", false);
        assert_eq!(m, Some(Mode::Uninstall { silent: false, purge: true, from_temp: false, dir: None }));
    }
}
