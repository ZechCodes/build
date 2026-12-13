//! Containment: environment, privileges, resource limits and the process tree.

use super::*;

#[test]
fn the_environment_is_rebuilt_from_nothing() {
    let fixture = Fixture::new();
    let names = fixture.output_of("env | cut -d= -f1 | sort").unwrap();
    let allowed = [
        "BUILD_WEBHOOK_BODY_BYTES",
        "BUILD_WEBHOOK_DELIVERY_ID",
        "BUILD_WEBHOOK_RECEIVED_AT",
        "BUILD_WEBHOOK_SCRIPT_REVISION",
        "HOME",
        "LANG",
        "PATH",
        "TMPDIR",
        // What the shell itself adds.
        "PWD",
        "SHLVL",
        "_",
        "OLDPWD",
    ];
    for name in names.lines() {
        assert!(allowed.contains(&name), "inherited {name}");
    }
    assert!(names.contains("BUILD_WEBHOOK_DELIVERY_ID"));
}

#[test]
fn the_search_path_is_fixed_unless_the_store_sets_one() {
    let fixture = Fixture::new();
    assert_eq!(
        fixture.output_of("printf %s \"$PATH\"").unwrap(),
        DEFAULT_SEARCH_PATH
    );
    let store = ScriptStore::open(&fixture.root().join("handlers"))
        .unwrap()
        .with_search_path("/usr/bin:/bin".into());
    let revision = store
        .pin(&fixture.write_script("path.sh", "printf %s \"$PATH\""))
        .unwrap();
    let input = store
        .run(&revision, &request(b""), &HandlerLimits::default())
        .unwrap();
    assert_eq!(input.text(), "/usr/bin:/bin");
}

#[test]
fn scripts_run_without_new_privileges_under_a_filter() {
    let fixture = Fixture::new();
    let status = fixture
        .output_of("grep -E '^(NoNewPrivs|Seccomp):' /proc/self/status")
        .unwrap();
    assert_eq!(status, "NoNewPrivs:\t1\nSeccomp:\t2\n");
}

#[test]
fn scripts_cannot_leave_their_process_group() {
    let fixture = Fixture::new();
    let text = fixture
        .output_of(concat!(
            "python3 -c 'import os\n",
            "for leave in (os.setsid, lambda: os.setpgid(0, 0)):\n",
            "    try: leave(); print(\"escaped\")\n",
            "    except PermissionError: print(\"contained\")'",
        ))
        .unwrap();
    assert_eq!(text, "contained\ncontained\n");
}

#[test]
fn resource_limits_apply() {
    let fixture = Fixture::new();
    let text = fixture.output_of("ulimit -n; ulimit -c").unwrap();
    assert_eq!(text, "256\n0\n");
    let too_big = fixture
        .output_of("head -c 17000000 /dev/zero > big || echo refused")
        .unwrap();
    assert_eq!(too_big, "refused\n");
}

#[test]
fn inherited_descriptors_do_not_reach_the_script() {
    let fixture = Fixture::new();
    let held = fs::File::open(fixture.root()).unwrap();
    let text = fixture
        .output_of("ls /proc/self/fd | sort -n | tr '\\n' ' '")
        .unwrap();
    drop(held);
    // 0-2 are the pipes, and `ls` holds one descriptor for the listing.
    assert_eq!(text.split_whitespace().count(), 4, "{text}");
}

#[test]
fn background_descendants_end_with_a_successful_run() {
    let fixture = Fixture::new();
    let pid_file = fixture.root().join("pid");
    let revision = fixture.pin(
        "bg.sh",
        &format!("sleep 60 & echo $! > {}; echo done", pid_file.display()),
    );
    let started = Instant::now();
    assert_eq!(
        fixture.run(&revision, &request(b"")).unwrap().text(),
        "done\n"
    );
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "a descendant holding stdout held the run open"
    );
    assert!(
        ends_soon(recorded_pid(&pid_file)),
        "a descendant outlived the run"
    );
}

#[test]
fn descendants_end_with_a_timed_out_run() {
    let fixture = Fixture::new();
    let pid_file = fixture.root().join("pid");
    let revision = fixture.pin(
        "hang.sh",
        &format!("sleep 60 & echo $! > {}; wait", pid_file.display()),
    );
    assert_eq!(
        fixture
            .run_with(
                &revision,
                &request(b""),
                limits(Duration::from_secs(3), 1024)
            )
            .unwrap_err(),
        HandlerFailure::TimedOut
    );
    assert!(ends_soon(recorded_pid(&pid_file)));
}

#[test]
fn descendants_end_with_an_overflowing_run() {
    let fixture = Fixture::new();
    let pid_file = fixture.root().join("pid");
    let revision = fixture.pin(
        "flood.sh",
        &format!(
            "sleep 60 >/dev/null & echo $! > {}; yes",
            pid_file.display()
        ),
    );
    assert_eq!(
        fixture
            .run_with(
                &revision,
                &request(b""),
                limits(Duration::from_secs(20), 1024)
            )
            .unwrap_err(),
        HandlerFailure::OutputTooLarge
    );
    assert!(ends_soon(recorded_pid(&pid_file)));
}

#[test]
fn an_unsupported_runner_refuses_before_launching_anything() {
    let fixture = Fixture::new();
    let marker = fixture.root().join("launched");
    let script = fixture.write_script(
        "marker.sh",
        &format!("touch {}; echo ran", marker.display()),
    );
    let revision = fixture.store.pin(&script).unwrap();

    let unsupported =
        ScriptStore::open_unsupported_for_tests(&fixture.root().join("handlers")).unwrap();
    assert!(!unsupported.supported());
    assert!(fixture.store.supported());
    assert!(matches!(
        unsupported.pin(&script),
        Err(PinError::RunnerUnsupported)
    ));
    let failure = unsupported
        .run(&revision, &request(b"body"), &HandlerLimits::default())
        .unwrap_err();
    assert_eq!(failure, HandlerFailure::RunnerUnsupported);
    assert_eq!(failure.code(), "handler_runner_unsupported");
    assert!(
        !marker.exists(),
        "an unsupported runner launched the script"
    );
    assert!(fixture.runs_dir_is_empty());
}

#[test]
fn this_platform_supports_the_runner() {
    assert_eq!(
        runner_supported(),
        cfg!(all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        ))
    );
}
