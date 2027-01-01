//! One-shot migration of the desktop manager store. No traversal or file data I/O.
use super::*;
use windows_sys::Win32::{
    Security::{LookupAccountNameW, SidTypeAlias},
    System::SystemInformation::{ComputerNameNetBIOS, GetComputerNameExW},
};

/// Resolve only the local alias. A domain account with the same display name, a
/// stale SID or an unresolvable account is not evidence of the legacy sandbox ACL.
pub(super) unsafe fn is_local_sandbox(sid: PSID) -> bool {
    unsafe {
        let mut machine = [0u16; 256];
        let mut length = machine.len() as u32;
        if GetComputerNameExW(ComputerNameNetBIOS, machine.as_mut_ptr(), &mut length) == 0 {
            return false;
        }
        let machine = String::from_utf16_lossy(&machine[..length as usize]);
        let alias = wide(&format!(r"{machine}\CodexSandboxUsers"));
        let mut local_sid = [0u32; 17]; // SECURITY_MAX_SID_SIZE bytes, DWORD aligned
        let mut size = size_of_val(&local_sid) as u32;
        let mut domain = [0u16; 256];
        let mut domain_len = domain.len() as u32;
        let mut kind = 0;
        LookupAccountNameW(
            null(),
            alias.as_ptr(),
            local_sid.as_mut_ptr().cast(),
            &mut size,
            domain.as_mut_ptr(),
            &mut domain_len,
            &mut kind,
        ) != 0
            && kind == SidTypeAlias
            && EqualSid(sid, local_sid.as_mut_ptr().cast()) != 0
    }
}

pub(super) fn prepare(root: &str, user: &CurrentUser) -> Result<(), PrivateStateError> {
    // On an existing directory this performs only the attribute checks. On a
    // missing directory it creates a protected DACL atomically.
    ensure_directory(root, false, user)?;
    unsafe {
        // Hold all three objects until the last verification. Exclusive directory
        // access also prevents SetSecurityInfo from propagating to unrelated children.
        let access = READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES | FILE_READ_DATA;
        let (directory, is_dir) = open_handle(root, access, 0)?;
        if !is_dir {
            return Err(PrivateStateError::new("IOException"));
        }
        check_handle_security(directory.0, user, AclCheck::ManagerMigration)?;
        let mut files = Vec::new();
        for name in [".local-vault.key", "desktop-manager-state-v1.json"] {
            match open_handle(&format!(r"{root}\{name}"), access, 0) {
                Ok((file, false)) => {
                    check_handle_security(file.0, user, AclCheck::ManagerMigration)?;
                    files.push(file);
                }
                Ok(_) => return Err(PrivateStateError::new("IOException")),
                Err(e) if e.native_type == "FileNotFoundException" => continue,
                Err(e) => return Err(e),
            }
        }
        // Do not let parent propagation erase evidence of unsafe child ACEs.
        // Protect children first. Partial failures leave only narrower DACLs and
        // the next startup can safely finish the same migration.
        for file in &files {
            apply_dacl(file.0, user, false, AclCheck::ManagerMigration)?;
        }
        apply_dacl(directory.0, user, true, AclCheck::ManagerMigration)?;
        for file in &files {
            check_handle_security(file.0, user, AclCheck::Protected)?;
        }
        Ok(())
    }
}
