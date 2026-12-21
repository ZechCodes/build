//! A reset's filesystem claim names the member paths it clears, never the
//! whole device. Hold the claimed job before its cleanup runs and try to
//! remove a checkout beside it.
use super::*;
use crate::app::tests::project_agent::workspace;
use crate::app::tests::tracker::tracked;

struct Footprint {
    _root: tempfile::TempDir,
    _repo: tempfile::TempDir,
    app: AppState,
    member: String,
    unrelated: String,
    params: Value,
}

impl Footprint {
    /// A workspace conversation to reset, beside an unrelated workspace of
    /// the same project.
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let (repo, mut app, project) = tracked(root.path());
        let member = workspace(&mut app, &project, "Reset member");
        let unrelated = workspace(&mut app, &project, "Unrelated checkout");
        let ensured = app.handle(req(
            "workspace.ensure_conversation",
            json!({ "workspace_id": member }),
        ));
        assert_eq!(ensured["ok"], true, "{ensured:?}");
        let owner = ensured["result"]["run_id"].as_str().unwrap().to_owned();
        let added = app.handle(req("agent.add", json!({ "entity_id": owner })));
        assert_eq!(added["ok"], true, "{added:?}");
        let agent = primary_agent_id(&app, &owner);
        let params = reset_params(&app, &owner, &agent);
        app.initialize_snapshot_projection();
        Self {
            _root: root,
            _repo: repo,
            app,
            member,
            unrelated,
            params,
        }
    }

    fn admit_reset(&mut self) -> DeferredJob {
        let (admitted, job) = self.app.dispatch_deferring(RESET, &self.params);
        assert!(admitted.is_ok(), "{admitted:?}");
        job.expect("reset clears files off the app lock")
    }

    fn delete(&mut self, workspace: &str) -> Result<Value, crate::api::ApiError> {
        let params = json!({ "workspace_id": workspace });
        let (admitted, job) = self.app.dispatch_deferring("workspace.delete", &params);
        let job = job.ok_or_else(|| admitted.clone().unwrap_err())?;
        admitted?;
        Ok(self
            .app
            .apply_deferred("workspace.delete", &params, job.run())
            .unwrap())
    }
}

#[test]
fn reset_cleanup_blocks_only_its_member_paths() {
    let mut fixture = Footprint::new();
    let member_root = fixture
        .app
        .workspaces
        .get(&fixture.member)
        .unwrap()
        .root
        .clone();
    let unrelated_root = fixture
        .app
        .workspaces
        .get(&fixture.unrelated)
        .unwrap()
        .root
        .clone();
    let reset = fixture.admit_reset();

    assert!(
        fixture.app.path_filesystem_busy(&member_root),
        "the member checkout's attachments are being cleared"
    );
    let refused = fixture.delete(&fixture.member.clone());
    assert!(
        refused.is_err(),
        "member checkout removed under a reset: {refused:?}"
    );
    assert!(member_root.is_dir());

    let unrelated = fixture.unrelated.clone();
    let removed = fixture
        .delete(&unrelated)
        .expect("an unrelated checkout removal waited for a reset");
    assert_eq!(removed["deleted"], true, "{removed}");
    assert!(!unrelated_root.exists());

    let done = reset.run();
    let params = fixture.params.clone();
    let reply = fixture.app.apply_deferred(RESET, &params, done).unwrap();
    assert_ne!(reply["thread_id"], params["expected_thread_id"]);
    assert!(!fixture.app.path_filesystem_busy(&member_root));
}
