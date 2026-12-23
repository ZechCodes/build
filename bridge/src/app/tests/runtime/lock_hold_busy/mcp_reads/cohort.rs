//! Same seed and writers in each comparison, with optional heavy read bursts.
use super::*;
use crate::app::AppMutex;

#[derive(Default)]
struct Overlap {
    task_lists: AtomicUsize,
    reads_during_task_lists: [AtomicUsize; TOOLS.len()],
    reads_before_writers_finished: [AtomicUsize; TOOLS.len()],
}

pub(super) async fn measure(load: Load) {
    let (busy, fixture) = Busy::with_seed(|app, owners, tasks| {
        Arc::new(Fixture::seed(
            app,
            &owners[1].0,
            &tasks[AGENTS],
            &tasks[AGENTS + 1],
            &owners[AGENTS].0,
            &owners[AGENTS].1,
        ))
    });
    // Drain untimed startup activity; every subsequent request is measured.
    let _ = wait_for_fixture_idle(&busy).await;
    busy.samples.clear();
    let plane = ControlPlane::new(&busy.state.lock().unwrap());
    let completed = Arc::new(AtomicUsize::new(0));
    let overlap = Arc::new(Overlap::default());
    let extra = if load.busy() {
        AGENTS * 2 + RPC_METHODS.len()
    } else {
        0
    };
    let background = background_load(load, &fixture);
    let background_streams = background.iter().map(|(_, count)| count).sum::<usize>();
    let start = Arc::new(tokio::sync::Barrier::new(
        AGENTS + extra + background_streams + 1,
    ));
    let mut calls = if load.busy() {
        writers(&busy, &plane, &start, &completed)
    } else {
        Vec::new()
    };
    for (i, (_, agent)) in busy.owners.iter().take(AGENTS).enumerate() {
        let reader = Reader {
            state: busy.state.clone(),
            plane: plane.clone(),
            fixture: fixture.clone(),
            agent: agent.clone(),
            samples: busy.samples.clone(),
            start: start.clone(),
            overlap: overlap.clone(),
            completed: completed.clone(),
            offset: i,
            load,
        };
        calls.push(tokio::spawn(reader.run(None)));
    }
    let wave = Arc::new(tokio::sync::Barrier::new(background_streams.max(1)));
    for (action, streams) in &background {
        for (_, agent) in busy.owners.iter().take(*streams) {
            let reader = Reader {
                state: busy.state.clone(),
                plane: plane.clone(),
                fixture: fixture.clone(),
                agent: agent.clone(),
                samples: busy.samples.clone(),
                start: start.clone(),
                overlap: overlap.clone(),
                completed: completed.clone(),
                offset: 0,
                load,
            };
            calls.push(tokio::spawn(
                reader.run(Some((action.clone(), wave.clone()))),
            ));
        }
    }
    start.wait().await;
    let failures = join_calls(calls).await;
    let measurements = wait_for_fixture_idle(&busy).await;
    println!(
        "{REPORT_PREFIX}{}",
        json!({
            "load":load.name(),"conversations":CONVERSATIONS,"worktrees":WORKTREES,
            "project_coordinators":1,
            "initial_tasks":TASKS,"simulated_running_agents":AGENTS,"rounds":ROUNDS,
            "mixed_read_streams":AGENTS,"history_items_per_conversation":HISTORY_ITEMS,
            "task_page_rows":20,"background_streams":background.iter()
                .map(|(action, count)| (action.tool_name().to_owned(), json!(count)))
                .collect::<serde_json::Map<String, Value>>(),
            "reads_during_task_lists":counts(&overlap.reads_during_task_lists),
            "reads_before_writers_finished":counts(&overlap.reads_before_writers_finished),
            "completed_writer_calls":completed.load(Ordering::Relaxed),
            "failures":failures,"measurements":measurements,
        })
    );
    assert!(
        failures.is_empty(),
        "all socket callers complete: {failures:?}"
    );
    assert_load(
        load,
        completed.load(Ordering::Relaxed),
        &overlap,
        &measurements,
    );
    assert_measurements(&measurements, load, &background);
}

pub(super) fn background_load(load: Load, fixture: &Fixture) -> Vec<(BridgeAction, usize)> {
    match load {
        Load::Readers | Load::Busy => Vec::new(),
        Load::BusyWithTaskLists => vec![(fixture.task_list(), AGENTS)],
        Load::BusyWithSaturatedSql => vec![
            (fixture.task_list(), AGENTS),
            (fixture.get_task(), 3),
            (fixture.read_conversation(), 3),
            (fixture.get_review(), 3),
        ],
    }
}

async fn join_calls(calls: Vec<tokio::task::JoinHandle<()>>) -> Vec<String> {
    let mut failures = Vec::new();
    for call in calls {
        if let Err(error) = call.await {
            failures.push(error.to_string());
        }
    }
    failures
}

fn assert_load(load: Load, completed: usize, overlap: &Overlap, measurements: &Value) {
    if load.busy() {
        assert_eq!(completed, AGENTS * ROUNDS * CONTROL_TOOLS.len());
        // The mixed cohort checks the combined count for the control script's
        // get_task probes alongside its own detail reads.
        for (method, expected) in expected_request_samples()
            .into_iter()
            .filter(|(method, _)| method != "mcp.control:get_task")
        {
            assert_eq!(
                measurements[&method]["client.total"]["count"], expected,
                "{method}"
            );
        }
        assert!(
            overlap
                .reads_before_writers_finished
                .iter()
                .all(|count| count.load(Ordering::Relaxed) > 0),
            "all mixed reads overlap active writers"
        );
    }
    if load.task_lists() {
        assert!(
            overlap
                .reads_during_task_lists
                .iter()
                .all(|count| count.load(Ordering::Relaxed) > 0),
            "all mixed reads overlap task-list requests"
        );
    }
}

struct Reader {
    state: Arc<AppMutex>,
    plane: Arc<ControlPlane>,
    fixture: Arc<Fixture>,
    agent: String,
    samples: PhaseSamples,
    start: Arc<tokio::sync::Barrier>,
    overlap: Arc<Overlap>,
    completed: Arc<AtomicUsize>,
    offset: usize,
    load: Load,
}

impl Reader {
    async fn run(self, background: Option<(BridgeAction, Arc<tokio::sync::Barrier>)>) {
        let (client, daemon) = tokio::net::UnixStream::pair().unwrap();
        let server = tokio::spawn(handle_done_stream(
            self.state.clone(),
            daemon,
            self.plane.clone(),
        ));
        let mut client = tokio::io::BufReader::new(client);
        self.start.wait().await;
        self.wait_for_load(background.is_some()).await;
        for _ in 0..ROUNDS {
            if let Some((_, wave)) = &background {
                tokio::time::timeout(REQUEST_PATIENCE, wave.wait())
                    .await
                    .expect("all background streams reached the next wave");
            }
            for action in self.actions(background.as_ref().map(|(action, _)| action)) {
                let is_list = action.tool_name() == "list_tasks";
                self.before_send(&action, background.is_some());
                let requested = Instant::now();
                let response = reply(&mut client, self.fixture.frame(&self.agent, &action)).await;
                self.samples.record_client_total(
                    &format!("mcp.control:{}", action.tool_name()),
                    requested.elapsed(),
                );
                if is_list {
                    self.overlap.task_lists.fetch_sub(1, Ordering::SeqCst);
                }
                self.fixture.assert_reply(&action, &response);
            }
        }
        drop(client);
        server.await.unwrap();
    }

    fn actions(&self, background: Option<&BridgeAction>) -> Vec<BridgeAction> {
        if let Some(action) = background {
            return vec![action.clone()];
        }
        let mut actions = self.fixture.cases();
        actions.rotate_left(self.offset % TOOLS.len());
        actions.into()
    }

    async fn wait_for_load(&self, background: bool) {
        if !self.load.busy() {
            return;
        }
        tokio::time::timeout(REQUEST_PATIENCE, async {
            loop {
                let completed = self.completed.load(Ordering::Relaxed);
                assert!(
                    completed < AGENTS * ROUNDS * CONTROL_TOOLS.len(),
                    "read first wave must start while writers remain active"
                );
                let lists_ready = background
                    || !self.load.task_lists()
                    || self.overlap.task_lists.load(Ordering::SeqCst) > 0;
                if completed > 0 && lists_ready {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .expect("busy writer/task-list first wave starts");
    }

    fn before_send(&self, action: &BridgeAction, background: bool) {
        if action.tool_name() == "list_tasks" {
            self.overlap.task_lists.fetch_add(1, Ordering::SeqCst);
        }
        if background {
            return;
        }
        let index = TOOLS
            .iter()
            .position(|tool| *tool == action.tool_name())
            .unwrap();
        if self.overlap.task_lists.load(Ordering::SeqCst) > 0 {
            self.overlap.reads_during_task_lists[index].fetch_add(1, Ordering::Relaxed);
        }
        if self.load.busy()
            && self.completed.load(Ordering::Relaxed) < AGENTS * ROUNDS * CONTROL_TOOLS.len()
        {
            self.overlap.reads_before_writers_finished[index].fetch_add(1, Ordering::Relaxed);
        }
    }
}

fn writers(
    busy: &Busy,
    plane: &Arc<ControlPlane>,
    start: &Arc<tokio::sync::Barrier>,
    completed: &Arc<AtomicUsize>,
) -> Vec<tokio::task::JoinHandle<()>> {
    let mut calls = status_observers(busy, start);
    for (i, ((owner, agent), task)) in busy.owners.iter().take(AGENTS).zip(&busy.tasks).enumerate()
    {
        calls.push(tokio::spawn(control_agent(
            busy.state.clone(),
            plane.clone(),
            ControlIdentity {
                owner: owner.clone(),
                agent: agent.clone(),
                task: task.clone(),
                recipient: busy.owners[(i + 1) % AGENTS].1.clone(),
                view: busy.view.clone(),
            },
            start.clone(),
            completed.clone(),
            busy.samples.clone(),
            ROUNDS,
        )));
    }
    let intake = FrameIntake::with_pool(
        AppState::handler(busy.state.clone()),
        crate::transport::generate_transport_keypair(),
        128,
        8,
    );
    let (owner, agent) = &busy.owners[0];
    let thread = busy
        .state
        .lock()
        .unwrap()
        .agent_conversation(owner, Some(agent))
        .unwrap()
        .id
        .clone();
    let rpcs = [
        (
            "entity.seen",
            json!({"entity_id":owner,"agent_id":agent,"thread_id":thread}),
        ),
        (
            "thread.post",
            json!({"entity_id":owner,"agent_id":agent,"thread_id":thread,"body":"busy user turn"}),
        ),
        ("user.present", json!({})),
        (
            "tasks.review.get",
            json!({"task_ids":busy.tasks.iter().take(8).collect::<Vec<_>>()}),
        ),
        ("git.show", json!({"run_id":owner,"hash":busy.hash})),
    ];
    for (method, params) in rpcs {
        calls.push(busy_rpc(
            intake.clone(),
            start.clone(),
            method,
            params,
            busy.samples.clone(),
        ));
    }
    calls
}

fn counts(values: &[AtomicUsize; TOOLS.len()]) -> Value {
    Value::Object(
        TOOLS
            .into_iter()
            .zip(values.iter())
            .map(|(tool, count)| (tool.into(), json!(count.load(Ordering::Relaxed))))
            .collect(),
    )
}
