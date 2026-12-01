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
    let scratch = tempfile::tempdir().unwrap();
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "core_dump::tests::core_dump_policy_fixture",
            "--ignored",
            "--nocapture",
        ])
        .env("CORE_POLICY_FIXTURE", scratch.path())
        .env("XDG_RUNTIME_DIR", scratch.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
#[ignore = "isolated child of hosted_core_dump_policy_preserves_ordinary_children_and_proc_access"]
fn core_dump_policy_fixture() {
    let scratch = std::env::var_os("CORE_POLICY_FIXTURE").unwrap();
    let scratch = Path::new(&scratch);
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
    assert_eq!((limit.rlim_cur, limit.rlim_max), (0, HARD));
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
    assert_eq!(limits().rlim_cur, 0);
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
