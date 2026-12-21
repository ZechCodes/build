use super::*;
use crate::priority::{ChildKind, ChildPlacement};
use crate::pty::{HarnessSpec, PtySession};
use std::fs;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

const SOFT: libc::rlim_t = 131_072;
const HARD: libc::rlim_t = 262_144;
const FILTER: &str = "00000013";

#[test]
fn hosted_core_dump_policy_preserves_ordinary_children_and_proc_access() {
    run_fixture("normal");
}

#[test]
fn hosted_core_dump_policy_accepts_zero_launch_hard_limit_and_warns() {
    let output = run_fixture("zero-hard");
    assert!(String::from_utf8_lossy(&output.stderr).contains("hard RLIMIT_CORE is 0"));
}

#[test]
fn hosted_core_dump_policy_times_each_fork_of_an_ordinary_child() {
    run_fixture("fork-timing");
}

#[test]
fn hosted_core_dump_policy_spawns_ordinary_children_without_forking_the_bridge() {
    run_fixture("no-fork");
}

#[test]
fn hosted_core_dump_policy_keeps_not_found_for_missing_programs() {
    run_fixture("not-found");
}

#[test]
fn restore_shim_refuses_malformed_arguments_without_starting() {
    for args in [
        &["__core-restore"][..],
        &["__core-restore", "1", "2", "0x13", "--"],
        &["__core-restore", "x", "2", "0x13", "--", "/bin/true"],
        &["__core-restore", "1", "2", "13", "--", "/bin/true"],
        &["__core-restore", "1", "2", "0x13", "/bin/true"],
    ] {
        let output = this_test_binary(args).output().unwrap();
        assert_eq!(output.status.code(), Some(125), "{args:?}");
        assert_eq!(
            output.stderr, b"build-bridge: malformed core-restore arguments\n",
            "{args:?}"
        );
        assert!(output.stdout.is_empty(), "never starts the test harness");
    }
}

#[test]
fn restore_shim_reports_a_program_it_cannot_run() {
    let output = this_test_binary(&[
        "__core-restore",
        "0",
        "0",
        "0x0",
        "--",
        "/nonexistent/program",
    ])
    .output()
    .unwrap();
    assert_eq!(output.status.code(), Some(127));
    assert_eq!(
        output.stderr,
        b"build-bridge: cannot run the requested program\n"
    );
}

#[test]
fn restore_shim_waits_out_a_program_still_open_for_writing() {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let scratch = tempfile::tempdir().unwrap();
    let script = scratch.path().join("script");
    let mut writer = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o755)
        .open(&script)
        .unwrap();
    writer.write_all(b"#!/bin/sh\nexit 0\n").unwrap();
    let mut shim = this_test_binary(&["__core-restore", "0", "0", "0x0", "--"]);
    let shim = shim.arg(&script).spawn().unwrap();
    std::thread::sleep(Duration::from_millis(30));
    drop(writer);
    let output = shim.wait_with_output().unwrap();
    assert!(output.status.success(), "{output:?}");
}

#[test]
fn hosted_core_dump_policy_clamps_children_to_a_lowered_hard_limit() {
    run_fixture("lowered-hard");
    run_fixture("lowered-zero");
}

fn run_fixture(mode: &str) -> std::process::Output {
    let scratch = tempfile::tempdir().unwrap();
    let output = this_test_binary(&[
        "--exact",
        "core_dump::tests::core_dump_policy_fixture",
        "--ignored",
        "--nocapture",
    ])
    .env("CORE_POLICY_FIXTURE", scratch.path())
    .env("CORE_POLICY_MODE", mode)
    .env("XDG_RUNTIME_DIR", scratch.path())
    .output()
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

fn this_test_binary(args: &[&str]) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command.args(args);
    command
}

#[test]
#[ignore = "isolated child of hosted_core_dump_policy_preserves_ordinary_children_and_proc_access"]
fn core_dump_policy_fixture() {
    let scratch = std::env::var_os("CORE_POLICY_FIXTURE").unwrap();
    let scratch = Path::new(&scratch);
    match std::env::var("CORE_POLICY_MODE").unwrap().as_str() {
        "zero-hard" => return verify_zero_hard_policy(scratch),
        "lowered-hard" => return verify_lowered_hard_policy(scratch, SOFT / 2),
        "lowered-zero" => return verify_lowered_hard_policy(scratch, 0),
        "fork-timing" => return verify_fork_timing(),
        "no-fork" => return verify_spawn_without_fork(scratch),
        "not-found" => return verify_not_found(),
        _ => {}
    }
    verify_bridge_policy();
    verify_direct_and_git_children(scratch);
    verify_placed_children(scratch);
    verify_proc_access();
    verify_fork_without_exec();
}

fn verify_bridge_policy() {
    let initial = libc::rlimit {
        rlim_cur: SOFT,
        rlim_max: HARD,
    };
    // SAFETY: the initialized limit is read only; this disposable test lowers its own limits.
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_CORE, &initial) }, 0);
    fs::write("/proc/self/coredump_filter", "0x13").unwrap();
    protect_credentials().unwrap();
    protect_credentials().unwrap(); // repeated hosted startup must not capture zero as the default
    let limit = limits();
    assert_eq!((limit.rlim_cur, limit.rlim_max), (1, HARD));
    assert_eq!(
        fs::read_to_string("/proc/self/coredump_filter")
            .unwrap()
            .trim(),
        "00000000"
    );
    // SAFETY: PR_GET_DUMPABLE has no pointer arguments or memory effects.
    assert_eq!(unsafe { libc::prctl(libc::PR_GET_DUMPABLE) }, 1);
}

fn verify_direct_and_git_children(scratch: &Path) {
    let direct = scratch.join("direct");
    assert!(command("/bin/sh")
        .args(["-c", REPORT, "fixture"])
        .arg(&direct)
        .status()
        .unwrap()
        .success());
    assert_report(&direct);

    let git_child = scratch.join("git-child");
    let args = [
        std::ffi::OsStr::new("-c"),
        REPORT.as_ref(),
        "fixture".as_ref(),
        git_child.as_os_str(),
    ];
    let output = crate::git_process::run_command_with_deadline(
        "/bin/sh".as_ref(),
        scratch,
        &args,
        Duration::from_secs(5),
    )
    .unwrap();
    assert!(output.status.success());
    assert_report(&git_child);
}

fn verify_placed_children(scratch: &Path) {
    for kind in [ChildKind::Agent, ChildKind::Terminal] {
        let report = scratch.join(format!("pipe-{kind:?}"));
        let mut child = ChildPlacement::NiceOnly
            .spawn_command(
                kind,
                Path::new("/bin/sh"),
                &[
                    "-c".into(),
                    REPORT.into(),
                    "fixture".into(),
                    report.to_string_lossy().into_owned(),
                ],
                |command| {
                    command.stdin(Stdio::null()).stdout(Stdio::null());
                },
            )
            .unwrap();
        assert!(child.wait().unwrap().success());
        assert_report(&report);

        let report = scratch.join(format!("pty-{kind:?}"));
        let mut spec = HarnessSpec::new("/bin/sh")
            .arg("-c")
            .arg(REPORT)
            .arg("fixture")
            .arg(report.to_string_lossy());
        spec.kind = kind;
        let session = PtySession::spawn_placed(
            &spec,
            Some(scratch.to_path_buf()),
            portable_pty::PtySize::default(),
            ChildPlacement::NiceOnly,
        )
        .unwrap();
        assert!(session.exited_within(Duration::from_secs(5)));
        assert_report(&report);
    }
}

fn verify_proc_access() {
    // Both deploy verification and self-update must still open the actual running executable.
    let expected = command("sha256sum")
        .arg(std::env::current_exe().unwrap())
        .output()
        .unwrap();
    let output = command("sha256sum")
        .arg(format!("/proc/{}/exe", std::process::id()))
        .output()
        .unwrap();
    assert!(expected.status.success() && output.status.success());
    assert_eq!(&output.stdout[..64], &expected.stdout[..64]);
}

fn verify_fork_without_exec() {
    // A dependency may fork without exec: no deadlock or changed resource limits.
    // SAFETY: the child uses only raw, async-signal-safe calls and immediately exits.
    let pid = unsafe { libc::fork() };
    assert!(pid >= 0);
    if pid == 0 {
        let mut limit = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: the limit points to valid storage; _exit bypasses all Rust cleanup.
        unsafe {
            let ok = libc::getrlimit(libc::RLIMIT_CORE, &mut limit) == 0
                && limit.rlim_cur == SOFT
                && limit.rlim_max == HARD
                && libc::prctl(libc::PR_GET_DUMPABLE) == 0;
            libc::_exit(if ok { 0 } else { 1 });
        }
    }
    let mut status = 0;
    // SAFETY: status is writable and pid names this test's child.
    assert_eq!(unsafe { libc::waitpid(pid, &mut status, 0) }, pid);
    assert_eq!(status, 0);
    assert_eq!(limits().rlim_cur, 1);
}

fn verify_fork_timing() {
    protect_credentials().unwrap();
    let before = super::fork_timing::drain();
    assert!(before.is_empty(), "nothing forked through the hook yet");
    assert!(forked_command("/bin/true").status().unwrap().success());
    let forks = super::fork_timing::drain();
    assert_eq!(forks.len(), 1, "one fork through core_dump::forked_command");
    // SAFETY: gettid has no arguments and touches no memory.
    let tid = unsafe { libc::gettid() };
    assert_eq!(forks[0].tid, tid, "recorded on the forking thread");
    assert!(forks[0].parent_ns > forks[0].prepare_ns);
    assert!(super::fork_timing::drain().is_empty(), "drained once");
}

fn verify_spawn_without_fork(scratch: &Path) {
    verify_bridge_policy();
    assert!(super::fork_timing::drain().is_empty());
    for program in ["/bin/sh", "sh"] {
        let report = scratch.join(format!("spawned-{}", program.replace('/', "-")));
        let mut spawned = command(program);
        assert_eq!(
            super::program(&spawned),
            program,
            "callers still see the program"
        );
        let output = spawned
            .args(["-c", &format!("echo $$; {REPORT}"), "fixture"])
            .arg(&report)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let pid = output.id();
        let output = output.wait_with_output().unwrap();
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8_lossy(&output.stdout).trim(),
            pid.to_string(),
            "the program replaces the shim in the spawned process"
        );
        assert_report(&report);
    }
    let held = fs::File::open(scratch).unwrap();
    let pinned = scratch.join("pinned");
    let script = format!("{REPORT}; pwd -P > \"$1.cwd\"");
    let budget =
        crate::reclaim::Budget::new(1_000, Duration::from_secs(5), std::sync::Arc::default());
    let _ = crate::reclaim::GitProbe::command(
        "/bin/sh",
        &["-c", &script, "fixture", pinned.to_str().unwrap()],
    )
    .read_pinned(std::os::fd::AsRawFd::as_raw_fd(&held), &budget);
    assert_report(&pinned);
    assert_eq!(
        fs::read_to_string(scratch.join("pinned.cwd"))
            .unwrap()
            .trim(),
        scratch.canonicalize().unwrap().to_str().unwrap(),
        "the reading runs in the held directory"
    );
    assert!(
        super::fork_timing::drain().is_empty(),
        "core_dump::command and pinned reclaim readings spawn without fork"
    );
}

fn verify_not_found() {
    verify_bridge_policy();
    for program in ["build-bridge-missing-program", "/nonexistent/program"] {
        let error = command(program).spawn().unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound, "{program}");
    }
}

fn verify_zero_hard_policy(scratch: &Path) {
    set_limits(0, 0);
    fs::write("/proc/self/coredump_filter", "0x13").unwrap();
    protect_credentials().unwrap();
    assert_eq!((limits().rlim_cur, limits().rlim_max), (0, 0));
    verify_child_limits(scratch, 0, 0);
}

fn verify_lowered_hard_policy(scratch: &Path, hard: libc::rlim_t) {
    verify_bridge_policy();
    set_limits(1.min(hard), hard);
    verify_child_limits(scratch, SOFT.min(hard), hard);
    assert_eq!((limits().rlim_cur, limits().rlim_max), (1.min(hard), hard));
}

fn verify_child_limits(scratch: &Path, soft: libc::rlim_t, hard: libc::rlim_t) {
    let report = scratch.join("changed-limits");
    assert!(command("/bin/sh")
        .args(["-c", REPORT, "fixture"])
        .arg(&report)
        .status()
        .unwrap()
        .success());
    let text = fs::read_to_string(report).unwrap();
    let row = text
        .lines()
        .find(|line| line.starts_with("Max core file size"))
        .unwrap();
    let values: Vec<_> = row.split_whitespace().collect();
    assert_eq!(&values[4..6], &[soft.to_string(), hard.to_string()]);
    assert_eq!(text.lines().last().unwrap(), FILTER);
}

fn set_limits(soft: libc::rlim_t, hard: libc::rlim_t) {
    let limit = libc::rlimit {
        rlim_cur: soft,
        rlim_max: hard,
    };
    // SAFETY: only this disposable test actor's limits change; the structure is valid.
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_CORE, &limit) }, 0);
}

const REPORT: &str = "cat /proc/self/limits > \"$1\"; cat /proc/self/coredump_filter >> \"$1\"";

fn assert_report(path: &Path) {
    let text = fs::read_to_string(path).unwrap();
    let row = text
        .lines()
        .find(|line| line.starts_with("Max core file size"))
        .unwrap();
    let values: Vec<_> = row.split_whitespace().collect();
    assert_eq!(&values[4..6], &[SOFT.to_string(), HARD.to_string()]);
    assert_eq!(text.lines().last().unwrap(), FILTER);
}

fn limits() -> libc::rlimit {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: getrlimit writes only to the valid limit structure.
    assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_CORE, &mut limit) }, 0);
    limit
}
