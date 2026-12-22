//! Installs the pinned upstream Rift CLI for the current user, on request.
//!
//! Nothing here is chosen by a client: the release, its digests and the
//! destination are compiled in. The destination is a folder Build owns and no
//! PATH names. `isolation::executable` falls back to it only when the user has
//! no Rift of their own, so theirs always wins and is never replaced.

mod archive;
mod install;
mod platform;
mod service;
pub(crate) mod storage;

pub use install::{InstallError, InstallPhase, Installer};
pub use platform::{pinned_archive, PinnedArchive, Unsupported, RIFT_VERSION};
pub use service::{
    InstallAction, InstallState, RecheckError, RequestError, RiftInstallService, RiftInstallStatus,
};

use std::path::{Path, PathBuf};

/// The folder that holds the managed `rift`, whether or not it exists yet.
pub fn managed_bin_dir(home: &Path) -> PathBuf {
    home.join(".local/share/build-bridge/rift/bin")
}

#[cfg(test)]
mod service_tests;
#[cfg(test)]
mod tests;
