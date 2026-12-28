//! Strict, descriptor-relative reads of channel-local voice registrations.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{CStr, CString};
use std::fs::{File, Metadata};
use std::io::Read;
use std::path::{Path, PathBuf};

use rustix::fs::{self, Mode, OFlags};
use rustix::io::Errno;
use serde::{Deserialize, Deserializer};

use crate::voice::{
    config::{valid_model, VoiceConfig},
    endpoint::Endpoint,
};

const MAX_FILE_BYTES: u64 = 4096;
const MAX_REGISTRATIONS: usize = 32;
const MAX_DIRECTORY_ENTRIES: usize = 128;
const READ_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);

#[derive(Default)]
pub(super) struct Scan {
    pub(super) entries: BTreeMap<String, VoiceConfig>,
    pub(super) registration_error: bool,
    /// A complete directory listing, including files we refused to open or
    /// parse. A failed scan cannot establish that any file was removed.
    present: Option<BTreeSet<String>>,
}

impl Scan {
    pub(super) fn may_contain(&self, id: &str) -> bool {
        self.present.as_ref().is_none_or(|ids| ids.contains(id))
    }
}

struct Refused;

pub(super) fn scan(state_root: &Path) -> Scan {
    read_directory(state_root).unwrap_or_else(|Refused| Scan {
        registration_error: true,
        ..Scan::default()
    })
}

fn read_directory(state_root: &Path) -> Result<Scan, Refused> {
    let directory = match fs::open(
        state_root.join("voice.d"),
        READ_FLAGS | OFlags::DIRECTORY,
        Mode::empty(),
    ) {
        Err(Errno::NOENT) => {
            return Ok(Scan {
                present: Some(BTreeSet::new()),
                ..Scan::default()
            });
        }
        result => File::from(result.map_err(|_| Refused)?),
    };
    let owner = rustix::process::geteuid().as_raw();
    if !private_directory(&directory.metadata().map_err(|_| Refused)?, owner) {
        return Err(Refused);
    }

    let mut snapshot = Scan::default();
    let mut present = BTreeSet::new();
    for name in candidates(&directory)? {
        let Some(id) = registration_id(&name) else {
            snapshot.registration_error = true;
            continue;
        };
        present.insert(id.to_owned());
        match read_registration(&directory, &name, owner) {
            Ok(config) => {
                snapshot.entries.insert(id.to_owned(), config);
            }
            Err(Refused) => snapshot.registration_error = true,
        }
    }
    snapshot.present = Some(present);
    Ok(snapshot)
}

fn candidates(directory: &File) -> Result<Vec<CString>, Refused> {
    let mut names = Vec::new();
    let mut count = 0;
    for entry in fs::Dir::read_from(directory).map_err(|_| Refused)? {
        let entry = entry.map_err(|_| Refused)?;
        let name = entry.file_name();
        let bytes = name.to_bytes();
        if matches!(bytes, b"." | b"..") {
            continue;
        }
        count += 1;
        if count > MAX_DIRECTORY_ENTRIES {
            return Err(Refused);
        }
        // Temporary names ending in .tmp count toward the directory limit
        // but do not count as registration candidates.
        if bytes.ends_with(b".json") {
            names.push(name.to_owned());
        }
        if names.len() > MAX_REGISTRATIONS {
            return Err(Refused);
        }
    }
    Ok(names)
}

fn registration_id(filename: &CStr) -> Option<&str> {
    filename
        .to_str()
        .ok()
        .and_then(|name| name.strip_suffix(".json"))
        .filter(|id| *id != "legacy" && valid_id(id))
}

fn read_registration(
    directory: &File,
    filename: &CStr,
    owner: u32,
) -> Result<VoiceConfig, Refused> {
    let file = File::from(
        fs::openat(directory, filename, READ_FLAGS, Mode::empty()).map_err(|_| Refused)?,
    );
    if !private_file(&file.metadata().map_err(|_| Refused)?, owner) {
        return Err(Refused);
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Refused)?;
    parse_registration(&bytes)
}

fn private_directory(metadata: &Metadata, owner: u32) -> bool {
    use std::os::unix::fs::MetadataExt;

    metadata.is_dir() && metadata.uid() == owner && metadata.mode() & 0o7777 == 0o700
}

fn private_file(metadata: &Metadata, owner: u32) -> bool {
    use std::os::unix::fs::MetadataExt;

    metadata.is_file()
        && metadata.uid() == owner
        && metadata.nlink() == 1
        && matches!(metadata.mode() & 0o7777, 0o600 | 0o400)
        && metadata.len() <= MAX_FILE_BYTES
}

pub(super) fn valid_id(id: &str) -> bool {
    id.len() <= 32
        && id.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && id.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

fn parse_registration(bytes: &[u8]) -> Result<VoiceConfig, Refused> {
    if bytes.len() as u64 > MAX_FILE_BYTES
        || bytes.iter().find(|byte| !byte.is_ascii_whitespace()) != Some(&b'{')
    {
        return Err(Refused);
    }
    let registration: Registration = serde_json::from_slice(bytes).map_err(|_| Refused)?;
    registration.config()
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Adapter {
    Edgeinstant,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    version: u8,
    name: String,
    adapter: Adapter,
    #[serde(default, deserialize_with = "present")]
    port: Option<u16>,
    #[serde(default, deserialize_with = "present")]
    socket: Option<PathBuf>,
}

/// Absent fields default to None. A supplied field must have its declared
/// type, including when the other endpoint field is valid.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    value: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(value).map(Some)
}

impl Registration {
    fn config(self) -> Result<VoiceConfig, Refused> {
        let Self {
            version,
            name,
            adapter: Adapter::Edgeinstant,
            port,
            socket,
        } = self;
        if version != 1 || !valid_model(&name) {
            return Err(Refused);
        }
        let endpoint = match (port, socket) {
            (Some(port), None) => Endpoint::Port(port),
            (None, Some(socket)) => Endpoint::Socket(socket),
            _ => return Err(Refused),
        };
        Ok(VoiceConfig {
            model: name,
            endpoint: endpoint.valid().ok_or(Refused)?,
        })
    }
}

#[cfg(test)]
mod tests;
