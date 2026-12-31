//! What a project's agents publish to it: pages the app shows beside Tasks,
//! Changes and Files, and assets with every version kept (#410).
//!
//! A project's library is a folder of its own under the bridge's state, so it
//! outlives the conversation, the workspace and the page that made or showed
//! it. Only deleting the project removes it. Removing a page touches no asset.
//!
//! ```text
//! project-library/<project id>/library.json          the catalog
//!                              assets/<asset id>/v<N>   bytes, never rewritten
//!                              pages/<page id>/v<N>.html, v<N>.json (source files)
//! ```
//!
//! Nothing here reads the app state. Callers check the project under the app
//! mutex, and open files with it released.

mod catalog;
mod files;
pub mod page_source;
#[cfg(test)]
mod tests;
pub mod wire;

use std::fs::{File, Metadata};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use sha2::{Digest, Sha256};
use tokio::sync::broadcast;

use catalog::Catalog;
use files::Files;
use page_source::PageBundle;
use wire::{
    Asset, AssetParams, AssetPiece, AssetVersion, Library, Page, PageDocument, PageSource,
    SourceTask,
};

/// The most one read answers.
pub const ASSET_READ_CHUNK_BYTES: u64 = 1024 * 1024;
/// Bounds the catalog, which is sent whole.
const VERSIONS_MAX: usize = 2_000;
const PAGES_MAX: usize = 12;
const NAME_MAX_CHARS: usize = 120;
const NOTE_MAX_CHARS: usize = 500;
/// A listener further behind than this is told to read again.
const BACKLOG: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum LibraryError {
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Refused(String),
    #[error("{0}")]
    Io(String),
}

impl LibraryError {
    fn io(doing: &str, error: &std::io::Error) -> Self {
        Self::Io(format!("cannot {doing}: {error}"))
    }
}

/// A file to publish, already read and typed.
pub struct NewVersion {
    /// Publish under this asset, or a new one when absent.
    pub asset_id: Option<String>,
    /// Names a new asset, or renames an existing one. A new asset without it
    /// takes the file's name.
    pub name: Option<String>,
    pub file_name: String,
    pub mime: String,
    pub content: Vec<u8>,
    pub agent_id: String,
    pub task: Option<SourceTask>,
    pub note: Option<String>,
    pub created_at: String,
}

/// Which project's library moved, and to what. No project when a listener fell
/// behind: any of them may have.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LibraryChange {
    pub project_id: Option<String>,
    pub revision: u64,
}

pub struct ProjectLibrary {
    files: Files,
    /// One writer at a time. Readers take the catalog as it was committed.
    writing: Mutex<()>,
    changes: broadcast::Sender<LibraryChange>,
}

/// Every library lives in one folder of the bridge's state.
pub fn library_root(state_root: &Path) -> PathBuf {
    state_root.join("project-library")
}

impl ProjectLibrary {
    pub fn new(root: PathBuf) -> Self {
        Self {
            files: Files::new(root),
            writing: Mutex::default(),
            changes: broadcast::channel(BACKLOG).0,
        }
    }

    pub fn changes(&self) -> LibraryChanges {
        LibraryChanges(self.changes.subscribe())
    }

    /// The folder deleting the project removes.
    pub fn project_home(&self, project_id: &str) -> PathBuf {
        self.files.root().join(project_id)
    }

    pub fn read(&self, project_id: &str) -> Result<Library, LibraryError> {
        let catalog = Catalog::load(&self.files, &self.project_home(project_id))?;
        let mut assets = catalog.assets;
        assets.sort_by(|a, b| changed_at(b).cmp(changed_at(a)));
        Ok(Library {
            project_id: project_id.to_owned(),
            revision: catalog.revision,
            pages: catalog.pages,
            assets,
        })
    }

    pub fn page(&self, project_id: &str, page_id: &str) -> Result<PageDocument, LibraryError> {
        let home = self.project_home(project_id);
        // A publish removes the document it replaces, so a reader that lost
        // that race looks once more.
        self.page_once(&home, page_id)
            .or_else(|_| self.page_once(&home, page_id))
    }

    fn page_once(&self, home: &Path, page_id: &str) -> Result<PageDocument, LibraryError> {
        let catalog = Catalog::load(&self.files, home)?;
        let page = catalog.page(page_id).ok_or_else(|| no_page(page_id))?;
        let path = page_path(home, page_id, page.version);
        let html = self
            .files
            .open(&path)
            .and_then(std::io::read_to_string)
            .map_err(|error| LibraryError::io("read the page", &error))?;
        let files = match self.files.open(&path.with_extension("json")) {
            Ok(file) => serde_json::from_reader(file).map_err(|error| {
                LibraryError::Io(format!("cannot read the page sources: {error}"))
            })?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => vec![],
            Err(error) => return Err(LibraryError::io("read the page sources", &error)),
        };
        Ok(PageDocument {
            page_id: page.id.clone(),
            version: page.version,
            html,
            source: Some(page.source.clone()),
            files,
        })
    }

    pub fn asset_piece(&self, params: &AssetParams) -> Result<AssetPiece, LibraryError> {
        let home = self.project_home(&params.project_id);
        let catalog = Catalog::load(&self.files, &home)?;
        let (asset, version) = find_asset_version(&catalog, params)?;
        let length = params
            .length
            .unwrap_or(ASSET_READ_CHUNK_BYTES)
            .min(ASSET_READ_CHUNK_BYTES);
        let path = asset_path(&home, &asset.id, version.version);
        let piece = self
            .files
            .open(&path)
            .and_then(|file| read_range(file, params.offset.min(version.size), length))
            .map_err(|error| LibraryError::io("read the asset", &error))?;
        Ok(AssetPiece {
            asset_id: asset.id.clone(),
            version: version.version,
            size: version.size,
            mime: version.mime.clone(),
            offset: params.offset,
            content_b64: crate::encoding::b64encode(&piece),
        })
    }

    pub(crate) fn asset_version(&self, params: &AssetParams) -> Result<AssetVersion, LibraryError> {
        let catalog = Catalog::load(&self.files, &self.project_home(&params.project_id))?;
        let (_, version) = find_asset_version(&catalog, params)?;
        Ok(version.clone())
    }

    /// Called after the exact version has been found in the current catalog.
    pub(crate) fn open_asset_file(&self, params: &AssetParams) -> std::io::Result<File> {
        let home = self.project_home(&params.project_id);
        self.files
            .open(&asset_path(&home, &params.asset_id, params.version))
    }

    pub(crate) fn asset_catalog_metadata(&self, project_id: &str) -> std::io::Result<Metadata> {
        Catalog::metadata(&self.files, &self.project_home(project_id))
    }

    /// Keep a file as a new asset or the next version of one. Publishing the
    /// bytes that already stand answers the asset unchanged, so a call can be
    /// repeated after a lost reply.
    pub fn publish_asset(&self, project_id: &str, new: NewVersion) -> Result<Asset, LibraryError> {
        let _writing = self.write();
        let home = self.project_home(project_id);
        let mut catalog = Catalog::load(&self.files, &home)?;
        let index = place_for(&mut catalog, &new)?;
        let sha256 = sha256(&new.content);
        let asset = &mut catalog.assets[index];
        let renamed = match &new.name {
            Some(name) if *name.trim() != asset.name => {
                asset.name = checked_line("name", name, NAME_MAX_CHARS)?;
                true
            }
            _ => false,
        };
        if asset.versions.last().is_some_and(|it| it.sha256 == sha256) {
            let asset = asset.clone();
            if renamed {
                self.commit(project_id, &home, &mut catalog)?;
            }
            return Ok(asset);
        }
        let note = new
            .note
            .map(|note| checked_line("note", &note, NOTE_MAX_CHARS))
            .transpose()?;
        let version = asset.versions.last().map_or(1, |it| it.version + 1);
        self.save(&asset_path(&home, &asset.id, version), &new.content)?;
        asset.versions.push(AssetVersion {
            version,
            file_name: new.file_name,
            mime: new.mime,
            size: new.content.len() as u64,
            sha256,
            created_at: new.created_at,
            agent_id: new.agent_id,
            task: new.task,
            note,
        });
        let asset = asset.clone();
        self.commit(project_id, &home, &mut catalog)?;
        Ok(asset)
    }

    /// Put a page in place of the one with its id, or beside the others.
    pub fn publish_page(
        &self,
        project_id: &str,
        bundle: PageBundle,
        source: PageSource,
        updated_at: String,
    ) -> Result<Page, LibraryError> {
        let _writing = self.write();
        let home = self.project_home(project_id);
        let mut catalog = Catalog::load(&self.files, &home)?;
        self.put_page(project_id, &mut catalog, bundle, source, updated_at)
    }

    /// Install Build's own copy of a page, or bring it up to date. An agent's
    /// page under that id, and a page someone removed, are left alone.
    pub fn install_page(
        &self,
        project_id: &str,
        bundle: PageBundle,
        updated_at: String,
    ) -> Result<(), LibraryError> {
        let _writing = self.write();
        let mut catalog = Catalog::load(&self.files, &self.project_home(project_id))?;
        let source = PageSource::Build {
            sha256: sha256(bundle.html.as_bytes()),
        };
        let wanted = match catalog.page(&bundle.id) {
            Some(page) => matches!(page.source, PageSource::Build { .. }) && page.source != source,
            None => !catalog.removed_pages.contains(&bundle.id),
        };
        if wanted {
            self.put_page(project_id, &mut catalog, bundle, source, updated_at)?;
        }
        Ok(())
    }

    fn put_page(
        &self,
        project_id: &str,
        catalog: &mut Catalog,
        bundle: PageBundle,
        source: PageSource,
        updated_at: String,
    ) -> Result<Page, LibraryError> {
        let home = self.project_home(project_id);
        let standing = catalog.pages.iter().position(|page| page.id == bundle.id);
        if standing.is_none() && catalog.pages.len() >= PAGES_MAX {
            return Err(LibraryError::Refused(format!(
                "a project holds at most {PAGES_MAX} pages; remove one first"
            )));
        }
        let replaced = standing.map(|index| catalog.pages[index].version);
        let page = Page {
            id: bundle.id,
            title: bundle.title,
            icon: bundle.icon,
            api: bundle.api,
            version: catalog.next_revision(),
            updated_at,
            source,
        };
        let path = page_path(&home, &page.id, page.version);
        let sources = serde_json::to_vec(&bundle.files)
            .map_err(|error| LibraryError::Io(format!("cannot save the page sources: {error}")))?;
        self.save(&path.with_extension("json"), &sources)?;
        self.save(&path, bundle.html.as_bytes())?;
        match standing {
            Some(index) => catalog.pages[index] = page.clone(),
            None => catalog.pages.push(page.clone()),
        }
        catalog.removed_pages.retain(|id| *id != page.id);
        self.commit(project_id, &home, catalog)?;
        if let Some(version) = replaced {
            self.discard_page(&page_path(&home, &page.id, version));
        }
        Ok(page)
    }

    /// Take a page away. Every asset stays.
    pub fn remove_page(&self, project_id: &str, page_id: &str) -> Result<(), LibraryError> {
        let _writing = self.write();
        let home = self.project_home(project_id);
        let mut catalog = Catalog::load(&self.files, &home)?;
        let index = catalog
            .pages
            .iter()
            .position(|page| page.id == page_id)
            .ok_or_else(|| no_page(page_id))?;
        let page = catalog.pages.remove(index);
        catalog.removed_pages.push(page.id.clone());
        self.commit(project_id, &home, &mut catalog)?;
        self.discard_page(&page_path(&home, &page.id, page.version));
        Ok(())
    }

    fn discard_page(&self, path: &Path) {
        let _ = self.files.remove(path);
        let _ = self.files.remove(&path.with_extension("json"));
    }

    fn commit(
        &self,
        project_id: &str,
        home: &Path,
        catalog: &mut Catalog,
    ) -> Result<(), LibraryError> {
        catalog.commit(&self.files, home)?;
        // Nobody listening is not a failure.
        let _ = self.changes.send(LibraryChange {
            project_id: Some(project_id.to_owned()),
            revision: catalog.revision,
        });
        Ok(())
    }

    fn save(&self, path: &Path, bytes: &[u8]) -> Result<(), LibraryError> {
        self.files
            .save(path, bytes)
            .map_err(|error| LibraryError::io("write the library", &error))
    }

    fn write(&self) -> MutexGuard<'_, ()> {
        self.writing.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Each committed change from when it was asked for.
pub struct LibraryChanges(broadcast::Receiver<LibraryChange>);

impl LibraryChanges {
    /// The next change, or `None` once the library is gone.
    pub async fn next(&mut self) -> Option<LibraryChange> {
        match self.0.recv().await {
            Ok(change) => Some(change),
            Err(broadcast::error::RecvError::Lagged(_)) => Some(LibraryChange {
                project_id: None,
                revision: 0,
            }),
            Err(broadcast::error::RecvError::Closed) => None,
        }
    }
}

/// Where a version goes: the asset the call named, or a new one at the end.
/// A new asset may not take a name in use, which is how a publish that forgot
/// the asset's id is caught.
fn place_for(catalog: &mut Catalog, new: &NewVersion) -> Result<usize, LibraryError> {
    if catalog.versions() >= VERSIONS_MAX {
        return Err(LibraryError::Refused(format!(
            "this project's library is full: it holds {VERSIONS_MAX} asset versions"
        )));
    }
    if let Some(id) = &new.asset_id {
        return catalog
            .assets
            .iter()
            .position(|asset| asset.id == *id)
            .ok_or_else(|| no_asset(id));
    }
    let name = new.name.as_deref().unwrap_or(&new.file_name);
    let name = checked_line("name", name, NAME_MAX_CHARS)?;
    if let Some(index) = catalog.assets.iter().position(|asset| asset.name == name) {
        let asset = &catalog.assets[index];
        let same = asset
            .versions
            .last()
            .is_some_and(|it| it.sha256 == sha256(&new.content));
        return if same {
            Ok(index)
        } else {
            Err(LibraryError::Refused(format!(
                "this project already has an asset named {name:?}. Pass asset_id {:?} to publish its next version, or choose another name",
                asset.id
            )))
        };
    }
    catalog.assets.push(Asset {
        id: format!("asset-{}", uuid::Uuid::new_v4().simple()),
        name,
        versions: Vec::new(),
    });
    Ok(catalog.assets.len() - 1)
}

fn checked_line(field: &str, text: &str, max: usize) -> Result<String, LibraryError> {
    let text = text.trim();
    if text.is_empty() || text.chars().count() > max || text.chars().any(char::is_control) {
        return Err(LibraryError::Refused(format!(
            "{field} must be one line of 1 to {max} characters"
        )));
    }
    Ok(text.to_owned())
}

fn changed_at(asset: &Asset) -> &str {
    asset
        .versions
        .last()
        .map_or("", |version| version.created_at.as_str())
}

fn find_asset_version<'a>(
    catalog: &'a Catalog,
    params: &AssetParams,
) -> Result<(&'a Asset, &'a AssetVersion), LibraryError> {
    let asset = catalog
        .asset(&params.asset_id)
        .ok_or_else(|| no_asset(&params.asset_id))?;
    let version = asset
        .versions
        .iter()
        .find(|it| it.version == params.version)
        .ok_or_else(|| {
            LibraryError::NotFound(format!(
                "unknown version {} of {}",
                params.version, asset.name
            ))
        })?;
    Ok((asset, version))
}

fn asset_path(home: &Path, asset_id: &str, version: u64) -> PathBuf {
    home.join("assets")
        .join(asset_id)
        .join(format!("v{version}"))
}

fn page_path(home: &Path, page_id: &str, version: u64) -> PathBuf {
    home.join("pages")
        .join(page_id)
        .join(format!("v{version}.html"))
}

fn read_range(mut file: std::fs::File, offset: u64, length: u64) -> std::io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(offset))?;
    let mut piece = Vec::new();
    file.take(length).read_to_end(&mut piece)?;
    Ok(piece)
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// `unknown …` is the sentence `ApiError::classify` reads as `not_found`, for
/// the answers that cross the deferred boundary as text alone.
fn no_page(id: &str) -> LibraryError {
    LibraryError::NotFound(format!("unknown page in this project: {id}"))
}

fn no_asset(id: &str) -> LibraryError {
    LibraryError::NotFound(format!("unknown asset in this project: {id}"))
}
