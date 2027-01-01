//! Windows native mDNS service advertisement via Win32 DnsServiceRegister / DnsServiceDeRegister.
//! Delegates multicast DNS response handling directly to Windows's own dnscache service,
//! avoiding UDP 5353 port contention and per-binary firewall blocks.

use serde::Deserialize;
use std::collections::HashSet;
use std::ffi::c_void;
use std::io::{self, BufRead, Write};
use std::net::Ipv4Addr;
use std::ptr;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use windows_sys::Win32::Foundation::{DNS_REQUEST_PENDING, ERROR_INSUFFICIENT_BUFFER};
use windows_sys::Win32::NetworkManagement::Dns::{
    DNS_QUERY_REQUEST_VERSION1, DNS_SERVICE_CANCEL, DNS_SERVICE_INSTANCE,
    DNS_SERVICE_REGISTER_REQUEST, DnsServiceConstructInstance, DnsServiceDeRegister,
    DnsServiceFreeInstance, DnsServiceRegister, DnsServiceRegisterCancel,
};
use windows_sys::Win32::NetworkManagement::IpHelper::{GetIpAddrTable, MIB_IPADDRROW_XP, MIB_IPADDRTABLE};
use windows_sys::Win32::System::SystemInformation::{
    ComputerNameDnsHostname, GetComputerNameExW,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MdnsRegisterInput {
    instance_name: String,
    host_id: String,
    port: u16,
    #[serde(default)]
    addresses: Vec<String>,
}

#[derive(Default)]
struct CallbackState {
    done: bool,
    status: u32,
}

type SharedCallback = Arc<(Mutex<CallbackState>, Condvar)>;

unsafe extern "system" fn register_complete(
    status: u32,
    p_query_context: *const c_void,
    p_instance: *const DNS_SERVICE_INSTANCE,
) {
    if !p_instance.is_null() {
        unsafe { DnsServiceFreeInstance(p_instance) };
    }
    if p_query_context.is_null() {
        return;
    }
    // Reclaim the single Arc clone transferred for this async Win32 call.
    let state = unsafe { Arc::from_raw(p_query_context as *const SharedCallback) };
    let (lock, cvar) = &**state;
    if let Ok(mut guard) = lock.lock() {
        guard.done = true;
        guard.status = status;
        cvar.notify_all();
    }
}

fn to_wide_null(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn local_mdns_hostname() -> String {
    let mut size: u32 = 0;
    unsafe {
        GetComputerNameExW(ComputerNameDnsHostname, ptr::null_mut(), &mut size);
    }
    if size > 1 && size <= 512 {
        let mut buf = vec![0u16; size as usize];
        let ok = unsafe { GetComputerNameExW(ComputerNameDnsHostname, buf.as_mut_ptr(), &mut size) };
        if ok != 0 && size > 0 {
            let host = String::from_utf16_lossy(&buf[..size as usize]);
            let trimmed = host.trim_end_matches('\0').trim().trim_end_matches('.');
            if !trimmed.is_empty() {
                return if trimmed.to_ascii_lowercase().ends_with(".local") {
                    trimmed.to_owned()
                } else {
                    format!("{trimmed}.local")
                };
            }
        }
    }
    "localhost.local".to_owned()
}

fn resolve_ipv4_interface_targets(addresses: &[String]) -> Result<Vec<u32>, &'static str> {
    let requested_v4: Vec<u32> = addresses
        .iter()
        .filter_map(|addr| addr.trim().parse::<Ipv4Addr>().ok())
        .map(|ip| u32::from_ne_bytes(ip.octets()))
        .collect();
    if requested_v4.is_empty() {
        // Backwards-compatible default when caller only supplies name/hostId/port without addresses,
        // or only scoped IPv6 addresses.
        return Ok(vec![0]);
    }

    let mut table_bytes: u32 = 0;
    let first = unsafe { GetIpAddrTable(ptr::null_mut(), &mut table_bytes, 0) };
    if (first != 0 && first != ERROR_INSUFFICIENT_BUFFER) || table_bytes < std::mem::size_of::<u32>() as u32 {
        return Err("MDNS_PUBLICATION_FAILED");
    }
    let word_count = (table_bytes as usize).div_ceil(std::mem::size_of::<u32>());
    let mut buffer = vec![0u32; word_count];
    let second = unsafe { GetIpAddrTable(buffer.as_mut_ptr() as *mut MIB_IPADDRTABLE, &mut table_bytes, 0) };
    if second != 0 {
        return Err("MDNS_PUBLICATION_FAILED");
    }

    let table_ptr = buffer.as_ptr() as *const MIB_IPADDRTABLE;
    let num_entries = unsafe { ptr::addr_of!((*table_ptr).dwNumEntries).read_unaligned() } as usize;
    let max_rows = ((buffer.len() * std::mem::size_of::<u32>())
        .saturating_sub(std::mem::offset_of!(MIB_IPADDRTABLE, table)))
        / std::mem::size_of::<MIB_IPADDRROW_XP>();
    let row_count = num_entries.min(max_rows);
    let rows_ptr = unsafe { ptr::addr_of!((*table_ptr).table) as *const MIB_IPADDRROW_XP };
    let rows = unsafe { std::slice::from_raw_parts(rows_ptr, row_count) };

    let mut targets = Vec::new();
    let mut seen_interfaces = HashSet::new();
    for target_ip in requested_v4 {
        for row in rows {
            if row.dwAddr == target_ip && row.dwIndex != 0 && seen_interfaces.insert(row.dwIndex) {
                targets.push(row.dwIndex);
            }
        }
    }
    if targets.is_empty() {
        return Err("MDNS_PUBLICATION_FAILED");
    }
    Ok(targets)
}

fn emit_json_line(payload: &str) {
    let mut out = io::stdout().lock();
    let _ = writeln!(out, "{payload}");
    let _ = out.flush();
}

fn emit_phase(phase: &str, instance_name: &str, code: Option<&str>) {
    let escaped_instance = serde_json::to_string(instance_name).unwrap_or_else(|_| "\"\"".to_owned());
    match code {
        Some(err_code) => {
            let escaped_code =
                serde_json::to_string(err_code).unwrap_or_else(|_| "\"MDNS_PUBLICATION_FAILED\"".to_owned());
            emit_json_line(&format!(
                r#"{{"phase":"{phase}","instanceName":{escaped_instance},"code":{escaped_code}}}"#
            ));
        }
        None => {
            emit_json_line(&format!(
                r#"{{"phase":"{phase}","instanceName":{escaped_instance}}}"#
            ));
        }
    }
}

struct RegisteredBinding {
    interface_index: u32,
    instance: *mut DNS_SERVICE_INSTANCE,
}

fn wait_for_callback(state: &SharedCallback, timeout: Duration) -> (bool, u32) {
    let (lock, cvar) = &**state;
    let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let (guard, timeout_res) = cvar
        .wait_timeout_while(guard, timeout, |s| !s.done)
        .unwrap_or_else(|e| e.into_inner());
    if timeout_res.timed_out() && !guard.done {
        (false, 0)
    } else {
        (true, guard.status)
    }
}

fn deregister_bindings(bindings: Vec<RegisteredBinding>) {
    for binding in bindings {
        let dereg_state: SharedCallback = Arc::new((Mutex::new(CallbackState::default()), Condvar::new()));
        let dereg_ctx_ptr = Arc::into_raw(Arc::new(Arc::clone(&dereg_state))) as *mut c_void;
        let dereg_req = Box::into_raw(Box::new(DNS_SERVICE_REGISTER_REQUEST {
            Version: DNS_QUERY_REQUEST_VERSION1,
            InterfaceIndex: binding.interface_index,
            pServiceInstance: binding.instance,
            pRegisterCompletionCallback: Some(register_complete),
            pQueryContext: dereg_ctx_ptr,
            hCredentials: ptr::null_mut(),
            unicastEnabled: 0,
        }));
        let dereg_status = unsafe { DnsServiceDeRegister(dereg_req, ptr::null_mut()) };
        if dereg_status != DNS_REQUEST_PENDING as u32 {
            // Reclaim callback context and request synchronously when no async callback was scheduled.
            unsafe {
                drop(Arc::from_raw(dereg_ctx_ptr as *const SharedCallback));
                drop(Box::from_raw(dereg_req));
                DnsServiceFreeInstance(binding.instance);
            }
            continue;
        }
        let (done, _) = wait_for_callback(&dereg_state, Duration::from_secs(2));
        if done {
            unsafe {
                drop(Box::from_raw(dereg_req));
                DnsServiceFreeInstance(binding.instance);
            }
        }
        // If dnscache callback did not finish within 2s, skip freeing binding.instance / dereg_req;
        // the helper process exits immediately and OS tears down its address space without UAF.
    }
}

pub fn run_register() -> i32 {
    let stdin = io::stdin();
    let mut lines = stdin.lock().lines();
    let first_line = match lines.next() {
        Some(Ok(line)) => line,
        _ => return 2,
    };
    let input: MdnsRegisterInput = match serde_json::from_str(&first_line) {
        Ok(value) => value,
        Err(_) => return 2,
    };
    if input.instance_name.is_empty()
        || input.instance_name.len() > 63
        || input.instance_name.contains('\0')
        || input.host_id.is_empty()
        || input.host_id.len() > 128
        || input.host_id.contains('\0')
        || input.port == 0
        || input.addresses.iter().any(|addr| addr.contains('\0'))
    {
        return 2;
    }

    let targets = match resolve_ipv4_interface_targets(&input.addresses) {
        Ok(list) => list,
        Err(code) => {
            emit_phase("failed", &input.instance_name, Some(code));
            return 1;
        }
    };

    let sanitized_label = input.instance_name.replace('.', "-");
    let service_name_w = to_wide_null(&format!("{sanitized_label}._codex-host._tcp.local"));
    let host_name_w = to_wide_null(&local_mdns_hostname());
    let key_host_w = to_wide_null("hostId");
    let key_ver_w = to_wide_null("version");
    let key_port_w = to_wide_null("port");
    let val_host_w = to_wide_null(&input.host_id);
    let val_ver_w = to_wide_null("1");
    let val_port_w = to_wide_null(&input.port.to_string());

    let keys = [key_host_w.as_ptr(), key_ver_w.as_ptr(), key_port_w.as_ptr()];
    let values = [val_host_w.as_ptr(), val_ver_w.as_ptr(), val_port_w.as_ptr()];

    emit_phase("probing", &input.instance_name, None);

    let mut active_bindings = Vec::with_capacity(targets.len());
    let mut last_failure_code: &'static str = "MDNS_PUBLICATION_FAILED";

    for interface_index in targets {
        // Leave pIp4 NULL so dnscache manages A/AAAA records for the local interface automatically;
        // InterfaceIndex constrains advertisement to the selected LAN adapter(s).
        let instance = unsafe {
            DnsServiceConstructInstance(
                service_name_w.as_ptr(),
                host_name_w.as_ptr(),
                ptr::null(),
                ptr::null(),
                input.port,
                0,
                0,
                keys.len() as u32,
                keys.as_ptr(),
                values.as_ptr(),
            )
        };
        if instance.is_null() {
            last_failure_code = "MDNS_PUBLICATION_FAILED";
            continue;
        }

        let callback_state: SharedCallback = Arc::new((Mutex::new(CallbackState::default()), Condvar::new()));
        let ctx_ptr = Arc::into_raw(Arc::new(Arc::clone(&callback_state))) as *mut c_void;
        let reg_req = Box::into_raw(Box::new(DNS_SERVICE_REGISTER_REQUEST {
            Version: DNS_QUERY_REQUEST_VERSION1,
            InterfaceIndex: interface_index,
            pServiceInstance: instance,
            pRegisterCompletionCallback: Some(register_complete),
            pQueryContext: ctx_ptr,
            hCredentials: ptr::null_mut(),
            unicastEnabled: 0,
        }));
        let cancel_ptr = Box::into_raw(Box::new(DNS_SERVICE_CANCEL::default()));

        let reg_status = unsafe { DnsServiceRegister(reg_req, cancel_ptr) };
        if reg_status != DNS_REQUEST_PENDING as u32 {
            unsafe {
                drop(Arc::from_raw(ctx_ptr as *const SharedCallback));
                drop(Box::from_raw(cancel_ptr));
                drop(Box::from_raw(reg_req));
                DnsServiceFreeInstance(instance);
            }
            last_failure_code = "MDNS_PUBLICATION_FAILED";
            continue;
        }

        let (done, status) = wait_for_callback(&callback_state, Duration::from_secs(10));
        if !done {
            let cancel_status = unsafe { DnsServiceRegisterCancel(cancel_ptr) };
            let cancel_done = if cancel_status == DNS_REQUEST_PENDING as u32 || cancel_status == 0 {
                wait_for_callback(&callback_state, Duration::from_secs(2)).0
            } else {
                false
            };
            if cancel_done {
                unsafe {
                    drop(Box::from_raw(cancel_ptr));
                    drop(Box::from_raw(reg_req));
                    DnsServiceFreeInstance(instance);
                }
            }
            // If cancel_done is false, leave boxed structs & instance untouched until process exit.
            last_failure_code = "MDNS_ANNOUNCEMENT_TIMEOUT";
            continue;
        }

        unsafe {
            drop(Box::from_raw(cancel_ptr));
            drop(Box::from_raw(reg_req));
        }
        if status != 0 {
            unsafe { DnsServiceFreeInstance(instance) };
            last_failure_code = "MDNS_PUBLICATION_FAILED";
            continue;
        }
        active_bindings.push(RegisteredBinding {
            interface_index,
            instance,
        });
    }

    if active_bindings.is_empty() {
        emit_phase("failed", &input.instance_name, Some(last_failure_code));
        return 1;
    }

    emit_phase("announced-local", &input.instance_name, None);

    // Stay registered until the parent host-agent writes {"kind":"close"} or closes stdin.
    for line in lines {
        match line {
            Ok(text) => {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                    if val.get("kind").and_then(|v| v.as_str()) == Some("close") {
                        break;
                    }
                }
            }
            Err(_) => break,
        }
    }

    deregister_bindings(active_bindings);
    0
}
