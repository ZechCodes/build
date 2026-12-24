//! Files an agent made itself, filed on a task (#116).
//!
//! An agent proves a claim with a screenshot, a recording or a log it just
//! produced, and before this it could only list the paths in its text — which
//! nobody reading the task from the app, least of all from a phone, can open.
//! So an agent's `create_task` and `comment_task` take a file by its full
//! path on this machine, and the bridge copies it into the attachment store at
//! intake, exactly as a user's upload is saved: the task holds the bytes, and
//! the agent clearing out its scratch folder takes nothing off the task.
//!
//! Only the agent's tools come through here. A path from a CLIENT is hostile
//! input and stays fenced to the store (`attachments.rs`); an agent already
//! reads this disk through its own shell, so where a file lives is not policed
//! (#116 review). What IS policed is what the bridge does with it:
//!
//! - It is opened once, without following a link and without blocking, and
//!   everything after that asks the open handle: a path swapped for a link or
//!   a FIFO between a look and a read has nothing to swap, and a FIFO named
//!   `run.log` is refused rather than waited on.
//! - It is read once. The bytes read are the bytes checked and the bytes
//!   stored: a handle does not freeze a file another writer truncates or
//!   rewrites in place, so the copy never goes back to it.
//! - Any regular file with something in it is taken. Its bytes, not its name,
//!   decide whether a reader draws it or saves it (`AttachmentAuthor::Agent`).
//! - Every file of a call is opened and checked before any is copied, so a
//!   refused call leaves the store as it found it.
//!
//! An absolute path is always the file at that path. A path that names an
//! attachment already in the store — or, relatively, one the user sent the
//! agent — is passed through untouched, as it always was.

use super::AppState;
use crate::app::conversations::{
    sanitize_attachment_name, write_attachment, ATTACHMENTS_PER_MESSAGE_MAX,
};
use crate::app::sha256_hex;
use serde_json::{json, Value};
use std::fs::File;
use std::io::Read;
use std::path::Path;

/// The largest file an agent may attach. Recordings are the reason it is well
/// past a user upload's cap: a user's file crosses the DataChannel in one
/// message, and an agent's is read back in pieces (`tasks.attachment` ranges).
pub const AGENT_ATTACHMENT_MAX_BYTES: u64 = 50 * 1_048_576;

/// One entry of a call, after it has been checked and before anything is
/// copied.
pub(in crate::app) enum Intake {
    /// Already an attachment: handed on as it came.
    PassThrough(Value),
    /// A file the agent made, read and checked, waiting to be stored: the
    /// bytes here are the ones that passed.
    Copy {
        entry: Value,
        path: String,
        content: Vec<u8>,
    },
}

impl AppState {
    /// The attachments an agent's task tool named, with every file the agent
    /// made copied into the store and renamed to the copy. What comes out is
    /// what `parse_task_attachments` reads, the same as a client's list.
    ///
    /// All or nothing: the count, and that every file is a regular one, not
    /// empty and within the cap, are checked before the first copy is written.
    /// A call holds at most ten files of at most 50 MB each in memory until
    /// they are stored.
    pub(in crate::app) fn take_in_agent_files(
        &self,
        listed: &[Value],
    ) -> Result<Vec<Value>, String> {
        self.store_agent_files(self.prepare_agent_files(listed)?)
    }

    pub(super) fn prepare_agent_files(&self, listed: &[Value]) -> Result<Vec<Intake>, String> {
        if listed.len() > ATTACHMENTS_PER_MESSAGE_MAX {
            return Err(format!(
                "Build cannot attach more than {ATTACHMENTS_PER_MESSAGE_MAX} files at once."
            ));
        }
        let checked = listed
            .iter()
            .map(|entry| self.check_agent_file(entry))
            .collect::<Result<Vec<_>, _>>()?;
        #[cfg(test)]
        between_check_and_copy::run();
        Ok(checked)
    }

    pub(super) fn store_agent_files(&self, checked: Vec<Intake>) -> Result<Vec<Value>, String> {
        checked
            .into_iter()
            .map(|intake| self.copy_in(intake))
            .collect()
    }

    fn check_agent_file(&self, entry: &Value) -> Result<Intake, String> {
        let Some(path) = entry.get("path").and_then(Value::as_str) else {
            return Err("Build cannot attach a file without its path.".to_string());
        };
        let source = Path::new(path);
        if !source.is_absolute() {
            // Relative is only ever an attachment the agent was sent, named
            // against its checkout; the bridge does not guess at a folder.
            return self
                .resolve_task_attachment(path)
                .map(|_| Intake::PassThrough(entry.clone()))
                .map_err(|_| format!("Build cannot attach {path}: give the file's full path."));
        }
        if self.names_a_stored_file(source) {
            return Ok(Intake::PassThrough(entry.clone()));
        }
        Ok(Intake::Copy {
            entry: entry.clone(),
            path: path.to_string(),
            content: checked_agent_file(path)?,
        })
    }

    /// Whether an absolute path names a file in the store itself — its folder
    /// is the store's. Never by leaf alone: a file elsewhere that happens to
    /// share a stored file's name is a different file.
    fn names_a_stored_file(&self, source: &Path) -> bool {
        let folder = |path: &Path| std::fs::canonicalize(path).ok();
        let store = folder(&self.local_attachments_dir());
        let parent = source.parent().and_then(folder);
        store.is_some() && store == parent && source.is_file()
    }

    fn copy_in(&self, intake: Intake) -> Result<Value, String> {
        match intake {
            Intake::PassThrough(entry) => Ok(entry),
            Intake::Copy {
                entry,
                path,
                content,
            } => self.store_file(entry, &path, &content),
        }
    }

    fn store_file(&self, entry: Value, path: &str, content: &[u8]) -> Result<Value, String> {
        let leaf = sanitize_attachment_name(path);
        let stored = format!("{}-{leaf}", &sha256_hex(content)[..12]);
        let home = self.local_attachments_dir();
        write_attachment(&home, &stored, content)?;
        let mut taken = entry.clone();
        taken["path"] = json!(home.join(&stored).display().to_string());
        let named = entry
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(|name| !name.trim().is_empty());
        if !named {
            // The file's own name, not the leaf it is stored under.
            taken["name"] = json!(path);
        }
        Ok(taken)
    }
}

/// Open the file an agent named, check from the handle that it is a regular
/// one, and read it once: the bytes answered are within the cap and not empty.
/// They are what is stored.
pub(in crate::app) fn checked_agent_file(path: &str) -> Result<Vec<u8>, String> {
    let mut file =
        open_without_following(Path::new(path)).map_err(|error| unopenable(path, &error))?;
    let metadata = file.metadata().map_err(|_| cannot_be_read(path))?;
    if metadata.is_dir() {
        return Err(format!(
            "Build cannot attach {path}: it is a folder, not a file."
        ));
    }
    if !metadata.is_file() {
        return Err(format!(
            "Build cannot attach {path}: it is not a regular file."
        ));
    }
    if metadata.len() > AGENT_ATTACHMENT_MAX_BYTES {
        // Refused before reading a byte of it.
        return Err(over_the_cap());
    }
    let content = read_capped(&mut file).map_err(|_| cannot_be_read(path))?;
    // The length the handle reported is only a hint: the file may have
    // changed since, so the bytes in hand are what is measured.
    if content.len() as u64 > AGENT_ATTACHMENT_MAX_BYTES {
        return Err(over_the_cap());
    }
    if content.is_empty() {
        return Err(format!("Build cannot attach {path}: it is empty."));
    }
    Ok(content)
}

/// The one open. No link is followed, so the file checked is the file named;
/// and it never blocks, so a FIFO answers at once and is then refused by the
/// handle's own type.
#[cfg(unix)]
fn open_without_following(source: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(source)
}

#[cfg(not(unix))]
fn open_without_following(source: &Path) -> std::io::Result<File> {
    File::open(source)
}

fn over_the_cap() -> String {
    format!(
        "Build cannot attach a file larger than {} MB.",
        AGENT_ATTACHMENT_MAX_BYTES / 1_048_576
    )
}

fn cannot_be_read(path: &str) -> String {
    format!("Build cannot attach {path}: it cannot be read.")
}

fn unopenable(path: &str, error: &std::io::Error) -> String {
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::ELOOP) {
        return format!("Build cannot attach {path}: it is a link, not a file.");
    }
    match error.kind() {
        std::io::ErrorKind::NotFound => {
            format!("Build cannot attach {path}: there is no file there.")
        }
        _ => cannot_be_read(path),
    }
}

/// The whole file, and at most one byte past the cap, so a file that grows
/// under the read is caught without reading all of it.
fn read_capped(file: &mut File) -> std::io::Result<Vec<u8>> {
    let mut content = Vec::new();
    file.take(AGENT_ATTACHMENT_MAX_BYTES + 1)
        .read_to_end(&mut content)?;
    Ok(content)
}

/// A test's hand between the check and the copy: what a writer racing the
/// intake can do to a file there, a test does there, without timing.
#[cfg(test)]
pub(in crate::app) mod between_check_and_copy {
    use std::cell::RefCell;

    thread_local! {
        static HOOK: RefCell<Option<Box<dyn FnOnce()>>> = RefCell::new(None);
    }

    pub(in crate::app) fn set(hook: impl FnOnce() + 'static) {
        HOOK.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
    }

    pub(super) fn run() {
        if let Some(hook) = HOOK.with(|slot| slot.borrow_mut().take()) {
            hook();
        }
    }
}
