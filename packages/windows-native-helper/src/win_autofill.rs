//! Windows native autofill & concealed clipboard helper for Agent Hub Password Vault.
//! Uses GetForegroundWindow + QueryFullProcessImageNameW + GetWindowTextW + TokenIntegrityLevel
//! (UIPI guard) + SendInput(KEYEVENTF_UNICODE) + concealed clipboard flags.
//! All secret inputs are read strictly from stdin JSON (never command-line arguments).
#![allow(unsafe_op_in_unsafe_fn)]

use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::io::Read;
use std::os::windows::ffi::OsStringExt;
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{CloseHandle, GlobalFree, HANDLE, HWND};
use windows_sys::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardSequenceNumber, OpenClipboard,
    RegisterClipboardFormatW, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
    KEYEVENTF_UNICODE, VK_CONTROL, VK_LWIN, VK_MENU, VK_RETURN, VK_RWIN, VK_SHIFT, VK_TAB,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
    SetForegroundWindow,
};

const CF_UNICODETEXT_ID: u32 = 13;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct InspectFrontmostOutput {
    ok: bool,
    platform: &'static str,
    hwnd: String,
    pid: u32,
    app_identifier: String,
    app_name: String,
    exe_path: String,
    window_title: String,
    elevated_blocked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<&'static str>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StepInput {
    kind: String,
    value: Option<String>,
    key: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TypeSequenceInput {
    expected_hwnd: String,
    expected_pid: u32,
    steps: Vec<StepInput>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TypeSequenceOutput {
    ok: bool,
    completed_steps: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<&'static str>,
}

#[derive(Debug, Deserialize)]
struct CopyConcealedInput {
    text: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClearClipboardInput {
    expected_sequence_number: u32,
}

fn read_stdin_string() -> Result<String, String> {
    let mut buf = String::new();
    std::io::stdin()
        .read_to_string(&mut buf)
        .map_err(|e| format!("STDIN_READ_ERROR: {e}"))?;
    Ok(buf)
}

unsafe fn query_token_integrity_rid(process_handle: HANDLE) -> Option<u32> {
    let mut token: HANDLE = std::ptr::null_mut();
    if OpenProcessToken(process_handle, TOKEN_QUERY, &mut token) == 0 {
        return None;
    }
    let mut needed: u32 = 0;
    let _ = GetTokenInformation(token, TokenIntegrityLevel, std::ptr::null_mut(), 0, &mut needed);
    if needed == 0 {
        CloseHandle(token);
        return None;
    }
    let mut buffer = vec![0u8; needed as usize];
    let ok = GetTokenInformation(
        token,
        TokenIntegrityLevel,
        buffer.as_mut_ptr().cast(),
        needed,
        &mut needed,
    );
    CloseHandle(token);
    if ok == 0 {
        return None;
    }
    let label = &*(buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>());
    let sid = label.Label.Sid;
    if sid.is_null() {
        return None;
    }
    let count_ptr = GetSidSubAuthorityCount(sid);
    if count_ptr.is_null() || *count_ptr == 0 {
        return None;
    }
    let sub_auth_ptr = GetSidSubAuthority(sid, (*count_ptr as u32) - 1);
    if sub_auth_ptr.is_null() {
        return None;
    }
    Some(*sub_auth_ptr)
}

unsafe fn is_target_elevated_above_self(target_pid: u32) -> bool {
    let self_rid = query_token_integrity_rid(GetCurrentProcess()).unwrap_or(0x2000);
    let proc_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, target_pid);
    if proc_handle.is_null() {
        // Unable to open process token with limited query often indicates higher privilege/protected process
        return true;
    }
    let target_rid = query_token_integrity_rid(proc_handle);
    CloseHandle(proc_handle);
    match target_rid {
        Some(rid) => rid > self_rid,
        None => true,
    }
}

unsafe fn query_process_exe_path(pid: u32) -> String {
    let proc_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if proc_handle.is_null() {
        return String::new();
    }
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = QueryFullProcessImageNameW(proc_handle, 0, buf.as_mut_ptr(), &mut len);
    CloseHandle(proc_handle);
    if ok == 0 || len == 0 {
        return String::new();
    }
    OsString::from_wide(&buf[..len as usize])
        .to_string_lossy()
        .into_owned()
}

unsafe fn query_window_title(hwnd: HWND) -> String {
    let len = GetWindowTextLengthW(hwnd);
    if len <= 0 {
        return String::new();
    }
    let mut buf = vec![0u16; (len as usize) + 1];
    let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
    if copied <= 0 {
        return String::new();
    }
    OsString::from_wide(&buf[..copied as usize])
        .to_string_lossy()
        .into_owned()
}

pub fn inspect_frontmost() -> i32 {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            let out = InspectFrontmostOutput {
                ok: false,
                platform: "win32",
                hwnd: String::new(),
                pid: 0,
                app_identifier: String::new(),
                app_name: String::new(),
                exe_path: String::new(),
                window_title: String::new(),
                elevated_blocked: false,
                error_code: Some("NO_FOREGROUND_WINDOW"),
            };
            println!("{}", serde_json::to_string(&out).unwrap_or_default());
            return 0;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let exe_path = query_process_exe_path(pid);
        let exe_name = Path::new(&exe_path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let app_name = exe_name
            .strip_suffix(".exe")
            .or_else(|| exe_name.strip_suffix(".EXE"))
            .unwrap_or(&exe_name)
            .to_owned();
        let window_title = query_window_title(hwnd);
        let elevated_blocked = is_target_elevated_above_self(pid);
        let out = InspectFrontmostOutput {
            ok: true,
            platform: "win32",
            hwnd: format!("{}", hwnd as usize),
            pid,
            app_identifier: exe_name,
            app_name,
            exe_path,
            window_title,
            elevated_blocked,
            error_code: None,
        };
        println!("{}", serde_json::to_string(&out).unwrap_or_default());
        0
    }
}

unsafe fn has_active_modifiers() -> bool {
    let keys = [VK_CONTROL, VK_SHIFT, VK_MENU, VK_LWIN, VK_RWIN];
    for vk in keys {
        if (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0 {
            return true;
        }
    }
    false
}

unsafe fn send_unicode_text(text: &str) -> bool {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.is_empty() {
        return true;
    }
    for unit in units {
        let inputs = [
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: 0,
                        wScan: unit,
                        dwFlags: KEYEVENTF_UNICODE,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            },
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: 0,
                        wScan: unit,
                        dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            },
        ];
        let sent = SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            std::mem::size_of::<INPUT>() as i32,
        );
        if sent != inputs.len() as u32 {
            return false;
        }
        thread::sleep(Duration::from_millis(4));
    }
    true
}

unsafe fn send_virtual_key(vk: u16) -> bool {
    let inputs = [
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: 0,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        },
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: KEYEVENTF_KEYUP,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        },
    ];
    let sent = SendInput(
        inputs.len() as u32,
        inputs.as_ptr(),
        std::mem::size_of::<INPUT>() as i32,
    );
    thread::sleep(Duration::from_millis(35));
    sent == inputs.len() as u32
}

pub fn type_sequence() -> i32 {
    let raw = match read_stdin_string() {
        Ok(s) => s,
        Err(_) => {
            println!(
                "{}",
                serde_json::to_string(&TypeSequenceOutput {
                    ok: false,
                    completed_steps: 0,
                    error_code: Some("INVALID_INPUT"),
                    message: Some("Failed to read stdin"),
                })
                .unwrap_or_default()
            );
            return 0;
        }
    };
    let input: TypeSequenceInput = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => {
            println!(
                "{}",
                serde_json::to_string(&TypeSequenceOutput {
                    ok: false,
                    completed_steps: 0,
                    error_code: Some("INVALID_INPUT"),
                    message: Some("Invalid JSON payload"),
                })
                .unwrap_or_default()
            );
            return 0;
        }
    };
    let expected_hwnd_val: usize = match input.expected_hwnd.parse() {
        Ok(v) if v != 0 => v,
        _ => {
            println!(
                "{}",
                serde_json::to_string(&TypeSequenceOutput {
                    ok: false,
                    completed_steps: 0,
                    error_code: Some("INVALID_HWND"),
                    message: Some("Invalid target window handle"),
                })
                .unwrap_or_default()
            );
            return 0;
        }
    };
    let expected_hwnd: HWND = expected_hwnd_val as HWND;

    unsafe {
        if is_target_elevated_above_self(input.expected_pid) {
            println!(
                "{}",
                serde_json::to_string(&TypeSequenceOutput {
                    ok: false,
                    completed_steps: 0,
                    error_code: Some("UIPI_ELEVATED_WINDOW"),
                    message: Some("目标窗口以管理员权限运行（UIPI 隔离），已中止自动键入，请改用安全复制"),
                })
                .unwrap_or_default()
            );
            return 0;
        }

        let _ = SetForegroundWindow(expected_hwnd);
        let deadline = Instant::now() + Duration::from_millis(750);
        let mut target_focused = false;
        let mut modifiers_released = false;
        while Instant::now() < deadline {
            let fg = GetForegroundWindow();
            let mut fg_pid: u32 = 0;
            if !fg.is_null() {
                GetWindowThreadProcessId(fg, &mut fg_pid);
            }
            target_focused = fg == expected_hwnd && fg_pid == input.expected_pid;
            modifiers_released = !has_active_modifiers();
            if target_focused && modifiers_released {
                thread::sleep(Duration::from_millis(40));
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }

        if !target_focused {
            println!(
                "{}",
                serde_json::to_string(&TypeSequenceOutput {
                    ok: false,
                    completed_steps: 0,
                    error_code: Some("TARGET_CHANGED"),
                    message: Some("目标应用窗口未恢复焦点或已切换，已安全取消自动回填"),
                })
                .unwrap_or_default()
            );
            return 0;
        }
        if !modifiers_released {
            println!(
                "{}",
                serde_json::to_string(&TypeSequenceOutput {
                    ok: false,
                    completed_steps: 0,
                    error_code: Some("MODIFIERS_STUCK"),
                    message: Some("快捷键修饰键尚未松开，已安全取消自动回填"),
                })
                .unwrap_or_default()
            );
            return 0;
        }

        let mut completed = 0usize;
        for step in &input.steps {
            let fg = GetForegroundWindow();
            let mut fg_pid: u32 = 0;
            if !fg.is_null() {
                GetWindowThreadProcessId(fg, &mut fg_pid);
            }
            if fg != expected_hwnd || fg_pid != input.expected_pid {
                println!(
                    "{}",
                    serde_json::to_string(&TypeSequenceOutput {
                        ok: false,
                        completed_steps: completed,
                        error_code: Some("TARGET_CHANGED_MID_TYPE"),
                        message: Some("回填过程中前景窗口变化，已立即中止"),
                    })
                    .unwrap_or_default()
                );
                return 0;
            }

            if step.kind == "text" {
                let text = step.value.as_deref().unwrap_or("");
                if !send_unicode_text(text) {
                    println!(
                        "{}",
                        serde_json::to_string(&TypeSequenceOutput {
                            ok: false,
                            completed_steps: completed,
                            error_code: Some("SEND_INPUT_FAILED"),
                            message: Some("Windows SendInput 调用失败"),
                        })
                        .unwrap_or_default()
                    );
                    return 0;
                }
                completed += 1;
            } else if step.kind == "key" {
                let vk = match step.key.as_deref() {
                    Some("tab") => VK_TAB,
                    Some("enter") => VK_RETURN,
                    _ => {
                        println!(
                            "{}",
                            serde_json::to_string(&TypeSequenceOutput {
                                ok: false,
                                completed_steps: completed,
                                error_code: Some("UNSUPPORTED_KEY"),
                                message: Some("不支持的按键步骤"),
                            })
                            .unwrap_or_default()
                        );
                        return 0;
                    }
                };
                if !send_virtual_key(vk) {
                    println!(
                        "{}",
                        serde_json::to_string(&TypeSequenceOutput {
                            ok: false,
                            completed_steps: completed,
                            error_code: Some("SEND_INPUT_FAILED"),
                            message: Some("Windows SendInput 按键发送失败"),
                        })
                        .unwrap_or_default()
                    );
                    return 0;
                }
                completed += 1;
            }
        }

        println!(
            "{}",
            serde_json::to_string(&TypeSequenceOutput {
                ok: true,
                completed_steps: completed,
                error_code: None,
                message: None,
            })
            .unwrap_or_default()
        );
        0
    }
}

unsafe fn set_global_clipboard_bytes(format: u32, bytes: &[u8]) -> bool {
    let hmem = GlobalAlloc(GMEM_MOVEABLE, bytes.len());
    if hmem.is_null() {
        return false;
    }
    let ptr = GlobalLock(hmem);
    if ptr.is_null() {
        GlobalFree(hmem);
        return false;
    }
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast::<u8>(), bytes.len());
    GlobalUnlock(hmem);
    if SetClipboardData(format, hmem).is_null() {
        GlobalFree(hmem);
        return false;
    }
    true
}

fn wide_null(s: &str) -> Vec<u16> {
    let mut v: Vec<u16> = s.encode_utf16().collect();
    v.push(0);
    v
}

pub fn copy_concealed() -> i32 {
    let raw = match read_stdin_string() {
        Ok(s) => s,
        Err(_) => {
            println!(r#"{{"ok":false,"errorCode":"INVALID_INPUT"}}"#);
            return 0;
        }
    };
    let input: CopyConcealedInput = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => {
            println!(r#"{{"ok":false,"errorCode":"INVALID_INPUT"}}"#);
            return 0;
        }
    };

    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            println!(r#"{{"ok":false,"errorCode":"CLIPBOARD_OPEN_FAILED"}}"#);
            return 0;
        }
        let _ = EmptyClipboard();

        let utf16 = wide_null(&input.text);
        let text_bytes =
            std::slice::from_raw_parts(utf16.as_ptr().cast::<u8>(), utf16.len() * 2);
        let ok = set_global_clipboard_bytes(CF_UNICODETEXT_ID, text_bytes);

        let excl_name = wide_null("ExcludeClipboardContentFromMonitorProcessing");
        let excl_fmt = RegisterClipboardFormatW(excl_name.as_ptr());
        if excl_fmt != 0 {
            let zero: [u8; 4] = 0u32.to_le_bytes();
            let _ = set_global_clipboard_bytes(excl_fmt, &zero);
        }

        let hist_name = wide_null("CanIncludeInClipboardHistory");
        let hist_fmt = RegisterClipboardFormatW(hist_name.as_ptr());
        if hist_fmt != 0 {
            let zero: [u8; 4] = 0u32.to_le_bytes();
            let _ = set_global_clipboard_bytes(hist_fmt, &zero);
        }

        CloseClipboard();
        let seq = GetClipboardSequenceNumber();
        println!(r#"{{"ok":{},"sequenceNumber":{}}}"#, ok, seq);
        0
    }
}

pub fn clear_clipboard_if_match() -> i32 {
    let raw = match read_stdin_string() {
        Ok(s) => s,
        Err(_) => {
            println!(r#"{{"ok":false,"errorCode":"INVALID_INPUT"}}"#);
            return 0;
        }
    };
    let input: ClearClipboardInput = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => {
            println!(r#"{{"ok":false,"errorCode":"INVALID_INPUT"}}"#);
            return 0;
        }
    };

    unsafe {
        let current = GetClipboardSequenceNumber();
        if current != input.expected_sequence_number {
            println!(r#"{{"ok":true,"cleared":false,"currentSequenceNumber":{}}}"#, current);
            return 0;
        }
        if OpenClipboard(std::ptr::null_mut()) != 0 {
            let _ = EmptyClipboard();
            CloseClipboard();
            let after = GetClipboardSequenceNumber();
            println!(r#"{{"ok":true,"cleared":true,"currentSequenceNumber":{}}}"#, after);
        } else {
            println!(r#"{{"ok":false,"cleared":false,"currentSequenceNumber":{}}}"#, current);
        }
        0
    }
}
