//! Native Win32 private-state ACL & handle-lease implementation.
//! Replaces runtime-compiled C# `private-state.exe` and `private-state.ps1`.
//! Zero PowerShell, zero csc.exe, zero temporary unsigned DLLs.

use crate::{
    MAX_FRAME_CHARACTERS, parse_private_state_frame,
};
use std::{
    collections::HashMap,
    ffi::OsStr,
    io::{self, BufReader, Read, Write},
    os::windows::ffi::OsStrExt,
    ptr::{null, null_mut},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS, ERROR_FILE_NOT_FOUND,
        ERROR_PATH_NOT_FOUND, GetLastError, HANDLE, INVALID_HANDLE_VALUE, LocalFree,
    },
    Security::{
        ACCESS_ALLOWED_ACE,
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            GetSecurityInfo, SE_FILE_OBJECT, SetSecurityInfo,
        },
        DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetSecurityDescriptorControl,
        GetSecurityDescriptorDacl, GetTokenInformation, OWNER_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSID, SE_DACL_PROTECTED, SECURITY_ATTRIBUTES,
        TOKEN_QUERY, TOKEN_USER, TokenUser,
    },
    Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CREATE_NEW, CreateDirectoryW, CreateFileW,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_READ_ATTRIBUTES,
        FILE_READ_DATA, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileAttributesW, GetFileInformationByHandle,
        GetFullPathNameW, INVALID_FILE_ATTRIBUTES, OPEN_EXISTING, READ_CONTROL, WRITE_DAC,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

mod manager_state;

const SYSTEM_SID: &str = "S-1-5-18";
const ADMINISTRATORS_SID: &str = "S-1-5-32-544";
const ACE_TYPE_ACCESS_ALLOWED: u8 = 0;
const OBJECT_INHERIT_ACE_FLAG: u8 = 0x01;
const CONTAINER_INHERIT_ACE_FLAG: u8 = 0x02;
const INHERIT_ONLY_ACE_FLAG: u8 = 0x08;
const INHERITED_ACE_FLAG: u8 = 0x10;
const USER_PROTECT_PRECHECK_MASK: u32 = READ_CONTROL | WRITE_DAC;

static LEASE_COUNTER: AtomicU64 = AtomicU64::new(1);

pub(crate) struct OwnedHandle(pub(crate) HANDLE);
unsafe impl Send for OwnedHandle {}
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe { CloseHandle(self.0) };
        }
    }
}

struct OwnedSd(*mut core::ffi::c_void);
impl Drop for OwnedSd {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

#[derive(Debug)]
pub struct PrivateStateError {
    pub native_type: &'static str,
    pub step: Option<&'static str>,
}

impl PrivateStateError {
    fn new(native_type: &'static str) -> Self {
        Self {
            native_type,
            step: None,
        }
    }

    fn with_step(native_type: &'static str, step: &'static str) -> Self {
        Self {
            native_type,
            step: Some(step),
        }
    }

    pub fn format_wire(&self) -> String {
        match self.step {
            Some(step) => format!("UNSAFE_WINDOWS_PRIVATE_STATE:{}:{step}", self.native_type),
            None => format!("UNSAFE_WINDOWS_PRIVATE_STATE:{}", self.native_type),
        }
    }
}

fn wide(value: &str) -> Vec<u16> {
    OsStr::new(value).encode_wide().chain(Some(0)).collect()
}

struct CurrentUser {
    _buf: Vec<usize>,
    sid: PSID,
    sid_string: String,
}

unsafe fn sid_to_string(sid: PSID) -> Result<String, PrivateStateError> {
    unsafe {
        let mut ptr = null_mut();
        if ConvertSidToStringSidW(sid, &mut ptr) == 0 || ptr.is_null() {
            return Err(PrivateStateError::new("Win32Exception"));
        }
        let mut len = 0;
        while *ptr.add(len) != 0 {
            len += 1;
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len));
        LocalFree(ptr.cast());
        Ok(s)
    }
}

unsafe fn current_user() -> Result<CurrentUser, PrivateStateError> {
    unsafe { process_user(GetCurrentProcess()) }
}

pub(crate) fn process_sid(process: &OwnedHandle) -> Option<String> {
    unsafe { process_user(process.0).ok().map(|user| user.sid_string) }
}

unsafe fn process_user(process: HANDLE) -> Result<CurrentUser, PrivateStateError> {
    unsafe {
        let mut token: HANDLE = null_mut();
        if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
            return Err(PrivateStateError::new("UnauthorizedAccessException"));
        }
        let _token_guard = OwnedHandle(token);
        let mut size = 0u32;
        GetTokenInformation(token, TokenUser, null_mut(), 0, &mut size);
        if size == 0 {
            return Err(PrivateStateError::new("UnauthorizedAccessException"));
        }
        let mut buf = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
        if GetTokenInformation(token, TokenUser, buf.as_mut_ptr().cast(), size, &mut size) == 0 {
            return Err(PrivateStateError::new("UnauthorizedAccessException"));
        }
        let sid = (*(buf.as_ptr().cast::<TOKEN_USER>())).User.Sid;
        if sid.is_null() {
            return Err(PrivateStateError::new("UnauthorizedAccessException"));
        }
        let sid_string = sid_to_string(sid)?;
        Ok(CurrentUser {
            _buf: buf,
            sid,
            sid_string,
        })
    }
}

fn normalize_extended_path(raw: &str) -> Result<String, PrivateStateError> {
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err(PrivateStateError::with_step(
            "ArgumentException",
            "normalize-path",
        ));
    }
    let stripped = if raw
        .as_bytes()
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(br"\\?\UNC\"))
    {
        format!(r"\\{}", &raw[8..])
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        let b = rest.as_bytes();
        if b.len() < 3 || !b[0].is_ascii_alphabetic() || b[1] != b':' || (b[2] != b'\\' && b[2] != b'/')
        {
            return Err(PrivateStateError::with_step(
                "ArgumentException",
                "normalize-path",
            ));
        }
        rest.to_owned()
    } else {
        raw.to_owned()
    };

    let input_w = wide(&stripped);
    let mut buf = vec![0u16; 32_768];
    let len = unsafe {
        GetFullPathNameW(
            input_w.as_ptr(),
            buf.len() as u32,
            buf.as_mut_ptr(),
            null_mut(),
        )
    };
    if len == 0 {
        return Err(PrivateStateError::with_step(
            "Win32Exception",
            "normalize-path",
        ));
    }
    if len as usize >= buf.len() {
        return Err(PrivateStateError::with_step(
            "PathTooLongException",
            "normalize-path",
        ));
    }
    let full = String::from_utf16_lossy(&buf[..len as usize]);
    if let Some(unc_tail) = full.strip_prefix(r"\\") {
        Ok(format!(r"\\?\UNC\{unc_tail}"))
    } else {
        Ok(format!(r"\\?\{full}"))
    }
}

fn parent_directory(extended: &str) -> Result<Option<String>, PrivateStateError> {
    let root = if extended
        .as_bytes()
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(br"\\?\UNC\"))
    {
        let tail = &extended[8..];
        let server_end = tail.find('\\').ok_or_else(|| PrivateStateError::new("IOException"))?;
        if server_end == 0 {
            return Err(PrivateStateError::new("IOException"));
        }
        let after_server = &tail[server_end + 1..];
        match after_server.find('\\') {
            Some(share_end) => 8 + server_end + 1 + share_end + 1,
            None => extended.len(),
        }
    } else if extended.len() >= 7
        && extended.as_bytes()[5] == b':'
        && extended.as_bytes()[6] == b'\\'
    {
        7
    } else {
        return Err(PrivateStateError::new("IOException"));
    };

    let bytes = extended.as_bytes();
    let mut end = bytes.len();
    while end > root && bytes[end - 1] == b'\\' {
        end -= 1;
    }
    if end <= root {
        return Ok(None);
    }
    let trimmed = &extended[..end];
    match trimmed.rfind('\\') {
        Some(sep) => Ok(Some(extended[..sep.max(root)].to_owned())),
        None => Ok(None),
    }
}

fn build_private_sddl(user_sid: &str, is_dir: bool) -> String {
    let flags = if is_dir { "OICI" } else { "" };
    let mut sddl = format!("O:{user_sid}D:P(A;{flags};FA;;;{user_sid})");
    if user_sid != SYSTEM_SID {
        sddl.push_str(&format!("(A;{flags};FA;;;{SYSTEM_SID})"));
    }
    if user_sid != ADMINISTRATORS_SID {
        sddl.push_str(&format!("(A;{flags};FA;;;{ADMINISTRATORS_SID})"));
    }
    sddl
}

unsafe fn sddl_to_sd(sddl: &str) -> Result<OwnedSd, PrivateStateError> {
    unsafe {
        let mut sd = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide(sddl).as_ptr(),
            1,
            &mut sd,
            null_mut(),
        ) == 0
            || sd.is_null()
        {
            return Err(PrivateStateError::new("Win32Exception"));
        }
        Ok(OwnedSd(sd))
    }
}

unsafe fn is_trusted_private_sid(
    sid: PSID,
    user: &CurrentUser,
) -> Result<bool, PrivateStateError> {
    unsafe {
        if sid.is_null() {
            return Ok(false);
        }
        if EqualSid(sid, user.sid) != 0 {
            return Ok(true);
        }
        let sid_str = sid_to_string(sid)?;
        Ok(is_trusted_private_sid_str(&sid_str, &user.sid_string))
    }
}

fn is_trusted_private_sid_str(sid: &str, user_sid: &str) -> bool {
    !sid.is_empty() && (sid == user_sid || sid == SYSTEM_SID || sid == ADMINISTRATORS_SID)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AclCheck {
    Existing,
    Protect,
    ManagerMigration,
    Protected,
}

unsafe fn check_handle_security(
    handle: HANDLE,
    user: &CurrentUser,
    check: AclCheck,
) -> Result<(), PrivateStateError> {
    unsafe {
        let mut owner: PSID = null_mut();
        let mut dacl = null_mut();
        let mut sd = null_mut();
        let code = GetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut sd,
        );
        let _sd_guard = OwnedSd(sd);
        if code != 0 || sd.is_null() {
            return Err(PrivateStateError::new("Win32Exception"));
        }
        if !is_trusted_private_sid(owner, user)? {
            return Err(PrivateStateError::with_step(
                "UnauthorizedAccessException",
                "owner-check",
            ));
        }
        let owner_is_user = EqualSid(owner, user.sid) != 0;
        let mut present = 0;
        let mut defaulted = 0;
        let mut queried_dacl = null_mut();
        if GetSecurityDescriptorDacl(sd, &mut present, &mut queried_dacl, &mut defaulted) == 0
            || present == 0
            || queried_dacl.is_null()
        {
            return Err(PrivateStateError::with_step(
                "UnauthorizedAccessException",
                "dacl-presence-check",
            ));
        }
        let (mut control, mut revision) = (0u16, 0u32);
        if GetSecurityDescriptorControl(sd, &mut control, &mut revision) == 0 {
            return Err(PrivateStateError::new("Win32Exception"));
        }
        let protected = control & SE_DACL_PROTECTED != 0;
        let ace_count = (*queried_dacl).AceCount;
        let mut has_user_access = false;
        let mut has_full_control = false;
        let mut removing_read = false;
        for index in 0..u32::from(ace_count) {
            let mut ace = null_mut();
            if GetAce(queried_dacl, index, &mut ace) == 0 || ace.is_null() {
                return Err(PrivateStateError::with_step(
                    "UnauthorizedAccessException",
                    "dacl-ace-type-check",
                ));
            }
            let allowed = &*(ace.cast::<ACCESS_ALLOWED_ACE>());
            if allowed.Header.AceType != ACE_TYPE_ACCESS_ALLOWED {
                return Err(PrivateStateError::with_step(
                    "UnauthorizedAccessException",
                    "dacl-ace-type-check",
                ));
            }
            let ace_sid: PSID = (&allowed.SidStart as *const u32).cast_mut().cast();
            if EqualSid(ace_sid, user.sid) != 0 {
                if allowed.Header.AceFlags & INHERIT_ONLY_ACE_FLAG == 0 {
                    let required = USER_PROTECT_PRECHECK_MASK;
                    has_user_access |= match check {
                        AclCheck::Protect | AclCheck::ManagerMigration => {
                            allowed.Mask & required == required
                        }
                        _ => allowed.Mask != 0,
                    };
                    let full = windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;
                    has_full_control |= allowed.Mask & full == full;
                }
            } else if !is_trusted_private_sid(ace_sid, user)? {
                // An inherited grant is removable only before protection, never
                // on a read or during verification. Reject any non-RX bits.
                let inherited_read = !protected
                    && allowed.Header.AceFlags & INHERITED_ACE_FLAG != 0
                    && allowed.Header.AceFlags & INHERIT_ONLY_ACE_FLAG == 0
                    && allowed.Mask != 0
                    && allowed.Mask & !(FILE_GENERIC_READ | FILE_GENERIC_EXECUTE) == 0;
                if matches!(check, AclCheck::Protect | AclCheck::ManagerMigration)
                    && inherited_read
                    && manager_state::is_local_sandbox(ace_sid)
                {
                    removing_read = true;
                    continue;
                }
                return Err(PrivateStateError::with_step(
                    "UnauthorizedAccessException",
                    "dacl-allow-subject-check",
                ));
            }
        }
        // Removing a legacy sandbox grant must never grant the user new rights.
        if ((!owner_is_user || check == AclCheck::ManagerMigration) && !has_user_access)
            || (removing_read && !has_full_control)
        {
            return Err(PrivateStateError::with_step(
                "UnauthorizedAccessException",
                "owner-check",
            ));
        }
        if check == AclCheck::Protected && !protected {
            return Err(PrivateStateError::with_step(
                "UnauthorizedAccessException",
                "dacl-protection-check",
            ));
        }
        Ok(())
    }
}

unsafe fn open_existing_handle(
    extended: &str,
    access: u32,
) -> Result<(OwnedHandle, bool), PrivateStateError> {
    unsafe {
        open_handle(
            extended,
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        )
    }
}

unsafe fn open_handle(
    extended: &str,
    access: u32,
    share: u32,
) -> Result<(OwnedHandle, bool), PrivateStateError> {
    unsafe {
        let handle = CreateFileW(
            wide(extended).as_ptr(),
            access,
            share,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        );
        if handle == INVALID_HANDLE_VALUE {
            let err = GetLastError();
            if err == ERROR_FILE_NOT_FOUND {
                return Err(PrivateStateError::new("FileNotFoundException"));
            }
            if err == ERROR_PATH_NOT_FOUND {
                return Err(PrivateStateError::new("DirectoryNotFoundException"));
            }
            return Err(PrivateStateError::new("Win32Exception"));
        }
        let owned = OwnedHandle(handle);
        let mut info: BY_HANDLE_FILE_INFORMATION = core::mem::zeroed();
        if GetFileInformationByHandle(owned.0, &mut info) == 0 {
            return Err(PrivateStateError::new("Win32Exception"));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(PrivateStateError::new("IOException"));
        }
        let is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        if share == 0 && !is_dir && info.nNumberOfLinks != 1 {
            return Err(PrivateStateError::with_step("IOException", "file-link-count"));
        }
        Ok((owned, is_dir))
    }
}

unsafe fn apply_private_dacl(
    handle: HANDLE,
    user: &CurrentUser,
    is_dir: bool,
) -> Result<(), PrivateStateError> {
    unsafe { apply_dacl(handle, user, is_dir, AclCheck::Protect) }
}

unsafe fn dacl_matches_desired(
    current_dacl: *mut windows_sys::Win32::Security::ACL,
    user: &CurrentUser,
    is_dir: bool,
) -> Result<bool, PrivateStateError> {
    unsafe {
        let expected_flags = if is_dir { OBJECT_INHERIT_ACE_FLAG | CONTAINER_INHERIT_ACE_FLAG } else { 0 };
        let expected_mask = windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;
        let (mut seen_user, mut seen_sys, mut seen_adm) =
            (false, user.sid_string == SYSTEM_SID, user.sid_string == ADMINISTRATORS_SID);
        for index in 0..u32::from((*current_dacl).AceCount) {
            let mut ace = null_mut();
            if GetAce(current_dacl, index, &mut ace) == 0 || ace.is_null() {
                return Ok(false);
            }
            let allowed = &*(ace.cast::<ACCESS_ALLOWED_ACE>());
            if allowed.Header.AceType != ACE_TYPE_ACCESS_ALLOWED
                || allowed.Header.AceFlags != expected_flags
                || allowed.Mask != expected_mask
            {
                return Ok(false);
            }
            let ace_sid: PSID = (&allowed.SidStart as *const u32).cast_mut().cast();
            if EqualSid(ace_sid, user.sid) != 0 {
                if seen_user { return Ok(false); }
                seen_user = true;
            } else {
                match sid_to_string(ace_sid)?.as_str() {
                    SYSTEM_SID if !seen_sys => seen_sys = true,
                    ADMINISTRATORS_SID if !seen_adm => seen_adm = true,
                    _ => return Ok(false),
                }
            }
        }
        Ok(seen_user && seen_sys && seen_adm)
    }
}

unsafe fn apply_dacl(
    handle: HANDLE,
    user: &CurrentUser,
    is_dir: bool,
    preflight: AclCheck,
) -> Result<(), PrivateStateError> {
    unsafe {
        // Verify owner first; never perform owner takeover.
        let mut owner: PSID = null_mut();
        let mut current_dacl = null_mut();
        let mut sd = null_mut();
        let code = GetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut current_dacl,
            null_mut(),
            &mut sd,
        );
        let _sd_guard = OwnedSd(sd);
        if code != 0 || sd.is_null() || owner.is_null() {
            return Err(PrivateStateError::new("Win32Exception"));
        }
        if !is_trusted_private_sid(owner, user)? {
            return Err(PrivateStateError::with_step(
                "UnauthorizedAccessException",
                "owner-check",
            ));
        }
        if preflight == AclCheck::ManagerMigration || EqualSid(owner, user.sid) == 0 {
            check_handle_security(handle, user, preflight)?;
        }

        let desired_sd = sddl_to_sd(&build_private_sddl(&user.sid_string, is_dir))?;
        let mut present = 0;
        let mut defaulted = 0;
        let mut desired_dacl = null_mut();
        if GetSecurityDescriptorDacl(desired_sd.0, &mut present, &mut desired_dacl, &mut defaulted)
            == 0
            || present == 0
            || desired_dacl.is_null()
        {
            return Err(PrivateStateError::new("Win32Exception"));
        }
        // Avoid propagating an unchanged inheritable ACL over historical receipts,
        // including protected DACLs written by PowerShell Set-Acl or icacls with different ACE order.
        let mut control = 0u16;
        let mut revision = 0u32;
        if GetSecurityDescriptorControl(sd, &mut control, &mut revision) == 0 {
            return Err(PrivateStateError::new("Win32Exception"));
        }
        if control & SE_DACL_PROTECTED != 0
            && !current_dacl.is_null()
            && dacl_matches_desired(current_dacl, user, is_dir)?
        {
            return check_handle_security(handle, user, AclCheck::Protected);
        }
        let set_code = SetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            desired_dacl,
            null_mut(),
        );
        if set_code != 0 {
            return Err(PrivateStateError::new("Win32Exception"));
        }
        check_handle_security(handle, user, AclCheck::Protected)
    }
}

fn ensure_directory(extended: &str, target: bool, user: &CurrentUser) -> Result<(), PrivateStateError> {
    let attrs = unsafe { GetFileAttributesW(wide(extended).as_ptr()) };
    if attrs != INVALID_FILE_ATTRIBUTES {
        if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 {
            return Err(PrivateStateError::with_step(
                "IOException",
                "directory-attributes",
            ));
        }
        if target {
            execute_action_extended("protect", extended, user)
                .map_err(|e| PrivateStateError {
                    native_type: e.native_type,
                    step: e.step.or(Some("directory-protect")),
                })?;
        }
        return Ok(());
    }
    let missing = unsafe { GetLastError() };
    if missing != ERROR_FILE_NOT_FOUND && missing != ERROR_PATH_NOT_FOUND {
        return Err(PrivateStateError::with_step(
            "Win32Exception",
            "directory-attributes",
        ));
    }
    let parent = parent_directory(extended)?
        .ok_or_else(|| PrivateStateError::with_step("IOException", "directory-parent"))?;
    if parent == extended {
        return Err(PrivateStateError::with_step(
            "IOException",
            "directory-parent",
        ));
    }
    ensure_directory(&parent, false, user)?;

    let sd = unsafe { sddl_to_sd(&build_private_sddl(&user.sid_string, true)) }.map_err(|e| {
        PrivateStateError {
            native_type: e.native_type,
            step: Some("directory-descriptor"),
        }
    })?;
    let sa = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: 0,
    };
    let created = unsafe { CreateDirectoryW(wide(extended).as_ptr(), &sa) };
    if created == 0 {
        let err = unsafe { GetLastError() };
        if err != ERROR_ALREADY_EXISTS {
            return Err(PrivateStateError::with_step(
                "Win32Exception",
                "create-directory",
            ));
        }
        let action = if target { "protect" } else { "check" };
        execute_action_extended(action, extended, user).map_err(|e| PrivateStateError {
            native_type: e.native_type,
            step: e.step.or(Some("directory-protect")),
        })?;
    } else {
        execute_action_extended("protect", extended, user).map_err(|e| PrivateStateError {
            native_type: e.native_type,
            step: e.step.or(Some("directory-protect")),
        })?;
    }
    Ok(())
}

fn execute_action_extended(
    action: &str,
    extended: &str,
    user: &CurrentUser,
) -> Result<(), PrivateStateError> {
    match action {
        "check" => unsafe {
            let (handle, _) = open_existing_handle(extended, READ_CONTROL | FILE_READ_ATTRIBUTES)?;
            check_handle_security(handle.0, user, AclCheck::Existing)
        },
        "protect" => unsafe {
            let (handle, is_dir) =
                open_existing_handle(extended, READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES)?;
            if !is_dir {
                return Err(PrivateStateError::new("IOException"));
            }
            apply_private_dacl(handle.0, user, true)
        },
        "protect-file" => unsafe {
            let (handle, is_dir) =
                open_existing_handle(extended, READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES)?;
            if is_dir {
                return Err(PrivateStateError::new("IOException"));
            }
            apply_private_dacl(handle.0, user, false)
        },
        "create-directory" => ensure_directory(extended, true, user),
        _ => Err(PrivateStateError::new("ArgumentException")),
    }
}

pub fn execute_once(action: &str, raw_path: &str) -> Result<String, PrivateStateError> {
    let user = unsafe { current_user()? };
    let extended = normalize_extended_path(raw_path)?;
    if action == "protect-manager-state" {
        manager_state::prepare(&extended, &user)?;
    } else {
        execute_action_extended(action, &extended, &user)?;
    }
    Ok("PRIVATE_STATE_OK".to_owned())
}

fn generate_reservation_token() -> String {
    let count = LEASE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id() as u64;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let raw = format!("{pid:016x}:{count:016x}:{nanos:032x}");
    crate::sha256_hex(raw.as_bytes())[..32].to_owned()
}

#[test]
fn multibyte_utf8_path_crossing_byte_8_does_not_panic() {
    assert_eq!(
        normalize_extended_path(r"D:\数据\agent-hub").unwrap(),
        r"\\?\D:\数据\agent-hub"
    );
    assert_eq!(
        parent_directory(r"\\?\D:\数据\agent-hub").unwrap().as_deref(),
        Some(r"\\?\D:\数据")
    );
    let root = std::env::temp_dir().join(format!("数据-{}", generate_reservation_token()));
    let target = root.join("agent-hub");
    let raw = target.to_str().unwrap();
    execute_once("create-directory", raw).unwrap();
    execute_once("protect", raw).unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn matching_protected_directory_needs_no_write_dac() {
    let path = std::env::temp_dir().join(format!("hub-acl-{}", generate_reservation_token()));
    let raw = path.to_str().unwrap();
    execute_once("create-directory", raw).unwrap();
    // A repeated SetSecurityInfo would fail on this read-only handle.
    let repeated = unsafe {
        let user = current_user().unwrap();
        let extended = normalize_extended_path(raw).unwrap();
        let (handle, is_dir) =
            open_existing_handle(&extended, READ_CONTROL | FILE_READ_ATTRIBUTES).unwrap();
        assert!(is_dir);
        apply_private_dacl(handle.0, &user, is_dir)
    };
    repeated.unwrap();

    // Reordered protected DACL (as written by PowerShell Set-Acl / icacls) must also skip SetSecurityInfo.
    let reordered = unsafe {
        let user = current_user().unwrap();
        let extended = normalize_extended_path(raw).unwrap();
        let mut sddl = String::from("D:P");
        if user.sid_string != ADMINISTRATORS_SID {
            sddl.push_str(&format!("(A;OICI;FA;;;{ADMINISTRATORS_SID})"));
        }
        if user.sid_string != SYSTEM_SID {
            sddl.push_str(&format!("(A;OICI;FA;;;{SYSTEM_SID})"));
        }
        sddl.push_str(&format!("(A;OICI;FA;;;{})", user.sid_string));
        let sd = sddl_to_sd(&sddl).unwrap();
        let (mut p, mut d, mut dacl) = (0, 0, null_mut());
        assert_ne!(GetSecurityDescriptorDacl(sd.0, &mut p, &mut dacl, &mut d), 0);
        let (rw, _) = open_existing_handle(&extended, READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES).unwrap();
        assert_eq!(SetSecurityInfo(rw.0, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, null_mut(), null_mut(), dacl, null_mut()), 0);
        drop(rw);
        let (ro, is_dir) = open_existing_handle(&extended, READ_CONTROL | FILE_READ_ATTRIBUTES).unwrap();
        apply_private_dacl(ro.0, &user, is_dir)
    };
    std::fs::remove_dir(path).unwrap();
    reordered.unwrap();
}

#[test]
fn trusted_private_sid_allows_user_admin_system_and_rejects_foreign_subjects() {
    let user = "S-1-5-21-3328826147-24651249-413153095-1001";
    assert!(is_trusted_private_sid_str(user, user));
    assert!(is_trusted_private_sid_str(ADMINISTRATORS_SID, user));
    assert!(is_trusted_private_sid_str(SYSTEM_SID, user));
    for untrusted in [
        "",
        "S-1-1-0",
        "S-1-5-11",
        "S-1-5-32-545",
        "S-1-5-21-3328826147-24651249-413153095-1002",
        "s-1-5-32-544",
    ] {
        assert!(!is_trusted_private_sid_str(untrusted, user));
    }
}

#[test]
fn check_rejects_shared_everyone_ace_and_unprotected_dacl() {
    let path = std::env::temp_dir().join(format!("hub-sec-{}", generate_reservation_token()));
    let raw = path.to_str().unwrap();
    execute_once("create-directory", raw).unwrap();
    assert_eq!(execute_once("check", raw).unwrap(), "PRIVATE_STATE_OK");

    let user = unsafe { current_user().unwrap() };
    let extended = normalize_extended_path(raw).unwrap();
    let (handle, _) =
        unsafe { open_existing_handle(&extended, READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES).unwrap() };

    // Shared Everyone (WD) ACE in protected DACL must fail dacl-allow-subject-check.
    let shared_sddl = format!(
        "D:P(A;OICI;FA;;;{})(A;OICI;FA;;;{SYSTEM_SID})(A;OICI;FA;;;{ADMINISTRATORS_SID})(A;OICI;FR;;;WD)",
        user.sid_string
    );
    unsafe {
        let sd = sddl_to_sd(&shared_sddl).unwrap();
        let (mut present, mut defaulted, mut dacl) = (0, 0, null_mut());
        assert_ne!(GetSecurityDescriptorDacl(sd.0, &mut present, &mut dacl, &mut defaulted), 0);
        assert_eq!(
            SetSecurityInfo(
                handle.0,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                dacl,
                null_mut(),
            ),
            0
        );
    }
    let shared_err = execute_once("check", raw).unwrap_err();
    assert_eq!(shared_err.step, Some("dacl-allow-subject-check"));

    // Clear protection explicitly with UNPROTECTED_DACL_SECURITY_INFORMATION so the object
    // actually loses SE_DACL_PROTECTED while carrying only trusted 3-subject ACEs.
    use windows_sys::Win32::Security::UNPROTECTED_DACL_SECURITY_INFORMATION;
    let inherited_trusted_sddl = format!(
        "D:AI(A;OICI;FA;;;{})(A;OICI;FA;;;{SYSTEM_SID})(A;OICI;FA;;;{ADMINISTRATORS_SID})",
        user.sid_string
    );
    unsafe {
        let sd = sddl_to_sd(&inherited_trusted_sddl).unwrap();
        let (mut present, mut defaulted, mut dacl) = (0, 0, null_mut());
        assert_ne!(GetSecurityDescriptorDacl(sd.0, &mut present, &mut dacl, &mut defaulted), 0);
        assert_eq!(
            SetSecurityInfo(
                handle.0,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | UNPROTECTED_DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                dacl,
                null_mut(),
            ),
            0
        );
        let (mut before_sd, mut control, mut rev) = (null_mut(), 0u16, 0u32);
        assert_eq!(
            GetSecurityInfo(handle.0, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), null_mut(), null_mut(), &mut before_sd),
            0
        );
        let _before_guard = OwnedSd(before_sd);
        assert_ne!(GetSecurityDescriptorControl(before_sd, &mut control, &mut rev), 0);
        assert_eq!(control & SE_DACL_PROTECTED, 0);
    }
    assert_eq!(execute_once("check", raw).unwrap(), "PRIVATE_STATE_OK");

    // Re-protect restores SE_DACL_PROTECTED and passes strict verification.
    assert_eq!(execute_once("protect", raw).unwrap(), "PRIVATE_STATE_OK");
    unsafe {
        let (mut after_sd, mut control, mut rev) = (null_mut(), 0u16, 0u32);
        assert_eq!(
            GetSecurityInfo(handle.0, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), null_mut(), null_mut(), &mut after_sd),
            0
        );
        let _after_guard = OwnedSd(after_sd);
        assert_ne!(GetSecurityDescriptorControl(after_sd, &mut control, &mut rev), 0);
        assert_ne!(control & SE_DACL_PROTECTED, 0);
        check_handle_security(handle.0, &user, AclCheck::Protected).unwrap();
    }

    drop(handle);
    std::fs::remove_dir(path).unwrap();
}

fn create_private_file_receipt(
    raw_path: &str,
    leases: &Mutex<HashMap<String, OwnedHandle>>,
    user: &CurrentUser,
) -> Result<String, PrivateStateError> {
    let extended = normalize_extended_path(raw_path)?;
    let parent = parent_directory(&extended)?.ok_or_else(|| PrivateStateError::new("IOException"))?;
    execute_action_extended("check", &parent, user)?;

    {
        let map = leases
            .lock()
            .map_err(|_| PrivateStateError::new("IOException"))?;
        if map.len() >= 64 {
            return Err(PrivateStateError::new("IOException"));
        }
    }

    let sd = unsafe { sddl_to_sd(&build_private_sddl(&user.sid_string, false)) }?;
    let sa = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: 0,
    };
    let handle = unsafe {
        CreateFileW(
            wide(&extended).as_ptr(),
            READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_READ_DATA,
            FILE_SHARE_READ | FILE_SHARE_WRITE, // Intentionally omits FILE_SHARE_DELETE
            &sa,
            CREATE_NEW,
            FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        let err = unsafe { GetLastError() };
        if err == ERROR_FILE_EXISTS || err == ERROR_ALREADY_EXISTS {
            return Err(PrivateStateError::new("PrivateStateAlreadyExistsException"));
        }
        return Err(PrivateStateError::new("Win32Exception"));
    }
    let owned = OwnedHandle(handle);
    unsafe { check_handle_security(owned.0, user, AclCheck::Protected)? };

    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { core::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(owned.0, &mut info) } == 0 {
        return Err(PrivateStateError::new("Win32Exception"));
    }
    if (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0 {
        return Err(PrivateStateError::new("IOException"));
    }
    let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    let token = generate_reservation_token();
    let receipt = format!(
        "PRIVATE_STATE_CREATED:{token}:{:08x}:{index:016x}",
        info.dwVolumeSerialNumber
    );
    let mut map = leases
        .lock()
        .map_err(|_| PrivateStateError::new("IOException"))?;
    if map.len() >= 64 {
        return Err(PrivateStateError::new("IOException"));
    }
    map.insert(token, owned);
    Ok(receipt)
}

fn release_private_file(
    token: &str,
    leases: &Mutex<HashMap<String, OwnedHandle>>,
) -> Result<String, PrivateStateError> {
    if !crate::is_hex_lower(token, 32) {
        return Err(PrivateStateError::new("ArgumentException"));
    }
    let mut map = leases
        .lock()
        .map_err(|_| PrivateStateError::new("IOException"))?;
    match map.remove(token) {
        Some(handle) => {
            drop(handle);
            Ok("PRIVATE_STATE_OK".to_owned())
        }
        None => Err(PrivateStateError::new("UnauthorizedAccessException")),
    }
}

fn read_ascii_line<R: Read>(reader: &mut BufReader<R>) -> io::Result<Option<String>> {
    let mut buf = Vec::with_capacity(256);
    let mut byte = [0u8; 1];
    loop {
        match reader.read(&mut byte)? {
            0 => {
                if !buf.is_empty() {
                    return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "truncated frame"));
                }
                return Ok(None);
            }
            _ => {
                let b = byte[0];
                if b == b'\n' {
                    return String::from_utf8(buf)
                        .map(Some)
                        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "non-utf8"));
                }
                if b == 0 || b > 127 || buf.len() >= MAX_FRAME_CHARACTERS {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid frame byte"));
                }
                buf.push(b);
            }
        }
    }
}

/// Long-lived stdin/stdout server compatible with `desktop-private-state-native-worker.ts`.
pub fn serve() -> i32 {
    let leases = Arc::new(Mutex::new(HashMap::<String, OwnedHandle>::new()));
    let gate = Arc::new(crate::ServeGate::default());
    {
        let mut out = io::stdout().lock();
        if out.write_all(b"PRIVATE_STATE_READY\t1\n").is_err() || out.flush().is_err() {
            return 1;
        }
    }

    let mut reader = BufReader::with_capacity(4096, io::stdin());
    let mut previous_id = 0i32;

    loop {
        let line = match read_ascii_line(&mut reader) {
            Ok(Some(l)) => l,
            Ok(None) => return 0,
            Err(_) => return 1,
        };
        if line == "QUIT" {
            return 0;
        }
        let frame = match parse_private_state_frame(&line, previous_id) {
            Ok(f) => f,
            Err(_) => return 1,
        };
        if !gate.begin() {
            return 1;
        }
        previous_id = frame.id;
        let gate = Arc::clone(&gate);
        let leases_ref = Arc::clone(&leases);

        std::thread::spawn(move || {
            let response = (|| -> Result<String, PrivateStateError> {
                if std::env::set_current_dir(&frame.cwd).is_err() {
                    return Err(PrivateStateError::new("DirectoryNotFoundException"));
                }
                let user = unsafe { current_user()? };
                match frame.action.as_str() {
                    "create-file" => create_private_file_receipt(&frame.path, &leases_ref, &user),
                    "release-file" => release_private_file(&frame.path, &leases_ref),
                    other => {
                        let extended = normalize_extended_path(&frame.path)?;
                        execute_action_extended(other, &extended, &user)?;
                        Ok("PRIVATE_STATE_OK".to_owned())
                    }
                }
            })()
            .unwrap_or_else(|err| err.format_wire());

            if gate.respond(io::stdout(), frame.id, &response).is_err() {
                std::process::exit(1);
            }
        });
    }
}
