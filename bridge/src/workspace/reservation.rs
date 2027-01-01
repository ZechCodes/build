use super::*;

impl WorkspaceRegistry {
    /// A pure plan: callers save this identity before creating its container.
    pub(crate) fn reserve_delivery_workspace(
        &self,
        project_id: &str,
        name: &str,
        sources: &[WorkspaceSource],
        isolation: Isolation,
    ) -> Result<Workspace, String> {
        validate_segment("project id", project_id)?;
        let mut mounts = std::collections::HashSet::new();
        for source in sources {
            validate_segment("source mount", &source.mount)?;
            if !mounts.insert(&source.mount) {
                return Err(format!("duplicate source mount: {:?}", source.mount));
            }
        }
        let id = uuid::Uuid::new_v4().to_string();
        let slug = crate::worktree::slugify(name);
        let root = self
            .storage
            .for_new_workspace(project_id)?
            .path()
            .join(project_id)
            .join(format!("{}-{id}", &slug[..slug.len().min(12)]));
        let directories = sources
            .iter()
            .map(|source| WorkspaceDirectory {
                id: format!("{id}:{}", source.id),
                source_id: source.id.clone(),
                name: source.name.clone(),
                path: root.join(&source.mount),
                is_git: source.is_git,
                branch: None,
                effective_isolation: None,
                finished_head: None,
                added: None,
                status: DirectoryStatus::Pending,
                source_path: source.path.clone(),
                base_branch: source.base_branch.clone(),
                error: None,
            })
            .collect();
        Ok(Workspace {
            id,
            project_id: project_id.into(),
            name: name.into(),
            root,
            status: WorkspaceStatus::Provisioning,
            archived_at: None,
            directories,
            isolation,
            managed: true,
            created_by_agent: false,
            waiting_for_name: false,
            locked: false,
            resumed_at_ms: None,
            auto_suspend_disabled: false,
            last_automatic_suspension: None,
            suspension: None,
        })
    }

    /// Recover only a saved owned reservation. Never unwind partial files.
    pub(crate) fn claim_delivery_workspace(
        &mut self,
        reserved: &Workspace,
    ) -> Result<Workspace, String> {
        self.validate_delivery_reservation(reserved)?;
        let journal = self.root.join(".delivery-reservations").join(&reserved.id);
        remember_reservation(&journal, reserved)?;
        let storage = self.storage.owner(&reserved.root);
        create_owned_container(storage, reserved)?;
        let manifest = reserved.root.join(MANIFEST_FILE);
        let mut workspace = if manifest.exists() {
            let bytes = fs::read(&manifest).map_err(|error| error.to_string())?;
            let existing: Workspace =
                serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
            verify_reserved_identity(reserved, &existing)?;
            existing
        } else {
            reserved.clone()
        };
        validate_loaded_workspace(
            &workspace,
            &workspace.root,
            &storage.path().join(&workspace.project_id),
            &storage.resolve()?,
        )?;
        if workspace.status == WorkspaceStatus::Finished {
            return Err("reserved workspace has been finished".into());
        }
        if workspace.status != WorkspaceStatus::Ready {
            workspace.status = WorkspaceStatus::Provisioning;
        }
        storage
            .anchor()
            .capture_workspace(&workspace.root)
            .map_err(|error| error.to_string())?;
        persist(&workspace)?;
        self.install_workspace(workspace.clone());
        Ok(workspace)
    }

    fn validate_delivery_reservation(&self, workspace: &Workspace) -> Result<(), String> {
        validate_segment("project id", &workspace.project_id)?;
        validate_segment("workspace id", &workspace.id)?;
        let storage = self.storage.owner(&workspace.root);
        let project_root = storage.path().join(&workspace.project_id);
        if !workspace.managed || workspace.root.parent() != Some(project_root.as_path()) {
            return Err("reserved workspace is outside its managed project root".into());
        }
        let name = workspace
            .root
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("reserved workspace has no directory name")?;
        validate_segment("workspace directory", name)?;
        if !name.ends_with(&format!("-{}", workspace.id)) {
            return Err("reserved workspace directory does not match its identity".into());
        }
        for directory in &workspace.directories {
            if directory.path.parent() != Some(workspace.root.as_path()) {
                return Err("reserved source directory escapes its workspace".into());
            }
            let mount = directory
                .path
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("reserved source has no mount")?;
            validate_segment("source mount", mount)?;
        }
        refuse_symlink(&self.root)?;
        refuse_symlink(storage.path())?;
        refuse_symlink(&project_root)?;
        refuse_symlink(&self.root.join(".delivery-reservations"))?;
        refuse_symlink(&workspace.root)
    }
}

fn refuse_symlink(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(format!(
            "reserved workspace path is a symlink: {}",
            path.display()
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

fn remember_reservation(journal: &Path, reserved: &Workspace) -> Result<(), String> {
    refuse_symlink(journal)?;
    if journal.exists() {
        let saved: Workspace =
            serde_json::from_slice(&fs::read(journal).map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?;
        if saved != *reserved {
            return Err("workspace reservation journal has another owner".into());
        }
        return Ok(());
    }
    // A journal is only minted for an absent root; its UUID proves subsequent
    // container creation belongs to this saved assignment, including a crash
    // between mkdir and manifest publication.
    if fs::symlink_metadata(&reserved.root).is_ok() {
        return Err("reserved workspace root already exists without ownership proof".into());
    }
    fs::create_dir_all(
        journal
            .parent()
            .ok_or("reservation journal has no parent")?,
    )
    .map_err(|error| error.to_string())?;
    let bytes = serde_json::to_vec(reserved).map_err(|error| error.to_string())?;
    atomic_write(journal, &bytes).map_err(|error| error.to_string())
}

fn create_owned_container(
    storage: &storage::StorageRoot,
    reserved: &Workspace,
) -> Result<(), String> {
    let project_directory = storage.create_project_directory(&reserved.project_id)?;
    if reserved.root.parent() != Some(project_directory.as_path()) {
        return Err("reserved workspace is outside its managed project root".into());
    }
    let anchor = storage.anchor();
    if check_workspace_cleanup(&anchor, &reserved.root)? {
        return Err(crate::reclaim::BUSY.into());
    }
    let created = match fs::create_dir(&reserved.root) {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => false,
        Err(error) => return Err(error.to_string()),
    };
    if check_workspace_cleanup_after_mkdir(&anchor, &reserved.root, created)? {
        return Err(crate::reclaim::BUSY.into());
    }
    Ok(())
}

fn verify_reserved_identity(reserved: &Workspace, existing: &Workspace) -> Result<(), String> {
    let same = reserved.id == existing.id
        && reserved.project_id == existing.project_id
        && reserved.root == existing.root
        && reserved.isolation == existing.isolation
        && existing.managed
        && reserved.directories.len() == existing.directories.len()
        && reserved
            .directories
            .iter()
            .zip(&existing.directories)
            .all(|(planned, actual)| {
                planned.id == actual.id
                    && planned.source_id == actual.source_id
                    && planned.path == actual.path
                    && planned.source_path == actual.source_path
                    && planned.base_branch == actual.base_branch
                    && planned.is_git == actual.is_git
            });
    if same {
        Ok(())
    } else {
        Err("reserved workspace manifest has another owner or source snapshot".into())
    }
}

impl WorkspaceRegistry {
    /// Ownership is durable before mkdir; private candidates publish only at Ready.
    pub(crate) fn claim_creation_workspace(&self, reserved: &Workspace) -> Result<(), String> {
        self.validate_delivery_reservation(reserved)?;
        let journal = self.root.join(".creation-reservations").join(&reserved.id);
        refuse_symlink(journal.parent().expect("journal parent"))?;
        refuse_symlink(&journal)?;
        if journal.exists() {
            let saved: Workspace =
                serde_json::from_slice(&fs::read(&journal).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?;
            verify_reserved_identity(&saved, reserved)?;
        } else {
            if fs::symlink_metadata(&reserved.root).is_ok() {
                return Err(
                    "reserved workspace root already exists without ownership proof".into(),
                );
            }
            fs::create_dir_all(journal.parent().expect("journal parent"))
                .map_err(|e| e.to_string())?;
            atomic_write(
                &journal,
                &serde_json::to_vec(reserved).map_err(|e| e.to_string())?,
            )
            .map_err(|e| e.to_string())?;
        }
        create_owned_container(self.storage.owner(&reserved.root), reserved)?;
        // Private creation has no manifest until publication. The same marker
        // legacy creation uses makes Git qualify each source registration by
        // its workspace rather than reusing the source mount's name.
        let marker = reserved.root.join(PENDING_MARKER_FILE);
        refuse_symlink(&marker)?;
        fs::write(marker, b"").map_err(|error| error.to_string())
    }
    pub(crate) fn recovered_creation_workspace(
        &self,
        reserved: &Workspace,
    ) -> Result<Option<Workspace>, String> {
        let Some(existing) = self.get(&reserved.id) else {
            return Ok(None);
        };
        verify_reserved_identity(reserved, existing)?;
        Ok((existing.status == WorkspaceStatus::Ready).then(|| existing.clone()))
    }
    /// A published workspace needs both durable ownership records. This check
    /// does not create a reservation, container or checkout.
    pub(crate) fn prove_published_creation(
        registry_root: &Path,
        reserved: &Workspace,
    ) -> Result<(), String> {
        verify_creation_journal(registry_root, reserved)?;
        refuse_symlink(reserved.root.parent().ok_or("workspace parent missing")?)?;
        refuse_symlink(&reserved.root)?;
        let manifest = reserved.root.join(MANIFEST_FILE);
        refuse_symlink(&manifest)?;
        let published: Workspace =
            serde_json::from_slice(&fs::read(manifest).map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?;
        verify_reserved_identity(reserved, &published)?;
        if published.status != WorkspaceStatus::Ready {
            return Err("workspace manifest is not ready".into());
        }
        Ok(())
    }
    pub(crate) fn retain_creation_residue(&mut self, workspace: Workspace) -> Result<(), String> {
        self.validate_creation_cleanup(&workspace)?;
        persist(&workspace)?;
        self.install_workspace(workspace);
        Ok(())
    }
    pub(crate) fn validate_creation_cleanup(&self, reserved: &Workspace) -> Result<(), String> {
        self.validate_delivery_reservation(reserved)?;
        verify_creation_journal(&self.root, reserved)?;
        for directory in &reserved.directories {
            refuse_symlink(&directory.path)?;
        }
        Ok(())
    }
}

fn verify_creation_journal(registry_root: &Path, reserved: &Workspace) -> Result<(), String> {
    validate_segment("workspace id", &reserved.id)?;
    let journal = registry_root
        .join(".creation-reservations")
        .join(&reserved.id);
    refuse_symlink(journal.parent().expect("journal parent"))?;
    refuse_symlink(&journal)?;
    let saved: Workspace =
        serde_json::from_slice(&fs::read(journal).map_err(|error| error.to_string())?)
            .map_err(|error| error.to_string())?;
    verify_reserved_identity(&saved, reserved)
}

#[cfg(test)]
mod tests {
    use super::super::*;

    fn plan(registry: &WorkspaceRegistry, source_root: &Path) -> Workspace {
        registry
            .reserve_delivery_workspace(
                "project",
                "reserved work",
                &[WorkspaceSource {
                    id: "source".into(),
                    name: "source".into(),
                    mount: "source".into(),
                    path: source_root.to_path_buf(),
                    is_git: false,
                    base_branch: String::new(),
                }],
                Isolation::Worktree,
            )
            .unwrap()
    }

    #[test]
    fn delivery_reservation_has_no_filesystem_side_effects() {
        let temp = tempfile::tempdir().unwrap();
        let registry = WorkspaceRegistry::empty(temp.path().join("workspaces"));
        let reserved = plan(&registry, temp.path());
        assert!(!registry.root().exists());
        assert!(!reserved.root.exists());
        let saved = serde_json::to_vec(&reserved).unwrap();
        let restored: Workspace = serde_json::from_slice(&saved).unwrap();
        assert_eq!(reserved, restored);
    }

    #[test]
    fn delivery_reservation_recovers_same_manifest_and_retains_work() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspaces");
        let mut registry = WorkspaceRegistry::empty(&root);
        let reserved = plan(&registry, temp.path());
        let claimed = registry.claim_delivery_workspace(&reserved).unwrap();
        let mount = &claimed.directories[0].path;
        fs::create_dir(mount).unwrap();
        fs::write(mount.join("user-work"), b"retained").unwrap();
        registry
            .provision(
                &claimed.id,
                &WorkspaceRegistry::retry_sources(&claimed),
                claimed.isolation,
                |_, _, _| Ok((None, Isolation::Worktree)),
            )
            .unwrap();
        let mut restored = WorkspaceRegistry::recover(&root).unwrap();
        let recovered = restored.claim_delivery_workspace(&reserved).unwrap();
        assert_eq!(recovered.id, reserved.id);
        assert_eq!(recovered.status, WorkspaceStatus::Ready);
        assert_eq!(fs::read(mount.join("user-work")).unwrap(), b"retained");
        assert_eq!(restored.list(Some("project")).len(), 1);
    }

    #[test]
    fn delivery_reservation_refuses_foreign_root_without_removing_it() {
        let temp = tempfile::tempdir().unwrap();
        let mut registry = WorkspaceRegistry::empty(temp.path().join("workspaces"));
        let reserved = plan(&registry, temp.path());
        fs::create_dir_all(&reserved.root).unwrap();
        fs::write(reserved.root.join("user-work"), b"untouched").unwrap();
        assert!(registry.claim_delivery_workspace(&reserved).is_err());
        assert_eq!(
            fs::read(reserved.root.join("user-work")).unwrap(),
            b"untouched"
        );
    }

    #[test]
    fn delivery_reservation_recovers_container_before_manifest_publication() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspaces");
        let mut registry = WorkspaceRegistry::empty(&root);
        let reserved = plan(&registry, temp.path());
        registry.claim_delivery_workspace(&reserved).unwrap();
        fs::remove_file(reserved.root.join(MANIFEST_FILE)).unwrap();
        let mut restarted = WorkspaceRegistry::recover(&root).unwrap();
        let recovered = restarted.claim_delivery_workspace(&reserved).unwrap();
        assert_eq!(recovered.id, reserved.id);
        assert_eq!(recovered.root, reserved.root);
        assert_eq!(restarted.list(Some("project")).len(), 1);
    }

    #[test]
    fn delivery_reservation_refuses_redirected_project_directory() {
        let temp = tempfile::tempdir().unwrap();
        let mut registry = WorkspaceRegistry::empty(temp.path().join("workspaces"));
        let reserved = plan(&registry, temp.path());
        let foreign = temp.path().join("foreign");
        fs::create_dir_all(&foreign).unwrap();
        fs::create_dir_all(registry.root()).unwrap();
        std::os::unix::fs::symlink(&foreign, registry.root().join("project")).unwrap();
        assert!(registry.claim_delivery_workspace(&reserved).is_err());
        assert_eq!(fs::read_dir(foreign).unwrap().count(), 0);
    }
}
