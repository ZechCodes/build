//! Prepare owned byte readers from the same committed scopes as JSON reads.

use std::{
    fs::{File, Metadata},
    io::{self, Read},
    path::{Path, PathBuf},
};

use serde::Deserialize;
use serde_json::Value;

use super::{
    conversations::{attachment_types, AttachmentHomes},
    fs::{file_version, FileScope, MOVED_SOURCE},
    observation_reads::{
        mixed::MixedFence, scopes::ScopeReadFence, ObservationContext, ObservationService,
    },
};
use crate::{api::ApiError, store::ReadPool};

#[derive(Deserialize)]
pub(crate) struct AssetLocator {
    pub(crate) kind: AssetKind,
    #[serde(flatten)]
    params: Value,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AssetKind {
    File,
    ThreadAttachment,
    TaskAttachment,
}

impl AssetKind {
    fn method(self) -> &'static str {
        match self {
            Self::File => "fs.read",
            Self::ThreadAttachment => "thread.attachment",
            Self::TaskAttachment => "tasks.attachment",
        }
    }
}

enum AssetFence {
    Scope(ScopeReadFence),
    Attachment(MixedFence),
}

pub(in crate::app) enum AssetSource {
    File(PathBuf),
    Thread(AttachmentHomes),
    Task(PathBuf),
}

pub(crate) struct AssetReader {
    file: File,
    named_path: PathBuf,
    metadata: Metadata,
    service: ObservationService,
    fence: AssetFence,
    mime: &'static str,
}

impl ObservationService {
    pub(crate) fn open_asset(
        &self,
        pool: Option<&ReadPool>,
        locator: AssetLocator,
    ) -> Result<AssetReader, ApiError> {
        let _admission = self
            .admission
            .as_ref()
            .map(|gate| {
                gate.try_enter_read()
                    .ok_or_else(|| ApiError::busy("bridge update"))
            })
            .transpose()?;
        let context = self.asset_context()?;
        let method = locator.kind.method();
        let params = crate::api::v1::normalize_read_params(method, &locator.params)?;
        let path = super::require_str(&params, "path").map_err(ApiError::invalid_params)?;
        let (source, fence) = prepare(&context, pool, locator.kind, &params, &path)?;
        let mut reader = AssetReader::open(source, &path, self.clone(), fence)?;
        reader.mime = reader.read_mime()?;
        reader.check().map_err(|_| changed())?;
        Ok(reader)
    }

    fn asset_context(&self) -> Result<std::sync::Arc<ObservationContext>, ApiError> {
        let context = self.context()?;
        if context.deleting_project() {
            return Err(ApiError::unavailable("project deletion in progress"));
        }
        Ok(context)
    }
}

fn prepare(
    context: &ObservationContext,
    pool: Option<&ReadPool>,
    kind: AssetKind,
    params: &Value,
    path: &str,
) -> Result<(AssetSource, AssetFence), ApiError> {
    if matches!(kind, AssetKind::File) {
        let scope = FileScope::parse(params).map_err(ApiError::invalid_params)?;
        let mut fence = ScopeReadFence::new(MOVED_SOURCE);
        let (root, _, _) = context
            .scopes
            .file_root(&scope, &mut fence)
            .map_err(ApiError::classify)?;
        return Ok((AssetSource::File(root), AssetFence::Scope(fence)));
    }
    let pool = pool.ok_or_else(|| ApiError::unavailable("attachment store unavailable"))?;
    let _class = pool
        .try_acquire_class(crate::store::ReadClass::AssetOwnership)
        .ok_or_else(|| ApiError::busy("attachment store busy"))?;
    let mut connection = pool
        .try_acquire()
        .ok_or_else(|| ApiError::busy("attachment store busy"))?;
    let (source, fence) = connection
        .read(|transaction| {
            context
                .mixed
                .asset_attachment(kind, params, path, transaction)
        })
        .map_err(|_| ApiError::unavailable("attachment store unavailable"))??;
    Ok((source, AssetFence::Attachment(fence)))
}

impl AssetSource {
    fn resolve(self, path: &str) -> Result<(PathBuf, PathBuf, PathBuf), ApiError> {
        match self {
            Self::File(root) => {
                let canonical = root.canonicalize().map_err(|_| missing())?;
                let target =
                    crate::fs_scope::fenced_scope_path(&canonical, path).map_err(|_| missing())?;
                Ok((
                    canonical,
                    target.canonicalize().map_err(|_| missing())?,
                    root.join(path),
                ))
            }
            Self::Thread(homes) => {
                let (root, name, target) =
                    super::conversations::resolve_attachment_in_home(homes, path)
                        .map_err(|_| missing())?;
                Ok((root, target, name))
            }
            Self::Task(home) => {
                let (root, name, target) =
                    super::tracker::attachments::resolve_task_attachment_in_home(&home, path)
                        .map_err(|_| missing())?;
                Ok((root, target, name))
            }
        }
    }
}

impl AssetReader {
    fn open(
        source: AssetSource,
        path: &str,
        service: ObservationService,
        fence: AssetFence,
    ) -> Result<Self, ApiError> {
        let (root, target, named_path) = source.resolve(path)?;
        let relative = target.strip_prefix(&root).map_err(|_| missing())?;
        if !named_path
            .symlink_metadata()
            .map_err(|_| missing())?
            .is_file()
            || relative.iter().any(|name| {
                name.to_str()
                    .is_some_and(crate::scoped_upload::is_staging_name)
            })
        {
            return Err(missing());
        }
        let file = open_regular(&root, relative).map_err(|_| missing())?;
        let metadata = file.metadata().map_err(|_| missing())?;
        if !metadata.is_file() {
            return Err(missing());
        }
        let reader = Self {
            file,
            named_path,
            metadata,
            service,
            fence,
            mime: "application/octet-stream",
        };
        reader.check().map_err(|_| changed())?;
        Ok(reader)
    }

    pub(crate) fn size(&self) -> u64 {
        self.metadata.len()
    }

    pub(crate) fn etag(&self) -> String {
        let version = file_version(&self.metadata);
        format!(
            "\"{}\"",
            crate::scoped_file::revision_hex(version.as_bytes())
        )
    }

    pub(crate) fn mime(&self) -> &'static str {
        self.mime
    }

    fn read_mime(&mut self) -> Result<&'static str, ApiError> {
        let head = self
            .read_at(
                0,
                self.size().min(attachment_types::MIME_SNIFF_BYTES as u64) as usize,
            )
            .map_err(|_| changed())?;
        let mime = attachment_types::served_mime(&self.named_path, &head);
        // Only signature-checked passive media is typed for inline use.
        Ok(match mime.split_once('/') {
            Some(("audio" | "video" | "image", _)) if mime != "image/svg+xml" => mime,
            _ => "application/octet-stream",
        })
    }

    pub(crate) fn read_at(&mut self, offset: u64, length: usize) -> io::Result<Vec<u8>> {
        use std::io::{Seek, SeekFrom};
        self.check()?;
        self.file.seek(SeekFrom::Start(offset))?;
        let mut bytes = vec![0; length];
        self.file.read_exact(&mut bytes)?;
        self.check()?;
        Ok(bytes)
    }

    pub(crate) fn check(&self) -> io::Result<()> {
        let context = self
            .service
            .asset_context()
            .map_err(|_| io::Error::other("asset scope unavailable"))?;
        match &self.fence {
            AssetFence::Scope(fence) => context.scopes.validate(fence),
            AssetFence::Attachment(fence) => context.mixed.validate(fence),
        }
        .map_err(|_| io::Error::other("asset scope changed"))?;
        let opened = self.file.metadata()?;
        let named = self.named_path.symlink_metadata()?;
        if same_version(&self.metadata, &opened) && same_version(&self.metadata, &named) {
            return Ok(());
        }
        Err(io::Error::other("asset changed while reading"))
    }
}

fn missing() -> ApiError {
    ApiError::not_found("asset not found")
}

fn changed() -> ApiError {
    ApiError::conflict("asset changed", None)
}

#[cfg(unix)]
fn same_version(before: &Metadata, after: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    after.is_file()
        && (
            before.dev(),
            before.ino(),
            before.len(),
            before.mtime(),
            before.mtime_nsec(),
            before.ctime(),
            before.ctime_nsec(),
        ) == (
            after.dev(),
            after.ino(),
            after.len(),
            after.mtime(),
            after.mtime_nsec(),
            after.ctime(),
            after.ctime_nsec(),
        )
}

#[cfg(not(unix))]
fn same_version(before: &Metadata, after: &Metadata) -> bool {
    after.is_file() && file_version(before) == file_version(after)
}

#[cfg(unix)]
fn open_regular(root: &Path, relative: &Path) -> io::Result<File> {
    use rustix::fs::{open, openat, Mode, OFlags};
    use std::path::Component;

    // Each directory descriptor is used for lookup. Traversing an ancestor
    // requires search permission even when the caller cannot list its entries.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let search = OFlags::PATH;
    #[cfg(target_vendor = "apple")]
    let search = OFlags::from_bits_retain(libc::O_SEARCH as u32);
    #[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
    let search = OFlags::RDONLY;
    let directory_flags = search | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut parent = open("/", directory_flags, Mode::empty())?;
    let names = root.join(relative);
    let mut components = Path::new(&names).components();
    if components.next() != Some(Component::RootDir) {
        return Err(io::Error::other("invalid asset root"));
    }
    let Some(Component::Normal(leaf)) = components.next_back() else {
        return Err(io::Error::other("asset must name a file"));
    };
    for component in components {
        let Component::Normal(name) = component else {
            return Err(io::Error::other("invalid asset path"));
        };
        parent = openat(&parent, name, directory_flags, Mode::empty())?;
    }
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
    Ok(openat(&parent, leaf, flags, Mode::empty())?.into())
}

#[cfg(not(unix))]
fn open_regular(_root: &Path, _relative: &Path) -> io::Result<File> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "fenced file open unavailable",
    ))
}
