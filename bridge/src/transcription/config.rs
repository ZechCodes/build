//! This machine's transcription settings, in one owner-only file.
//!
//! They live apart from `config.json` because that file, and the copy it
//! keeps of itself, are created with ordinary permissions and this one holds
//! a server key. The key is written here and read by the server transcriber;
//! [`SettingsView`] says only whether there is one.

use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::fs::{self, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const FILE_NAME: &str = "transcription.json";
const MAX_FILE_BYTES: u64 = 64 * 1024;
const MAX_FIELD_BYTES: usize = 2048;
const MAX_ARGUMENTS: usize = 64;

/// When a recording becomes text instead of being sent as sound.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    #[default]
    Off,
    /// Only for a model that does not accept recordings.
    WhenNeeded,
    Always,
}

/// Which transcriber runs. Each keeps its own settings while another is chosen.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TranscriberKind {
    /// An OpenAI-compatible `/v1/audio/transcriptions` server.
    #[default]
    Server,
    /// A program on this machine.
    Command,
    /// Build's own engine, once it is installed.
    BuiltIn,
}

/// A server key. Its `Debug` never prints it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub(super) struct ServerKey(String);

impl ServerKey {
    pub(super) fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for ServerKey {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("ServerKey(..)")
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ServerSettings {
    /// The base URL as entered, with or without its `/v1`.
    pub url: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) key: Option<ServerKey>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct CommandSettings {
    /// Full path of the program.
    pub program: String,
    /// `{audio}` in an argument is the recording's path; without one, the path
    /// is added as the last argument.
    pub args: Vec<String>,
}

/// Everything the file holds.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub mode: Mode,
    pub transcriber: TranscriberKind,
    pub server: ServerSettings,
    pub command: CommandSettings,
}

/// What a client may know.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SettingsView {
    pub mode: Mode,
    pub transcriber: TranscriberKind,
    /// The chosen transcriber has all it needs to run.
    pub ready: bool,
    pub server: ServerView,
    pub command: CommandSettings,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerView {
    pub url: String,
    pub model: String,
    /// A key is stored. The key itself is never answered.
    pub key_set: bool,
}

/// A change. What is absent stays as it is.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsUpdate {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<Mode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcriber: Option<TranscriberKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<ServerUpdate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<CommandSettings>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServerUpdate {
    pub url: String,
    pub model: String,
    /// Absent keeps the stored key while the server stays the same one, and
    /// empty removes it. A key never follows to another server by itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

impl std::fmt::Debug for ServerUpdate {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ServerUpdate")
            .field("url", &self.url)
            .field("model", &self.model)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SettingsError {
    #[error("The server address must start with http:// or https:// and hold no name, password, query or fragment.")]
    ServerUrl,
    #[error("Enter the model name the server expects.")]
    ServerModel,
    #[error("The server key holds characters a key cannot have.")]
    ServerKey,
    #[error("A key can only be sent over https, or to a server on this machine.")]
    KeyNeedsHttps,
    #[error("Enter the full path of the program, starting with /.")]
    CommandProgram,
    #[error("The command has too many arguments, or one that is too long.")]
    CommandArguments,
    #[error("Set up a transcriber before turning transcription on.")]
    NotReady,
    #[error("The transcription settings could not be saved on this machine.")]
    NotSaved,
}

impl Settings {
    /// Whether the chosen transcriber has all it needs.
    pub fn ready(&self, engine_installed: bool) -> bool {
        match self.transcriber {
            TranscriberKind::Server => !self.server.url.is_empty(),
            TranscriberKind::Command => !self.command.program.is_empty(),
            TranscriberKind::BuiltIn => engine_installed,
        }
    }

    pub fn view(&self, engine_installed: bool) -> SettingsView {
        SettingsView {
            mode: self.mode,
            transcriber: self.transcriber,
            ready: self.ready(engine_installed),
            server: ServerView {
                url: self.server.url.clone(),
                model: self.server.model.clone(),
                key_set: self.server.key.is_some(),
            },
            command: self.command.clone(),
        }
    }

    fn updated(
        &self,
        update: SettingsUpdate,
        engine_installed: bool,
    ) -> Result<Self, SettingsError> {
        let next = Self {
            mode: update.mode.unwrap_or(self.mode),
            transcriber: update.transcriber.unwrap_or(self.transcriber),
            server: match update.server {
                Some(server) => self.server.updated(server)?,
                None => self.server.clone(),
            },
            command: match update.command {
                Some(command) => command.checked()?,
                None => self.command.clone(),
            },
        };
        if next.mode != Mode::Off && !next.ready(engine_installed) {
            return Err(SettingsError::NotReady);
        }
        Ok(next)
    }
}

impl ServerSettings {
    fn updated(&self, update: ServerUpdate) -> Result<Self, SettingsError> {
        let url = update.url.trim().trim_end_matches('/').to_owned();
        let model = update.model.trim().to_owned();
        if url.is_empty() {
            return Ok(Self {
                model,
                ..Self::default()
            });
        }
        let address = server_url(&url).ok_or(SettingsError::ServerUrl)?;
        if model.is_empty() || !plain(&model) {
            return Err(SettingsError::ServerModel);
        }
        let key = match update.key.as_deref().map(str::trim) {
            Some("") => None,
            Some(key) => Some(ServerKey(checked_key(key)?)),
            None => self.key.clone().filter(|_| self.is_at(&address)),
        };
        if key.is_some() && !keeps_a_key_private(&address) {
            return Err(SettingsError::KeyNeedsHttps);
        }
        Ok(Self { url, model, key })
    }

    fn is_at(&self, address: &Url) -> bool {
        server_url(&self.url).is_some_and(|stored| stored.origin() == address.origin())
    }

    /// Where recordings are posted.
    pub(super) fn endpoint(&self) -> Option<Url> {
        let mut url = server_url(&self.url)?;
        let base = url.path().trim_end_matches('/').to_owned();
        let version = if base.ends_with("/v1") { "" } else { "/v1" };
        url.set_path(&format!("{base}{version}/audio/transcriptions"));
        Some(url)
    }
}

impl CommandSettings {
    fn checked(self) -> Result<Self, SettingsError> {
        let program = self.program.trim().to_owned();
        if !program.is_empty() && !(program.starts_with('/') && plain(&program)) {
            return Err(SettingsError::CommandProgram);
        }
        let fits =
            |argument: &String| argument.len() <= MAX_FIELD_BYTES && !argument.contains('\0');
        if self.args.len() > MAX_ARGUMENTS || !self.args.iter().all(fits) {
            return Err(SettingsError::CommandArguments);
        }
        Ok(Self {
            program,
            args: self.args,
        })
    }
}

fn server_url(text: &str) -> Option<Url> {
    let url = Url::parse(text).ok().filter(|_| plain(text))?;
    let bare = url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    (matches!(url.scheme(), "http" | "https") && url.has_host() && bare).then_some(url)
}

/// Encrypted on the way, or never leaving this machine.
fn keeps_a_key_private(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default();
    let address = host.trim_start_matches('[').trim_end_matches(']');
    url.scheme() == "https"
        || host == "localhost"
        || address
            .parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_loopback())
}

fn checked_key(key: &str) -> Result<String, SettingsError> {
    let usable = key.len() <= MAX_FIELD_BYTES && key.bytes().all(|byte| byte.is_ascii_graphic());
    usable
        .then(|| key.to_owned())
        .ok_or(SettingsError::ServerKey)
}

/// Short text with nothing in it that could end a header or a line.
fn plain(text: &str) -> bool {
    text.len() <= MAX_FIELD_BYTES && !text.chars().any(char::is_control)
}

/// The settings in memory, and the file they are kept in.
pub struct SettingsStore {
    path: PathBuf,
    current: Mutex<Settings>,
}

impl SettingsStore {
    /// A missing, unreadable or unsafe file leaves transcription off.
    pub fn open(state_root: &Path) -> Self {
        let path = state_root.join(FILE_NAME);
        let current = Mutex::new(load(&path).unwrap_or_default());
        Self { path, current }
    }

    pub fn settings(&self) -> Settings {
        self.current.lock().unwrap().clone()
    }

    /// Check and save a change, then use it. A refused or unsaved change
    /// leaves the settings as they were.
    pub fn update(
        &self,
        update: SettingsUpdate,
        engine_installed: bool,
    ) -> Result<Settings, SettingsError> {
        let mut current = self.current.lock().unwrap();
        let next = current.updated(update, engine_installed)?;
        save(&self.path, &next).map_err(|_| SettingsError::NotSaved)?;
        current.clone_from(&next);
        Ok(next)
    }
}

fn load(path: &Path) -> Option<Settings> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    if !owner_only(&file.metadata().ok()?) {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES).read_to_end(&mut bytes).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn owner_only(metadata: &Metadata) -> bool {
    metadata.is_file()
        && metadata.uid() == rustix::process::geteuid().as_raw()
        && metadata.nlink() == 1
        && metadata.mode() & 0o7177 == 0
}

/// Replace the file whole. The new one is owner-only from its first byte.
fn save(path: &Path, settings: &Settings) -> io::Result<()> {
    let bytes = serde_json::to_vec_pretty(settings)?;
    if let Some(parent) = path.parent() {
        crate::private_dir::create_all(parent)?;
    }
    let staged = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    let written = write_owner_only(&staged, &bytes).and_then(|()| fs::rename(&staged, path));
    if written.is_err() {
        let _ = fs::remove_file(&staged);
    }
    written
}

fn write_owner_only(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

#[cfg(test)]
#[path = "config_tests.rs"]
mod tests;
