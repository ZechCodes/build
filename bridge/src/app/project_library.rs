//! The application adapter for a project's pages and assets (#410): who may
//! publish, to which project and for which task is settled here, and every
//! file is opened once the app mutex is released.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Serialize;
use serde_json::{json, Value};

use super::conversations::{sanitize_attachment_name, served_mime, MIME_SNIFF_BYTES};
use super::project_details::{off_lock, to_value};
use super::tracker::open_agent_file;
use super::{AppState, DeferredWork, VerbReply};
use crate::api::ApiError;
use crate::mcp::BridgeAction;
use crate::project_library::page_source::{self, PageBundle};
use crate::project_library::wire::{
    Asset, AssetParams, AssetVersion, PageLocation, PageParams, PageSource, SourceTask,
};
use crate::project_library::{LibraryError, NewVersion, ProjectLibrary};
use crate::store::now_rfc3339;

type LibraryWork = Box<dyn FnOnce() -> Result<Value, String> + Send>;

impl From<LibraryError> for ApiError {
    fn from(error: LibraryError) -> Self {
        match error {
            LibraryError::NotFound(message) => ApiError::not_found(message),
            LibraryError::Refused(message) => ApiError::invalid_params(message),
            LibraryError::Io(message) => ApiError::unavailable(message),
        }
    }
}

/// The reply body of `project.library`.
pub(in crate::app) fn library_answer(
    library: &ProjectLibrary,
    project_id: &str,
) -> Result<Value, ApiError> {
    to_value(library.read(project_id)?)
}

/// The reply body of `project.page`.
pub(in crate::app) fn page_answer(
    library: &ProjectLibrary,
    params: &PageParams,
) -> Result<Value, ApiError> {
    to_value(library.page(&params.project_id, &params.page_id)?)
}

/// The reply body of `project.asset_read`.
pub(in crate::app) fn asset_answer(
    library: &ProjectLibrary,
    params: &AssetParams,
) -> Result<Value, ApiError> {
    to_value(library.asset_piece(params)?)
}

impl AppState {
    pub(crate) fn defer_project_library(
        &mut self,
        project_id: String,
    ) -> Result<VerbReply, ApiError> {
        self.require_project(&project_id)?;
        let library = self.project_library.clone();
        Ok(off_lock(move || library_answer(&library, &project_id)))
    }

    pub(crate) fn defer_project_page(&mut self, params: PageParams) -> Result<VerbReply, ApiError> {
        self.require_project(&params.project_id)?;
        let library = self.project_library.clone();
        Ok(off_lock(move || page_answer(&library, &params)))
    }

    pub(crate) fn defer_project_asset(
        &mut self,
        params: AssetParams,
    ) -> Result<VerbReply, ApiError> {
        self.require_project(&params.project_id)?;
        let library = self.project_library.clone();
        Ok(off_lock(move || asset_answer(&library, &params)))
    }

    /// The library tools; `None` for any other tool.
    pub(in crate::app) fn library_tool_action(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        action: &BridgeAction,
    ) -> Option<Result<VerbReply, String>> {
        if !matches!(
            action,
            BridgeAction::PublishAsset { .. }
                | BridgeAction::PublishPage { .. }
                | BridgeAction::ListProjectLibrary
                | BridgeAction::RemovePage { .. }
        ) {
            return None;
        }
        let work = self.library_work(entity_id, agent_id, action.clone());
        Some(work.map(|work| VerbReply::deferred(DeferredWork::External(work))))
    }

    fn library_work(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        action: BridgeAction,
    ) -> Result<LibraryWork, String> {
        let project_id = self
            .projects
            .project_id_of(entity_id)
            .map(str::to_owned)
            .ok_or("this session belongs to no project")?;
        let library = self.project_library.clone();
        let agent_id = agent_id.to_owned();
        Ok(match action {
            BridgeAction::PublishAsset {
                path,
                asset_id,
                name,
                task_id,
                note,
            } => {
                let task = task_id
                    .map(|id| self.source_task(&project_id, &id))
                    .transpose()?;
                Box::new(move || {
                    let content = read_library_file(&path)?;
                    let head = &content[..content.len().min(MIME_SNIFF_BYTES)];
                    let new = NewVersion {
                        asset_id,
                        name,
                        file_name: sanitize_attachment_name(&path),
                        mime: served_mime(Path::new(&path), head).to_owned(),
                        content,
                        agent_id,
                        task,
                        note,
                        created_at: now_rfc3339(),
                    };
                    publish_asset(&library, &project_id, new)
                })
            }
            BridgeAction::PublishPage { path } => {
                let roots = self.page_roots(&project_id);
                let workspace = self
                    .workspace_snapshot_for_conversation(entity_id, Some(&project_id))
                    .map(|w| w.id.clone());
                Box::new(move || {
                    let folder = Path::new(&path);
                    let bundle = read_bundle(folder)?;
                    let location = locate_page(roots, folder, workspace.as_deref());
                    let page = library
                        .publish_page(
                            &project_id,
                            bundle,
                            PageSource::Agent { agent_id, location },
                            now_rfc3339(),
                        )
                        .map_err(|error| error.to_string())?;
                    Ok(json!({ "page": page }))
                })
            }
            BridgeAction::RemovePage { page_id } => Box::new(move || {
                library
                    .remove_page(&project_id, &page_id)
                    .map_err(|error| error.to_string())?;
                Ok(json!({ "removed": page_id }))
            }),
            _ => Box::new(move || {
                library_answer(&library, &project_id).map_err(|error| error.message().to_owned())
            }),
        })
    }

    /// Snapshot only sources that Files can reach in the publishing project.
    /// The page manifest does not get to choose a project or a checkout.
    fn page_roots(&self, project_id: &str) -> Vec<(PathBuf, PageLocation)> {
        let Some(project) = self.projects.get(project_id) else {
            return vec![];
        };
        let mut roots = Vec::new();
        for workspace in self
            .workspaces
            .iter()
            .filter(|w| w.project_id == project_id)
        {
            for directory in &workspace.directories {
                let source = project.sources.iter().find(|s| s.id == directory.source_id);
                roots.push((
                    self.cached_snapshot_root(&directory.path),
                    PageLocation {
                        workspace_id: Some(workspace.id.clone()),
                        source_id: Some(directory.source_id.clone()),
                        source_path: source.map(|s| s.path.display().to_string()),
                        folder: None,
                    },
                ));
            }
        }
        for source in &project.sources {
            roots.push((
                source.path.clone(),
                PageLocation {
                    source_id: Some(source.id.clone()),
                    source_path: Some(source.path.display().to_string()),
                    ..PageLocation::default()
                },
            ));
        }
        roots
    }

    /// The task a file was made for, only when it is the project's own.
    fn source_task(&mut self, project_id: &str, task_id: &str) -> Result<SourceTask, String> {
        let (owner, task) = self.tracker_task(task_id)?;
        if owner != project_id {
            return Err(format!("unknown task_id: {task_id}"));
        }
        Ok(SourceTask {
            id: task.id,
            number: task.number,
            title: task.title,
        })
    }
}

/// Prefer the innermost checkout if one root contains another. A page
/// published from a temporary folder edits the publisher's first source,
/// with no live code directory. View code has its published copy.
fn locate_page(
    roots: Vec<(PathBuf, PageLocation)>,
    folder: &Path,
    workspace: Option<&str>,
) -> PageLocation {
    let fallback = roots
        .iter()
        .find(|(_, location)| location.workspace_id.as_deref() == workspace)
        .map(|(_, location)| location.clone())
        .unwrap_or_default();
    let Ok(folder) = folder.canonicalize() else {
        return fallback;
    };
    roots
        .into_iter()
        .filter_map(|(root, mut location)| {
            // A configured project source may be a link. Match its physical
            // folder as Files does, retaining the configured path for saves.
            let root = if location.workspace_id.is_none() {
                root.canonicalize().ok()?
            } else {
                root
            };
            let relative = folder.strip_prefix(&root).ok()?;
            location.folder = Some(relative.to_str()?.to_owned());
            Some((root.components().count(), location))
        })
        .max_by_key(|(depth, _)| *depth)
        .map(|(_, location)| location)
        .unwrap_or(fallback)
}

/// What an agent reads back: the asset, and which version its file became.
#[derive(Serialize)]
struct Published<'a> {
    asset_id: &'a str,
    name: &'a str,
    version: Option<&'a AssetVersion>,
}

fn publish_asset(
    library: &Arc<ProjectLibrary>,
    project_id: &str,
    new: NewVersion,
) -> Result<Value, String> {
    let asset: Asset = library
        .publish_asset(project_id, new)
        .map_err(|error| error.to_string())?;
    // The file is kept whatever becomes of the page that shows it.
    if let Err(error) = install_assets_page(library, project_id) {
        eprintln!("project library: the Assets page was not installed: {error}");
    }
    serde_json::to_value(Published {
        asset_id: &asset.id,
        name: &asset.name,
        version: asset.versions.last(),
    })
    .map_err(|error| error.to_string())
}

/// A project gets the Assets page with its first asset, and this Build's copy
/// of it with the next one after an update.
fn install_assets_page(library: &ProjectLibrary, project_id: &str) -> Result<(), String> {
    let bundle = crate::page_kit::assets_page()?;
    library
        .install_page(project_id, bundle, now_rfc3339())
        .map_err(|error| error.to_string())
}

/// The separate project page and asset API still requires a bounded in-memory body.
fn read_library_file(path: &str) -> Result<Vec<u8>, String> {
    use std::io::Read;
    const LIBRARY_MAX_BYTES: u64 = 50 * 1_048_576;
    let (file, size) = open_agent_file(path)?;
    let over_limit = || "Build cannot attach a file larger than 50 MB.".to_string();
    if size > LIBRARY_MAX_BYTES {
        return Err(over_limit());
    }
    let mut content = Vec::new();
    file.take(LIBRARY_MAX_BYTES + 1)
        .read_to_end(&mut content)
        .map_err(|_| format!("Build cannot attach {path}: it cannot be read."))?;
    if content.len() as u64 > LIBRARY_MAX_BYTES {
        return Err(over_limit());
    }
    if content.is_empty() {
        return Err(format!("Build cannot attach {path}: it is empty."));
    }
    Ok(content)
}

/// The page in an agent's folder. Each file is opened once, following no link.
fn read_bundle(folder: &Path) -> Result<PageBundle, String> {
    page_source::bundle(&mut |file| read_library_file(&folder.join(file).to_string_lossy()))
        .map_err(|error| error.to_string())
}
