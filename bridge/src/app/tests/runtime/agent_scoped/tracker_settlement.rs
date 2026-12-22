//! A real narrow tool's deferral settles under the claim its tool makes, not
//! the device: a coding agent's anchored `comment_task` validates the commit
//! off the lock, then settles under the task and the calling agent only.
//! Drives the real socket path, with the commit graph check held.
use super::*;
use crate::app::mcp::{
    authenticated_mcp_owner, handle_coding_mcp_frame, AddressedSession, ControlPlane,
    McpConversationGeneration, Turn as ControlTurn, MCP_CONTROL_METHOD,
};
use crate::app::runtime::agents::scoped::agent_set;
use crate::app::scopes::{Reservation, ScopeSet};
use crate::app::tests::tracker::{filed, tracked};
use crate::app::tests::tracker_tools::coding_agent;
use crate::git_fixture::git_in;
use crate::reviews::model::ReviewSnapshot;
use crate::test_support::off_lock::{OffLockGate, OffLockGateHandle};
use crate::timing::FrameClock;
use std::sync::mpsc::Receiver;

const ANSWER: Duration = Duration::from_secs(30);
const TOKEN: &str = "tracker-settlement-token";

/// Everything the test needs from the state is read before any grant is
/// held: taking the app lock waits on every grant.
struct Commenting {
    _home: tempfile::TempDir,
    _root: tempfile::TempDir,
    state: Arc<AppMutex>,
    clock: Arc<FrameClock>,
    plane: Arc<ControlPlane>,
    caller: ScopeSet,
    unrelated: ScopeSet,
    frame: Value,
    generation: McpConversationGeneration,
    validation: OffLockGateHandle,
}

impl Commenting {
    /// A coding agent comments on a saved commit of a task in its project,
    /// beside an unrelated agent. The commit check waits for `validation`.
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let state_root = std::fs::canonicalize(root.path()).unwrap();
        let (home, mut app, project_id) = tracked(&state_root);
        let anchor = saved_commit(&mut app, &project_id);
        let caller = coding_agent(&mut app, &project_id, "comment-caller");
        let unrelated = coding_agent(&mut app, &project_id, "comment-unrelated");
        app.delivery_queue.clear_queued();
        app.test_install_mcp_token(caller.1.clone(), TOKEN.into());
        let action = crate::mcp::DoneServer::for_owner(&caller.1)
            .handle_message(
                &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
                    "name":"comment_task",
                    "arguments":{"task_id":anchor.task,"body":"saved commit line",
                        "anchor":anchor.anchor}}})
                .to_string(),
            )
            .action
            .expect("comment_task is a bridge action");
        let frame = json!({ "task_id": caller.1, "session_token": TOKEN, "request": action });
        let authenticated = authenticated_mcp_owner(&frame, &app.session_registry).unwrap();
        let Some(AddressedSession::Coding(generation)) =
            app.addressed_session(authenticated.into())
        else {
            panic!("a coding endpoint")
        };
        let (gate, validation) = OffLockGate::new();
        crate::reviews::read::install_commit_validation_gate(anchor.git_dir, gate);
        app.initialize_read_context();
        app.initialize_snapshot_projection();
        let (caller, unrelated) = (agent_grant(&app, &caller), agent_grant(&app, &unrelated));
        let (clock, plane) = (Arc::clone(&app.frame_clock), ControlPlane::new(&app));
        Self {
            _home: home,
            _root: root,
            state: app.shared(),
            clock,
            plane,
            caller,
            unrelated,
            frame,
            generation,
            validation,
        }
    }

    fn hold(&self, set: &ScopeSet) -> Reservation {
        self.state
            .scopes()
            .reserve("test.hold", set.clone(), None)
            .unwrap()
    }

    /// Send the frame through the socket path and wait for its commit check
    /// to arrive off the lock.
    fn dispatch(&self) -> Receiver<Option<Value>> {
        let (answered, answers) = std::sync::mpsc::channel();
        let (state, plane, frame, generation) = (
            Arc::clone(&self.state),
            Arc::clone(&self.plane),
            self.frame.clone(),
            self.generation.clone(),
        );
        let timer = self.clock.frame(MCP_CONTROL_METHOD);
        std::thread::spawn(move || {
            let reply = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let mut turn = ControlTurn::take(&plane, &timer).await;
                    handle_coding_mcp_frame(&state, &frame, &generation, &timer, &mut turn).await
                });
            let _ = answered.send(reply);
        });
        self.validation.wait_for_arrival();
        answers
    }
}

struct SavedCommit {
    task: String,
    anchor: Value,
    git_dir: PathBuf,
}

/// Commit one line in the project's repository and save it as a review
/// snapshot of a new task, so a comment can anchor to it.
fn saved_commit(app: &mut AppState, project_id: &str) -> SavedCommit {
    let repo_path = app.project_at(0).repo_path.clone();
    let repo = git2::Repository::open(&repo_path).unwrap();
    let base = repo.head().unwrap().target().unwrap();
    std::fs::write(repo_path.join("anchor.txt"), "saved line\n").unwrap();
    git_in(&repo_path, &["add", "anchor.txt"]);
    git_in(&repo_path, &["commit", "-m", "anchored change"]);
    let head = repo.head().unwrap().target().unwrap();
    let git_dir = repo.commondir().to_path_buf();
    let task = filed(app, project_id, "Settled under its claim")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let snapshot: ReviewSnapshot = serde_json::from_value(json!({
        "id":"anchor-snapshot", "number":0, "created_at":crate::store::now_rfc3339(),
        "author":{"kind":"user"}, "directories":[{
            "id":"anchor-directory", "source_id":"source", "name":"repo", "path":repo_path,
            "source_path":repo_path, "is_git":true, "status":"git", "common_git_dir":git_dir,
            "base":{"kind":"configured", "name":"main", "oid":base.to_string()}, "head":head.to_string()
        }]
    }))
    .unwrap();
    app.tracker_store()
        .unwrap()
        .save_review_snapshot(&task, "anchor-workspace", 0, snapshot)
        .unwrap();
    SavedCommit {
        task,
        anchor: json!({"snapshot_id":"anchor-snapshot", "directory_id":"anchor-directory",
            "path":"anchor.txt", "side":"new", "line":1, "commit":head.to_string()}),
        git_dir,
    }
}

fn agent_grant(app: &AppState, (owner, agent): &(String, String)) -> ScopeSet {
    let context = app.read_context.load();
    agent_set(
        &context
            .as_ref()
            .unwrap()
            .delivery_owners(owner, Some(agent))
            .unwrap(),
    )
    .unwrap()
}

fn commented(reply: Option<Value>) {
    let reply = reply.expect("the tool answers");
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(
        reply["result"]["comment"]["body"], "saved commit line",
        "{reply}"
    );
}

#[test]
fn anchored_mcp_comment_settles_beside_an_unrelated_agent_grant() {
    let fixture = Commenting::new();
    // Held from before dispatch: a device-wide settlement would wait here.
    let held = fixture.hold(&fixture.unrelated);
    let answers = fixture.dispatch();
    fixture.validation.release();
    let reply = answers.recv_timeout(ANSWER);
    drop(held);
    commented(reply.expect("settlement waited for an unrelated agent's grant"));
}

#[test]
fn anchored_mcp_comment_settlement_waits_for_a_grant_on_its_own_agent() {
    let fixture = Commenting::new();
    let answers = fixture.dispatch();
    let held = fixture.hold(&fixture.caller);
    fixture.validation.release();
    assert!(
        answers.recv_timeout(Duration::from_millis(300)).is_err(),
        "settlement ran beside a grant on the calling agent"
    );
    drop(held);
    commented(answers.recv_timeout(ANSWER).unwrap());
}
