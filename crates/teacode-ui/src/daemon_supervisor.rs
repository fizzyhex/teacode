//! Starts a local daemon when none is answering, and owns its lifetime.
//!
//! At startup the UI probes `GET /health` on the `TEACODE_URL` host and port.
//! When the URL is loopback and nothing answers within about 500 ms, it spawns
//! the daemon itself: a compiled `teacode-daemon` next to the UI exe or under
//! `dist/daemon/<target>/`, else `bun run packages/daemon/src/index.ts` from the
//! repo root. A daemon that already answers (the `scripts/stack.ts` case) is
//! never touched. A spawned daemon lives until Quit (hiding the window to the
//! tray keeps it running); on Windows it also sits in a kill-on-close job
//! object, so it can't outlive a crashed UI.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// How long `/health` gets to answer before we decide nobody is home.
pub const PROBE_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Health {
    /// A teacode daemon answered.
    Teacode,
    /// Something answered on the port, but not a teacode daemon.
    Other,
    /// Nothing answered.
    Down,
}

/// Host and port of a `ws://`/`http://` URL (default port 4789 when absent).
pub fn host_port(url: &str) -> Option<(String, u16)> {
    let url = url.trim();
    let (scheme, rest) = url.split_once("://").unwrap_or(("ws", url));
    let authority = rest.split(&['/', '?', '#'][..]).next()?;
    let authority = authority.rsplit('@').next()?;
    let default_port = match scheme {
        "wss" | "https" => 443,
        _ => 4789,
    };
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let (host, after) = bracketed.split_once(']')?;
        let port = after.strip_prefix(':').map(|p| p.parse().ok()).unwrap_or(Some(default_port))?;
        (host.to_string(), port)
    } else {
        match authority.rsplit_once(':') {
            Some((host, port)) => (host.to_string(), port.parse().ok()?),
            None => (authority.to_string(), default_port),
        }
    };
    if host.is_empty() {
        return None;
    }
    Some((host, port))
}

/// `GET /health` with a hard deadline. Plain HTTP over std, so it runs before GPUI starts.
pub fn probe_health(host: &str, port: u16, timeout: Duration) -> Health {
    let deadline = Instant::now() + timeout;
    let Ok(addrs) = (host, port).to_socket_addrs() else {
        return Health::Down;
    };
    for addr in addrs {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        let Ok(mut stream) = TcpStream::connect_timeout(&addr, left) else {
            continue;
        };
        let left = deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(50));
        let _ = stream.set_read_timeout(Some(left));
        let _ = stream.set_write_timeout(Some(left));
        let host_header = if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") };
        let req = format!("GET /health HTTP/1.1\r\nHost: {host_header}\r\nConnection: close\r\n\r\n");
        if stream.write_all(req.as_bytes()).is_err() {
            return Health::Other;
        }
        let mut buf = Vec::with_capacity(2048);
        let mut chunk = [0u8; 1024];
        while buf.len() < 16 * 1024 {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(_) => break,
            }
        }
        return classify_health_response(&String::from_utf8_lossy(&buf));
    }
    Health::Down
}

/// Whether anything on this machine listens on TCP `port`, from the system's own table
/// (None: not known).
#[cfg(target_os = "windows")]
fn listening(port: u16) -> Option<bool> {
    use windows::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows::Win32::Networking::WinSock::{AF_INET, AF_INET6};

    /// The table is a u32 row count, then the rows (both row types are made of u32s and bytes, aligned to 4).
    fn ports<Row: Copy>(family: u32, port_of: fn(&Row) -> u32) -> Option<Vec<u16>> {
        let mut size = 0u32;
        // The table can grow between asking for its size and reading it.
        for _ in 0..4 {
            let mut buf = vec![0u32; (size as usize).div_ceil(4)];
            let table = (size > 0).then(|| buf.as_mut_ptr().cast());
            let err = unsafe { GetExtendedTcpTable(table, &mut size, false, family, TCP_TABLE_OWNER_PID_LISTENER, 0) };
            if err == 0 && !buf.is_empty() {
                let rows = (buf[0] as usize).min((buf.len() - 1) * 4 / std::mem::size_of::<Row>());
                let first = unsafe { buf.as_ptr().add(1) }.cast::<Row>();
                // The port is in the low 16 bits, in network byte order.
                return Some((0..rows).map(|i| u16::from_be(port_of(unsafe { &*first.add(i) }) as u16)).collect());
            }
            size += 1024;
        }
        None
    }
    let v4 = ports::<MIB_TCPROW_OWNER_PID>(AF_INET.0 as u32, |r| r.dwLocalPort)?;
    let v6 = ports::<MIB_TCP6ROW_OWNER_PID>(AF_INET6.0 as u32, |r| r.dwLocalPort)?;
    Some(v4.contains(&port) || v6.contains(&port))
}

#[cfg(not(target_os = "windows"))]
fn listening(_port: u16) -> Option<bool> {
    None
}

fn classify_health_response(raw: &str) -> Health {
    let status_ok = raw
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .is_some_and(|code| code == "200");
    let body = raw.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
    if status_ok && body.contains("teacode-daemon") {
        Health::Teacode
    } else {
        // Includes a port that accepted but said nothing in time: never start a second daemon on it.
        Health::Other
    }
}

/// What to run to start the daemon.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    /// Repo root, when running from a checkout (used for `TEACODE_PWA_DIR`).
    pub repo_root: Option<PathBuf>,
}

fn daemon_bin_name() -> &'static str {
    if cfg!(windows) {
        "teacode-daemon.exe"
    } else {
        "teacode-daemon"
    }
}

/// Words that mark a `dist/daemon/<target>` folder as built for this OS.
fn os_hints() -> &'static [&'static str] {
    if cfg!(target_os = "windows") {
        &["windows", "win"]
    } else if cfg!(target_os = "macos") {
        &["darwin", "macos", "apple"]
    } else {
        &["linux"]
    }
}

fn arch_hints() -> &'static [&'static str] {
    if cfg!(target_arch = "aarch64") {
        &["arm64", "aarch64"]
    } else {
        &["x64", "x86_64", "amd64"]
    }
}

/// Finds a compiled daemon under `<dist>/daemon/*/`, preferring a folder named for this OS and arch.
fn find_in_dist(dist_daemon: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dist_daemon).ok()?;
    let mut best: Option<(u8, PathBuf)> = None;
    for entry in entries.flatten() {
        let candidate = entry.path().join(daemon_bin_name());
        if !candidate.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        let os = os_hints().iter().any(|h| name.contains(h));
        let arch = arch_hints().iter().any(|h| name.contains(h));
        // Skip folders that clearly name another OS.
        let other_os = ["windows", "darwin", "macos", "linux"]
            .iter()
            .any(|h| name.contains(h))
            && !os;
        if other_os {
            continue;
        }
        let score = (os as u8) * 2 + arch as u8;
        if best.as_ref().is_none_or(|(s, _)| score > *s) {
            best = Some((score, candidate));
        }
    }
    best.map(|(_, p)| p)
}

/// Walks up from `start` to the first folder holding `packages/daemon/src/index.ts`.
pub fn find_repo_root(start: &Path) -> Option<PathBuf> {
    start
        .ancestors()
        .find(|dir| dir.join("packages").join("daemon").join("src").join("index.ts").is_file())
        .map(Path::to_path_buf)
}

/// Picks how to start the daemon for a UI exe at `exe`.
pub fn resolve_launch(exe: &Path) -> Option<Launch> {
    let exe_dir = exe.parent()?;
    let repo_root = find_repo_root(exe_dir);

    let sibling = exe_dir.join(daemon_bin_name());
    if sibling.is_file() {
        return Some(Launch { program: sibling, args: vec![], cwd: exe_dir.to_path_buf(), repo_root });
    }
    for dir in exe_dir.ancestors() {
        if let Some(bin) = find_in_dist(&dir.join("dist").join("daemon")) {
            let cwd = bin.parent().unwrap_or(dir).to_path_buf();
            return Some(Launch { program: bin, args: vec![], cwd, repo_root });
        }
        if repo_root.as_deref() == Some(dir) {
            break;
        }
    }
    let root = repo_root?;
    let entry = root.join("packages").join("daemon").join("src").join("index.ts");
    Some(Launch {
        program: PathBuf::from("bun"),
        args: vec!["run".into(), entry.display().to_string()],
        cwd: root.clone(),
        repo_root: Some(root),
    })
}

/// The daemon env, matching `scripts/stack.ts`.
pub fn daemon_env(url: &str, host: &str, port: u16, launch: &Launch) -> Vec<(String, String)> {
    let mut env = vec![
        ("TEACODE_HOST".to_string(), host.to_string()),
        ("TEACODE_PORT".to_string(), port.to_string()),
        ("TEACODE_URL".to_string(), url.to_string()),
    ];
    let pwa_from_env = std::env::var("TEACODE_PWA_DIR").ok().filter(|v| !v.trim().is_empty());
    let pwa = pwa_from_env.or_else(|| {
        launch
            .repo_root
            .as_ref()
            .map(|r| r.join("packages").join("pwa").join("dist"))
            .filter(|p| p.is_dir())
            .map(|p| p.display().to_string())
    });
    if let Some(pwa) = pwa {
        env.push(("TEACODE_PWA_DIR".to_string(), pwa));
    }
    env
}

/// A daemon this process started.
pub struct DaemonSupervisor {
    child: Option<Child>,
    #[cfg(target_os = "windows")]
    job: Option<job::Job>,
    /// Visible message when the daemon couldn't be started (e.g. port 4789 already in use).
    pub startup_issue: Option<String>,
}

impl DaemonSupervisor {
    /// Owns no daemon: one was already running, or it isn't known yet.
    pub fn none() -> Self {
        Self::none_with_issue(None)
    }

    fn none_with_issue(startup_issue: Option<String>) -> Self {
        Self {
            child: None,
            #[cfg(target_os = "windows")]
            job: None,
            startup_issue,
        }
    }

    /// Probes the daemon and spawns one when it's local and down. Never fails: problems are logged and surfaced via `startup_issue`.
    pub fn ensure(url: &str) -> Self {
        if !crate::rpc::is_loopback_url(url) {
            return Self::none();
        }
        let Some((host, port)) = host_port(url) else {
            return Self::none();
        };
        // Windows spends the whole timeout on a refused loopback connection: when nothing
        // listens on the port, there's nobody to ask.
        let health = if listening(port) == Some(false) { Health::Down } else { probe_health(&host, port, PROBE_TIMEOUT) };
        match health {
            Health::Teacode => return Self::none(),
            Health::Other => {
                let msg = format!(
                    "Port {port} is already in use by another program, so teacode couldn't start its daemon. Close whatever is using {host}:{port} or set TEACODE_PORT to another port."
                );
                eprintln!("[daemon] {msg}");
                return Self::none_with_issue(Some(msg));
            }
            Health::Down => {}
        }
        let Some(launch) = std::env::current_exe().ok().and_then(|exe| resolve_launch(&exe)) else {
            let msg = format!(
                "No teacode daemon is running at {url} and teacode couldn't find teacode-daemon to start."
            );
            eprintln!("[daemon] {msg}");
            return Self::none_with_issue(Some(msg));
        };
        match Self::spawn(url, &host, port, &launch) {
            Ok(sup) => sup,
            Err(err) => {
                let msg = format!("Couldn't start teacode-daemon ({}): {err}", launch.program.display());
                eprintln!("[daemon] {msg}");
                Self::none_with_issue(Some(msg))
            }
        }
    }

    fn spawn(url: &str, host: &str, port: u16, launch: &Launch) -> std::io::Result<Self> {
        let log_path = crate::rpc::teacode_home().map(|h| h.join("logs").join("daemon.log"));
        let (stdout, stderr) = match &log_path {
            Some(path) => {
                if let Some(dir) = path.parent() {
                    std::fs::create_dir_all(dir)?;
                }
                let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
                let _ = writeln!(
                    file,
                    "\n--- teacode-ui started the daemon: {} {} ---",
                    launch.program.display(),
                    launch.args.join(" ")
                );
                (Stdio::from(file.try_clone()?), Stdio::from(file))
            }
            None => (Stdio::null(), Stdio::null()),
        };

        let mut cmd = Command::new(&launch.program);
        cmd.args(&launch.args)
            .current_dir(&launch.cwd)
            .envs(daemon_env(url, host, port, launch))
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(stderr);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let child = cmd.spawn()?;
        eprintln!("[daemon] started {} (pid {}) for {url}", launch.program.display(), child.id());

        #[cfg(target_os = "windows")]
        let job = job::Job::kill_on_close().and_then(|job| job.assign(&child).then_some(job));

        Ok(Self {
            child: Some(child),
            #[cfg(target_os = "windows")]
            job,
            startup_issue: None,
        })
    }

    /// True (once) when a daemon we started has exited on its own, e.g. because
    /// another daemon won the port. We stop owning it from then on.
    pub fn exited(&mut self) -> bool {
        let gone = self.child.as_mut().is_some_and(|c| matches!(c.try_wait(), Ok(Some(_))));
        if gone {
            eprintln!("[daemon] the daemon we started has exited; see the daemon log");
            self.stop();
        }
        gone
    }

    /// Stops the daemon we started (and its process tree on Windows). No-op otherwise.
    pub fn stop(&mut self) {
        #[cfg(target_os = "windows")]
        if let Some(job) = self.job.take() {
            job.terminate();
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for DaemonSupervisor {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(target_os = "windows")]
mod job {
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// A job object that kills its processes when its last handle closes (including on crash).
    pub struct Job(HANDLE);

    // A kernel handle works from any thread; the supervisor is made on one of its own.
    unsafe impl Send for Job {}

    impl Job {
        pub fn kill_on_close() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(None, windows::core::PCWSTR::null()).ok()?;
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const core::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok.is_err() {
                    let _ = CloseHandle(handle);
                    return None;
                }
                Some(Self(handle))
            }
        }

        pub fn assign(&self, child: &Child) -> bool {
            let process = HANDLE(child.as_raw_handle());
            unsafe { AssignProcessToJobObject(self.0, process).is_ok() }
        }

        pub fn terminate(self) {
            unsafe {
                let _ = TerminateJobObject(self.0, 1);
            }
            // Drop closes the handle.
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_host_and_port() {
        assert_eq!(host_port("ws://127.0.0.1:4789"), Some(("127.0.0.1".into(), 4789)));
        assert_eq!(host_port("ws://localhost:4801/ws"), Some(("localhost".into(), 4801)));
        assert_eq!(host_port("ws://[::1]:4790"), Some(("::1".into(), 4790)));
        assert_eq!(host_port("ws://127.0.0.1"), Some(("127.0.0.1".into(), 4789)));
        assert_eq!(host_port("wss://box.ts.net"), Some(("box.ts.net".into(), 443)));
        assert_eq!(host_port("ws://:1"), None);
    }

    #[test]
    fn classifies_health() {
        let ok = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"ok\":true,\"service\":\"teacode-daemon\",\"deviceId\":\"d\"}";
        assert_eq!(classify_health_response(ok), Health::Teacode);
        let other = "HTTP/1.1 200 OK\r\n\r\n<html>hi</html>";
        assert_eq!(classify_health_response(other), Health::Other);
        let not_found = "HTTP/1.1 404 Not Found\r\n\r\nteacode-daemon";
        assert_eq!(classify_health_response(not_found), Health::Other);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn the_system_knows_which_ports_are_listened_on() {
        let v4 = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        assert_eq!(listening(v4.local_addr().unwrap().port()), Some(true));
        if let Ok(v6) = std::net::TcpListener::bind("[::1]:0") {
            assert_eq!(listening(v6.local_addr().unwrap().port()), Some(true));
        }
        // Parallel tests can grab a port that was just closed, so a few tries.
        let free = (0..5).any(|_| {
            let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
            listening(port) == Some(false)
        });
        assert!(free);
    }

    #[test]
    fn probe_reports_down_on_a_closed_port() {
        // Bind then drop to get a closed port. Parallel tests can grab the same port
        // in between, so a few tries.
        let down = (0..5).any(|_| {
            let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
            probe_health("127.0.0.1", port, PROBE_TIMEOUT) == Health::Down
        });
        assert!(down);
    }

    #[test]
    fn probe_reads_a_teacode_health_answer() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 512];
            let _ = s.read(&mut buf);
            let body = r#"{"ok":true,"service":"teacode-daemon"}"#;
            let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len());
        });
        assert_eq!(probe_health("127.0.0.1", port, Duration::from_secs(2)), Health::Teacode);
        server.join().unwrap();
    }

    #[test]
    fn resolves_launch_preferring_compiled_binaries() {
        let root = std::env::temp_dir().join(format!("teacode-sup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let exe_dir = root.join("target").join("debug");
        std::fs::create_dir_all(&exe_dir).unwrap();
        let exe = exe_dir.join("teacode-ui.exe");

        // Nothing at all: no launch.
        assert_eq!(resolve_launch(&exe), None);

        // A checkout: bun fallback from the repo root.
        let entry = root.join("packages").join("daemon").join("src");
        std::fs::create_dir_all(&entry).unwrap();
        std::fs::write(entry.join("index.ts"), "").unwrap();
        let launch = resolve_launch(&exe).unwrap();
        assert_eq!(launch.program, PathBuf::from("bun"));
        assert_eq!(launch.cwd, root);
        assert_eq!(launch.args[0], "run");

        // A built daemon under dist/daemon/<target> wins over bun; other-OS folders are skipped.
        let other = if cfg!(windows) { "bun-linux-x64" } else { "bun-windows-x64" };
        let mine = if cfg!(windows) {
            "bun-windows-x64"
        } else if cfg!(target_os = "macos") {
            "bun-darwin-arm64"
        } else {
            "bun-linux-x64"
        };
        for dir in [other, mine] {
            let d = root.join("dist").join("daemon").join(dir);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join(daemon_bin_name()), "").unwrap();
        }
        let launch = resolve_launch(&exe).unwrap();
        assert_eq!(launch.program, root.join("dist").join("daemon").join(mine).join(daemon_bin_name()));

        // A sibling binary wins over everything.
        std::fs::write(exe_dir.join(daemon_bin_name()), "").unwrap();
        let launch = resolve_launch(&exe).unwrap();
        assert_eq!(launch.program, exe_dir.join(daemon_bin_name()));
        assert_eq!(launch.repo_root.as_deref(), Some(root.as_path()));

        let env = daemon_env("ws://127.0.0.1:4801", "127.0.0.1", 4801, &launch);
        assert!(env.contains(&("TEACODE_PORT".into(), "4801".into())));
        assert!(env.contains(&("TEACODE_URL".into(), "ws://127.0.0.1:4801".into())));

        let _ = std::fs::remove_dir_all(&root);
    }
}
