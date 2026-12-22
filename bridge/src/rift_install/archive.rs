//! Checks a downloaded archive against its pin and takes the one file out.

use std::io::{Cursor, Read};
use std::path::Path;

use sha2::{Digest, Sha256};

const MAX_BINARY: u64 = 64 * 1024 * 1024;

pub(super) fn matches_digest(bytes: &[u8], expected: &str) -> bool {
    format!("{:x}", Sha256::digest(bytes)) == expected
}

/// The bytes of the archive's only entry, a regular file named `rift`.
pub(super) fn sole_binary(archive: &[u8]) -> Result<Vec<u8>, String> {
    let decoder = flate2::read::GzDecoder::new(Cursor::new(archive));
    let mut archive = tar::Archive::new(decoder);
    let mut entries = archive.entries().map_err(|error| error.to_string())?;
    let mut entry = entries
        .next()
        .ok_or("the archive is empty")?
        .map_err(|error| error.to_string())?;
    let named_rift = entry.path().is_ok_and(|path| path == Path::new("rift"));
    if !named_rift || !entry.header().entry_type().is_file() || entry.size() > MAX_BINARY {
        return Err("the archive does not hold one rift program".to_string());
    }
    let mut bytes = Vec::new();
    entry
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    drop(entry);
    if entries.next().is_some() {
        return Err("the archive holds unexpected files".to_string());
    }
    Ok(bytes)
}
