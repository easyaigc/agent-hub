//! Native compiled Windows Native Messaging Host proxy for Agent Hub Password Vault.
//! Bridges browser stdin/stdout (4-byte native-endian uint32 length + UTF-8 JSON)
//! to the desktop manager's private Windows Named Pipe (\\.\pipe\agent-hub-vault-nm-<userHash>).

use agent_hub_windows_native_helper::{sha256_hex, HELPER_VERSION};
use std::env;
use std::fs::OpenOptions;
use std::io::{self, Read, Write};

const MAX_FRAME_BYTES: u32 = 1024 * 1024;

fn resolve_pipe_path() -> String {
    if let Ok(explicit) = env::var("AGENT_HUB_VAULT_NM_PIPE") {
        if !explicit.trim().is_empty() {
            return explicit;
        }
    }
    let user = env::var("USERNAME")
        .or_else(|_| env::var("USER"))
        .unwrap_or_else(|_| "default".to_owned());
    let home = env::var("USERPROFILE")
        .or_else(|_| env::var("HOME"))
        .unwrap_or_default();
    let tag = sha256_hex(format!("{user}|{home}").as_bytes());
    format!(r"\\.\pipe\agent-hub-vault-nm-{}", &tag[..20])
}

fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let length = u32::from_ne_bytes(len_buf);
    if length == 0 || length > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Native Messaging frame length out of bounds",
        ));
    }
    let mut payload = vec![0u8; length as usize];
    reader.read_exact(&mut payload)?;
    Ok(Some(payload))
}

fn write_frame<W: Write>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
    let len = u32::try_from(payload.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Frame too large"))?;
    writer.write_all(&len.to_ne_bytes())?;
    writer.write_all(payload)?;
    writer.flush()
}

fn emit_error<W: Write>(writer: &mut W, code: &str, message: &str) {
    let json = serde_json::json!({
        "ok": false,
        "errorCode": code,
        "message": message,
    });
    if let Ok(bytes) = serde_json::to_vec(&json) {
        let _ = write_frame(writer, &bytes);
    }
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version") {
        println!("{HELPER_VERSION}");
        return;
    }

    let pipe_path = resolve_pipe_path();
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();

    while let Ok(Some(req)) = read_frame(&mut stdin) {
        let mut pipe = match OpenOptions::new().read(true).write(true).open(&pipe_path) {
            Ok(f) => f,
            Err(_) => {
                emit_error(
                    &mut stdout,
                    "DESKTOP_NOT_RUNNING",
                    "Agent Hub Host Manager 桌面端未运行或密码箱桥接未启动",
                );
                continue;
            }
        };

        if write_frame(&mut pipe, &req).is_err() {
            emit_error(&mut stdout, "BRIDGE_WRITE_FAILED", "无法发送请求到桌面端密码箱");
            continue;
        }
        match read_frame(&mut pipe) {
            Ok(Some(resp)) => {
                if write_frame(&mut stdout, &resp).is_err() {
                    break;
                }
            }
            _ => {
                emit_error(&mut stdout, "BRIDGE_READ_FAILED", "桌面端密码箱未返回有效响应");
            }
        }
    }
}
