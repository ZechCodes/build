//! The daemon binary itself carries the core-restore shim that
//! `core_dump::command` spawns, and it acts before any startup work.
#![cfg(target_os = "linux")]

use std::process::Command;

fn bridge(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_build-bridge"))
        .args(args)
        .env_remove("BRIDGE_IDENTITY_FILE")
        .output()
        .unwrap()
}

#[test]
fn the_bridge_binary_restores_the_policy_then_runs_the_program() {
    let output = bridge(&[
        "__core-restore",
        "0",
        "0",
        "0x13",
        "--",
        "/bin/sh",
        "-c",
        "grep 'Max core file size' /proc/self/limits; cat /proc/self/coredump_filter",
    ]);
    assert!(output.status.success(), "{output:?}");
    let text = String::from_utf8(output.stdout).unwrap();
    let limits: Vec<_> = text.lines().next().unwrap().split_whitespace().collect();
    assert_eq!(&limits[4..6], &["0", "0"]);
    assert_eq!(text.lines().last().unwrap(), "00000013");
    assert!(output.stderr.is_empty(), "no bridge startup output");
}

#[test]
fn the_bridge_binary_refuses_malformed_shim_arguments_without_starting() {
    let output = bridge(&["__core-restore", "0", "0", "0x13", "/bin/true"]);
    assert_eq!(output.status.code(), Some(125));
    assert_eq!(
        output.stderr,
        b"build-bridge: malformed core-restore arguments\n"
    );
    assert!(output.stdout.is_empty());
}

#[test]
fn mcp_does_not_start_the_fork_timing_reporter() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::Stdio;

    let home = tempfile::tempdir().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_build-bridge"))
        .args(["mcp", "--task", "fixture"])
        .env_clear()
        .env("HOME", home.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    writeln!(
        stdin,
        "{}",
        serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}
        })
    )
    .unwrap();
    let mut response = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut response)
        .unwrap();
    let threads: Vec<_> = std::fs::read_dir(format!("/proc/{}/task", child.id()))
        .unwrap()
        .filter_map(|entry| std::fs::read_to_string(entry.ok()?.path().join("comm")).ok())
        .collect();
    drop(stdin);
    assert!(child.wait().unwrap().success());
    assert!(
        !response.is_empty(),
        "MCP must be running while threads are checked"
    );
    assert!(
        !threads.iter().any(|name| name.trim() == "bridge-forks"),
        "MCP started the daemon's reporter: {threads:?}",
    );
}
