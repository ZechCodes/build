use super::super::workflow::lifecycle_offlock::{frame_on_a_thread, frame_on_a_thread_with};
use super::super::{project_agent, tracker};
use super::*;
use crate::app::{DeferredJob, SyncPass};
use crate::source_sync::{sync_lock_identity, SyncLock};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const SYNC_TIME: i64 = 2_002_000;
const REMOVALS: [&str; 4] = [
    "workspace.delete",
    "workspace.reclaim",
    "workspace.remove_directory",
    "project.delete",
];

struct Fixture {
    temp: tempfile::TempDir,
    state: Arc<AppMutex>,
    sync_project: String,
    sync_path: PathBuf,
    linked_project: String,
    removal: Value,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let (mut app, sync_project) = tracker::tracked_with_origin(temp.path());
        let source = &app.projects.get(&sync_project).unwrap().sources[0];
        let sync_path = source.path.clone();
        let linked = temp.path().join("linked-source");
        git_in(
            &sync_path,
            &[
                "worktree",
                "add",
                "-b",
                "linked-base",
                linked.to_str().unwrap(),
            ],
        );
        assert_ne!(sync_path, linked);
        assert_eq!(sync_lock_identity(&sync_path), sync_lock_identity(&linked));

        let linked_project = app.add_project(linked.clone(), "linked-base".into());
        let workspace = project_agent::workspace(&mut app, &linked_project, "linked-workspace");
        let directory = &app.workspaces.get(&workspace).unwrap().directories[0];
        assert_eq!(directory.source_path, linked.canonicalize().unwrap());
        let removal = json!({ "workspace_id": workspace, "directory_id": directory.id });
        // A cut's request for its own source must not get ahead of the manual
        // request exercised here.
        app.source_sync_requested.clear();
        Self {
            temp,
            state: app.shared(),
            sync_project,
            sync_path,
            linked_project,
            removal,
        }
    }

    fn request_sync(&self, project: &str) -> String {
        let source = self
            .state
            .lock()
            .unwrap()
            .projects
            .get(project)
            .unwrap()
            .sources[0]
            .id
            .clone();
        let answer = call(
            &self.state,
            "project.sync_source",
            json!({ "project_id": project, "source_id": source }),
        );
        assert_eq!(answer["ok"], true, "{answer:?}");
        source
    }

    fn last_sync(&self, project: &str) -> Option<i64> {
        self.state
            .lock()
            .unwrap()
            .projects
            .get(project)
            .unwrap()
            .sources[0]
            .sync_status
            .as_ref()
            .map(|status| status.last_attempt_ms)
    }

    fn removal_params(&self, method: &str) -> Value {
        match method {
            "workspace.remove_directory" => self.removal.clone(),
            "project.delete" => json!({"project_id": self.linked_project, "confirm": true}),
            _ => json!({ "workspace_id": self.removal["workspace_id"] }),
        }
    }

    fn dispatch_removal(
        &self,
        method: &str,
    ) -> (Result<Value, crate::api::ApiError>, Option<DeferredJob>) {
        self.state
            .lock()
            .unwrap()
            .dispatch_deferring(method, &self.removal_params(method))
    }

    fn finish_removal(&self, method: &str, mut work: DeferredJob) {
        let params = self.removal_params(method);
        loop {
            let done = work.run();
            let next = self
                .state
                .lock()
                .unwrap()
                .apply_deferred_stage(method, &params, done);
            match next {
                DeferredNext::Again(next) => work = next,
                DeferredNext::Answered(answer) => {
                    assert!(answer.is_ok(), "{method}: {answer:?}");
                    return;
                }
            }
        }
    }
}

#[test]
fn removal_refuses_sync_of_a_distinct_linked_git_source() {
    let f = Fixture::new();
    let before = f.last_sync(&f.sync_project);
    f.request_sync(&f.sync_project);
    std::thread::scope(|scope| {
        let (ready, locked) = mpsc::channel();
        let (release, released) = mpsc::channel();
        let path = &f.sync_path;
        let holding = scope.spawn(move || {
            let (_held, _) = SyncLock::acquire(path, Duration::ZERO).unwrap();
            ready.send(()).unwrap();
            let _ = released.recv();
        });
        locked.recv_timeout(Duration::from_secs(15)).unwrap();
        let sync = scope.spawn(|| AppState::sync_sources(&f.state, SyncPass::Requested, SYNC_TIME));
        let deadline = Instant::now() + Duration::from_secs(15);
        while !f.state.lock().unwrap().path_filesystem_busy(&f.sync_path) {
            assert!(
                Instant::now() < deadline && !sync.is_finished(),
                "sync did not claim its source"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            f.last_sync(&f.sync_project),
            before,
            "sync still waits on the Git lock"
        );

        let refusals = REMOVALS.map(|method| (method, f.dispatch_removal(method)));
        release.send(()).unwrap();
        holding.join().unwrap();
        sync.join().unwrap();
        for (method, (refused, work)) in refusals {
            assert!(work.is_none(), "{method} raced shared Git registration");
            assert_eq!(refused.unwrap_err().code(), "busy", "{method}");
        }
    });
    assert_eq!(f.last_sync(&f.sync_project), Some(SYNC_TIME));
}

#[test]
fn sync_waits_for_removal_from_a_distinct_linked_git_source() {
    for method in REMOVALS {
        let f = Fixture::new();
        let (independent, independent_checkout) = independent_source(&f);
        let before = f.last_sync(&f.sync_project);
        let (answer, pending) = f.dispatch_removal(method);
        assert!(answer.is_ok(), "{method}: {answer:?}");
        let mut pending = pending.unwrap();
        if method == "project.delete" {
            let done = pending.run();
            let mut app = f.state.lock().unwrap();
            let DeferredNext::Again(next) =
                app.apply_deferred_stage(method, &f.removal_params(method), done)
            else {
                panic!("recorded project deletion did not reach its cleanup stage");
            };
            assert!(!app.project_deletion_records().unwrap().is_empty());
            pending = next;
        }

        let sync_source = f.request_sync(&f.sync_project);
        f.request_sync(&independent);
        AppState::sync_sources(&f.state, SyncPass::Requested, SYNC_TIME);
        assert_eq!(
            f.last_sync(&f.sync_project),
            before,
            "sync raced shared Git registration during {method}"
        );
        assert!(f
            .state
            .lock()
            .unwrap()
            .source_sync_requested
            .contains_key(&(f.sync_project.clone(), sync_source)));
        assert_eq!(f.last_sync(&independent), Some(SYNC_TIME));
        assert!(independent_checkout.join("published.txt").is_file());

        f.finish_removal(method, pending);
        AppState::sync_sources(&f.state, SyncPass::Requested, SYNC_TIME + 1);
        assert_eq!(
            f.last_sync(&f.sync_project),
            Some(SYNC_TIME + 1),
            "sync remained blocked after {method}"
        );
        assert_eq!(f.last_sync(&independent), Some(SYNC_TIME));
    }
}

#[test]
fn linked_source_cut_blocks_workspace_deletion_while_fetching() {
    cut_blocks_linked_removal_while_fetching("workspace.delete");
}

#[test]
fn global_fences_linked_source_cut_blocks_reclaim_while_fetching() {
    cut_blocks_linked_removal_while_fetching("workspace.reclaim");
}

fn cut_blocks_linked_removal_while_fetching(method: &str) {
    let f = Fixture::new();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("git://{}/cut", listener.local_addr().unwrap());
    git_in(&f.sync_path, &["remote", "set-url", "origin", &url]);
    let creating = frame_on_a_thread(
        &f.state,
        "cut",
        "workspace.create",
        json!({"project_id": f.sync_project, "name": "Fetching cut", "isolation": "worktree"}),
    );
    let fetch = wait_for_cut_fetch(&listener);
    let git_is_busy = SyncLock::acquire(&f.sync_path, Duration::ZERO).is_none();
    let (refused, pending) = f.dispatch_removal(method);
    drop(fetch);
    let created = creating.recv_timeout(Duration::from_secs(20)).unwrap();
    assert_eq!(created["ok"], true, "{created}");
    assert!(git_is_busy, "the cut must own the common Git directory");
    assert!(
        pending.is_none(),
        "{method} raced the common Git registration"
    );
    assert_eq!(refused.unwrap_err().code(), "busy");
}

#[test]
fn global_fences_unrelated_source_move_finishes_during_cut_and_linked_move_waits() {
    let f = Fixture::new();
    let old_source = f.temp.path().join("linked-source");
    let unrelated_source = crate::git_fixture::init_repo_named(f.temp.path(), "edit-unrelated");
    let related_move = source_move_params(&f, &old_source, "move-linked");
    let unrelated_move = source_move_params(&f, &unrelated_source, "move-unrelated");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("git://{}/cut", listener.local_addr().unwrap());
    git_in(&f.sync_path, &["remote", "set-url", "origin", &url]);
    let creating = frame_on_a_thread(
        &f.state,
        "cut",
        "workspace.create",
        json!({"project_id": f.sync_project, "name": "Fetching cut", "isolation": "worktree"}),
    );
    let fetch = wait_for_cut_fetch(&listener);
    let (waiting, waited) = mpsc::channel();
    let related = frame_on_a_thread_with(
        &f.state,
        "linked-edit",
        "project.update_source",
        related_move,
        move || {
            crate::source_sync::install_test_sync_lock_wait_witness(move || {
                let _ = waiting.send(());
            });
        },
    );
    let unrelated = frame_on_a_thread(
        &f.state,
        "unrelated-edit",
        "project.update_source",
        unrelated_move,
    );
    let linked_waited = waited.recv_timeout(Duration::from_secs(5));
    let finished = unrelated.recv_timeout(Duration::from_secs(5));
    drop(fetch);
    let created = creating.recv_timeout(Duration::from_secs(20)).unwrap();
    let moved = finished.expect("the unrelated move must finish while the cut holds Git");
    assert_eq!(moved["ok"], true, "{moved}");
    linked_waited.expect("the linked source move reached the held repository lock");
    let moved = related.recv_timeout(Duration::from_secs(20)).unwrap();
    assert_eq!(moved["ok"], true, "{moved}");
    assert_eq!(created["ok"], true, "{created}");
}

fn source_move_params(f: &Fixture, source: &Path, destination: &str) -> Value {
    let name = format!("{destination}-home");
    let home = crate::git_fixture::init_repo_named(f.temp.path(), &name);
    let destination = crate::git_fixture::init_repo_named(f.temp.path(), destination);
    let created = frame_on_a_thread(
        &f.state,
        "source-move-fixture",
        "project.create",
        json!({"name": name, "sources": [{"path": home}, {"path": source}]}),
    )
    .recv_timeout(Duration::from_secs(20))
    .unwrap();
    assert_eq!(created["ok"], true, "{created}");
    json!({"project_id": created["result"]["project_id"], "source_id": "source-2", "path": destination})
}

fn wait_for_cut_fetch(listener: &TcpListener) -> TcpStream {
    listener.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        match listener.accept() {
            Ok((stream, _)) => return stream,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(
                    Instant::now() < deadline,
                    "the cut must start its Git fetch"
                );
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(error) => panic!("accept cut fetch: {error}"),
        }
    }
}

#[test]
fn linked_source_cut_and_retry_refuse_pending_removal_while_independent_cut_proceeds() {
    cut_refuses_linked_removal_while_independent_cut_proceeds("workspace.delete");
}

#[test]
fn global_fences_creation_proceeds_beside_unrelated_reclaim_and_refuses_shared_git() {
    cut_refuses_linked_removal_while_independent_cut_proceeds("workspace.reclaim");
}

fn cut_refuses_linked_removal_while_independent_cut_proceeds(method: &str) {
    let f = Fixture::new();
    let (independent, _) = independent_source(&f);
    let before = remote_main(&f.sync_path);
    let advanced = advance_cut_origin(&f);
    assert_ne!(before, advanced);
    assert_eq!(remote_main(&f.sync_path), before);
    let retry = json!({"workspace_id": failed_cut(&f)});
    let (admitted, removal) = f.dispatch_removal(method);
    assert!(admitted.is_ok(), "{admitted:?}");
    // The shared drain reenters app state to claim the common Git directory.
    let workspace_rpc = |method, params| {
        frame_on_a_thread(&f.state, "linked-cut", method, params)
            .recv_timeout(Duration::from_secs(20))
            .expect("the workspace RPC must answer")
    };

    let refused = workspace_rpc(
        "workspace.create",
        json!({"project_id": f.sync_project, "name": "Blocked cut", "isolation": "worktree"}),
    );
    assert_eq!(
        refused["error_code"], "busy",
        "cut raced repository removal: {refused}"
    );
    assert_eq!(
        remote_main(&f.sync_path),
        before,
        "the refused cut must not fetch"
    );
    let refused_retry = workspace_rpc("workspace.retry", retry.clone());
    assert_eq!(
        refused_retry["error_code"], "busy",
        "retry raced repository removal: {refused_retry}"
    );

    assert_eq!(
        remote_main(&f.sync_path),
        before,
        "the refused retry must not fetch"
    );

    let other = workspace_rpc(
        "workspace.create",
        json!({"project_id": independent, "name": "Independent cut", "isolation": "worktree"}),
    );
    assert_eq!(other["ok"], true, "{other}");
    let checkout = PathBuf::from(other["result"]["directories"][0]["path"].as_str().unwrap());
    assert!(checkout.join("published.txt").is_file());

    f.finish_removal(method, removal.unwrap());
    let recovered = workspace_rpc("workspace.retry", retry);
    assert_eq!(recovered["ok"], true, "{recovered}");
    assert_eq!(remote_main(&f.sync_path), advanced);
    let checkout = PathBuf::from(
        recovered["result"]["directories"][0]["path"]
            .as_str()
            .unwrap(),
    );
    assert_eq!(
        std::fs::read_to_string(checkout.join("linked-update.txt")).unwrap(),
        "linked origin update\n"
    );
}

fn remote_main(path: &Path) -> git2::Oid {
    git2::Repository::open(path)
        .unwrap()
        .refname_to_id("refs/remotes/origin/main")
        .unwrap()
}

fn advance_cut_origin(f: &Fixture) -> git2::Oid {
    let source = git2::Repository::open(&f.sync_path).unwrap();
    let origin = source.find_remote("origin").unwrap();
    let root = f.temp.path();
    let editing = root.join("cut-origin-update");
    git_in(
        root,
        &["clone", origin.url().unwrap(), editing.to_str().unwrap()],
    );
    std::fs::write(editing.join("linked-update.txt"), "linked origin update\n").unwrap();
    git_in(&editing, &["add", "linked-update.txt"]);
    git_in(&editing, &["commit", "-m", "Update the linked cut origin"]);
    git_in(&editing, &["push", "origin", "HEAD:refs/heads/main"]);
    git2::Repository::open(&editing)
        .unwrap()
        .refname_to_id("HEAD")
        .unwrap()
}

fn failed_cut(f: &Fixture) -> String {
    let mut app = f.state.lock().unwrap();
    let source = &app.projects.get(&f.sync_project).unwrap().sources[0];
    let sources = [crate::workspace::WorkspaceSource {
        id: source.id.clone(),
        name: source.name.clone(),
        mount: source.mount.clone(),
        path: source.path.clone(),
        is_git: source.is_git,
        base_branch: source.base_branch.clone(),
    }];
    let saved = app
        .workspaces
        .begin_with_isolation(
            &f.sync_project,
            "Saved cut",
            &sources,
            crate::isolation::Isolation::Worktree,
        )
        .unwrap();
    app.workspaces.fail_if_still_provisioning(&saved.id);
    saved.id
}

fn independent_source(f: &Fixture) -> (String, PathBuf) {
    let root = f.temp.path();
    let origin = crate::git_fixture::init_repo_named(root, "independent-origin");
    let source = root.join("independent-source");
    git_in(
        root,
        &["clone", origin.to_str().unwrap(), source.to_str().unwrap()],
    );
    std::fs::write(origin.join("published.txt"), "remote update\n").unwrap();
    git_in(&origin, &["add", "published.txt"]);
    git_in(&origin, &["commit", "-m", "Update the independent source"]);
    assert_ne!(
        sync_lock_identity(&source),
        sync_lock_identity(&f.sync_path)
    );
    let project = f
        .state
        .lock()
        .unwrap()
        .add_project(source.clone(), "main".into());
    (project, source)
}
