//! Precompiled, Authenticode-signed Windows native helper for Agent Hub.
//! Eliminates runtime PowerShell / Add-Type / csc.exe / schtasks.exe dependencies.

use agent_hub_windows_native_helper::HELPER_VERSION;
use std::env;

#[cfg(windows)]
fn run_windows(args: &[String]) -> i32 {
    use agent_hub_windows_native_helper::{
        win_authenticode, win_autofill, win_mdns, win_private_state, win_task_scheduler,
    };

    match args.first().map(String::as_str) {
        Some("update-handoff") if args.len() == 1 => {
            agent_hub_windows_native_helper::update_handoff::serve()
        }
        Some("--test-update-handoff") if args.len() == 1 => {
            agent_hub_windows_native_helper::update_handoff::self_test()
        }
        Some("--version") => {
            println!("{HELPER_VERSION}");
            0
        }
        Some("vault-inspect-frontmost") if args.len() == 1 => win_autofill::inspect_frontmost(),
        Some("vault-type-sequence") if args.len() == 1 => win_autofill::type_sequence(),
        Some("vault-copy-concealed") if args.len() == 1 => win_autofill::copy_concealed(),
        Some("vault-clear-clipboard-if-match") if args.len() == 1 => {
            win_autofill::clear_clipboard_if_match()
        }
        Some("mdns-register") if args.len() == 1 => win_mdns::run_register(),
        Some("serve-shared") if args.len() == 5 => {
            agent_hub_windows_native_helper::win_shared_service::serve(&args[1..])
        }
        Some("serve") if args.len() == 1 => win_private_state::serve(),
        Some("private-state") if args.len() == 3 => {
            match win_private_state::execute_once(&args[1], &args[2]) {
                Ok(out) => {
                    println!("{out}");
                    0
                }
                Err(err) => {
                    eprintln!("{}", err.format_wire());
                    1
                }
            }
        }
        Some(action @ ("check" | "protect" | "protect-file" | "create-directory"))
            if args.len() == 2 =>
        {
            match win_private_state::execute_once(action, &args[1]) {
                Ok(out) => {
                    println!("{out}");
                    0
                }
                Err(err) => {
                    eprintln!("{}", err.format_wire());
                    1
                }
            }
        }
        Some("verify-authenticode") if args.len() == 2 => {
            let result = win_authenticode::verify_file(&args[1]);
            match serde_json::to_string(&result) {
                Ok(json) => {
                    println!("{json}");
                    0
                }
                Err(err) => {
                    eprintln!("AUTHENTICODE_SERIALIZE_ERROR: {err}");
                    1
                }
            }
        }
        Some("task-query") if args.len() == 2 => match win_task_scheduler::query_task(&args[1]) {
            Ok(status) => {
                println!(
                    "{}",
                    serde_json::to_string(&status).unwrap_or_else(|_| "{}".to_owned())
                );
                0
            }
            Err(err) => {
                eprintln!("TASK_QUERY_ERROR: {err}");
                1
            }
        },
        Some(cmd @ ("task-run" | "task-stop" | "task-delete")) if args.len() == 2 => {
            let action = &cmd["task-".len()..];
            match win_task_scheduler::control_task(action, &args[1], None) {
                Ok(res) => {
                    println!(
                        "{}",
                        serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_owned())
                    );
                    if res.ok { 0 } else { 2 }
                }
                Err(err) => {
                    eprintln!("TASK_CONTROL_ERROR: {err}");
                    1
                }
            }
        }
        Some("task-set-enabled") if args.len() == 3 => {
            match win_task_scheduler::control_task("set-enabled", &args[1], Some(&args[2])) {
                Ok(res) => {
                    println!(
                        "{}",
                        serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_owned())
                    );
                    if res.ok { 0 } else { 2 }
                }
                Err(err) => {
                    eprintln!("TASK_CONTROL_ERROR: {err}");
                    1
                }
            }
        }
        _ => {
            eprintln!("USAGE: agent-hub-win-helper <serve|serve-shared|private-state|verify-authenticode|task-query|task-run|task-stop|task-set-enabled|task-delete|mdns-register|--version>");
            2
        }
    }
}

#[cfg(not(windows))]
fn run_windows(args: &[String]) -> i32 {
    if args.first().map(String::as_str) == Some("--version") {
        println!("{HELPER_VERSION}");
        return 0;
    }
    eprintln!("agent-hub-win-helper only executes Win32 operations on Windows");
    1
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    std::process::exit(run_windows(&args));
}
