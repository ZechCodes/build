//! New entries published relative to a fenced, no-follow directory descriptor.

use crate::api::ApiError;
use crate::staging_ledger::{remove_staged, Marker, Outcome, StagingLedger};
use std::ffi::{CStr, CString};
use std::fs::{File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

mod space;
pub(crate) use space::check_space;
pub(crate) const MAX_UPLOAD_BYTES: u64 = 1 << 30;

pub(crate) fn is_staging_name(name: &str) -> bool {
    CString::new(name).is_ok_and(|name| staging_id(&name).is_some())
}

pub(crate) struct Destination {
    directory: File,
    /// Where `directory` was opened, for the upload's ownership marker.
    location: PathBuf,
    name: CString,
    path: String,
}

impl Destination {
    pub(crate) fn open(root: &Path, parent: &str, name: &str) -> Result<Self, ApiError> {
        let name = plain_component(name)?;
        if staging_id(&name).is_some() {
            return Err(ApiError::invalid_params(
                "name is reserved for upload staging",
            ));
        }
        let directory = open_parent(root, parent)?;
        let path = if parent.is_empty() {
            name.to_string_lossy().into_owned()
        } else {
            format!("{parent}/{}", name.to_string_lossy())
        };
        Ok(Self {
            directory,
            location: if parent.is_empty() {
                root.to_path_buf()
            } else {
                root.join(parent)
            },
            name,
            path,
        })
    }

    pub(crate) fn path(&self) -> &str {
        &self.path
    }

    pub(crate) fn create_directory(&self) -> Result<(), ApiError> {
        // SAFETY: the directory is owned and the plain relative name is a live C string.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let result =
            unsafe { libc::mkdirat(self.directory.as_raw_fd(), self.name.as_ptr(), 0o755) };
        if result < 0 {
            return Err(entry_error("cannot create directory"));
        }
        self.directory
            .sync_all()
            .map_err(|error| ApiError::internal(format!("cannot sync directory: {error}")))
    }

    /// Publish one empty regular file; an entry already at the name, of any
    /// kind, is refused rather than truncated or followed.
    pub(crate) fn create_file(&self) -> Result<(), ApiError> {
        // SAFETY: the directory is owned and the plain relative name is a live C string.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let fd = unsafe {
            libc::openat(
                self.directory.as_raw_fd(),
                self.name.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC | libc::O_NOFOLLOW,
                0o644,
            )
        };
        if fd < 0 {
            return Err(entry_error("cannot create file"));
        }
        // SAFETY: openat returned a new owned descriptor.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let file = unsafe { File::from_raw_fd(fd) };
        file.sync_all()
            .map_err(|error| ApiError::internal(format!("cannot sync file: {error}")))?;
        self.directory
            .sync_all()
            .map_err(|error| ApiError::internal(format!("cannot sync directory: {error}")))
    }

    fn check_target(&self, replace: bool) -> Result<(), ApiError> {
        use rustix::fs::{statat, AtFlags, FileType};
        let metadata = match statat(
            &self.directory,
            self.name.as_c_str(),
            AtFlags::SYMLINK_NOFOLLOW,
        ) {
            Ok(stat) => stat,
            Err(rustix::io::Errno::NOENT) => return Ok(()),
            Err(error) => {
                return Err(ApiError::internal(format!(
                    "cannot inspect destination: {error}"
                )))
            }
        };
        crate::fs_scope::refuse_git_alias(&self.directory, &metadata)
            .map_err(ApiError::invalid_params)?;
        if !replace {
            return Err(ApiError::already_exists(format!(
                "{} already exists",
                self.path
            )));
        }
        if FileType::from_raw_mode(metadata.st_mode) != FileType::RegularFile {
            return Err(ApiError::invalid_params(
                "replacement must name a regular file, without symlinks",
            ));
        }
        Ok(())
    }

    /// Create the staging file for one upload. Its ownership marker reaches
    /// the ledger first, so startup cleanup knows every staging file this
    /// bridge made; without a marker there is no upload.
    pub(crate) fn stage(
        self,
        upload_id: &str,
        replace: bool,
        ledger: &StagingLedger,
    ) -> Result<StagedFile, ApiError> {
        self.check_target(replace)?;
        let marker = ledger
            .claim(upload_id, &self.location, &self.directory)
            .map_err(|error| marker_error(&error))?;
        let temp_name = staging_name(upload_id);
        // SAFETY: the parent and C string are live, flags create a new file without following symlinks.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let fd = unsafe {
            libc::openat(
                self.directory.as_raw_fd(),
                temp_name.as_ptr(),
                libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC | libc::O_NOFOLLOW,
                0o600,
            )
        };
        if fd < 0 {
            return Err(entry_error("cannot create upload file"));
        }
        // SAFETY: openat returned a new owned descriptor.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let file = unsafe { File::from_raw_fd(fd) };
        let mut staged = StagedFile {
            destination: self,
            temp_name,
            file,
            replace,
            marker,
            space: None,
        };
        let created = stat_file(&staged.file)
            .ok_or_else(|| ApiError::internal("cannot inspect upload file"))?;
        staged
            .marker
            .identify(created.st_ino)
            .map_err(|error| marker_error(&error))?;
        staged
            .file
            .set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|error| ApiError::internal(format!("cannot set upload file mode: {error}")))?;
        Ok(staged)
    }
}

pub(crate) struct StagedFile {
    destination: Destination,
    temp_name: CString,
    file: File,
    replace: bool,
    /// Dropped after the staging name is settled, which removes the marker.
    marker: Marker,
    space: Option<space::Reservation>,
}

impl StagedFile {
    /// Probe the empty pair at admission. A successful probe lets both copies
    /// share extents at finish while keeping later edits independent.
    pub(crate) fn mirror(&self, copy: &mut StagedFile, size: u64) -> Result<bool, ApiError> {
        #[cfg(target_os = "linux")]
        {
            copy.recheck_space()?;
            match rustix::fs::ioctl_ficlone(&copy.file, &self.file) {
                Ok(()) => Ok(true),
                Err(_) if size == 0 => Ok(false),
                Err(error) => Err(ApiError::unavailable(format!(
                    "Cannot clone attachment into the checkout: {error}"
                ))),
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (copy, size);
            Ok(false)
        }
    }

    pub(crate) fn reserve(&mut self, size: u64) -> Result<(), ApiError> {
        self.space = Some(space::Reservation::new(&self.destination.directory, size)?);
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn simulate_disk_pressure(&mut self) {
        self.space.as_mut().unwrap().simulated_free = Some(0);
    }

    fn recheck_space(&self) -> Result<(), ApiError> {
        if let Some(space) = &self.space {
            space.recheck(&self.file)?;
        }
        Ok(())
    }

    pub(crate) fn name_exists(&self, name: &str) -> Result<bool, ApiError> {
        Ok(stat_at(&self.destination.directory, &plain_component(name)?)?.is_some())
    }

    pub(crate) fn sync(&self) -> Result<(), ApiError> {
        self.file
            .sync_all()
            .map_err(|error| ApiError::internal(format!("cannot sync upload: {error}")))
    }

    /// Attachments acquire their content-addressed leaf only after the final chunk.
    pub(crate) fn set_name(&mut self, name: &str) -> Result<(), ApiError> {
        let leaf = plain_component(name)?;
        if staging_id(&leaf).is_some() {
            return Err(ApiError::invalid_params(
                "name is reserved for upload staging",
            ));
        }
        self.destination.name = leaf;
        self.destination.path = Path::new(&self.destination.path)
            .with_file_name(name)
            .to_string_lossy()
            .into_owned();
        Ok(())
    }

    pub(crate) fn finish(&mut self, size: u64) -> Result<String, ApiError> {
        if !entry_matches(&self.destination.directory, &self.temp_name, &self.file) {
            return Err(ApiError::invalid_params("upload staging file changed"));
        }
        let metadata = self
            .file
            .metadata()
            .map_err(|error| ApiError::internal(format!("cannot inspect upload: {error}")))?;
        if metadata.len() != size {
            return Err(ApiError::invalid_params("upload staging size changed"));
        }
        self.sync()?;
        self.recheck_space()?;
        self.destination.check_target(self.replace)?;
        self.publish()?;
        self.destination.directory.sync_all().map_err(|error| {
            ApiError::internal(format!("cannot sync upload directory: {error}"))
        })?;
        Ok(self.destination.path.clone())
    }

    fn publish(&self) -> Result<(), ApiError> {
        let directory = self.destination.directory.as_raw_fd();
        if !self.replace {
            return rename_no_replace(directory, &self.temp_name, &self.destination.name);
        }
        // SAFETY: both names are live relative C strings in the same owned parent directory.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let result = unsafe {
            libc::renameat(
                directory,
                self.temp_name.as_ptr(),
                directory,
                self.destination.name.as_ptr(),
            )
        };
        if result < 0 {
            return Err(entry_error("cannot publish upload"));
        }
        Ok(())
    }

    pub(crate) fn validate_parent(&self, root: &Path) -> Result<(), ApiError> {
        let parent = Path::new(&self.destination.path)
            .parent()
            .and_then(Path::to_str)
            .unwrap_or("");
        let current = open_parent(root, parent)?.metadata().map_err(|error| {
            ApiError::internal(format!("cannot inspect upload parent: {error}"))
        })?;
        let held = self.destination.directory.metadata().map_err(|error| {
            ApiError::internal(format!("cannot inspect upload parent: {error}"))
        })?;
        if (current.dev(), current.ino()) != (held.dev(), held.ino()) {
            return Err(ApiError::invalid_params(
                "upload parent changed since upload began",
            ));
        }
        Ok(())
    }

    pub(crate) fn write_chunk(&mut self, offset: u64, bytes: &[u8]) -> Result<(), ApiError> {
        if !entry_matches(&self.destination.directory, &self.temp_name, &self.file) {
            return Err(ApiError::invalid_params("upload staging file changed"));
        }
        let size = self
            .file
            .metadata()
            .map_err(|error| ApiError::internal(format!("cannot inspect upload: {error}")))?
            .len();
        if size != offset {
            return Err(ApiError::invalid_params("upload staging size changed"));
        }
        self.recheck_space()?;
        self.file
            .seek(SeekFrom::Start(offset))
            .and_then(|_| self.file.write_all(bytes))
            .map_err(|error| ApiError::internal(format!("cannot write upload chunk: {error}")))?;
        if let Some(space) = &mut self.space {
            space.written(bytes.len() as u64);
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn rename_no_replace(
    directory: std::os::fd::RawFd,
    temp: &CString,
    target: &CString,
) -> Result<(), ApiError> {
    // SAFETY: both names are relative to the live parent; RENAME_NOREPLACE atomically refuses a late destination.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let result = unsafe {
        libc::renameat2(
            directory,
            temp.as_ptr(),
            directory,
            target.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if result < 0 {
        return Err(entry_error("cannot publish upload"));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn rename_no_replace(
    directory: std::os::fd::RawFd,
    temp: &CString,
    target: &CString,
) -> Result<(), ApiError> {
    // SAFETY: both names are relative to the live parent; RENAME_EXCL atomically refuses a late destination.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let result = unsafe {
        libc::renameatx_np(
            directory,
            temp.as_ptr(),
            directory,
            target.as_ptr(),
            libc::RENAME_EXCL,
        )
    };
    if result < 0 {
        return Err(entry_error("cannot publish upload"));
    }
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn rename_no_replace(
    directory: std::os::fd::RawFd,
    temp: &CString,
    target: &CString,
) -> Result<(), ApiError> {
    // SAFETY: hard-link publication atomically refuses existing entries; both names are relative to the owned directory.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let result = unsafe { libc::linkat(directory, temp.as_ptr(), directory, target.as_ptr(), 0) };
    if result < 0 {
        return Err(entry_error("cannot publish upload"));
    }
    // SAFETY: the published inode remains at target while its staging name is removed.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let result = unsafe { libc::unlinkat(directory, temp.as_ptr(), 0) };
    if result < 0 {
        return Err(entry_error("cannot remove upload staging name"));
    }
    Ok(())
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        // A reused temp name belongs to the process that replaced it, not this upload.
        let outcome = match stat_file(&self.file) {
            Some(opened) => remove_staged(&self.destination.directory, &self.temp_name, |entry| {
                same_file(entry, &opened)
            }),
            None => Outcome::Deferred,
        };
        if matches!(outcome, Outcome::Deferred) {
            // The file may still be staged: the next start settles it by its marker.
            self.marker.keep();
        }
    }
}

pub(crate) fn unlink_at(directory: &File, name: &CString) -> std::io::Result<()> {
    // SAFETY: the directory is owned and the name is a live C string; unlinkat removes that one entry.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    if unsafe { libc::unlinkat(directory.as_raw_fd(), name.as_ptr(), 0) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

pub(crate) fn stat_at(directory: &File, name: &CString) -> Result<Option<libc::stat>, ApiError> {
    let mut metadata = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: fstatat initializes metadata on success. The name/descriptor remain live and symlinks are not followed.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let result = unsafe {
        libc::fstatat(
            directory.as_raw_fd(),
            name.as_ptr(),
            metadata.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if result < 0 {
        let error = std::io::Error::last_os_error();
        if error.kind() == std::io::ErrorKind::NotFound {
            return Ok(None);
        }
        return Err(ApiError::internal(format!(
            "cannot inspect destination: {error}"
        )));
    }
    // SAFETY: the successful fstatat initialized the value.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    Ok(Some(unsafe { metadata.assume_init() }))
}

fn entry_matches(directory: &File, name: &CString, file: &File) -> bool {
    let (Ok(Some(entry)), Some(opened)) = (stat_at(directory, name), stat_file(file)) else {
        return false;
    };
    same_file(&entry, &opened)
}

/// Whether the entry at a staging name is the regular file an upload holds open.
fn same_file(entry: &libc::stat, opened: &libc::stat) -> bool {
    entry.st_mode & libc::S_IFMT == libc::S_IFREG
        && entry.st_dev == opened.st_dev
        && entry.st_ino == opened.st_ino
}

fn stat_file(file: &File) -> Option<libc::stat> {
    let mut opened = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: the owned fd remains live, and fstat initializes the output on success.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    if unsafe { libc::fstat(file.as_raw_fd(), opened.as_mut_ptr()) } < 0 {
        return None;
    }
    // SAFETY: fstat succeeded and initialized the value.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    Some(unsafe { opened.assume_init() })
}

/// The staging name of one upload, `.build-upload-<upload id>.part`.
pub(crate) fn staging_name(upload_id: &str) -> CString {
    CString::new(format!(".build-upload-{upload_id}.part")).expect("upload UUID has no NUL")
}

/// The upload id of a name in the staging namespace,
/// `.build-upload-<UUIDv4>.part` in any case. The namespace is reserved: no
/// user destination may take such a name.
fn staging_id(name: &CStr) -> Option<uuid::Uuid> {
    let name = name.to_str().ok()?.to_ascii_lowercase();
    let id = name.strip_prefix(".build-upload-")?.strip_suffix(".part")?;
    let uuid = uuid::Uuid::parse_str(id).ok()?;
    (uuid.get_version_num() == 4 && uuid.to_string() == id).then_some(uuid)
}

fn plain_component(component: &str) -> Result<CString, ApiError> {
    if component.is_empty()
        || matches!(component, "." | "..")
        || crate::fs_scope::is_git_metadata_name(component)
        || component.contains(['/', '\\'])
    {
        return Err(ApiError::invalid_params(
            "path must contain plain names without .git",
        ));
    }
    CString::new(component).map_err(|_| ApiError::invalid_params("path cannot contain NUL"))
}

fn open_parent(root: &Path, parent: &str) -> Result<File, ApiError> {
    let components = if parent.is_empty() {
        Vec::new()
    } else {
        parent
            .split('/')
            .map(plain_component)
            .collect::<Result<Vec<_>, _>>()?
    };
    crate::fs_scope::fenced_scope_path(root, parent).map_err(ApiError::invalid_params)?;
    let mut directory = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW)
        .open(root)
        .map_err(|error| ApiError::invalid_params(format!("cannot open scope root: {error}")))?;
    for component in components {
        // SAFETY: openat uses an owned directory and a live plain C string. Its new fd is adopted immediately.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let fd = unsafe {
            libc::openat(
                directory.as_raw_fd(),
                component.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
            )
        };
        if fd < 0 {
            return Err(ApiError::invalid_params(format!(
                "parent must be an existing directory without symlinks: {}",
                std::io::Error::last_os_error()
            )));
        }
        // SAFETY: openat returned a new owned descriptor.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let child = unsafe { File::from_raw_fd(fd) };
        crate::fs_scope::check_opened_entry(&directory, &child)
            .map_err(ApiError::invalid_params)?;
        directory = child;
    }
    Ok(directory)
}

fn marker_error(error: &std::io::Error) -> ApiError {
    ApiError::internal(format!("cannot record upload staging: {error}"))
}

fn entry_error(context: &str) -> ApiError {
    let error = std::io::Error::last_os_error();
    let message = format!("{context}: {error}");
    if error.kind() == std::io::ErrorKind::AlreadyExists {
        ApiError::already_exists(message)
    } else {
        ApiError::internal(message)
    }
}
