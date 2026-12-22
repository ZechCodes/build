use super::*;
use crate::app::runtime::lifecycle::LifecycleOutcome;
use crate::app::DeferredWork;
use crate::app::VerbReply;
use std::path::Path;

struct Fixture {
    _root: tempfile::TempDir,
    config: PathBuf,
    original: PathBuf,
    target: PathBuf,
    app: AppState,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let other = root.path().join("other");
        let original = root.path().join("original");
        let target = root.path().join("bucket/secrets/target");
        for path in [&home, &other, &original, &target] {
            std::fs::create_dir_all(path).unwrap();
        }
        let config = root.path().join("config.json");
        std::fs::write(
            &config,
            json!({"projects_dir":root.path().join("projects"),"projects":[
                {"id":"proj-1","path":home,"sources":[
                    {"id":"source-1","path":home,"name":"home","mount":"home"},
                    {"id":"source-2","path":original,"name":"original","mount":"original"}
                ]},
                {"id":"proj-2","path":other}
            ]})
            .to_string(),
        )
        .unwrap();
        let context = crate::harness::HarnessContext::resolved(
            root.path().join("mcp.sock"),
            root.path().join("state"),
        )
        .unwrap();
        let app = AppState::new_unrooted_configured(
            root.path().join("workspaces"),
            "main",
            true,
            context,
        )
        .with_config(&config)
        .unwrap();
        Self {
            _root: root,
            config,
            original,
            target,
            app,
        }
    }

    fn run_pending(reply: VerbReply) -> LifecycleOutcome {
        let Ok(DeferredWork::Lifecycle(job)) = reply.into_work() else {
            panic!("source edit must defer its filesystem work");
        };
        job.run()
    }

    fn prepared_repoint(&mut self) -> LifecycleOutcome {
        let reply = self
            .app
            .project_update_source(
                &json!({"project_id":"proj-1","source_id":"source-2","path":self.target}),
            )
            .unwrap();
        Self::run_pending(reply)
    }

    fn add(&mut self, project: &str, path: &Path) {
        let reply = self
            .app
            .project_add_source(&json!({"project_id":project,"path":path}))
            .unwrap();
        let result = Self::run_pending(reply);
        self.app
            .apply_lifecycle(result)
            .unwrap()
            .expect_answered("project.add_source");
    }

    fn assert_repoint_refused(&mut self, result: LifecycleOutcome, message: &str) {
        let before = std::fs::read(&self.config).unwrap();
        let error = self.app.apply_lifecycle(result).unwrap_err();
        assert!(error.contains(message), "{error}");
        assert_eq!(std::fs::read(&self.config).unwrap(), before);
        let sources = self.app.sources_for("proj-1").unwrap();
        assert_eq!(
            sources
                .iter()
                .find(|source| source.id == "source-2")
                .unwrap()
                .path,
            self.original
        );
    }
}

#[test]
fn source_update_observations_pass_an_unrelated_project_reservation() {
    use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
    use std::sync::mpsc;
    use std::time::Duration;

    let mut f = Fixture::new();
    let repo = crate::git_fixture::init_repo_named(f._root.path(), "edit");
    let project = f.app.add_project(repo.clone(), "main".into());
    let state = f.app.shared();
    let remote = "https://example.invalid/source.git";
    let reply = state
        .lock()
        .unwrap()
        .project_update_source_claimed(
            &json!({"project_id":project,"source_id":"source-1","remote":remote}),
        )
        .unwrap();
    let Ok(DeferredWork::Lifecycle(job)) = reply.into_work() else {
        panic!("the remote edit must defer its filesystem work");
    };
    let unrelated = state
        .scopes()
        .reserve(
            "test.unrelated_source_update",
            ScopeSet::builder()
                .exclusive(&OwnerChain::project("proj-2"), ScopeLevel::Project)
                .build(),
            None,
        )
        .unwrap();
    let (wake, woken) = mpsc::channel();
    let (complete, completed) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        crate::timing::install_test_lock_witness(wake.clone());
        complete.send(job.run()).unwrap();
        wake.send(()).unwrap();
    });
    woken
        .recv_timeout(Duration::from_secs(15))
        .expect("the edit finished or reached scope admission");
    let early = completed.try_recv();
    drop(unrelated);
    worker.join().unwrap();
    let outcome =
        early.expect("source observations must finish while the unrelated Project grant is held");
    assert!(state.lock().unwrap().apply_lifecycle(outcome).is_ok());
    let repo = git2::Repository::open(repo).unwrap();
    assert_eq!(repo.find_remote("origin").unwrap().url(), Some(remote));
}

#[test]
fn project_repoint_releases_git_before_settlement() {
    let mut f = Fixture::new();
    let outcome = f.prepared_repoint();
    let lease = crate::source_sync::SyncLock::acquire(&f.original, std::time::Duration::ZERO);
    assert!(
        lease.is_some(),
        "Git was still reserved during source settlement"
    );
    drop(lease);
    assert!(f.app.apply_lifecycle(outcome).is_ok());
}

#[test]
fn repoint_settlement_refuses_concurrent_effective_duplicate() {
    let mut f = Fixture::new();
    let repoint = f.prepared_repoint();
    // Opening an addition does not take the repoint's repository lock. It can
    // publish after the edit's perform phase and before its settlement.
    let target = f.target.clone();
    f.add("proj-1", &target);
    f.assert_repoint_refused(repoint, "already included in this project");
    assert_eq!(
        f.app
            .sources_for("proj-1")
            .unwrap()
            .iter()
            .filter(|source| source.path == target)
            .count(),
        1
    );
}

#[test]
fn repoint_settlement_refuses_concurrent_source_containment() {
    for nested in [false, true] {
        let mut f = Fixture::new();
        let repoint = f.prepared_repoint();
        let other = if nested {
            f.target.join("nested")
        } else {
            f.target.parent().unwrap().to_path_buf()
        };
        std::fs::create_dir_all(&other).unwrap();
        f.add("proj-2", &other);
        f.assert_repoint_refused(repoint, "overlap");
    }
}

#[test]
fn repoint_settlement_rechecks_vault_after_preparation() {
    let mut f = Fixture::new();
    let repoint = f.prepared_repoint();
    f.app.secret_state_root = Some(f._root.path().join("bucket"));
    f.assert_repoint_refused(repoint, "vault");
}
