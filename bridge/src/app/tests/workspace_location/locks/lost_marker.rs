//! A location that loses its marker while the bridge runs. Its directory is
//! still the one Build started with, so containment alone would allow the
//! removal. Every verb must refuse before it takes the first file.
use super::*;
use crate::isolation::location_lock::before_final_check_for_test;

const OTHER_DRIVE: Option<&str> = Some("other-drive\n");
const NO_MARKER: Option<&str> = None;

impl Placed {
    pub(super) fn marker(&self) -> PathBuf {
        let drive = self.fixture.base().join("drive/build-workspaces");
        drive.join(".build-workspace-location")
    }

    pub(super) fn set_marker(&self, contents: Option<&str>) {
        match contents {
            Some(contents) => std::fs::write(self.marker(), contents).unwrap(),
            None => std::fs::remove_file(self.marker()).unwrap(),
        }
    }

    /// `remove` is refused for want of the right marker, with nothing changed.
    pub(super) fn refuses_without_marker(
        &mut self,
        mut remove: impl FnMut(&mut AppState) -> Result<Value, String>,
    ) {
        let marker = std::fs::read_to_string(self.marker()).unwrap();
        let before = self.contents();
        for contents in [NO_MARKER, OTHER_DRIVE] {
            self.set_marker(contents);
            let result = remove(&mut self.fixture.app);
            self.assert_untouched(&before);
            let error = result.unwrap_err();
            assert!(error.contains("is unavailable"), "{contents:?}: {error}");
        }
        self.set_marker(Some(&marker));
    }

    pub(super) fn assert_untouched(&self, before: &[String]) {
        for (_, checkout) in &self.checkouts {
            let kept = checkout.join(SENTINEL).is_file();
            assert!(kept, "removed files of {}", checkout.display());
        }
        assert_eq!(self.contents(), before);
    }

    /// Refused without its marker; with it back, the user's lock still counts.
    fn verb_refuses_without_marker(&mut self, method: &str, params: &Value) {
        self.relock(1, &["--reason", "mine"]);
        self.refuses_without_marker(|app| answer(app, method, params));
        self.fixture.restart();
        self.refuses_intact(method, params);
        self.git(1, &["unlock"]);
    }

    /// The marker goes, and the user locks the checkout, after every checkout
    /// passed and just before the files of this one would.
    pub(super) fn refuses_at_the_final_check(
        &mut self,
        index: usize,
        remove: impl FnOnce(&mut AppState) -> Result<Value, String>,
    ) {
        let (source, checkout) = self.checkouts[index].clone();
        let marker = self.marker();
        self.git(index, &["unlock"]);
        self.refuses_after(index, remove, move || {
            let path = checkout.to_str().unwrap();
            git_in(&source, &["worktree", "lock", "--reason", "mine", path]);
            std::fs::remove_file(marker).unwrap();
        });
        let lock = std::fs::read_to_string(self.lock_file(index)).unwrap();
        assert_eq!(lock.trim(), "mine");
    }

    fn refuses_after(
        &mut self,
        index: usize,
        remove: impl FnOnce(&mut AppState) -> Result<Value, String>,
        change: impl FnOnce() + 'static,
    ) {
        let checkout = self.checkouts[index].1.clone();
        let reached = std::rc::Rc::new(std::cell::Cell::new(false));
        let reaches = reached.clone();
        before_final_check_for_test(&checkout, move || {
            reaches.set(true);
            change();
        });
        let result = remove(&mut self.fixture.app);
        assert!(reached.get(), "nothing reached the final check");
        let kept = checkout.join(SENTINEL).is_file();
        assert!(kept, "removed files of {}", checkout.display());
        let error = result.unwrap_err();
        assert!(error.contains("is unavailable"), "{error}");
    }

    fn second_directory_params(&self) -> Value {
        let workspace = self.fixture.app.workspaces.get(&self.id).unwrap();
        json!({"workspace_id":self.id,"directory_id":workspace.directories[1].id})
    }

    fn project_params(&self) -> Value {
        json!({"project_id":self.fixture.project,"confirm":true})
    }

    /// Admit a project deletion, lose the marker, then run what it queued.
    fn admitted_project_deletion_refuses(&mut self) {
        self.relock(1, &["--reason", "mine"]);
        let before = self.contents();
        let params = self.project_params();
        let reply = self.fixture.app.project_delete(&params).unwrap();
        let (_, Some(DeferredWork::Git(work))) = reply.into_parts() else {
            panic!("the deletion queued no file work");
        };
        self.set_marker(NO_MARKER);
        let result = work.run();
        self.assert_untouched(&before);
        let error = result.unwrap_err();
        assert!(error.contains("is unavailable"), "{error}");
    }
}

/// Settings nobody can read do not turn a placed checkout into an ordinary one.
#[test]
fn a_placed_checkout_is_kept_when_neither_marker_nor_settings_can_be_read() {
    let mut placed = Placed::new();
    let requested = placed
        .fixture
        .base()
        .join("worktrees/workspaces/.workspace-locations.json");
    std::fs::write(requested, "damaged").unwrap();
    placed.fixture.restart();
    placed.set_marker(NO_MARKER);
    let refusal = |placed: &Placed| {
        let roots = placed.fixture.app.workspaces.storage_roots();
        let checkouts = placed.checkouts.iter();
        crate::isolation::location_lock::verify_all_removable(
            &roots,
            checkouts.map(|(source, path)| (source.as_path(), path.as_path())),
        )
        .unwrap_err()
        .to_string()
    };
    let error = refusal(&placed);
    assert!(error.contains("is unavailable"), "{error}");

    placed.git(0, &["unlock"]);
    placed.relock(1, &["--reason", "mine"]);
    let error = refusal(&placed);
    assert!(error.contains("git worktree unlock"), "{error}");
}

fn answer(app: &mut AppState, method: &str, params: &Value) -> Result<Value, String> {
    let answer = app.handle(req(method, params.clone()));
    match answer["ok"].as_bool() {
        Some(true) => Ok(answer["result"].clone()),
        _ => Err(answer["error"].as_str().unwrap().to_string()),
    }
}

#[test]
fn deletion_stops_when_the_marker_is_lost() {
    let mut placed = Placed::new();
    let params = placed.id_params();
    placed.verb_refuses_without_marker("workspace.delete", &params);
    placed.deletes("workspace.delete", &params);
}

#[test]
fn done_stops_when_the_marker_is_lost() {
    let mut placed = Placed::new();
    let params = placed.id_params();
    placed.verb_refuses_without_marker("workspace.finish", &params);
    placed.deletes("workspace.finish", &params);
}

#[test]
fn reclaim_stops_when_the_marker_is_lost() {
    let mut placed = Placed::new();
    let params = placed.id_params();
    placed.finish_linked_task();
    placed.verb_refuses_without_marker("workspace.reclaim", &params);
    placed.deletes("workspace.reclaim", &params);
}

#[test]
fn removing_one_directory_stops_when_the_marker_is_lost() {
    let mut placed = Placed::new();
    let params = placed.second_directory_params();
    placed.verb_refuses_without_marker("workspace.remove_directory", &params);
    let app = &mut placed.fixture.app;
    call(app, "workspace.remove_directory", params);
    assert!(!placed.checkouts[1].1.exists());
    assert!(placed.checkouts[0].1.join(SENTINEL).is_file());
}

/// `project_delete` proves every drive before it records anything.
#[test]
fn project_deletion_is_not_admitted_without_the_marker() {
    let mut placed = Placed::new();
    let params = placed.project_params();
    placed.verb_refuses_without_marker("project.delete", &params);
    placed.deletes("project.delete", &params);
}

#[test]
fn preparing_a_project_deletion_stops_when_the_marker_is_lost() {
    Placed::new().admitted_project_deletion_refuses();
}

/// Without a store the queued job removes the files itself.
#[test]
fn project_deletion_without_a_store_stops_when_the_marker_is_lost() {
    let mut placed = Placed::new();
    let base = placed.fixture.base();
    placed.fixture.app = rooted(&base).with_config(base.join("config.json")).unwrap();
    placed.admitted_project_deletion_refuses();
}

/// A recorded deletion is retried without passing admission again.
#[test]
fn retrying_a_recorded_project_deletion_stops_when_the_marker_is_lost() {
    let mut placed = Placed::new();
    let params = placed.project_params();
    placed.fixture.app.project_deletion_failure = Some("checkout");
    placed.refuses("project.delete", &params);
    placed.fixture.app.project_deletion_failure = None;
    placed.relock(1, &["--reason", "mine"]);
    placed.refuses_without_marker(|app| answer(app, "project.delete", &params));

    let before = placed.contents();
    let error = placed.refuses("project.delete", &params);
    assert!(error.contains("git worktree unlock"), "{error}");
    placed.assert_untouched(&before);
    placed.git(1, &["unlock"]);
    placed.deletes("project.delete", &params);
}

#[test]
fn removing_one_directory_checks_the_marker_again_before_its_files() {
    let mut placed = Placed::new();
    let params = placed.second_directory_params();
    placed.refuses_at_the_final_check(1, |app| answer(app, "workspace.remove_directory", &params));
}

/// Nobody's lock is there to refuse, so only the drive itself can.
#[test]
fn a_drive_swapped_before_the_final_check_keeps_the_checkout() {
    let mut placed = Placed::new();
    let params = placed.second_directory_params();
    let marker = placed.marker();
    placed.git(1, &["unlock"]);
    placed.refuses_after(
        1,
        |app| answer(app, "workspace.remove_directory", &params),
        move || std::fs::write(marker, OTHER_DRIVE.unwrap()).unwrap(),
    );
}

#[test]
fn project_deletion_checks_the_marker_again_before_each_checkout() {
    let mut placed = Placed::new();
    let params = placed.project_params();
    placed.refuses_at_the_final_check(1, |app| answer(app, "project.delete", &params));
}

#[test]
fn project_deletion_without_a_store_checks_the_marker_again() {
    let mut placed = Placed::new();
    let base = placed.fixture.base();
    placed.fixture.app = rooted(&base).with_config(base.join("config.json")).unwrap();
    let params = placed.project_params();
    placed.refuses_at_the_final_check(1, |app| answer(app, "project.delete", &params));
}
