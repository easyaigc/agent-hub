//! Zero-console Win32 Job-Object launcher for Agent Hub Windows Host.
//! Replaces runtime csc.exe-compiled `host-launcher.exe`.
//! Built with `#![windows_subsystem = "windows"]` so Task Scheduler never flashes a console.

#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
use agent_hub_windows_native_helper::{
    WindowsRegularRuntimeManifest, is_hex_lower, quote_windows_arg, sha256_hex,
    validate_runtime_manifest,
};
use std::env;
#[cfg(windows)]
use std::{
    collections::HashSet,
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
};

#[cfg(windows)]
fn collect_inventory(
    root: &Path,
    dir: &Path,
    expected: &mut HashSet<String>,
    count: &mut usize,
) -> Result<(), &'static str> {
    *count += 1;
    if *count > 25_000 {
        return Err("INVENTORY_TOO_LARGE");
    }
    for entry in fs::read_dir(dir).map_err(|_| "READ_DIR_FAILED")? {
        let entry = entry.map_err(|_| "READ_ENTRY_FAILED")?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|_| "METADATA_FAILED")?;
        if meta.file_type().is_symlink() {
            return Err("REPARSE_REJECTED");
        }
        if meta.is_dir() {
            collect_inventory(root, &path, expected, count)?;
        } else {
            let rel = path
                .strip_prefix(root)
                .map_err(|_| "REL_FAILED")?
                .to_string_lossy()
                .replace('\\', "/");
            if rel != "runtime-manifest.json" && !expected.remove(&rel) {
                return Err("UNEXPECTED_RUNTIME_FILE");
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn read_verified_file(path: &Path, max_bytes: u64, expected_sha256: &str) -> Result<Vec<u8>, &'static str> {
    let meta = fs::symlink_metadata(path).map_err(|_| "FILE_MISSING")?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > max_bytes {
        return Err("FILE_REJECTED");
    }
    let mut file = File::open(path).map_err(|_| "FILE_OPEN_FAILED")?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.read_to_end(&mut bytes).map_err(|_| "FILE_READ_FAILED")?;
    if sha256_hex(&bytes) != expected_sha256 {
        return Err("FILE_HASH_MISMATCH");
    }
    Ok(bytes)
}

#[cfg(windows)]
fn guard_protected_runtime(node_exe: &Path, worker_script: &Path) -> Result<(), &'static str> {
    let home = env::var("USERPROFILE").unwrap_or_default();
    if home.is_empty() {
        return Ok(());
    }
    let anchor = PathBuf::from(&home)
        .join(".config")
        .join("agent-hub")
        .join("windows-host-v1")
        .join("programs");
    let anchor_lower = anchor.to_string_lossy().to_lowercase();
    let worker_lower = worker_script.to_string_lossy().to_lowercase();
    if !worker_lower.starts_with(&format!("{anchor_lower}\\")) {
        return Ok(());
    }

    let scripts_dir = worker_script.parent().ok_or("INVALID_WORKER_PATH")?;
    let root = scripts_dir.parent().ok_or("INVALID_ROOT_PATH")?;
    let manifest_sha = root
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("INVALID_MANIFEST_DIR")?;
    if !is_hex_lower(manifest_sha, 64) {
        return Err("INVALID_MANIFEST_SHA");
    }
    let expected_worker = root.join("scripts").join("windows-desktop-worker.mjs");
    let expected_node = root.join("bin").join("node.exe");
    if !worker_script
        .to_string_lossy()
        .eq_ignore_ascii_case(&expected_worker.to_string_lossy())
        || !node_exe
            .to_string_lossy()
            .eq_ignore_ascii_case(&expected_node.to_string_lossy())
    {
        return Err("PROTECTED_RUNTIME_PATH_MISMATCH");
    }

    let manifest_bytes = read_verified_file(
        &root.join("runtime-manifest.json"),
        2 * 1024 * 1024,
        manifest_sha,
    )?;
    let manifest: WindowsRegularRuntimeManifest =
        serde_json::from_slice(&manifest_bytes).map_err(|_| "INVALID_MANIFEST_JSON")?;
    validate_runtime_manifest(&manifest)?;

    let mut expected = HashSet::with_capacity(manifest.files.len());
    for (name, entry) in &manifest.files {
        let full = root.join(name.replace('/', "\\"));
        let bytes = read_verified_file(&full, 128 * 1024 * 1024, &entry.sha256)?;
        if bytes.len() as u64 != entry.bytes {
            return Err("FILE_SIZE_MISMATCH");
        }
        expected.insert(name.clone());
    }
    let mut count = 0usize;
    collect_inventory(root, root, &mut expected, &mut count)?;
    if !expected.is_empty() {
        return Err("MISSING_INVENTORY_FILES");
    }

    // SAFETY: Single-threaded launcher before spawning child process.
    unsafe {
        env::set_var("CODEX_MANAGE_WINDOWS_NATIVE_STORAGE", "profile-v1");
        env::set_var("CODEX_DESKTOP_SUGGESTION_OBSERVER", "0");
        env::set_var("CODEX_DESKTOP_TRACE_RETENTION", "0");
        env::remove_var("CODEX_DESKTOP_NATIVE_SUGGESTIONS_CONFIG");
    }
    Ok(())
}

#[cfg(windows)]
fn launch_child(args: &[String]) -> i32 {
    use std::{ffi::OsStr, os::windows::ffi::OsStrExt, ptr::null};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE},
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
                SetInformationJobObject,
            },
            Threading::{
                CREATE_NO_WINDOW, CREATE_SUSPENDED, CreateProcessW, GetExitCodeProcess,
                INFINITE, PROCESS_INFORMATION, ResumeThread, STARTUPINFOW, TerminateProcess,
                WaitForSingleObject,
            },
        },
    };

    if args.len() != 3 {
        return 2;
    }
    let node_path = PathBuf::from(&args[0]);
    let worker_path = PathBuf::from(&args[1]);
    if guard_protected_runtime(&node_path, &worker_path).is_err() {
        return 1;
    }

    let wide = |s: &str| -> Vec<u16> { OsStr::new(s).encode_wide().chain(Some(0)).collect() };
    let cmdline = format!(
        "{} {} {}",
        quote_windows_arg(&args[0]),
        quote_windows_arg(&args[1]),
        quote_windows_arg(&args[2])
    );
    let exe_w = wide(&args[0]);
    let mut cmd_w = wide(&cmdline);

    unsafe {
        let job: HANDLE = CreateJobObjectW(null(), null());
        if job.is_null() {
            return 1;
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = core::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            CloseHandle(job);
            return 1;
        }

        let mut startup: STARTUPINFOW = core::mem::zeroed();
        startup.cb = size_of::<STARTUPINFOW>() as u32;
        let mut pi: PROCESS_INFORMATION = core::mem::zeroed();
        let created = CreateProcessW(
            exe_w.as_ptr(),
            cmd_w.as_mut_ptr(),
            null(),
            null(),
            0,
            CREATE_NO_WINDOW | CREATE_SUSPENDED,
            null(),
            null(),
            &startup,
            &mut pi,
        );
        if created == 0 {
            CloseHandle(job);
            return 1;
        }
        if AssignProcessToJobObject(job, pi.hProcess) == 0 {
            TerminateProcess(pi.hProcess, 1);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            CloseHandle(job);
            return 1;
        }
        if ResumeThread(pi.hThread) == u32::MAX {
            TerminateProcess(pi.hProcess, 1);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            CloseHandle(job);
            return 1;
        }
        CloseHandle(pi.hThread);
        WaitForSingleObject(pi.hProcess, INFINITE);
        let mut code = 1u32;
        GetExitCodeProcess(pi.hProcess, &mut code);
        CloseHandle(pi.hProcess);
        CloseHandle(job);
        code as i32
    }
}

#[cfg(not(windows))]
fn launch_child(_args: &[String]) -> i32 {
    1
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    std::process::exit(launch_child(&args));
}
