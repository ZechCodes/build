use super::*;
use crate::app::secret_release::{bind_private_listener, ReleaseBackend};
use crate::app::AppState;
use crate::harness::{secret_launch, HarnessContext};
use crate::secrets::{GrantScope, SecretContext, SecretService, StageContext};
use crate::store::Store;
use serde_json::{json, Value};
use std::path::Path;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::task::JoinHandle;

const MARKER: &[u8] = b"synthetic stage value marker for sink inspection";
const DEVICE: &str = "fixture-device";

struct Fixture {
    app: AppState,
    root: tempfile::TempDir,
    project: String,
    owner: String,
    agent: String,
    release_token: String,
    stage_token: String,
    plane: Arc<Plane>,
    release_plane: Arc<transport::Plane>,
}

impl Fixture {
    fn new() -> Self {
        Self::with_clock(None)
    }

    fn with_clock(clock: Option<Arc<dyn crate::secrets::Clock>>) -> Self {
        let root = tempfile::tempdir().unwrap();
        let context =
            HarnessContext::resolved(root.path().join("mcp.sock"), root.path().into()).unwrap();
        let mut app =
            AppState::new_unrooted_configured(root.path().join("worktrees"), "main", true, context)
                .with_task_store(root.path().join("store"))
                .unwrap();
        app.projects_dir = root.path().join("projects");
        let source = root.path().join("source");
        std::fs::create_dir(&source).unwrap();
        let project = app.add_project(source, "main".into());
        let owner = app
            .project_ensure_conversation(&json!({"project_id": project}))
            .unwrap()["run_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let agent = app.project_pin(&owner).unwrap().to_string();
        let mut app = match clock {
            Some(clock) => {
                app.with_secret_vault_using(root.path(), DEVICE, |root, device, writer| {
                    SecretService::open_with_clock(root, device, writer, clock)
                })
            }
            None => app.with_secret_vault(root.path(), DEVICE),
        }
        .unwrap();
        let (release_token, stage_token) = mint(&mut app, &project, &owner, &agent);
        let release_plane = Arc::new(transport::Plane::new(Arc::new(ReleaseBackend {
            authority: app.secret_release_authority(),
            service: app.secret_service(),
        })));
        let plane = Arc::new(Plane::new(
            Arc::new(SecretStageBackend {
                authority: app.secret_release_authority(),
                service: app.secret_service(),
                changes: app.changes.clone(),
            }),
            release_plane.connections(),
        ));
        Self {
            app,
            root,
            project,
            owner,
            agent,
            release_token,
            stage_token,
            plane,
            release_plane,
        }
    }

    fn store(&self) -> &Store {
        self.app.store.as_ref().unwrap()
    }

    fn stage(&self, length: usize) -> Value {
        json!({
            "op":"stage_task", "agent_id":self.agent, "capability":self.stage_token,
            "request_id":new_uuid(), "length":length, "name":"FIXTURE_TOKEN", "ttl_seconds":120,
            "destination":{"target":"new_body", "draft_id":new_uuid()},
        })
    }

    fn status(&self, request: &Value) -> Value {
        json!({
            "op":"stage_status", "agent_id":self.agent, "capability":self.stage_token,
            "request_id":request["request_id"],
        })
    }

    fn rotate(&mut self) {
        (self.release_token, self.stage_token) =
            mint(&mut self.app, &self.project, &self.owner, &self.agent);
    }

    fn service(&self) -> SecretService {
        self.app.secret_service().unwrap()
    }

    fn retained(&self) -> i64 {
        self.store()
            .writer_for_test()
            .query_row(
                "SELECT COUNT(*) FROM secret_records WHERE origin='private'",
                [],
                |r| r.get(0),
            )
            .unwrap()
    }

    fn mark_membership_dirty(&self) {
        self.app.mark_secret_membership_dirty().unwrap();
    }

    fn thread_secret(&self) -> String {
        let caller = self
            .app
            .secret_release_authority()
            .authenticate(&self.agent, &self.release_token)
            .unwrap();
        let context = SecretContext {
            id: format!("sec_{}", new_uuid()),
            device_id: DEVICE.into(),
            creator: "device_user".into(),
            name: "THREAD_FIXTURE".into(),
            ttl_seconds: None,
            grant: GrantScope::Project {
                project_id: self.project.clone(),
            },
            stage: StageContext {
                owner_id: caller.owner_id,
                conversation_id: caller.conversation_id,
                generation: caller.generation,
                draft_id: None,
            },
        };
        let service = self.service();
        let record = service
            .stage(
                context,
                SecretValue::new(b"fixture thread value".to_vec()).unwrap(),
                new_uuid(),
                "a".repeat(64),
            )
            .unwrap();
        service
            .attach(std::slice::from_ref(&record.context.id), "fixture-thread")
            .unwrap();
        record.context.id
    }
}

fn mint(app: &mut AppState, project: &str, owner: &str, agent: &str) -> (String, String) {
    let issuer = app.live_mcp_issuer(owner, agent).unwrap();
    let launch = app.mint_secret_launch(&issuer, project).unwrap();
    let spec = secret_launch::apply(crate::pty::HarnessSpec::new("fixture"), Some(launch));
    let env = |key| spec.env.iter().find(|(k, _)| k == key).unwrap().1.clone();
    (env("BRIDGE_SECRET_TOKEN"), env("BRIDGE_SECRET_STAGE_TOKEN"))
}

fn new_uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

// A blocking task prevents Tokio's paused clock from auto-advancing while
// capacity and authorization tests wait for socket I/O and SQLite commits.
// Drop the sender at test exit. A wall-clock bound lets protocol timers
// fire if the peer never replies.
fn hold_socket_clock() -> std::sync::mpsc::Sender<()> {
    let (hold, released) = std::sync::mpsc::channel();
    tokio::task::spawn_blocking(move || {
        let _ = released.recv_timeout(Duration::from_secs(30));
    });
    hold
}

fn connect(plane: &Arc<Plane>) -> BufReader<UnixStream> {
    let (server, client) = UnixStream::pair().unwrap();
    let permits = plane.admit().unwrap();
    tokio::spawn(handle(
        server,
        plane.clone(),
        permits,
        Instant::now() + transport::PRE_AUTH_BUDGET,
    ));
    BufReader::new(client)
}

async fn send_header(stream: &mut BufReader<UnixStream>, request: &Value) -> Value {
    stream
        .write_all(format!("{request}\n").as_bytes())
        .await
        .unwrap();
    reply(stream).await
}

async fn reply(stream: &mut BufReader<UnixStream>) -> Value {
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(2), stream.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    serde_json::from_str(&line).expect("private metadata reply")
}

async fn ready(plane: &Arc<Plane>, request: &Value) -> BufReader<UnixStream> {
    let mut stream = connect(plane);
    assert_eq!(
        send_header(&mut stream, request).await,
        json!({"ok":true,"status":"ready"})
    );
    stream
}

async fn finish(mut stream: BufReader<UnixStream>, value: &[u8]) -> Value {
    stream.write_all(value).await.unwrap();
    stream.shutdown().await.unwrap();
    reply(&mut stream).await
}

#[tokio::test]
async fn private_agent_stage_rejects_release_token_claimed_actor_and_foreign_target_before_ready() {
    let mut f = Fixture::new();
    let mut wrong_token = f.stage(1);
    wrong_token["capability"] = json!(f.release_token);
    let mut forged_project = f.stage(1);
    forged_project["destination"]["project_id"] = json!("foreign-project");
    let mut forged_agent = f.stage(1);
    forged_agent["agent_id"] = json!("foreign-agent");
    for request in [wrong_token, forged_project, forged_agent] {
        assert_eq!(
            send_header(&mut connect(&f.plane), &request).await["error"],
            "unauthorized"
        );
    }
    let foreign_source = f.root.path().join("foreign-source");
    std::fs::create_dir(&foreign_source).unwrap();
    let foreign = f.app.add_project(foreign_source, "main".into());
    let target = f
        .app
        .tasks_create(&json!({"project_id":foreign,"title":"Foreign target"}))
        .unwrap()
        .expect_answered("tasks.create");
    let mut foreign_task = f.stage(1);
    foreign_task["destination"] =
        json!({"target":"comment","draft_id":new_uuid(),"task_id":target["task"]["id"]});
    assert_eq!(
        send_header(&mut connect(&f.plane), &foreign_task).await["error"],
        "secret_unavailable"
    );
    assert_eq!(f.retained(), 0);
}

#[tokio::test]
async fn private_agent_stage_child_can_stage_and_cannot_use_token_for_release_or_mcp() {
    let mut f = Fixture::new();
    let synthetic_mcp = "fixture-mcp-authority";
    f.app
        .test_install_mcp_token(f.agent.clone(), synthetic_mcp.into());
    let thread = f.thread_secret();
    assert_eq!(
        get(&f, &thread, &f.stage_token).await,
        json!({"ok":false,"error":"unauthorized"})
    );
    let auth = |token| {
        let request = json!({"task_id": f.agent, "session_token": token});
        crate::app::mcp::authenticated_mcp_owner(&request, &f.app.session_registry).is_some()
    };
    assert!(auth(synthetic_mcp));
    assert!(!auth(&f.stage_token));
    let request = f.stage(MARKER.len());
    assert_eq!(
        finish(ready(&f.plane, &request).await, MARKER).await["status"],
        "staged"
    );
    assert_eq!(f.retained(), 1);
}

#[tokio::test]
async fn private_agent_stage_race_preserves_winning_bytes_metadata_and_single_audit_fact() {
    let f = Fixture::new();
    let replacement = vec![b'x'; MARKER.len()];
    let request = f.stage(MARKER.len());
    let (one, two) = tokio::join!(ready(&f.plane, &request), ready(&f.plane, &request));
    let (a, b) = tokio::join!(finish(one, MARKER), finish(two, &replacement));
    let (fresh, duplicate, winner) = if a["status"] == "staged" {
        (a, b, MARKER)
    } else {
        (b, a, &replacement[..])
    };
    assert_eq!(fresh["status"], "staged");
    assert_eq!(duplicate["status"], "already_staged");
    assert_eq!(fresh["secret"], duplicate["secret"]);
    let status = send_header(&mut connect(&f.plane), &f.status(&request)).await;
    assert_eq!(status["secret"], fresh["secret"]);
    assert_encrypted_stage(&f, &fresh, winner);
    assert_no_marker(f.store(), winner);
}

fn assert_encrypted_stage(f: &Fixture, reply: &Value, winner: &[u8]) {
    let id = reply["secret"]["secret_id"].as_str().unwrap();
    let record = f.store().writer().task_secret_record(id).unwrap().unwrap();
    assert!(record.record.upload_digest.is_none());
    let vault = crate::secrets::vault::Vault::open(f.root.path(), true).unwrap();
    assert!(vault.read(&record.record.context).unwrap().as_bytes() == winner);
    let count: i64 = f.store().writer_for_test().query_row(
        "SELECT COUNT(*) FROM secret_audit WHERE secret_id=?1 AND outcome='created'
         AND actor_kind='agent' AND actor_id=?2 AND actor_generation IS NOT NULL AND actor_incarnation IS NOT NULL",
        (id, &f.agent), |row| row.get(0),
    ).unwrap();
    assert_eq!(count, 1);
    assert_eq!(f.retained(), 1);
}

fn assert_no_marker(store: &Store, marker: &[u8]) {
    let connection = store.writer_for_test();
    let db: String = connection
        .query_row(
            "SELECT file FROM pragma_database_list WHERE name='main'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let paths = [db.clone(), format!("{db}-wal")];
    for path in paths {
        let bytes = std::fs::read(path).unwrap();
        assert!(!bytes.windows(marker.len()).any(|part| part == marker));
    }
    let audit: i64 = connection.query_row(
        "SELECT COUNT(*) FROM secret_audit WHERE instr(COALESCE(actor_id,'') || COALESCE(creator,'') ||
         COALESCE(request_id,'') || COALESCE(outcome,''),?1)>0",
        [std::str::from_utf8(marker).unwrap()], |r| r.get(0),
    ).unwrap();
    assert_eq!(audit, 0);
}

#[tokio::test]
async fn private_agent_stage_replay_checks_metadata_and_rotates_tokens_without_losing_status() {
    let mut f = Fixture::new();
    let request = f.stage(1);
    let fresh = finish(ready(&f.plane, &request).await, b"x").await;
    f.rotate();
    assert_eq!(
        send_header(&mut connect(&f.plane), &request).await["error"],
        "unauthorized"
    );
    let status = send_header(&mut connect(&f.plane), &f.status(&request)).await;
    assert_eq!(status["secret"], fresh["secret"]);
    let mut retry = request.clone();
    retry["capability"] = json!(f.stage_token);
    let duplicate = send_header(&mut connect(&f.plane), &retry).await;
    assert_eq!(duplicate["status"], "already_staged");
    retry["destination"]["draft_id"] = json!(new_uuid());
    assert_eq!(
        send_header(&mut connect(&f.plane), &retry).await["error"],
        "secret_conflict"
    );
}

#[tokio::test]
async fn private_agent_stage_rechecks_rotation_between_ready_and_commit() {
    let mut f = Fixture::new();
    let stream = ready(&f.plane, &f.stage(1)).await;
    f.rotate();
    assert_eq!(finish(stream, b"x").await["error"], "unauthorized");
    assert_eq!(f.retained(), 0);
}

#[tokio::test]
async fn private_agent_stage_rechecks_committed_membership_between_ready_and_commit() {
    let f = Fixture::new();
    let stream = ready(&f.plane, &f.stage(1)).await;
    f.mark_membership_dirty();
    assert_eq!(finish(stream, b"x").await["error"], "secret_unavailable");
    assert_eq!(f.retained(), 0);
}

#[tokio::test]
async fn private_agent_stage_rejects_oversize_truncated_trailing_nul_and_invalid_utf8() {
    let f = Fixture::new();
    assert_eq!(
        send_header(&mut connect(&f.plane), &f.stage(MAX_VALUE_BYTES + 1)).await["error"],
        "secret_invalid"
    );
    for bytes in [&b""[..], b"ab", b"\0", b"\xff"] {
        assert_eq!(
            finish(ready(&f.plane, &f.stage(1)).await, bytes).await["error"],
            "secret_invalid"
        );
    }
    assert_eq!(f.retained(), 0);
}

async fn get(f: &Fixture, id: &str, token: &str) -> Value {
    let path = f.root.path().join("release.sock");
    let listener = bind_private_listener(&path).await.unwrap();
    let task = tokio::spawn(transport::serve(listener, f.release_plane.clone()));
    let client = UnixStream::connect(&path).await.unwrap();
    let mut client = BufReader::new(client);
    let response = send_header(
        &mut client,
        &json!({
            "agent_id": f.agent, "capability": token, "secret_id": id, "request_id": new_uuid()
        }),
    )
    .await;
    if response["ok"] == true {
        let mut received = Zeroizing::new(vec![0; response["length"].as_u64().unwrap() as usize]);
        client.read_exact(&mut received).await.unwrap();
        assert!(received.as_slice() == b"fixture thread value");
    }
    task.abort();
    task.await.unwrap_err();
    std::fs::remove_file(path).unwrap();
    response
}

async fn start_listener(f: &Fixture, path: &Path) -> JoinHandle<()> {
    let listener = bind_private_listener(path).await.unwrap();
    tokio::spawn(serve(listener, f.plane.clone()))
}

#[tokio::test]
async fn private_agent_stage_three_ready_jobs_and_fourth_connection_leave_legacy_get_capacity() {
    let f = Fixture::new();
    let thread = f.thread_secret();
    let path = f.root.path().join("stage.sock");
    let listener = start_listener(&f, &path).await;
    let mut slow = Vec::new();
    for _ in 0..3 {
        let stream = connect(&f.plane);
        slow.push(stream);
        assert_eq!(
            send_header(slow.last_mut().unwrap(), &f.stage(2)).await["status"],
            "ready"
        );
    }
    assert!(matches!(
        f.service().agent_stage_job(),
        Err(SecretError::Limit)
    ));
    let mut refused = UnixStream::connect(path).await.unwrap();
    let mut byte = [0];
    assert_eq!(refused.read(&mut byte).await.unwrap(), 0);
    assert_eq!(get(&f, &thread, &f.release_token).await["ok"], true);
    assert_eq!(f.plane.stage_connections.available_permits(), 0);
    drop(slow);
    listener.abort();
}

#[tokio::test(start_paused = true)]
async fn private_agent_stage_three_partial_headers_leave_legacy_get_capacity() {
    let _clock = hold_socket_clock();
    let f = Fixture::new();
    let thread = f.thread_secret();
    let mut slow = [connect(&f.plane), connect(&f.plane), connect(&f.plane)];
    for client in &mut slow {
        client.write_all(b"{").await.unwrap();
    }
    assert!(f.plane.admit().is_none());
    assert_eq!(get(&f, &thread, &f.release_token).await["ok"], true);
    assert_eq!(f.plane.stage_connections.available_permits(), 0);
    drop(slow);
}

fn timed_socket_pair() -> (UnixStream, std::os::unix::net::UnixStream) {
    // Keep producer I/O synchronous so a paused clock cannot auto-advance
    // while the test awaits the client's socket readiness.
    let (server, client) = std::os::unix::net::UnixStream::pair().unwrap();
    server.set_nonblocking(true).unwrap();
    (UnixStream::from_std(server).unwrap(), client)
}

#[tokio::test(start_paused = true)]
async fn private_agent_stage_value_frame_deadline_does_not_renew_on_progress() {
    use std::io::Write;
    let (mut server, mut client) = timed_socket_pair();
    let deadline = Instant::now() + VALUE_BUDGET;
    let job = tokio::spawn(async move { timeout_at(deadline, read_value(&mut server, 2)).await });
    tokio::time::advance(Duration::from_millis(700)).await;
    assert!(!job.is_finished());
    client.write_all(b"x").unwrap();
    tokio::time::advance(Duration::from_millis(350)).await;
    assert!(job.await.unwrap().is_err());
}

#[tokio::test]
async fn private_agent_stage_rechecks_saved_generation_between_ready_and_commit() {
    let mut f = Fixture::new();
    let stream = ready(&f.plane, &f.stage(1)).await;
    let mut owner = f.app.take_run(&f.owner).unwrap();
    let agent = owner.agents.by_id_mut(&f.agent).unwrap();
    agent.thread.id = new_uuid();
    agent.thread.generation_revision += 1;
    f.app.finish_run_mutation(f.owner.clone(), owner).unwrap();
    assert_eq!(finish(stream, b"x").await["error"], "unauthorized");
    assert_eq!(f.retained(), 0);
}

#[tokio::test]
async fn private_agent_stage_rechecks_target_after_ready() {
    let mut f = Fixture::new();
    let target = f
        .app
        .tasks_create(&json!({"project_id":f.project,"title":"Existing target"}))
        .unwrap()
        .expect_answered("tasks.create");
    let target = target["task"]["id"].as_str().unwrap();
    let mut frame = f.stage(1);
    frame["destination"] = json!({"target":"body","draft_id":new_uuid(),"task_id":target});
    let stream = ready(&f.plane, &frame).await;
    f.store()
        .writer_for_test()
        .execute("DELETE FROM tracker_tasks WHERE id=?1", [target])
        .unwrap();
    assert_eq!(finish(stream, b"x").await["error"], "secret_unavailable");
    assert_eq!(f.retained(), 0);
}

fn seed_quota(f: &Fixture, count: usize, attached: bool) {
    let caller = f
        .plane
        .backend
        .authority
        .authenticate_stage(&f.agent, &f.stage_token)
        .unwrap();
    let now = f.store().writer().secret_clock_highwater().unwrap();
    let mut connection = f.store().writer_for_test();
    connection
        .pragma_update(None, "synchronous", "FULL")
        .unwrap();
    let tx = connection.transaction().unwrap();
    for index in 0..count {
        let agent = if attached {
            format!("fixture-other-{index}")
        } else {
            f.agent.clone()
        };
        let staged = quota_record(&caller, agent, now);
        crate::store::secrets::stage_task_secret_in(&tx, &staged).unwrap();
        if attached {
            tx.execute(
                "UPDATE secret_records SET attached_at=created_at,message_operation_id=?2 WHERE id=?1",
                (&staged.record.context.id, new_uuid()),
            ).unwrap();
        }
        if attached && index % 4 == 0 {
            tx.execute(
                "UPDATE secret_records SET revoked_at=created_at,revocation_reason='revoked' WHERE id=?1",
                [&staged.record.context.id],
            ).unwrap();
        }
    }
    tx.commit().unwrap();
}

fn quota_record(
    caller: &crate::secrets::SecretCaller,
    agent: String,
    now: i64,
) -> crate::store::secrets::TaskSecretRecord {
    use crate::secrets::{SecretRecord, TaskStageContext, TaskStageTarget};
    use crate::store::secrets::{TaskSecretCreator, TaskSecretRecord};
    let creator = TaskSecretCreator::Agent {
        id: agent,
        generation: new_uuid(),
        incarnation: new_uuid(),
    };
    TaskSecretRecord {
        record: SecretRecord {
            context: SecretContext {
                id: format!("sec_{}", new_uuid()),
                device_id: caller.device_id.clone(),
                creator: creator.key(),
                name: "FIXTURE_QUOTA".into(),
                ttl_seconds: None,
                grant: GrantScope::Project {
                    project_id: caller.project_id.clone(),
                },
                stage: TaskStageContext::Task(TaskStageTarget::NewBody {
                    project_id: caller.project_id.clone(),
                    draft_id: new_uuid(),
                }),
            },
            created_at: now,
            attached_at: None,
            expires_at: None,
            revoked_at: None,
            revocation_reason: None,
            revision: 1,
            message_operation_id: None,
            upload_request_id: new_uuid(),
            upload_digest: None,
            blob_present: true,
        },
        creator,
    }
}

async fn race_last_slot(f: &Fixture) {
    let first = f.stage(1);
    let second = f.stage(1);
    let (one, two) = tokio::join!(ready(&f.plane, &first), ready(&f.plane, &second));
    let (a, b) = tokio::join!(finish(one, b"x"), finish(two, b"y"));
    let replies = [a, b];
    assert_eq!(
        replies.iter().filter(|r| r["status"] == "staged").count(),
        1
    );
    assert_eq!(
        replies
            .iter()
            .filter(|r| r["error"] == "secret_limit")
            .count(),
        1
    );
}

#[tokio::test]
async fn private_agent_stage_live_quota_races_across_generations() {
    let f = Fixture::new();
    seed_quota(&f, 99, false);
    race_last_slot(&f).await;
    assert_eq!(f.retained(), 100);
    assert_eq!(
        send_header(&mut connect(&f.plane), &f.stage(1)).await["error"],
        "secret_limit"
    );
}

#[tokio::test(start_paused = true)]
async fn private_agent_stage_retained_quota_counts_attached_and_leaves_thread_headroom() {
    let _clock = hold_socket_clock();
    let f = Fixture::new();
    seed_quota(&f, 799, true);
    race_last_slot(&f).await;
    assert_eq!(f.retained(), 800);
    let id = f.thread_secret();
    assert_eq!(get(&f, &id, &f.release_token).await["ok"], true);
}

struct TestClock(std::sync::atomic::AtomicI64);

impl crate::secrets::Clock for TestClock {
    fn wall_seconds(&self) -> i64 {
        self.0.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn monotonic_seconds(&self) -> u64 {
        self.wall_seconds() as u64
    }
}

#[tokio::test]
async fn private_agent_stage_status_and_sweep_use_existing_24_hour_lifetime() {
    use crate::secrets::STAGED_LIFETIME_SECONDS;
    let now = 1_700_000_000;
    let clock = Arc::new(TestClock(now.into()));
    let f = Fixture::with_clock(Some(clock.clone()));
    let request = f.stage(1);
    let fresh = finish(ready(&f.plane, &request).await, b"x").await;
    assert_eq!(
        fresh["status"],
        "staged",
        "stage reply {fresh}, fixture time {now}, persisted floor {}",
        f.store().writer().secret_clock_highwater().unwrap()
    );
    assert_eq!(
        fresh["secret"]["staged_until"],
        now + STAGED_LIFETIME_SECONDS
    );
    clock.0.store(
        now + STAGED_LIFETIME_SECONDS,
        std::sync::atomic::Ordering::SeqCst,
    );
    let status = send_header(&mut connect(&f.plane), &f.status(&request)).await;
    assert_eq!(status["state"], "expired");
    assert_eq!(f.service().sweep().unwrap().deleted, 1);
    let id = fresh["secret"]["secret_id"].as_str().unwrap();
    let saved = f.store().writer().task_secret_record(id).unwrap().unwrap();
    assert_eq!(saved.record.revocation_reason.as_deref(), Some("expired"));
    assert!(!saved.record.blob_present);
    assert_eq!(
        send_header(&mut connect(&f.plane), &request).await["status"],
        "already_staged"
    );
}

#[tokio::test]
async fn private_agent_stage_failed_metadata_allocation_leaves_only_sweepable_ciphertext() {
    let f = Fixture::new();
    let request = f.stage(MARKER.len());
    let stream = ready(&f.plane, &request).await;
    f.store().writer_for_test().execute_batch(
        "CREATE TRIGGER fixture_reject_stage BEFORE INSERT ON secret_records WHEN NEW.origin='private'
         BEGIN SELECT RAISE(ABORT,'fixture allocation failed'); END;",
    ).unwrap();
    assert_eq!(finish(stream, MARKER).await["error"], "secret_unavailable");
    assert_eq!(f.retained(), 0);
    assert_eq!(f.service().sweep().unwrap().deleted, 1);
    assert_no_marker(f.store(), MARKER);
}

#[tokio::test]
async fn private_agent_stage_cancelled_blocking_job_keeps_capacity_until_worker_exits() {
    let f = Fixture::new();
    let thread = f.thread_secret();
    let service = f.service();
    let stages = [
        service.agent_stage_job().unwrap(),
        service.agent_stage_job().unwrap(),
    ];
    let permit = service.agent_stage_job().unwrap();
    let (entered, wait_entered) = tokio::sync::oneshot::channel();
    let (release, wait_release) = std::sync::mpsc::channel();
    let worker_done = Arc::new(tokio::sync::Notify::new());
    let done = worker_done.clone();
    let task = tokio::spawn(blocking(move || {
        let _ = entered.send(());
        wait_release.recv().unwrap();
        drop(permit);
        done.notify_one();
        Ok(())
    }));
    wait_entered.await.unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert!(matches!(service.agent_stage_job(), Err(SecretError::Limit)));
    assert_eq!(get(&f, &thread, &f.release_token).await["ok"], true);
    release.send(()).unwrap();
    worker_done.notified().await;
    assert!(service.agent_stage_job().is_ok());
    drop(stages);
}

#[tokio::test(start_paused = true)]
async fn private_agent_stage_pre_auth_deadline_does_not_renew_on_progress() {
    use std::io::Write;
    let (mut server, mut client) = timed_socket_pair();
    let deadline = Instant::now() + transport::PRE_AUTH_BUDGET;
    let job = tokio::spawn(async move { timeout_at(deadline, read_header(&mut server)).await });
    client.write_all(b"{").unwrap();
    tokio::time::advance(Duration::from_millis(180)).await;
    assert!(!job.is_finished());
    client.write_all(b" ").unwrap();
    tokio::time::advance(Duration::from_millis(80)).await;
    assert!(job.await.unwrap().is_err());
}

#[tokio::test]
async fn private_agent_stage_accepts_exact_value_limit() {
    let f = Fixture::new();
    let bytes = vec![b'x'; MAX_VALUE_BYTES];
    let fresh = finish(ready(&f.plane, &f.stage(bytes.len())).await, &bytes).await;
    assert_eq!(fresh["status"], "staged");
    assert_encrypted_stage(&f, &fresh, &bytes);
}

#[test]
fn private_agent_stage_launch_requires_an_eligible_current_issuer() {
    let mut f = Fixture::new();
    let router = f
        .app
        .session_registry
        .register_mcp_router("fixture-capture".into(), "router-fixture".into());
    let issuer = crate::app::runtime::sessions::McpIssuer::Router(router);
    assert!(f.app.mint_secret_launch(&issuer, &f.project).is_none());

    let issuer = f.app.live_mcp_issuer(&f.owner, &f.agent).unwrap();
    let launch = f.app.mint_secret_launch(&issuer, &f.project).unwrap();
    let spec = secret_launch::apply(crate::pty::HarnessSpec::new("fixture"), Some(launch));
    assert!(spec
        .env
        .iter()
        .any(|(key, _)| key == "BRIDGE_SECRET_STAGE_SOCKET"));
    assert!(spec
        .env
        .iter()
        .any(|(key, _)| key == "BRIDGE_SECRET_STAGE_TOKEN"));
    assert!(f
        .plane
        .backend
        .authority
        .authenticate_stage(&f.agent, &f.stage_token)
        .is_none());
}

mod binding;
