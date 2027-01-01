//! The only path to Setup. Retrying a failed *creation* is safe. An existing
//! child, including an immediately failing one, is never started twice.
use std::time::{Duration, Instant};

type Result<T> = std::result::Result<T, &'static str>;

fn after_release<T, U>(
    budget: Duration,
    mut idle: impl FnMut() -> Result<bool>,
    mut verify: impl FnMut(Duration) -> Result<Option<T>>,
    mut start: impl FnMut(T) -> Result<Option<U>>,
) -> Result<U> {
    let end = Instant::now() + budget;
    let mut delay = Duration::from_millis(50);
    loop {
        if Instant::now() >= end {
            return Err("WIN_HANDOFF_TIMEOUT");
        }
        if idle()? {
            if let Some(pin) = verify(end.saturating_duration_since(Instant::now()))? {
                // Trust verification can take seconds. A reopened manager is a new blocker.
                if idle()? && Instant::now() < end {
                    if let Some(child) = start(pin)? {
                        return Ok(child);
                    }
                }
            }
        }
        std::thread::sleep(delay.min(end.saturating_duration_since(Instant::now())));
        delay = (delay * 2).min(Duration::from_millis(500));
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::win_private_state::{OwnedHandle, process_sid};
    use serde::Deserialize;
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::{
        env,
        fs::{self, File, OpenOptions},
        io::{self, BufRead, Write},
        os::windows::fs::{MetadataExt, OpenOptionsExt},
        path::{Path, PathBuf},
        process::{self, Child, Command, Stdio},
        time::SystemTime,
    };
    use windows_sys::Win32::{
        Foundation::{
            ERROR_ALREADY_EXISTS, ERROR_NO_MORE_FILES, GENERIC_READ, GetLastError,
            INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
        },
        Storage::FileSystem::{DELETE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_SHARE_READ},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Threading::{
                CreateMutexW, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
                QueryFullProcessImageNameW, WaitForSingleObject,
            },
        },
    };

    const TX: &str = "desktop-update-transaction-v1.json";
    const LOCK: &str = "desktop-update-transaction-v1.json.swap-lock.json";
    const INVALID: &str = "WIN_HANDOFF_INVALID";
    const MANAGER: &str = "AgentHubHostManager.exe";

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Request {
        parent_pid: u32,
        transaction_id: String,
        lock_token: String,
        filename: String,
        size: u64,
        sha256: String,
        publisher: String,
        expires_ms: u64,
    }

    fn now() -> u128 {
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    }
    fn transient(e: &io::Error) -> bool {
        matches!(e.raw_os_error(), Some(5 | 32 | 33))
    }
    fn regular(path: &Path) -> bool {
        path.symlink_metadata()
            .is_ok_and(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0)
    }
    fn read_record(path: &str) -> Result<Value> {
        if !regular(Path::new(path)) {
            return Err(INVALID);
        }
        serde_json::from_slice(&fs::read(path).map_err(|_| INVALID)?).map_err(|_| INVALID)
    }

    fn open_process(pid: u32) -> io::Result<OwnedHandle> {
        let h = OwnedHandle(unsafe {
            OpenProcess(
                PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                0,
                pid,
            )
        });
        if h.0.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(h)
    }
    fn exited(p: &OwnedHandle) -> Result<bool> {
        match unsafe { WaitForSingleObject(p.0, 0) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => Err("WIN_HANDOFF_PROCESS"),
        }
    }
    fn image(p: &OwnedHandle) -> Result<PathBuf> {
        let mut buf = vec![0u16; 32768];
        let mut len = buf.len() as u32;
        if unsafe { QueryFullProcessImageNameW(p.0, 0, buf.as_mut_ptr(), &mut len) } == 0 {
            return Err("WIN_HANDOFF_PROCESS");
        }
        Ok(PathBuf::from(
            String::from_utf16(&buf[..len as usize]).map_err(|_| INVALID)?,
        ))
    }

    // Pin the original PID before acknowledging the handoff. Electron renderer,
    // GPU and utility processes all use the manager image. Rescan after exit to
    // include late children and relaunches, without waiting for unrelated Hosts.
    fn snapshot(parent: u32, dir: &Path, first: bool) -> Result<bool> {
        unsafe {
            let snap = OwnedHandle(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
            if snap.0 == INVALID_HANDLE_VALUE {
                return Err("WIN_HANDOFF_PROCESS");
            }
            let mut e = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut ok = Process32FirstW(snap.0, &mut e);
            let mut parent_matches = false;
            while ok != 0 {
                let pid = e.th32ProcessID;
                if pid == process::id() {
                    parent_matches = e.th32ParentProcessID == parent;
                } else if !first {
                    let n = e
                        .szExeFile
                        .iter()
                        .position(|&x| x == 0)
                        .unwrap_or(e.szExeFile.len());
                    let same_name =
                        String::from_utf16_lossy(&e.szExeFile[..n]).eq_ignore_ascii_case(MANAGER);
                    if same_name || e.th32ParentProcessID == parent {
                        match open_process(pid) {
                            Ok(p) if !exited(&p)? => match image(&p) {
                                Ok(path) if path.starts_with(dir) => return Ok(false),
                                Err(_) if same_name => return Ok(false),
                                _ => {}
                            },
                            Err(e) if e.raw_os_error() != Some(87) && same_name => {
                                return Ok(false);
                            }
                            _ => {}
                        }
                    }
                }
                ok = Process32NextW(snap.0, &mut e);
            }
            if io::Error::last_os_error().raw_os_error() != Some(ERROR_NO_MORE_FILES as i32) {
                return Err("WIN_HANDOFF_PROCESS");
            }
            if first && !parent_matches {
                return Err(INVALID);
            }
        }
        Ok(true)
    }

    // Probe the same DELETE access Squirrel will need, with no sharing. Never
    // rename, delete, chmod, or follow a junction in the installed app.
    fn released(dir: &Path) -> Result<bool> {
        if !regular(dir) {
            return Err(INVALID);
        }
        for entry in fs::read_dir(dir).map_err(|_| "WIN_HANDOFF_DIRECTORY")? {
            let path = entry.map_err(|_| "WIN_HANDOFF_DIRECTORY")?.path();
            let meta = match path.symlink_metadata() {
                Ok(meta) if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 => meta,
                Err(e) if transient(&e) => return Ok(false),
                _ => return Err("WIN_HANDOFF_DIRECTORY"),
            };
            if meta.is_dir() {
                if !released(&path)? {
                    return Ok(false);
                }
            } else if let Err(e) = OpenOptions::new()
                .read(true)
                .access_mode(DELETE | GENERIC_READ)
                .share_mode(0)
                .open(path)
            {
                if transient(&e) {
                    return Ok(false);
                }
                return Err("WIN_HANDOFF_DIRECTORY");
            }
        }
        Ok(true)
    }

    impl Request {
        fn owns_lock(&self) -> bool {
            read_record(LOCK).is_ok_and(|l| {
                l["transactionId"] == self.transaction_id
                    && l["pid"] == process::id()
                    && l["lockToken"] == self.lock_token
                    && l["assetFilename"] == self.filename
                    && l["phase"] == "init"
            })
        }
        fn check(&self) -> Result<()> {
            let tx = read_record(TX)?;
            if !self.owns_lock()
                || tx["transactionId"] != self.transaction_id
                || tx["assetSha256"] != self.sha256
                || tx["assetFilename"] != self.filename
                || tx["stage"] != "installer-launch-requested"
                || self.transaction_id.len() != 36
                || !self
                    .transaction_id
                    .bytes()
                    .all(|x| x.is_ascii_hexdigit() || x == b'-')
                || self.filename
                    != format!(
                        "Agent-Hub-Host-Manager-{}-win32-x64-Setup.exe",
                        tx["targetVersion"].as_str().ok_or(INVALID)?
                    )
                || !self
                    .filename
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
                || self.publisher.is_empty()
            {
                return Err(INVALID);
            }
            if now() >= self.expires_ms as u128 {
                return Err("WIN_HANDOFF_EXPIRED");
            }
            Ok(())
        }
        fn log(&self, code: &str) {
            let path = Path::new("update-diagnostics.log");
            if !path.exists() || regular(path) {
                if let Ok(mut out) = OpenOptions::new().append(true).create(true).open(path) {
                    let _ = writeln!(
                        out,
                        "{} [install] [tx={}] {}",
                        now(),
                        &self.transaction_id[..8],
                        code
                    );
                }
            }
        }

        fn verify(&self, setup: &Path, budget: Duration) -> Result<Option<File>> {
            self.check()?;
            if !regular(Path::new("cache")) || !regular(setup) {
                return Err("WIN_HANDOFF_INTEGRITY");
            }
            // File remains pinned without write/delete sharing until CreateProcess returns.
            let mut pin = match OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ)
                .open(setup)
            {
                Ok(f) => f,
                Err(e) if transient(&e) => return Ok(None),
                Err(_) => return Err("WIN_HANDOFF_INTEGRITY"),
            };
            let mut hash = Sha256::new();
            if io::copy(&mut pin, &mut hash).map_err(|_| "WIN_HANDOFF_INTEGRITY")? != self.size
                || format!("{:x}", hash.finalize()) != self.sha256
            {
                return Err("WIN_HANDOFF_INTEGRITY");
            }
            let path = setup.to_str().ok_or(INVALID)?.to_string();
            let (send, recv) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let _ = send.send(crate::win_authenticode::verify_file(&path));
            });
            let sig = recv
                .recv_timeout(budget.min(Duration::from_secs(25)))
                .map_err(|_| "WIN_HANDOFF_VERIFY_TIMEOUT")?;
            if sig.status != "Valid"
                || sig.status_code != 0
                || (sig.simple_name != self.publisher && sig.subject != self.publisher)
            {
                return Err("WIN_HANDOFF_SIGNATURE");
            }
            Ok(Some(pin))
        }

        fn install(&self, parent: &OwnedHandle, dir: &Path, setup: &Path) -> Result<()> {
            let mut child = after_release(
                Duration::from_secs(120),
                || Ok(exited(parent)? && snapshot(self.parent_pid, dir, false)? && released(dir)?),
                |budget| self.verify(setup, budget),
                |_pin| {
                    self.check()?;
                    match Command::new(setup)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn()
                    {
                        Ok(child) => Ok(Some(child)),
                        Err(e) if transient(&e) => Ok(None),
                        Err(_) => Err("WIN_HANDOFF_START_FAILED"),
                    }
                },
            )?;
            self.log("WIN_SETUP_LAUNCHED 已启动安装器，等待新版管理器确认");
            let ready = format!("ready-{}.json", self.transaction_id);
            let start = Instant::now();
            loop {
                if let Some(exit) = child.try_wait().map_err(|_| "WIN_SETUP_UNKNOWN")? {
                    return if exit.success() {
                        Ok(())
                    } else {
                        Err("WIN_SETUP_EXIT_FAILED")
                    };
                }
                if read_record(&ready).is_ok_and(|r| {
                    r["transactionId"] == self.transaction_id
                        && r["version"] == read_record(TX).unwrap_or_default()["targetVersion"]
                }) {
                    let _ = fs::remove_file(&ready);
                    return Ok(());
                }
                if start.elapsed() >= Duration::from_secs(120) {
                    return Err("WIN_SETUP_UNKNOWN");
                }
                std::thread::sleep(Duration::from_millis(150));
            }
        }
    }
    fn run() -> Result<()> {
        let mut input = io::stdin().lock().lines();
        let req: Request =
            serde_json::from_str(&input.next().ok_or(INVALID)?.map_err(|_| INVALID)?)
                .map_err(|_| INVALID)?;
        req.check()?;
        let parent = open_process(req.parent_pid).map_err(|_| INVALID)?;
        let me = open_process(process::id()).map_err(|_| INVALID)?;
        if process_sid(&parent).ok_or(INVALID)? != process_sid(&me).ok_or(INVALID)? {
            return Err(INVALID);
        }
        // Rescue and normal startup can use different state directories.
        // Keep one kernel object for the same user across those directories.
        let name: Vec<u16> = format!(
            r"Local\AgentHubHostManager.Update.{}",
            process_sid(&me).ok_or(INVALID)?
        )
        .encode_utf16()
        .chain(Some(0))
        .collect();
        let mutex = OwnedHandle(unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) });
        if mutex.0.is_null() || unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            return Err(INVALID);
        }
        let exe = image(&parent)?;
        let dir = exe.parent().ok_or(INVALID)?;
        let root = dir
            .parent()
            .ok_or(INVALID)?
            .canonicalize()
            .map_err(|_| INVALID)?;
        let state = env::current_dir().map_err(|_| INVALID)?;
        let cache = state.join("cache");
        let setup = cache.join(&req.filename);
        if !exe
            .file_name()
            .is_some_and(|v| v.eq_ignore_ascii_case(MANAGER))
            || !dir
                .file_name()
                .is_some_and(|v| v.to_string_lossy().starts_with("app-"))
            || !regular(&cache)
            || state.canonicalize().map_err(|_| INVALID)?.starts_with(root)
            || env::current_exe()
                .and_then(|p| p.canonicalize())
                .map_err(|_| INVALID)?
                != cache
                    .join(format!("win-handoff-{}.exe", req.transaction_id))
                    .canonicalize()
                    .map_err(|_| INVALID)?
            || exited(&parent)?
            || !snapshot(req.parent_pid, dir, true)?
        {
            return Err(INVALID);
        }
        writeln!(io::stdout(), "READY {}", req.transaction_id).map_err(|_| INVALID)?;
        io::stdout().flush().map_err(|_| INVALID)?;
        if input.next().and_then(|l| l.ok()).as_deref() != Some("GO") {
            return Err(INVALID);
        }
        req.log("WIN_HANDOFF_WAIT 等待旧管理器和文件释放");
        let result = req.install(&parent, dir, &setup);
        if let Err(code) = result {
            req.log(code);
            if req.owns_lock() {
                if let Ok(mut out) = OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open("windows-handoff-error.json")
                {
                    let _ = writeln!(
                        out,
                        "{}",
                        json!({"transactionId":req.transaction_id,"code":code})
                    );
                }
            }
        }
        for _ in 0..10 {
            if !req.owns_lock() || fs::remove_file(LOCK).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        result
    }
    pub fn serve() -> i32 {
        if run().is_ok() { 0 } else { 1 }
    }

    // A local read-only rehearsal against two disposable helper processes and
    // a synthetic file. This entry point never reads an update transaction.
    fn fixture() -> Result<Child> {
        Command::new(env::current_exe().map_err(|_| INVALID)?)
            .arg("serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| INVALID)
    }
    fn rehearse() -> Result<u128> {
        let dir = env::temp_dir().join(format!("agent-hub-handoff-{}-{}", process::id(), now()));
        fs::create_dir(&dir).map_err(|_| INVALID)?;
        let file = dir.join("release-test.tmp");
        let result = (|| {
            let held = OpenOptions::new()
                .create_new(true)
                .write(true)
                .share_mode(0)
                .open(&file)
                .map_err(|_| INVALID)?;
            let mut first = fixture()?;
            let mut second = fixture()?;
            let p = open_process(first.id()).map_err(|_| INVALID)?;
            let c = open_process(second.id()).map_err(|_| INVALID)?;
            if exited(&p)? || exited(&c)? || released(&dir)? {
                return Err(INVALID);
            }
            let start = Instant::now();
            let worker = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1500));
                drop(first.stdin.take());
                let _ = first.wait();
                std::thread::sleep(Duration::from_millis(900));
                drop(second.stdin.take());
                let _ = second.wait();
                std::thread::sleep(Duration::from_millis(900));
                drop(held);
            });
            let mut stages = 0;
            let elapsed = after_release(
                Duration::from_secs(15),
                || {
                    if !exited(&p)? {
                        stages |= 1;
                        return Ok(false);
                    }
                    if !exited(&c)? {
                        stages |= 2;
                        return Ok(false);
                    }
                    if !released(&dir)? {
                        stages |= 4;
                        return Ok(false);
                    }
                    Ok(true)
                },
                |_| Ok(Some(())),
                |_| Ok(Some(start.elapsed().as_millis())),
            )?;
            worker.join().map_err(|_| INVALID)?;
            if stages != 7 || elapsed < 3300 {
                return Err(INVALID);
            }
            Ok(elapsed)
        })();
        let _ = fs::remove_file(file);
        let _ = fs::remove_dir(dir);
        result
    }
    pub fn self_test() -> i32 {
        match rehearse() {
            Ok(ms) => {
                println!(
                    "{}",
                    json!({"ok":true,"elapsedMs":ms,"installerStarted":false,"parent":true,"child":true,"fileReleased":true})
                );
                0
            }
            Err(_) => {
                eprintln!("WIN_HANDOFF_SELF_TEST_FAILED");
                1
            }
        }
    }
}
#[cfg(windows)]
pub use windows::{self_test, serve};

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[cfg(unix)]
    fn waits_for_live_processes_past_old_observation_window() {
        let started = Instant::now();
        let mut slow = std::process::Command::new("/bin/sleep")
            .arg("1")
            .spawn()
            .unwrap();
        let mut later = std::process::Command::new("/bin/sleep")
            .arg("2")
            .spawn()
            .unwrap();
        let mut observed_lingering = false;
        let result = after_release(
            Duration::from_secs(6),
            || {
                if slow.try_wait().unwrap().is_none() {
                    return Ok(false);
                }
                if later.try_wait().unwrap().is_none() {
                    observed_lingering = true;
                    return Ok(false);
                }
                Ok(true)
            },
            |_| Ok(Some(())),
            |_| Ok(Some(started.elapsed())),
        );
        assert!(observed_lingering);
        assert!(result.unwrap() >= Duration::from_secs(2));
    }
    #[test]
    fn slow_exit_reopen_and_sharing_violation() {
        let mut probes = 0;
        let mut checks = 0;
        let mut starts = 0;
        let result = after_release(
            Duration::from_secs(4),
            || {
                probes += 1;
                Ok(!matches!(probes, 1..=3 | 5))
            },
            |_| {
                checks += 1;
                Ok(Some(()))
            },
            |_| {
                starts += 1;
                Ok((starts == 2).then_some(42))
            },
        );
        assert_eq!(result, Ok(42));
        assert_eq!((probes, checks, starts), (9, 3, 2));
    }
    #[test]
    fn never_launch_on_timeout_invalid_signature_or_changed_file() {
        for error in ["timeout", "signature", "digest"] {
            let r = after_release(
                Duration::from_millis(50),
                || Ok(error != "timeout"),
                |_| Err::<Option<()>, _>(error),
                |_| panic!("unexpected launch"),
            );
            assert_eq!(
                r,
                Err::<(), _>(if error == "timeout" {
                    "WIN_HANDOFF_TIMEOUT"
                } else {
                    error
                })
            );
        }
    }
}
