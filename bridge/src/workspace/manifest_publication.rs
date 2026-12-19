use super::*;

/// An off-lock writer owns publication of this workspace until it settles.
#[derive(Clone)]
pub(crate) struct ManifestPublication {
    _hold: Arc<()>,
}

impl WorkspaceRegistry {
    pub(crate) fn hold_manifest_publication(&mut self, id: &str) -> ManifestPublication {
        self.clear_released_manifest_publications();
        let entry = self.manifest_publications.entry(id.to_owned()).or_default();
        let hold = entry.upgrade().unwrap_or_default();
        *entry = Arc::downgrade(&hold);
        ManifestPublication { _hold: hold }
    }

    pub(super) fn clear_released_manifest_publications(&mut self) {
        self.manifest_publications
            .retain(|_, hold| hold.strong_count() != 0);
    }

    pub(crate) fn manifest_publication_held(&self, id: &str) -> bool {
        self.manifest_publications
            .get(id)
            .is_some_and(|hold| hold.strong_count() != 0)
    }

    /// Apply only the settling writer's manifest to this registry.
    pub(crate) fn reload_workspace(&mut self, id: &str, root: &Path) -> Result<(), String> {
        if self
            .get(id)
            .is_some_and(|row| row.root != root || !row.managed)
        {
            return Err(format!(
                "workspace {id} changed identity before manifest publication"
            ));
        }
        let Some(row) = self.read_target_manifest(root)? else {
            self.forget_memory(id);
            return Ok(());
        };
        if row.id != id || row.root != root || !row.managed {
            return Err(format!(
                "workspace {id} changed identity before manifest publication"
            ));
        }
        self.install_workspace(row);
        Ok(())
    }

    fn read_target_manifest(&self, root: &Path) -> Result<Option<Workspace>, String> {
        if !self.root.exists() {
            return Ok(None);
        }
        let registry = self.resolve_registry_root()?;
        let project = root.parent().ok_or("workspace has no containing project")?;
        if project.parent() != Some(self.root.as_path())
            && project.parent() != Some(registry.as_path())
        {
            return Err(format!(
                "workspace root {} is outside the registry",
                root.display()
            ));
        }
        if !directory_without_symlink(project)? || !directory_without_symlink(root)? {
            return Ok(None);
        }
        self.read_workspace_manifest(root, project, &registry)
    }

    pub(super) fn resolve_registry_root(&self) -> Result<PathBuf, String> {
        fs::canonicalize(&self.root).map_err(|error| {
            format!(
                "resolve workspace registry {}: {error}",
                self.root.display()
            )
        })
    }

    pub(super) fn read_workspace_manifest(
        &self,
        root: &Path,
        project: &Path,
        registry: &Path,
    ) -> Result<Option<Workspace>, String> {
        let manifest = root.join(MANIFEST_FILE);
        let Some(workspace) = read_workspace_manifest_file(&manifest)? else {
            return Ok(None);
        };
        validate_loaded_workspace(&workspace, root, project, registry)?;
        self.storage_anchor
            .capture_workspace(&workspace.root)
            .map_err(|error| {
                format!(
                    "remember workspace root {}: {error}",
                    workspace.root.display()
                )
            })?;
        Ok(Some(workspace))
    }

    pub(super) fn read_staged_workspace_manifest(
        &self,
        marker: &Path,
        project: &Path,
        registry: &Path,
    ) -> Result<Option<Workspace>, String> {
        let root = marker.join("checkout");
        if !staged_directory_without_symlink(marker)? || !staged_directory_without_symlink(&root)? {
            return Ok(None);
        }
        let manifest = root.join(MANIFEST_FILE);
        let Some(mut workspace) = read_workspace_manifest_file(&manifest)? else {
            return Ok(None);
        };
        recover_staged_workspace(&mut workspace, &root, marker, project, registry)?;
        Ok(Some(workspace))
    }
}

fn read_workspace_manifest_file(path: &Path) -> Result<Option<Workspace>, String> {
    let Some(bytes) = read_manifest_bytes(path)? else {
        return Ok(None);
    };
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|error| format!("parse workspace manifest {}: {error}", path.display()))
}

fn read_manifest_bytes(path: &Path) -> Result<Option<Vec<u8>>, String> {
    let bytes = match fs::metadata(path) {
        Ok(metadata) if metadata.is_file() => fs::read(path).map(Some),
        Ok(_) => return Ok(None),
        Err(error) => Err(error),
    };
    match bytes {
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(None)
        }
        Err(error) => Err(format!(
            "read workspace manifest {}: {error}",
            path.display()
        )),
        Ok(bytes) => Ok(bytes),
    }
}

fn directory_without_symlink(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(metadata.is_dir()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!(
            "inspect workspace directory {}: {error}",
            path.display()
        )),
    }
}

fn staged_directory_without_symlink(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(metadata.is_dir()),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) || error.raw_os_error() == Some(libc::ENAMETOOLONG) =>
        {
            Ok(false)
        }
        Err(error) => Err(format!(
            "inspect staged workspace directory {}: {error}",
            path.display()
        )),
    }
}
