//! Ad, tracker and consent-popup handling for every browser tab.
//!
//! - **DuckDuckGo autoconsent** (MPL-2.0, vendored in `assets/autoconsent/`) runs
//!   as an initialization script in every tab and frame, ephemeral tabs included.
//!   teacode's build only ever opts out (see `assets/autoconsent/entry.ts`).
//! - **uBlock Origin Lite** (GPL-3.0) is not shipped with teacode. On Windows the
//!   app downloads the official Chromium release zip from GitHub into
//!   `<TEACODE_HOME>/browser/ubol/<version>/`, checks its SHA-256, unpacks it and
//!   loads it into the WebView2 profile with `AddBrowserExtension` before a tab's
//!   first navigation. It runs with its stock rulesets; the cookie-notice and
//!   overlay annoyance lists stay off (their default), so it can't hide a banner
//!   before autoconsent sees it. If the download fails, tabs work unfiltered.

/// The bundled autoconsent script (built by scripts/update-autoconsent.ts).
pub const AUTOCONSENT_SCRIPT: &str = include_str!("../assets/autoconsent/autoconsent.js");

#[cfg(target_os = "windows")]
pub use ubol::{ensure_installed, spawn_update_check};

#[cfg(not(target_os = "windows"))]
pub fn spawn_update_check() {}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
mod release {
    use serde::{Deserialize, Serialize};

    /// Used when GitHub's API can't be reached and nothing is installed yet.
    pub const PINNED_VERSION: &str = "2026.1204.2038";
    pub const PINNED_SHA256: &str =
        "d50802f5ebbcd4b3a7d346f1e062e000db2bcf0557d9a314594383419d6038d4";
    pub const PINNED_SIZE: u64 = 9_231_726;

    pub const API_LATEST: &str =
        "https://api.github.com/repos/uBlockOrigin/uBOL-home/releases/latest";
    pub const DOWNLOAD_PREFIX: &str =
        "https://github.com/uBlockOrigin/uBOL-home/releases/download/";
    /// Releases are ~9 MB; refuse anything far bigger.
    pub const MAX_SIZE: u64 = 64 * 1024 * 1024;

    #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
    pub struct Release {
        pub version: String,
        pub url: String,
        pub sha256: String,
        pub size: u64,
    }

    pub fn pinned() -> Release {
        Release {
            version: PINNED_VERSION.into(),
            url: format!(
                "{DOWNLOAD_PREFIX}{PINNED_VERSION}/uBOLite_{PINNED_VERSION}.chromium.zip"
            ),
            sha256: PINNED_SHA256.into(),
            size: PINNED_SIZE,
        }
    }

    /// uBOL versions look like `2026.1204.2038`; anything else is refused,
    /// since the version also names a folder.
    pub fn valid_version(v: &str) -> bool {
        !v.is_empty()
            && v.len() <= 32
            && v.chars().all(|c| c.is_ascii_digit() || c == '.')
            && !v.starts_with('.')
            && !v.contains("..")
    }

    #[derive(Deserialize)]
    struct ApiRelease {
        tag_name: String,
        #[serde(default)]
        assets: Vec<ApiAsset>,
    }

    #[derive(Deserialize)]
    struct ApiAsset {
        name: String,
        size: u64,
        #[serde(default)]
        digest: Option<String>,
        browser_download_url: String,
    }

    /// The Chromium zip from a GitHub "latest release" response, checked: the
    /// version is well formed, the file comes from uBOL-home's releases, its
    /// size is sane and GitHub published a SHA-256 for it.
    pub fn from_api(body: &str) -> Result<Release, String> {
        let rel: ApiRelease = serde_json::from_str(body).map_err(|e| format!("bad API reply: {e}"))?;
        let version = rel.tag_name;
        if !valid_version(&version) {
            return Err(format!("unexpected release tag {version:?}"));
        }
        let name = format!("uBOLite_{version}.chromium.zip");
        let asset = rel
            .assets
            .into_iter()
            .find(|a| a.name == name)
            .ok_or_else(|| format!("release {version} has no {name}"))?;
        if asset.browser_download_url != format!("{DOWNLOAD_PREFIX}{version}/{name}") {
            return Err(format!("unexpected download URL {}", asset.browser_download_url));
        }
        if asset.size == 0 || asset.size > MAX_SIZE {
            return Err(format!("unexpected size {}", asset.size));
        }
        let sha256 = asset
            .digest
            .as_deref()
            .and_then(|d| d.strip_prefix("sha256:"))
            .filter(|h| h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit()))
            .ok_or_else(|| format!("release {version} has no SHA-256 digest"))?
            .to_ascii_lowercase();
        Ok(Release {
            version,
            url: asset.browser_download_url,
            sha256,
            size: asset.size,
        })
    }
}

#[cfg(target_os = "windows")]
mod ubol {
    use std::cell::RefCell;
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::mpsc;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use serde::{Deserialize, Serialize};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2Profile7, ICoreWebView2_13,
    };
    use webview2_com::{
        take_pwstr, BrowserExtensionRemoveCompletedHandler,
        ProfileAddBrowserExtensionCompletedHandler, ProfileGetBrowserExtensionsCompletedHandler,
    };
    use windows_core::{Interface, HSTRING, PWSTR};

    use super::release::{self, Release};

    const CHECK_EVERY: Duration = Duration::from_secs(24 * 60 * 60);

    fn root() -> Option<PathBuf> {
        crate::rpc::teacode_home().map(|h| h.join("browser").join("ubol"))
    }

    fn now_secs() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    }

    /// `current.json`, written only by the update check: the unpacked version to load.
    #[derive(Debug, Default, Serialize, Deserialize)]
    struct Current {
        version: String,
        sha256: String,
        checked_at: u64,
    }

    /// `installed.json`, written only on the UI thread: the extension id
    /// WebView2 gave each version folder we added (ids are path-derived).
    #[derive(Debug, Default, Serialize, Deserialize)]
    struct Installed {
        ids: BTreeMap<String, String>,
    }

    fn read_json<T: for<'de> Deserialize<'de> + Default>(path: &Path) -> T {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn write_json<T: Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(value)?)?;
        std::fs::rename(&tmp, path)
    }

    /// The unpacked folder for `version`, if it holds that version's manifest.
    fn unpacked_dir(root: &Path, version: &str) -> Option<PathBuf> {
        if !release::valid_version(version) {
            return None;
        }
        let dir = root.join(version);
        let manifest: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("manifest.json")).ok()?).ok()?;
        (manifest["version"] == version && manifest["manifest_version"] == 3).then_some(dir)
    }

    // ---- update check (background thread) -------------------------------

    /// Check for a uBOL release at most once a day, off the UI thread, and
    /// download it if it's new. Failures are logged and otherwise ignored.
    pub fn spawn_update_check() {
        let Some(root) = root() else { return };
        let _ = std::thread::Builder::new()
            .name("ubol-update".into())
            .spawn(move || {
                if let Err(e) = update_check(&root) {
                    eprintln!("[blocker] uBlock Origin Lite update: {e}");
                }
            });
    }

    fn update_check(root: &Path) -> Result<(), String> {
        std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
        let current_path = root.join("current.json");
        let mut current: Current = read_json(&current_path);
        let have = unpacked_dir(root, &current.version).is_some();
        let due = now_secs().saturating_sub(current.checked_at) >= CHECK_EVERY.as_secs();
        if have && !due {
            return Ok(());
        }
        let latest = fetch_text(release::API_LATEST).and_then(|body| release::from_api(&body));
        let target = match latest {
            Ok(rel) => rel,
            // Don't hammer the API on every start when it's down; but if
            // nothing is installed yet, fall back to the pinned release.
            Err(e) if have => {
                current.checked_at = now_secs();
                let _ = write_json(&current_path, &current);
                return Err(e);
            }
            Err(e) => {
                eprintln!("[blocker] release check failed ({e}); using pinned {}", release::PINNED_VERSION);
                release::pinned()
            }
        };
        if unpacked_dir(root, &target.version).is_none() {
            remove_orphans(root, &current.version);
            install(root, &target)?;
            eprintln!("[blocker] uBlock Origin Lite {} ready", target.version);
        }
        let next = Current {
            version: target.version,
            sha256: target.sha256,
            checked_at: now_secs(),
        };
        write_json(&current_path, &next).map_err(|e| e.to_string())
    }

    /// Version folders that are neither current nor loaded in a profile, e.g.
    /// one unpacked and superseded before any tab used it.
    fn remove_orphans(root: &Path, current: &str) {
        let installed: Installed = read_json(&root.join("installed.json"));
        let Ok(entries) = std::fs::read_dir(root) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let name = name.strip_suffix(".partial").unwrap_or(&name).to_string();
            if entry.path().is_dir()
                && release::valid_version(&name)
                && name != current
                && !installed.ids.contains_key(&name)
            {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }

    fn system_tool(name: &str) -> PathBuf {
        let windir = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        PathBuf::from(windir).join("System32").join(name)
    }

    fn run_quiet(cmd: &mut std::process::Command) -> Result<std::process::Output, String> {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let out = cmd
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("could not run {:?}: {e}", cmd.get_program()))?;
        if !out.status.success() {
            return Err(format!(
                "{:?} failed: {}",
                cmd.get_program(),
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        Ok(out)
    }

    /// GitHub's API wants a User-Agent; curl.exe (Windows 10 1803+) sends its own.
    fn curl() -> std::process::Command {
        let mut cmd = std::process::Command::new(system_tool("curl.exe"));
        cmd.args(["-fsSL", "--proto", "=https", "--max-time", "300"]);
        cmd
    }

    fn fetch_text(url: &str) -> Result<String, String> {
        let out = run_quiet(curl().args(["-H", "Accept: application/vnd.github+json", url]))?;
        String::from_utf8(out.stdout).map_err(|e| e.to_string())
    }

    fn sha256_hex(path: &Path) -> Result<String, String> {
        use sha2::{Digest, Sha256};
        let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
        Ok(Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect())
    }

    /// Download, verify and unpack `rel` into `<root>/<version>/`. The folder
    /// only appears once complete; it's never written to after that, because
    /// WebView2 drops an extension whose files change.
    fn install(root: &Path, rel: &Release) -> Result<(), String> {
        if !release::valid_version(&rel.version) || !rel.url.starts_with(release::DOWNLOAD_PREFIX) {
            return Err(format!("refusing {rel:?}"));
        }
        let zip = root.join("download.zip");
        let _ = std::fs::remove_file(&zip);
        run_quiet(curl().args(["--max-filesize", &release::MAX_SIZE.to_string(), "-o"]).arg(&zip).arg(&rel.url))?;
        let result = (|| {
            let size = std::fs::metadata(&zip).map_err(|e| e.to_string())?.len();
            if size != rel.size {
                return Err(format!("downloaded {size} bytes, expected {}", rel.size));
            }
            let hash = sha256_hex(&zip)?;
            if hash != rel.sha256 {
                return Err(format!("SHA-256 mismatch: got {hash}, expected {}", rel.sha256));
            }
            let partial = root.join(format!("{}.partial", rel.version));
            let _ = std::fs::remove_dir_all(&partial);
            std::fs::create_dir_all(&partial).map_err(|e| e.to_string())?;
            // Windows' bsdtar reads zips and refuses absolute and `..` paths.
            run_quiet(std::process::Command::new(system_tool("tar.exe")).arg("-xf").arg(&zip).arg("-C").arg(&partial))?;
            let dest = root.join(&rel.version);
            let _ = std::fs::remove_dir_all(&dest);
            std::fs::rename(&partial, &dest).map_err(|e| e.to_string())?;
            unpacked_dir(root, &rel.version)
                .map(|_| ())
                .ok_or_else(|| "the unpacked release has no matching manifest.json".to_string())
        })();
        let _ = std::fs::remove_file(&zip);
        result
    }

    // ---- loading into the WebView2 profile (UI thread) ---------------------

    thread_local! {
        /// The version this process already confirmed in the profile.
        static READY: RefCell<Option<String>> = const { RefCell::new(None) };
    }

    /// Wait for a WebView2 completion handler, pumping the UI thread's messages
    /// (that is where the callback runs), but give up after `timeout`.
    fn wait<T>(rx: mpsc::Receiver<T>, timeout: Duration) -> Result<T, String> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Ok(v) = rx.try_recv() {
                return Ok(v);
            }
            if Instant::now() >= deadline {
                return Err("timed out".into());
            }
            crate::browser::pump_win32_messages_briefly();
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    struct Ext {
        id: String,
        enabled: bool,
        handle: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2BrowserExtension,
    }

    fn list(profile: &ICoreWebView2Profile7) -> Result<Vec<Ext>, String> {
        let (tx, rx) = mpsc::channel();
        let handler = ProfileGetBrowserExtensionsCompletedHandler::create(Box::new(move |hr, list| {
            let res = (|| -> windows_core::Result<Vec<Ext>> {
                hr?;
                let mut out = Vec::new();
                if let Some(list) = list {
                    let mut n = 0u32;
                    unsafe { list.Count(&mut n)? };
                    for i in 0..n {
                        let handle = unsafe { list.GetValueAtIndex(i)? };
                        let mut id = PWSTR::null();
                        let mut enabled = windows_core::BOOL::default();
                        unsafe {
                            handle.Id(&mut id)?;
                            handle.IsEnabled(&mut enabled)?;
                        }
                        out.push(Ext { id: take_pwstr(id), enabled: enabled.as_bool(), handle });
                    }
                }
                Ok(out)
            })();
            let _ = tx.send(res.map_err(|e| e.to_string()));
            Ok(())
        }));
        unsafe { profile.GetBrowserExtensions(&handler) }.map_err(|e| e.to_string())?;
        wait(rx, Duration::from_secs(10))?
    }

    fn add(profile: &ICoreWebView2Profile7, dir: &Path) -> Result<String, String> {
        let (tx, rx) = mpsc::channel();
        let handler = ProfileAddBrowserExtensionCompletedHandler::create(Box::new(move |hr, ext| {
            let res = (|| -> windows_core::Result<String> {
                hr?;
                let ext = ext.ok_or_else(|| windows_core::Error::from(windows::Win32::Foundation::E_POINTER))?;
                let mut id = PWSTR::null();
                unsafe { ext.Id(&mut id)? };
                Ok(take_pwstr(id))
            })();
            let _ = tx.send(res.map_err(|e| e.to_string()));
            Ok(())
        }));
        unsafe { profile.AddBrowserExtension(&HSTRING::from(dir), &handler) }
            .map_err(|e| e.to_string())?;
        wait(rx, Duration::from_secs(30))?
    }

    fn remove(ext: &Ext) {
        let (tx, rx) = mpsc::channel();
        let handler = BrowserExtensionRemoveCompletedHandler::create(Box::new(move |hr| {
            let _ = tx.send(hr);
            Ok(())
        }));
        if unsafe { ext.handle.Remove(&handler) }.is_ok() {
            let _ = wait(rx, Duration::from_secs(10));
        }
    }

    /// Make sure the current uBOL is loaded in `webview`'s profile. Call it on
    /// the UI thread after building a tab and before its first navigation, so
    /// the first page load is already filtered.
    ///
    /// Not for ephemeral tabs: those are InPrivate, where WebView2 can't run
    /// extensions (WebView2Feedback #5081), and adding from one would reinstall
    /// it under every other open tab. autoconsent still runs there.
    ///
    /// Adding an already-installed folder again reinstalls it, and pages load
    /// unfiltered for a moment afterwards, so it's added only when missing.
    pub fn ensure_installed(webview: &wry::WebView) {
        use wry::WebViewExtWindows as _;
        let Some(root) = root() else { return };
        let current: Current = read_json(&root.join("current.json"));
        let Some(dir) = unpacked_dir(&root, &current.version) else { return };
        if READY.with(|r| r.borrow().as_deref() == Some(current.version.as_str())) {
            return;
        }
        let core: ICoreWebView2 = webview.webview();
        match ensure_in_profile(&core, &root, &dir, &current.version) {
            Ok(()) => READY.with(|r| *r.borrow_mut() = Some(current.version.clone())),
            Err(e) => eprintln!("[blocker] could not load uBlock Origin Lite: {e}"),
        }
    }

    fn ensure_in_profile(core: &ICoreWebView2, root: &Path, dir: &Path, version: &str) -> Result<(), String> {
        let profile = unsafe {
            core.cast::<ICoreWebView2_13>()
                .and_then(|w| w.Profile())
                .and_then(|p| p.cast::<ICoreWebView2Profile7>())
        }
        .map_err(|e| format!("this WebView2 runtime has no extension support ({e})"))?;
        let installed_path = root.join("installed.json");
        let mut installed: Installed = read_json(&installed_path);
        let ours = installed.ids.get(version).cloned();
        let present = list(&profile)?;

        // Older versions we added: take them out of the profile before deleting their files.
        for ext in &present {
            if Some(&ext.id) != ours.as_ref() && installed.ids.values().any(|id| *id == ext.id) {
                remove(ext);
            }
        }
        match present.iter().find(|e| Some(&e.id) == ours.as_ref()) {
            Some(ext) if ext.enabled => {}
            Some(ext) => {
                let (tx, rx) = mpsc::channel();
                let handler = webview2_com::BrowserExtensionEnableCompletedHandler::create(Box::new(
                    move |hr| {
                        let _ = tx.send(hr);
                        Ok(())
                    },
                ));
                unsafe { ext.handle.Enable(true, &handler) }.map_err(|e| e.to_string())?;
                wait(rx, Duration::from_secs(10))?.map_err(|e| e.to_string())?;
            }
            None => {
                let started = Instant::now();
                let id = add(&profile, dir)?;
                eprintln!(
                    "[blocker] loaded uBlock Origin Lite {version} ({id}) in {} ms",
                    started.elapsed().as_millis()
                );
                installed.ids.insert(version.to_string(), id);
            }
        }
        // The files of versions we replaced. (A folder the update check has
        // only just unpacked isn't in `installed`, so it's left alone.)
        for old in installed.ids.keys().filter(|v| *v != version) {
            if release::valid_version(old) {
                let _ = std::fs::remove_dir_all(root.join(old));
            }
        }
        installed.ids.retain(|v, _| v == version);
        let _ = write_json(&installed_path, &installed);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::release::*;

    fn api(tag: &str, name: &str, url: &str, size: u64, digest: Option<&str>) -> String {
        serde_json::json!({
            "tag_name": tag,
            "assets": [
                { "name": "other.zip", "size": 1, "browser_download_url": "x" },
                { "name": name, "size": size, "digest": digest, "browser_download_url": url },
            ]
        })
        .to_string()
    }

    const HASH: &str = "D50802F5EBBCD4B3A7D346F1E062E000DB2BCF0557D9A314594383419D6038D4";

    #[test]
    fn picks_the_chromium_zip_with_its_digest() {
        let url = format!("{DOWNLOAD_PREFIX}2026.1.2/uBOLite_2026.1.2.chromium.zip");
        let rel = from_api(&api("2026.1.2", "uBOLite_2026.1.2.chromium.zip", &url, 9_000_000, Some(&format!("sha256:{HASH}")))).unwrap();
        assert_eq!(rel.version, "2026.1.2");
        assert_eq!(rel.url, url);
        assert_eq!(rel.sha256, HASH.to_ascii_lowercase());
        assert_eq!(rel.size, 9_000_000);
    }

    #[test]
    fn refuses_a_release_it_cannot_verify() {
        let url = format!("{DOWNLOAD_PREFIX}2026.1.2/uBOLite_2026.1.2.chromium.zip");
        let digest = format!("sha256:{HASH}");
        let name = "uBOLite_2026.1.2.chromium.zip";
        // no digest
        assert!(from_api(&api("2026.1.2", name, &url, 9_000_000, None)).is_err());
        // download hosted elsewhere
        assert!(from_api(&api("2026.1.2", name, "https://example.com/u.zip", 9_000_000, Some(&digest))).is_err());
        // a tag that could escape the folder
        let evil = format!("{DOWNLOAD_PREFIX}../uBOLite_...chromium.zip");
        assert!(from_api(&api("..", "uBOLite_...chromium.zip", &evil, 9_000_000, Some(&digest))).is_err());
        // absurd size
        assert!(from_api(&api("2026.1.2", name, &url, MAX_SIZE + 1, Some(&digest))).is_err());
        // only the edge build present
        assert!(from_api(&api("2026.1.2", "uBOLite_2026.1.2.edge.zip", &url, 9_000_000, Some(&digest))).is_err());
    }

    #[test]
    fn version_names_are_plain() {
        assert!(valid_version("2026.1204.2038"));
        assert!(!valid_version(""));
        assert!(!valid_version("../x"));
        assert!(!valid_version("1..2"));
        assert!(!valid_version(".1"));
        assert!(!valid_version("2026.1204.2038.partial"));
    }

    #[test]
    fn pinned_release_is_well_formed() {
        let p = pinned();
        assert!(valid_version(&p.version));
        assert!(p.url.starts_with(DOWNLOAD_PREFIX));
        assert_eq!(p.sha256.len(), 64);
    }

    #[test]
    fn autoconsent_build_only_opts_out() {
        let js = super::AUTOCONSENT_SCRIPT;
        assert!(js.contains("heuristicMode:\"reject\""));
        assert!(js.contains("autoAction:\"optOut\""));
        assert!(!js.contains("heuristicMode:\"tier2\""));
    }
}
