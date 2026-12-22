//! Workspace checks for review work that runs under a review fence.
//!
//! A review fence (the opening journal, a capture journal, owned Git ref
//! locks) must never wait for app state: another reservation may hold the
//! app while it waits for the same fence. The live checks run once under the
//! app when the verb is admitted, which captures the revisions they depend
//! on. Under the fence, the job compares those revisions, and rereads the
//! workspace manifest itself, and never touches the app.
//!
//! The writer revisions cover only reclaim reservations and pending
//! directory rows. Two other writer blocks never drop a revision:
//! a checkout removal's `writer_root` (`checkout_removal_blocks_writers`) and
//! a workspace being created (`creation_roots`). That is safe only because
//! every review job is a `DeferredGit` with no footprint of its own, so
//! `claim_deferred` gives it the device-wide `Footprint::Device` lease. That
//! lease conflicts with every path, so `workspace_removal_busy` (through
//! `workspace_filesystem_busy`) refuses to start removing or reclaiming the
//! workspace while the job runs. A creation root names a workspace that is not
//! live yet, and admission checked that this one is live. If review jobs
//! ever claim a path footprint instead, removal can start under a running
//! job. Each of these blocks then needs a writer revision, and a test that
//! reserves after admission.
use super::opening::validate_live_workspace;
use crate::app::AppState;
use crate::lifecycle::{PendingRow, PendingState};
use crate::workspace::{TopologyRevision, Workspace};
use crate::worktree::{canonical_planned_path, external_worktree_id};
use std::path::{Path, PathBuf};

const PLACEMENT_CHANGED: &str = "conflict: review workspace placement changed while it ran";
const SOURCE_EDIT_BUSY: &str = "busy: review workspace source edit is in progress";

pub(in crate::app) struct PlacementRevision {
    placement: Vec<TopologyRevision>,
    writers: Vec<TopologyRevision>,
    source_edits: Vec<TopologyRevision>,
}

impl PlacementRevision {
    /// Opening: the live workspace and its sources, with no source edit
    /// pending on them.
    pub(in crate::app) fn opening(
        app: &mut AppState,
        expected: &Workspace,
    ) -> Result<Self, String> {
        validate_live_workspace(app, expected)?;
        let edited = edited_sources(app, expected)?;
        if edited
            .iter()
            .any(|key| app.row_claiming(&source_edit_row(key)).is_some())
        {
            return Err(SOURCE_EDIT_BUSY.into());
        }
        Self::capture(app, expected, &sourced_paths(app, expected), &edited)
    }

    /// Publication: the live workspace and its sources.
    pub(in crate::app) fn publication(
        app: &mut AppState,
        expected: &Workspace,
    ) -> Result<Self, String> {
        validate_live_workspace(app, expected)?;
        Self::capture(app, expected, &sourced_paths(app, expected), &[])
    }

    /// Reopening: its caller checked the workspace root and checkouts.
    pub(in crate::app) fn checkouts(
        app: &mut AppState,
        expected: &Workspace,
    ) -> Result<Self, String> {
        let paths: Vec<_> = checkout_paths(expected)
            .map(canonical_planned_path)
            .collect();
        Self::capture(app, expected, &paths, &[])
    }

    fn capture(
        app: &mut AppState,
        expected: &Workspace,
        written: &[PathBuf],
        edited: &[String],
    ) -> Result<Self, String> {
        Ok(Self {
            placement: placement_revisions(app, expected)?,
            writers: written
                .iter()
                .map(|path| app.writer_revisions.path(path))
                .collect(),
            source_edits: edited
                .iter()
                .map(|key| app.writer_revisions.row(key))
                .collect(),
        })
    }

    /// The fenced check: no writer reserved the paths, the placement read at
    /// admission is unchanged, and no source edit began. A finished edit that
    /// moved a source reports the placement change rather than a busy edit.
    pub(in crate::app) fn check(&self) -> Result<(), String> {
        if !current(&self.writers) {
            return Err(crate::reclaim::RESERVED.into());
        }
        if !self.placement_current() {
            return Err(PLACEMENT_CHANGED.into());
        }
        if !current(&self.source_edits) {
            return Err(SOURCE_EDIT_BUSY.into());
        }
        Ok(())
    }

    pub(in crate::app) fn placement_current(&self) -> bool {
        current(&self.placement)
    }
}

fn current(revisions: &[TopologyRevision]) -> bool {
    revisions.iter().all(TopologyRevision::is_current)
}

/// The workspace row, its project, every directory's source, and the idle
/// state of the project's and environment's source moves.
fn placement_revisions(
    app: &mut AppState,
    expected: &Workspace,
) -> Result<Vec<TopologyRevision>, String> {
    let project = &expected.project_id;
    let environment = app.project_for(project)?.environment_id.clone();
    let mut revisions = vec![app
        .workspaces
        .topology_revision(&expected.id)
        .ok_or("conflict: review workspace no longer exists")?];
    revisions.extend(app.projects.project_topology_revision(project));
    for directory in &expected.directories {
        let source = &directory.source_id;
        revisions.extend(
            app.projects
                .source_topology_revision(project, source)
                .or_else(|| {
                    app.projects
                        .environment_source_topology_revision(&environment, source)
                }),
        );
    }
    let moving = || crate::app::projects::MOVED_GIT_SOURCE.to_string();
    revisions.push(
        app.projects
            .project_source_move_revision(project)
            .ok_or_else(moving)?,
    );
    revisions.push(
        app.projects
            .environment_source_move_revision(&environment)
            .ok_or_else(moving)?,
    );
    Ok(revisions)
}

fn checkout_paths(workspace: &Workspace) -> impl Iterator<Item = &Path> {
    std::iter::once(workspace.root.as_path()).chain(
        workspace
            .directories
            .iter()
            .map(|directory| directory.path.as_path()),
    )
}

/// Every path the live check refuses while a writer has reserved it: the
/// root, each checkout and its source, and other checkouts of those sources.
fn sourced_paths(app: &AppState, expected: &Workspace) -> Vec<PathBuf> {
    let sources: Vec<_> = expected
        .directories
        .iter()
        .map(|directory| &directory.source_id)
        .collect();
    let siblings = app
        .workspaces
        .list(Some(&expected.project_id))
        .into_iter()
        .flat_map(|workspace| &workspace.directories)
        .filter(|checkout| sources.contains(&&checkout.source_id))
        .map(|checkout| checkout.path.as_path());
    let source_paths = expected
        .directories
        .iter()
        .map(|directory| directory.source_path.as_path());
    checkout_paths(expected)
        .chain(source_paths)
        .chain(siblings)
        .map(canonical_planned_path)
        .collect()
}

/// The directory keys a source edit reserves: each workspace source and the
/// environment's home.
fn edited_sources(app: &AppState, workspace: &Workspace) -> Result<Vec<String>, String> {
    let project = app.project_for(&workspace.project_id)?;
    let environment_home = app
        .projects
        .environment(&project.environment_id)
        .and_then(|environment| environment.sources.first())
        .map(|source| source.path.as_path());
    Ok(workspace
        .directories
        .iter()
        .map(|directory| directory.source_path.as_path())
        .chain(environment_home)
        .map(source_edit_key)
        .collect())
}

fn source_edit_key(path: &Path) -> String {
    external_worktree_id(&canonical_planned_path(path))
}

fn source_edit_row(key: &str) -> PendingRow {
    PendingRow::on_directory(key.to_owned(), String::new(), PendingState::Updating)
}
