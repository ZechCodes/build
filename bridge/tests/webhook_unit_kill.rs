//! A bridge killed mid-script must not leave the script's background
//! children behind (#1524). The script's own process dies with the bridge
//! (parent-death `SIGKILL`), but that setting is not inherited across a
//! fork: a child the script put in the background lives on. Only the
//! bridge unit's `KillMode=control-group` ends it, when the manager
//! collects the dead main process before restarting the unit.
//!
//! This asks the user's real systemd, with the installed unit's restart and
//! kill settings (`service::systemd`: `Restart=on-failure`, no `KillMode=`,
//! so `control-group`; the restart delay is shortened here). The stand-in
//! bridge is this test binary, re-run as [`stand_in_bridge`]: it pins a
//! script and runs it through the real `ScriptStore::run`, the confinement
//! the runner uses, against a scratch directory and no bridge state. The
//! runner, inbox and socket are not in the unit; the in-process crash case
//! in `app::tests::webhook_end_to_end` covers what they do after a restart.
//!
//! Ignored by default: run with `cargo test --test webhook_unit_kill --
//! --ignored`. Skipped, with a line, where there is no user manager.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use build_bridge::webhook_handler::{DeliveryId, HandlerLimits, ScriptStore, WebhookRequest};

const CHILD_ENV: &str = "BUILD_WEBHOOK_UNIT_DIR";
const CHILD_TEST: &str = "stand_in_bridge";

fn user_manager_answers() -> bool {
    let answers = |program: &str, args: &[&str]| {
        Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    };
    answers("systemctl", &["--user", "show-environment"]) && answers("systemd-run", &["--version"])
}

fn systemctl(args: &[&str]) -> bool {
    Command::new("systemctl")
        .arg("--user")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn wait_until(what: &str, limit: Duration, done: impl Fn() -> bool) {
    let started = Instant::now();
    while !done() {
        assert!(started.elapsed() < limit, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Whether `pid` is a live (not zombie) process.
fn alive(pid: i32) -> bool {
    let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
        return false;
    };
    // The state follows the parenthesised command name.
    let state = stat.rsplit_once(')').map(|(_, rest)| rest.trim_start());
    !matches!(state.and_then(|rest| rest.chars().next()), Some('Z' | 'X'))
}

fn read_pid(path: &Path) -> i32 {
    std::fs::read_to_string(path)
        .unwrap()
        .trim()
        .parse()
        .unwrap()
}

/// The script: a background child that records its pid, then a wait. The
/// pid files are written whole (`mv`), so a reader never sees half a pid.
fn script(dir: &Path) -> String {
    let note = |name: &str, value: &str| {
        let path = dir.join(name);
        format!(
            "echo {value} > '{tmp}' && mv '{tmp}' '{path}'",
            tmp = path.with_extension("tmp").display(),
            path = path.display()
        )
    };
    format!(
        "#!/bin/sh\ncat >/dev/null\nsleep 600 &\n{}\n{}\nsleep 600\n",
        note("background.pid", "$!"),
        note("script.pid", "$$")
    )
}

/// Whether any process is left in the process group `group`.
fn group_alive(group: i32) -> bool {
    // SAFETY: signal 0 only asks whether the group has a member.
    unsafe { libc::kill(-group, 0) == 0 }
}

/// The script's process group (the runner makes the script its leader),
/// killed however the test ends: the background child and the script's
/// own foreground child, both of which outlive a bridge killed outside a
/// unit.
struct ScriptGroup(i32);

impl Drop for ScriptGroup {
    fn drop(&mut self) {
        // SAFETY: signalling the process group of a script this test started.
        unsafe { libc::kill(-self.0, libc::SIGKILL) };
    }
}

/// The stand-in bridge's process, started by the tests below with
/// [`CHILD_ENV`] naming a scratch directory; does nothing otherwise.
///
/// The first start pins the script and runs it, blocking until killed.
/// A restart only notes that it started and waits, so it never runs a
/// second script; it exits on its own after a minute.
#[test]
#[ignore = "started by the tests below"]
fn stand_in_bridge() {
    let Some(dir) = std::env::var_os(CHILD_ENV).map(PathBuf::from) else {
        return;
    };
    let started = dir.join("started");
    if started.exists() {
        std::fs::write(dir.join("restarted"), std::process::id().to_string()).unwrap();
        std::thread::sleep(Duration::from_secs(60));
        return;
    }
    std::fs::write(&started, std::process::id().to_string()).unwrap();
    let source = dir.join("handler.sh");
    std::fs::write(&source, script(&dir)).unwrap();
    let scripts = ScriptStore::open(&dir.join("scripts")).unwrap();
    let revision = scripts.pin(&source).unwrap();
    let request = WebhookRequest::new(
        DeliveryId::new("dlv_1").unwrap(),
        b"{}".to_vec(),
        jiff::Timestamp::now(),
        Vec::new(),
    )
    .unwrap();
    let limits = HandlerLimits::new(Duration::from_secs(120), 4_096).unwrap();
    let _ = scripts.run(&revision, &request, &limits);
    std::fs::write(dir.join("script-returned"), "").unwrap();
}

fn child_args() -> [&'static str; 5] {
    [
        "--exact",
        CHILD_TEST,
        "--ignored",
        "--nocapture",
        "--test-threads=1",
    ]
}

/// A transient user service carrying the installed unit's restart and kill
/// settings; stopped and reset however the test ends.
struct Unit {
    name: String,
}

impl Unit {
    fn start(dir: &Path) -> Self {
        let unit = Self {
            name: format!("build-test-1524-webhook-{}.service", std::process::id()),
        };
        let exe = std::env::current_exe().unwrap();
        let started = Command::new("systemd-run")
            .args(["--user", "--quiet", "--unit", &unit.name])
            .args([
                "--property=Restart=on-failure",
                "--property=RestartSec=200ms",
                "--property=KillMode=control-group",
                "--property=TimeoutStopSec=5s",
            ])
            .arg(format!("--setenv={CHILD_ENV}={}", dir.display()))
            .arg(exe)
            .args(child_args())
            .stdin(Stdio::null())
            .status()
            .expect("systemd-run runs");
        assert!(started.success(), "the stand-in bridge unit started");
        unit
    }

    fn main_pid(&self) -> i32 {
        let shown = Command::new("systemctl")
            .args([
                "--user",
                "show",
                "--property=MainPID",
                "--value",
                &self.name,
            ])
            .stdin(Stdio::null())
            .output()
            .expect("systemctl shows the unit");
        String::from_utf8(shown.stdout)
            .unwrap()
            .trim()
            .parse()
            .unwrap()
    }
}

impl Drop for Unit {
    fn drop(&mut self) {
        systemctl(&["stop", &self.name]);
        systemctl(&["reset-failed", &self.name]);
    }
}

/// The scripts' pids once the first run has started its background child.
fn running_script(dir: &Path) -> (i32, i32) {
    let background = dir.join("background.pid");
    let script = dir.join("script.pid");
    wait_until("the script to start", Duration::from_secs(30), || {
        background.exists() && script.exists()
    });
    let pids = (read_pid(&script), read_pid(&background));
    assert!(alive(pids.0) && alive(pids.1), "the script is running");
    pids
}

/// #1524: the bridge unit's main process is killed mid-script; the manager
/// restarts the unit, and by then nothing the script started is left.
#[test]
#[ignore = "asks the user's systemd; run with --ignored"]
fn a_killed_bridge_unit_leaves_no_script_background_child() {
    if !user_manager_answers() {
        eprintln!("skipped: no user systemd manager to ask");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let unit = Unit::start(dir.path());
    let (script, background) = running_script(dir.path());
    let group = ScriptGroup(script);
    let bridge = read_pid(&dir.path().join("started"));
    assert_eq!(
        unit.main_pid(),
        bridge,
        "the stand-in is the unit's main pid"
    );

    assert!(systemctl(&[
        "kill",
        "--signal=KILL",
        "--kill-whom=main",
        &unit.name
    ]));
    let restarted = dir.path().join("restarted");
    wait_until("the unit to restart", Duration::from_secs(30), || {
        restarted.exists()
    });

    assert!(!alive(script), "the script ({script}) outlived the bridge");
    assert!(
        !alive(background),
        "the script's background child ({background}) outlived the bridge unit's restart"
    );
    wait_until(
        "the rest of the script's process group to be gone",
        Duration::from_secs(5),
        || !group_alive(script),
    );
    assert_ne!(read_pid(&restarted), bridge, "a new main process");
    assert!(!dir.path().join("script-returned").exists());
    drop(group);
    drop(unit);
}

/// The residual without a unit: the same bridge killed as a plain process.
/// The script itself still dies (parent-death `SIGKILL`), but its
/// background child survives; only the unit's cgroup reaches it.
#[test]
#[ignore = "documents the residual outside a unit; run with --ignored"]
fn outside_a_unit_a_killed_bridge_leaves_the_background_child_running() {
    let dir = tempfile::tempdir().unwrap();
    let mut bridge = Command::new(std::env::current_exe().unwrap());
    bridge
        .args(child_args())
        .env(CHILD_ENV, dir.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null());
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("BRIDGE_") {
            bridge.env_remove(key);
        }
    }
    let mut bridge = bridge.spawn().expect("the stand-in bridge starts");
    let (script, background) = running_script(dir.path());
    let _group = ScriptGroup(script);

    bridge.kill().unwrap();
    bridge.wait().unwrap();
    wait_until("the script to die", Duration::from_secs(10), || {
        !alive(script)
    });
    std::thread::sleep(Duration::from_millis(500));

    assert!(
        alive(background),
        "the background child ({background}) died without a unit"
    );
}
