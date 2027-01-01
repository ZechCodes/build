//! Release pin for the optional hosted tunnel connector.

use super::{download, verify_archive, write_private, Client};
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const VERSION: &str = "2026.11.2";
const PINNED_SUMS: &[u8] = include_bytes!("../../../cloudflared.SHA256SUMS");
const MAX_CONNECTOR: usize = 96 * 1024 * 1024;

#[cfg(target_arch = "x86_64")]
const ARCH: &str = "amd64";
#[cfg(target_arch = "aarch64")]
const ARCH: &str = "arm64";

fn asset_name(arch: &str) -> String {
    format!("cloudflared-{VERSION}-linux-{arch}")
}

pub(crate) async fn install(
    state_root: &Path,
    override_path: Option<PathBuf>,
) -> Result<PathBuf, String> {
    install_with(state_root, override_path, PINNED_SUMS, fetch_connector).await
}

async fn fetch_connector(url: &str) -> Result<Vec<u8>, String> {
    let client = Client::builder()
        .https_only(true)
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|_| "cannot prepare connector downloader")?;
    download(&client, url, MAX_CONNECTOR).await
}

async fn install_with(
    state_root: &Path,
    override_path: Option<PathBuf>,
    sums: &'static [u8],
    fetch: impl AsyncFnOnce(&str) -> Result<Vec<u8>, String>,
) -> Result<PathBuf, String> {
    let directory = state_root.join("connectors").join(VERSION);
    initialize_directory(&directory)?;
    let destination = directory.join(asset_name(ARCH));
    let path = destination.clone();
    let ready =
        tokio::task::spawn_blocking(move || use_local(&path, override_path.as_deref(), sums))
            .await
            .map_err(|_| "connector verification worker failed")??;
    if ready {
        return Ok(destination);
    }

    let source = format!(
        "https://github.com/cloudflare/cloudflared/releases/download/{VERSION}/cloudflared-linux-{ARCH}"
    );
    // HTTP errors can include a signed redirect URL. Only log the failed step.
    let bytes = fetch(&source)
        .await
        .map_err(|_| "connector download failed")?;
    tokio::task::spawn_blocking(move || {
        verify_pin(sums, &bytes)?;
        initialize_directory(&directory)?;
        install_atomic(&destination, &bytes)?;
        Ok(destination)
    })
    .await
    .map_err(|_| "connector installation worker failed")?
}

fn managed_metadata(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && meta.uid() == rustix::process::geteuid().as_raw() => {
            Ok(Some(meta))
        }
        Ok(_) => Err("connector executable has unsafe file type or ownership".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("cannot inspect connector executable".into()),
    }
}

fn use_local(path: &Path, override_path: Option<&Path>, sums: &[u8]) -> Result<bool, String> {
    let metadata = managed_metadata(path)?;
    if let Some(source) = override_path {
        let bytes = read_executable(source, source == path)?;
        verify_pin(sums, &bytes)?;
        if source != path {
            install_atomic(path, &bytes)?;
        }
        return Ok(true);
    }
    let Some(metadata) = metadata else {
        return Ok(false);
    };
    let reason = if !private_executable(&metadata) {
        "unsafe permissions or link count"
    } else if metadata.len() > MAX_CONNECTOR as u64 {
        "size limit exceeded"
    } else if verify_pin(sums, &read_executable(path, true)?).is_err() {
        "hash mismatch"
    } else {
        return Ok(true);
    };
    crate::logline::say(format!("replacing hosted connector: {reason}"));
    Ok(false)
}

fn initialize_directory(directory: &Path) -> Result<(), String> {
    use std::os::unix::fs::DirBuilderExt;
    let mut builder = fs::DirBuilder::new();
    builder.mode(0o700);
    let parent = directory.parent().ok_or("missing connector install root")?;
    for path in [parent, directory] {
        match builder.create(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err("cannot create connector install directory".into()),
        }
        validate_directory(path)?;
    }
    Ok(())
}

fn validate_directory(directory: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(directory)
        .map_err(|_| "cannot inspect connector install directory")?;
    if !metadata.is_dir()
        || metadata.uid() != rustix::process::geteuid().as_raw()
        || metadata.mode() & 0o077 != 0
        || directory.canonicalize().ok().as_deref() != Some(directory)
    {
        return Err("connector install directory must be private and unaliased".into());
    }
    Ok(())
}

fn read_executable(path: &Path, managed: bool) -> Result<Vec<u8>, String> {
    if !path.is_absolute() || path.canonicalize().ok().as_deref() != Some(path) {
        return Err("connector executable must be an absolute, unaliased path".into());
    }
    let (file, metadata) = open_regular(path)?;
    if metadata.mode() & 0o111 == 0 || (managed && !private_executable(&metadata)) {
        return Err("connector executable has unsafe ownership or permissions".into());
    }
    read_bounded(file, MAX_CONNECTOR)
}

fn private_executable(metadata: &fs::Metadata) -> bool {
    metadata.uid() == rustix::process::geteuid().as_raw()
        && metadata.mode() & 0o7777 == 0o700
        && metadata.nlink() == 1
}

fn open_regular(path: &Path) -> Result<(fs::File, fs::Metadata), String> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| "cannot open connector asset")?;
    let metadata = file
        .metadata()
        .map_err(|_| "cannot inspect connector asset")?;
    if !metadata.is_file() {
        return Err("connector asset has an unsafe file type or mode".into());
    }
    Ok((file, metadata))
}

fn read_bounded(file: fs::File, limit: usize) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "cannot read connector asset")?;
    if bytes.len() > limit {
        return Err("connector asset exceeds size bound".into());
    }
    Ok(bytes)
}

fn verify_pin(sums: &[u8], bytes: &[u8]) -> Result<(), String> {
    verify_archive(sums, bytes, &asset_name(ARCH))
        .map_err(|_| "connector hash does not match the built-in pin".into())
}

fn install_atomic(destination: &Path, bytes: &[u8]) -> Result<(), String> {
    let temporary = destination.with_extension(format!("part-{}", uuid::Uuid::new_v4()));
    let result = (|| {
        write_private(&temporary, bytes, 0o700).map_err(|_| "cannot write connector executable")?;
        if !managed_metadata(&temporary)?.is_some_and(|meta| private_executable(&meta)) {
            return Err("staged connector has unsafe permissions".into());
        }
        // Recheck after the download. Never replace a link or someone else's file.
        managed_metadata(destination)?;
        fs::rename(&temporary, destination).map_err(|_| "cannot publish connector asset".into())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[cfg(test)]
mod tests;
