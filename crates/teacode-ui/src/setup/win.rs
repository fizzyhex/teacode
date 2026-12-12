//! Win32 pieces of the installer: processes, registry, shortcuts, PATH.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use windows::core::{Interface, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, HWND, LPARAM, WIN32_ERROR, WPARAM};
use windows::Win32::System::Com::StructuredStorage::{PropVariantClear, PROPVARIANT};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteKeyValueW, RegDeleteTreeW, RegGetValueW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
    KEY_SET_VALUE, REG_DWORD, REG_EXPAND_SZ, REG_OPTION_NON_VOLATILE, REG_SZ, REG_VALUE_TYPE, RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ,
    RRF_RT_REG_SZ,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};
use windows::Win32::System::Variant::VT_LPWSTR;
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::{IShellLinkW, SHChangeNotify, SHStrDupW, ShellLink, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowThreadProcessId, PostMessageW, SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_CLOSE,
    WM_SETTINGCHANGE,
};

// ---- Processes ----------------------------------------------------------------------

/// Every running process whose image is exactly `exe` (case-insensitive).
pub fn pids_of(exe: &Path) -> Vec<u32> {
    let want = norm(exe);
    let mut out = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return out };
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut ok = Process32FirstW(snap, &mut entry).is_ok();
        while ok {
            let pid = entry.th32ProcessID;
            if pid != 0 && pid != std::process::id() {
                if let Some(path) = image_path(pid) {
                    if norm(&path) == want {
                        out.push(pid);
                    }
                }
            }
            ok = Process32NextW(snap, &mut entry).is_ok();
        }
        let _ = CloseHandle(snap);
    }
    out
}

fn image_path(pid: u32) -> Option<PathBuf> {
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
        let _ = CloseHandle(h);
        ok.then(|| PathBuf::from(String::from_utf16_lossy(&buf[..len as usize])))
    }
}

/// A path in one comparable spelling: lower case, backslashes, no trailing
/// slash, and, when it exists, its long form, so an 8.3 short name
/// (`RUNNER~1`) and the long one compare equal.
pub fn norm(p: &Path) -> String {
    let long = std::fs::canonicalize(p).ok().map(|c| {
        let s = c.to_string_lossy().into_owned();
        match s.strip_prefix(r"\\?\UNC\") {
            Some(rest) => format!(r"\\{rest}"),
            None => s.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(s),
        }
    });
    let text = long.unwrap_or_else(|| p.to_string_lossy().into_owned());
    text.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

pub fn alive(pid: u32) -> bool {
    unsafe {
        match OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            Ok(h) => {
                let still = WaitForSingleObject(h, 0).0 == 0x102; // WAIT_TIMEOUT
                let _ = CloseHandle(h);
                still
            }
            Err(_) => false,
        }
    }
}

/// Asks the process's windows to close (WM_CLOSE), as clicking their X would.
pub fn close_windows_of(pid: u32) {
    unsafe extern "system" fn each(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
        let mut owner = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut owner));
            if owner == lparam.0 as u32 {
                let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
        }
        true.into()
    }
    unsafe {
        let _ = EnumWindows(Some(each), LPARAM(pid as isize));
    }
}

/// Ends the process, only if it still runs `exe` (the PID may have been reused).
pub fn terminate_if(pid: u32, exe: &Path) {
    if image_path(pid).is_none_or(|p| norm(&p) != norm(exe)) {
        return;
    }
    unsafe {
        if let Ok(h) = OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, pid) {
            let _ = TerminateProcess(h, 1);
            let _ = WaitForSingleObject(h, 5_000);
            let _ = CloseHandle(h);
        }
    }
}

/// Waits until none of `pids` is alive, up to `limit`. True when they're all gone.
pub fn wait_gone(pids: &[u32], limit: Duration) -> bool {
    let until = Instant::now() + limit;
    loop {
        if pids.iter().all(|&p| !alive(p)) {
            return true;
        }
        if Instant::now() >= until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Runs a console tool hidden and waits; its exit code (None if it couldn't start).
pub fn run_hidden(program: &str, args: &[&str]) -> Option<i32> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    std::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .ok()
        .and_then(|s| s.code())
}

/// A console tool's stdout (hidden), when it exits 0.
pub fn output_hidden(program: &str, args: &[&str]) -> Option<Vec<u8>> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = std::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    out.status.success().then_some(out.stdout)
}

/// A console tool run hidden to the end: its exit code and stdout (None if it couldn't start).
pub fn run_capture_hidden(program: &std::path::Path, args: &[&str]) -> Option<(i32, String)> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = std::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    Some((out.status.code().unwrap_or(1), String::from_utf8_lossy(&out.stdout).into_owned()))
}

// ---- Registry (HKCU) ----------------------------------------------------------------

fn check(err: WIN32_ERROR) -> std::io::Result<()> {
    if err == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(std::io::Error::from_raw_os_error(err.0 as i32))
    }
}

fn with_key(subkey: &str, f: impl FnOnce(HKEY) -> std::io::Result<()>) -> std::io::Result<()> {
    let subkey = HSTRING::from(subkey);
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
        let res = f(key);
        let _ = RegCloseKey(key);
        res
    }
}

fn wide_bytes(value: &str) -> Vec<u8> {
    value.encode_utf16().chain(std::iter::once(0)).flat_map(|c| c.to_le_bytes()).collect()
}

pub fn set_string(subkey: &str, name: &str, value: &str, expand: bool) -> std::io::Result<()> {
    let data = wide_bytes(value);
    let kind: REG_VALUE_TYPE = if expand { REG_EXPAND_SZ } else { REG_SZ };
    with_key(subkey, |key| unsafe { check(RegSetValueExW(key, &HSTRING::from(name), None, kind, Some(&data))) })
}

pub fn set_dword(subkey: &str, name: &str, value: u32) -> std::io::Result<()> {
    with_key(subkey, |key| unsafe {
        check(RegSetValueExW(key, &HSTRING::from(name), None, REG_DWORD, Some(&value.to_le_bytes())))
    })
}

/// A string value as stored (an expandable one is not expanded), and whether it is expandable.
pub fn get_string(subkey: &str, name: &str) -> Option<(String, bool)> {
    let subkey = HSTRING::from(subkey);
    let name = HSTRING::from(name);
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
    unsafe {
        let mut bytes: u32 = 0;
        let mut kind = REG_VALUE_TYPE::default();
        if RegGetValueW(HKEY_CURRENT_USER, &subkey, &name, flags, Some(&mut kind), None, Some(&mut bytes)) != ERROR_SUCCESS {
            return None;
        }
        let mut buf = vec![0u16; (bytes as usize).div_ceil(2) + 1];
        if RegGetValueW(HKEY_CURRENT_USER, &subkey, &name, flags, Some(&mut kind), Some(buf.as_mut_ptr().cast()), Some(&mut bytes))
            != ERROR_SUCCESS
        {
            return None;
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some((String::from_utf16_lossy(&buf[..len]), kind == REG_EXPAND_SZ))
    }
}

pub fn delete_value(subkey: &str, name: &str) -> std::io::Result<()> {
    let err = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, &HSTRING::from(subkey), &HSTRING::from(name)) };
    if err == ERROR_FILE_NOT_FOUND {
        return Ok(());
    }
    check(err)
}

pub fn delete_tree(subkey: &str) {
    let subkey = HSTRING::from(subkey);
    unsafe {
        let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &subkey);
        let _ = windows::Win32::System::Registry::RegDeleteKeyW(HKEY_CURRENT_USER, &subkey);
    }
}

/// Tells running programs (Explorer, new terminals) that the environment changed.
pub fn broadcast_environment() {
    let what = HSTRING::from("Environment");
    unsafe {
        let _ = SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            WPARAM(0),
            LPARAM(what.as_ptr() as isize),
            SMTO_ABORTIFHUNG,
            2_000,
            None,
        );
    }
}

// ---- Shortcuts ----------------------------------------------------------------------

/// System.AppUserModel.ID.
const PKEY_APP_USER_MODEL_ID: windows::Win32::Foundation::PROPERTYKEY = windows::Win32::Foundation::PROPERTYKEY {
    fmtid: windows::core::GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
    pid: 5,
};

/// Writes `lnk` → `exe` with the AppUserModelID set (so toasts and taskbar pins group
/// with the running app).
pub fn write_shortcut(lnk: &Path, exe: &Path, aumid: &str, description: &str) -> windows::core::Result<()> {
    if let Some(dir) = lnk.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    unsafe {
        let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let result = (|| {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            link.SetPath(&HSTRING::from(exe.as_os_str()))?;
            if let Some(dir) = exe.parent() {
                link.SetWorkingDirectory(&HSTRING::from(dir.as_os_str()))?;
            }
            link.SetIconLocation(&HSTRING::from(exe.as_os_str()), 0)?;
            link.SetDescription(&HSTRING::from(description))?;
            let store: IPropertyStore = link.cast()?;
            let mut value = PROPVARIANT::default();
            let text = SHStrDupW(&HSTRING::from(aumid))?;
            (*value.Anonymous.Anonymous).vt = VT_LPWSTR;
            (*value.Anonymous.Anonymous).Anonymous.pwszVal = text;
            let set = store.SetValue(&PKEY_APP_USER_MODEL_ID, &value);
            let _ = PropVariantClear(&mut value);
            set?;
            store.Commit()?;
            let file: IPersistFile = link.cast()?;
            file.Save(&HSTRING::from(lnk.as_os_str()), true)
        })();
        if init.is_ok() {
            CoUninitialize();
        }
        result
    }
}

/// The program a shortcut opens (None when it can't be read).
pub fn shortcut_target(lnk: &Path) -> Option<PathBuf> {
    use windows::Win32::System::Com::STGM_READ;
    unsafe {
        let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let result = (|| -> windows::core::Result<PathBuf> {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            let file: IPersistFile = link.cast()?;
            file.Load(&HSTRING::from(lnk.as_os_str()), STGM_READ)?;
            let mut target = [0u16; 1024];
            link.GetPath(&mut target, std::ptr::null_mut(), 0)?;
            let end = target.iter().position(|&c| c == 0).unwrap_or(target.len());
            Ok(PathBuf::from(String::from_utf16_lossy(&target[..end])))
        })();
        if init.is_ok() {
            CoUninitialize();
        }
        result.ok()
    }
}

/// Asks the shell to refresh icons (a reinstalled exe may have a new one).
pub fn refresh_shell_icons() {
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
}

/// Starts `exe` on its own (not a child that dies with us), in its folder.
pub fn launch_detached(exe: &Path, args: &[&str]) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    let mut cmd = std::process::Command::new(exe);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
        // The installer's own capture script is not the app's.
        .env_remove("TEACODE_AUTOMATION");
    if let Some(dir) = exe.parent() {
        cmd.current_dir(dir);
    }
    cmd.spawn().map(|_| ())
}
