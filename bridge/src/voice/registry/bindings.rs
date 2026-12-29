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

use super::{registrations::valid_id, LEGACY};
use crate::voice::{
    config::{Adapter, VoiceConfig},
    endpoint::Endpoint,
};

const FILE_NAME: &str = "voice-bindings.json";
const V1_FILE_NAME: &str = "voice-bindings-v1.json";
// The older reader accepts JSON whitespace and its compact writer always
// drops it, even when an observed registration change restores identical JSON.
const EDGE_HISTORY: &[u8] = b"\n\t \t\n";
const MAX_BYTES: u64 = 32 * 1024;
const MAX_ENTRIES: usize = 33;
const READ_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);

#[derive(Debug)]
struct Refused;

/// The deployed document must remain readable with the original EdgeInstant
/// schema. The v1 adapter has its own document and never extends that schema.
#[derive(Default)]
pub(super) struct Bindings {
    edgeinstant: Option<Store>,
    build: Option<Store>,
    verified_edge_history: bool,
    cleared_edge_history: bool,
}

impl Bindings {
    pub(super) fn reconcile(
        &mut self,
        root: &Path,
        entries: &BTreeMap<String, VoiceConfig>,
        may_exist: impl Fn(&str) -> bool,
    ) -> (BTreeMap<String, Uuid>, bool) {
        load(&mut self.edgeinstant, root, Adapter::Edgeinstant);
        load(&mut self.build, root, Adapter::Build);
        let (history, build_retirement_failed) = self.retire_build(root, entries, &may_exist);
        let edge = self.edgeinstant.as_ref();
        // Keep the downgrade evidence until the stale v1 binding is gone.
        let write_edge = may_publish_edge(edge, self.build.as_ref());
        let edge_retirement_failed = self
            .edgeinstant
            .as_mut()
            .is_some_and(|store| store.retire_edge_replacements(entries, write_edge).is_err());
        let (mut bindings, edge_refused) = reconcile_store(
            self.edgeinstant.as_mut(),
            self.build.as_ref(),
            entries,
            &may_exist,
            write_edge,
            true,
        );
        let needs_build_history = entries
            .values()
            .any(|config| config.adapter == Adapter::Build)
            || self
                .build
                .as_ref()
                .is_some_and(|store| !store.associations.is_empty());
        let may_record_history =
            needs_build_history && self.build.is_some() && !build_retirement_failed;
        let edge_ready = !edge_refused
            && match history {
                Ok(true) => true,
                Ok(false) if may_record_history => record_edge_history(root, true).is_ok(),
                _ => false,
            };
        self.verified_edge_history = edge_ready || (history.is_err() && self.verified_edge_history);
        self.cleared_edge_history &= !edge_ready;
        let (build, build_refused) = reconcile_store(
            self.build.as_mut(),
            self.edgeinstant.as_ref(),
            entries,
            &may_exist,
            !build_retirement_failed,
            edge_ready,
        );
        bindings.extend(build);
        (
            bindings,
            edge_retirement_failed
                || build_retirement_failed
                || edge_refused
                || build_refused
                || (needs_build_history && !edge_ready),
        )
    }

    fn retire_build(
        &mut self,
        root: &Path,
        entries: &BTreeMap<String, VoiceConfig>,
        may_exist: impl Fn(&str) -> bool,
    ) -> (Result<bool, Refused>, bool) {
        let history = edge_history(root);
        let Some(build) = self.build.as_mut() else {
            return (history, false);
        };
        let forget_build = !self.cleared_edge_history
            && !history
                .as_ref()
                .copied()
                .unwrap_or(self.verified_edge_history);
        let edge = self.edgeinstant.as_ref();
        // A record in both stores can come from a downgraded bridge. Retire
        // that v1 identity along with any confirmed removal or replacement.
        build.stage_retirements(|id, previous| {
            forget_build
                || edge.is_some_and(|edge| edge.persisted.contains_key(id))
                || match entries.get(id) {
                    Some(config) => previous.identity != Identity::for_config(config),
                    None => !may_exist(id),
                }
        });
        if build.retiring.is_empty() {
            return (history, false);
        }
        // Clear the marker before destroying the v1 association so a crash
        // during publication cannot leave a clean-looking retired grant.
        let unmarked = if self.cleared_edge_history && matches!(history, Ok(false)) {
            Ok(())
        } else {
            record_edge_history(root, false)
        };
        self.cleared_edge_history = unmarked.is_ok() && !forget_build;
        // If the marker write failed, the v1 store can still durably remove
        // the grant. In either case publish just the retirement here, then
        // require verified history before allocating a replacement.
        build
            .associations
            .retain(|id, association| build.persisted.get(id) == Some(association));
        (unmarked.map(|()| false), build.persist().is_err())
    }
}

fn load(store: &mut Option<Store>, root: &Path, adapter: Adapter) {
    if store.is_none() {
        *store = Store::load(root, adapter).ok();
    }
}

fn may_publish_edge(edge: Option<&Store>, build: Option<&Store>) -> bool {
    edge.is_none_or(|edge| match build {
        Some(build) => build
            .retiring
            .iter()
            .all(|id| !edge.persisted.contains_key(id)),
        None => edge.persisted.keys().all(|id| id == LEGACY),
    })
}

fn reconcile_store(
    store: Option<&mut Store>,
    counterpart: Option<&Store>,
    entries: &BTreeMap<String, VoiceConfig>,
    may_exist: impl Fn(&str) -> bool,
    write_allowed: bool,
    allow_new: bool,
) -> (BTreeMap<String, Uuid>, bool) {
    let Some(store) = store else {
        return (BTreeMap::new(), true);
    };
    let withheld = entries
        .iter()
        .filter(|(id, config)| {
            config.adapter == store.adapter
                && !(store.can_bind(id, config, counterpart)
                    && (allow_new || store.matches_persisted(id, config)))
        })
        .map(|(id, _)| id.as_str())
        .collect();
    match store.reconcile(entries, may_exist, &withheld, write_allowed) {
        Ok(bindings) => (bindings, false),
        Err(_) => (store.available(entries, &withheld), true),
    }
}

struct Store {
    state_root: PathBuf,
    adapter: Adapter,
    associations: BTreeMap<String, Association>,
    /// Last durable document, including evidence of an older bridge's writes.
    persisted: BTreeMap<String, Association>,
    /// Observed switches whose prior binding has not been removed on disk.
    retiring: BTreeSet<String>,
    dirty: bool,
}

impl Store {
    fn load(state_root: &Path, adapter: Adapter) -> Result<Self, Refused> {
        let associations = open_root(state_root)?
            .as_ref()
            .map(|directory| read_document(directory, adapter).map(|document| document.entries))
            .transpose()?
            .unwrap_or_default();
        Ok(Self {
            state_root: state_root.to_owned(),
            adapter,
            persisted: associations.clone(),
            associations,
            retiring: BTreeSet::new(),
            dirty: false,
        })
    }

    fn retire_edge_replacements(
        &mut self,
        entries: &BTreeMap<String, VoiceConfig>,
        write_allowed: bool,
    ) -> Result<(), Refused> {
        self.stage_retirements(|id, _| {
            entries
                .get(id)
                .is_some_and(|config| config.adapter != Adapter::Edgeinstant)
        });
        if self.retiring.is_empty() || !write_allowed {
            return Ok(());
        }
        self.persist()
    }

    fn stage_retirements(&mut self, retire: impl Fn(&str, &Association) -> bool) {
        self.associations.retain(|id, previous| {
            if retire(id, previous) {
                self.retiring.insert(id.clone());
                self.dirty = true;
                return false;
            }
            true
        });
    }

    fn can_bind(&self, id: &str, config: &VoiceConfig, counterpart: Option<&Self>) -> bool {
        if id == LEGACY {
            return true;
        }
        match counterpart {
            Some(other) => !other.retiring.contains(id),
            // Unknown EdgeInstant history can hide a downgrade. Previously
            // verified EdgeInstant identities may still serve their own adapter.
            None => self.adapter == Adapter::Edgeinstant && self.matches_persisted(id, config),
        }
    }

    fn matches_persisted(&self, id: &str, config: &VoiceConfig) -> bool {
        self.is_persisted(id) && self.associations[id].identity == Identity::for_config(config)
    }

    fn is_persisted(&self, id: &str) -> bool {
        self.persisted
            .get(id)
            .is_some_and(|saved| self.associations.get(id) == Some(saved))
    }

    /// Keep bindings for files that may still exist, even if their entries are
    /// unavailable. Remember confirmed removals even if publication fails.
    fn reconcile(
        &mut self,
        entries: &BTreeMap<String, VoiceConfig>,
        may_exist: impl Fn(&str) -> bool,
        withheld: &BTreeSet<&str>,
        write_allowed: bool,
    ) -> Result<BTreeMap<String, Uuid>, Refused> {
        let accepted = entries
            .iter()
            .filter(|(id, config)| {
                config.adapter == self.adapter && !withheld.contains(id.as_str())
            })
            .map(|(id, config)| {
                (
                    id.clone(),
                    Association::for_config(config, self.associations.get(id)),
                )
            });
        let unavailable = self
            .associations
            .iter()
            .filter(|(id, association)| match entries.get(*id) {
                Some(config) => {
                    withheld.contains(id.as_str())
                        && association.identity == Identity::for_config(config)
                }
                None => may_exist(id),
            })
            .map(|(id, association)| (id.clone(), association.clone()));
        let next: BTreeMap<_, _> = accepted.chain(unavailable).collect();
        if self.associations != next {
            self.associations = next;
            self.dirty = true;
        }
        if write_allowed {
            self.persist()?;
        } else if self.adapter == Adapter::Edgeinstant {
            self.preserve_downgrade_evidence()?;
        }
        Ok(self.available(entries, withheld))
    }

    fn preserve_downgrade_evidence(&mut self) -> Result<(), Refused> {
        if !self.dirty {
            return Ok(());
        }
        // The v1 document could still have a stale association. Keep the
        // EdgeInstant ID as evidence, but invalidate its former grant now
        // so an intervening restart cannot restore it.
        let directory = open_root(&self.state_root)?.ok_or(Refused)?;
        let stored = read_document(&directory, self.adapter)?;
        let mut document = stored.entries;
        document.remove(LEGACY);
        for (id, saved) in &mut document {
            if self.persisted.get(id) == Some(saved) && self.associations.get(id) != Some(saved) {
                saved.binding = Uuid::new_v4();
            }
        }
        if let Some(legacy) = self.associations.get(LEGACY) {
            document.insert(LEGACY.into(), legacy.clone());
        }
        write_document(
            &directory,
            file_name(self.adapter),
            &document,
            stored.marked,
        )?;
        self.persisted = document;
        self.dirty = false;
        Ok(())
    }

    fn persist(&mut self) -> Result<(), Refused> {
        let Some(directory) = open_root(&self.state_root)? else {
            // Retain any pending retirements for when the root returns.
            return (self.associations.is_empty() && self.retiring.is_empty())
                .then_some(())
                .ok_or(Refused);
        };
        let disk = read_document(&directory, self.adapter)?;
        if self.dirty || disk.entries != self.associations {
            self.dirty = true;
            write_document(
                &directory,
                file_name(self.adapter),
                &self.associations,
                disk.marked,
            )?;
            self.dirty = false;
        }
        self.persisted.clone_from(&self.associations);
        self.retiring.clear();
        Ok(())
    }

    /// A store fault can leave verified associations available while a new or
    /// changed registration waits for its binding to be written.
    fn available(
        &self,
        entries: &BTreeMap<String, VoiceConfig>,
        withheld: &BTreeSet<&str>,
    ) -> BTreeMap<String, Uuid> {
        entries
            .iter()
            .filter(|(id, config)| {
                config.adapter == self.adapter
                    && self.is_persisted(id)
                    && !withheld.contains(id.as_str())
            })
            .map(|(id, _)| (id.clone(), self.associations[id].binding))
            .collect()
    }
}

fn file_name(adapter: Adapter) -> &'static str {
    match adapter {
        Adapter::Edgeinstant => FILE_NAME,
        Adapter::Build => V1_FILE_NAME,
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Identity {
    EdgeinstantPort(u16),
    EdgeinstantSocket(PathBuf),
    BuildPort(u16),
    BuildSocket(PathBuf),
}

impl Identity {
    fn for_config(config: &VoiceConfig) -> Self {
        match (config.adapter, &config.endpoint) {
            (Adapter::Edgeinstant, Endpoint::Port(port)) => Self::EdgeinstantPort(*port),
            (Adapter::Edgeinstant, Endpoint::Socket(path)) => Self::EdgeinstantSocket(path.clone()),
            (Adapter::Build, Endpoint::Port(port)) => Self::BuildPort(*port),
            (Adapter::Build, Endpoint::Socket(path)) => Self::BuildSocket(path.clone()),
        }
    }

    fn is_valid(&self, adapter: Adapter) -> bool {
        let endpoint = match (self, adapter) {
            (Self::EdgeinstantPort(port), Adapter::Edgeinstant)
            | (Self::BuildPort(port), Adapter::Build) => Endpoint::Port(*port),
            (Self::EdgeinstantSocket(path), Adapter::Edgeinstant)
            | (Self::BuildSocket(path), Adapter::Build) => Endpoint::Socket(path.clone()),
            _ => return false,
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
    fn for_config(config: &VoiceConfig, previous: Option<&Self>) -> Self {
        let identity = Identity::for_config(config);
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

#[derive(Default)]
struct StoredDocument {
    entries: BTreeMap<String, Association>,
    marked: bool,
}

fn edge_history(root: &Path) -> Result<bool, Refused> {
    let Some(directory) = open_root(root)? else {
        return Ok(false);
    };
    Ok(read_document(&directory, Adapter::Edgeinstant)?.marked)
}

fn record_edge_history(root: &Path, marked: bool) -> Result<(), Refused> {
    let directory = open_root(root)?.ok_or(Refused)?;
    let document = read_document(&directory, Adapter::Edgeinstant)?;
    write_document(&directory, FILE_NAME, &document.entries, marked)
}

fn read_document(directory: &File, adapter: Adapter) -> Result<StoredDocument, Refused> {
    let Some(file) = open_document(directory, file_name(adapter))? else {
        return Ok(StoredDocument::default());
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
    Ok(StoredDocument {
        entries: document.validate(adapter)?,
        marked: adapter == Adapter::Edgeinstant && bytes.ends_with(EDGE_HISTORY),
    })
}

impl Document<BTreeMap<String, Association>> {
    fn validate(self, adapter: Adapter) -> Result<BTreeMap<String, Association>, Refused> {
        if self.version != 1 || self.entries.len() > MAX_ENTRIES {
            return Err(Refused);
        }
        let mut bindings = BTreeSet::new();
        for (id, entry) in &self.entries {
            if !(valid_id(id)
                && (adapter == Adapter::Edgeinstant || id != LEGACY)
                && entry.identity.is_valid(adapter)
                && bindings.insert(entry.binding))
            {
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

fn open_document(directory: &File, file_name: &str) -> Result<Option<File>, Refused> {
    let file = match fs::openat(directory, file_name, READ_FLAGS, Mode::empty()) {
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
    file_name: &str,
    entries: &BTreeMap<String, Association>,
    mark_edge_history: bool,
) -> Result<(), Refused> {
    let mut bytes = serde_json::to_vec(&Document {
        version: 1,
        entries,
    })
    .map_err(|_| Refused)?;
    if mark_edge_history {
        bytes.extend_from_slice(EDGE_HISTORY);
    }
    if bytes.len() as u64 > MAX_BYTES {
        return Err(Refused);
    }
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
    let result = publish(directory, file_name, &temporary, file, permissions, &bytes);
    if result.is_err() {
        let _ = fs::unlinkat(directory, temporary.as_str(), AtFlags::empty());
    }
    result
}

fn publish(
    directory: &File,
    file_name: &str,
    temporary: &str,
    mut file: File,
    permissions: Mode,
    bytes: &[u8],
) -> Result<(), Refused> {
    fs::fchmod(&file, permissions).map_err(|_| Refused)?;
    file.write_all(bytes).map_err(|_| Refused)?;
    file.sync_all().map_err(|_| Refused)?;
    #[cfg(test)]
    if tests::publication_refused(file_name) {
        return Err(Refused);
    }
    fs::renameat(directory, temporary, directory, file_name).map_err(|_| Refused)?;
    directory.sync_all().map_err(|_| Refused)
}

#[cfg(test)]
mod tests;
