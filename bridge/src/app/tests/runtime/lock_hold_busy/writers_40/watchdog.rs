use super::*;
use std::sync::{mpsc, OnceLock};
use tokio::sync::oneshot;

const EXIT_GRACE: Duration = Duration::from_secs(2);
const WATCHDOG_REPORT: &str = "CLIENT_WAITS_40_WATCHDOG ";
const FAILURE_CODE: i32 = 101;

struct Progress {
    samples: PhaseSamples,
    logs: Vec<SessionLog>,
    rounds: usize,
    started: Instant,
}

/// Keep cancellation outside Tokio so it stays armed through runtime teardown,
/// including when a panic is waiting for a blocking worker to finish.
pub(super) fn with_runtime(work: impl AsyncFnOnce(&mut Option<mpsc::Sender<()>>)) {
    let mut cancel = None;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(work(&mut cancel));
    drop(runtime);
    drop(cancel);
}

/// Arm before building the fixture. The installer adds operation counts once
/// the fixture exists. Keep the cancellation sender through runtime teardown.
pub(super) fn start(
    started: Instant,
    limit: Duration,
    rounds: usize,
) -> (
    mpsc::Sender<()>,
    oneshot::Receiver<Value>,
    impl FnOnce(&Busy),
) {
    let installed = Arc::new(OnceLock::<Progress>::new());
    let reporter = Arc::clone(&installed);
    let (cancel, timeout) = start_deadline(
        move || {
            reporter.get().map_or_else(
                || json!({"stage": "fixture_setup", "elapsed_ms": millis(started.elapsed())}),
                Progress::report,
            )
        },
        limit,
    );
    let install = move |busy: &Busy| {
        assert!(installed
            .set(Progress {
                samples: busy.samples.clone(),
                logs: busy.logs.clone(),
                rounds,
                started,
            })
            .is_ok());
    };
    (cancel, timeout, install)
}

fn start_deadline(
    progress: impl FnOnce() -> Value + Send + 'static,
    limit: Duration,
) -> (mpsc::Sender<()>, oneshot::Receiver<Value>) {
    let (cancel, stop) = mpsc::channel();
    let (report, timeout) = oneshot::channel();
    std::thread::spawn(move || {
        if stop.recv_timeout(limit) != Err(mpsc::RecvTimeoutError::Timeout) {
            return;
        }
        // Keep the exit deadline independent of the locks needed to report.
        std::thread::spawn(move || {
            let progress = progress();
            eprintln!("{WATCHDOG_REPORT}{progress}");
            let _ = report.send(progress);
        });
        if stop.recv_timeout(EXIT_GRACE) == Err(mpsc::RecvTimeoutError::Timeout) {
            std::process::exit(FAILURE_CODE);
        }
    });
    (cancel, timeout)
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
            "elapsed_ms": millis(self.started.elapsed()),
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
        started: Instant::now(),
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

#[test]
fn watchdog_exits_with_a_stuck_blocking_worker() {
    assert_probe_exits("worker");
}

#[test]
fn watchdog_exits_with_the_app_mutex_held() {
    assert_probe_exits("mutex");
}

fn assert_probe_exits(mode: &str) {
    use std::process::{Command, Stdio};

    let temp = tempfile::tempdir().unwrap();
    let (_, module) = module_path!().split_once("::").unwrap();
    let test_name = format!("{module}::watchdog_stuck_child");
    let started = Instant::now();
    let mut child = Command::new(test_bridge_exe())
        .args(["--ignored", "--exact", &test_name, "--nocapture"])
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
        std::thread::sleep(Duration::from_millis(10));
    }
    let output = child.wait_with_output().unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(FAILURE_CODE), "{mode}: {stderr}");
    let report = stderr
        .lines()
        .find_map(|line| line.strip_prefix(WATCHDOG_REPORT))
        .unwrap_or_else(|| panic!("{mode} probe did not report:\n{stderr}"));
    let report: Value = serde_json::from_str(report).unwrap();
    assert!(report["elapsed_ms"].is_number(), "{mode}: {report}");
    // Libtest also uses exit code 101 on a panic. A forced exit skips its summary.
    assert!(!String::from_utf8_lossy(&output.stdout).contains("test result:"));
}

#[test]
#[ignore = "child of the watchdog exit probes"]
fn watchdog_stuck_child() {
    let Ok(mode) = std::env::var(PROBE_ENV) else {
        return;
    };
    with_runtime(async |cancel| match mode.as_str() {
        "worker" => block_runtime_shutdown(cancel).await,
        "mutex" => block_on_app_mutex(cancel).await,
        _ => panic!("unknown watchdog probe {mode}"),
    });
}

async fn block_runtime_shutdown(cancel: &mut Option<mpsc::Sender<()>>) {
    let (running, started) = oneshot::channel();
    tokio::task::spawn_blocking(move || {
        running.send(()).unwrap();
        park_forever();
    });
    started.await.unwrap();
    let report = start_probe(cancel).await.unwrap();
    panic!("watchdog reported while a Tokio blocking worker was stuck: {report}");
}

async fn block_on_app_mutex(cancel: &mut Option<mpsc::Sender<()>>) {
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
    std::thread::spawn(move || {
        let _guard = holder.lock().unwrap();
        holding.send(()).unwrap();
        park_forever();
    });
    held.await.unwrap();
    let expired = start_probe(cancel);
    tokio::select! {
        biased;
        () = async { drop(app.lock().unwrap()); } => panic!("the holder released AppState"),
        report = expired => panic!("the blocked task polled the watchdog: {report:?}"),
    }
}

fn start_probe(cancel: &mut Option<mpsc::Sender<()>>) -> oneshot::Receiver<Value> {
    let (sender, timeout, _) = start(Instant::now(), PROBE_LIMIT, 1);
    *cancel = Some(sender);
    timeout
}

fn park_forever() {
    loop {
        std::thread::park();
    }
}
