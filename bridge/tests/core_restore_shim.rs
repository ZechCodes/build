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
