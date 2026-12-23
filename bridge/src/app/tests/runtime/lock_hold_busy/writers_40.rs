//! One writer workload for release timing, with a smaller seed in debug builds.
use super::*;
use crate::app::board::cache::DiffRefreshJob;
use crate::app::runtime::deferred::OffLockJob;
use crate::app::scopes::{trace::ScopeTraceRecord, ScopeTracePhase};
use crate::app::tests::session_control::{http_caller, HttpClient};
use crate::timing::{reservation_request_id, FrameClock};
use std::collections::{BTreeMap, BTreeSet};

mod watchdog;

const RUNNING: usize = 40;
const SINGLE_SEEN_ID: usize = RPC_SAMPLES;
const SEEN: &str = "entity.seen";
const TRACE_ENV: &str = "BUILD_TEST_SCOPE_TRACE";
const FRAME_PHASES: [&str; 9] = [
    "frame.total",
    "frame.held",
    "frame.permit_wait",
    "frame.queued",
    "frame.scope_wait",
    "frame.lock_wait",
    "frame.pool_wait",
    "frame.spawn_wait",
    "frame.unattributed",
];

#[derive(serde::Serialize)]
struct TrialLimits {
    total_hold_ms: f64,
    frame_hold_p95_ms: f64,
    longest_hold_ms: f64,
    client_lock_wait_ms: f64,
    client_scope_wait_ms: f64,
    client_total_ms: f64,
    client_queue_wait_ms: f64,
    agent_lock_wait_ms: f64,
    agent_scope_wait_ms: f64,
    agent_call_total_ms: f64,
    agent_write_permit_wait_ms: f64,
    get_task_total_ms: f64,
    reconnect_ms: f64,
    reconnect_queue_wait_ms: f64,
    agent_status_total_ms: f64,
    agent_delivery_total_ms: f64,
}

// Calibrated on the GitHub release timing job. Slower local machines can exceed
// these limits even in release builds. Debug builds report them without failing.
const LIMITS: TrialLimits = TrialLimits {
    total_hold_ms: 10_000.0,
    frame_hold_p95_ms: 25.0,
    longest_hold_ms: 100.0,
    client_lock_wait_ms: 100.0,
    client_scope_wait_ms: 400.0,
    client_total_ms: 500.0,
    client_queue_wait_ms: 400.0,
    agent_lock_wait_ms: 750.0,
    agent_scope_wait_ms: 1_250.0,
    agent_call_total_ms: 2_500.0,
    agent_write_permit_wait_ms: 2_500.0,
    get_task_total_ms: 50.0,
    reconnect_ms: 50.0,
    reconnect_queue_wait_ms: 50.0,
    agent_status_total_ms: 1_500.0,
    agent_delivery_total_ms: 1_000.0,
};

#[test]
#[ignore = "release timing: client calls and reconnects while 40 agents write"]
fn time_client_waits_with_40_busy_agents() {
    watchdog::with_runtime(run_client_waits);
}

async fn run_client_waits(watchdog: &mut watchdog::Run) {
    let enforce_budgets = !cfg!(debug_assertions);
    let rounds = if enforce_budgets { ROUNDS } else { 1 };
    let mcp_calls = RUNNING * rounds * CONTROL_TOOLS.len();
    let (seed, history_items) = if enforce_budgets {
        (STANDARD_SEED, HISTORY_ITEMS)
    } else {
        (
            BusySeed {
                conversations: RUNNING,
                worktrees: RUNNING,
                tasks: RUNNING,
                // Keep periodic diff refresh out of the short debug smoke.
                // Release uses the production interval and the full board.
                maintenance_interval: Some(Duration::from_secs(180)),
            },
            4,
        )
    };
    let (busy, ()) = Busy::with_seed_size(RUNNING, "", history_items, seed, |_, _, _| ());
    watchdog.install_progress(&busy, rounds);
    assert_eq!(busy.sessions.len(), RUNNING);
    let clock = Arc::clone(&busy.state.lock().unwrap().frame_clock);
    let intake = FrameIntake::with_pool(
        AppState::handler(Arc::clone(&busy.state)),
        crate::transport::generate_transport_keypair(),
        128,
        RPC_SAMPLES,
    );
    let mut client = HttpClient::open(&intake.execution());
    let cases = busy_rpc_cases(&busy);
    let start = Arc::new(tokio::sync::Barrier::new(RUNNING * 2 + 1));
    let completed = Arc::new(AtomicUsize::new(0));
    let writers = control_writers(&busy, &start, &completed, rounds);
    let observers = status_observers(&busy, &start);

    wait_for_fixture_idle(&busy).await;
    let app_holds = busy.state.capture_app_holds(DiffRefreshJob::APPLY_LABEL);
    busy.samples.clear();
    let capture_trace = std::env::var(TRACE_ENV).is_ok_and(|value| value == "1");
    let epoch = if capture_trace {
        busy.state.scopes().start_trace()
    } else {
        Instant::now()
    };
    let marks = observe_requests(&clock, epoch, capture_trace);
    let load_start = load_average();
    let started = Instant::now();
    let expired = watchdog.begin_workload();
    let work = async {
        start.wait().await;
        while completed.load(Ordering::Relaxed) == 0 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let (interactive, reconnect) =
            interactive_rpcs(&busy, &intake, cases, &completed, mcp_calls, &mut client).await;
        for handle in writers.into_iter().chain(observers) {
            handle.await.unwrap();
        }
        let drained = at_fixture_idle(&busy, || {
            let elapsed = millis(started.elapsed());
            let holds = app_holds.all.summary();
            let diff_refresh_holds = app_holds.selected.summary();
            (busy.samples.snapshot(), holds, diff_refresh_holds, elapsed)
        })
        .await;
        (interactive, reconnect, drained)
    };
    let (interactive, reconnect, drained) = tokio::select! {
        report = expired => panic!("40-agent workload did not drain: {}", report.unwrap()),
        result = work => result,
    };
    watchdog.begin_teardown();
    let (
        measurements,
        (app_acquisitions, app_hold, longest_app_hold),
        diff_refresh_holds,
        barrier_to_idle_ms,
    ) = drained;
    let total_hold_ms = millis(app_hold);
    let longest_hold_ms = millis(longest_app_hold);
    let trace = capture_trace.then(|| busy.state.scopes().take_trace());
    let load_end = load_average();
    assert_drained_handoffs(&busy, rounds);
    assert_eq!(completed.load(Ordering::Relaxed), mcp_calls);
    assert_expected_frames(&measurements, rounds);

    let marks = marks.lock().unwrap();
    let interactive = interactive.report(&marks);
    let (framed_hold_ms, longest_holds) = acquisition_holds(&measurements);
    assert!(app_acquisitions > 0 && total_hold_ms > 0.0);
    let violations = budget_violations(total_hold_ms, longest_hold_ms, &measurements, &reconnect);
    let (count, total, longest) = diff_refresh_holds;
    let diff_refresh_report = json!({
        "count": count,
        "total_ms": millis(total),
        "longest_ms": millis(longest),
    });
    println!("DIFF_REFRESH_SETTLEMENT_APP_HOLDS {diff_refresh_report}");
    println!(
        "CLIENT_WAITS_40 {}",
        json!({
            "agents": RUNNING,
            "conversations": seed.conversations,
            "worktrees": seed.worktrees,
            "initial_tasks": seed.tasks,
            "history_items_per_conversation": history_items,
            "writer_rounds": rounds,
            "mcp_calls": mcp_calls,
            "burst_rpc_calls": RPC_METHODS.len() * RPC_SAMPLES,
            "single_comparison_calls": 1,
            "status_observations": RUNNING * STATUS_OBSERVATIONS_PER_AGENT,
            "delivered_handoffs": RUNNING * rounds,
            "resume_to_snapshot_ms": reconnect.elapsed_ms,
            "resume_calls": reconnect.calls,
            "interactive": interactive,
            "load_average_before": load_start,
            "load_average_after": load_end,
            "barrier_to_idle_ms": barrier_to_idle_ms,
            "app_mutex_acquisitions": app_acquisitions,
            "total_app_mutex_hold_ms": total_hold_ms,
            "longest_app_mutex_hold_ms": longest_hold_ms,
            "framed_app_mutex_hold_ms": framed_hold_ms,
            "diff_refresh_settlement_holds": diff_refresh_report,
            "longest_acquisition_by_method_ms": longest_holds,
            "test_maintenance_interval_ms": seed.maintenance_interval.map(millis),
            "budgets_enforced": enforce_budgets,
            "reservation_trace_enabled": capture_trace,
            "limits": LIMITS,
            "budget_violations": violations,
            "phase_summary_by_method": phase_summary(&measurements),
            "measurements": measurements,
        })
    );
    if let Some(trace) = trace {
        assert_interactive_reservations(&marks, &trace);
        println!(
            "CLIENT_WAITS_40_TRACE {}",
            json!({"requests": *marks, "reservations": trace})
        );
    }
    assert!(
        !enforce_budgets || violations.is_empty(),
        "client wait limits: {violations:#?}"
    );
}

fn assert_interactive_reservations(
    marks: &BTreeMap<u64, RequestMarks>,
    reservations: &[ScopeTraceRecord],
) {
    let seen = marks.iter().filter(|(_, marks)| marks.method == SEEN);
    assert_eq!(seen.clone().count(), 1 + RPC_SAMPLES);
    for (&id, _) in seen {
        for phase in [ScopeTracePhase::Action, ScopeTracePhase::Delivery] {
            assert!(
                reservations.iter().any(|record| {
                    record
                        .context
                        .is_some_and(|context| context.request_id == id && context.phase == phase)
                        && record.granted_us.is_some()
                        && record.released_us.is_some()
                }),
                "request {id} has no finished {phase:?} grant"
            );
        }
    }
}

fn writers_active(completed: &AtomicUsize, mcp_calls: usize) -> usize {
    let count = completed.load(Ordering::Relaxed);
    assert!(
        (1..mcp_calls).contains(&count),
        "writers must have made progress and still be active, completed {count}/{mcp_calls}"
    );
    count
}

struct InteractiveCalls {
    single: BTreeMap<u64, Duration>,
    burst: BTreeMap<u64, Duration>,
    completed_before_single: usize,
    completed_before_burst: usize,
}

async fn interactive_rpcs(
    busy: &Busy,
    intake: &Arc<FrameIntake>,
    cases: [(&'static str, Value); RPC_METHODS.len()],
    completed: &AtomicUsize,
    mcp_calls: usize,
    client: &mut HttpClient,
) -> (InteractiveCalls, Reconnect) {
    let (method, params) = cases.iter().find(|(method, _)| *method == SEEN).unwrap();
    let completed_before_single = writers_active(completed, mcp_calls);
    let single = sample_busy_rpcs(
        intake,
        &tokio::sync::Barrier::new(1),
        method,
        params.clone(),
        &busy.samples,
        SINGLE_SEEN_ID..SINGLE_SEEN_ID + 1,
    )
    .await;

    let completed_before_burst = writers_active(completed, mcp_calls);
    let start = Arc::new(tokio::sync::Barrier::new(cases.len()));
    let cohorts = cases.map(|(method, params)| {
        let intake = Arc::clone(intake);
        let start = Arc::clone(&start);
        let samples = busy.samples.clone();
        tokio::spawn(async move {
            let calls =
                sample_busy_rpcs(&intake, &start, method, params, &samples, 0..RPC_SAMPLES).await;
            assert_eq!(calls.len(), RPC_SAMPLES);
            (method, calls)
        })
    });
    let (burst, reconnect) = tokio::join!(
        async {
            let mut burst = None;
            for cohort in cohorts {
                let (method, calls) = cohort.await.unwrap();
                if method == SEEN {
                    burst = Some(calls);
                }
            }
            burst.expect("the interactive method has a matching burst")
        },
        reconnect_while_writing(busy, client, completed, mcp_calls),
    );
    (
        InteractiveCalls {
            single,
            burst,
            completed_before_single,
            completed_before_burst,
        },
        reconnect,
    )
}

#[derive(serde::Serialize)]
struct ReconnectCall {
    method: &'static str,
    client_total_ms: f64,
    writers_completed_at_submit: usize,
    writers_completed_at_reply: usize,
}

struct Reconnect {
    elapsed_ms: f64,
    calls: Vec<ReconnectCall>,
}

async fn reconnect_while_writing(
    busy: &Busy,
    client: &mut HttpClient,
    completed: &AtomicUsize,
    mcp_calls: usize,
) -> Reconnect {
    let started = Instant::now();
    client.session = client
        .service
        .sessions()
        .resume(http_caller(), client.session.id())
        .unwrap();
    let mut calls = Vec::new();
    for (method, params) in reconnect::resume_requests(&busy.tasks[0]) {
        let writers_completed_at_submit = writers_active(completed, mcp_calls);
        let requested = Instant::now();
        let answer = client.answer(method, params, REQUEST_PATIENCE).await;
        let elapsed = requested.elapsed();
        let writers_completed_at_reply = writers_active(completed, mcp_calls);
        assert_eq!(answer["ok"], true, "{method}: {answer}");
        if method == "sync.snapshot" {
            assert_eq!(answer["result"]["status"], "ok", "{answer}");
        }
        busy.samples.record_reconnect_total(method, elapsed);
        calls.push(ReconnectCall {
            method,
            client_total_ms: millis(elapsed),
            writers_completed_at_submit,
            writers_completed_at_reply,
        });
    }
    Reconnect {
        elapsed_ms: millis(started.elapsed()),
        calls,
    }
}

fn assert_expected_frames(measurements: &Value, rounds: usize) {
    let mut expected: BTreeMap<_, _> = CONTROL_TOOLS
        .into_iter()
        .map(|tool| (format!("mcp.control:{tool}"), RUNNING * rounds))
        .chain(RPC_METHODS.map(|method| (method.to_owned(), RPC_SAMPLES)))
        .collect();
    *expected.get_mut(SEEN).unwrap() += 1;
    for method in reconnect::RESUME_METHODS {
        *expected.entry(method.to_owned()).or_default() += 1;
        // The regular and reconnect user.present requests share this same path.
        assert_eq!(measurements[method]["frame.lock_wait"]["max_ms"], 0.0);
    }
    expected.insert(
        "agent.poll_status".into(),
        RUNNING * STATUS_OBSERVATIONS_PER_AGENT,
    );
    for (method, count) in expected {
        for phase in FRAME_PHASES.into_iter().chain(["client.total"]) {
            assert_eq!(
                measurements[&method][phase]["count"], count,
                "{method} {phase}"
            );
        }
    }
    assert!(
        measurements["agent.deliver"]["frame.total"]["count"]
            .as_u64()
            .is_some_and(|count| count > 0),
        "internal delivery frames must be timed"
    );
}

fn acquisition_holds(measurements: &Value) -> (f64, BTreeMap<&str, f64>) {
    let mut total = 0.0;
    let mut longest = BTreeMap::new();
    for (method, phases) in measurements.as_object().unwrap() {
        let entered = phases["entered.lock"]["count"].as_u64().unwrap_or(0);
        let holds = &phases["lock.hold"];
        assert_eq!(holds["count"].as_u64().unwrap_or(0), entered, "{method}");
        if entered > 0 {
            total += sample(holds, "sum_ms");
        }
        longest.insert(method.as_str(), holds["max_ms"].as_f64().unwrap_or(0.0));
    }
    assert!(total > 0.0, "the writers held the app mutex");
    (total, longest)
}

fn phase_summary(measurements: &Value) -> BTreeMap<&str, Value> {
    measurements
        .as_object()
        .unwrap()
        .iter()
        .map(|(method, phases)| {
            let totals: BTreeMap<_, _> = phases
                .as_object()
                .unwrap()
                .iter()
                .map(|(phase, stats)| (phase, sample(stats, "sum_ms")))
                .collect();
            let largest_unattributed = phases["frame.unattributed"]["max_ms"].as_f64();
            (
                method.as_str(),
                json!({
                    "total_ms_by_phase": totals,
                    "largest_unattributed_frame_ms": largest_unattributed,
                }),
            )
        })
        .collect()
}

fn client_rpc_methods() -> BTreeSet<&'static str> {
    RPC_METHODS
        .into_iter()
        .chain(reconnect::RESUME_METHODS)
        .collect()
}

fn client_queue_limit_ms(method: &str) -> f64 {
    // user.present uses the same presence lane for both cohorts, so its
    // combined queue samples use the reconnect ceiling.
    if reconnect::RESUME_METHODS.contains(&method) {
        LIMITS.reconnect_queue_wait_ms
    } else {
        LIMITS.client_queue_wait_ms
    }
}

fn extra_trial_violations(measurements: &Value) -> Vec<String> {
    let waits = [
        (
            "agent.poll_status".into(),
            "client.total",
            LIMITS.agent_status_total_ms,
        ),
        (
            "agent.deliver".into(),
            "frame.total",
            LIMITS.agent_delivery_total_ms,
        ),
    ];
    let permits = CONTROL_TOOLS
        .into_iter()
        .filter(|tool| *tool != "get_task")
        .map(|tool| {
            (
                format!("mcp.control:{tool}"),
                "frame.permit_wait",
                LIMITS.agent_write_permit_wait_ms,
            )
        });
    let queues = client_rpc_methods().into_iter().map(|method| {
        (
            method.to_owned(),
            "frame.queued",
            client_queue_limit_ms(method),
        )
    });
    waits
        .into_iter()
        .chain(permits)
        .chain(queues)
        .filter_map(|(method, phase, limit)| {
            let actual = sample(&measurements[&method][phase], "max_ms");
            (actual > limit)
                .then(|| format!("{method} {phase}.max_ms {actual:.2} ms exceeds {limit} ms"))
        })
        .collect()
}

fn budget_samples() -> Value {
    let mut measurements = json!({});
    let methods = CONTROL_TOOLS
        .map(|tool| format!("mcp.control:{tool}"))
        .into_iter()
        .chain(client_rpc_methods().into_iter().map(str::to_owned));
    for method in methods {
        measurements[method] = json!({
            "frame.held": {"p95_ms": 0},
            "frame.queued": {"max_ms": 0},
            "frame.permit_wait": {"max_ms": 0},
            "frame.lock_wait": {"max_ms": 0},
            "frame.scope_wait": {"max_ms": 0},
            "frame.total": {"max_ms": 0},
            "client.total": {"max_ms": 0},
        });
    }
    measurements["agent.poll_status"]["client.total"]["max_ms"] = json!(0);
    measurements["agent.deliver"]["frame.total"]["max_ms"] = json!(0);
    measurements
}

const NO_RECONNECT: Reconnect = Reconnect {
    elapsed_ms: 0.0,
    calls: Vec::new(),
};

fn assert_limit(limit: f64, expected: &str, mut violations: impl FnMut(f64) -> Vec<String>) {
    let at_limit = violations(limit);
    assert!(at_limit.is_empty(), "{expected}: {at_limit:?}");
    let over_limit = violations(limit + 0.01);
    assert_eq!(over_limit.len(), 1, "{expected}: {over_limit:?}");
    assert!(over_limit[0].starts_with(expected), "{over_limit:?}");
}

fn assert_phase_limit(method: &str, phase: &str, stat: &str, limit: f64) {
    let mut samples = budget_samples();
    assert_limit(limit, &format!("{method} {phase}.{stat} "), |actual| {
        samples[method][phase][stat] = json!(actual);
        budget_violations(0.0, 0.0, &samples, &NO_RECONNECT)
    });
}

#[test]
fn client_wait_limits_check_each_client_phase() {
    for method in client_rpc_methods() {
        let queue_limit = if reconnect::RESUME_METHODS.contains(&method) {
            LIMITS.reconnect_queue_wait_ms
        } else {
            LIMITS.client_queue_wait_ms
        };
        for (phase, stat, limit) in [
            ("frame.held", "p95_ms", LIMITS.frame_hold_p95_ms),
            ("frame.lock_wait", "max_ms", LIMITS.client_lock_wait_ms),
            ("frame.scope_wait", "max_ms", LIMITS.client_scope_wait_ms),
            ("frame.queued", "max_ms", queue_limit),
            ("client.total", "max_ms", LIMITS.client_total_ms),
        ] {
            assert_phase_limit(method, phase, stat, limit);
        }
    }
}

#[test]
fn client_wait_limits_check_each_agent_phase() {
    for tool in CONTROL_TOOLS {
        let method = format!("mcp.control:{tool}");
        for (phase, stat, limit) in [
            ("frame.held", "p95_ms", LIMITS.frame_hold_p95_ms),
            ("frame.lock_wait", "max_ms", LIMITS.agent_lock_wait_ms),
            ("frame.scope_wait", "max_ms", LIMITS.agent_scope_wait_ms),
        ] {
            assert_phase_limit(&method, phase, stat, limit);
        }
        if tool == "get_task" {
            assert_phase_limit(&method, "client.total", "max_ms", LIMITS.get_task_total_ms);
        } else {
            assert_phase_limit(
                &method,
                "client.total",
                "max_ms",
                LIMITS.agent_call_total_ms,
            );
            assert_phase_limit(
                &method,
                "frame.permit_wait",
                "max_ms",
                LIMITS.agent_write_permit_wait_ms,
            );
        }
    }
}

#[test]
fn client_wait_limits_check_status_and_delivery_totals() {
    assert_phase_limit(
        "agent.poll_status",
        "client.total",
        "max_ms",
        LIMITS.agent_status_total_ms,
    );
    assert_phase_limit(
        "agent.deliver",
        "frame.total",
        "max_ms",
        LIMITS.agent_delivery_total_ms,
    );
}

#[test]
fn client_wait_limits_keep_read_permits_and_unrelated_totals_out() {
    let mut samples = budget_samples();
    samples[BUSY_MCP_READ_METHOD]["frame.permit_wait"]["max_ms"] =
        json!(LIMITS.agent_write_permit_wait_ms + 1.0);
    samples[BUSY_MCP_READ_METHOD]["frame.total"]["max_ms"] = json!(LIMITS.get_task_total_ms + 1.0);
    samples["agent.poll_status"]["frame.total"]["max_ms"] =
        json!(LIMITS.agent_status_total_ms + 1.0);
    samples["agent.deliver"]["client.total"]["max_ms"] =
        json!(LIMITS.agent_delivery_total_ms + 1.0);
    assert!(budget_violations(0.0, 0.0, &samples, &NO_RECONNECT).is_empty());
}

#[test]
fn client_wait_limits_check_total_and_single_app_holds() {
    let samples = budget_samples();
    assert_limit(LIMITS.total_hold_ms, "total app hold ", |actual| {
        budget_violations(actual, LIMITS.longest_hold_ms, &samples, &NO_RECONNECT)
    });
    assert_limit(LIMITS.longest_hold_ms, "longest app hold ", |actual| {
        budget_violations(LIMITS.total_hold_ms, actual, &samples, &NO_RECONNECT)
    });
}

#[test]
fn client_wait_limits_check_each_reconnect_reply() {
    let samples = budget_samples();
    for method in reconnect::RESUME_METHODS {
        assert_limit(
            LIMITS.reconnect_ms,
            &format!("reconnect {method} "),
            |actual| {
                let reconnect = Reconnect {
                    elapsed_ms: LIMITS.reconnect_ms + 1.0,
                    calls: vec![ReconnectCall {
                        method,
                        client_total_ms: actual,
                        writers_completed_at_submit: 1,
                        writers_completed_at_reply: 1,
                    }],
                };
                budget_violations(0.0, 0.0, &samples, &reconnect)
            },
        );
    }
}

#[test]
fn client_wait_phase_summary_reports_totals_and_largest_frame_residual() {
    let measurements = json!({"mcp.control:create_task": {
        "frame.permit_wait": {"sum_ms": 12.0, "max_ms": 8.0},
        "frame.unattributed": {"sum_ms": 4.0, "max_ms": 3.0},
    }});
    let phases = phase_summary(&measurements);
    assert_eq!(
        phases["mcp.control:create_task"],
        json!({
            "total_ms_by_phase": {"frame.permit_wait": 12.0, "frame.unattributed": 4.0},
            "largest_unattributed_frame_ms": 3.0,
        })
    );
}

fn budget_violations(
    total_hold_ms: f64,
    longest_hold_ms: f64,
    measurements: &Value,
    reconnect: &Reconnect,
) -> Vec<String> {
    let mut violations = extra_trial_violations(measurements);
    for (name, actual, limit) in [
        ("total app hold", total_hold_ms, LIMITS.total_hold_ms),
        ("longest app hold", longest_hold_ms, LIMITS.longest_hold_ms),
    ] {
        if actual > limit {
            violations.push(format!("{name} {actual:.2} ms > {limit} ms"));
        }
    }
    let agent_calls = CONTROL_TOOLS.into_iter().map(|tool| {
        let total_limit = if tool == "get_task" {
            LIMITS.get_task_total_ms
        } else {
            LIMITS.agent_call_total_ms
        };
        (
            format!("mcp.control:{tool}"),
            LIMITS.agent_lock_wait_ms,
            LIMITS.agent_scope_wait_ms,
            total_limit,
        )
    });
    let client_calls = client_rpc_methods().into_iter().map(|method| {
        (
            method.to_owned(),
            LIMITS.client_lock_wait_ms,
            LIMITS.client_scope_wait_ms,
            LIMITS.client_total_ms,
        )
    });
    for (method, lock_limit, scope_limit, total_limit) in agent_calls.chain(client_calls) {
        let phases = &measurements[&method];
        for (phase, stat, limit) in [
            ("frame.held", "p95_ms", LIMITS.frame_hold_p95_ms),
            ("frame.lock_wait", "max_ms", lock_limit),
            ("frame.scope_wait", "max_ms", scope_limit),
            ("client.total", "max_ms", total_limit),
        ] {
            let actual = sample(&phases[phase], stat);
            if actual > limit {
                violations.push(format!(
                    "{method} {phase}.{stat} {actual:.2} ms exceeds {limit} ms"
                ));
            }
        }
    }
    for call in &reconnect.calls {
        if call.client_total_ms > LIMITS.reconnect_ms {
            violations.push(format!(
                "reconnect {} took {:.2} ms > {} ms",
                call.method, call.client_total_ms, LIMITS.reconnect_ms
            ));
        }
    }
    violations
}

fn sample(phase: &Value, statistic: &str) -> f64 {
    let value = phase[statistic]
        .as_f64()
        .expect("a timing statistic was sampled");
    assert!(value.is_finite() && value >= 0.0);
    value
}

fn millis(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1_000.0
}

fn load_average() -> Option<[f64; 3]> {
    let raw = std::fs::read_to_string("/proc/loadavg").ok()?;
    let mut fields = raw.split_whitespace().map(|field| field.parse().ok());
    Some([fields.next()??, fields.next()??, fields.next()??])
}

#[derive(serde::Serialize)]
struct RequestMarks {
    method: String,
    wire_sample_id: Option<u64>,
    events_us: Vec<(&'static str, u64)>,
}

type ObservedRequests = Mutex<BTreeMap<u64, RequestMarks>>;

fn observe_requests(
    clock: &FrameClock,
    epoch: Instant,
    capture_trace: bool,
) -> Arc<ObservedRequests> {
    let marks = Arc::new(ObservedRequests::default());
    let records = Arc::clone(&marks);
    clock.observe_requests(Arc::new(move |frame, phase, at| {
        let Some(method) = frame.payload["method"].as_str() else {
            return;
        };
        if method != SEEN && !capture_trace {
            return;
        }
        if !RPC_METHODS.contains(&method) && !reconnect::RESUME_METHODS.contains(&method) {
            return;
        }
        records
            .lock()
            .unwrap()
            .entry(reservation_request_id(frame))
            .or_insert_with(|| RequestMarks {
                method: method.to_owned(),
                wire_sample_id: frame.payload["id"].as_u64(),
                events_us: Vec::new(),
            })
            .events_us
            .push((
                phase,
                at.saturating_duration_since(epoch).as_micros() as u64,
            ));
    }));
    marks
}

impl InteractiveCalls {
    fn report(&self, marks: &BTreeMap<u64, RequestMarks>) -> Value {
        let describe = |calls: &BTreeMap<u64, Duration>| {
            calls.iter().map(|(&id, &elapsed)| {
                let (request_id, marks) = marks.iter().find(|(_, frame)| {
                    frame.method == SEEN && frame.wire_sample_id == Some(id)
                }).expect("the caller is paired with its worker");
                let time_at = |stage| marks.events_us.iter().find(|(name, _)| *name == stage).unwrap().1;
                json!({
                    "request_id": request_id,
                    "foreground_queue_ms": (time_at("worker_start") - time_at("intake")) as f64 / 1_000.0,
                    "client_total_ms": millis(elapsed),
                })
            }).collect::<Vec<_>>()
        };
        json!({
            "method": SEEN,
            "writers_completed_at_single_submit": self.completed_before_single,
            "writers_completed_at_burst_submit": self.completed_before_burst,
            "single": describe(&self.single),
            "burst": describe(&self.burst),
        })
    }
}
