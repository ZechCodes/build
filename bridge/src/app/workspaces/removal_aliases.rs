//! Recheck the physical paths behind a guarded destructive decision off-lock.

use super::filesystem_claims::RemovalFilesystemClaims;
use crate::app::AppState;
use crate::observation_changes::ChangeKeys;
use crate::workspace::{Workspace, WorkspaceRows};
use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(super) struct RemovalAliases {
    workspace_id: String,
    root: PathBuf,
    rows: WorkspaceRows,
    revisions: Arc<ChangeKeys>,
    revision: u64,
    aliases: HashSet<String>,
    claims: RemovalFilesystemClaims,
}

impl RemovalAliases {
    pub(super) fn capture(app: &AppState, workspace_id: &str, root: &Path) -> Self {
        let revisions = app.workspaces.workspace_row_revisions();
        Self {
            workspace_id: workspace_id.to_owned(),
            root: root.to_owned(),
            rows: app.workspaces.snapshot_rows(),
            revision: revisions.revision(),
            revisions,
            aliases: Self::observed_aliases(app, workspace_id, root),
            claims: app.capture_removal_filesystem_claims(),
        }
    }

    pub(super) fn physically_current(&self) -> bool {
        self.revisions.revision() == self.revision
            && !self.claims.overlaps(&self.root, resolve_path)
            && self.rows.iter().all(|(id, row)| {
                *id == self.workspace_id
                    || path_is_inside(row, &self.root) == Some(self.aliases.contains(id))
            })
            && self.revisions.revision() == self.revision
    }

    pub(super) fn registry_current(&self, app: &AppState) -> bool {
        self.rows.ptr_eq(&app.workspaces.snapshot_rows())
            && Self::observed_aliases(app, &self.workspace_id, &self.root) == self.aliases
    }

    fn observed_aliases(app: &AppState, workspace_id: &str, root: &Path) -> HashSet<String> {
        app.workspace_aliases_within(workspace_id, root)
            .map(|alias| alias.id.clone())
            .collect()
    }
}

fn path_is_inside(workspace: &Workspace, root: &Path) -> Option<bool> {
    if !resolve_path(&workspace.root)?.starts_with(root) {
        return Some(false);
    }
    for directory in &workspace.directories {
        if !resolve_path(&directory.path)?.starts_with(root) {
            return Some(false);
        }
    }
    Some(true)
}

/// A missing directory can still be located through its closest existing
/// ancestor. An unreadable path or dangling symlink does not prove placement.
fn resolve_path(path: &Path) -> Option<PathBuf> {
    match path.canonicalize() {
        Ok(root) => Some(root),
        Err(error) if error.kind() == ErrorKind::NotFound => match path.symlink_metadata() {
            Err(error) if error.kind() == ErrorKind::NotFound => {
                Some(resolve_path(path.parent()?)?.join(path.file_name()?))
            }
            _ => None,
        },
        Err(_) => None,
    }
}
