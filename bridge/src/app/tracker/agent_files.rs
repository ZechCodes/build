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
use crate::api::ApiError;
use crate::app::conversations::{
    attachment_leaf, fresh_attachment_leaf, prepare_attachment_checkout, sanitize_attachment_name,
    AttachmentAuthor, ATTACHMENTS_DIR, ATTACHMENTS_PER_MESSAGE_MAX,
};
use crate::app::mcp::McpConversationGeneration;
use crate::app::AgentSender;
use crate::mcp::BridgeAction;
use crate::scoped_upload::{Destination, StagedFile};
use crate::staging_ledger::StagingLedger;
use crate::thread::MessageAttachment;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub const AGENT_ATTACHMENT_MAX_BYTES: u64 = crate::scoped_upload::MAX_UPLOAD_BYTES;
const COPY_CHUNK_BYTES: usize = 256 * 1024;

/// Resolve only identities and homes under the app lock. The MCP control
/// worker gives its writer turn back while opening, copying and syncing.
pub(in crate::app) struct AgentFilePlan {
    ledger: StagingLedger,
    local: PathBuf,
    recipients: Vec<(McpConversationGeneration, Option<PathBuf>)>,
    entries: Vec<Value>,
}

/// A deferred commit-anchor check may keep the staging files until settlement.
/// Keep an intake error here as well. Replaying a committed secret-bearing
/// action must still succeed after the agent removed its source file.
#[derive(Default, Clone)]
pub(in crate::app) struct AgentFiles(Option<Result<Arc<Batch>, String>>);

struct Batch {
    plan: AgentFilePlan,
    copies: Mutex<Vec<StagedCopy>>,
}

struct StagedCopy {
    root: PathBuf,
    staged: StagedFile,
    clone_primary: bool,
    size: u64,
}

impl AgentFilePlan {
    pub(in crate::app) fn listed(action: &BridgeAction) -> &[Value] {
        match action {
            BridgeAction::TrackerWithWaitingOn { wrapped, .. } => Self::listed(wrapped),
            BridgeAction::TrackerCreateTaskWithSecrets(write)
            | BridgeAction::TrackerCommentTaskWithSecrets(write) => Self::listed(&write.mutation),
            BridgeAction::TrackerCreateTask { attachments, .. }
            | BridgeAction::TrackerCommentTask { attachments, .. }
            | BridgeAction::TrackerReviewCommentTask { attachments, .. }
            | BridgeAction::PostThreadMessage { attachments, .. }
            | BridgeAction::MessageAgent { attachments, .. } => attachments,
            _ => &[],
        }
    }

    pub(in crate::app) fn capture(
        app: &AppState,
        sender: AgentSender<'_>,
        action: &BridgeAction,
    ) -> Result<Self, String> {
        let listed = Self::listed(action);
        if listed.len() > ATTACHMENTS_PER_MESSAGE_MAX {
            return Err(format!(
                "Build cannot attach more than {ATTACHMENTS_PER_MESSAGE_MAX} files at once."
            ));
        }
        let mut recipients = Vec::new();
        let mut add_recipient = |entity: &str, agent: &str| -> Result<(), String> {
            app.agent_message_attachment_destination(entity, agent)?;
            let generation = app.mcp_conversation_generation(entity, agent)?;
            recipients.push((generation, app.attachment_homes(entity)?.worktree));
            Ok(())
        };
        match action {
            BridgeAction::PostThreadMessage { .. } => {
                add_recipient(sender.entity_id, sender.agent_id)?
            }
            BridgeAction::MessageAgent { agent_id, .. } => {
                let target = app.reachable_agent("message_agent", sender, agent_id)?;
                app.refuse_self_send(&app.agent_requester(sender)?, &target, agent_id)?;
                add_recipient(sender.entity_id, sender.agent_id)?;
                add_recipient(&target, agent_id)?;
            }
            _ => {}
        }
        Ok(Self {
            ledger: StagingLedger::for_process(&app.state_root),
            local: app.local_attachments_dir(),
            recipients,
            entries: listed.to_vec(),
        })
    }

    pub(in crate::app) fn stage(mut self) -> AgentFiles {
        let result = self.copy_files().map(|copies| {
            Arc::new(Batch {
                plan: self,
                copies: Mutex::new(copies),
            })
        });
        AgentFiles(Some(result))
    }

    fn copy_files(&mut self) -> Result<Vec<StagedCopy>, String> {
        let sources = self
            .entries
            .iter()
            .map(|entry| Source::open(entry, &self.local))
            .collect::<Result<Vec<_>, _>>()?;
        let mut copies = Vec::new();
        // A staged copy is invisible to filesystem lookups until the whole
        // batch is ready. Reserve one leaf across all homes per entry.
        let mut selected = HashSet::new();
        let mut buffer = vec![0; COPY_CHUNK_BYTES];
        for (entry, source) in self.entries.iter_mut().zip(sources) {
            let mut homes = Vec::new();
            if !source.stored {
                homes.push(self.local.clone());
            }
            for home in self.recipients.iter().filter_map(|(_, home)| home.as_ref()) {
                if !homes.contains(home) {
                    homes.push(home.clone());
                }
            }
            if !homes.is_empty() {
                copies.extend(source.stage(
                    entry,
                    &self.local,
                    homes,
                    &self.ledger,
                    &mut buffer,
                    &mut selected,
                )?);
            }
        }
        Ok(copies)
    }

    fn revalidate(&self, app: &AppState) -> Result<(), String> {
        for (recipient, home) in &self.recipients {
            recipient.guard(app)?;
            app.agent_message_attachment_destination(&recipient.entity_id, &recipient.agent_id)?;
            if app.attachment_homes(&recipient.entity_id)?.worktree != *home {
                return Err("The conversation checkout changed. Attach the files again.".into());
            }
        }
        if app.local_attachments_dir() != self.local {
            return Err("The attachment store changed. Attach the files again.".into());
        }
        Ok(())
    }
}

impl AgentFiles {
    #[cfg(any(test, feature = "testing"))]
    pub(in crate::app) fn inline(
        app: &AppState,
        entity_id: &str,
        agent_id: &str,
        action: &BridgeAction,
    ) -> Self {
        if AgentFilePlan::listed(action).is_empty() {
            return Self::default();
        }
        match AgentFilePlan::capture(
            app,
            AgentSender {
                entity_id,
                agent_id,
            },
            action,
        ) {
            Ok(plan) => plan.stage(),
            Err(error) => Self(Some(Err(error))),
        }
    }

    pub(in crate::app) fn is_empty(&self) -> bool {
        self.0.is_none()
    }

    pub(in crate::app) fn publish(&self, app: &AppState) -> Result<Vec<MessageAttachment>, String> {
        let Some(batch) = &self.0 else {
            return Ok(Vec::new());
        };
        let batch = batch.as_ref().map_err(Clone::clone)?;
        batch.plan.revalidate(app)?;
        {
            let _admission = crate::store::attachment_admission();
            let mut copies = batch.copies.lock().unwrap();
            for copy in copies.iter() {
                copy.staged.validate_parent(&copy.root).map_err(reason)?;
            }
            for mut copy in copies.drain(..) {
                copy.staged.finish(copy.size).map_err(reason)?;
            }
        }
        app.parse_task_attachments(
            &json!({"attachments":batch.plan.entries}),
            AttachmentAuthor::Agent,
        )
    }
}

struct Source {
    file: File,
    path: String,
    size: u64,
    stored: bool,
}

impl Source {
    fn open(entry: &Value, local: &Path) -> Result<Self, String> {
        let path = entry
            .get("path")
            .and_then(Value::as_str)
            .ok_or("Build cannot attach a file without its path.")?;
        let source = Path::new(path);
        let (source, stored) = if !source.is_absolute() {
            let resolved = super::attachments::resolve_task_attachment(local, path)
                .map_err(|_| format!("Build cannot attach {path}: give the file's full path."))?;
            (resolved, true)
        } else {
            let store = std::fs::canonicalize(local).ok();
            let parent = source
                .parent()
                .and_then(|dir| std::fs::canonicalize(dir).ok());
            (source.to_owned(), store.is_some() && store == parent)
        };
        let path = source.to_string_lossy().into_owned();
        let (file, size) = open_regular(&path)?;
        if size > AGENT_ATTACHMENT_MAX_BYTES {
            return Err(over_the_cap());
        }
        Ok(Self {
            file,
            path,
            size,
            stored,
        })
    }

    fn stage(
        mut self,
        entry: &mut Value,
        local: &Path,
        mut homes: Vec<PathBuf>,
        ledger: &StagingLedger,
        buffer: &mut [u8],
        selected: &mut HashSet<String>,
    ) -> Result<Vec<StagedCopy>, String> {
        let mut rename = self.forwarding_homes(local, &mut homes, buffer, selected)?;
        if homes.is_empty() {
            return Ok(Vec::new());
        }
        let mut copies = Vec::new();
        for home in homes {
            let copy = StagedCopy::create(&home, local, self.size, ledger, copies.first())?;
            copies.push(copy);
        }
        let hash = self.stream(&mut copies, buffer)?;
        StagedCopy::clone_mirrors(&mut copies)?;
        let mut leaf = if self.stored {
            Path::new(&self.path)
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("attachment has no stored filename")?
                .to_owned()
        } else {
            let leaf = attachment_leaf(&hash, &sanitize_attachment_name(&self.path));
            if entry["name"]
                .as_str()
                .is_none_or(|name| name.trim().is_empty())
            {
                entry["name"] = json!(self.path);
            }
            leaf
        };
        if !self.stored {
            rename = selected.contains(&leaf);
            for copy in copies.iter().skip(1) {
                rename |= copy.staged.name_exists(&leaf).map_err(reason)?;
            }
        }
        if rename {
            leaf = fresh_attachment_leaf(&leaf);
        }
        selected.insert(leaf.clone());
        if !self.stored || rename {
            entry["path"] = json!(local.join(&leaf));
        }
        for copy in &mut copies {
            copy.staged.set_name(&leaf).map_err(reason)?;
            copy.staged.sync().map_err(reason)?;
        }
        Ok(copies)
    }

    // Forwarding normally reuses the sender's existing copy. A changed
    // checkout needs a new leaf in all homes, including the durable store.
    fn forwarding_homes(
        &self,
        local: &Path,
        homes: &mut Vec<PathBuf>,
        buffer: &mut [u8],
        selected: &HashSet<String>,
    ) -> Result<bool, String> {
        if !self.stored {
            return Ok(false);
        }
        let leaf = Path::new(&self.path)
            .file_name()
            .ok_or("attachment has no stored filename")?;
        if leaf.to_str().is_some_and(|name| selected.contains(name)) {
            homes.insert(0, local.to_owned());
            return Ok(true);
        }
        let mut missing = Vec::new();
        for home in homes.iter() {
            let path = home.join(leaf);
            if !path.try_exists().map_err(|e| e.to_string())? {
                missing.push(home.clone());
            } else if !self.matches(&path, buffer) {
                homes.insert(0, local.to_owned());
                return Ok(true);
            }
        }
        *homes = missing;
        Ok(false)
    }

    fn matches(&self, path: &Path, buffer: &mut [u8]) -> bool {
        use std::os::unix::fs::FileExt;
        let Ok(mut other) = open_without_following(path) else {
            return false;
        };
        if !other
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() == self.size)
        {
            return false;
        }
        let (source, checkout) = buffer.split_at_mut(buffer.len() / 2);
        let mut offset = 0;
        while offset < self.size {
            let len = source.len().min((self.size - offset) as usize);
            if self.file.read_exact_at(&mut source[..len], offset).is_err()
                || other.read_exact(&mut checkout[..len]).is_err()
                || source[..len] != checkout[..len]
            {
                return false;
            }
            offset += len as u64;
        }
        true
    }

    fn stream(&mut self, copies: &mut [StagedCopy], buffer: &mut [u8]) -> Result<String, String> {
        let mut offset = 0;
        // A forwarded file keeps its original leaf. Hash new imports exactly
        // once, independently of the number of recipient checkouts.
        let mut hash = (!self.stored).then(Sha256::new);
        loop {
            let count = self
                .file
                .read(buffer)
                .map_err(|_| cannot_be_read(&self.path))?;
            if count == 0 {
                break;
            }
            if offset + count as u64 > self.size {
                return Err(self.changed());
            }
            let bytes = &buffer[..count];
            if let Some(hash) = &mut hash {
                hash.update(bytes);
            }
            for copy in copies.iter_mut().filter(|copy| !copy.clone_primary) {
                copy.staged.write_chunk(offset, bytes).map_err(reason)?;
            }
            offset += count as u64;
        }
        if offset != self.size {
            return Err(self.changed());
        }
        Ok(hash
            .map(|digest| format!("{:x}", digest.finalize()))
            .unwrap_or_default())
    }

    fn changed(&self) -> String {
        format!(
            "Build cannot attach {}: the file changed during the copy.",
            self.path
        )
    }
}

impl StagedCopy {
    fn create(
        home: &Path,
        local: &Path,
        size: u64,
        ledger: &StagingLedger,
        primary: Option<&Self>,
    ) -> Result<Self, String> {
        let (root, parent) = if home == local {
            std::fs::create_dir_all(home)
                .map_err(|e| format!("cannot create the attachments folder: {e}"))?;
            (home, "")
        } else {
            (
                prepare_attachment_checkout(home).map_err(reason)?,
                ATTACHMENTS_DIR,
            )
        };
        let id = uuid::Uuid::new_v4().to_string();
        let mut staged = Destination::open(root, parent, &id)
            .and_then(|destination| destination.stage(&id, home == local, ledger))
            .map_err(reason)?;
        let clone_primary = match primary {
            Some(first) => first.staged.mirror(&mut staged, 0).map_err(reason)?,
            None => false,
        };
        staged
            .reserve(if clone_primary { 0 } else { size })
            .map_err(reason)?;
        Ok(Self {
            root: root.to_owned(),
            staged,
            clone_primary,
            size,
        })
    }

    fn clone_mirrors(copies: &mut [Self]) -> Result<(), String> {
        let Some((first, others)) = copies.split_first_mut() else {
            return Ok(());
        };
        for copy in others.iter_mut().filter(|copy| copy.clone_primary) {
            first
                .staged
                .mirror(&mut copy.staged, copy.size)
                .map_err(reason)?;
        }
        Ok(())
    }
}

fn reason(error: ApiError) -> String {
    error.message().to_owned()
}

pub(in crate::app) fn open_regular(path: &str) -> Result<(File, u64), String> {
    let file = open_without_following(Path::new(path)).map_err(|error| unopenable(path, &error))?;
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
    if metadata.len() == 0 {
        return Err(format!("Build cannot attach {path}: it is empty."));
    }
    Ok((file, metadata.len()))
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
    "Build cannot attach a file larger than 1 GB.".into()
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

    pub(in crate::app::tracker) fn run() {
        if let Some(hook) = HOOK.with(|slot| slot.borrow_mut().take()) {
            hook();
        }
    }
}
