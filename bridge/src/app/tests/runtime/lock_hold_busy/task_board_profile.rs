//! Serial release profiles for the full task list and board reply.
use super::*;
use rusqlite::trace::TraceEvent;
use std::sync::atomic::AtomicU64;

const TASKS: usize = 700;
const ROWS: usize = 500;
const ROUNDS: usize = 24;
static STATEMENTS: AtomicUsize = AtomicUsize::new(0);
static SQL_TIME: AtomicU64 = AtomicU64::new(0);

fn profile_statement(event: TraceEvent<'_>) {
    let TraceEvent::Profile(statement, elapsed) = event else {
        return;
    };
    let sql = statement.sql();
    let keyword = sql.split_ascii_whitespace().next().unwrap_or("");
    if !["BEGIN", "COMMIT", "ROLLBACK"]
        .iter()
        .any(|item| item.eq_ignore_ascii_case(keyword))
    {
        STATEMENTS.fetch_add(1, Ordering::Relaxed);
        SQL_TIME.fetch_add(elapsed.as_micros() as u64, Ordering::Relaxed);
    }
}

struct Reader {
    intake: Arc<FrameIntake>,
    wire: ChannelWire,
    key: String,
}

impl Reader {
    fn new(state: Arc<AppMutex>) -> Self {
        let intake = FrameIntake::new(
            AppState::handler(state),
            crate::transport::generate_transport_keypair(),
        );
        let mut wire = ChannelWire::open();
        let key = crate::transport::generate_session_key();
        wire.open_session(
            &intake,
            "task-board-profile",
            &session_init("task-board-profile", intake.transport_public_key(), &key),
        )
        .unwrap();
        assert!(matches!(
            wire.outbound.try_recv(),
            Ok(OutboundEnvelope::SessionAccept { .. })
        ));
        Self { intake, wire, key }
    }

    async fn read(&mut self, id: usize, method: &str, params: &Value) -> Value {
        self.wire
            .accept(
                &self.intake,
                client_request(
                    &self.key,
                    "task-board-profile",
                    "data",
                    json!({"id":id,"method":method,"params":params}),
                ),
            )
            .await
            .unwrap();
        loop {
            let frame = tokio::time::timeout(REQUEST_PATIENCE, self.wire.outbound.recv())
                .await
                .unwrap()
                .unwrap();
            let reply = SessionSender::decrypt_push(&self.key, &frame);
            if reply.get("id") == Some(&json!(id)) && reply.get("accepted").is_none() {
                assert_eq!(reply["ok"], true, "{method}: {reply}");
                return reply;
            }
        }
    }
}

fn fixture() -> Busy {
    Busy::with_seed_size(
        2,
        "",
        128,
        BusySeed {
            conversations: 200,
            worktrees: 4,
            tasks: TASKS,
            maintenance_interval: Some(Duration::from_secs(180)),
        },
        |app, owners, _| {
            for (owner, _) in owners {
                app.board
                    .attention_mut()
                    .interact(owner, "2026-10-20T12:00:00Z");
            }
        },
    )
    .0
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "serial release profile for task list and board"]
async fn task_board_release_profile() {
    if cfg!(debug_assertions) {
        panic!("use a release build");
    }
    let busy = fixture();
    let (project, pool) = {
        let app = busy.state.lock().unwrap();
        (
            app.project_at(0).id.clone(),
            app.tracker_store().unwrap().read_pool(),
        )
    };
    pool.profile_idle_connections(profile_statement);
    let mut reader = Reader::new(busy.state.clone());
    let cases = [
        (
            "tasks.list",
            json!({"project_id":project,"summary":true,"limit":ROWS}),
        ),
        ("board.list", json!({})),
    ];
    for (index, (method, params)) in cases.iter().enumerate() {
        reader.read(index, method, params).await;
    }
    let only = std::env::var("TASK_BOARD_PROFILE_METHOD").ok();
    let stepped = std::env::var_os("TASK_BOARD_PROFILE_STEPPED").is_some();
    if stepped {
        println!("TASK_BOARD_READY");
    }
    for round in 0..ROUNDS {
        for offset in 0..cases.len() {
            let index = (round + offset) % cases.len();
            let (method, params) = &cases[index];
            if only.as_deref().is_some_and(|only| only != *method) {
                continue;
            }
            if stepped {
                let mut advance = String::new();
                assert_ne!(std::io::stdin().read_line(&mut advance).unwrap(), 0);
            }
            let counts = (
                STATEMENTS.load(Ordering::Relaxed),
                SQL_TIME.load(Ordering::Relaxed),
            );
            busy.samples.clear();
            let start = Instant::now();
            let reply = reader
                .read(cases.len() + round * cases.len() + index, method, params)
                .await;
            let elapsed = start.elapsed();
            let sql_count = STATEMENTS.load(Ordering::Relaxed) - counts.0;
            let sql_us = SQL_TIME.load(Ordering::Relaxed) - counts.1;
            let start = Instant::now();
            let bytes = serde_json::to_vec(&reply).unwrap();
            let encode = start.elapsed();
            let rows = count_rows(method, &reply["result"]);
            println!(
                "TASK_BOARD {}",
                json!({
                    "method":method, "round":round, "rows":rows, "bytes":bytes.len(), "sql_count":sql_count,
                    "sqlite_profile_us":sql_us, "elapsed_us":elapsed.as_micros() as u64,
                    "encode_only_us":encode.as_micros() as u64, "stages":busy.samples.snapshot()[*method],
                })
            );
        }
    }
}

fn count_rows(method: &str, result: &Value) -> usize {
    match method {
        "tasks.list" => {
            let rows = result["tasks"].as_array().unwrap().len();
            assert_eq!(rows, ROWS);
            rows
        }
        "board.list" => {
            let rows = result["items"].as_array().unwrap().len();
            assert!(rows >= 100, "the board must be large, got {rows} items");
            rows
        }
        _ => panic!("unexpected profile method {method}"),
    }
}
