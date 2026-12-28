//! Private, durable associations between service identities and picker bindings.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{Read, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use rustix::fs::{self, AtFlags, Mode, OFlags};
use rustix::io::Errno;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use uuid::{Uuid, Variant, Version};

use super::registrations::valid_id;
use crate::voice::{config::VoiceConfig, endpoint::Endpoint};

const FILE_NAME: &str = "voice-bindings.json";
const MAX_BYTES: u64 = 32 * 1024;
const MAX_ENTRIES: usize = 33;
const READ_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);

#[derive(Debug)]
pub(super) struct Refused;

pub(super) struct Bindings {
    state_root: PathBuf,
    associations: BTreeMap<String, Association>,
    /// IDs whose current association was read from or saved to the store.
    durable: BTreeSet<String>,
    dirty: bool,
}

impl Bindings {
    pub(super) fn load(state_root: &Path) -> Result<Self, Refused> {
        let associations = open_root(state_root)?
            .as_ref()
            .map(read_document)
            .transpose()?
            .unwrap_or_default();
        Ok(Self {
            state_root: state_root.to_owned(),
            durable: associations.keys().cloned().collect(),
            associations,
            dirty: false,
        })
    }

    /// Keep bindings for files that may still exist, even if their entries are
    /// unavailable. Remember confirmed removals even if publication fails.
    pub(super) fn reconcile(
        &mut self,
        entries: &BTreeMap<String, VoiceConfig>,
        may_exist: impl Fn(&str) -> bool,
    ) -> Result<BTreeMap<String, Uuid>, Refused> {
        let accepted = entries.iter().map(|(id, config)| {
            (
                id.clone(),
                Association::for_endpoint(&config.endpoint, self.associations.get(id)),
            )
        });
        let unavailable = self
            .associations
            .iter()
            .filter(|(id, _)| !entries.contains_key(*id) && may_exist(id))
            .map(|(id, association)| (id.clone(), association.clone()));
        let next: BTreeMap<_, _> = accepted.chain(unavailable).collect();
        if self.associations != next {
            self.durable
                .retain(|id| self.associations.get(id) == next.get(id));
            self.associations = next;
            self.dirty = true;
        }
        let Some(directory) = open_root(&self.state_root)? else {
            // Retain any pending retirements for when the root returns.
            return self
                .associations
                .is_empty()
                .then(BTreeMap::new)
                .ok_or(Refused);
        };
        let disk = read_document(&directory)?;
        if self.dirty || disk != self.associations {
            self.dirty = true;
            write_document(&directory, &self.associations)?;
            self.dirty = false;
        }
        self.durable = self.associations.keys().cloned().collect();
        Ok(self.available(entries))
    }

    /// A store fault can leave verified associations available while a new or
    /// changed registration waits for its binding to be written.
    pub(super) fn available(
        &self,
        entries: &BTreeMap<String, VoiceConfig>,
    ) -> BTreeMap<String, Uuid> {
        entries
            .keys()
            .filter(|id| self.durable.contains(*id))
            .map(|id| (id.clone(), self.associations[id].binding))
            .collect()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Identity {
    EdgeinstantPort(u16),
    EdgeinstantSocket(PathBuf),
}

impl From<&Endpoint> for Identity {
    fn from(endpoint: &Endpoint) -> Self {
        match endpoint {
            Endpoint::Port(port) => Self::EdgeinstantPort(*port),
            Endpoint::Socket(path) => Self::EdgeinstantSocket(path.clone()),
        }
    }
}

impl Identity {
    fn is_valid(&self) -> bool {
        let endpoint = match self {
            Self::EdgeinstantPort(port) => Endpoint::Port(*port),
            Self::EdgeinstantSocket(path) => Endpoint::Socket(path.clone()),
        };
        endpoint.valid().is_some()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Association {
    identity: Identity,
    #[serde(
        serialize_with = "serialize_binding",
        deserialize_with = "deserialize_binding"
    )]
    binding: Uuid,
}

impl Association {
    fn for_endpoint(endpoint: &Endpoint, previous: Option<&Self>) -> Self {
        let identity = Identity::from(endpoint);
        let binding = previous
            .filter(|entry| entry.identity == identity)
            .map_or_else(Uuid::new_v4, |entry| entry.binding);
        Self { identity, binding }
    }
}

fn serialize_binding<S: Serializer>(binding: &Uuid, output: S) -> Result<S::Ok, S::Error> {
    output.serialize_str(&binding.to_string())
}

fn deserialize_binding<'de, D: Deserializer<'de>>(input: D) -> Result<Uuid, D::Error> {
    let value = String::deserialize(input)?;
    Uuid::parse_str(&value)
        .ok()
        .filter(|binding| {
            binding.get_variant() == Variant::RFC4122
                && binding.get_version() == Some(Version::Random)
                && binding.to_string() == value
        })
        .ok_or_else(|| serde::de::Error::custom("invalid binding"))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Document<T> {
    version: u8,
    entries: T,
}

fn read_document(directory: &File) -> Result<BTreeMap<String, Association>, Refused> {
    let Some(file) = open_document(directory)? else {
        return Ok(BTreeMap::new());
    };
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Refused)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(Refused);
    }
    let document: Document<BTreeMap<String, Association>> =
        serde_json::from_slice(&bytes).map_err(|_| Refused)?;
    document.validate()
}

impl Document<BTreeMap<String, Association>> {
    fn validate(self) -> Result<BTreeMap<String, Association>, Refused> {
        if self.version != 1 || self.entries.len() > MAX_ENTRIES {
            return Err(Refused);
        }
        let mut bindings = BTreeSet::new();
        for (id, entry) in &self.entries {
            if !(valid_id(id) && entry.identity.is_valid() && bindings.insert(entry.binding)) {
                return Err(Refused);
            }
        }
        Ok(self.entries)
    }
}

fn open_root(state_root: &Path) -> Result<Option<File>, Refused> {
    let directory = match fs::open(state_root, READ_FLAGS | OFlags::DIRECTORY, Mode::empty()) {
        Err(Errno::NOENT) => return Ok(None),
        result => File::from(result.map_err(|_| Refused)?),
    };
    let metadata = directory.metadata().map_err(|_| Refused)?;
    if metadata.uid() != rustix::process::geteuid().as_raw() || metadata.mode() & 0o022 != 0 {
        return Err(Refused);
    }
    Ok(Some(directory))
}

fn open_document(directory: &File) -> Result<Option<File>, Refused> {
    let file = match fs::openat(directory, FILE_NAME, READ_FLAGS, Mode::empty()) {
        Err(Errno::NOENT) => return Ok(None),
        result => File::from(result.map_err(|_| Refused)?),
    };
    let metadata = file.metadata().map_err(|_| Refused)?;
    if !(metadata.is_file()
        && metadata.uid() == rustix::process::geteuid().as_raw()
        && metadata.nlink() == 1
        && metadata.mode() & 0o7777 == 0o600
        && metadata.len() <= MAX_BYTES)
    {
        return Err(Refused);
    }
    Ok(Some(file))
}

fn write_document(
    directory: &File,
    entries: &BTreeMap<String, Association>,
) -> Result<(), Refused> {
    let bytes = serde_json::to_vec(&Document {
        version: 1,
        entries,
    })
    .map_err(|_| Refused)?;
    let temporary = format!(".voice-bindings-{}.tmp", Uuid::new_v4());
    let permissions = Mode::RUSR | Mode::WUSR;
    let file = File::from(
        fs::openat(
            directory,
            temporary.as_str(),
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            permissions,
        )
        .map_err(|_| Refused)?,
    );
    let result = publish(directory, &temporary, file, permissions, &bytes);
    if result.is_err() {
        let _ = fs::unlinkat(directory, temporary.as_str(), AtFlags::empty());
    }
    result
}

fn publish(
    directory: &File,
    temporary: &str,
    mut file: File,
    permissions: Mode,
    bytes: &[u8],
) -> Result<(), Refused> {
    fs::fchmod(&file, permissions).map_err(|_| Refused)?;
    file.write_all(bytes).map_err(|_| Refused)?;
    file.sync_all().map_err(|_| Refused)?;
    fs::renameat(directory, temporary, directory, FILE_NAME).map_err(|_| Refused)?;
    directory.sync_all().map_err(|_| Refused)
}

#[cfg(test)]
mod tests;
