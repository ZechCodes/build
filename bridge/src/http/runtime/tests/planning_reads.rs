//! Reads of saved planning tasks. They take the task's id under its old name too,
//! and have to answer the same over HTTPS and WebRTC.

use super::*;
use crate::app::{AppMutex, AppState};
use crate::carrier::{testing, FrameIntake, OutboundEnvelope, SessionSender};
use serde_json::Value;

const RTC_SESSION: &str = "planning-reads-rtc";

struct PlanningRead {
    method: &'static str,
    verb: &'static str,
    path: String,
    body: Option<Value>,
    params: Value,
}

fn saved_planning_tasks() -> (tempfile::TempDir, Arc<FrameIntake>, Vec<PlanningRead>) {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    let repo = crate::git_fixture::init_repo_named(&root, "repo");
    let context =
        crate::harness::HarnessContext::resolved(root.join("mcp.sock"), root.clone()).unwrap();
    let mut app = AppState::new_unrooted_configured(root.join("worktrees"), "main", true, context)
        .with_task_store(root.join("store"))
        .unwrap();
    app.add_project(repo, "main".into());
    let (single, staged) = app.save_planning_tasks_for_test();
    let intake = FrameIntake::new(
        AppState::handler(Arc::new(AppMutex::new(app))),
        crate::transport::generate_transport_keypair(),
    );
    (dir, intake, planning_reads(&single, &staged))
}

fn planning_reads(single: &str, staged: &str) -> Vec<PlanningRead> {
    vec![
        PlanningRead {
            method: "task.get",
            verb: "POST",
            path: format!("/v1/planning-tasks/{single}/detail-queries"),
            body: Some(json!({})),
            params: json!({"task_id":single}),
        },
        PlanningRead {
            method: "task.doc",
            verb: "POST",
            path: format!("/v1/planning-tasks/{single}/document-queries"),
            body: Some(json!({})),
            params: json!({"task_id":single}),
        },
        PlanningRead {
            method: "task.stages",
            verb: "GET",
            path: format!("/v1/planning-tasks/{staged}/stages"),
            body: None,
            params: json!({"task_id":staged}),
        },
        PlanningRead {
            method: "task.stage_doc",
            verb: "POST",
            path: format!("/v1/planning-tasks/{staged}/stages/stage-1/document-queries"),
            body: Some(json!({})),
            params: json!({"task_id":staged,"stage_id":"stage-1"}),
        },
    ]
}

async fn over_web_rtc(intake: &FrameIntake, reads: &[PlanningRead]) -> Vec<Value> {
    let mut wire = testing::ChannelWire::open();
    let key = crate::transport::generate_session_key();
    let init = testing::session_init(RTC_SESSION, intake.transport_public_key(), &key);
    wire.open_session(intake, RTC_SESSION, &init).unwrap();
    let mut replies = Vec::new();
    for read in reads {
        let payload = json!({"method":read.method,"id":read.method,"params":read.params});
        let request = testing::client_request(&key, RTC_SESSION, "data", payload);
        wire.accept(intake, request).await.unwrap();
        replies.push(web_rtc_reply(&mut wire, &key).await);
    }
    replies
}

async fn web_rtc_reply(wire: &mut testing::ChannelWire, key: &str) -> Value {
    tokio::time::timeout(testing::PATIENCE, async {
        loop {
            let next = wire.outbound.recv().await.unwrap();
            if matches!(next, OutboundEnvelope::SessionAccept { .. }) {
                continue;
            }
            let reply = SessionSender::decrypt_push(key, &next);
            if reply.get("ok").is_some() {
                return reply;
            }
        }
    })
    .await
    .expect("the WebRTC read gets a reply")
}

#[tokio::test]
async fn saved_planning_tasks_read_the_same_over_https_and_web_rtc() {
    let (_root, intake, reads) = saved_planning_tasks();
    let runtime = runtime_with(
        intake.execution(),
        Arc::new(WitnessVerifier {
            calls: Arc::new(AtomicUsize::new(0)),
            authority: Some(authority()),
        }),
    );
    let router = runtime.router();
    let opened = router
        .clone()
        .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
        .await
        .unwrap();
    let session = opening_id(opened).await;

    let direct = over_web_rtc(&intake, &reads).await;
    let mut differing = Vec::new();
    for (read, direct) in reads.iter().zip(direct) {
        assert_eq!(direct["ok"], true, "{} over WebRTC: {direct}", read.method);
        let (status, reply) =
            resource_json(&router, read.verb, &read.path, &session, read.body.clone()).await;
        if reply["result"] != direct["result"] {
            differing.push(format!("{}: {status} {reply}", read.method));
        }
    }
    assert!(differing.is_empty(), "{differing:#?}");
    runtime.shutdown();
}
