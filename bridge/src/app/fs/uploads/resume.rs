//! A resume key locates a draft. Only the browser that began it can prove
//! possession on a fresh authenticated opening. No key material goes to disk.
use super::*;
use crate::api::v1::WireParams;
use crate::encoding::b64decode;
use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};
use serde_json::Value;

pub(super) const RETENTION: Duration = Duration::from_secs(60 * 60);
const RECEIPTS: usize = 256;

#[derive(Clone, PartialEq)]
pub(super) struct Resume {
    key: uuid::Uuid,
    public_key: String,
    device: Option<String>,
    request: String,
}

fn refused() -> ApiError {
    ApiError::invalid_params(
        "This upload belongs to another client or the destination changed. Reattach the file.",
    )
}

impl Resume {
    pub(super) fn verify(
        params: &FsUploadBeginParams,
        caller: &SessionSender,
    ) -> Result<Option<Self>, ApiError> {
        let (key, public, signature) = match (
            &params.resume_key,
            &params.resume_public_key,
            &params.resume_signature,
        ) {
            (None, None, None) => return Ok(None),
            (Some(key), Some(public), Some(signature))
                if key.len() == 36 && public.len() == 88 && signature.len() == 88 =>
            {
                (key, public, signature)
            }
            _ => return Err(refused()),
        };
        let id = uuid::Uuid::parse_str(key).map_err(|_| refused())?;
        if id.get_version_num() != 4 || id.to_string() != *key {
            return Err(refused());
        }
        let verifier = VerifyingKey::from_sec1_bytes(&b64decode(public).map_err(|_| refused())?)
            .map_err(|_| refused())?;
        let signature = Signature::from_slice(&b64decode(signature).map_err(|_| refused())?)
            .map_err(|_| refused())?;
        let signed = format!("build-upload-v1\n{key}\n{}", caller.session_id());
        verifier
            .verify(signed.as_bytes(), &signature)
            .map_err(|_| refused())?;
        let mut request = params.wire();
        request.as_object_mut().unwrap().remove("resume_signature");
        Ok(Some(Self {
            key: id,
            public_key: public.clone(),
            device: caller.verified_device().map(str::to_string),
            request: crate::app::sha256_hex(request.to_string().as_bytes()),
        }))
    }

    pub(super) fn same_client(&self, other: &Self) -> bool {
        self.public_key == other.public_key && self.device == other.device
    }
}

pub(in crate::app) struct Receipt {
    resume: Resume,
    finished: Instant,
    reply: Value,
}

impl AppState {
    pub(super) fn remember_finish(&mut self, upload: &Upload, id: &str, answer: &Value) {
        let Some(resume) = upload.resume.clone() else {
            return;
        };
        if self.upload_receipts.len() >= RECEIPTS {
            self.upload_receipts.pop_front();
        }
        self.upload_receipts.push_back(Receipt{resume,finished:Instant::now(),
            reply:json!({"upload_id":id,"path":upload.path,"chunk_bytes":UPLOAD_CHUNK_BYTES,"received":upload.size,"completed":answer})});
    }

    pub(super) fn resume_upload(
        &mut self,
        request: &Resume,
        caller: &SessionSender,
        attachment: Option<&Attachment>,
    ) -> Result<Option<VerbReply>, ApiError> {
        if !caller.events_are_live() {
            return Err(ApiError::not_found("client session has ended"));
        }
        self.upload_receipts
            .retain(|entry| entry.finished.elapsed() < RETENTION);
        if let Some(entry) = self
            .upload_receipts
            .iter()
            .find(|r| r.resume.key == request.key)
        {
            if entry.resume != *request {
                return Err(refused());
            }
            return Ok(Some(entry.reply.clone().into()));
        }
        let Some((id, held)) = self
            .uploads
            .iter()
            .find(|(_, u)| u.resume.as_ref().is_some_and(|r| r.key == request.key))
        else {
            return Ok(None);
        };
        if held.resume.as_ref() != Some(request)
            || held.attachment.as_ref() != attachment
            || held.opening.opened_after(&caller.opening())
        {
            return Err(refused());
        }
        if held.last_chunk_at.elapsed() >= RETENTION {
            return Ok(None);
        }
        let id = id.clone();
        let original = held.clone();
        let mut successor = held.clone();
        successor.owner = caller.session_id().into();
        successor.opening = caller.opening();
        successor.event_scope = caller.read_scope();
        successor.event_live = caller.event_liveness();
        successor.lifecycle = Arc::new(AtomicU8::new(ACTIVE));
        // Serialize with any write whose reply was lost. The root guard
        // remains held through settlement, so no old write can straddle
        // the handoff and the offset includes every completed write.
        Ok(Some(self.prepare_file(held.target.clone(),move |app,_,prepared|{
            let prepared=prepared?;
            successor.validate()?;
            successor.validate_scope(app,&prepared.root)?;
            let current=app.uploads.get_mut(&id).filter(|item|item.same(&original)).ok_or_else(refused)?;
            if !current.ready || !current.active() {return Err(ApiError::busy("Upload is still settling. Try again."));}
            current.try_cancel()?;
            successor.last_chunk_at=Instant::now();
            successor.ready=true;
            successor.root=current.root.clone();
            successor.received=current.received;
            *current=successor;
            Ok(json!({"upload_id":id,"path":current.path,"chunk_bytes":UPLOAD_CHUNK_BYTES,"received":current.received}))
        })))
    }
}
