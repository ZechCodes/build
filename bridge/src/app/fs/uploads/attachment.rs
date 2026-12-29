//! Bind a staged Files upload to a draft. Keep the hash, a MIME prefix and
//! optionally a second descriptor, never a second buffer for an agent's copy.
use super::*;
use crate::api::v1::git::AttachmentTarget;
use crate::api::v1::WireParams;
use crate::app::conversations::{
    attachment_leaf, fresh_attachment_leaf, mime_hint, prepare_attachment_checkout,
    sanitize_attachment_name, ConversationAddress, ATTACHMENTS_DIR, MIME_SNIFF_BYTES,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Clone, PartialEq)]
pub(super) struct Attachment {
    request: Value,
    conversation: Option<(ConversationAddress, String)>,
    home: Option<PathBuf>,
    absolute: bool,
    name: String,
}

impl Attachment {
    pub(super) fn capture(
        app: &AppState,
        params: &FsUploadBeginParams,
    ) -> Result<(FileTarget, Option<Self>), ApiError> {
        let scope = params.scope.wire();
        let Some(target) = &params.attachment else {
            if params.parent.is_none() {
                return Err(ApiError::invalid_params("missing required param: parent"));
            }
            let file =
                FileTarget::capture(app, FileScope::parse(&scope).map_err(ApiError::classify)?)?;
            return Ok((file, None));
        };
        if scope != json!({}) || params.parent.is_some() || params.replace.is_some() {
            return Err(ApiError::invalid_params(
                "an attachment cannot specify a file destination",
            ));
        }
        if params.size == 0 {
            return Err(ApiError::invalid_params("attachment is empty"));
        }
        let name = sanitize_attachment_name(&params.name);
        let mut attachment = Self {
            request: target.wire(),
            conversation: None,
            home: None,
            absolute: true,
            name,
        };
        match target {
            AttachmentTarget::Task { project_id } => {
                app.guard_archived_rpc("tasks.attach", &attachment.request)?;
                app.tracker_project_path(project_id)
                    .map_err(ApiError::classify)?;
            }
            AttachmentTarget::Thread { entity_id, .. } => {
                let address = thread(app, entity_id, &attachment.request)?;
                let id = app
                    .conversation_at(&address)
                    .map_err(ApiError::classify)?
                    .id
                    .clone();
                attachment.home = checkout(app, entity_id)?;
                attachment.absolute = app
                    .attachments_root_for_reader_elsewhere(entity_id)
                    .is_some();
                attachment.conversation = Some((address, id));
            }
        }
        Ok((
            FileTarget::host(app.local_attachments_dir()),
            Some(attachment),
        ))
    }

    pub(super) fn validate(&self, app: &AppState) -> Result<(), ApiError> {
        let Some((address, id)) = &self.conversation else {
            app.guard_archived_rpc("tasks.attach", &self.request)?;
            return app
                .tracker_project_path(self.request["project_id"].as_str().unwrap())
                .map(drop)
                .map_err(ApiError::classify);
        };
        let owner = &address.entity_id;
        let now = thread(app, owner, &self.request)?;
        if now != *address
            || app.conversation_at(&now).map_err(ApiError::classify)?.id != *id
            || self.home != checkout(app, owner)?
        {
            return Err(ApiError::conflict(
                "The conversation changed during the upload. Attach the file again.",
                None,
            ));
        }
        Ok(())
    }

    pub(super) fn within(&self, root: &Path) -> bool {
        self.home
            .as_ref()
            .is_some_and(|path| path.starts_with(root))
    }

    pub(super) fn register(&self, app: &AppState, path: &str) -> Result<(), ApiError> {
        self.validate(app)?;
        if let Some((address, _)) = &self.conversation {
            app.register_uploaded_attachment(address, path)
                .map_err(ApiError::classify)?;
        }
        Ok(())
    }

    pub(super) fn stage(
        &self,
        root: &Path,
        id: &str,
        size: u64,
        ledger: &StagingLedger,
    ) -> Result<UploadFile, ApiError> {
        let mut staged = Destination::open(root, "", id)?.stage(id, true, ledger)?;
        staged.reserve(size)?;
        let mirror = self
            .home
            .as_deref()
            .map(|home| Mirror::new(home, &staged, size, ledger))
            .transpose()?;
        Ok(UploadFile {
            staged,
            received: 0,
            attachment: Some(Writer {
                mirror,
                hash: Sha256::new(),
                head: Vec::new(),
            }),
        })
    }

    fn wire_path(&self, root: &Path, leaf: &str) -> PathBuf {
        match &self.home {
            Some(home) if self.absolute => home.join(leaf),
            Some(_) => Path::new(ATTACHMENTS_DIR).join(leaf),
            None => root.join(leaf),
        }
    }
}

fn thread(app: &AppState, owner: &str, params: &Value) -> Result<ConversationAddress, ApiError> {
    app.guard_archived_rpc("thread.attach", params)?;
    let address = app
        .resolve_conversation_params(owner, params)
        .map_err(ApiError::classify)?;
    app.guard_mutation_thread_id(&address, params.get("thread_id"))
        .map_err(ApiError::classify)?;
    Ok(address)
}

fn checkout(app: &AppState, entity: &str) -> Result<Option<PathBuf>, ApiError> {
    let home = app
        .attachment_homes(entity)
        .map_err(ApiError::classify)?
        .worktree;
    if let Some(path) = &home {
        app.refuse_writers_while_reserved(path)
            .map_err(ApiError::classify)?;
    }
    Ok(home)
}

struct Mirror {
    root: PathBuf,
    file: StagedFile,
    shared: bool,
}

impl Mirror {
    fn new(
        home: &Path,
        source: &StagedFile,
        size: u64,
        ledger: &StagingLedger,
    ) -> Result<Self, ApiError> {
        let root = prepare_attachment_checkout(home)?;
        let id = uuid::Uuid::new_v4().to_string();
        let mut file = Destination::open(root, ATTACHMENTS_DIR, &id)?.stage(&id, false, ledger)?;
        let shared = source.mirror(&mut file, 0)?;
        file.reserve(if shared { 0 } else { size })?;
        Ok(Self {
            root: root.to_owned(),
            file,
            shared,
        })
    }
}

pub(super) struct Writer {
    mirror: Option<Mirror>,
    hash: Sha256,
    head: Vec<u8>,
}

impl Writer {
    pub(super) fn append(&mut self, offset: u64, bytes: &[u8]) -> Result<(), ApiError> {
        if let Some(copy) = &mut self.mirror {
            if !copy.shared {
                copy.file.write_chunk(offset, bytes)?;
            }
        }
        self.hash.update(bytes);
        self.head
            .extend_from_slice(&bytes[..bytes.len().min(MIME_SNIFF_BYTES - self.head.len())]);
        Ok(())
    }

    pub(super) fn finish(
        &mut self,
        target: &Attachment,
        root: &Path,
        staged: &mut StagedFile,
        size: u64,
    ) -> Result<Value, ApiError> {
        let hash = format!("{:x}", self.hash.finalize_reset());
        let mut leaf = attachment_leaf(&hash, &target.name);
        if let Some(copy) = &self.mirror {
            if copy.file.name_exists(&leaf)? {
                leaf = fresh_attachment_leaf(&leaf);
            }
        }
        let path = target.wire_path(root, &leaf);
        staged.set_name(&leaf)?;
        staged.sync()?;
        if let Some(copy) = &mut self.mirror {
            copy.file.validate_parent(&copy.root)?;
            copy.file.set_name(&leaf)?;
            if copy.shared {
                staged.mirror(&mut copy.file, size)?;
            }
            copy.file.sync()?;
        }
        let _admission = crate::store::attachment_admission();
        staged.finish(size)?;
        if let Some(copy) = &mut self.mirror {
            copy.file.finish(size)?;
        }
        Ok(json!({"path":path,"name":target.name,"mime":mime_hint(&path,&self.head),"size":size}))
    }
}
