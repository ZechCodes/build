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
    let required = promised.saturating_add(size).saturating_add(RESERVE);
    if available < required {
        return Err(ApiError::unavailable(format!(
            "Not enough space on this computer. Free at least {} MiB to upload this file and leave 512 MiB free.",
            (required - available).div_ceil(MIB)
        )));
    }
    Ok(())
}

fn inspect(error: impl std::fmt::Display) -> ApiError {
    ApiError::unavailable(format!(
        "Cannot check free disk space for this upload: {error}"
    ))
}

fn free_bytes(file: &File) -> Result<u64, ApiError> {
    let stat = rustix::fs::fstatvfs(file).map_err(inspect)?;
    Ok(stat.f_bavail.saturating_mul(stat.f_frsize))
}

pub(crate) fn check_space(directory: &Path, size: u64) -> Result<(), ApiError> {
    Reservation::new(&File::open(directory).map_err(inspect)?, size).map(drop)
}

pub(super) struct Reservation {
    device: u64,
    remaining: u64,
    #[cfg(test)]
    pub(super) simulated_free: Option<u64>,
}

impl Reservation {
    pub(super) fn new(directory: &File, size: u64) -> Result<Self, ApiError> {
        let device = directory.metadata().map_err(inspect)?.dev();
        let mut pending = PENDING.lock().unwrap();
        let available = free_bytes(directory)?;
        let promised = pending.entry(device).or_default();
        checked(available, *promised, size)?;
        *promised += size;
        Ok(Self {
            device,
            remaining: size,
            #[cfg(test)]
            simulated_free: None,
        })
    }

    pub(super) fn recheck(&self, file: &File) -> Result<(), ApiError> {
        let pending = PENDING.lock().unwrap();
        // Includes our own remaining bytes. Other processes can consume
        // capacity without participating in this ledger.
        let promised = pending.get(&self.device).copied().unwrap_or_default();
        #[cfg(test)]
        if let Some(available) = self.simulated_free {
            return checked(available, promised, 0);
        }
        checked(free_bytes(file)?, promised, 0)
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

#[test]
fn large_upload_refuses_the_next_chunk_when_external_writes_exhaust_the_reserve() {
    use crate::scoped_upload::Destination;
    use crate::staging_ledger::StagingLedger;
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let state = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let ledger = StagingLedger::for_process(state.path());
    let mut staged = Destination::open(dir.path(), "", "clip")
        .unwrap()
        .stage(&uuid::Uuid::new_v4().to_string(), false, &ledger)
        .unwrap();
    staged.reserve(6).unwrap();
    staged.write_chunk(0, b"abc").unwrap();
    staged.space.as_mut().unwrap().simulated_free = Some(RESERVE + 2);
    let refusal = staged.write_chunk(3, b"def").unwrap_err();
    assert!(refusal.message().contains("512 MiB"));
    assert_eq!(staged.file.metadata().unwrap().len(), 3);
    drop(staged);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
}
