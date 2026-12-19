//! An automatic watch must not publish a prerequisite owned by another writer.

use crate::app::mcp::{handle_authenticated_mcp_frame, ControlPlane, Turn, MCP_CONTROL_METHOD};
use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
use crate::app::tests::{
    project_agent::project_agent,
    req,
    tracker::{filed, tracked},
};
use crate::app::{AppMutex, AppState};
use crate::reviews::model::ReviewSnapshot;
use crate::store::{now_rfc3339, Store};
use crate::tracker::{Actor, TaskEventKind, TimelineEntry};
use serde_json::{json, Value};
use std::sync::{mpsc, Arc};
use std::time::Duration;

const TOKEN: &str = "test-ancestor-watch";
const PUBLISHED_TITLE: &str = "Published prerequisite";
const COMMITTED_TITLE: &str = "Prerequisite waiting for publication";

#[test]
fn filing_with_notify_user_watches_parent_without_publishing_its_prerequisite() {
    let fixture = Fixture::new();
    let request = json!({
        "action":"tracker_create_task", "title":"New child", "labels":[], "attachments":[],
        "placement":{"parent":{"under":fixture.parent}}, "notify_user":true,
    });
    fixture.assert_watch_is_local(request);
}

#[test]
fn placement_with_notify_user_watches_parent_without_publishing_its_prerequisite() {
    let fixture = Fixture::new();
    let request = json!({
        "action":"tracker_place_task", "task_id":fixture.child,
        "placement":{"later":true}, "notify_user":true,
    });
    fixture.assert_watch_is_local(request);
}

#[test]
fn anchored_comment_with_notify_user_watches_parent_without_publishing_its_prerequisite() {
    let mut fixture = Fixture::new();
    let anchor = fixture.install_review_anchor();
    let request = json!({
        "action":"tracker_review_comment_task", "task_id":fixture.child, "body":"A saved line",
        "attachments":[], "refs":[], "notify_user":true, "anchor":anchor,
    });
    fixture.assert_watch_is_local(request);
}

struct Fixture {
    _home: tempfile::TempDir,
    _repo: tempfile::TempDir,
    app: AppState,
    project: String,
    agent: String,
    parent: String,
    child: String,
    prerequisite: String,
}

impl Fixture {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let (repo, mut app, project) = tracked(home.path());
        let (_, agent) = project_agent(&mut app, &project);
        app.test_install_mcp_token(agent.clone(), TOKEN.into());
        let [parent, child, prerequisite] =
            ["Unwatched parent", "Child", PUBLISHED_TITLE].map(|title| {
                filed(&mut app, &project, title)["id"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            });
        for (method, task) in [("tasks.unwatch", &parent), ("tasks.watch", &prerequisite)] {
            let answer = app.handle(req(method, json!({"task_id":task})));
            assert_eq!(answer["ok"], true, "{answer}");
        }
        app.link_task_as_user(&json!({"task_id":child, "parent_task_id":parent}))
            .unwrap();
        let key = app.tracker_project_path(&project).unwrap();
        let store = app.tracker_store().unwrap();
        store
            .edit_waiting_on(
                &key,
                &parent,
                std::slice::from_ref(&prerequisite),
                &[],
                &Actor::User,
                &now_rfc3339(),
            )
            .unwrap();
        Self {
            _home: home,
            _repo: repo,
            app,
            project,
            agent,
            parent,
            child,
            prerequisite,
        }
    }

    fn install_review_anchor(&mut self) -> Value {
        let path = self.app.project_at(0).repo_path.clone();
        let repo = git2::Repository::open(&path).unwrap();
        let base = repo.head().unwrap().target().unwrap();
        std::fs::write(path.join("anchor.txt"), "saved line\n").unwrap();
        crate::git_fixture::git_in(&path, &["add", "anchor.txt"]);
        crate::git_fixture::git_in(&path, &["commit", "-m", "saved review line"]);
        let head = repo.head().unwrap().target().unwrap();
        let snapshot: ReviewSnapshot = serde_json::from_value(json!({
            "id":"ancestor-watch-snapshot", "number":0, "created_at":now_rfc3339(),
            "author":{"kind":"user"}, "directories":[{
                "id":"ancestor-watch-directory", "source_id":"source", "name":"repo", "path":path,
                "source_path":path, "is_git":true, "status":"git", "common_git_dir":repo.commondir(),
                "base":{"kind":"configured", "name":"main", "oid":base.to_string()}, "head":head.to_string()
            }]
        })).unwrap();
        self.app
            .tracker_store()
            .unwrap()
            .save_review_snapshot(&self.child, "ancestor-watch-workspace", 0, snapshot)
            .unwrap();
        json!({
            "snapshot_id":"ancestor-watch-snapshot", "directory_id":"ancestor-watch-directory",
            "path":"anchor.txt", "side":"new", "line":1, "commit":head.to_string(),
        })
    }

    fn assert_watch_is_local(mut self, request: Value) {
        self.app.initialize_read_context();
        self.app.initialize_snapshot_projection();
        let store = self.app.tracker_store().unwrap().clone();
        let plane = ControlPlane::new(&self.app);
        let clock = self.app.frame_clock.clone();
        let state = Arc::new(AppMutex::new(self.app));
        state.lock().unwrap().self_handle = Some(Arc::downgrade(&state));
        assert_eq!(
            published_watched_title(&state, &self.prerequisite).as_deref(),
            Some(PUBLISHED_TITLE),
        );
        let owners = OwnerChain {
            task: Some(self.prerequisite.clone()),
            ..OwnerChain::project(&self.project)
        };
        let keys = ScopeSet::builder()
            .exclusive(&owners, ScopeLevel::Task)
            .build();
        let grant = state
            .scopes()
            .reserve("test.prerequisite_writer", keys, None)
            .unwrap();

        // Model the other writer's interval between its durable commit and
        // publication. The automatic watch may save P but must not advance B.
        let mut blocker = store
            .load_tracker_task(&self.prerequisite)
            .unwrap()
            .unwrap();
        blocker.title = COMMITTED_TITLE.into();
        store
            .save_tracker_task_activity(&blocker, &[], &[])
            .unwrap();

        let (send, receive) = mpsc::channel();
        let frame = json!({"task_id":self.agent, "session_token":TOKEN, "request":request});
        let writing = std::thread::spawn({
            let state = Arc::clone(&state);
            move || {
                let reply = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap()
                    .block_on(async {
                        let timer = clock.frame(MCP_CONTROL_METHOD);
                        let mut turn = Turn::take(&plane, &timer).await;
                        handle_authenticated_mcp_frame(&state, &frame, &timer, &mut turn).await
                    });
                let _ = send.send(reply);
            }
        });
        let completed = receive.recv_timeout(Duration::from_secs(5));
        drop(grant);
        writing.join().unwrap();
        let reply = completed
            .expect("a prerequisite grant blocked the child operation")
            .unwrap();
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(reply["result"]["watched_task_id"], self.parent, "{reply}");
        assert_parent_watched(&store, &state, &self.parent);
        assert_eq!(
            published_watched_title(&state, &self.prerequisite).as_deref(),
            Some(PUBLISHED_TITLE),
            "the ancestor watch published a prerequisite without its claim",
        );
    }
}

fn assert_parent_watched(store: &Store, state: &AppMutex, parent: &str) {
    let saved = store.load_tracker_task(parent).unwrap().unwrap();
    assert!(saved.watched);
    assert!(store.load_tracker_timeline(parent).unwrap().iter().any(
        |entry| matches!(entry, TimelineEntry::Event(event) if event.kind == TaskEventKind::Watched)
    ));
    assert_eq!(published_watched_title(state, parent), Some(saved.title));
}

fn published_watched_title(state: &AppMutex, task: &str) -> Option<String> {
    state
        .lock()
        .unwrap()
        .snapshot_watched_task_rows()
        .into_iter()
        .find(|row| row["task_id"] == task)
        .map(|row| row["title"].as_str().unwrap().to_owned())
}
