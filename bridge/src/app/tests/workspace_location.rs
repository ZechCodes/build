//! A project whose new workspaces are on another drive, and what must survive
//! while that drive is not connected.
use super::environment_deletion::call;
use super::project_agent::{added_project, rooted, workspace};
use super::*;
use crate::git_fixture::git_in;

mod locks;
mod project_disk;

struct Fixture {
    temp: tempfile::TempDir,
    app: AppState,
    repo: PathBuf,
    project: String,
}

impl Fixture {
    /// The project has one workspace from before its location was set.
    fn new() -> (Self, String) {
        let temp = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(temp.path()).unwrap();
        let repo = init_repo_named(&base, "source");
        let mut app = open(&base);
        let project = added_project(&mut app, &repo);
        let old = workspace(&mut app, &project, "Old");
        let location = base.join("drive/build-workspaces");
        std::fs::create_dir_all(&location).unwrap();
        std::fs::write(location.join(".build-workspace-location"), "drive-id\n").unwrap();
        std::fs::write(
            base.join("worktrees/workspaces/.workspace-locations.json"),
            json!({"version":1,"projects":{&project:{
                "active":location,"locations":[{"path":location,"id":"drive-id"}]}}})
            .to_string(),
        )
        .unwrap();
        let app = {
            drop(app);
            open(&base)
        };
        (
            Self {
                temp,
                app,
                repo,
                project,
            },
            old,
        )
    }

    fn base(&self) -> PathBuf {
        std::fs::canonicalize(self.temp.path()).unwrap()
    }

    fn restart(&mut self) {
        self.app = open(&self.base());
    }

    fn unplug(&self) {
        std::fs::rename(self.base().join("drive"), self.base().join("unplugged")).unwrap();
    }

    fn replug(&self) {
        std::fs::rename(self.base().join("unplugged"), self.base().join("drive")).unwrap();
    }

    fn placed(&mut self) -> (String, PathBuf) {
        let id = workspace(&mut self.app, &self.project, "Placed");
        let root = self.app.workspaces.get(&id).unwrap().root.clone();
        assert!(root.starts_with(self.base().join("drive")), "{root:?}");
        (id, root)
    }

    fn conversation(&mut self, workspace: &str) -> String {
        call(
            &mut self.app,
            "workspace.ensure_conversation",
            json!({"workspace_id":workspace}),
        )["run_id"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn delete(&mut self, workspace: &str) {
        call(
            &mut self.app,
            "workspace.delete",
            json!({"workspace_id":workspace}),
        );
    }

    fn registrations(&self) -> usize {
        git2::Repository::open(&self.repo)
            .unwrap()
            .worktrees()
            .unwrap()
            .len()
    }

    fn live(&self, run: &str) -> bool {
        !self.app.runs[run].run.state.is_terminal()
    }
}

fn open(base: &Path) -> AppState {
    rooted(base)
        .with_config(base.join("config.json"))
        .unwrap()
        .with_task_store(base.join("store"))
        .unwrap()
}

fn head_of(checkout: &Path) -> git2::Oid {
    let repository = git2::Repository::open(checkout).unwrap();
    let head = repository.head().unwrap();
    head.target().unwrap()
}

#[test]
fn a_restart_without_the_drive_keeps_its_conversations() {
    let (mut fixture, old) = Fixture::new();
    let (placed, root) = fixture.placed();
    let run = fixture.conversation(&placed);
    assert!(fixture.live(&run));
    fixture.unplug();
    fixture.restart();
    fixture.app.sweep_vanished_runs();
    assert!(fixture.live(&run), "the drive is away, not deleted");
    fixture.delete(&old);

    fixture.replug();
    fixture.restart();
    assert_eq!(fixture.app.workspaces.get(&placed).unwrap().root, root);
    assert_eq!(fixture.conversation(&placed), run, "it reopens as it was");
    assert!(fixture.live(&run));
}

#[test]
fn cleaning_up_without_the_drive_keeps_its_checkouts() {
    let (mut fixture, old) = Fixture::new();
    let (placed, _) = fixture.placed();
    let checkout = fixture.app.workspaces.get(&placed).unwrap().directories[0]
        .path
        .clone();
    let head = head_of(&checkout);
    fixture.unplug();
    fixture.restart();
    // Deleting another workspace prunes the shared repository's records.
    fixture.delete(&old);
    git_in(&fixture.repo, &["worktree", "prune", "--expire", "now"]);
    git_in(&fixture.repo, &["gc", "--prune=now"]);
    assert_eq!(fixture.registrations(), 1);

    fixture.replug();
    fixture.restart();
    assert_eq!(head_of(&checkout), head);
    git_in(&checkout, &["status"]);
}

#[test]
fn creating_without_the_drive_is_refused_with_no_fallback() {
    let (mut fixture, _old) = Fixture::new();
    fixture.placed();
    fixture.unplug();
    fixture.restart();
    let before = fixture.app.workspaces.list(None).len();
    let refused = fixture.app.handle(req(
        "workspace.create",
        json!({"project_id":fixture.project,"name":"New","isolation":"worktree"}),
    ));
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(fixture.app.workspaces.list(None).len(), before);
    assert!(!fixture.base().join("drive").exists());

    fixture.replug();
    fixture.restart();
    fixture.placed();
}

/// A location is the operator's to set, with `buildctl`. A call that names one
/// is refused, and no workspace or setting changes.
#[test]
fn a_client_cannot_choose_where_a_workspace_goes() {
    let (mut fixture, _old) = Fixture::new();
    let registry = fixture.base().join("worktrees/workspaces");
    let settings = || {
        [
            ".workspace-locations.json",
            ".workspace-locations.active.json",
        ]
        .map(|name| std::fs::read(registry.join(name)).unwrap())
    };
    let before = settings();
    let chosen = fixture.base().join("chosen");
    std::fs::create_dir(&chosen).unwrap();
    std::fs::write(chosen.join(".build-workspace-location"), "drive-id\n").unwrap();
    for field in ["path", "root", "location", "active", "locations"] {
        let mut params = json!({"project_id":fixture.project,"name":field,"isolation":"worktree"});
        params[field] = json!(chosen);
        let refused = fixture.app.handle(req("workspace.create", params));
        assert_eq!(refused["ok"], false, "{field}: {refused}");
        assert_eq!(refused["error"], format!("unknown param: {field}"));
    }
    assert_eq!(fixture.registrations(), 1, "a workspace was cut");
    assert_eq!(std::fs::read_dir(&chosen).unwrap().count(), 1);
    assert!(settings() == before, "a client changed the settings");
}

#[test]
fn losing_the_drive_while_running_archives_nothing() {
    let (mut fixture, _old) = Fixture::new();
    let (placed, _) = fixture.placed();
    let run = fixture.conversation(&placed);
    fixture.unplug();
    fixture.app.sweep_vanished_runs();
    let decided = crate::app::runtime::recovery::DecidedVanishedRun {
        run_id: run.clone(),
        published: Default::default(),
    };
    fixture.app.archive_vanished_runs(vec![decided]);
    assert!(fixture.live(&run));
}

#[test]
fn a_checkout_deleted_from_a_connected_drive_still_retires_its_run() {
    let (mut fixture, _old) = Fixture::new();
    let (placed, root) = fixture.placed();
    let run = fixture.conversation(&placed);
    std::fs::remove_dir_all(root).unwrap();
    fixture.app.sweep_vanished_runs();
    assert!(!fixture.live(&run));
}

#[test]
fn deleting_a_placed_workspace_clears_its_registration() {
    let (mut fixture, _old) = Fixture::new();
    let (placed, root) = fixture.placed();
    assert_eq!(fixture.registrations(), 2);
    fixture.delete(&placed);
    assert!(!root.exists());
    assert_eq!(fixture.registrations(), 1);
}

#[test]
fn project_deletion_waits_for_a_missing_workspace_drive() {
    let (mut fixture, _old) = Fixture::new();
    let (_, root) = fixture.placed();
    fixture.unplug();
    fixture.restart();
    let params = json!({"project_id":fixture.project,"confirm":true});
    let refused = fixture.app.handle(req("project.delete", params.clone()));
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(refused.to_string().contains("unavailable"), "{refused}");
    assert!(fixture.app.project(&fixture.project).is_some());

    fixture.replug();
    fixture.restart();
    let deleted = fixture.app.handle(req("project.delete", params));
    assert_eq!(deleted["ok"], true, "{deleted}");
    assert!(!root.exists());
}

/// With no claim of its own, a reclaim here would hold up the whole device.
#[test]
fn reclaiming_a_placed_workspace_claims_only_what_it_overlaps() {
    let (mut fixture, old) = Fixture::new();
    let (placed, _) = fixture.placed();
    let app = &mut fixture.app;
    app.initialize_snapshot_projection();
    app.initialize_read_context();
    for (name, workspace) in [("old", old), ("placed", placed)] {
        let claims = app.current_reclaim_probe_claims(&workspace);
        assert!(claims.is_some(), "{name}");
    }
}
