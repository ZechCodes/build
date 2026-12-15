//! Pending shells hold only the checkout they will enter. Physical scope
//! resolution is external work and must leave unrelated frames responsive.
use super::*;
use crate::app::AppMutex;
use std::os::unix::fs::PermissionsExt;

struct Fixture {
    _dir: tempfile::TempDir,
    state: Arc<AppMutex>,
    handler: FrameHandler,
    projects: [String; 2],
    workspaces: [String; 2],
}

impl Fixture {
    fn new() -> Self {
        let (dir, repo) = init_repo();
        let (state, handler) = shared_state_and_handler(&repo, dir.path());
        let second = init_repo_named(dir.path(), "second-project");
        let projects = {
            let mut app = state.lock().unwrap();
            let first = app.project_at(0).id.clone();
            let second = app.add_project(second, "main".into());
            let shell = dir.path().join("finite-shell");
            std::fs::write(&shell, "#!/bin/sh\nwhile IFS= read -r line; do :; done\n").unwrap();
            std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o700)).unwrap();
            app.term_shell = shell.display().to_string();
            [first, second]
        };
        let workspaces = projects.each_ref().map(|project| {
            let created = call(
                &handler,
                "workspace.create",
                json!({"project_id":project,"name":"shell-checkout","isolation":"worktree"}),
            );
            assert_eq!(created["ok"], true, "{created}");
            created["result"]["workspace_id"]
                .as_str()
                .unwrap()
                .to_owned()
        });
        Self {
            _dir: dir,
            state,
            handler,
            projects,
            workspaces,
        }
    }

    fn pause_create(&self, gate: OffLockGate) -> std::thread::JoinHandle<Value> {
        self.state.lock().unwrap().terminal_create_spawn_gate = Some(gate);
        self.create()
    }

    fn create(&self) -> std::thread::JoinHandle<Value> {
        let handler = self.handler.clone();
        let workspace = self.workspaces[0].clone();
        std::thread::spawn(move || call(&handler, "term.create", json!({"workspace_id":workspace})))
    }

    fn close(&self, created: &Value) {
        if created["ok"] != true {
            return;
        }
        let child = {
            let app = self.state.lock().unwrap();
            let key = app
                .tab_key_of_wire_id(created["result"]["term_id"].as_str().unwrap())
                .unwrap();
            Arc::clone(&app.session_registry.test_tab(&key).unwrap().session)
        };
        let closed = call(
            &self.handler,
            "term.close",
            json!({"term_id":created["result"]["term_id"]}),
        );
        child.end();
        assert!(child.exited_within(Duration::from_secs(2)));
        assert_eq!(closed["ok"], true, "{closed}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_creation_holds_only_its_workspace_and_project() {
    let f = Fixture::new();
    let (gate, held) = OffLockGate::new();
    let creating = f.pause_create(gate);
    held.wait_for_arrival();
    let rename = |workspace: &str| {
        call(
            &f.handler,
            "workspace.rename",
            json!({"workspace_id":workspace,"name":"renamed"}),
        )
    };
    let lock = |workspace: &str, locked| {
        call(
            &f.handler,
            "workspace.set_locked",
            json!({"workspace_id":workspace,"locked":locked}),
        )
    };
    let rename_b = rename(&f.workspaces[1]);
    let lock_b = lock(&f.workspaces[1], true);
    let unlock_b = lock(&f.workspaces[1], false);
    let rename_a = rename(&f.workspaces[0]);
    let lock_a = lock(&f.workspaces[0], true);
    let reclaim_a = call(
        &f.handler,
        "workspace.reclaim",
        json!({"workspace_id":f.workspaces[0]}),
    );
    let reclaim_b = call(
        &f.handler,
        "workspace.reclaim",
        json!({"workspace_id":f.workspaces[1]}),
    );
    let delete_a = call(
        &f.handler,
        "project.delete",
        json!({"project_id":f.projects[0],"confirm":true}),
    );
    let delete_b = call(
        &f.handler,
        "project.delete",
        json!({"project_id":f.projects[1],"confirm":true}),
    );
    held.release();
    let created = creating.join().unwrap();
    f.close(&created);
    assert_eq!(created["ok"], true, "{created}");
    for reply in [rename_b, lock_b, unlock_b, delete_b] {
        assert_eq!(reply["ok"], true, "unrelated scope was held: {reply}");
    }
    for reply in [rename_a, lock_a, reclaim_a, delete_a] {
        assert_eq!(reply["ok"], false, "held scope changed: {reply}");
    }
    assert_ne!(
        reclaim_b["error_code"], "busy",
        "unrelated reclaim could not be admitted: {reclaim_b}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_creation_physical_scope_probe_releases_the_app_lock() {
    let f = Fixture::new();
    let (gate, held) = OffLockGate::new();
    f.state.lock().unwrap().terminal_create_scope_probe_gate = Some(gate);
    let creating = f.create();
    held.wait_for_arrival();
    let (sent, received) = std::sync::mpsc::channel();
    let concurrent = {
        let handler = f.handler.clone();
        std::thread::spawn(move || {
            let _ = sent.send(call(&handler, "session.hello", json!({})));
        })
    };
    let reply = received.recv_timeout(Duration::from_millis(100));
    held.release();
    let created = creating.join().unwrap();
    f.close(&created);
    concurrent.join().unwrap();
    assert_eq!(created["ok"], true, "{created}");
    assert_eq!(
        reply.expect("physical scope resolution held the app mutex")["ok"],
        true
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_creation_discovers_unregistered_external_workspace_offlock() {
    let f = Fixture::new();
    let repo = f
        .state
        .lock()
        .unwrap()
        .projects
        .get(&f.projects[0])
        .unwrap()
        .repo_path
        .clone();
    add_external_worktree(&repo, f._dir.path(), "fresh-external", "fresh-external");
    let root = std::fs::canonicalize(f._dir.path().join("fresh-external")).unwrap();
    let workspace_id = crate::worktree::external_worktree_id(&root);
    assert!(f
        .state
        .lock()
        .unwrap()
        .workspaces
        .get(&workspace_id)
        .is_none());
    let (gate, held) = OffLockGate::new();
    f.state.lock().unwrap().terminal_create_scope_probe_gate = Some(gate);
    let creating = {
        let handler = f.handler.clone();
        let workspace_id = workspace_id.clone();
        std::thread::spawn(move || {
            call(
                &handler,
                "term.create",
                json!({"workspace_id":workspace_id}),
            )
        })
    };
    held.wait_for_arrival();
    let (sent, received) = std::sync::mpsc::channel();
    let concurrent = {
        let handler = f.handler.clone();
        std::thread::spawn(move || {
            let _ = sent.send(call(&handler, "session.hello", json!({})));
        })
    };
    let reply = received.recv_timeout(Duration::from_millis(100));
    held.release();
    let created = creating.join().unwrap();
    let actual_root = if created["ok"] == true {
        let app = f.state.lock().unwrap();
        Some(
            app.tab_key_of_wire_id(created["result"]["term_id"].as_str().unwrap())
                .unwrap()
                .root,
        )
    } else {
        None
    };
    // Resolve no other legacy aliases before checking immediate identity.
    // Terminal publication and a later term.list must not need global adoption.
    let adopted = f
        .state
        .lock()
        .unwrap()
        .workspaces
        .get(&workspace_id)
        .cloned();
    let observations = f.state.lock().unwrap().observation_service();
    let listed =
        observations.prepare(req("term.list", json!({"workspace_id":workspace_id})), None)();
    f.close(&created);
    concurrent.join().unwrap();
    assert_eq!(
        created["ok"], true,
        "a valid Git worktree must remain addressable before legacy adoption: {created}"
    );
    assert_eq!(
        listed["ok"], true,
        "the adopted alias must be readable immediately: {listed}"
    );
    assert!(listed["result"]["terminals"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["term_id"] == created["result"]["term_id"]));
    let adopted = adopted.expect("the selected legacy alias must be installed before publication");
    assert_eq!(adopted.root, root);
    assert!(!adopted.managed);
    assert_eq!(actual_root, Some(root));
    assert_eq!(
        reply.expect("legacy Git discovery held the app mutex")["ok"],
        true
    );
}

/// A physical probe must not commit legacy metadata captured for a source
/// that was replaced while the app mutex was available to another operation.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_creation_revalidates_prepared_legacy_source_identity() {
    let f = Fixture::new();
    let workspace_id = format!("legacy-{}", f.projects[0]);
    let (gate, held) = OffLockGate::new();
    {
        let mut app = f.state.lock().unwrap();
        app.workspaces.remove_staged_adoption(&workspace_id);
        app.terminal_create_scope_probe_gate = Some(gate);
    }
    let creating = {
        let handler = f.handler.clone();
        let workspace_id = workspace_id.clone();
        std::thread::spawn(move || {
            call(
                &handler,
                "term.create",
                json!({"workspace_id": workspace_id}),
            )
        })
    };
    held.wait_for_arrival();
    let replaced = {
        let mut app = f.state.lock().unwrap();
        let mut sources = app.projects.get(&f.projects[0]).unwrap().sources.clone();
        // A fresh source identity may reuse the exact same physical checkout.
        sources[0].id = format!("{}-replacement", sources[0].id);
        app.projects.set_sources(&f.projects[0], sources)
    };
    held.release();
    let created = creating.join().unwrap();
    let stale_alias = f
        .state
        .lock()
        .unwrap()
        .workspaces
        .get(&workspace_id)
        .cloned();
    // The unfixed path succeeds, so terminate/reap its exact owned shell before
    // reporting the stale-identity failure.
    f.close(&created);
    assert!(replaced);
    assert_eq!(
        created["ok"], false,
        "a replaced source must invalidate its prepared legacy adoption: {created}"
    );
    assert!(
        stale_alias.is_none(),
        "a rejected create installed stale source metadata: {stale_alias:?}"
    );
}

#[tokio::test]
async fn terminal_scope_probe_allows_concurrent_list() {
    exercise_stalled_probe("term.list");
}

#[tokio::test]
async fn terminal_scope_probe_allows_concurrent_attach() {
    exercise_stalled_probe("term.attach");
}

#[tokio::test]
async fn terminal_scope_probe_allows_concurrent_close() {
    exercise_stalled_probe("term.close");
}

enum ProbeEvent {
    Probing,
    Finished(Value),
}

fn exercise_stalled_probe(method: &'static str) {
    let f = Fixture::new();
    let project = &f.projects[0];
    let shell = call(&f.handler, "term.create", json!({"project_id":project}));
    assert_eq!(shell["ok"], true, "{shell}");
    let term_id = shell["result"]["term_id"].clone();
    let workspace = format!("legacy-{project}");
    let unrelated = format!("legacy-{}", f.projects[1]);
    let root = {
        let mut app = f.state.lock().unwrap();
        let root = app.projects.get(project).unwrap().repo_path.clone();
        app.workspaces.remove_staged_adoption(&workspace);
        app.workspaces.remove_staged_adoption(&unrelated);
        app.publish_snapshot_projection();
        assert!(app.workspaces.get(&workspace).is_none());
        root
    };
    let (events, progress) = std::sync::mpsc::channel();
    let (release, permit) = std::sync::mpsc::channel();
    let started = events.clone();
    let _probe = crate::test_support::off_lock::pause_terminal_probe(
        root,
        Box::new(move || {
            started.send(ProbeEvent::Probing).unwrap();
            permit.recv().unwrap();
        }),
    );
    let handler = f.handler.clone();
    let params = json!({"workspace_id":workspace,"term_id":term_id});
    let stalled = std::thread::spawn(move || {
        let _ = events.send(ProbeEvent::Finished(call(&handler, method, params)));
    });
    let first_event = progress
        .recv_timeout(Duration::from_secs(30))
        .expect("the terminal request reached the probe or returned");
    let (reply, overlap) = match first_event {
        ProbeEvent::Probing => {
            // Check admission without blocking on the regression, then run a
            // second request that really needs the application mutex.
            let lock_available = f.state.try_lock().is_ok();
            let overlap =
                lock_available.then(|| call(&f.handler, "term.attach", json!({"term_id":term_id})));
            release.send(()).unwrap();
            let ProbeEvent::Finished(reply) = progress.recv().unwrap() else {
                panic!("the probe hook should run once");
            };
            (reply, overlap)
        }
        ProbeEvent::Finished(reply) => (reply, None),
    };
    stalled.join().unwrap();
    if method != "term.close" || reply["ok"] != true {
        f.close(&shell);
    }
    assert_eq!(reply["ok"], true, "{method}: {reply}");
    assert_eq!(
        overlap.expect("the concurrent attach must finish before probe release")["ok"],
        true
    );
    let app = f.state.lock().unwrap();
    if method == "term.list" {
        // The writer-hold regression checks the selected alias after the
        // post-reply job installs it.
        assert_eq!(reply["result"]["terminals"][0]["term_id"], term_id);
    } else {
        assert!(app.workspaces.get(&workspace).is_some());
    }
    assert!(app.workspaces.get(&unrelated).is_none());
}

#[tokio::test]
async fn terminal_scope_probe_revalidates_source_before_attach_and_close() {
    let f = Fixture::new();
    let project = &f.projects[0];
    let shell = call(&f.handler, "term.create", json!({"project_id":project}));
    assert_eq!(shell["ok"], true, "{shell}");
    let term_id = shell["result"]["term_id"].clone();
    let source = f
        .state
        .lock()
        .unwrap()
        .projects
        .get(project)
        .unwrap()
        .sources[0]
        .clone();
    let moved = f._dir.path().join("new-source-home");
    std::fs::create_dir(&moved).unwrap();

    let replies = ["term.attach", "term.close"].map(|method| {
        let (gate, held) = OffLockGate::new();
        let _probe = crate::test_support::off_lock::pause_terminal_probe(
            source.path.clone(),
            Box::new(move || gate.arrive()),
        );
        let params = json!({
            "term_id":term_id,
            "project_id":project,
            "source_id":source.id,
            "source_path":source.path,
        });
        let handler = f.handler.clone();
        let pending = std::thread::spawn(move || call(&handler, method, params));
        held.wait_for_arrival();
        let moved_while_probing = f.state.try_lock().is_ok_and(|mut app| {
            app.projects.source_mut(project, &source.id).unwrap().path = moved.clone();
            true
        });
        held.release();
        let reply = pending.join().unwrap();
        assert!(
            moved_while_probing,
            "source move could not enter during {method}"
        );
        f.state
            .lock()
            .unwrap()
            .projects
            .source_mut(project, &source.id)
            .unwrap()
            .path = source.path.clone();
        reply
    });

    let still_open = call(&f.handler, "term.attach", json!({"term_id":term_id}));
    if still_open["ok"] == true {
        f.close(&shell);
    }
    assert_eq!(still_open["ok"], true, "{still_open}");
    for reply in replies {
        assert_eq!(reply["error_code"], "conflict", "{reply}");
        assert_eq!(reply["error"], crate::app::MOVED_TERMINAL_SOURCE);
    }
}

#[tokio::test]
async fn terminal_scope_legacy_checkout_pair_keeps_attach_and_close_by_term_id() {
    let f = Fixture::new();
    let project = &f.projects[0];
    let repo = f
        .state
        .lock()
        .unwrap()
        .projects
        .get(project)
        .unwrap()
        .repo_path
        .clone();
    let [matching, other] = ["shell-checkout-external", "other-checkout"].map(|name| {
        let path = add_external_worktree(&repo, f._dir.path(), name, name);
        crate::worktree::external_worktree_id(&std::fs::canonicalize(path).unwrap())
    });
    let scanned = f
        .state
        .lock()
        .unwrap()
        .scan_external_worktrees_now(project)
        .unwrap();
    for id in [&matching, &other] {
        assert!(
            scanned.iter().any(|row| &row.id == id),
            "missing fixture checkout {id}"
        );
    }

    let stale = crate::worktree::external_worktree_id(&f._dir.path().join("removed-checkout"));
    let replies = [
        ("matching", matching.as_str()),
        ("stale", stale.as_str()),
        ("mismatched", other.as_str()),
    ]
    .map(|(case, worktree_id)| {
        let shell = call(
            &f.handler,
            "term.create",
            json!({"project_id": project, "worktree_id": matching}),
        );
        assert_eq!(shell["ok"], true, "{shell}");
        let term_id = shell["result"]["term_id"].as_str().unwrap();
        let params = json!({
            "term_id": term_id,
            "project_id": project,
            "worktree_id": worktree_id,
        });
        let attached = call(&f.handler, "term.attach", params.clone());
        let closed = call(&f.handler, "term.close", params);
        if closed["ok"] == true {
            assert!(
                f.state.lock().unwrap().tab_key_of_wire_id(term_id).is_err(),
                "{case}"
            );
        } else {
            f.close(&shell);
        }
        if attached["ok"] == true {
            assert_eq!(attached["result"]["term_id"], term_id, "{case}");
        }
        (case, attached, closed)
    });
    assert!(
        replies
            .iter()
            .all(|(_, attach, close)| attach["ok"] == true && close["ok"] == true),
        "legacy checkout pairs must allow attach and close by term_id: {replies:#?}"
    );
}

mod legacy_adoption;
