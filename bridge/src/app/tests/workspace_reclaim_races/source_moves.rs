use super::super::workflow::lifecycle_offlock::frame_on_a_thread;
use super::super::workspace_reclaim_branches;
use super::*;
use std::time::Duration;

fn routed_call(state: &Arc<AppMutex>, method: &'static str, params: Value) -> Value {
    frame_on_a_thread(state, "source-reclaim-race", method, params)
        .recv_timeout(Duration::from_secs(30))
        .unwrap()
}

struct Fixture {
    _temp: tempfile::TempDir,
    state: Arc<AppMutex>,
    project: String,
    workspace: String,
    output: PathBuf,
    edit: Value,
}

impl Fixture {
    fn new() -> Self {
        let (temp, state, project, task) = workspace_reclaim_branches::two_source_project();
        let created = routed_call(
            &state,
            "workspace.create",
            json!({ "project_id": project, "name": "pair", "isolation": "worktree" }),
        );
        assert_eq!(created["ok"], true, "{created:?}");
        let workspace = created["result"]["workspace_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let linked = link_task(
            &mut state.lock().unwrap(),
            json!({ "task_id": task, "workspace_id": workspace }),
        );
        assert_eq!(linked["ok"], true, "{linked:?}");
        finish(&state, &task);
        let (_, checkout) = root_and_checkout(&state, &workspace);
        let output = build_output_in(&checkout);
        let source = state
            .lock()
            .unwrap()
            .workspaces
            .get(&workspace)
            .unwrap()
            .directories[1]
            .source_id
            .clone();
        let destination = crate::git_fixture::init_repo_named(temp.path(), "moved-source");
        let edit = json!({ "project_id": project, "source_id": source, "path": destination });
        Self {
            _temp: temp,
            state,
            project,
            workspace,
            output,
            edit,
        }
    }

    fn update_source(&self) -> Value {
        routed_call(&self.state, "project.update_source", self.edit.clone())
    }

    fn reclaim_params(&self) -> Value {
        json!({ "workspace_id": self.workspace })
    }
}

#[test]
fn workspace_reclaim_and_prune_refuse_a_source_move_already_in_progress() {
    let f = Fixture::new();
    // Isolate the source fence so the legacy filesystem exclusion cannot
    // hide a missing admission check in either reclaim path.
    let held = f
        .state
        .lock()
        .unwrap()
        .projects
        .claim_project_source_move(&f.project);
    let refused = call(&f.state, "workspace.reclaim", f.reclaim_params());
    assert_eq!(refused["error_code"], "busy", "{refused:?}");
    AppState::sweep_workspaces_racing(&f.state, &pruning(), now_ms(), &|phase| {
        panic!("prune entered {phase:?} with the source move fence live");
    });
    assert!(f.output.exists());

    drop(held);
    AppState::sweep_workspaces(&f.state, &pruning(), now_ms());
    assert!(
        !f.output.exists(),
        "pruning resumes when the source move settles"
    );
}

#[test]
fn source_move_refuses_an_in_progress_prune_or_explicit_reclaim() {
    let f = Fixture::new();
    let pruned = std::cell::Cell::new(false);
    AppState::sweep_workspaces_racing(
        &f.state,
        &pruning(),
        now_ms(),
        &at(PrunePhase::Reserved, || {
            let refused = f.update_source();
            assert_eq!(refused["error_code"], "busy", "{refused:?}");
            pruned.set(true);
        }),
    );
    assert!(pruned.get(), "prune reached its reserved phase");
    assert!(!f.output.exists());

    let params = f.reclaim_params();
    let (answered, measuring) = f
        .state
        .lock()
        .unwrap()
        .dispatch_deferring("workspace.reclaim", &params);
    assert!(answered.is_ok(), "{answered:?}");
    let final_probe = next_reclaim_work(&f.state, &params, measuring.unwrap());
    let refused = f.update_source();
    assert_eq!(refused["error_code"], "busy", "{refused:?}");
    let removing = next_reclaim_work(&f.state, &params, final_probe).run();
    let answer =
        f.state
            .lock()
            .unwrap()
            .apply_deferred_stage("workspace.reclaim", &params, removing);
    let DeferredNext::Answered(answer) = answer else {
        panic!("reclaim deferred more work after removal");
    };
    assert!(answer.is_ok(), "{answer:?}");
    let moved = f.update_source();
    assert_eq!(moved["ok"], true, "{moved:?}");
}
