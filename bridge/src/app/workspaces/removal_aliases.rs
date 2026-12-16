//! Recheck the physical paths behind a guarded destructive decision off-lock.

use super::filesystem_claims::RemovalFilesystemClaims;
use crate::app::AppState;
use crate::workspace::{WorkspacePlacement, WorkspacePlacementRows, WorkspacePlacements};
use arc_swap::ArcSwapOption;
use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(super) struct RemovalAliases {
    workspace_id: String,
    root: PathBuf,
    initial: Arc<WorkspacePlacementRows>,
    placements: WorkspacePlacements,
    validated: ArcSwapOption<WorkspacePlacementRows>,
    aliases: HashSet<String>,
    claims: RemovalFilesystemClaims,
}

impl RemovalAliases {
    pub(super) fn capture(app: &AppState, workspace_id: &str, root: &Path) -> Self {
        let placements = app.workspaces.workspace_placements();
        Self {
            workspace_id: workspace_id.to_owned(),
            root: root.to_owned(),
            initial: placements.load(),
            placements,
            validated: ArcSwapOption::empty(),
            aliases: Self::observed_aliases(app, workspace_id, root),
            claims: app.capture_removal_filesystem_claims(),
        }
    }

    pub(super) fn physically_current(&self) -> bool {
        self.validated.store(None);
        if self.claims.overlaps(&self.root, resolve_path) {
            return false;
        }
        for _ in 0..3 {
            let candidate = self.placements.load();
            let matches = self.matches_physical(&candidate);
            let current = self.placements.load();
            if Arc::ptr_eq(&candidate, &current)
                || (matches && self.covers_current(&candidate, &current))
            {
                if matches {
                    self.validated.store(Some(current));
                }
                return matches;
            }
        }
        false
    }

    pub(super) fn registry_current(&self, app: &AppState) -> bool {
        self.validated
            .load_full()
            .is_some_and(|validated| self.covers_current(&validated, &self.placements.load()))
            && Self::observed_aliases(app, &self.workspace_id, &self.root) == self.aliases
    }

    fn matches_physical(&self, rows: &WorkspacePlacementRows) -> bool {
        self.covers_captured_owners(rows)
            && rows.iter().all(|(id, row)| {
                if *id == self.workspace_id {
                    return !row.locked;
                }
                let was_alias = self.aliases.contains(id);
                (!was_alias || !row.locked) && path_is_inside(row, &self.root) == Some(was_alias)
            })
    }

    fn covers_captured_owners(&self, rows: &WorkspacePlacementRows) -> bool {
        std::iter::once(&self.workspace_id)
            .chain(&self.aliases)
            .all(|id| same_placement(&self.initial, rows, id))
    }

    /// Removing an unrelated row cannot introduce a physical alias. A new
    /// placement must be probed before its result can authorize removal.
    fn covers_current(
        &self,
        probed: &WorkspacePlacementRows,
        current: &WorkspacePlacementRows,
    ) -> bool {
        probed.ptr_eq(current)
            || (self.covers_captured_owners(current)
                && current.keys().all(|id| same_placement(probed, current, id)))
    }

    fn observed_aliases(app: &AppState, workspace_id: &str, root: &Path) -> HashSet<String> {
        app.workspace_aliases_within(workspace_id, root)
            .map(|alias| alias.id.clone())
            .collect()
    }
}

fn same_placement(a: &WorkspacePlacementRows, b: &WorkspacePlacementRows, id: &str) -> bool {
    a.get(id)
        .zip(b.get(id))
        .is_some_and(|(old, new)| Arc::ptr_eq(old, new))
}

fn path_is_inside(workspace: &WorkspacePlacement, root: &Path) -> Option<bool> {
    if !resolve_path(&workspace.root)?.starts_with(root) {
        return Some(false);
    }
    for path in workspace.checkout_paths() {
        if !resolve_path(path)?.starts_with(root) {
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
