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
    let checked = verify(&PathBuf::from(executable::rift_executable()), &root);
    // Clients learn what is true now, also when Rift no longer works.
    let refreshed = AppState::republish_isolation(app);
    checked.map_err(RecheckError::Check)?;
    refreshed.map_err(RecheckError::Refresh)
}

fn installer(bin_dir: PathBuf, root: PathBuf) -> Result<Installer, String> {
    let archive = pinned_archive().map_err(|error| error.to_string())?;
    let check = Box::new(move |staged: &Path| verify(staged, &root));
    Installer::new(bin_dir, archive, check).map_err(|error| error.to_string())
}

/// The same CLI capabilities a checkout relies on.
fn verify(rift: &Path, root: &Path) -> Result<(), String> {
    // Interim until the device-wide probe (#177) merges.
    let folder = rift.parent().unwrap_or(root);
    probe::rift_directory_availability_with(rift.as_os_str(), folder, root)
}
