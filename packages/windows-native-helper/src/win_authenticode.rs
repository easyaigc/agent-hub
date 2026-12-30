//! Native Win32 Authenticode signature verification using WinVerifyTrust + CryptQueryObject.
//! Replaces `powershell.exe -Command Get-AuthenticodeSignature` in `updater.ts`.

use serde::Serialize;
use std::{
    ffi::OsStr,
    os::windows::ffi::OsStrExt,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{ERROR_SUCCESS, TRUST_E_NOSIGNATURE, TRUST_E_PROVIDER_UNKNOWN, TRUST_E_SUBJECT_NOT_TRUSTED},
    Security::{
        Cryptography::{
            CERT_CLOSE_STORE_FORCE_FLAG, CERT_NAME_RDN_TYPE, CERT_NAME_SIMPLE_DISPLAY_TYPE,
            CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED, CERT_QUERY_FORMAT_FLAG_BINARY,
            CERT_QUERY_OBJECT_FILE, CERT_SHA1_HASH_PROP_ID, CMSG_SIGNER_INFO_PARAM,
            CertCloseStore, CertFindCertificateInStore, CertFreeCertificateContext,
            CertGetCertificateContextProperty, CertGetNameStringW, CryptMsgClose,
            CryptMsgGetParam, CryptQueryObject, CERT_CONTEXT, PKCS_7_ASN_ENCODING,
            X509_ASN_ENCODING, CERT_FIND_SUBJECT_CERT, CERT_INFO,
        },
        WinTrust::{
            WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO,
            WTD_CHOICE_FILE, WTD_REVOKE_WHOLECHAIN, WTD_STATEACTION_CLOSE,
            WTD_STATEACTION_VERIFY, WTD_UI_NONE, WinVerifyTrust,
        },
    },
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "PascalCase")]
pub struct AuthenticodeResult {
    pub status: String,
    pub status_code: u32,
    pub subject: String,
    pub simple_name: String,
    pub thumbprint_sha1: String,
}

fn wide(value: &str) -> Vec<u16> {
    OsStr::new(value).encode_wide().chain(Some(0)).collect()
}

fn map_trust_status(code: i32) -> &'static str {
    if code == ERROR_SUCCESS as i32 {
        "Valid"
    } else if code == TRUST_E_NOSIGNATURE {
        "NotSigned"
    } else if code == TRUST_E_SUBJECT_NOT_TRUSTED {
        "NotTrusted"
    } else if code == TRUST_E_PROVIDER_UNKNOWN {
        "UnknownError"
    } else if code == 0x80096010u32 as i32 {
        "HashMismatch"
    } else if code == 0x800b0101u32 as i32 {
        "Expired"
    } else if code == 0x800b010cu32 as i32 {
        "Revoked"
    } else {
        "UnknownError"
    }
}

unsafe fn read_cert_name(cert: *const CERT_CONTEXT, name_type: u32) -> String {
    unsafe {
        let len = CertGetNameStringW(cert, name_type, 0, null(), null_mut(), 0);
        if len <= 1 {
            return String::new();
        }
        let mut buf = vec![0u16; len as usize];
        let written = CertGetNameStringW(cert, name_type, 0, null(), buf.as_mut_ptr(), len);
        if written <= 1 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..(written as usize - 1)])
    }
}

unsafe fn read_cert_sha1(cert: *const CERT_CONTEXT) -> String {
    unsafe {
        let mut buf = [0u8; 32];
        let mut len = buf.len() as u32;
        if CertGetCertificateContextProperty(
            cert,
            CERT_SHA1_HASH_PROP_ID,
            buf.as_mut_ptr().cast(),
            &mut len,
        ) == 0
        {
            return String::new();
        }
        let mut out = String::with_capacity((len as usize) * 2);
        for b in &buf[..len as usize] {
            use std::fmt::Write;
            let _ = write!(&mut out, "{b:02X}");
        }
        out
    }
}

#[repr(C)]
struct CryptIntegerBlob {
    cb_data: u32,
    pb_data: *mut u8,
}

#[repr(C)]
struct CmsgSignerInfoPartial {
    dw_version: u32,
    issuer: CryptIntegerBlob,
    serial_number: CryptIntegerBlob,
}

unsafe fn extract_signer_info(path_wide: &[u16]) -> (String, String, String) {
    unsafe {
        let mut encoding = 0u32;
        let mut content_type = 0u32;
        let mut format_type = 0u32;
        let mut store = null_mut();
        let mut msg = null_mut();

        let ok = CryptQueryObject(
            CERT_QUERY_OBJECT_FILE,
            path_wide.as_ptr().cast(),
            CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED,
            CERT_QUERY_FORMAT_FLAG_BINARY,
            0,
            &mut encoding,
            &mut content_type,
            &mut format_type,
            &mut store,
            &mut msg,
            null_mut(),
        );
        if ok == 0 || store.is_null() || msg.is_null() {
            if !store.is_null() {
                CertCloseStore(store, CERT_CLOSE_STORE_FORCE_FLAG);
            }
            if !msg.is_null() {
                CryptMsgClose(msg);
            }
            return (String::new(), String::new(), String::new());
        }

        let mut signer_size = 0u32;
        let mut result = (String::new(), String::new(), String::new());
        if CryptMsgGetParam(msg, CMSG_SIGNER_INFO_PARAM, 0, null_mut(), &mut signer_size) != 0
            && signer_size as usize >= size_of::<CmsgSignerInfoPartial>()
        {
            let mut signer_buf = vec![0u8; signer_size as usize];
            if CryptMsgGetParam(
                msg,
                CMSG_SIGNER_INFO_PARAM,
                0,
                signer_buf.as_mut_ptr().cast(),
                &mut signer_size,
            ) != 0
            {
                let partial = &*(signer_buf.as_ptr().cast::<CmsgSignerInfoPartial>());
                let mut cert_info: CERT_INFO = core::mem::zeroed();
                cert_info.Issuer.cbData = partial.issuer.cb_data;
                cert_info.Issuer.pbData = partial.issuer.pb_data;
                cert_info.SerialNumber.cbData = partial.serial_number.cb_data;
                cert_info.SerialNumber.pbData = partial.serial_number.pb_data;

                let cert = CertFindCertificateInStore(
                    store,
                    X509_ASN_ENCODING | PKCS_7_ASN_ENCODING,
                    0,
                    CERT_FIND_SUBJECT_CERT,
                    (&cert_info as *const CERT_INFO).cast(),
                    null(),
                );
                if !cert.is_null() {
                    let subject = read_cert_name(cert, CERT_NAME_RDN_TYPE);
                    let simple_name = read_cert_name(cert, CERT_NAME_SIMPLE_DISPLAY_TYPE);
                    let thumbprint = read_cert_sha1(cert);
                    CertFreeCertificateContext(cert);
                    result = (subject, simple_name, thumbprint);
                }
            }
        }

        CertCloseStore(store, CERT_CLOSE_STORE_FORCE_FLAG);
        CryptMsgClose(msg);
        result
    }
}

pub fn verify_file(path: &str) -> AuthenticodeResult {
    let path_wide = wide(path);
    let mut file_info = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: path_wide.as_ptr(),
        hFile: null_mut(),
        pgKnownSubject: null_mut(),
    };
    let mut data: WINTRUST_DATA = unsafe { core::mem::zeroed() };
    data.cbStruct = size_of::<WINTRUST_DATA>() as u32;
    data.dwUIChoice = WTD_UI_NONE;
    data.fdwRevocationChecks = WTD_REVOKE_WHOLECHAIN;
    data.dwUnionChoice = WTD_CHOICE_FILE;
    data.Anonymous = WINTRUST_DATA_0 {
        pFile: &mut file_info,
    };
    data.dwStateAction = WTD_STATEACTION_VERIFY;

    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let status_code = unsafe {
        WinVerifyTrust(
            (-1isize) as *mut core::ffi::c_void,
            &mut action,
            (&mut data as *mut WINTRUST_DATA).cast(),
        )
    };

    // Release state data allocated by WinVerifyTrust.
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    unsafe {
        WinVerifyTrust(
            (-1isize) as *mut core::ffi::c_void,
            &mut action,
            (&mut data as *mut WINTRUST_DATA).cast(),
        );
    }

    let (subject, simple_name, thumbprint_sha1) = unsafe { extract_signer_info(&path_wide) };
    AuthenticodeResult {
        status: map_trust_status(status_code).to_owned(),
        status_code: status_code as u32,
        subject,
        simple_name,
        thumbprint_sha1,
    }
}
