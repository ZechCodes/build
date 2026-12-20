//! The application side of installing Rift: which machine facts decide the
//! offer, and what a finished install must refresh before it reads as done.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::app::{off_the_workers, AppMutex, AppState};
use crate::isolation::{executable, probe};
use crate::rift_install::{
    managed_bin_dir, pinned_archive, storage, Installer, RecheckError, RiftInstallService,
};

impl AppState {
    /// Offer Rift to this user's home, for checkouts under this device's root.
    pub fn with_rift_installer(self, home: &Path, device_id: &str) -> Self {
        let bin_dir = managed_bin_dir(home);
        executable::set_managed_rift(bin_dir.join("rift"));
        let root = self.worktrees_root.clone();
        let service = RiftInstallService::new(
            device_id.to_string(),
            installer(bin_dir, root.clone()),
            Box::new(executable::existing_rift),
            Box::new(move || storage::blocker(&root)),
        );
        self.with_rift_install_service(Arc::new(service))
    }

    pub(in crate::app) fn with_rift_install_service(
        mut self,
        service: Arc<RiftInstallService>,
    ) -> Self {
        self.rift_install = Some(service);
        self
    }

    pub(crate) fn rift_install_service(&self) -> Option<Arc<RiftInstallService>> {
        self.rift_install.clone()
    }

    /// Why these settings keep Rift locked even once it works: the project that
    /// answers for the device cannot be copied. `None` when only Rift itself
    /// decides, as before there is any project.
    pub(crate) fn rift_project_reason(&self) -> Option<String> {
        let project = self.projects.iter().next()?;
        project.orch.worktrees().rift_layout_reason()
    }

    /// Let a finished install check the CLI and republish what clients read.
    /// Called once the app is shared.
    pub fn connect_rift_install(app: &Arc<AppMutex>) {
        let Some(service) = app.lock().unwrap().rift_install_service() else {
            return;
        };
        let app = Arc::downgrade(app);
        service.set_recheck(move || {
            let app = app.clone();
            async move {
                let app = app
                    .upgrade()
                    .ok_or_else(|| RecheckError::Refresh("this bridge is stopping".into()))?;
                off_the_workers(move || recheck(&app)).await
            }
        });
    }
}

fn recheck(app: &AppMutex) -> Result<(), RecheckError> {
    let root = app.lock().unwrap().worktrees_root.clone();
    let checked = probe::rift_device_availability(&root);
    // Clients learn what is true now, also when Rift no longer works.
    let refreshed = AppState::republish_isolation(app);
    checked.map_err(RecheckError::Check)?;
    refreshed.map_err(RecheckError::Refresh)
}

fn installer(bin_dir: PathBuf, root: PathBuf) -> Result<Installer, String> {
    let archive = pinned_archive().map_err(|error| error.to_string())?;
    let check = Box::new(move |staged: &Path| {
        probe::rift_device_availability_with(staged.as_os_str(), &root)
    });
    Installer::new(bin_dir, archive, check).map_err(|error| error.to_string())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::isolation::probe::RiftForTest;
    use crate::isolation::{test_fixture::write_executable, Isolation};

    fn published(app: &AppMutex) -> serde_json::Value {
        let view = app.lock().unwrap().read_view.load();
        let settings = view.get("settings.get", "").unwrap();
        settings["isolation_available"]["rift"].clone()
    }

    /// The check after an install asks the device, so it needs no project, and
    /// clients read its answer at once, also when a working Rift breaks.
    #[test]
    fn a_recheck_without_projects_publishes_the_answer_and_keeps_the_choice() {
        let dir = tempfile::tempdir().unwrap();
        let rift = dir.path().join("rift");
        let _rift = RiftForTest::install(rift.clone());
        let mut state = AppState::new_unrooted(dir.path().join("wt"), "main", true, "/tmp/t.sock")
            .with_config(dir.path().join("config.json"))
            .unwrap();
        state.initialize_snapshot_projection();
        let app = AppMutex::new(state);
        assert_eq!(published(&app), false);

        write_executable(
            &rift,
            "#!/bin/sh\nprintf '%s\\n' 'init create remove list gc --here --name --into --copy-all --no-hooks'\n",
        );
        assert!(recheck(&app).is_ok());
        assert_eq!(published(&app), true);
        assert_eq!(app.lock().unwrap().isolation, Isolation::Worktree);

        std::fs::remove_file(&rift).unwrap();
        assert!(matches!(recheck(&app), Err(RecheckError::Check(_))));
        assert_eq!(published(&app), false);
        assert_eq!(app.lock().unwrap().isolation, Isolation::Worktree);
    }

    /// Rift can work while the project that answers for the device cannot use
    /// it. The check still passes, and the project's reason is told apart from
    /// a missing CLI, before and after the install.
    #[test]
    fn a_project_that_rules_rift_out_is_named_apart_from_the_cli() {
        let (dir, repo) = crate::git_fixture::init_repo();
        let linked = dir.path().join("linked");
        crate::git_fixture::git_in(
            &repo,
            &["worktree", "add", "-b", "feature", linked.to_str().unwrap()],
        );
        let rift = dir.path().join("rift");
        let _rift = RiftForTest::install(rift.clone());
        let mut state = AppState::new_unrooted(dir.path().join("wt"), "main", true, "/tmp/t.sock")
            .with_config(dir.path().join("config.json"))
            .unwrap();
        assert_eq!(state.rift_project_reason(), None);
        state.add_project(linked, "main".into());
        state.initialize_snapshot_projection();
        let app = AppMutex::new(state);

        let before = app.lock().unwrap().rift_project_reason().unwrap();
        assert!(before.contains("linked worktree"), "{before}");

        write_executable(
            &rift,
            "#!/bin/sh\nprintf '%s\\n' 'init create remove list gc --here --name --into --copy-all --no-hooks'\n",
        );
        assert!(recheck(&app).is_ok());
        assert_eq!(published(&app), false);
        let view = app.lock().unwrap().read_view.load();
        let settings = view.get("settings.get", "").unwrap();
        assert_eq!(settings["isolation_available"]["reason"], before.as_str());
        assert_eq!(app.lock().unwrap().rift_project_reason(), Some(before));
    }

    #[test]
    fn a_standalone_project_leaves_the_answer_to_rift() {
        let (dir, repo) = crate::git_fixture::init_repo();
        let mut state = AppState::new_unrooted(dir.path().join("wt"), "main", true, "/tmp/t.sock")
            .with_config(dir.path().join("config.json"))
            .unwrap();
        state.add_project(repo, "main".into());
        assert_eq!(state.rift_project_reason(), None);
    }
}
