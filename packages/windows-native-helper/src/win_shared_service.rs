//! Read-only peer checks. Each request takes a fresh listener snapshot and
//! holds both process handles until SID, session, start time and path agree.
use crate::win_private_state::{OwnedHandle, process_sid};
use std::io::{self, BufRead, Write};
use windows_sys::Win32::{
    Foundation::{ERROR_INSUFFICIENT_BUFFER, FILETIME},
    NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    },
    System::{
        RemoteDesktop::ProcessIdToSessionId,
        Threading::{
            GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            QueryFullProcessImageNameW,
        },
    },
};

fn listeners(executor: (u32, u16), proxy: (u32, u16)) -> Option<()> {
    // The IPv4 owner-PID table consists of a DWORD count and DWORD-aligned rows.
    let mut size = 4096u32;
    for _ in 0..4 {
        let mut buf = vec![0u32; (size as usize).div_ceil(4)];
        let status = unsafe {
            GetExtendedTcpTable(
                buf.as_mut_ptr().cast(),
                &mut size,
                0,
                2,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if status == ERROR_INSUFFICIENT_BUFFER && (4..=4 * 1024 * 1024).contains(&size) {
            continue;
        }
        let count = buf[0] as usize;
        if status != 0 || count > (buf.len() - 1) * 4 / size_of::<MIB_TCPROW_OWNER_PID>() {
            return None;
        }
        let rows = unsafe {
            std::slice::from_raw_parts(buf.as_ptr().add(1).cast::<MIB_TCPROW_OWNER_PID>(), count)
        };
        for (pid, port) in [executor, proxy] {
            let mut seen = false;
            for row in rows {
                if row.dwState == 2
                    && row.dwLocalAddr == u32::from_ne_bytes([127, 0, 0, 1])
                    && u16::from_be(row.dwLocalPort as u16) == port
                {
                    if row.dwOwningPid != pid {
                        return None;
                    }
                    seen = true;
                }
            }
            if !seen {
                return None;
            }
        }
        return Some(());
    }
    None
}

fn owner(pid: u32) -> Option<(OwnedHandle, String, u32)> {
    let handle = OwnedHandle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
    let mut session = 0;
    if handle.0.is_null() || unsafe { ProcessIdToSessionId(pid, &mut session) } == 0 {
        return None;
    }
    let sid = process_sid(&handle)?;
    Some((handle, sid, session))
}

fn identity(handle: &OwnedHandle) -> Option<(String, u64)> {
    let mut path = vec![0u16; 32768];
    let mut status = 0;
    let mut len = path.len() as u32;
    let [mut start, mut exit, mut kernel, mut user] = [FILETIME::default(); 4];
    unsafe {
        if QueryFullProcessImageNameW(handle.0, 0, path.as_mut_ptr(), &mut len) == 0
            || GetProcessTimes(handle.0, &mut start, &mut exit, &mut kernel, &mut user) == 0
            || GetExitCodeProcess(handle.0, &mut status) == 0
            || status != 259
        // STILL_ACTIVE
        {
            return None;
        }
    }
    let ticks = (u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime);
    Some((
        String::from_utf16(&path[..len as usize]).ok()?,
        (ticks / 10_000).checked_sub(11644473600000)?,
    ))
}

fn verify(executor: (u32, u16), proxy: (u32, u16)) -> Option<serde_json::Value> {
    let (_, sid, session) = owner(std::process::id())?;
    let (exec, esid, esession) = owner(executor.0)?;
    let (bridge, psid, psession) = owner(proxy.0)?;
    if esid != sid || psid != sid || esession != session || psession != session {
        return None;
    }
    listeners(executor, proxy)?;
    let (executor_path, executor_start) = identity(&exec)?;
    let (proxy_path, proxy_start) = identity(&bridge)?;
    Some(serde_json::json!({
        "executorPid": executor.0, "executorPath": executor_path, "executorStartedAtUnixMs": executor_start,
        "proxyPid": proxy.0, "proxyPath": proxy_path, "proxyStartedAtUnixMs": proxy_start,
        "userSid": sid, "sameUser": true, "sameSession": true
    }))
}

pub fn serve(args: &[String]) -> i32 {
    let (Ok(exec), Ok(ep), Ok(proxy), Ok(pp)) = (
        args[0].parse::<u32>(),
        args[1].parse::<u16>(),
        args[2].parse::<u32>(),
        args[3].parse::<u16>(),
    ) else {
        return 1;
    };
    if exec <= 1 || proxy <= 1 || ep < 1024 || pp < 1024 {
        return 1;
    }
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let Ok(line) = line else { return 1 };
        let Ok(id) = line.parse::<u32>() else {
            return 1;
        };
        let Some(result) = verify((exec, ep), (proxy, pp)) else {
            return 1;
        };
        if writeln!(out, "{id}\t{result}")
            .and_then(|_| out.flush())
            .is_err()
        {
            return 1;
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{net::TcpListener, time::Instant};

    #[test]
    fn live_loopback_owners_are_rechecked_on_each_request() {
        let first = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let second = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let pid = std::process::id();
        let executor = (pid, first.local_addr().unwrap().port());
        let proxy = (pid, second.local_addr().unwrap().port());
        let expected = verify(executor, proxy).unwrap();
        assert_eq!(expected["executorPid"], pid);
        assert_eq!(
            expected["proxyStartedAtUnixMs"],
            expected["executorStartedAtUnixMs"]
        );
        assert!(listeners(executor, (pid.wrapping_add(1), proxy.1)).is_none());
        let mut samples = Vec::new();
        for _ in 0..100 {
            let started = Instant::now();
            let current = verify(executor, proxy).unwrap();
            samples.push(started.elapsed());
            assert_eq!(current, expected);
        }
        samples.sort_unstable();
        eprintln!(
            "warm Win32 ownership checks p50={:?} p95={:?}",
            samples[49], samples[94]
        );
        drop(second);
        assert!(verify(executor, proxy).is_none());
    }
}
