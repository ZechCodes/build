//! Filesystem preparation, timed record validation, service, and memory publication.
use super::path_lock::{DestinationLock, RootLock, SourceUse};
use super::{AppState, FileScope, MOVED_SOURCE};
use crate::api::ApiError;
use crate::app::git::deferred::DeferredGitWork;
use crate::app::{DeferredGit, DeferredWork, TermScope, VerbReply};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

type Work<T> = Box<dyn FnOnce() -> T + Send>;
type Apply<T> = Box<dyn FnOnce(&mut AppState, T) -> Result<VerbReply, ApiError> + Send>;

struct FileJob<T> {
    paths: Vec<PathBuf>,
    work: Mutex<Option<Work<T>>>,
    result: Mutex<Option<T>>,
    apply: Mutex<Option<Apply<T>>>,
}

impl<T: Send + 'static> DeferredGitWork for FileJob<T> {
    fn filesystem_paths(&self) -> Option<Vec<&Path>> {
        Some(self.paths.iter().map(PathBuf::as_path).collect())
    }

    fn run(&self, _params: &Value) -> Result<Value, String> {
        let work = self.work.lock().unwrap().take().expect("one file service");
        *self.result.lock().unwrap() = Some(work());
        Ok(Value::Null)
    }

    fn invalidate(&self, _app: &mut AppState) {}

    fn settle(&self, app: &mut AppState, _answer: Value) -> Result<crate::app::VerbReply, String> {
        let result = self.result.lock().unwrap().take().expect("file result");
        let apply = self
            .apply
            .lock()
            .unwrap()
            .take()
            .expect("one file publication");
        apply(app, result).map_err(encode_error)
    }
}

pub(super) fn encode_error(error: ApiError) -> String {
    super::errors::encode(error)
}

impl AppState {
    /// A file stage: `apply` answers, or returns the verb's next stage.
    pub(super) fn defer_file<T: Send + 'static, R: Into<VerbReply>>(
        &mut self,
        paths: Vec<PathBuf>,
        work: impl FnOnce() -> T + Send + 'static,
        apply: impl FnOnce(&mut AppState, T) -> Result<R, ApiError> + Send + 'static,
    ) -> VerbReply {
        let apply: Apply<T> = Box::new(move |app, result| apply(app, result).map(Into::into));
        VerbReply::deferred(DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(FileJob {
                paths,
                work: Mutex::new(Some(Box::new(work))),
                result: Mutex::new(None),
                apply: Mutex::new(Some(apply)),
            }),
            params: Value::Null,
            invalidates: false,
            registry_change: false,
            #[cfg(test)]
            gate: None,
        })))
    }
}

/// Stable ids and their recorded path; canonicalization belongs to preparation.
#[derive(Clone)]
pub(super) struct FileTarget {
    pub(super) scope: Option<FileScope>,
    pub(super) recorded_root: PathBuf,
    pub(super) destination: Option<String>,
}

impl FileTarget {
    pub(super) fn capture(app: &AppState, scope: FileScope) -> Result<Self, ApiError> {
        scope.guard_archived_mutation(app)?;
        let recorded_root = scope.recorded_root(app).map_err(ApiError::classify)?;
        Ok(Self {
            scope: Some(scope),
            recorded_root,
            destination: None,
        })
    }

    pub(super) fn host(parent: PathBuf) -> Self {
        Self {
            scope: None,
            recorded_root: parent,
            destination: None,
        }
    }

    pub(super) fn prepare(&self) -> Result<PreparedFile, ApiError> {
        let deadline = Instant::now() + Duration::from_secs(5);
        let root = std::fs::canonicalize(&self.recorded_root).map_err(|error| {
            ApiError::invalid_params(format!("cannot resolve scope root: {error}"))
        })?;
        let root_lock = RootLock::acquire(&root, deadline)?;
        let destination = self
            .destination
            .as_ref()
            .map(|relative| DestinationLock::acquire(&root, relative, deadline))
            .transpose()?;
        let held = FileLocks {
            _root: root_lock,
            _destination: destination,
            _source: SourceUse::acquire(&self.recorded_root),
        };
        let current = std::fs::canonicalize(&self.recorded_root).map_err(|error| {
            ApiError::invalid_params(format!("cannot resolve scope root: {error}"))
        })?;
        if current != root {
            return Err(ApiError::conflict(MOVED_SOURCE, None));
        }
        Ok(PreparedFile { root, held })
    }

    pub(super) fn guard_archived_mutation(&self, app: &AppState) -> Result<(), ApiError> {
        match &self.scope {
            Some(scope) => scope.guard_archived_mutation(app),
            None => Ok(()),
        }
    }

    pub(super) fn validate(&self, app: &AppState, root: &Path) -> Result<(), ApiError> {
        self.guard_archived_mutation(app)?;
        if let Some(scope) = &self.scope {
            let current = scope.recorded_root(app).map_err(ApiError::classify)?;
            if current != self.recorded_root {
                return Err(ApiError::conflict(MOVED_SOURCE, None));
            }
        }
        // Roots have already been canonicalized off-lock; reservation membership
        // is an in-memory containment check, without another filesystem probe.
        if app.reclaim_reserved_at(root) {
            return Err(ApiError::busy(crate::reclaim::RESERVED));
        }
        Ok(())
    }
}

pub(super) struct PreparedFile {
    pub(super) root: PathBuf,
    // Keep filesystem serialization and source identity through final publication.
    pub(super) held: FileLocks,
}

pub(super) struct FileLocks {
    _root: RootLock,
    _destination: Option<DestinationLock>,
    _source: SourceUse,
}

/// File replacement within an existing checkout can use a sparse publication.
pub(super) enum FilePublication {
    Checkout,
    Board,
}

/// Disk changes can precede an error response: readback or reopen persistence
/// may fail, or publication may refuse a moved source or a new reservation.
/// Those failures do not roll back bytes already written. Closing the general
/// service-to-publication window belongs to step 6b's acknowledgement and
/// confirmation work.
pub(super) struct FileMutation {
    pub(super) answer: Result<Value, ApiError>,
    pub(super) changed: bool,
}

impl AppState {
    /// The first trip performs path and lock work. The timed apply guard only
    /// checks captured records before handing the service its held source lock.
    pub(super) fn prepare_file<R: Into<VerbReply>>(
        &mut self,
        target: FileTarget,
        apply: impl FnOnce(&mut AppState, FileTarget, Result<PreparedFile, ApiError>) -> Result<R, ApiError>
            + Send
            + 'static,
    ) -> VerbReply {
        let captured = target.clone();
        self.defer_file(
            vec![target.recorded_root.clone()],
            move || captured.prepare(),
            move |app, prepared| apply(app, target, prepared),
        )
    }

    pub(super) fn file_reopen(
        &self,
        target: &FileTarget,
    ) -> Result<Option<crate::workspace::FileReopen>, ApiError> {
        let Some(FileScope::WorkspaceSource { workspace_id, .. }) = &target.scope else {
            return Ok(None);
        };
        self.workspaces
            .prepare_file_reopen(workspace_id)
            .map_err(ApiError::classify)
    }

    pub(super) fn publish_file_mutation(
        &mut self,
        target: &FileTarget,
        root: &Path,
        reopened: Result<Option<crate::workspace::FileReopen>, ApiError>,
        publication: FilePublication,
    ) -> Result<(), ApiError> {
        let Some(scope) = &target.scope else {
            return target.validate(self, root);
        };
        let saved_file = match publication {
            FilePublication::Checkout => target.destination.as_ref().map(|path| root.join(path)),
            FilePublication::Board => None,
        };
        if let Some(file) = &saved_file {
            self.invalidate_saved_file_observations(root, &target.recorded_root, file);
        } else {
            self.invalidate_snapshot_checkout_observations(root);
        }
        let reopened = reopened?;
        target.validate(self, root)?;
        if let Some(reopened) = reopened {
            self.workspaces
                .apply_file_reopen(reopened)
                .map_err(ApiError::classify)?;
        } else if saved_file.as_ref().is_some_and(|file| {
            self.publish_checkout_save(scope, &target.recorded_root, root, file)
        }) {
            return Ok(());
        }
        self.invalidate_file_scope(scope);
        Ok(())
    }

    fn publish_checkout_save(
        &mut self,
        scope: &FileScope,
        recorded_root: &Path,
        root: &Path,
        file: &Path,
    ) -> bool {
        // A legacy run with a published stat loses that board value on save.
        if matches!(scope, FileScope::Legacy(TermScope::Run { run_id })
            if self.board.diff().run_stat(run_id).is_some())
        {
            return false;
        }
        if !self.publish_file_save_snapshot(recorded_root, root, file) {
            return false;
        }
        self.settle_device_lifecycle();
        if let Some(entity) = self.invalidate_legacy_file_cache(scope) {
            self.changes.note_entity(entity);
        }
        self.note_saved_file_observations(file);
        self.watchers.board_moved(self.worktree_roots());
        true
    }
}

impl FileScope {
    /// Resolve from installed records only. Reads retain the legacy resolver;
    /// mutations must not adopt manifests or canonicalize while holding app.
    fn recorded_root(&self, app: &AppState) -> Result<PathBuf, String> {
        match self {
            Self::WorkspaceSource {
                workspace_id,
                source_id,
            } => {
                let workspace = app
                    .workspaces
                    .get(workspace_id)
                    .ok_or_else(|| format!("unknown workspace_id: {workspace_id}"))?;
                workspace
                    .directories
                    .iter()
                    .find(|directory| {
                        directory.source_id == *source_id || directory.id == *source_id
                    })
                    .map(|directory| directory.path.clone())
                    .ok_or_else(|| {
                        format!("unknown source_id {source_id} in workspace {workspace_id}")
                    })
            }
            Self::ProjectSource {
                project_id,
                source_id,
                source_path,
            } => project_source_path(app, project_id, source_id, source_path.as_deref()),
            Self::Legacy(scope) => legacy_root(app, scope),
        }
    }
}

fn project_source_path(
    app: &AppState,
    project_id: &str,
    source_id: &str,
    opened: Option<&str>,
) -> Result<PathBuf, String> {
    let project = app
        .projects
        .get(project_id)
        .ok_or_else(|| format!("unknown project_id: {project_id}"))?;
    let source = project
        .sources
        .iter()
        .find(|source| source.id == source_id)
        .ok_or_else(|| format!("unknown source_id {source_id} in project {project_id}"))?;
    if opened.is_some_and(|opened| opened != source.path.to_string_lossy().as_ref()) {
        return Err(MOVED_SOURCE.into());
    }
    Ok(source.path.clone())
}

fn legacy_root(app: &AppState, scope: &TermScope) -> Result<PathBuf, String> {
    match scope {
        TermScope::Run { run_id } => {
            let run = app.runs.get(run_id).ok_or("unknown run_id")?;
            Ok(app
                .workspaces
                .get(run_id)
                .or_else(|| {
                    app.workspaces
                        .iter()
                        .find(|workspace| workspace.root == run.worktree.path)
                })
                .and_then(|workspace| {
                    workspace
                        .directories
                        .iter()
                        .find(|directory| directory.is_git)
                })
                .map(|directory| directory.path.clone())
                .unwrap_or_else(|| run.worktree.path.clone()))
        }
        TermScope::Primary { project_id } => app
            .projects
            .get(project_id)
            .map(|project| project.repo_path.clone())
            .ok_or_else(|| "unknown project_id".into()),
        TermScope::ExternalWorktree {
            project_id,
            worktree_id,
        } => app
            .board
            .diff()
            .external_scan(project_id)
            .worktrees
            .iter()
            .find(|worktree| worktree.id == *worktree_id)
            .map(|worktree| worktree.path.clone())
            .ok_or_else(|| format!("unknown worktree_id: {worktree_id}")),
        TermScope::ProjectSource(source) => project_source_path(
            app,
            &source.project_id,
            &source.source_id,
            Some(&source.source_path),
        ),
    }
}

impl AppState {
    pub(super) fn file_mutation(
        &mut self,
        target: FileTarget,
        work: impl FnOnce(&Path) -> Result<Value, ApiError> + Send + 'static,
    ) -> VerbReply {
        self.file_mutation_result(target, FilePublication::Board, move |root| {
            let answer = work(root);
            let changed = answer.is_ok();
            FileMutation { answer, changed }
        })
    }

    pub(super) fn file_mutation_result(
        &mut self,
        target: FileTarget,
        publication: FilePublication,
        work: impl FnOnce(&Path) -> FileMutation + Send + 'static,
    ) -> VerbReply {
        self.prepare_file(target, move |app, target, prepared| {
            let prepared = prepared?;
            target.validate(app, &prepared.root)?;
            let reopened = app.file_reopen(&target)?;
            let root = prepared.root.clone();
            Ok(app.defer_file(
                vec![root.clone()],
                move || {
                    #[cfg(test)]
                    super::service_test::service();
                    let change = work(&prepared.root);
                    let reopened = if change.changed {
                        persist_reopen(reopened)
                    } else {
                        Ok(None)
                    };
                    (change, reopened, prepared.held)
                },
                move |app, (change, reopened, _held)| {
                    if change.changed {
                        app.publish_file_mutation(&target, &root, reopened, publication)?;
                    }
                    change.answer
                },
            ))
        })
    }
}

pub(super) fn persist_reopen(
    reopened: Option<crate::workspace::FileReopen>,
) -> Result<Option<crate::workspace::FileReopen>, ApiError> {
    if let Some(reopened) = &reopened {
        reopened.persist().map_err(ApiError::classify)?;
    }
    Ok(reopened)
}
