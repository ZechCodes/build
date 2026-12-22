use super::*;

struct Progress {
    samples: PhaseSamples,
    logs: Vec<SessionLog>,
    rounds: usize,
    started: Instant,
}

/// The thread can report even if the workload is parked on a blocking mutex.
/// Dropping the returned sender cancels the watchdog after drained idle.
pub(super) fn start(
    busy: &Busy,
    rounds: usize,
    started: Instant,
    limit: Duration,
) -> (
    std::sync::mpsc::Sender<()>,
    tokio::sync::oneshot::Receiver<Value>,
) {
    let progress = Progress {
        samples: busy.samples.clone(),
        logs: busy.logs.clone(),
        rounds,
        started,
    };
    let (cancel, stop) = std::sync::mpsc::channel();
    let (report, timeout) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        if stop.recv_timeout(limit) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
            let progress = progress.report();
            eprintln!("CLIENT_WAITS_40_WATCHDOG {progress}");
            let _ = report.send(progress);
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
