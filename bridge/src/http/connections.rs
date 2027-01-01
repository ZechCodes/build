//! Local configuration, separate from issuer acknowledgement and device secrets.
//! Only the daemon imports the service environment. A CLI read before first
//! startup must not accidentally commit the shell's (usually empty) environment.
use std::fs::OpenOptions;
use std::io::{ErrorKind, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::discovery::CanonicalOrigin;
use super::endpoint_state::{persist_bytes, StateTransaction};
use super::settings::{HttpSettings, OriginMode};

pub mod cli;
pub mod live;

const FILE: &str = "connections.json";
const LIMIT: u64 = 65536;
const IMPORT_WARNING: &str = "Saved HTTPS settings take precedence. Changing or removing BRIDGE_HTTP_* has no effect. Use build-bridge connections to check or change the listener.";

// Compare against the original import even after local edits. Keep no extra
// copies of the TLS paths, including when a profile is later removed.
fn environment_digest(lookup: impl Fn(&str) -> Option<String>) -> Option<[u8; 32]> {
    let mut digest = None;
    for name in [
        "BRIDGE_HTTP_ENABLED",
        "BRIDGE_HTTP_BIND",
        "BRIDGE_HTTP_ORIGIN",
        "BRIDGE_HTTP_ALLOWED_ORIGINS",
        "BRIDGE_HTTP_TLS_CERT",
        "BRIDGE_HTTP_TLS_KEY",
    ] {
        if let Some(value) = lookup(name) {
            let hash = digest.get_or_insert_with(Sha256::new);
            hash.update(name);
            hash.update((value.len() as u64).to_be_bytes());
            hash.update(value);
        }
    }
    digest.map(|hash| hash.finalize().into())
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Direct {
    pub id: String,
    pub enabled: bool,
    pub settings: HttpSettings,
    pub ca: Option<PathBuf>,
    // Only the first daemon import sets this. An edit builds a strict route.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub imported: bool,
}

impl Direct {
    pub(crate) fn issuer_warning(&self) -> String {
        format!(
            "Warning: the imported HTTPS certificate chain does not reach a trusted CA. To verify it, run build-bridge connections edit {} --ca /absolute/path/to/root.pem --accept-direct",
            self.id
        )
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Connections {
    version: u32,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    imported_environment: Option<[u8; 32]>,
    pub mode: OriginMode,
    pub direct: Vec<Direct>,
}

impl Connections {
    pub fn initialize(
        root: &Path,
        lookup: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, String> {
        Self::initialize_reporting(root, lookup, |message| eprintln!("{message}"))
    }

    pub fn install_warning(root: &Path, env: &[(String, String)]) -> Option<&'static str> {
        (env.iter().any(|(key, _)| key.starts_with("BRIDGE_HTTP_"))
            && root.join(FILE).symlink_metadata().is_ok())
        .then_some(IMPORT_WARNING)
    }

    fn initialize_reporting(
        root: &Path,
        lookup: impl Fn(&str) -> Option<String>,
        warn: impl FnOnce(&str),
    ) -> Result<Self, String> {
        let current = Self::load(root)?;
        let imported_environment = environment_digest(&lookup);
        if current.revision != 0 {
            if current.imported_environment != imported_environment {
                warn(IMPORT_WARNING);
            }
            return Ok(current);
        }
        let mode = OriginMode::resolve(|name| lookup(name).is_some());
        let direct = match mode {
            OriginMode::Hosted => Vec::new(),
            OriginMode::Personal => import(lookup)?.into_iter().collect(),
        };
        let mut imported = Self {
            mode,
            direct,
            imported_environment,
            ..current
        };
        if imported.active().is_none() && imported.validate_profile().is_err() {
            imported.direct.clear();
        }
        match imported.commit(root) {
            Ok(()) => imported.revision = 1,
            Err(_)
                if mode == OriginMode::Hosted
                    && root
                        .join(FILE)
                        .symlink_metadata()
                        .is_err_and(|error| error.kind() == ErrorKind::NotFound) =>
            {
                warn("Could not save initial HTTPS settings. Continuing with hosted HTTPS and retrying the import on next startup.");
            }
            Err(error) => return Err(error),
        }
        Ok(imported)
    }

    pub fn active(&self) -> Option<&Direct> {
        self.direct.iter().find(|address| address.enabled)
    }

    pub fn load(root: &Path) -> Result<Self, String> {
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(root.join(FILE))
        {
            Ok(file) => file,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                return Ok(Self {
                    version: 1,
                    revision: 0,
                    imported_environment: None,
                    mode: OriginMode::Hosted,
                    direct: Vec::new(),
                })
            }
            Err(_) => return Err("cannot open connection settings".into()),
        };
        let meta = file
            .metadata()
            .map_err(|_| "cannot inspect connection settings")?;
        if !meta.is_file()
            || meta.nlink() != 1
            || meta.uid() != rustix::process::geteuid().as_raw()
            || meta.mode() & 0o077 != 0
        {
            return Err("connection settings require a private, owner-owned regular file".into());
        }
        let mut bytes = Vec::new();
        file.take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "cannot read connection settings")?;
        if bytes.len() as u64 > LIMIT {
            return Err("connection settings exceed 64KiB".into());
        }
        let stored: Self =
            serde_json::from_slice(&bytes).map_err(|_| "invalid connection settings")?;
        stored.validate()?;
        Ok(stored)
    }

    fn validate(&self) -> Result<(), String> {
        if self.version != 1 || self.revision == 0 {
            return Err("unsupported connection settings version or revision".into());
        }
        if self.direct.len() > 1 || self.mode == OriginMode::Hosted && !self.direct.is_empty() {
            return Err("only one HTTPS address is supported".into());
        }
        self.validate_profile()
    }

    fn validate_profile(&self) -> Result<(), String> {
        if let Some(route) = self.direct.first() {
            let settings = &route.settings;
            if uuid::Uuid::parse_str(&route.id).is_err()
                || settings.bind.port() == 0
                || !settings.tls_cert.is_absolute()
                || !settings.tls_key.is_absolute()
                || route.ca.as_ref().is_some_and(|path| !path.is_absolute())
            {
                return Err("invalid direct HTTPS settings".into());
            }
            CanonicalOrigin::parse(&settings.origin).map_err(|_| "invalid HTTPS address")?;
            if let Some(allowed) = &settings.allowed_origins {
                if !(1..=16).contains(&allowed.len())
                    || allowed.iter().any(|s| CanonicalOrigin::parse(s).is_err())
                {
                    return Err("invalid HTTPS application origins".into());
                }
            }
        }
        Ok(())
    }

    // Serialize only the final revision check and durable rename. No prompts,
    // filesystem probes of certificate paths or network calls under this lock.
    pub fn commit(&self, root: &Path) -> Result<(), String> {
        crate::private_dir::create_all(root).map_err(|_| "cannot create bridge state directory")?;
        let directory =
            std::fs::metadata(root).map_err(|_| "cannot inspect bridge state directory")?;
        if directory.uid() != rustix::process::geteuid().as_raw() || directory.mode() & 0o022 != 0 {
            return Err("connection settings require a trusted bridge state directory".into());
        }
        let path = root.join(FILE);
        let _lock = StateTransaction::begin(&path)?;
        if Self::load(root)?.revision != self.revision {
            return Err("connection settings changed, list and try again".into());
        }
        let mut next = self.clone();
        next.revision = self
            .revision
            .checked_add(1)
            .ok_or("connection revision exhausted")?;
        next.validate()?;
        let bytes = serde_json::to_vec(&next).map_err(|_| "cannot encode connection settings")?;
        if bytes.len() as u64 > LIMIT {
            return Err("connection settings exceed 64KiB".into());
        }
        persist_bytes(&path, &bytes)
    }
}

fn import(lookup: impl Fn(&str) -> Option<String>) -> Result<Option<Direct>, String> {
    let enabled = HttpSettings::resolve(&lookup)?;
    // Retain complete disabled profiles for editing. A partial disabled
    // environment still reserves the personal slot, even without a profile.
    let (mut settings, enabled) = match enabled {
        Some(settings) => (settings, true),
        None => {
            let Ok(Some(settings)) = HttpSettings::resolve(|name| match name {
                "BRIDGE_HTTP_ENABLED" => Some("true".into()),
                _ => lookup(name),
            }) else {
                return Ok(None);
            };
            (settings, false)
        }
    };
    // Keep the configured path, including ACME symlinks, across restarts.
    let absolute =
        |path| std::path::absolute(path).map_err(|_| "cannot resolve HTTPS file location");
    settings.tls_cert = absolute(settings.tls_cert)?;
    settings.tls_key = absolute(settings.tls_key)?;
    Ok(Some(Direct {
        id: uuid::Uuid::new_v4().to_string(),
        enabled,
        settings,
        ca: None,
        imported: true,
    }))
}

#[cfg(all(test, unix))]
mod tests;
