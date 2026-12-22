use super::*;
use std::io::Write;
use std::sync::{mpsc, OnceLock};
use std::thread::{self, JoinHandle};
use tokio::sync::oneshot;

const EXIT_GRACE: Duration = Duration::from_secs(2);
const FALLBACK_WRITE_LIMIT: Duration = Duration::from_millis(250);
const WATCHDOG_REPORT: &str = "CLIENT_WAITS_40_WATCHDOG ";
const WATCHDOG_FALLBACK: &str = "CLIENT_WAITS_40_WATCHDOG_EXIT ";
const FAILURE_CODE: i32 = 101;

#[derive(Clone, Copy)]
struct Deadlines {
    setup: Duration,
    idle: Duration,
    teardown: Duration,
    total: Duration,
}

const RUN_DEADLINES: Deadlines = Deadlines {
    setup: Duration::from_secs(120),
    idle: Duration::from_secs(120),
    teardown: Duration::from_secs(30),
    total: Duration::from_secs(900),
};

#[derive(Clone, Copy)]
enum Stage {
    FixtureSetup,
    Workload,
    Teardown,
}

impl Stage {
    fn label(self) -> &'static str {
        match self {
            Self::FixtureSetup => "fixture_setup",
            Self::Workload => "workload",
            Self::Teardown => "teardown",
        }
    }
}

enum Event {
    Enter(Stage, Instant),
    Finish(Instant),
}

#[derive(Clone, Copy)]
struct Expiry {
    stage: Stage,
    reason: &'static str,
    started: Instant,
}

struct Progress {
    samples: PhaseSamples,
    logs: Vec<SessionLog>,
    rounds: usize,
}

pub(super) fn with_runtime(work: impl AsyncFnOnce(&mut Run)) {
    with_runtime_limits(RUN_DEADLINES, work);
}

fn with_runtime_limits(limits: Deadlines, work: impl AsyncFnOnce(&mut Run)) {
    let mut watchdog = Run::start(limits);
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap();
    let teardown = RuntimeTeardown(&mut watchdog);
    runtime.block_on(work(teardown.0));
    drop(teardown);
    drop(runtime);
}

/// If work panics, transition before Tokio waits for its blocking workers.
struct RuntimeTeardown<'a>(&'a mut Run);

impl Drop for RuntimeTeardown<'_> {
    fn drop(&mut self) {
        self.0.begin_teardown();
    }
}

pub(super) struct Run {
    events: mpsc::Sender<Event>,
    expired: Option<oneshot::Receiver<Value>>,
    installed: Arc<OnceLock<Progress>>,
    supervisor: Option<JoinHandle<()>>,
    teardown_started: bool,
}

impl Run {
    fn start(limits: Deadlines) -> Self {
        let started = Instant::now();
        let installed = Arc::new(OnceLock::<Progress>::new());
        let diagnostics = Arc::clone(&installed);
        let (events, control) = mpsc::channel();
        let (report, expired) = oneshot::channel();
        let supervisor = thread::spawn(move || {
            if let Some(expiry) = wait_for_expiry(limits, started, &control, &diagnostics) {
                exit_after_report(expiry, report, move || {
                    diagnostics
                        .get()
                        .map_or_else(|| json!({}), Progress::report)
                });
            }
        });
        Self {
            events,
            expired: Some(expired),
            installed,
            supervisor: Some(supervisor),
            teardown_started: false,
        }
    }

    pub(super) fn install_progress(&self, busy: &Busy, rounds: usize) {
        assert!(self
            .installed
            .set(Progress {
                samples: busy.samples.clone(),
                logs: busy.logs.clone(),
                rounds,
            })
            .is_ok());
    }

    pub(super) fn begin_workload(&mut self) -> oneshot::Receiver<Value> {
        let expired = self.expired.take().expect("workload starts once");
        let _ = self
            .events
            .send(Event::Enter(Stage::Workload, Instant::now()));
        expired
    }

    pub(super) fn begin_teardown(&mut self) {
        if !self.teardown_started {
            let _ = self
                .events
                .send(Event::Enter(Stage::Teardown, Instant::now()));
            self.teardown_started = true;
        }
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = self.events.send(Event::Finish(Instant::now()));
        if let Some(supervisor) = self.supervisor.take() {
            // An already-expired trial must fail even if cleanup finished
            // while the supervisor was waiting for the detailed report.
            let _ = supervisor.join();
        }
    }
}

fn wait_for_expiry(
    limits: Deadlines,
    started: Instant,
    control: &mpsc::Receiver<Event>,
    installed: &OnceLock<Progress>,
) -> Option<Expiry> {
    let mut stage = Stage::FixtureSetup;
    let mut entered = started;
    let next_deadline = |stage, entered| {
        let latest = installed
            .get()
            .and_then(|progress| progress.samples.last_completion());
        limits.next_deadline(started, stage, entered, latest)
    };
    loop {
        let (deadline, _) = next_deadline(stage, entered);
        let event = control.recv_timeout(deadline.saturating_duration_since(Instant::now()));
        let checked_at = match event {
            Ok(Event::Enter(_, at) | Event::Finish(at)) => at,
            Err(mpsc::RecvTimeoutError::Timeout) => Instant::now(),
            Err(mpsc::RecvTimeoutError::Disconnected) => return None,
        };
        // Recheck the heartbeat before acting on the old wakeup time.
        let (deadline, reason) = next_deadline(stage, entered);
        if checked_at >= deadline {
            return Some(Expiry {
                stage,
                reason,
                started,
            });
        }
        match event {
            Ok(Event::Enter(next, at)) => (stage, entered) = (next, at),
            Ok(Event::Finish(_)) => return None,
            Err(_) => {}
        }
    }
}

impl Deadlines {
    fn next_deadline(
        self,
        started: Instant,
        stage: Stage,
        entered: Instant,
        latest: Option<Instant>,
    ) -> (Instant, &'static str) {
        let (limit, reason) = match stage {
            Stage::FixtureSetup => (entered + self.setup, "setup_timeout"),
            Stage::Workload => (
                entered.max(latest.unwrap_or(entered)) + self.idle,
                "no_progress",
            ),
            Stage::Teardown => (entered + self.teardown, "teardown_timeout"),
        };
        let absolute = started + self.total;
        if absolute <= limit {
            (absolute, "total_timeout")
        } else {
            (limit, reason)
        }
    }
}

fn exit_after_report(
    expiry: Expiry,
    report: oneshot::Sender<Value>,
    detail: impl FnOnce() -> Value + Send + 'static,
) -> ! {
    // Only the reporter takes diagnostic locks, and stderr bypasses libtest capture.
    let _ = thread::Builder::new().spawn(move || {
        let mut progress = detail();
        progress["elapsed_ms"] = json!(millis(expiry.started.elapsed()));
        progress["stage"] = json!(expiry.stage.label());
        progress["reason"] = json!(expiry.reason);
        let _ = std::io::stderr().write_all(format!("{WATCHDOG_REPORT}{progress}\n").as_bytes());
        let _ = report.send(progress);
    });
    thread::sleep(EXIT_GRACE);

    // A wedged diagnostic lock cannot hide the reason for exit. Bound even
    // this write in case stderr is locked or its pipe stops draining.
    let (written, wait) = mpsc::channel();
    let _ = thread::Builder::new().spawn(move || {
        let line = format!(
            "{WATCHDOG_FALLBACK}stage={} reason={} elapsed_ms={:.0}\n",
            expiry.stage.label(),
            expiry.reason,
            millis(expiry.started.elapsed()),
        );
        let _ = std::io::stderr().write_all(line.as_bytes());
        let _ = written.send(());
    });
    let _ = wait.recv_timeout(FALLBACK_WRITE_LIMIT);
    std::process::exit(FAILURE_CODE);
}

impl Progress {
    fn report(&self) -> Value {
        let (counts, last_completion) = self.samples.completion_counts();
        let rpc = RPC_METHODS
            .iter()
            .filter_map(|method| counts.get(*method))
            .map(|&(client, reconnect)| client.saturating_sub(reconnect))
            .sum::<usize>();
        let mcp = CONTROL_TOOLS
            .iter()
            .filter_map(|tool| counts.get(&format!("mcp.control:{tool}")))
            .map(|&(client, _)| client)
            .sum::<usize>();
        let reconnect = counts
            .values()
            .map(|&(_, reconnect)| reconnect)
            .sum::<usize>();
        let status = counts
            .get("agent.poll_status")
            .map_or(0, |&(client, _)| client);
        let handoffs = self
            .logs
            .iter()
            .map(|log| {
                let turns = log.turns();
                (0..self.rounds)
                    .filter(|round| {
                        let marker = format!("busy handoff {round}");
                        turns.iter().any(|turn| turn.contains(&marker))
                    })
                    .count()
            })
            .sum::<usize>();
        json!({
            "ms_since_last_reply_status_or_delivery_frame": last_completion.map(|at| millis(at.elapsed())),
            "active_frames": self.samples.active_frames(),
            "mcp_calls": progress(mcp, RUNNING * self.rounds * CONTROL_TOOLS.len()),
            "client_rpcs": progress(rpc, 1 + RPC_METHODS.len() * RPC_SAMPLES),
            "reconnect": progress(reconnect, reconnect::RESUME_METHODS.len()),
            "status": progress(status, RUNNING * STATUS_OBSERVATIONS_PER_AGENT),
            "handoffs": progress(handoffs, RUNNING * self.rounds),
        })
    }
}

fn progress(completed: usize, expected: usize) -> Value {
    json!({"completed": completed, "outstanding": expected.saturating_sub(completed)})
}

#[test]
fn watchdog_groups_completions_and_preserves_outstanding_counts() {
    let samples = PhaseSamples::default();
    samples.record_client_total("user.present", Duration::ZERO);
    samples.record_reconnect_total("user.present", Duration::ZERO);
    samples.record_client_total("mcp.control:set_topic", Duration::ZERO);
    samples.record_client_total("agent.poll_status", Duration::ZERO);
    let report = Progress {
        samples,
        logs: Vec::new(),
        rounds: 1,
    }
    .report();
    assert_eq!(
        report["client_rpcs"],
        json!({"completed":1,"outstanding":40})
    );
    assert_eq!(report["reconnect"], json!({"completed":1,"outstanding":3}));
    assert_eq!(
        report["mcp_calls"],
        json!({"completed":1,"outstanding":279})
    );
    assert_eq!(report["status"], json!({"completed":1,"outstanding":79}));
    assert_eq!(report["handoffs"], json!({"completed":0,"outstanding":40}));
    assert!(report["ms_since_last_reply_status_or_delivery_frame"].is_number());
}

const PROBE_ENV: &str = "BUILD_TIMING_WATCHDOG_PROBE";
const PROBE_LIMIT: Duration = Duration::from_millis(100);
const PROBE_PATIENCE: Duration = Duration::from_secs(10);
const PROGRESS_PROBE_IDLE: Duration = Duration::from_secs(1);
const PROBE_DEADLINES: Deadlines = Deadlines {
    setup: Duration::from_secs(5),
    idle: PROBE_LIMIT,
    teardown: PROBE_LIMIT,
    total: Duration::from_secs(6),
};

#[test]
fn watchdog_exits_with_a_stuck_blocking_worker() {
    assert_deadline_probe("worker", "teardown", "teardown_timeout");
}

#[test]
fn watchdog_exits_with_the_app_mutex_held() {
    assert_deadline_probe("mutex", "workload", "no_progress");
}

#[test]
fn watchdog_covers_stuck_fixture_setup() {
    assert_deadline_probe("setup", "fixture_setup", "setup_timeout");
}

#[test]
fn watchdog_reports_a_fallback_if_diagnostics_block() {
    let output = run_probe("report");
    let stderr = assert_hard_exit("report", &output);
    assert!(!stderr.contains(WATCHDOG_REPORT), "{stderr}");
    assert!(stderr.contains("CLIENT_WAITS_40_WATCHDOG_EXIT stage=workload reason=no_progress"));
}

#[test]
fn watchdog_lets_a_slow_workload_keep_making_progress() {
    let output = run_probe("progress");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stderr}");
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    assert!(!stderr.contains("CLIENT_WAITS_40_WATCHDOG"), "{stderr}");
}

#[test]
fn watchdog_total_cap_overrides_a_recent_completion_and_teardown() {
    let started = Instant::now();
    let cap = started + RUN_DEADLINES.total;
    let just_completed = cap - Duration::from_secs(1);
    for stage in [Stage::Workload, Stage::Teardown] {
        assert_eq!(
            RUN_DEADLINES.next_deadline(started, stage, just_completed, Some(just_completed)),
            (cap, "total_timeout")
        );
    }
}

fn assert_deadline_probe(mode: &str, stage: &str, reason: &str) {
    let output = run_probe(mode);
    let stderr = assert_hard_exit(mode, &output);
    let report = stderr
        .lines()
        .find_map(|line| line.strip_prefix(WATCHDOG_REPORT))
        .unwrap_or_else(|| panic!("{mode} probe did not report:\n{stderr}"));
    let report: Value = serde_json::from_str(report).unwrap();
    assert!(report["elapsed_ms"].is_number(), "{mode}: {report}");
    assert_eq!(report["stage"], stage);
    assert_eq!(report["reason"], reason);
    assert!(stderr.contains(&format!("{WATCHDOG_FALLBACK}stage={stage} reason={reason}")));
}

fn assert_hard_exit<'a>(mode: &str, output: &'a std::process::Output) -> std::borrow::Cow<'a, str> {
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(FAILURE_CODE), "{mode}: {stderr}");
    // Libtest also uses exit code 101 on a panic. A forced exit skips its summary.
    assert!(!String::from_utf8_lossy(&output.stdout).contains("test result:"));
    stderr
}

fn run_probe(mode: &str) -> std::process::Output {
    use std::process::{Command, Stdio};

    let temp = tempfile::tempdir().unwrap();
    let (_, module) = module_path!().split_once("::").unwrap();
    let test_name = format!("{module}::watchdog_stuck_child");
    let started = Instant::now();
    let mut child = Command::new(test_bridge_exe())
        .args(["--ignored", "--exact", &test_name])
        .env(PROBE_ENV, mode)
        .current_dir(temp.path())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    while child.try_wait().unwrap().is_none() {
        if started.elapsed() >= PROBE_PATIENCE {
            let _ = child.kill();
            let output = child.wait_with_output().unwrap();
            panic!(
                "{mode} probe hung:\n{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        thread::sleep(Duration::from_millis(10));
    }
    child.wait_with_output().unwrap()
}

#[test]
#[ignore = "child of the watchdog exit probes"]
fn watchdog_stuck_child() {
    let Ok(mode) = std::env::var(PROBE_ENV) else {
        return;
    };
    let limits = match mode.as_str() {
        "setup" => Deadlines {
            setup: PROBE_LIMIT,
            ..PROBE_DEADLINES
        },
        "progress" => Deadlines {
            idle: PROGRESS_PROBE_IDLE,
            ..PROBE_DEADLINES
        },
        _ => PROBE_DEADLINES,
    };
    with_runtime_limits(limits, async |watchdog| match mode.as_str() {
        "worker" => block_runtime_shutdown().await,
        "mutex" => block_on_app_mutex(watchdog).await,
        "setup" => park_forever(),
        "report" => block_report(),
        "progress" => keep_completing(watchdog).await,
        _ => panic!("unknown watchdog probe {mode}"),
    });
}

async fn block_runtime_shutdown() {
    let (running, started) = oneshot::channel();
    tokio::task::spawn_blocking(move || {
        running.send(()).unwrap();
        park_forever();
    });
    started.await.unwrap();
}

async fn block_on_app_mutex(watchdog: &mut Run) {
    let root = std::env::current_dir().unwrap();
    let context = crate::harness::HarnessContext::resolved(
        root.join("watchdog-unused.sock"),
        root.join("state"),
    )
    .unwrap();
    let app = Arc::new(AppMutex::new(
        crate::app::AppState::new_unrooted_configured(
            root.join("worktrees"),
            "main",
            true,
            context,
        ),
    ));
    let (holding, held) = oneshot::channel();
    let holder = Arc::clone(&app);
    thread::spawn(move || {
        let _guard = holder.lock().unwrap();
        holding.send(()).unwrap();
        park_forever();
    });
    held.await.unwrap();
    let expired = watchdog.begin_workload();
    tokio::select! {
        biased;
        () = async { drop(app.lock().unwrap()); } => panic!("the holder released AppState"),
        report = expired => panic!("the blocked task polled the watchdog: {report:?}"),
    }
}

fn block_report() -> ! {
    let diagnostics = Arc::new(std::sync::Mutex::new(()));
    let blocked = Arc::clone(&diagnostics);
    let _held = diagnostics.lock().unwrap();
    let (report, _expired) = oneshot::channel();
    let expiry = Expiry {
        stage: Stage::Workload,
        reason: "no_progress",
        started: Instant::now(),
    };
    exit_after_report(expiry, report, move || {
        drop(blocked.lock().unwrap());
        unreachable!("the diagnostic lock was released");
    });
}

async fn keep_completing(watchdog: &mut Run) {
    let samples = PhaseSamples::default();
    assert!(watchdog
        .installed
        .set(Progress {
            samples: samples.clone(),
            logs: Vec::new(),
            rounds: 1,
        })
        .is_ok());
    let _expired = watchdog.begin_workload();
    let started = Instant::now();
    while started.elapsed() < PROGRESS_PROBE_IDLE * 2 {
        samples.record_client_total("user.present", Duration::ZERO);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn park_forever() -> ! {
    loop {
        thread::park();
    }
}
