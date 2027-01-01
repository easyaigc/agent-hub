#![cfg(windows)]

use agent_hub_windows_native_helper::encode_base64;
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};

#[test]
fn serial_requests_immediately_after_ack_keep_the_same_lease_channel() {
    let base = std::env::temp_dir();
    let cwd = encode_base64(base.to_str().unwrap().as_bytes());
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    for group in 0..12 {
        let dir = base.join(format!(
            "agent-hub-serve-{}-{nonce}-{group}",
            std::process::id()
        ));
        let mut child = Command::new(env!("CARGO_BIN_EXE_agent-hub-win-helper"))
            .arg("serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        assert_eq!(lines.next().unwrap().unwrap(), "PRIVATE_STATE_READY\t1");
        let mut id = 0;
        let mut send = |action: &str, path: &str| {
            id += 1;
            let encoded = encode_base64(path.as_bytes());
            writeln!(input, "{id}\t{action}\t{encoded}\t{cwd}").unwrap();
            let reply = lines.next().expect("early EOF after legal ACK").unwrap();
            reply.strip_prefix(&format!("{id}\t")).unwrap().to_owned()
        };
        assert_eq!(
            send("create-directory", dir.to_str().unwrap()),
            "PRIVATE_STATE_OK"
        );
        assert_eq!(send("protect", dir.to_str().unwrap()), "PRIVATE_STATE_OK");
        for index in 0..8 {
            let file = dir.join(format!("{index}.json"));
            let path = file.to_str().unwrap();
            let receipt = send("create-file", path);
            let token = receipt
                .strip_prefix("PRIVATE_STATE_CREATED:")
                .unwrap()
                .split(':')
                .next()
                .unwrap();
            let mut handle = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&file)
                .unwrap();
            assert_eq!(send("check", path), "PRIVATE_STATE_OK");
            assert!(fs::rename(&file, dir.join("moved")).is_err());
            assert_eq!(send("release-file", token), "PRIVATE_STATE_OK");
            handle.write_all(b"{}").unwrap();
            drop(handle);
            assert_eq!(send("protect-file", path), "PRIVATE_STATE_OK");
            fs::remove_file(file).unwrap();
        }
        assert_eq!(id, 34);
        writeln!(input, "QUIT").unwrap();
        assert!(child.wait().unwrap().success());
        fs::remove_dir(dir).unwrap();
    }
}
