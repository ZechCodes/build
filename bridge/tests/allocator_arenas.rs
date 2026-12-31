#![cfg(all(target_os = "linux", target_env = "gnu", feature = "testing"))]

use std::process::Command;

fn arena_count(overrides: &[(&str, &str)]) -> usize {
    let output = Command::new(env!("CARGO_BIN_EXE_build-bridge"))
        .arg("__test-allocator-arenas")
        .env_clear()
        .env("TOKIO_WORKER_THREADS", "2")
        .envs(overrides.iter().copied())
        .output()
        .expect("run bridge allocator probe");
    assert!(
        output.status.success(),
        "allocator probe failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let count = String::from_utf8(output.stdout)
        .unwrap()
        .matches("<heap nr=")
        .count();
    println!("bridge arenas with {overrides:?}: {count}");
    assert!(count > 0, "malloc_info reported no arenas");
    count
}

#[test]
fn bridge_caps_glibc_arenas_and_preserves_user_limits() {
    let default = arena_count(&[]);
    assert!(default <= 32, "bridge created {default} arenas");
    let other_tunables = arena_count(&[("GLIBC_TUNABLES", "glibc.malloc.arena_test=3")]);
    assert!(
        other_tunables <= 32,
        "bridge created {other_tunables} arenas"
    );
    assert_eq!(arena_count(&[("MALLOC_ARENA_MAX", "7")]), 7);
    assert_eq!(
        arena_count(&[(
            "GLIBC_TUNABLES",
            "glibc.malloc.arena_test=3:glibc.malloc.arena_max=48"
        )]),
        48
    );
}
