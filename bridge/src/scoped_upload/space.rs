//! Promises for bytes not yet on disk, including a conversation's second home.
//! Per-device accounting lets concurrent begins share a filesystem safely.
use crate::api::ApiError;
use std::collections::HashMap;
use std::fs::File;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::{LazyLock, Mutex};

const MIB: u64 = 1 << 20;
const RESERVE: u64 = 512 * MIB;
static PENDING: LazyLock<Mutex<HashMap<u64, u64>>> = LazyLock::new(Mutex::default);

fn checked(available: u64, promised: u64, size: u64) -> Result<(), ApiError> {
    let usable = available.saturating_sub(promised);
    if usable < size.saturating_add(RESERVE) {
        return Err(ApiError::unavailable(format!(
            "Not enough space on this computer. Free at least {} MiB to upload this file and leave 512 MiB free.",
            size.saturating_add(RESERVE).saturating_sub(usable).div_ceil(MIB)
        )));
    }
    Ok(())
}

fn inspect(error: impl std::fmt::Display) -> ApiError {
    ApiError::unavailable(format!(
        "Cannot check free disk space for this upload: {error}"
    ))
}

pub(crate) fn check_space(directory: &Path, size: u64) -> Result<(), ApiError> {
    Reservation::new(&File::open(directory).map_err(inspect)?, size).map(drop)
}

pub(super) struct Reservation {
    device: u64,
    remaining: u64,
}

impl Reservation {
    pub(super) fn new(directory: &File, size: u64) -> Result<Self, ApiError> {
        let device = directory.metadata().map_err(inspect)?.dev();
        let mut pending = PENDING.lock().unwrap();
        let stat = rustix::fs::fstatvfs(directory).map_err(inspect)?;
        let available = stat.f_bavail.saturating_mul(stat.f_frsize);
        let promised = pending.entry(device).or_default();
        checked(available, *promised, size)?;
        *promised += size;
        Ok(Self {
            device,
            remaining: size,
        })
    }

    pub(super) fn written(&mut self, bytes: u64) {
        let released = bytes.min(self.remaining);
        self.remaining -= released;
        let mut pending = PENDING.lock().unwrap();
        if let Some(amount) = pending.get_mut(&self.device) {
            *amount -= released;
            if *amount == 0 {
                pending.remove(&self.device);
            }
        }
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.written(self.remaining);
    }
}

#[test]
fn large_upload_leaves_space_for_inflight_writes_and_the_system() {
    assert!(checked(RESERVE + 3 * MIB, MIB, 2 * MIB).is_ok());
    let refusal = checked(RESERVE + 3 * MIB - 1, MIB, 2 * MIB).unwrap_err();
    assert!(refusal.message().contains("Free at least 1 MiB"));
    assert!(checked(0, 0, 0).is_err());
}
