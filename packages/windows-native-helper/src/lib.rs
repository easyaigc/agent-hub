//! Cross-platform protocol, base64, and runtime-manifest helpers for the
//! Agent Hub Windows native helper binaries.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub const MAX_PATH_BYTES: usize = 128 * 1024;
pub const MAX_PATH_CHARACTERS: usize = 32_767;
pub const MAX_FRAME_CHARACTERS: usize = 2 * (MAX_PATH_BYTES.div_ceil(3) * 4) + 64;

pub const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(any(windows, test))]
pub mod update_handoff;
#[cfg(windows)]
pub mod win_authenticode;
#[cfg(windows)]
pub mod win_autofill;
#[cfg(windows)]
pub mod win_mdns;
#[cfg(windows)]
pub mod win_private_state;
#[cfg(windows)]
pub mod win_task_scheduler;
#[cfg(windows)]
pub mod win_shared_service;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeFileEntry {
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsRegularRuntimeManifest {
    pub format: String,
    pub source_commit: String,
    #[serde(default)]
    pub node: Option<String>,
    pub files: BTreeMap<String, RuntimeFileEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrivateStateRequestFrame {
    pub id: i32,
    pub action: String,
    pub path: String,
    pub cwd: String,
}

// The reader stays independent of filesystem work so EOF/QUIT can retire a
// stalled helper. Once any response byte is visible, the next admission must
// wait for publication to finish instead of seeing the old request as busy.
#[cfg(any(windows, test))]
#[derive(Default)]
struct ServeGate {
    executing: std::sync::Mutex<bool>,
}

#[cfg(any(windows, test))]
impl ServeGate {
    fn begin(&self) -> bool {
        let Ok(mut busy) = self.executing.lock() else {
            return false;
        };
        if *busy {
            return false;
        }
        *busy = true;
        true
    }

    fn respond(&self, mut out: impl std::io::Write, id: i32, response: &str) -> std::io::Result<()> {
        let mut busy = self
            .executing
            .lock()
            .map_err(|_| std::io::Error::other("serve gate poisoned"))?;
        writeln!(out, "{id}\t{response}")?;
        out.flush()?;
        *busy = false;
        Ok(())
    }
}

/// Strict canonical standard Base64 encoder (RFC 4648).
pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Strict canonical standard Base64 decoder (rejects whitespace and non-canonical padding).
pub fn decode_base64_strict(encoded: &str) -> Result<Vec<u8>, &'static str> {
    let bytes = encoded.as_bytes();
    if bytes.is_empty() || bytes.len() % 4 != 0 {
        return Err("INVALID_BASE64_LENGTH");
    }
    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for (idx, chunk) in bytes.chunks_exact(4).enumerate() {
        let is_last = (idx + 1) * 4 == bytes.len();
        let c0 = val(chunk[0]).ok_or("INVALID_BASE64_CHAR")?;
        let c1 = val(chunk[1]).ok_or("INVALID_BASE64_CHAR")?;
        if chunk[2] == b'=' {
            if !is_last || chunk[3] != b'=' || (c1 & 0x0f) != 0 {
                return Err("INVALID_BASE64_PADDING");
            }
            out.push((c0 << 2) | (c1 >> 4));
        } else if chunk[3] == b'=' {
            if !is_last {
                return Err("INVALID_BASE64_PADDING");
            }
            let c2 = val(chunk[2]).ok_or("INVALID_BASE64_CHAR")?;
            if (c2 & 0x03) != 0 {
                return Err("INVALID_BASE64_PADDING");
            }
            out.push((c0 << 2) | (c1 >> 4));
            out.push((c1 << 4) | (c2 >> 2));
        } else {
            let c2 = val(chunk[2]).ok_or("INVALID_BASE64_CHAR")?;
            let c3 = val(chunk[3]).ok_or("INVALID_BASE64_CHAR")?;
            out.push((c0 << 2) | (c1 >> 4));
            out.push((c1 << 4) | (c2 >> 2));
            out.push((c2 << 6) | c3);
        }
    }
    Ok(out)
}

pub fn decode_protocol_path(encoded: &str) -> Result<String, &'static str> {
    let max_encoded = MAX_PATH_BYTES.div_ceil(3) * 4;
    if encoded.is_empty() || encoded.len() > max_encoded {
        return Err("INVALID_PATH_LENGTH");
    }
    let raw = decode_base64_strict(encoded)?;
    if raw.len() > MAX_PATH_BYTES {
        return Err("INVALID_PATH_BYTES");
    }
    let path = String::from_utf8(raw).map_err(|_| "INVALID_PATH_UTF8")?;
    if path.is_empty() || path.chars().count() > MAX_PATH_CHARACTERS || path.contains('\0') {
        return Err("INVALID_PATH_CONTENT");
    }
    Ok(path)
}

pub fn parse_private_state_frame(
    line: &str,
    previous_id: i32,
) -> Result<PrivateStateRequestFrame, &'static str> {
    let parts: Vec<&str> = line.split('\t').collect();
    if parts.len() != 4 {
        return Err("INVALID_FRAME_COLUMNS");
    }
    let id: i32 = parts[0].parse().map_err(|_| "INVALID_FRAME_ID")?;
    if id <= 0
        || previous_id == i32::MAX
        || id != previous_id + 1
        || parts[0] != id.to_string()
    {
        return Err("INVALID_FRAME_SEQUENCE");
    }
    let action = parts[1];
    if !matches!(
        action,
        "protect" | "protect-file" | "check" | "create-directory" | "create-file" | "release-file"
    ) {
        return Err("INVALID_FRAME_ACTION");
    }
    let path = decode_protocol_path(parts[2])?;
    let cwd = decode_protocol_path(parts[3])?;
    Ok(PrivateStateRequestFrame {
        id,
        action: action.to_owned(),
        path,
        cwd,
    })
}

pub fn is_safe_runtime_relative_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('/')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'@' | b'.' | b'_' | b'/' | b'-'))
        && name
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

pub fn is_hex_lower(value: &str, expected_len: usize) -> bool {
    value.len() == expected_len
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

pub fn validate_runtime_manifest(
    manifest: &WindowsRegularRuntimeManifest,
) -> Result<(), &'static str> {
    if manifest.format != "windows-host-regular-runtime-v1" {
        return Err("INVALID_MANIFEST_FORMAT");
    }
    if !is_hex_lower(&manifest.source_commit, 40) {
        return Err("INVALID_MANIFEST_COMMIT");
    }
    if manifest.files.is_empty() || manifest.files.len() > 20_000 {
        return Err("INVALID_MANIFEST_SIZE");
    }
    for required in [
        "bin/node.exe",
        "scripts/windows-desktop-worker.mjs",
        "apps/host-agent/dist/runtime-entry.js",
    ] {
        if !manifest.files.contains_key(required) {
            return Err("MISSING_REQUIRED_RUNTIME_FILE");
        }
    }
    for (name, entry) in &manifest.files {
        if !is_safe_runtime_relative_name(name)
            || entry.bytes > 128 * 1024 * 1024
            || !is_hex_lower(&entry.sha256, 64)
        {
            return Err("INVALID_MANIFEST_ENTRY");
        }
    }
    Ok(())
}

/// Quote a single Windows CreateProcessW command-line argument using the MSVC argv rules.
pub fn quote_windows_arg(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    let mut slashes = 0usize;
    for ch in value.chars() {
        if ch == '\\' {
            slashes += 1;
            continue;
        }
        if ch == '"' {
            for _ in 0..(slashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
        } else {
            for _ in 0..slashes {
                out.push('\\');
            }
            out.push(ch);
        }
        slashes = 0;
    }
    for _ in 0..(slashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn immediate_next_request_waits_for_publication_but_overlap_is_rejected() {
        use std::io::{self, Write};
        struct Probe<'a>(&'a ServeGate, Vec<u8>);
        impl Write for Probe<'_> {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                assert!(self.0.executing.try_lock().is_err());
                self.1.write(bytes)
            }
            fn flush(&mut self) -> io::Result<()> {
                assert!(self.0.executing.try_lock().is_err());
                Ok(())
            }
        }
        let gate = ServeGate::default();
        let mut probe = Probe(&gate, Vec::new());
        for id in 1..=34 {
            assert!(gate.begin());
            assert!(!gate.begin());
            gate.respond(&mut probe, id, "PRIVATE_STATE_OK").unwrap();
            assert_eq!(probe.1, format!("{id}\tPRIVATE_STATE_OK\n").as_bytes());
            probe.1.clear();
        }
    }

    #[test]
    fn base64_roundtrip_and_strictness() {
        for sample in [b"a".as_slice(), b"ab", b"abc", b"C:\\Users\\\xe6\xb5\x8b\xe8\xaf\x95\\host"] {
            let encoded = encode_base64(sample);
            assert_eq!(decode_base64_strict(&encoded).unwrap(), sample);
        }
        assert!(decode_base64_strict("").is_err());
        assert!(decode_base64_strict("abc").is_err());
        assert!(decode_base64_strict("YQ=A").is_err());
        assert!(decode_base64_strict("YR==").is_err()); // non-zero padding bits
    }

    #[test]
    fn frame_parsing_enforces_sequence_and_action() {
        let p = encode_base64(b"C:\\Users\\alice\\.config");
        let c = encode_base64(b"C:\\Users\\alice");
        let line = format!("1\tcheck\t{p}\t{c}");
        let parsed = parse_private_state_frame(&line, 0).unwrap();
        assert_eq!(parsed.id, 1);
        assert_eq!(parsed.action, "check");
        assert_eq!(parsed.path, "C:\\Users\\alice\\.config");
        assert_eq!(parsed.cwd, "C:\\Users\\alice");

        assert!(parse_private_state_frame(&line, 1).is_err());
        assert!(parse_private_state_frame(&format!("1\tdelete\t{p}\t{c}"), 0).is_err());
    }

    #[test]
    fn quote_windows_arg_handles_quotes_and_trailing_slashes() {
        assert_eq!(quote_windows_arg(r#"C:\Program Files\Node\"#), r#""C:\Program Files\Node\\""#);
        assert_eq!(quote_windows_arg(r#"a"b\c"#), r#""a\"b\c""#);
    }

    #[test]
    fn manifest_validation_accepts_valid_and_rejects_traversal() {
        let mut files = BTreeMap::new();
        for name in [
            "bin/node.exe",
            "scripts/windows-desktop-worker.mjs",
            "apps/host-agent/dist/runtime-entry.js",
        ] {
            files.insert(
                name.to_owned(),
                RuntimeFileEntry {
                    bytes: 123,
                    sha256: "a".repeat(64),
                },
            );
        }
        let manifest = WindowsRegularRuntimeManifest {
            format: "windows-host-regular-runtime-v1".to_owned(),
            source_commit: "0".repeat(40),
            node: Some("v24.16.0".to_owned()),
            files,
        };
        assert!(validate_runtime_manifest(&manifest).is_ok());
        assert!(!is_safe_runtime_relative_name("../escape"));
        assert!(!is_safe_runtime_relative_name("/abs"));
    }
}
