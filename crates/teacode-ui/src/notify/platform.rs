//! The OS side of notifications: Windows toasts through WinRT, toast
//! activation through a COM activator, the taskbar flash, and window state.
//! Elsewhere it's a no-op.
//!
//! ## Identity and activation (Windows, unpackaged)
//!
//! Toasts need an AppUserModelID Windows knows. An unpackaged app can
//! register one per user, with no Start Menu shortcut, the way the Windows
//! App SDK does it:
//!
//! - `HKCU\Software\Classes\AppUserModelId\dev.teacode.ui`: `DisplayName`,
//!   `IconUri` (a PNG) and `CustomActivator` (the CLSID below).
//! - `HKCU\Software\Classes\CLSID\{CLSID}\LocalServer32`: the exe plus
//!   `-ToastActivated`, so Windows can start teacode when a toast in the
//!   Action Center is clicked while it isn't running.
//!
//! A running teacode registers that CLSID's class object (COM, on its own
//! multithreaded-apartment thread), so every click, button and typed reply
//! arrives through `INotificationActivationCallback::Activate`, whether the
//! toast is still on screen or sitting in the Action Center. Protocol
//! activation (`teacode://`) was the alternative, but it starts a new process
//! per click (needing single-instance forwarding) and can't carry the reply
//! box's text, so it can't do "Reply".
//!
//! The process AUMID is not changed (`SetCurrentProcessExplicitAppUserModelID`):
//! that would split the running window from a pinned taskbar shortcut. The
//! toasts name the AUMID explicitly, which is all Windows needs.
//!
//! Registry writes follow the autostart guard: only the user's real install
//! writes them; scratch homes, automation runs and tests never do. Those can
//! still show toasts under an AUMID that already exists, named by
//! `TEACODE_TOAST_AUMID` (a dev aid; clicks then come back through the
//! toast's in-process `Activated` event instead of COM).

use std::path::{Path, PathBuf};

/// The AppUserModelID toasts are sent under.
pub const AUMID: &str = "dev.teacode.ui";
/// The toast activator's class id.
pub const ACTIVATOR_CLSID: &str = "{80814832-0259-4150-B24B-16D0C6437FA5}";
/// The flag Windows starts teacode with for a toast click.
pub const TOAST_ACTIVATED_FLAG: &str = "-ToastActivated";
/// The toast group (each session's toast is tagged with its id).
pub const GROUP: &str = "teacode";

/// One registry value to write under HKCU.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegValue {
    pub subkey: String,
    /// Empty for the key's default value.
    pub name: String,
    pub value: String,
}

/// Exactly what registration writes (all under HKCU).
pub fn registration_plan(exe: &Path, icon_png: &Path) -> Vec<RegValue> {
    let aumid_key = format!(r"Software\Classes\AppUserModelId\{AUMID}");
    let server_key = format!(r"Software\Classes\CLSID\{ACTIVATOR_CLSID}\LocalServer32");
    let v = |subkey: &str, name: &str, value: String| RegValue { subkey: subkey.to_string(), name: name.to_string(), value };
    vec![
        v(&aumid_key, "DisplayName", "teacode".to_string()),
        v(&aumid_key, "IconUri", icon_png.display().to_string()),
        v(&aumid_key, "IconBackgroundColor", "FF1F1D1A".to_string()),
        v(&aumid_key, "CustomActivator", ACTIVATOR_CLSID.to_string()),
        v(&server_key, "", format!("\"{}\" {TOAST_ACTIVATED_FLAG}", exe.display())),
    ]
}

/// Where registry values go (the real HKCU, or a fake in tests).
pub trait RegistrySink {
    fn get(&self, subkey: &str, name: &str) -> Option<String>;
    fn set(&mut self, subkey: &str, name: &str, value: &str) -> std::io::Result<()>;
}

/// Writes the plan's values that differ; returns how many were written.
pub fn apply_plan(sink: &mut dyn RegistrySink, plan: &[RegValue]) -> std::io::Result<usize> {
    let mut wrote = 0;
    for v in plan {
        if sink.get(&v.subkey, &v.name).as_deref() != Some(v.value.as_str()) {
            sink.set(&v.subkey, &v.name, &v.value)?;
            wrote += 1;
        }
    }
    Ok(wrote)
}

/// How toasts can be shown in this process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Identity {
    /// Our own registered AUMID, with the COM activator.
    Registered,
    /// An AUMID registered by something else (`TEACODE_TOAST_AUMID`), with in-process activation.
    Borrowed(String),
    /// No toasts (why, for the log).
    None(String),
}

/// Picks the identity, given the registry guard's verdict and `TEACODE_TOAST_AUMID`.
pub fn choose_identity(blocked: Option<&str>, borrowed: Option<&str>) -> Identity {
    match (borrowed.map(str::trim).filter(|s| !s.is_empty()), blocked) {
        (Some(aumid), _) => Identity::Borrowed(aumid.to_string()),
        (None, None) => Identity::Registered,
        (None, Some(why)) => Identity::None(format!("no toast registration: {why}")),
    }
}

/// The cache folder for notification images (`<TEACODE_HOME>/notify`).
pub fn cache_dir() -> Option<PathBuf> {
    crate::rpc::teacode_home().map(|h| h.join("notify"))
}

/// A user's click, as Windows hands it over: the arguments and the inputs.
pub type RawActivation = (String, Vec<(String, String)>);

#[cfg(target_os = "windows")]
pub use win::*;

#[cfg(not(target_os = "windows"))]
pub use other::*;

#[cfg(not(target_os = "windows"))]
mod other {
    use super::{Identity, RawActivation};
    use crate::notify::decide::WindowState;

    pub struct Toaster;

    impl Toaster {
        pub fn start(_identity: Identity) -> Option<Toaster> {
            None
        }
        pub fn show(&self, _xml: String, _tag: String) {}
        pub fn remove(&self, _tag: String) {}
    }

    pub fn take_activations() -> Vec<RawActivation> {
        Vec::new()
    }

    pub fn inject_activation(_args: String, _inputs: Vec<(String, String)>) {}

    pub fn window_state(_hwnd: Option<isize>) -> WindowState {
        WindowState::Hidden
    }

    pub fn quiet_hours() -> bool {
        false
    }

    pub fn flash_taskbar(_hwnd: isize, _calm: bool) {}

    pub fn register() -> Identity {
        Identity::None("toasts are Windows-only".into())
    }
}

#[cfg(target_os = "windows")]
mod win {
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::sync::{Mutex, OnceLock};

    use windows::core::{implement, IInspectable, IUnknown, Interface, Ref, BOOL, GUID, HSTRING, PCWSTR};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::{IPropertyValue, TypedEventHandler};
    use windows::UI::Notifications::{ToastActivatedEventArgs, ToastNotification, ToastNotificationManager, ToastNotifier};
    use windows::Win32::Foundation::{CLASS_E_NOAGGREGATION, E_POINTER, HWND};
    use windows::Win32::System::Com::{
        CoInitializeEx, CoRegisterClassObject, IClassFactory, IClassFactory_Impl, CLSCTX_LOCAL_SERVER,
        COINIT_MULTITHREADED, REGCLS_MULTIPLEUSE,
    };
    use windows::Win32::UI::Notifications::{
        INotificationActivationCallback, INotificationActivationCallback_Impl, NOTIFICATION_USER_INPUT_DATA,
    };
    use windows::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUNS_ACCEPTS_NOTIFICATIONS, QUNS_APP,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        FlashWindowEx, GetForegroundWindow, IsIconic, IsWindowVisible, FLASHWINFO, FLASHW_TIMERNOFG, FLASHW_TRAY,
    };

    use super::{Identity, RawActivation, RegistrySink, AUMID, GROUP};
    use crate::notify::decide::WindowState;

    // ---- Activations ------------------------------------------------------------

    fn sink() -> &'static Mutex<(Sender<RawActivation>, Receiver<RawActivation>)> {
        static SINK: OnceLock<Mutex<(Sender<RawActivation>, Receiver<RawActivation>)>> = OnceLock::new();
        SINK.get_or_init(|| Mutex::new(channel()))
    }

    fn deliver(args: String, inputs: Vec<(String, String)>) {
        if let Ok(s) = sink().lock() {
            let _ = s.0.send((args, inputs));
        }
    }

    /// Feeds a click in as if Windows had sent it (automation's `toast` verb).
    pub fn inject_activation(args: String, inputs: Vec<(String, String)>) {
        deliver(args, inputs);
    }

    /// Clicks that arrived since the last call.
    pub fn take_activations() -> Vec<RawActivation> {
        let Ok(s) = sink().lock() else { return Vec::new() };
        s.1.try_iter().collect()
    }

    #[implement(INotificationActivationCallback)]
    struct Activator;

    impl INotificationActivationCallback_Impl for Activator_Impl {
        fn Activate(
            &self,
            _appusermodelid: &PCWSTR,
            invokedargs: &PCWSTR,
            data: *const NOTIFICATION_USER_INPUT_DATA,
            count: u32,
        ) -> windows::core::Result<()> {
            let args = if invokedargs.is_null() { String::new() } else { unsafe { invokedargs.to_string() }.unwrap_or_default() };
            let mut inputs = Vec::new();
            if !data.is_null() {
                for i in 0..count as usize {
                    let d = unsafe { &*data.add(i) };
                    let key = if d.Key.is_null() { String::new() } else { unsafe { d.Key.to_string() }.unwrap_or_default() };
                    let value = if d.Value.is_null() { String::new() } else { unsafe { d.Value.to_string() }.unwrap_or_default() };
                    inputs.push((key, value));
                }
            }
            deliver(args, inputs);
            Ok(())
        }
    }

    #[implement(IClassFactory)]
    struct Factory;

    impl IClassFactory_Impl for Factory_Impl {
        fn CreateInstance(
            &self,
            outer: Ref<IUnknown>,
            iid: *const GUID,
            object: *mut *mut core::ffi::c_void,
        ) -> windows::core::Result<()> {
            if object.is_null() {
                return Err(E_POINTER.into());
            }
            unsafe { *object = std::ptr::null_mut() };
            if !outer.is_null() {
                return Err(CLASS_E_NOAGGREGATION.into());
            }
            let unknown: IUnknown = Activator.into();
            unsafe { unknown.query(iid, object).ok() }
        }

        fn LockServer(&self, _lock: BOOL) -> windows::core::Result<()> {
            Ok(())
        }
    }

    // ---- The toast thread ---------------------------------------------------------

    enum Job {
        Show { xml: String, tag: String },
        Remove { tag: String },
    }

    /// Shows and removes toasts on its own MTA thread, so WinRT and COM never
    /// run on (or block) GPUI's thread. That thread also hosts the activator.
    pub struct Toaster {
        tx: Sender<Job>,
    }

    impl Toaster {
        pub fn start(identity: Identity) -> Option<Toaster> {
            let aumid = match &identity {
                Identity::Registered => AUMID.to_string(),
                Identity::Borrowed(a) => a.clone(),
                Identity::None(why) => {
                    eprintln!("[notify] toasts off: {why}");
                    return None;
                }
            };
            let in_process = matches!(identity, Identity::Borrowed(_));
            let (tx, rx) = channel::<Job>();
            std::thread::Builder::new()
                .name("teacode-toasts".into())
                .spawn(move || run(aumid, in_process, rx))
                .ok()?;
            Some(Toaster { tx })
        }

        pub fn show(&self, xml: String, tag: String) {
            let _ = self.tx.send(Job::Show { xml, tag });
        }

        pub fn remove(&self, tag: String) {
            let _ = self.tx.send(Job::Remove { tag });
        }
    }

    fn run(aumid: String, in_process: bool, rx: Receiver<Job>) {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        if !in_process {
            let clsid = GUID::try_from(super::ACTIVATOR_CLSID.trim_matches(['{', '}'])).unwrap_or_default();
            let factory: IClassFactory = Factory.into();
            match unsafe { CoRegisterClassObject(&clsid, &factory, CLSCTX_LOCAL_SERVER, REGCLS_MULTIPLEUSE) } {
                Ok(_cookie) => eprintln!("[notify] toast activator registered"),
                Err(err) => eprintln!("[notify] could not register the toast activator: {err}"),
            }
        }
        let aumid_h = HSTRING::from(aumid.as_str());
        let notifier: Option<ToastNotifier> = match ToastNotificationManager::CreateToastNotifierWithId(&aumid_h) {
            Ok(n) => Some(n),
            Err(err) => {
                eprintln!("[notify] no toast notifier for {aumid}: {err}");
                None
            }
        };
        // In-process activation keeps each session's latest toast alive.
        let mut live: std::collections::HashMap<String, ToastNotification> = Default::default();
        for job in rx {
            match job {
                Job::Show { xml, tag } => {
                    let Some(n) = notifier.as_ref() else { continue };
                    match show(n, &xml, &tag, in_process) {
                        Ok(toast) => {
                            if in_process {
                                live.insert(tag, toast);
                            }
                        }
                        Err(err) => eprintln!("[notify] toast failed: {err}"),
                    }
                }
                Job::Remove { tag } => {
                    live.remove(&tag);
                    if let Ok(history) = ToastNotificationManager::History() {
                        let _ = history.RemoveGroupedTagWithId(&HSTRING::from(tag.as_str()), &HSTRING::from(GROUP), &aumid_h);
                    }
                }
            }
        }
    }

    fn show(notifier: &ToastNotifier, xml: &str, tag: &str, in_process: bool) -> windows::core::Result<ToastNotification> {
        let doc = XmlDocument::new()?;
        doc.LoadXml(&HSTRING::from(xml))?;
        let toast = ToastNotification::CreateToastNotification(&doc)?;
        toast.SetTag(&HSTRING::from(tag))?;
        toast.SetGroup(&HSTRING::from(GROUP))?;
        if in_process {
            toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(|_, args| {
                if let Some(args) = args.as_ref().and_then(|a| a.cast::<ToastActivatedEventArgs>().ok()) {
                    let arguments = args.Arguments().map(|h| h.to_string()).unwrap_or_default();
                    let mut inputs = Vec::new();
                    if let Ok(set) = args.UserInput() {
                        if let Ok(value) = set.Lookup(&HSTRING::from(crate::notify::toast_xml::REPLY_INPUT)) {
                            if let Ok(text) = value.cast::<IPropertyValue>().and_then(|p| p.GetString()) {
                                inputs.push((crate::notify::toast_xml::REPLY_INPUT.to_string(), text.to_string()));
                            }
                        }
                    }
                    deliver(arguments, inputs);
                }
                Ok(())
            }))?;
        }
        notifier.Show(&toast)?;
        Ok(toast)
    }

    // ---- Registration -------------------------------------------------------------

    struct Hkcu;

    impl RegistrySink for Hkcu {
        fn get(&self, subkey: &str, name: &str) -> Option<String> {
            crate::ui_prefs::registry::get_string(subkey, name)
        }
        fn set(&mut self, subkey: &str, name: &str, value: &str) -> std::io::Result<()> {
            crate::ui_prefs::registry::set_string(subkey, name, value)
        }
    }

    /// Registers the AUMID and activator for the real install (or explains why not).
    pub fn register() -> Identity {
        let borrowed = std::env::var("TEACODE_TOAST_AUMID").ok();
        let blocked = crate::ui_prefs::startup_entry_blocked();
        let identity = super::choose_identity(blocked, borrowed.as_deref());
        if identity != Identity::Registered {
            return identity;
        }
        let (Ok(exe), Some(dir)) = (std::env::current_exe(), super::cache_dir()) else {
            return Identity::None("no exe path or teacode home".into());
        };
        let icon = dir.join("teacode.png");
        if let Err(err) = std::fs::create_dir_all(&dir).and_then(|_| write_if_changed(&icon, crate::notify::TEACODE_PNG)) {
            return Identity::None(format!("could not write {}: {err}", icon.display()));
        }
        match super::apply_plan(&mut Hkcu, &super::registration_plan(&exe, &icon)) {
            Ok(0) => Identity::Registered,
            Ok(n) => {
                eprintln!("[notify] registered {AUMID} ({n} registry values)");
                Identity::Registered
            }
            Err(err) => Identity::None(format!("registry: {err}")),
        }
    }

    fn write_if_changed(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
        if std::fs::read(path).is_ok_and(|b| b == bytes) {
            return Ok(());
        }
        std::fs::write(path, bytes)
    }

    // ---- Window state, quiet hours, taskbar flash -------------------------------------

    pub fn window_state(hwnd: Option<isize>) -> WindowState {
        let Some(h) = hwnd else { return WindowState::Hidden };
        let hwnd = HWND(h as *mut core::ffi::c_void);
        unsafe {
            if !IsWindowVisible(hwnd).as_bool() {
                WindowState::Hidden
            } else if IsIconic(hwnd).as_bool() {
                WindowState::Minimised
            } else if GetForegroundWindow() == hwnd {
                WindowState::Focused
            } else {
                WindowState::Unfocused
            }
        }
    }

    /// Windows is in a quiet mode (presentation, full-screen app, quiet hours / do not
    /// disturb): Windows holds the toasts itself; we also keep the flash still.
    pub fn quiet_hours() -> bool {
        match unsafe { SHQueryUserNotificationState() } {
            Ok(state) => state != QUNS_ACCEPTS_NOTIFICATIONS && state != QUNS_APP,
            Err(_) => false,
        }
    }

    /// Flashes the taskbar button until the window comes forward (once when calm).
    pub fn flash_taskbar(hwnd: isize, calm: bool) {
        let info = FLASHWINFO {
            cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
            hwnd: HWND(hwnd as *mut core::ffi::c_void),
            dwFlags: if calm { FLASHW_TRAY } else { FLASHW_TRAY | FLASHW_TIMERNOFG },
            uCount: if calm { 1 } else { 0 },
            dwTimeout: 0,
        };
        unsafe {
            let _ = FlashWindowEx(&info);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[derive(Default)]
    struct FakeRegistry {
        values: HashMap<(String, String), String>,
        writes: usize,
    }

    impl RegistrySink for FakeRegistry {
        fn get(&self, subkey: &str, name: &str) -> Option<String> {
            self.values.get(&(subkey.to_string(), name.to_string())).cloned()
        }
        fn set(&mut self, subkey: &str, name: &str, value: &str) -> std::io::Result<()> {
            self.writes += 1;
            self.values.insert((subkey.to_string(), name.to_string()), value.to_string());
            Ok(())
        }
    }

    #[test]
    fn registration_plan_is_exact() {
        let plan = registration_plan(Path::new(r"C:\Apps\teacode\teacode-ui.exe"), Path::new(r"C:\Users\me\.teacode\notify\teacode.png"));
        let lines: Vec<String> = plan.iter().map(|v| format!(r"HKCU\{} [{}] = {}", v.subkey, v.name, v.value)).collect();
        assert_eq!(
            lines,
            vec![
                r"HKCU\Software\Classes\AppUserModelId\dev.teacode.ui [DisplayName] = teacode",
                r"HKCU\Software\Classes\AppUserModelId\dev.teacode.ui [IconUri] = C:\Users\me\.teacode\notify\teacode.png",
                r"HKCU\Software\Classes\AppUserModelId\dev.teacode.ui [IconBackgroundColor] = FF1F1D1A",
                r"HKCU\Software\Classes\AppUserModelId\dev.teacode.ui [CustomActivator] = {80814832-0259-4150-B24B-16D0C6437FA5}",
                r#"HKCU\Software\Classes\CLSID\{80814832-0259-4150-B24B-16D0C6437FA5}\LocalServer32 [] = "C:\Apps\teacode\teacode-ui.exe" -ToastActivated"#,
            ]
        );
    }

    #[test]
    fn apply_writes_only_changes() {
        let mut reg = FakeRegistry::default();
        let plan = registration_plan(Path::new("C:/a/teacode-ui.exe"), Path::new("C:/h/teacode.png"));
        assert_eq!(apply_plan(&mut reg, &plan).unwrap(), 5);
        assert_eq!(apply_plan(&mut reg, &plan).unwrap(), 0);
        // The exe moved: only the server command changes.
        let moved = registration_plan(Path::new("D:/b/teacode-ui.exe"), Path::new("C:/h/teacode.png"));
        assert_eq!(apply_plan(&mut reg, &moved).unwrap(), 1);
        assert_eq!(reg.writes, 6);
    }

    #[test]
    fn identity_follows_the_guard() {
        assert_eq!(choose_identity(None, None), Identity::Registered);
        assert!(matches!(choose_identity(Some("TEACODE_HOME is not the default ~/.teacode"), None), Identity::None(_)));
        assert_eq!(choose_identity(Some("scratch"), Some("Some.Aumid")), Identity::Borrowed("Some.Aumid".into()));
        assert!(matches!(choose_identity(Some("scratch"), Some("  ")), Identity::None(_)));
    }

    #[test]
    fn registration_is_refused_under_test() {
        // The real registry is never written from tests: the guard says so.
        assert!(crate::ui_prefs::startup_entry_blocked().is_some());
        assert_ne!(register(), Identity::Registered);
    }
}
