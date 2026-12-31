use super::attachment_types::{served_mime, AttachmentAuthor, MIME_SNIFF_BYTES};
use super::AppState;
use crate::app::{require_str, sha256_hex};
use crate::encoding::{b64decode, b64encode};
use serde_json::{json, Value};
use std::io::{Read, Seek, SeekFrom};

/// The folders one conversation's attachments live in.
#[derive(Clone)]
pub(in crate::app) struct AttachmentHomes {
    /// `<worktree>/.build/attachments`, when the entity has a checkout: the
    /// copy the agent is told about.
    pub(in crate::app) worktree: Option<std::path::PathBuf>,
    /// The bridge's own store: the copy that outlives every checkout.
    local: std::path::PathBuf,
}

impl AttachmentHomes {
    pub(in crate::app) fn from_paths(
        worktree: Option<std::path::PathBuf>,
        local: std::path::PathBuf,
    ) -> Self {
        Self { worktree, local }
    }
    /// Worktree first — a path recorded against it should resolve there rather
    /// than through the fallback, so a stale local copy can never shadow the
    /// file the agent is actually looking at.
    pub(in crate::app) fn in_read_order(self) -> Vec<std::path::PathBuf> {
        self.worktree.into_iter().chain([self.local]).collect()
    }
}

/// Limit for legacy, single-RPC thread.attach and tasks.attach only. Base64
/// plus the request must fit the 8 MiB DataChannel reassembly budget.
pub const ATTACHMENT_MAX_BYTES: u64 = 5 * 1_048_576;

/// The one folder a conversation attachment may live in, worktree-relative.
pub(in crate::app) const ATTACHMENTS_DIR: &str = ".build/attachments";

/// How many files may ride one message.
pub(in crate::app) const ATTACHMENTS_PER_MESSAGE_MAX: usize = 10;

/// Flatten a filename from the reviewer's machine into one safe leaf.
///
/// This is hostile input: it arrives from a file picker, a paste, or a drop, on
/// any OS, and it decides a name on THIS disk. Everything that could make it
/// mean a location rather than a name — separators, `..`, control characters,
/// a leading dot — is removed, and what survives is capped with its extension
/// kept so the mime hint and the reviewer's eye both still work.
pub(in crate::app) fn sanitize_attachment_name(raw: &str) -> String {
    let leaf = raw.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = leaf
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':') {
                '-'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    if cleaned.is_empty() {
        return "attachment".to_string();
    }
    const NAME_MAX_CHARS: usize = 80;
    capped_name(cleaned, NAME_MAX_CHARS)
}

/// A name of at most `max_chars`, its extension kept when the rest is cut.
pub(super) fn capped_name(name: &str, max_chars: usize) -> String {
    if name.chars().count() <= max_chars {
        return name.to_string();
    }
    let extension = std::path::Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| e.chars().count() <= 12)
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    let head: String = name
        .chars()
        .take(max_chars - extension.chars().count())
        .collect();
    format!("{head}{extension}")
}

/// A filesystem component has a byte limit independent of the display
/// name's character limit. Budget each prefix, including a collision UUID,
/// without cutting a UTF-8 character or losing the file type.
fn prefixed_leaf(prefix: &str, name: &str) -> String {
    const MAX_BYTES: usize = 255;
    let budget = MAX_BYTES - prefix.len() - 1;
    if name.len() <= budget {
        return format!("{prefix}-{name}");
    }
    let suffix = name
        .rfind('.')
        .map(|dot| &name[dot..])
        .filter(|ext| ext.len() + 4 <= budget)
        .unwrap_or_default();
    let end = name.floor_char_boundary(budget - suffix.len());
    format!("{prefix}-{}{suffix}", &name[..end])
}

pub(in crate::app) fn attachment_leaf(hash: &str, name: &str) -> String {
    prefixed_leaf(&hash[..12], name)
}

pub(in crate::app) fn fresh_attachment_leaf(leaf: &str) -> String {
    prefixed_leaf(&uuid::Uuid::new_v4().simple().to_string(), leaf)
}

pub(in crate::app) fn write_attachment(
    home: &std::path::Path,
    stored_name: &str,
    content: &[u8],
) -> Result<(), String> {
    let _admission = crate::store::attachment_admission();
    std::fs::create_dir_all(home)
        .map_err(|e| format!("cannot create the attachments folder: {e}"))?;
    crate::scoped_upload::check_space(home, content.len() as u64)
        .map_err(|e| e.message().to_owned())?;
    std::fs::write(home.join(stored_name), content)
        .map_err(|e| format!("cannot write {stored_name}: {e}"))
}

/// The legacy single-message path can share a draft between conversations.
/// Compare the existing checkout in bounded reads, without following a link.
fn reuse_small_copy(path: &std::path::Path, content: &[u8]) -> bool {
    let Some(name) = path.to_str() else {
        return false;
    };
    let Ok((mut file, size)) = crate::app::tracker::open_agent_file(name) else {
        return false;
    };
    if size != content.len() as u64 {
        return false;
    }
    let mut buffer = [0; 8192];
    for chunk in content.chunks(buffer.len()) {
        let part = &mut buffer[..chunk.len()];
        if file.read_exact(part).is_err() || part != chunk {
            return false;
        }
    }
    file.set_modified(std::time::SystemTime::now()).is_ok()
}

/// Treat the existing checkout as a boundary. Create only its two attachment
/// directories. Never recreate a removed checkout while a copy is in flight.
pub(in crate::app) fn prepare_attachment_checkout(
    home: &std::path::Path,
) -> Result<&std::path::Path, crate::api::ApiError> {
    let root = home
        .parent()
        .and_then(std::path::Path::parent)
        .ok_or_else(|| crate::api::ApiError::invalid_params("missing attachment checkout"))?;
    prepare_directories(root).map_err(|e| {
        crate::api::ApiError::internal(format!(
            "Cannot prepare the attachment folder or its git ignore rule: {e}"
        ))
    })?;
    Ok(root)
}

fn prepare_directories(root: &std::path::Path) -> std::io::Result<()> {
    use rustix::fs::{mkdirat, open, openat, Mode, OFlags};
    use rustix::io::Errno;

    let directory = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let checkout = open(root, directory, Mode::empty())?;
    let child = |parent: &std::os::fd::OwnedFd, name: &str| match mkdirat(parent, name, Mode::RWXU)
    {
        Ok(()) | Err(Errno::EXIST) => openat(parent, name, directory, Mode::empty()),
        Err(error) => Err(error),
    };
    let build = child(&checkout, ".build")?;
    child(&build, "attachments")?;
    let flags = OFlags::RDWR
        | OFlags::APPEND
        | OFlags::CREATE
        | OFlags::CLOEXEC
        | OFlags::NOFOLLOW
        | OFlags::NONBLOCK;
    let file = openat(&build, ".gitignore", flags, Mode::RUSR | Mode::WUSR)?;
    ensure_attachments_ignored(file.into())
}

/// Append one line without replacing any existing rules. A checkout may hold
/// an arbitrary object under this name, so bound the read and require a file.
fn ensure_attachments_ignored(mut file: std::fs::File) -> std::io::Result<()> {
    use std::io::{Error, Write};
    use std::os::unix::fs::MetadataExt;
    const MAX_IGNORE_BYTES: u64 = 1 << 20;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err(Error::other(
            ".build/.gitignore must be a regular file without links",
        ));
    }
    let mut existing = Vec::new();
    (&file)
        .take(MAX_IGNORE_BYTES + 1)
        .read_to_end(&mut existing)?;
    if existing.len() as u64 > MAX_IGNORE_BYTES {
        return Err(Error::other(".build/.gitignore exceeds 1 MiB"));
    }
    if existing
        .split(|b| *b == b'\n')
        .any(|line| line.trim_ascii() == b"attachments/")
    {
        return Ok(());
    }
    if !existing.is_empty() && !existing.ends_with(b"\n") {
        file.write_all(b"\n")?;
    }
    file.write_all(b"attachments/\n")
}

/// Extension-based mime hint for `fs.read` previews (spec §4.3's pinned
/// table). `head` is (at most) the first 8 KiB of the file's content — used
/// only to distinguish text from binary when the extension doesn't match.
pub(crate) fn mime_hint(path: &std::path::Path, head: &[u8]) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_lowercase);
    match ext.as_deref() {
        Some("md") | Some("markdown") => "text/markdown",
        Some("html") | Some("htm") => "text/html",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("bmp") => "image/bmp",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("m4a") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("flac") => "audio/flac",
        Some("mp4") | Some("m4v") => "video/mp4",
        Some("webm") if is_audio_only_webm(head) => "audio/webm",
        Some("webm") => "video/webm",
        Some("ogg") | Some("opus") => "audio/ogg",
        Some("mov") => "video/quicktime",
        Some("json") => "application/json",
        Some("pdf") => "application/pdf",
        _ if head.contains(&0u8) => "application/octet-stream",
        _ => "text/plain",
    }
}

/// Whether a WebM's track list, near the start of the file, names an audio
/// codec and no video one. A recorded voice message and a screen recording
/// share the extension.
fn is_audio_only_webm(head: &[u8]) -> bool {
    let names = |codec: &[u8]| head.windows(codec.len()).any(|window| window == codec);
    const VIDEO: [&[u8]; 3] = [b"V_VP", b"V_AV1", b"V_MPEG4"];
    (names(b"A_OPUS") || names(b"A_VORBIS")) && !VIDEO.into_iter().any(names)
}

pub(in crate::app) fn media_mime_hint(path: &std::path::Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_lowercase();
    match ext.as_str() {
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "m4a" => Some("audio/mp4"),
        "aac" => Some("audio/aac"),
        "flac" => Some("audio/flac"),
        "mp4" | "m4v" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mov" => Some("video/quicktime"),
        _ => None,
    }
}

impl AppState {
    /// Where this entity's attachments live: the bridge's own store, always,
    /// and the checkout its agent reads from, when it has one.
    ///
    /// Both, because the two homes answer different questions and neither
    /// answers the other's. A conversation outlives its checkouts —
    /// implementations get archived — so the
    /// durable copy has to sit somewhere Build owns, or a screenshot from last
    /// week renders as a broken image. But a sandboxed harness can only be
    /// relied on to open paths inside its own tree, so the copy the AGENT is
    /// told about has to be worktree-relative. One upload writes both.
    pub(in crate::app) fn attachment_homes(
        &self,
        entity_id: &str,
    ) -> Result<AttachmentHomes, String> {
        let local = self.local_attachments_dir();
        if let Some(active) = self.plans.get(entity_id) {
            // The Task owns the conversation, but a live implementation owns
            // the checkout its agent reads from — the same redirection
            // `thread.post` makes when it decides whom to nudge.
            let worktree = self
                .current_task_implementation_id(entity_id)
                .and_then(|run_id| self.runs.get(&run_id).map(|run| run.worktree.path.clone()))
                .or_else(|| active.workspace.as_ref().map(|w| w.checkout.clone()));
            return Ok(AttachmentHomes {
                worktree: worktree.map(|path| path.join(ATTACHMENTS_DIR)),
                local,
            });
        }
        if let Some(active) = self.runs.get(entity_id) {
            return Ok(AttachmentHomes {
                worktree: Some(active.worktree.path.join(ATTACHMENTS_DIR)),
                local,
            });
        }
        Err("unknown conversation owner".to_string())
    }

    /// The root an owner's attachment paths are written against, for an owner
    /// whose agents do not stand in it: a project's own conversation, rooted in
    /// Build's scratch directory while its agent stands in the project's base.
    /// `None` for every other owner, whose agents read those paths from where
    /// they stand.
    pub(in crate::app) fn attachments_root_for_reader_elsewhere(
        &self,
        owner: &str,
    ) -> Option<std::path::PathBuf> {
        let root = &self.runs.get(owner)?.worktree.path;
        (self.agent_process_cwd(owner, root) != *root).then(|| root.clone())
    }

    /// A delivery payload as the agent it is for reads it. A project agent
    /// stands in its project's base, so every attachment path its messages
    /// carry relative to the scratch root is named from that root instead. A
    /// payload is frozen when its operation is accepted and replayed after a
    /// restart, so one accepted before the agent moved still names the
    /// relative paths; this is where every delivery, native or legacy, gets
    /// them fixed.
    ///
    /// The conversation context frozen beside them is text, and a path in it
    /// cannot be told from an author's words that look like one. It is left
    /// exactly as it was written, and one line in front of it says where its
    /// relative attachment paths are.
    ///
    /// Every other owner's payload goes unchanged.
    pub(in crate::app) fn payload_for_reader(
        &self,
        owner: &str,
        mut payload: crate::operation::OperationPayload,
    ) -> crate::operation::OperationPayload {
        let context_has_attachments = payload
            .prior_context
            .contains(&format!("{ATTACHMENTS_DIR}/"));
        if !context_has_attachments
            && payload
                .messages
                .iter()
                .all(|message| message.attachments.is_empty())
        {
            return payload;
        }
        let Some(root) = self.attachments_root_for_reader_elsewhere(owner) else {
            return payload;
        };
        for attachment in payload
            .messages
            .iter_mut()
            .flat_map(|message| message.attachments.iter_mut())
        {
            if std::path::Path::new(&attachment.path).is_relative() {
                attachment.path = root.join(&attachment.path).display().to_string();
            }
        }
        let note = format!(
            "Relative `{ATTACHMENTS_DIR}/…` paths in this context are under {}.",
            root.display()
        );
        if context_has_attachments && !payload.prior_context.starts_with(&note) {
            payload.prior_context = format!("{note}\n{}", payload.prior_context);
        }
        payload
    }

    /// An accepted operation read back out of the store with its payload as
    /// its agent reads it: the turn a restart rebuilds for a message queued
    /// before the agent moved.
    pub(in crate::app) fn receipt_for_reader(
        &self,
        mut receipt: crate::operation::OperationReceipt,
    ) -> crate::operation::OperationReceipt {
        if let Some(delivery) = receipt.delivery.as_mut() {
            if let Some(payload) = delivery.payload.take() {
                delivery.payload = Some(self.payload_for_reader(&delivery.owner_id, payload));
            }
        }
        receipt
    }

    /// Where attachments go for an entity that has no checkout to put them in.
    pub(in crate::app) fn local_attachments_dir(&self) -> std::path::PathBuf {
        self.store
            .as_ref()
            .map(|store| store.attachments_dir())
            .unwrap_or_else(|| self.worktrees_root.join("attachments"))
    }

    /// Take one file the reviewer is sending with a message and put it where the
    /// agent can open it. Content-addressed, so re-sending the same screenshot
    /// costs one copy rather than one per send.
    ///
    /// Writing is deliberately separate from posting: the bytes are on disk and
    /// verified before the message that references them exists, so a message can
    /// never point at an upload that failed halfway.
    pub(crate) fn thread_attach(&mut self, params: &Value) -> Result<Value, String> {
        let entity_id = require_str(params, "entity_id")?;
        let address = self.resolve_conversation_params(&entity_id, params)?;
        self.guard_mutation_thread_id(&address, params.get("thread_id"))?;
        let filename = require_str(params, "filename")?;
        let content = b64decode(&require_str(params, "content_b64")?)?;
        if content.len() as u64 > ATTACHMENT_MAX_BYTES {
            return Err(format!(
                "attachment is {} bytes; the limit is {ATTACHMENT_MAX_BYTES} bytes",
                content.len()
            ));
        }
        if content.is_empty() {
            return Err("attachment is empty".to_string());
        }
        let name = sanitize_attachment_name(&filename);
        let stored = attachment_leaf(&sha256_hex(&content), &name);
        let wire_path = self.store_conversation_attachment(&address, &stored, &content)?;
        let head = &content[..content.len().min(MIME_SNIFF_BYTES)];
        Ok(json!({
            "name": name,
            "path": wire_path,
            "mime": mime_hint(std::path::Path::new(&stored), head),
            "size": content.len(),
        }))
    }

    /// Put verified bytes in the conversation's durable store and in the
    /// checkout its recipient can read. Uploads and agent files use the same
    /// homes, reservation guard, ignored directory and generation registration.
    fn store_conversation_attachment(
        &self,
        address: &super::ConversationAddress,
        stored: &str,
        content: &[u8],
    ) -> Result<String, String> {
        let homes = self.attachment_homes(&address.entity_id)?;
        if let Some(worktree_home) = &homes.worktree {
            self.refuse_writers_while_reserved(worktree_home)?;
            prepare_attachment_checkout(worktree_home)
                .map_err(|error| error.message().to_owned())?;
        }
        let mut leaf = stored.to_owned();
        if let Some(home) = &homes.worktree {
            let existing = home.join(stored);
            if existing.try_exists().map_err(|e| e.to_string())? {
                let reusable = {
                    let _admission = crate::store::attachment_admission();
                    reuse_small_copy(&existing, content)
                };
                if reusable {
                    write_attachment(&homes.local, stored, content)?;
                    return self.register_stored_leaf(address, stored);
                }
                leaf = fresh_attachment_leaf(stored);
            }
        }
        write_attachment(&homes.local, &leaf, content)?;
        if let Some(home) = &homes.worktree {
            use std::io::Write;
            let _admission = crate::store::attachment_admission();
            crate::scoped_upload::check_space(home, content.len() as u64)
                .map_err(|e| e.message().to_owned())?;
            std::fs::File::create_new(home.join(&leaf))
                .and_then(|mut file| file.write_all(content))
                .map_err(|e| format!("cannot write {leaf}: {e}"))?;
        }
        self.register_stored_leaf(address, &leaf)
    }

    fn register_stored_leaf(
        &self,
        address: &super::ConversationAddress,
        stored: &str,
    ) -> Result<String, String> {
        let homes = self.attachment_homes(&address.entity_id)?;
        let wire_path = match &homes.worktree {
            Some(worktree_home) => {
                if self
                    .attachments_root_for_reader_elsewhere(&address.entity_id)
                    .is_some()
                {
                    // Its agents stand somewhere else, so a worktree-relative
                    // path would be read from the wrong directory.
                    worktree_home.join(stored).display().to_string()
                } else {
                    format!("{ATTACHMENTS_DIR}/{stored}")
                }
            }
            None => homes.local.join(stored).display().to_string(),
        };
        self.register_uploaded_attachment(address, &wire_path)?;
        Ok(wire_path)
    }

    pub(in crate::app) fn register_uploaded_attachment(
        &self,
        address: &super::ConversationAddress,
        wire_path: &str,
    ) -> Result<(), String> {
        if let Some(store) = self.store.as_ref() {
            store
                .register_conversation_attachment(
                    &address.conversation_id,
                    &self.conversation_at(address)?.id,
                    wire_path,
                )
                .map_err(|error| format!("attachment store: {error}"))?;
        }
        Ok(())
    }

    /// Agent intake has already streamed the same bytes to every home.
    /// Register this generation's path without reading the file again.
    pub(in crate::app) fn register_agent_message_files(
        &self,
        entity_id: &str,
        agent_id: &str,
        mut files: Vec<crate::thread::MessageAttachment>,
    ) -> Result<Vec<crate::thread::MessageAttachment>, String> {
        if files.is_empty() {
            return Ok(files);
        }
        let address = self.agent_message_attachment_destination(entity_id, agent_id)?;
        for attachment in &mut files {
            let source = self.resolve_task_attachment(&attachment.path)?;
            let stored = source
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("attachment has no stored filename")?;
            attachment.path = self.register_stored_leaf(&address, stored)?;
        }
        Ok(files)
    }

    /// Preflight a conversation file destination before copying any sources.
    pub(in crate::app) fn agent_message_attachment_destination(
        &self,
        entity_id: &str,
        agent_id: &str,
    ) -> Result<super::ConversationAddress, String> {
        let address = self.resolve_conversation_address(entity_id, Some(agent_id))?;
        self.guard_conversation_reservation(&address)?;
        if let Some(home) = self.attachment_homes(entity_id)?.worktree {
            self.refuse_writers_while_reserved(&home)?;
        }
        Ok(address)
    }

    /// Hand an attachment's bytes back to the surface that sent it. The browser
    /// cannot reach the disk, and routing the read through the entity means no
    /// caller has to know (or can get wrong) which checkout the file landed in.
    pub(crate) fn thread_attachment(&self, params: &Value) -> Result<Value, String> {
        let entity_id = require_str(params, "entity_id")?;
        self.resolve_conversation_params(&entity_id, params)?;
        read_thread_attachment(self.attachment_homes(&entity_id)?, params)
    }

    /// Resolve a client-supplied attachment path to a real file, refusing
    /// anything that is not one of this entity's own attachments.
    ///
    /// A message body is reviewer input and so is this path, so the check is
    /// containment after canonicalization — not a prefix match on the string —
    /// or an "attachment" is an arbitrary-file read primitive with a nice name.
    ///
    /// A path recorded against a worktree that has since been swept still
    /// resolves: both homes store the file under the same content-addressed
    /// leaf, so the durable copy answers for the one that is gone.
    pub(in crate::app) fn resolve_attachment(
        &self,
        entity_id: &str,
        path: &str,
    ) -> Result<std::path::PathBuf, String> {
        resolve_attachment(self.attachment_homes(entity_id)?, path)
    }

    /// The files a `thread.post` says it is sending. Name and size are re-read
    /// from disk rather than trusted: the client's copy is a display hint, and
    /// the record the agent reads should describe the bytes that exist.
    pub(in crate::app) fn parse_message_attachments(
        &self,
        entity_id: &str,
        params: &Value,
        author: AttachmentAuthor,
    ) -> Result<Vec<crate::thread::MessageAttachment>, String> {
        let Some(value) = params.get("attachments").filter(|v| !v.is_null()) else {
            return Ok(Vec::new());
        };
        let listed = value.as_array().ok_or("attachments must be an array")?;
        if listed.is_empty() {
            return Ok(Vec::new());
        }
        if listed.len() > ATTACHMENTS_PER_MESSAGE_MAX {
            return Err(format!(
                "a message carries at most {ATTACHMENTS_PER_MESSAGE_MAX} attachments"
            ));
        }
        let _admission = crate::store::attachment_admission();
        listed
            .iter()
            .map(|entry| {
                let path = entry
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or("each attachment needs a path")?;
                let resolved = self.resolve_attachment(entity_id, path)?;
                refresh_attachment_copies(&self.local_attachments_dir(), &resolved)?;
                let size = std::fs::metadata(&resolved)
                    .map_err(|e| format!("cannot stat the attachment: {e}"))?
                    .len();
                // The same head `thread.attach` typed the file from, so a name
                // with no extension resolves to the same mime on the record as
                // it did in the upload's answer.
                let mut head = Vec::new();
                std::fs::File::open(&resolved)
                    .map_err(|e| format!("cannot read the attachment: {e}"))?
                    .take(MIME_SNIFF_BYTES as u64)
                    .read_to_end(&mut head)
                    .map_err(|e| format!("cannot read the attachment: {e}"))?;
                let name = entry.get("name").and_then(Value::as_str).unwrap_or(path);
                Ok(crate::thread::MessageAttachment {
                    name: author.shown_name(name),
                    path: path.to_string(),
                    mime: author.mime(&resolved, &head).to_string(),
                    size,
                })
            })
            .collect()
    }
}

/// Protect both copies while validation precedes durable message publication.
/// The caller holds the attachment admission gate.
fn refresh_attachment_copies(
    local: &std::path::Path,
    resolved: &std::path::Path,
) -> Result<(), String> {
    crate::store::refresh_attachment_admission(resolved)
        .map_err(|e| format!("cannot refresh the attachment: {e}"))?;
    let Some(leaf) = resolved.file_name() else {
        return Ok(());
    };
    match crate::store::refresh_attachment_admission(&local.join(leaf)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("cannot refresh the attachment mirror: {error}")),
    }
}

/// Read only after a caller has admitted the immutable conversation binding.
pub(in crate::app) fn read_thread_attachment(
    homes: AttachmentHomes,
    params: &Value,
) -> Result<Value, String> {
    let path = require_str(params, "path")?;
    let target = resolve_attachment(homes, &path)?;
    read_attachment_page(&target, &path, params)
}

/// Older readers automatically join all ranges when painting a thumbnail.
/// Only a reader that explicitly opts in can cross their previous size limit.
pub(in crate::app) fn read_attachment_page(
    target: &std::path::Path,
    path: &str,
    params: &Value,
) -> Result<Value, String> {
    const LEGACY_MAX_BYTES: u64 = 50 * 1_048_576;
    let streaming = params.get("streaming").and_then(Value::as_bool) == Some(true);
    let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0);
    let limit = crate::app::ATTACHMENT_READ_CHUNK_BYTES;
    let length = params
        .get("length")
        .and_then(Value::as_u64)
        .unwrap_or(limit)
        .min(limit);
    let failure = |error| format!("cannot read the attachment: {error}");
    let mut file = std::fs::File::open(target).map_err(failure)?;
    let ((head, content), metadata) =
        crate::app::fs::read_unchanged(&mut file, path, |file, size| {
            if size > LEGACY_MAX_BYTES && !streaming {
                return Err(
                    "Update the Build app to download attachments larger than 50 MB.".into(),
                );
            }
            let mut head = Vec::new();
            file.rewind().map_err(failure)?;
            file.take(MIME_SNIFF_BYTES as u64)
                .read_to_end(&mut head)
                .map_err(failure)?;
            file.seek(SeekFrom::Start(offset.min(size)))
                .map_err(failure)?;
            let mut content = Vec::new();
            file.take(length)
                .read_to_end(&mut content)
                .map_err(failure)?;
            Ok((head, content))
        })?;
    let mut reply = json!({
        "path": path,
        "size": metadata.len(),
        "mime": served_mime(target, &head),
        "offset": offset,
        "content_b64": b64encode(&content),
    });
    if streaming {
        reply["version"] = json!(crate::app::fs::file_version(&metadata));
    }
    Ok(reply)
}

fn resolve_attachment(homes: AttachmentHomes, path: &str) -> Result<std::path::PathBuf, String> {
    resolve_attachment_in_home(homes, path).map(|(_, _, target)| target)
}

pub(in crate::app) fn resolve_attachment_in_home(
    homes: AttachmentHomes,
    path: &str,
) -> Result<(std::path::PathBuf, std::path::PathBuf, std::path::PathBuf), String> {
    let candidate = std::path::Path::new(path);
    let leaf = candidate.file_name().map(std::path::PathBuf::from);
    for home in homes.in_read_order() {
        let Ok(canonical_home) = std::fs::canonicalize(&home) else {
            continue;
        };
        // A worktree path is written relative to the worktree, which is the
        // attachments folder's own parent twice over; the leaf retry is
        // what covers a home the path was not written against.
        let worktree_relative = home
            .parent()
            .and_then(|p| p.parent())
            .map(|worktree| worktree.join(candidate));
        let attempts = [
            candidate.is_absolute().then(|| candidate.to_path_buf()),
            worktree_relative.filter(|_| !candidate.is_absolute()),
            leaf.as_ref().map(|leaf| home.join(leaf)),
        ];
        for attempt in attempts.into_iter().flatten() {
            let Ok(resolved) = std::fs::canonicalize(&attempt) else {
                continue;
            };
            if resolved.starts_with(&canonical_home)
                && resolved.is_file()
                && !resolved
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(crate::scoped_upload::is_staging_name)
            {
                return Ok((canonical_home, attempt, resolved));
            }
        }
    }
    Err(format!("not an attachment on this conversation: {path}"))
}

#[cfg(test)]
mod tests {
    use super::mime_hint;
    use std::path::Path;

    #[test]
    fn a_webm_is_audio_only_when_its_tracks_are() {
        let webm = |head: &[u8]| mime_hint(Path::new("voice.webm"), head);
        assert_eq!(webm(b"\x1aE\xdf\xa3..A_OPUS.."), "audio/webm");
        assert_eq!(webm(b"\x1aE\xdf\xa3..V_VP9..A_OPUS.."), "video/webm");
        assert_eq!(webm(b"\x1aE\xdf\xa3..A_OPUS..V_AV1.."), "video/webm");
        assert_eq!(webm(b"unreadable"), "video/webm");
        assert_eq!(mime_hint(Path::new("voice.ogg"), b"OggS"), "audio/ogg");
    }
}
