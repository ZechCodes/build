//! The name an open file has off Linux, asked of the descriptor itself.
//!
//! Linux reaches an open directory through `/proc/self/fd/N`, a link the
//! kernel follows to the directory whatever its name is now. The macOS
//! `/dev/fd/N` is no such link: it neither resolves to the directory's path
//! nor lets a process change into it. What macOS offers is the path itself, as
//! it stands when asked.

use std::io;
use std::os::fd::RawFd;
use std::path::PathBuf;

/// The path `fd` is reachable at right now. It is a name, not a handle: a
/// caller that needs the same file later has to check that the name still
/// leads to it.
#[cfg(target_os = "macos")]
pub(crate) fn current_path(fd: RawFd) -> io::Result<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let mut buffer = [0_u8; libc::PATH_MAX as usize];
    // SAFETY: F_GETPATH writes at most PATH_MAX bytes, NUL included, into the
    // buffer, which is that long and outlives the call.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    if unsafe { libc::fcntl(fd, libc::F_GETPATH, buffer.as_mut_ptr()) } < 0 {
        return Err(io::Error::last_os_error());
    }
    let length = buffer
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(buffer.len());
    Ok(PathBuf::from(std::ffi::OsStr::from_bytes(
        &buffer[..length],
    )))
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn current_path(_fd: RawFd) -> io::Result<PathBuf> {
    Err(io::ErrorKind::Unsupported.into())
}
