//! Which machines the pinned Rift release runs on, and the archive for each.

pub const RIFT_VERSION: &str = "0.0.13";

/// The oldest glibc the pinned Linux binary starts on.
const MINIMUM_GLIBC: (u32, u32) = (2, 39);

/// One upstream archive, fixed by the digest this bridge was built with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PinnedArchive {
    pub asset: &'static str,
    pub sha256: &'static str,
}

const LINUX_X64: PinnedArchive = PinnedArchive {
    asset: "rift-v0.0.13-x86_64-unknown-linux-gnu.tar.gz",
    sha256: "43a7016397426620c0a97ee678a3e027a1f4b83fb88377cc6b17090474abf05f",
};
const MACOS_ARM64: PinnedArchive = PinnedArchive {
    asset: "rift-v0.0.13-aarch64-apple-darwin.tar.gz",
    sha256: "4e5f6d8b5c8d8d0d91482b084d05587cd30c2e6b89a48c6bcb9bebf852a9d85a",
};
const MACOS_X64: PinnedArchive = PinnedArchive {
    asset: "rift-v0.0.13-x86_64-apple-darwin.tar.gz",
    sha256: "664d857a1ac8ab1b1449c968c82ead16a3f494a670abb75d4ac8d9138bc77538",
};

/// Why the pinned release cannot run here, as the sentence a person reads.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Unsupported {
    #[error("Rift {RIFT_VERSION} has no build for {os} on {arch}")]
    NoBuild { os: String, arch: String },
    #[error("Rift {RIFT_VERSION} needs glibc 2.39 or newer, and this device has {found}")]
    OldLibc { found: String },
}

/// The archive for this machine.
pub fn pinned_archive() -> Result<PinnedArchive, Unsupported> {
    archive_for(
        std::env::consts::OS,
        std::env::consts::ARCH,
        glibc_version(),
    )
}

pub(super) fn archive_for(
    os: &str,
    arch: &str,
    glibc: Option<(u32, u32)>,
) -> Result<PinnedArchive, Unsupported> {
    match (os, arch) {
        ("linux", "x86_64") => supported_libc(glibc).map(|()| LINUX_X64),
        ("macos", "aarch64") => Ok(MACOS_ARM64),
        ("macos", "x86_64") => Ok(MACOS_X64),
        _ => Err(Unsupported::NoBuild {
            os: os.to_string(),
            arch: arch.to_string(),
        }),
    }
}

fn supported_libc(glibc: Option<(u32, u32)>) -> Result<(), Unsupported> {
    match glibc {
        Some(version) if version >= MINIMUM_GLIBC => Ok(()),
        Some((major, minor)) => Err(Unsupported::OldLibc {
            found: format!("glibc {major}.{minor}"),
        }),
        None => Err(Unsupported::OldLibc {
            found: "another C library".to_string(),
        }),
    }
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn glibc_version() -> Option<(u32, u32)> {
    // SAFETY: glibc returns a pointer to a static, NUL-terminated string.
    let version = unsafe { std::ffi::CStr::from_ptr(libc::gnu_get_libc_version()) };
    parse_version(version.to_str().ok()?)
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn glibc_version() -> Option<(u32, u32)> {
    None
}

pub(super) fn parse_version(text: &str) -> Option<(u32, u32)> {
    let mut parts = text.split('.');
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}
