//! A user's Git lock on a placed checkout: a refused deletion leaves every
//! file, record and lock as it was, whichever verb asked.
use super::super::tracker::filed;
use super::*;

mod failed_creation;
mod lost_marker;

const SENTINEL: &str = "sentinel.txt";

/// One placed workspace with a checkout of each of two repositories. Each
/// checkout holds a file no branch has.
struct Placed {
    fixture: Fixture,
    id: String,
    root: PathBuf,
    /// `(source repository, checkout)`, in the order deletion takes them.
    checkouts: Vec<(PathBuf, PathBuf)>,
}

/// A project of two repositories whose new workspaces are placed.
fn two_repositories() -> (Fixture, Value) {
    let (mut fixture, old) = Fixture::new();
    fixture.delete(&old);
    let second = init_repo_named(&fixture.base(), "second");
    for repository in [&fixture.repo, &second] {
        publish(repository);
    }
    let added = call(
        &mut fixture.app,
        "project.add_source",
        json!({"project_id":fixture.project,"path":second,"name":"Second"}),
    );
    let source = added["sources"][1]["id"].clone();
    (fixture, source)
}

impl Placed {
    fn new() -> Self {
        let (mut fixture, source) = two_repositories();
        let (id, root) = fixture.placed();
        if fixture.app.workspaces.get(&id).unwrap().directories.len() == 1 {
            call(
                &mut fixture.app,
                "workspace.add_directory",
                json!({"workspace_id":id,"source_id":source}),
            );
        }
        let workspace = fixture.app.workspaces.get(&id).unwrap().clone();
        assert!(root == workspace.root);
        let placed = Self::of(fixture, &workspace);
        for (_, checkout) in &placed.checkouts {
            std::fs::write(checkout.join(SENTINEL), "keep me").unwrap();
        }
        placed
    }

    fn of(fixture: Fixture, workspace: &crate::workspace::Workspace) -> Self {
        let directories = workspace.directories.iter();
        let checkouts: Vec<_> = directories
            .map(|directory| (directory.source_path.clone(), directory.path.clone()))
            .collect();
        assert_eq!(checkouts.len(), 2);
        for (_, checkout) in &checkouts {
            assert!(checkout.starts_with(&workspace.root));
        }
        Self {
            fixture,
            id: workspace.id.clone(),
            root: workspace.root.clone(),
            checkouts,
        }
    }

    fn lock_file(&self, index: usize) -> PathBuf {
        let (_, checkout) = &self.checkouts[index];
        let git_dir = git2::Repository::open(checkout).unwrap();
        git_dir.path().join("locked")
    }

    fn git(&self, index: usize, arguments: &[&str]) {
        let (source, checkout) = &self.checkouts[index];
        let path = checkout.to_str().unwrap();
        git_in(source, &[&["worktree"], arguments, &[path]].concat());
    }

    /// Replace Build's lock with one the user made.
    fn relock(&self, index: usize, arguments: &[&str]) {
        self.git(index, &["unlock"]);
        self.git(index, &[&["lock"], arguments].concat());
    }

    /// Every lock, sentinel and record that a refusal must not change.
    fn contents(&self) -> Vec<String> {
        let manifest = self.root.join(crate::workspace::MANIFEST_FILE);
        let mut contents = vec![std::fs::read_to_string(manifest).unwrap()];
        for (index, (_, checkout)) in self.checkouts.iter().enumerate() {
            contents.push(std::fs::read_to_string(checkout.join(SENTINEL)).unwrap());
            contents.push(std::fs::read_to_string(checkout.join("README.md")).unwrap());
            contents.push(std::fs::read_to_string(self.lock_file(index)).unwrap());
        }
        contents
    }

    fn refuses(&mut self, method: &str, params: &Value) -> String {
        let refused = self.fixture.app.handle(req(method, params.clone()));
        assert_eq!(refused["ok"], false, "{method}: {refused}");
        refused["error"].as_str().unwrap().to_string()
    }

    /// Refused, then refused again after a restart, with nothing changed.
    fn refuses_intact(&mut self, method: &str, params: &Value) {
        let before = self.contents();
        for _ in 0..2 {
            let error = self.refuses(method, params);
            assert!(error.contains("git worktree unlock"), "{error}");
            assert_eq!(self.contents(), before, "{method}");
            self.fixture.restart();
            assert_eq!(self.contents(), before, "{method}, restarted");
            let kept = self.fixture.app.workspaces.get(&self.id).unwrap();
            assert_eq!(kept.status, crate::workspace::WorkspaceStatus::Ready);
        }
    }

    fn deletes(&mut self, method: &str, params: &Value) {
        call(&mut self.fixture.app, method, params.clone());
        self.assert_gone();
    }

    fn assert_gone(&self) {
        assert!(!self.root.exists());
        for (source, _) in &self.checkouts {
            let repository = git2::Repository::open(source).unwrap();
            assert_eq!(repository.worktrees().unwrap().len(), 0);
        }
    }

    /// Reclaim asks for a finished task.
    fn finish_linked_task(&mut self) {
        let app = &mut self.fixture.app;
        let task = filed(app, &self.fixture.project, "Finished work")["id"].clone();
        let linked = link_task(app, json!({"task_id":task,"workspace_id":self.id}));
        assert_eq!(linked["ok"], true, "{linked}");
        call(app, "tasks.update", json!({"task_id":task,"status":"done"}));
    }

    fn id_params(&self) -> Value {
        json!({"workspace_id":self.id})
    }
}

/// Give a repository a remote that has its commits, and ignore the sentinel,
/// so Done and reclaim have no other reason to refuse.
fn publish(repository: &Path) {
    let remote = repository.with_extension("remote.git");
    let remote = remote.to_str().unwrap();
    git_in(repository, &["clone", "-q", "--bare", ".", remote]);
    git_in(repository, &["remote", "add", "origin", remote]);
    git_in(repository, &["fetch", "-q", "origin"]);
    git_in(repository, &["branch", "--set-upstream-to=origin/main"]);
    let exclude = repository.join(".git/info/exclude");
    std::fs::write(exclude, format!("{SENTINEL}\n")).unwrap();
}

#[test]
fn builds_own_locks_say_so_and_do_not_stop_deletion() {
    let mut placed = Placed::new();
    for index in 0..2 {
        let reason = std::fs::read_to_string(placed.lock_file(index)).unwrap();
        assert!(reason.starts_with("Build: "), "{reason:?}");
    }
    let params = placed.id_params();
    placed.deletes("workspace.delete", &params);
}

#[test]
fn a_users_lock_on_the_first_checkout_keeps_every_file() {
    let mut placed = Placed::new();
    let params = placed.id_params();
    placed.relock(0, &["--reason", "mine"]);
    placed.refuses_intact("workspace.delete", &params);
    placed.git(0, &["unlock"]);
    placed.deletes("workspace.delete", &params);
}

#[test]
fn a_users_lock_on_a_later_checkout_keeps_the_earlier_ones() {
    let mut placed = Placed::new();
    let params = placed.id_params();
    // No reason given: Build cannot claim it either.
    placed.relock(1, &[]);
    placed.refuses_intact("workspace.delete", &params);
    placed.git(1, &["unlock"]);
    placed.deletes("workspace.delete", &params);
}

#[test]
fn done_stops_at_a_users_lock_before_recording_anything() {
    let mut placed = Placed::new();
    let params = placed.id_params();
    placed.relock(1, &["--reason", "mine"]);
    placed.refuses_intact("workspace.finish", &params);
    placed.git(1, &["unlock"]);
    placed.deletes("workspace.finish", &params);
}

#[test]
fn reclaim_stops_at_a_users_lock() {
    let mut placed = Placed::new();
    let params = placed.id_params();
    placed.finish_linked_task();
    placed.relock(1, &["--reason", "mine"]);
    placed.refuses_intact("workspace.reclaim", &params);
    placed.git(1, &["unlock"]);
    placed.deletes("workspace.reclaim", &params);
}

#[test]
fn project_deletion_stops_at_a_users_lock_before_it_starts() {
    let mut placed = Placed::new();
    let project = placed.fixture.project.clone();
    let params = json!({"project_id":project,"confirm":true});
    placed.relock(1, &["--reason", "mine"]);
    placed.refuses_intact("project.delete", &params);
    assert!(placed.fixture.app.project(&project).is_some());
    placed.git(1, &["unlock"]);
    placed.deletes("project.delete", &params);
    assert!(placed.fixture.app.project(&project).is_none());
}

#[test]
fn removing_one_directory_stops_at_a_users_lock() {
    let mut placed = Placed::new();
    let directories = &placed
        .fixture
        .app
        .workspaces
        .get(&placed.id)
        .unwrap()
        .directories;
    let params = json!({"workspace_id":placed.id,"directory_id":directories[1].id});
    placed.relock(1, &["--reason", "mine"]);
    placed.refuses_intact("workspace.remove_directory", &params);
    placed.git(1, &["unlock"]);
    call(
        &mut placed.fixture.app,
        "workspace.remove_directory",
        params,
    );
    assert!(!placed.checkouts[1].1.exists());
    assert!(placed.checkouts[0].1.join(SENTINEL).is_file());
}

/// Neither an unreadable lock nor a missing record says who owns the checkout.
#[test]
fn a_lock_that_cannot_be_verified_keeps_every_file() {
    let mut placed = Placed::new();
    let params = placed.id_params();
    let kept = |placed: &Placed| {
        let mut sentinels = placed.checkouts.iter().map(|(_, path)| path.join(SENTINEL));
        sentinels.all(|sentinel| sentinel.is_file())
    };

    let lock = placed.lock_file(1);
    let own = std::fs::read(&lock).unwrap();
    std::fs::remove_file(&lock).unwrap();
    std::fs::create_dir(&lock).unwrap();
    let error = placed.refuses("workspace.delete", &params);
    assert!(error.contains("cannot tell who locked"), "{error}");
    assert!(kept(&placed));
    std::fs::remove_dir(&lock).unwrap();
    std::fs::write(&lock, own).unwrap();

    let record = lock.parent().unwrap().to_path_buf();
    let aside = placed.fixture.base().join("record-aside");
    std::fs::rename(&record, &aside).unwrap();
    let error = placed.refuses("workspace.delete", &params);
    assert!(error.contains("cannot tell who locked"), "{error}");
    assert!(kept(&placed));
    std::fs::rename(&aside, &record).unwrap();

    placed.fixture.restart();
    placed.deletes("workspace.delete", &params);
}
