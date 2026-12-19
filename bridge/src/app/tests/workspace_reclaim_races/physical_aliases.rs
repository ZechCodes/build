use super::super::workflow::lifecycle_offlock::frame_on_a_thread;
use super::*;
use crate::workspace::WorkspaceRegistry;
use std::os::unix::fs::symlink;
use std::time::Duration;

const ALIAS: &str = "adopted-physical-alias";

struct Fixture {
    _tmp: tempfile::TempDir,
    state: Arc<AppMutex>,
    workspace: String,
    alias_project: String,
    link: PathBuf,
    outside: PathBuf,
    checkout: PathBuf,
    output_file: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let (tmp, state, _project, workspace, task) = linked_workspace();
        finish(&state, &task);
        let (_, checkout) = root_and_checkout(&state, &workspace);
        let output_file = build_output_in(&checkout).join("pkg/index.js");
        let outside = crate::git_fixture::init_repo_named(tmp.path(), "alias-project");
        let link = tmp.path().join("alias-checkout");
        symlink(&outside, &link).unwrap();
        let (alias_project, registry_root) = {
            let mut app = state.lock().unwrap();
            let project = super::super::project_agent::added_project(&mut app, &outside);
            (project, app.workspaces.root().to_owned())
        };
        let alias = WorkspaceRegistry::prepare_root_adoption(
            &registry_root,
            &alias_project,
            ALIAS.into(),
            "Adopted alias".into(),
            link.clone(),
            "source-1".into(),
            true,
        );
        state
            .lock()
            .unwrap()
            .workspaces
            .install_prepared_root_adoption(alias);
        Self {
            _tmp: tmp,
            state,
            workspace,
            alias_project,
            link,
            outside,
            checkout,
            output_file,
        }
    }

    fn link_open_task(&self) {
        let mut app = self.state.lock().unwrap();
        let task = super::super::tracker::filed(&mut app, &self.alias_project, "Keep the alias");
        let linked = link_task(
            &mut app,
            json!({ "task_id": task["id"], "workspace_id": ALIAS }),
        );
        assert_eq!(linked["ok"], true, "{linked:?}");
    }

    fn cache(&self, target: &Path) -> PathBuf {
        let canonical = target.canonicalize().unwrap();
        self.state
            .lock()
            .unwrap()
            .record_snapshot_root_observation(&self.link, &canonical);
        canonical
    }

    fn retarget(&self, target: &Path, cached_before: &Path) {
        let revision = self
            .state
            .lock()
            .unwrap()
            .workspaces
            .topology_revision(ALIAS)
            .unwrap();
        let replacement = self.link.with_extension("next");
        symlink(target, &replacement).unwrap();
        std::fs::rename(replacement, &self.link).unwrap();
        assert_eq!(
            self.link.canonicalize().unwrap(),
            target.canonicalize().unwrap()
        );
        assert_eq!(
            self.state.lock().unwrap().cached_snapshot_root(&self.link),
            cached_before
        );
        assert!(
            revision.is_current(),
            "retargeting did not edit the alias row"
        );
    }

    fn params(&self) -> Value {
        json!({ "workspace_id": self.workspace })
    }

    fn remove(&self, method: &'static str) -> Value {
        frame_on_a_thread(&self.state, "physical-alias", method, self.params())
            .recv_timeout(Duration::from_secs(30))
            .unwrap()
    }

    fn assert_preserved(&self) {
        assert_eq!(
            std::fs::read(&self.output_file).unwrap(),
            vec![1u8; 32 * 1024]
        );
        let app = self.state.lock().unwrap();
        assert!(app.workspaces.get(&self.workspace).is_some());
        assert!(app.workspaces.get(ALIAS).is_some());
    }
}

#[test]
fn a_cold_physical_alias_with_an_open_task_blocks_reclaim() {
    let f = Fixture::new();
    f.link_open_task();
    f.retarget(&f.checkout, &f.link);

    let answer = f.remove("workspace.reclaim");
    assert_eq!(
        answer["ok"], false,
        "reclaim ignored the adopted alias's open task: {answer:?}"
    );
    f.assert_preserved();
}

#[test]
fn a_stale_physical_alias_lock_blocks_workspace_delete() {
    let f = Fixture::new();
    let locked = call(
        &f.state,
        "workspace.set_locked",
        json!({ "workspace_id": ALIAS, "locked": true }),
    );
    assert_eq!(locked["ok"], true, "{locked:?}");
    let old = f.cache(&f.outside);
    f.retarget(&f.checkout, &old);

    let answer = f.remove("workspace.delete");
    assert_eq!(
        answer["ok"], false,
        "delete ignored the adopted alias's lock: {answer:?}"
    );
    f.assert_preserved();
}

#[test]
fn a_physical_alias_retargeted_after_the_first_probe_blocks_reclaim() {
    let f = Fixture::new();
    f.link_open_task();
    let old = f.cache(&f.outside);
    let method = "workspace.reclaim";
    let params = f.params();
    let (admitted, work) = f.state.lock().unwrap().dispatch_deferring(method, &params);
    assert!(admitted.is_ok(), "{admitted:?}");
    let mut work = next_reclaim_work(&f.state, &params, work.unwrap());
    f.retarget(&f.checkout, &old);

    loop {
        let done = work.run();
        match f
            .state
            .lock()
            .unwrap()
            .apply_deferred_stage(method, &params, done)
        {
            DeferredNext::Again(next) => work = next,
            DeferredNext::Answered(answer) => {
                assert!(
                    answer.is_err(),
                    "reclaim ignored the retargeted alias: {answer:?}"
                );
                break;
            }
        }
    }
    f.assert_preserved();
}

#[test]
fn workspace_delete_preserves_a_physical_alias_retargeted_outside() {
    let f = Fixture::new();
    f.retarget(&f.checkout, &f.link);
    let old = f.cache(&f.checkout);
    f.retarget(&f.outside, &old);

    let answer = f.remove("workspace.delete");
    if answer["ok"] == false {
        f.assert_preserved();
    }
    let app = f.state.lock().unwrap();
    let alias = app
        .workspaces
        .get(ALIAS)
        .expect("the outside alias must remain registered");
    assert_eq!(
        alias.root.canonicalize().unwrap(),
        f.outside.canonicalize().unwrap()
    );
    assert!(f.outside.join(".git").is_dir());
}
