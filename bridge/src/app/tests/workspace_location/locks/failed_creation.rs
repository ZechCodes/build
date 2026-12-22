//! A creation that fails after a user locked one of its checkouts. Cleanup
//! takes checkouts last first, so the lock is on the one it reaches last.
//! Each test reaches its own cleanup path without relying on another's refusal.
use super::*;
use crate::app::workspaces::journal_creation::{
    fail_next_preparation_for_test, fail_next_preparation_with_for_test, WorkspaceCreationEvent,
    WorkspaceCreationObserver,
};
use crate::workspace::{DirectoryStatus, Workspace};
use std::sync::{Arc, Mutex};

const REACHED_LAST: usize = 0;
const REACHED_FIRST: usize = 1;

/// Make both checkouts through a journaled creation. `finish` runs once they
/// exist and decides whether the creation succeeds.
fn create(
    finish: impl Fn(&Workspace) -> Result<(), String> + Send + Sync + 'static,
) -> (Placed, Workspace, Result<Value, String>) {
    let (mut fixture, _) = two_repositories();
    let reserved = fixture
        .app
        .reserve_creation_workspace(&fixture.project, &json!({"name":"Placed"}))
        .unwrap();
    let made = Arc::new(Mutex::new(None));
    let saved = made.clone();
    let observer: WorkspaceCreationObserver = Arc::new(move |event| {
        let WorkspaceCreationEvent::Checkpoint(workspace) = event else {
            return Ok(());
        };
        let mut directories = workspace.directories.iter();
        if directories.any(|directory| directory.status != DirectoryStatus::Ready) {
            return Ok(());
        }
        for directory in &workspace.directories {
            std::fs::write(directory.path.join(SENTINEL), "keep me").unwrap();
        }
        *saved.lock().unwrap() = Some(workspace.clone());
        finish(&workspace)
    });
    let work = fixture
        .app
        .prepare_creation_workspace(&reserved, Some(observer), true)
        .unwrap();
    let result = work.run();
    drop(work);
    let made = made.lock().unwrap().take().unwrap();
    (Placed::of(fixture, &made), made, result)
}

/// Both checkouts made, and the one cleanup reaches last locked by the user.
fn locked() -> (Placed, Workspace) {
    let (mut placed, made, result) = create(|_| Ok(()));
    result.unwrap();
    placed.relock(REACHED_LAST, &["--reason", "mine"]);
    placed.fixture.restart();
    placed.assert_kept();
    (placed, made)
}

impl Placed {
    fn assert_kept(&self) {
        let sentinel = |index: usize| self.checkouts[index].1.join(SENTINEL);
        assert!(
            sentinel(REACHED_FIRST).is_file(),
            "cleanup removed the earlier checkout before it reached the locked one"
        );
        assert!(
            sentinel(REACHED_LAST).is_file(),
            "cleanup removed the locked checkout"
        );
        let users = std::fs::read_to_string(self.lock_file(REACHED_LAST)).unwrap();
        assert_eq!(users.trim(), "mine");
        assert!(self.lock_file(REACHED_FIRST).is_file());
    }

    /// `clean_up` keeps everything, before and after a restart, until the user
    /// unlocks the checkout.
    fn cleans_up_only_once_unlocked(
        mut self,
        clean_up: impl Fn(&mut AppState) -> Result<Value, String>,
    ) -> Result<Value, String> {
        for _ in 0..2 {
            let result = clean_up(&mut self.fixture.app);
            self.assert_kept();
            let error = result.unwrap_err();
            assert!(error.contains("git worktree unlock"), "{error}");
            self.fixture.restart();
            self.assert_kept();
        }
        self.git(REACHED_LAST, &["unlock"]);
        let result = clean_up(&mut self.fixture.app);
        self.assert_gone();
        result
    }
}

#[test]
fn rolling_back_a_journaled_creation_stops_at_a_users_lock() {
    let (mut placed, _, result) = create(|workspace| {
        let locked = &workspace.directories[REACHED_LAST];
        let path = locked.path.to_str().unwrap();
        let git = |arguments: &[&str]| git_in(&locked.source_path, arguments);
        git(&["worktree", "unlock", path]);
        git(&["worktree", "lock", "--reason", "mine", path]);
        Err("creation stopped".into())
    });
    placed.assert_kept();
    let error = result.unwrap_err();
    assert!(error.contains("creation stopped"), "{error}");
    assert!(error.contains("git worktree unlock"), "{error}");
    placed.fixture.restart();
    placed.assert_kept();
}

#[test]
fn settling_a_failed_creation_stops_at_a_users_lock() {
    let (placed, made) = locked();
    let settled = placed.cleans_up_only_once_unlocked(|app| {
        let work = app.prepare_creation_cleanup(&made).unwrap();
        work.run()
    });
    settled.unwrap();
}

/// `WorkspaceCreateWork` with no observer, as `workspace_create` queues it.
#[test]
fn rolling_back_without_a_journal_stops_at_a_users_lock() {
    let (placed, made) = locked();
    let rolled_back = placed.cleans_up_only_once_unlocked(|app| {
        fail_next_preparation_for_test("creation stopped");
        let work = app.prepare_creation_workspace(&made, None, true).unwrap();
        work.run()
    });
    assert_eq!(rolled_back.unwrap_err(), "creation stopped");
}

/// The marker goes with the user's lock already on, so only what Build knew
/// about the location when it started can stop the rollback.
#[test]
fn rolling_back_a_journaled_creation_stops_when_the_marker_is_lost() {
    let (placed, _, result) = create(|workspace| {
        let locked = &workspace.directories[REACHED_LAST];
        let path = locked.path.to_str().unwrap();
        let git = |arguments: &[&str]| git_in(&locked.source_path, arguments);
        git(&["worktree", "unlock", path]);
        git(&["worktree", "lock", "--reason", "mine", path]);
        let location = workspace.root.ancestors().nth(2).unwrap();
        std::fs::remove_file(location.join(".build-workspace-location")).unwrap();
        Err("creation stopped".into())
    });
    placed.assert_kept();
    let error = result.unwrap_err();
    assert!(error.contains("creation stopped"), "{error}");
    assert!(error.contains("is unavailable"), "{error}");
}

#[test]
fn settling_a_failed_creation_stops_when_the_marker_is_lost() {
    let (mut placed, made) = locked();
    placed.refuses_without_marker(|app| {
        let work = app.prepare_creation_cleanup(&made).unwrap();
        work.run()
    });
}

/// Claiming the reservation proves the location, so the marker goes after that.
#[test]
fn rolling_back_without_a_journal_stops_when_the_marker_is_lost() {
    let (mut placed, made) = locked();
    let before = placed.contents();
    let marker = placed.marker();
    fail_next_preparation_with_for_test(move || {
        std::fs::remove_file(marker).unwrap();
        "creation stopped".into()
    });
    let app = &mut placed.fixture.app;
    let work = app.prepare_creation_workspace(&made, None, true).unwrap();
    let result = work.run();
    drop(work);
    placed.assert_untouched(&before);
    let error = result.unwrap_err();
    assert!(error.contains("is unavailable"), "{error}");
}

#[test]
fn settling_a_failed_creation_checks_the_marker_again() {
    let (mut placed, made, result) = create(|_| Ok(()));
    result.unwrap();
    placed.refuses_at_the_final_check(REACHED_LAST, |app| {
        let work = app.prepare_creation_cleanup(&made).unwrap();
        work.run()
    });
}

#[test]
fn rolling_back_without_a_journal_checks_the_marker_again() {
    let (mut placed, made, result) = create(|_| Ok(()));
    result.unwrap();
    placed.refuses_at_the_final_check(REACHED_LAST, |app| {
        fail_next_preparation_for_test("creation stopped");
        let work = app.prepare_creation_workspace(&made, None, true).unwrap();
        work.run()
    });
}
