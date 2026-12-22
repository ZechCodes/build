//! A worker may write to any of its project's sources, so while one holds
//! them none may move or leave; and while one is moving, no worker starts.

use super::super::project_agent_base::record_spawns;
use super::super::project_coordinator::refused_with;
use super::*;
use crate::app::tests::workflow::lifecycle_offlock::frame_on_a_thread;
use crate::source_sync::SyncLock;
use std::time::{Duration, Instant};

/// A project over two git sources, `code` (its home) and `docs`, with its
/// owner and one worker.
struct TwoSources {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    state: AppState,
    project_id: String,
    owner: String,
    pin: String,
    worker: String,
}

impl TwoSources {
    fn new() -> Self {
        let (tmp, root) = a_state_root();
        let code = init_repo_named(&root, "code");
        let docs = init_repo_named(&root, "docs");
        std::fs::create_dir_all(root.join("state")).unwrap();
        let mut state = booted(&root.join("state"));
        let opened = state.handle(req(
            "project.create",
            json!({ "name": "pair", "sources": [{ "path": code }] }),
        ));
        assert_eq!(opened["ok"], true, "{opened:?}");
        let project_id = opened["result"]["project_id"].as_str().unwrap().to_string();
        let added = state.handle(req(
            "project.add_source",
            json!({"project_id":project_id,"path":docs}),
        ));
        assert_eq!(added["ok"], true, "{added}");
        let owner = ensure(&mut state, &project_id);
        let pin = state.project_pin(&owner).unwrap().to_string();
        let worker = add_worker(&mut state, &owner, json!({ "name": "Editor" }));
        Self {
            _tmp: tmp,
            root,
            state,
            project_id,
            owner,
            pin,
            worker,
        }
    }

    fn incoming_docs(&self) -> (PathBuf, git2::Oid) {
        let docs = self.root.join("docs");
        let upstream = self.root.join("docs-upstream");
        git_in(
            &self.root,
            &[
                "clone",
                "-q",
                docs.to_str().unwrap(),
                upstream.to_str().unwrap(),
            ],
        );
        crate::git_fixture::configure_repo(&upstream);
        git_in(
            &docs,
            &["remote", "add", "origin", upstream.to_str().unwrap()],
        );
        std::fs::write(upstream.join("news.txt"), "incoming\n").unwrap();
        git_in(&upstream, &["add", "."]);
        git_in(&upstream, &["commit", "-q", "-m", "incoming"]);
        let expected = git2::Repository::open(&upstream)
            .unwrap()
            .head()
            .unwrap()
            .target()
            .unwrap();
        (docs, expected)
    }

    fn remove_docs(&mut self) -> Value {
        self.state.handle(req(
            "project.remove_source",
            json!({ "project_id": self.project_id, "source_id": "source-2" }),
        ))
    }

    /// Move `docs` to another repository beside it.
    fn move_params(&self) -> Value {
        let moved = self.root.join("docs-moved");
        if !moved.exists() {
            init_repo_named(&self.root, "docs-moved");
        }
        json!({ "project_id": self.project_id, "source_id": "source-2", "path": moved })
    }

    fn move_docs(&mut self) -> Value {
        let params = self.move_params();
        self.state.handle(req("project.update_source", params))
    }

    fn sources(&self) -> Vec<String> {
        self.state
            .projects
            .get(&self.project_id)
            .unwrap()
            .sources
            .iter()
            .map(|source| source.path.display().to_string())
            .collect()
    }

    fn git_ok(&mut self, method: &str, source_id: &str, extra: Value) -> Value {
        let source = self
            .state
            .projects
            .get(&self.project_id)
            .unwrap()
            .sources
            .iter()
            .find(|source| source.id == source_id)
            .unwrap();
        let mut params = json!({
            "project_id": self.project_id, "source_id": source_id, "source_path": source.path,
        });
        params
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let reply = self.state.handle(req(method, params));
        assert_eq!(reply["ok"], true, "{method}: {reply:?}");
        reply["result"].clone()
    }

    fn assert_worker_starts_blocked(&self) {
        let refused = self
            .state
            .refuse_worker_during_source_move(&self.owner, &self.worker)
            .expect_err("an admitted source move still holds worker starts");
        assert!(refused.contains("folders is moving"), "{refused}");
    }

    fn assert_worker_starts_allowed(&self) {
        self.state
            .refuse_worker_during_source_move(&self.owner, &self.worker)
            .expect("all admitted moves settled, so worker starts are allowed");
    }

    fn add_another_move(&mut self) -> Value {
        let assets = init_repo_named(&self.root, "assets");
        let added = self.state.handle(req(
            "project.add_source",
            json!({ "project_id": self.project_id, "path": assets }),
        ));
        assert_eq!(added["ok"], true, "{added:?}");
        let moved = init_repo_named(&self.root, "assets-moved");
        json!({ "project_id": self.project_id, "source_id": "source-3", "path": moved })
    }

    fn inherit_docs(&mut self) -> (String, Value) {
        assert_eq!(self.remove_docs()["ok"], true);
        let environment = self
            .state
            .project_for(&self.project_id)
            .unwrap()
            .environment_id
            .clone();
        let added = self.state.handle(req(
            "environment.add_source",
            json!({"environment_id":environment,"path":self.root.join("docs")}),
        ));
        assert_eq!(added["ok"], true, "{added}");
        let source = added["result"]["sources"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["id"]
            .clone();
        (environment, source)
    }

    fn add_sibling_worker(&mut self) -> (String, String) {
        let sibling = self
            .state
            .add_environment_sibling_for_test(&self.project_id);
        let owner = ensure(&mut self.state, &sibling);
        let worker = add_worker(&mut self.state, &owner, json!({"name":"Sibling editor"}));
        (owner, worker)
    }
}

/// A turn queued for a worker — the delivery that will start it — holds
/// every source against a move and a removal, by the user or through the
/// pin's tool, and the refusal names the worker. A label is no move. Once
/// nothing holds them, the same move and removal go through.
#[test]
fn a_queued_worker_turn_holds_every_source() {
    let mut f = TwoSources::new();
    let posted = f.state.handle(req(
        "thread.post",
        json!({ "entity_id": f.owner, "agent_id": f.worker, "body": "edit the docs" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    let before = f.sources();

    let removed = f.remove_docs();
    refused_with(&removed, "conflict");
    assert!(
        removed["error"]
            .as_str()
            .unwrap()
            .contains("Stop Editor first"),
        "{removed:?}"
    );
    refused_with(&f.move_docs(), "conflict");
    let by_tool = f
        .state
        .on_agent_mcp_action(
            &f.owner.clone(),
            &f.pin.clone(),
            crate::mcp::BridgeAction::RemoveProjectSource {
                source_id: "source-2".into(),
            },
        )
        .unwrap_err();
    assert!(by_tool.contains("Stop Editor first"), "{by_tool}");
    assert_eq!(f.sources(), before, "nothing moved");
    let relabelled = f.state.handle(req(
        "project.update_source",
        json!({ "project_id": f.project_id, "source_id": "source-2", "name": "Docs" }),
    ));
    assert_eq!(relabelled["ok"], true, "a label is no move: {relabelled:?}");

    let worker = f.worker.clone();
    f.state
        .delivery_queue
        .retain_queued(|turn| turn.agent_id != worker);
    let moved = f.move_docs();
    assert_eq!(moved["ok"], true, "{moved:?}");
    let removed = f.remove_docs();
    assert_eq!(removed["ok"], true, "{removed:?}");
}

/// A worker hold prevents relocating a source, while Git verbs still read
/// and commit that exact original repository, without reaching its sibling.
#[test]
fn a_held_source_keeps_git_writes_on_its_original_repository() {
    let mut f = TwoSources::new();
    let paths = f.sources();
    let heads: Vec<_> = paths
        .iter()
        .map(|path| {
            git2::Repository::open(path)
                .unwrap()
                .head()
                .unwrap()
                .target()
                .unwrap()
        })
        .collect();
    let posted = f.state.handle(req(
        "thread.post",
        json!({ "entity_id": f.owner, "agent_id": f.worker, "body": "edit the docs" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    refused_with(&f.move_docs(), "conflict");
    refused_with(&f.remove_docs(), "conflict");
    assert_eq!(f.sources(), paths);

    for path in &paths {
        std::fs::write(Path::new(path).join("same.txt"), "same\n").unwrap();
    }
    for (source_id, path) in [("source-1", &paths[0]), ("source-2", &paths[1])] {
        let status = f.git_ok("git.status", source_id, json!({}));
        assert_eq!(status["path"], *path);
    }
    f.git_ok("git.stage", "source-2", json!({ "paths": ["same.txt"] }));
    f.git_ok(
        "git.commit",
        "source-2",
        json!({ "message": "held docs only" }),
    );
    let code = git2::Repository::open(&paths[0]).unwrap();
    let docs = git2::Repository::open(&paths[1]).unwrap();
    assert_eq!(code.head().unwrap().target().unwrap(), heads[0]);
    assert_ne!(docs.head().unwrap().target().unwrap(), heads[1]);
    assert!(code
        .statuses(None)
        .unwrap()
        .iter()
        .any(|entry| entry.path() == Some("same.txt")));
    assert!(docs.statuses(None).unwrap().is_empty());

    let worker = f.worker.clone();
    f.state
        .delivery_queue
        .retain_queued(|turn| turn.agent_id != worker);
    let moved = f.move_docs();
    assert_eq!(moved["ok"], true, "{moved:?}");
    let stale = f.state.handle(req(
        "git.status",
        json!({
            "project_id": f.project_id, "source_id": "source-2", "source_path": paths[1],
        }),
    ));
    refused_with(&stale, "conflict");
    let current = f.git_ok("git.status", "source-2", json!({}));
    assert_eq!(current["path"], f.sources()[1]);
}

/// A running worker holds the sources; the pin, which only reads, does not
/// hold them by being there.
#[tokio::test]
async fn a_running_worker_holds_the_sources_until_it_stops() {
    let f = TwoSources::new();
    let scratch = AppState::canonical_root(&f.state.runs[&f.owner].worktree.path);
    let TwoSources {
        _tmp,
        root,
        state,
        project_id,
        owner,
        worker,
        ..
    } = f;
    let shared = state.shared();
    let _spawns = record_spawns(&shared);
    ensure_agent_tab(
        &shared,
        &scratch,
        &owner,
        &worker,
        &ModelChoice::default(),
        "start",
    )
    .expect("the worker starts");
    let moved = init_repo_named(&root, "docs-moved");
    let handler = AppState::handler(Arc::clone(&shared));
    let move_docs = || {
        handler.call(
            SessionSender::detached("s"),
            req(
                "project.update_source",
                json!({ "project_id": project_id, "source_id": "source-2", "path": moved }),
            ),
        )
    };
    refused_with(&move_docs(), "conflict");

    shared.lock().unwrap().retire_agent(&scratch, &worker);
    let answered = move_docs();
    assert_eq!(answered["ok"], true, "{answered:?}");
}

/// While a source is moving, no worker is started into the folders changing
/// under it; the pin still starts, and once the move settles the worker does.
#[test]
fn a_moving_source_holds_worker_starts_until_it_settles() {
    let mut f = TwoSources::new();
    let params = f.move_params();
    let reply = f.state.project_update_source(&params).unwrap();
    let refused = f
        .state
        .refuse_worker_during_source_move(&f.owner, &f.worker)
        .unwrap_err();
    assert!(refused.contains("folders is moving"), "{refused}");
    f.state
        .refuse_worker_during_source_move(&f.owner, &f.pin)
        .expect("the pin is no worker");

    let deferred = f.state.claim_returned(reply);
    let done = deferred.run();
    let settled = f
        .state
        .apply_deferred("project.update_source", &params, done);
    assert!(settled.is_ok(), "{settled:?}");
    f.state
        .refuse_worker_during_source_move(&f.owner, &f.worker)
        .expect("the move has settled");
}

/// A duplicate directory claim owns no move hold, whether the rejected
/// request moves the source or only relabels it. Neither may release the
/// admitted move that is still running off the app lock.
#[test]
fn a_rejected_duplicate_update_keeps_the_admitted_move_hold() {
    for retry_moves in [true, false] {
        let mut f = TwoSources::new();
        let params = f.move_params();
        let reply = f.state.project_update_source(&params).unwrap();
        let pending = f.state.claim_returned(reply);
        f.assert_worker_starts_blocked();

        let retry = if retry_moves {
            params.clone()
        } else {
            json!({ "project_id": f.project_id, "source_id": "source-2", "name": "Docs" })
        };
        let refused = f.state.project_update_source(&retry).unwrap_err();
        // Moving retries reach the shell Updating barrier; label-only retries
        // retain defer_project's existing refusal. Neither owns a move count.
        let expected = if retry_moves {
            "source location is being changed"
        } else {
            "already updating"
        };
        assert!(refused.contains(expected), "{refused}");
        f.assert_worker_starts_blocked();

        f.state
            .apply_deferred("project.update_source", &params, pending.run())
            .unwrap();
        f.assert_worker_starts_allowed();
    }
}

/// A label update on another source can settle while a move is pending,
/// but it never acquired a worker-start hold and cannot release that move's.
#[test]
fn a_nonmoving_update_cannot_release_another_source_move_hold() {
    let mut f = TwoSources::new();
    f.add_another_move();
    let params = f.move_params();
    let reply = f.state.project_update_source(&params).unwrap();
    let pending = f.state.claim_returned(reply);
    f.assert_worker_starts_blocked();

    let label = json!({ "project_id": f.project_id, "source_id": "source-3", "name": "Assets" });
    let reply = f.state.project_update_source(&label).unwrap();
    let relabel = f.state.claim_returned(reply);
    f.state
        .apply_deferred("project.update_source", &label, relabel.run())
        .unwrap();
    f.assert_worker_starts_blocked();

    f.state
        .apply_deferred("project.update_source", &params, pending.run())
        .unwrap();
    f.assert_worker_starts_allowed();
}

/// Every admitted move holds worker starts until its own settlement, whether
/// it succeeds or fails. Settling one cannot release the other; settling the
/// final move must reopen starts, including when that final move fails.
#[test]
fn overlapping_source_moves_hold_workers_until_both_settle() {
    for first_fails in [false, true] {
        for last_fails in [false, true] {
            let mut f = TwoSources::new();
            let mut last_params = f.add_another_move();
            let mut first_params = f.move_params();
            if first_fails {
                first_params["base_branch"] = json!("missing-branch");
            }
            if last_fails {
                last_params["base_branch"] = json!("missing-branch");
            }

            let reply = f.state.project_update_source(&first_params).unwrap();
            let first = f.state.claim_returned(reply);
            let reply = f.state.project_update_source(&last_params).unwrap();
            let last = f.state.claim_returned(reply);
            f.assert_worker_starts_blocked();

            let settled =
                f.state
                    .apply_deferred("project.update_source", &first_params, first.run());
            assert_eq!(settled.is_err(), first_fails, "{settled:?}");
            f.assert_worker_starts_blocked();

            let settled = f
                .state
                .apply_deferred("project.update_source", &last_params, last.run());
            assert_eq!(settled.is_err(), last_fails, "{settled:?}");
            f.assert_worker_starts_allowed();
        }
    }
}

/// Counted worker-start holds span the Git wait and the later settlement,
/// including a stale-record refusal. Git locks end when their work completes.
#[test]
fn source_move_keeps_worker_hold_and_releases_git_before_settlement() {
    for stale_record in [false, true] {
        let f = TwoSources::new();
        let params = f.move_params();
        let old = f.root.join("docs");
        let new = f.root.join("docs-moved");
        let replacement = init_repo_named(&f.root, "replacement");
        let shared = f.state.shared();
        let (held, _) = SyncLock::acquire_elsewhere(&old, Duration::ZERO).unwrap();
        let pending = {
            let mut app = shared.lock().unwrap();
            let reply = app.project_update_source_claimed(&params).unwrap();
            app.claim_returned(reply)
        };
        let (answered, answers) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = answered.send(pending.run());
        });
        assert!(
            answers.recv_timeout(Duration::from_millis(400)).is_err(),
            "the move must wait for sync before touching either repository"
        );
        assert!(shared.try_lock().is_ok());
        assert!(shared
            .lock()
            .unwrap()
            .refuse_worker_during_source_move(&f.owner, &f.worker)
            .is_err());
        let listed = frame_on_a_thread(&shared, "list", "project.list", json!({}))
            .recv_timeout(Duration::from_secs(30))
            .unwrap();
        assert_eq!(listed["ok"], true, "{listed}");
        drop(held);

        let done = answers.recv_timeout(Duration::from_secs(30)).unwrap();
        assert!(SyncLock::acquire(&old, Duration::ZERO).is_some());
        assert!(SyncLock::acquire(&new, Duration::ZERO).is_some());
        {
            let mut app = shared.lock().unwrap();
            assert!(app
                .refuse_worker_during_source_move(&f.owner, &f.worker)
                .is_err());
            if stale_record {
                app.projects
                    .source_mut(&f.project_id, "source-2")
                    .unwrap()
                    .path = replacement.clone();
            }
            let settled = app.apply_deferred("project.update_source", &params, done);
            assert_eq!(settled.is_err(), stale_record, "{settled:?}");
            app.refuse_worker_during_source_move(&f.owner, &f.worker)
                .expect("this move releases its hold even when settlement refuses");
            let path = &app.projects.get(&f.project_id).unwrap().sources[1].path;
            assert_eq!(path, if stale_record { &replacement } else { &new });
        }
        assert!(SyncLock::acquire(&old, Duration::ZERO).is_some());
        assert!(SyncLock::acquire(&new, Duration::ZERO).is_some());
    }
}

/// Worker holds prevent relocation, while service sync still takes the
/// canonical Git lock and updates the same source with the app mutex free.
#[test]
fn a_worker_held_source_syncs_without_releasing_its_location_hold() {
    let mut f = TwoSources::new();
    let (docs, expected) = f.incoming_docs();
    let posted = f.state.handle(req(
        "thread.post",
        json!({"entity_id": f.owner, "agent_id": f.worker, "body": "edit docs"}),
    ));
    assert_eq!(posted["ok"], true, "{posted}");
    let move_params = f.move_params();
    let asked = f.state.handle(req(
        "project.sync_source",
        json!({"project_id": f.project_id, "source_id": "source-2", "source_path": docs}),
    ));
    assert_eq!(asked["ok"], true, "{asked}");
    let shared = f.state.shared();
    let (held, _) = SyncLock::acquire_elsewhere(&docs, Duration::ZERO).unwrap();
    assert!(!shared.lock().unwrap().path_filesystem_busy(&docs));
    let syncing = Arc::clone(&shared);
    let (answered, answers) = std::sync::mpsc::channel();
    let sync = std::thread::spawn(move || {
        AppState::sync_sources(&syncing, crate::app::SyncPass::Requested, 1_000);
        let _ = answered.send(());
    });
    // The service installs this checkout claim after accepting the request
    // and before waiting for Git. Seeing it also proves AppState is available.
    let deadline = Instant::now() + Duration::from_secs(15);
    while !shared
        .try_lock()
        .is_ok_and(|app| app.path_filesystem_busy(&docs))
    {
        assert!(
            Instant::now() < deadline && !sync.is_finished(),
            "source sync never claimed the checkout"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    let refused = frame_on_a_thread(&shared, "move", "project.update_source", move_params)
        .recv_timeout(Duration::from_secs(30))
        .unwrap();
    refused_with(&refused, "conflict");
    assert!(refused["error"]
        .as_str()
        .unwrap()
        .contains("Stop Editor first"));
    assert!(!docs.join("news.txt").exists());
    drop(held);
    answers.recv_timeout(Duration::from_secs(30)).unwrap();
    sync.join().unwrap();

    assert_eq!(
        git2::Repository::open(&docs)
            .unwrap()
            .head()
            .unwrap()
            .target(),
        Some(expected)
    );
    assert_eq!(
        std::fs::read_to_string(docs.join("news.txt")).unwrap(),
        "incoming\n"
    );
    let mut app = shared.lock().unwrap();
    assert!(!app.path_filesystem_busy(&docs));
    let removed = app.handle(req(
        "project.remove_source",
        json!({"project_id": f.project_id, "source_id": "source-2"}),
    ));
    refused_with(&removed, "conflict");
    assert_eq!(
        app.projects.get(&f.project_id).unwrap().sources[1].path,
        docs
    );
}

/// A worker and an original-source shell pin the location independently;
/// neither prevents service sync or changes the terminal's captured ownership.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_worker_held_syncing_source_accepts_a_terminal_and_keeps_both_holds() {
    let mut f = TwoSources::new();
    f.state.term_shell = "/bin/bash".into();
    let (docs, expected) = f.incoming_docs();
    let posted = f.state.handle(req(
        "thread.post",
        json!({"entity_id": f.owner, "agent_id": f.worker, "body": "edit docs"}),
    ));
    assert_eq!(posted["ok"], true, "{posted}");
    let asked = f.state.handle(req(
        "project.sync_source",
        json!({"project_id": f.project_id, "source_id": "source-2", "source_path": docs}),
    ));
    assert_eq!(asked["ok"], true, "{asked}");
    let move_params = f.move_params();
    // Own the delivery reservation before shared() starts background drains.
    // Removing a queued turn cannot release a worker that a drain has started.
    let mut worker_turns = f.state.take_pending_turns();
    let (worker_turn, worker_hold) = worker_turns.next_turn().unwrap();
    assert_eq!(worker_turn.agent_id, f.worker);
    assert!(worker_turns.is_empty());
    let worker_key = worker_turn.tab_key();
    let shared = f.state.shared();
    let handler = AppState::handler(Arc::clone(&shared));
    let scope = json!({"project_id": f.project_id, "source_id": "source-2", "source_path": docs});
    let (held, _) = SyncLock::acquire_elsewhere(&docs, Duration::ZERO).unwrap();
    let syncing = Arc::clone(&shared);
    let (answered, answers) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        AppState::sync_sources(&syncing, crate::app::SyncPass::Requested, 1_000);
        answered.send(()).unwrap();
    });
    assert!(answers.recv_timeout(Duration::from_millis(400)).is_err());
    let opened = terminal_ok(&handler, "term.create", scope.clone());
    let id = opened["term_id"].as_str().unwrap();
    let mut addressed = scope.clone();
    addressed["term_id"] = json!(id);
    let listed = terminal_ok(&handler, "term.list", scope.clone());
    assert_eq!(listed["terminals"][0]["term_id"], id);
    assert_eq!(
        terminal_ok(&handler, "term.attach", addressed.clone())["live"],
        true
    );
    assert!(!docs.join("news.txt").exists());
    drop(held);
    answers.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(
        git2::Repository::open(&docs)
            .unwrap()
            .head()
            .unwrap()
            .target(),
        Some(expected)
    );
    assert_eq!(
        std::fs::read_to_string(docs.join("news.txt")).unwrap(),
        "incoming\n"
    );
    let attached = terminal_ok(&handler, "term.attach", addressed.clone());
    assert_eq!(attached["term_id"], id);
    assert_eq!(attached["live"], true);
    {
        let mut app = shared.lock().unwrap();
        let key = app.tab_key_of_wire_id(id).unwrap();
        assert_eq!(key.root, docs);
        let params = json!({"project_id": f.project_id, "source_id": "source-2"});
        for (method, params) in [
            ("project.remove_source", params),
            ("project.update_source", move_params.clone()),
        ] {
            let refused = app.handle(req(method, params));
            refused_with(&refused, "conflict");
            assert!(refused["error"].as_str().unwrap().contains(id), "{refused}");
        }
    }
    terminal_ok(&handler, "term.close", addressed);
    let mut app = shared.lock().unwrap();
    let removed = app.handle(req(
        "project.remove_source",
        json!({"project_id": f.project_id, "source_id": "source-2"}),
    ));
    refused_with(&removed, "conflict");
    assert!(removed["error"]
        .as_str()
        .unwrap()
        .contains("Stop Editor first"));
    let refused_move = app.handle(req("project.update_source", move_params.clone()));
    refused_with(&refused_move, "conflict");
    assert!(refused_move["error"]
        .as_str()
        .unwrap()
        .contains("Stop Editor first"));
    assert_eq!(
        app.projects.get(&f.project_id).unwrap().sources[1].path,
        docs
    );
    assert!(app.delivery_queue.agent_in_flight(&worker_key));
    assert!(app.session_registry.agent_snapshot(&worker_key).is_none());
    worker_hold.settle(&mut app);
    assert!(!app.delivery_queue.holds_agent(&worker_key));
    drop(app);
    terminal_ok(&handler, "project.update_source", move_params);
    let stale = handler.call(SessionSender::detached("stale"), req("term.create", scope));
    refused_with(&stale, "conflict");
}

fn terminal_ok(handler: &crate::carrier::FrameHandler, method: &str, params: Value) -> Value {
    let reply = handler.call(
        SessionSender::detached("source-terminal"),
        req(method, params),
    );
    assert_eq!(reply["ok"], true, "{method}: {reply}");
    reply["result"].clone()
}

#[test]
fn inherited_edit_fences_worker_starts_in_every_member() {
    for repoint in [false, true] {
        let mut f = TwoSources::new();
        let (environment, source) = f.inherit_docs();
        let sibling = f.add_sibling_worker();
        let workers = [(f.owner, f.worker), sibling];
        let mut params = json!({"environment_id":environment,"source_id":source,"name":"Edited"});
        if repoint {
            params["path"] = json!(init_repo_named(&f.root, "moved-environment-source"));
        }
        let (gate, paused) = crate::app::OffLockGate::new();
        f.state.off_lock_gate = Some(gate);
        let state = f.state.shared();
        let reply = frame_on_a_thread(&state, "source-edit", "environment.update_source", params);
        paused.wait_for_arrival();
        state.lock().unwrap().off_lock_gate = None;
        for (owner, worker) in &workers {
            let scratch =
                AppState::canonical_root(&state.lock().unwrap().runs[owner].worktree.path);
            let Err(error) = ensure_agent_tab(
                &state,
                &scratch,
                owner,
                worker,
                &ModelChoice::default(),
                "blocked source edit",
            ) else {
                panic!("each member's worker start must be refused");
            };
            assert!(error.contains("folders is moving"), "{error}");
        }
        paused.release();
        let reply = reply.recv_timeout(Duration::from_secs(30)).unwrap();
        assert_eq!(reply["ok"], true, "{reply}");
        for (owner, worker) in &workers {
            state
                .lock()
                .unwrap()
                .refuse_worker_during_source_move(owner, worker)
                .unwrap();
        }
    }
}

#[test]
fn a_queued_start_in_each_member_prevents_an_inherited_move() {
    for queue_sibling in [false, true] {
        let mut f = TwoSources::new();
        let (environment, source) = f.inherit_docs();
        let sibling = f.add_sibling_worker();
        let (owner, worker) = if queue_sibling {
            sibling
        } else {
            (f.owner, f.worker)
        };
        let queued = f.state.handle(req(
            "thread.post",
            json!({
                "entity_id":owner,"agent_id":worker,"body":"edit the docs"
            }),
        ));
        assert_eq!(queued["ok"], true, "{queued}");
        let target = init_repo_named(&f.root, "moved-environment-source");
        let refused = f.state.handle(req(
            "environment.update_source",
            json!({
                "environment_id":environment,"source_id":source,"path":target
            }),
        ));
        let name = if queue_sibling {
            "Sibling editor"
        } else {
            "Editor"
        };
        assert_eq!(refused["ok"], false, "{refused}");
        assert!(
            refused["error"]
                .as_str()
                .unwrap()
                .contains(&format!("Stop {name} first")),
            "{refused}"
        );
    }
}

#[test]
fn environment_move_releases_worker_hold_after_concurrent_rename_or_removal() {
    use crate::app::runtime::deferred::DeferredNext;
    for remove in [false, true] {
        let mut f = TwoSources::new();
        let (environment, source) = f.inherit_docs();
        let target = init_repo_named(&f.root, "environment-moved");
        let params = json!({"environment_id":environment,"source_id":source,"path":target});
        let reply = f.state.environment_update_source(&params).unwrap();
        let filesystem = f.state.claim_returned(reply).run();
        let probe =
            match f
                .state
                .apply_deferred_stage("environment.update_source", &params, filesystem)
            {
                DeferredNext::Again(probe) => probe,
                _ => panic!("source move must retain its holds through the observation stage"),
            };
        f.assert_worker_starts_blocked();
        assert!(SyncLock::acquire(&target, Duration::ZERO).is_some());
        // Admission normally fences both edits. Inject the concurrent registry
        // change to exercise settlement's independent stale-input defense, as
        // the configuration revalidation tests do. Refused retries own no hold.
        let refused = if remove {
            f.state.environment_remove_source(
                &json!({"environment_id":environment,"source_id":source}),
            )
        } else {
            f.state
                .environment_rename(&json!({"environment_id":environment,"name":"Concurrent"}))
        };
        assert!(refused.is_err(), "admission must fence the competing edit");
        f.assert_worker_starts_blocked();
        let current = f.state.projects.environment_mut(&environment).unwrap();
        if remove {
            current.sources.retain(|s| json!(s.id) != source);
        } else {
            current.name = "Concurrent".into();
        }
        f.state.projects.refresh_environment_projects(&environment);
        let result = f
            .state
            .apply_deferred("environment.update_source", &params, probe.run());
        let error = result.expect_err("a concurrent durable edit must refuse the stale move");
        assert!(error.contains("configuration changed"), "{error}");
        f.assert_worker_starts_allowed();
        assert!(SyncLock::acquire(&target, Duration::ZERO).is_some());
        let sources = &f.state.projects.environment(&environment).unwrap().sources;
        assert!(!sources.iter().any(|s| s.path == target));
        assert_eq!(sources.iter().any(|s| json!(s.id) == source), !remove);
    }
}
