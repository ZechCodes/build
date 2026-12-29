//! Session-owned uploads. App owns admission; file services own staging I/O.
use super::deferred::{FilePublication, FileTarget, PreparedFile};
use super::{AppState, FileScope};
use crate::api::v1::git::{FsUploadBeginParams, FsUploadChunkParams, FsUploadIdParams};
use crate::api::ApiError;
use crate::app::{AppMutex, VerbReply};
use crate::carrier::{Opening, SessionSender};
use crate::scoped_upload::{Destination, StagedFile};
use crate::staging_ledger::StagingLedger;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex, TryLockError};
use std::time::{Duration, Instant};

mod attachment;
mod resume;
use crate::scoped_upload::MAX_UPLOAD_BYTES;
use attachment::Attachment;
pub(in crate::app) use resume::Receipt;
use resume::Resume;
use serde_json::Value;
pub(in crate::app) const UPLOAD_CHUNK_BYTES: u64 = 4 * 1_048_576;
const UPLOAD_SESSION_LIMIT: usize = 8;
const UPLOAD_TOTAL_LIMIT: usize = 64;
const ACTIVE: u8 = 0;
const CANCELLED: u8 = 1;
const PUBLISHING: u8 = 2;
const UPLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

type UploadFailure = (ApiError, bool);
type ReopenResult = Result<Option<crate::workspace::FileReopen>, ApiError>;
type FinishedUpload = (Value, ReopenResult);

struct UploadFile {
    staged: StagedFile,
    attachment: Option<attachment::Writer>,
    received: u64,
}

/// Clones reserve quota and keep staging alive while an off-lock service runs.
/// No app-lock path takes `file`; source serialization precedes its acquisition.
#[derive(Clone)]
pub(in crate::app) struct Upload {
    target: FileTarget,
    attachment: Option<Attachment>,
    resume: Option<Resume>,
    ready: bool,
    received: u64,
    root: PathBuf,
    path: String,
    owner: String,
    quota_group: Option<String>,
    opening: Opening,
    event_scope: (u64, Option<u64>),
    event_live: Arc<dyn Fn() -> bool + Send + Sync>,
    size: u64,
    last_chunk_at: Instant,
    file: Arc<Mutex<Option<UploadFile>>>,
    lifecycle: Arc<AtomicU8>,
}

impl Upload {
    #[cfg(test)]
    pub(in crate::app) fn simulate_disk_pressure(&self) {
        self.file
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .staged
            .simulate_disk_pressure();
    }

    fn validate(&self) -> Result<(), ApiError> {
        if !self.active() || !self.binding_is_live() {
            return Err(ApiError::not_found("unknown upload_id"));
        }
        Ok(())
    }

    fn binding_is_live(&self) -> bool {
        self.opening.is_open() && (self.event_live)()
    }

    fn validate_scope(&self, app: &AppState, root: &Path) -> Result<(), ApiError> {
        if let Some(attachment) = &self.attachment {
            attachment.validate(app)?;
        }
        let checked = self.target.validate(app, root);
        if let Err(error) = checked {
            let explicit_path = matches!(
                &self.target.scope,
                Some(FileScope::ProjectSource {
                    source_path: Some(_),
                    ..
                })
            );
            if error.code() == "conflict" && !explicit_path {
                return Err(ApiError::invalid_params(
                    "upload scope changed since upload began",
                ));
            }
            return Err(error);
        }
        if root != self.root {
            return Err(ApiError::invalid_params(
                "upload scope changed since upload began",
            ));
        }
        Ok(())
    }

    fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.lifecycle, &other.lifecycle)
    }

    fn active(&self) -> bool {
        self.lifecycle.load(Ordering::Acquire) == ACTIVE
    }

    fn try_cancel(&self) -> Result<(), ApiError> {
        self.lifecycle
            .compare_exchange(ACTIVE, CANCELLED, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| ())
            .map_err(|_| ApiError::not_found("unknown upload_id"))
    }

    fn cancel(&self) {
        let _ = self.try_cancel();
    }

    /// Claim the attempt before staging fsync/rename. Cancellation wins before
    /// this point; afterwards finish owns disk and cache settlement even if
    /// its session closes. A claimed attempt can still return a disk error.
    fn claim_publication(&self) -> Result<(), ApiError> {
        self.validate()?;
        self.lifecycle
            .compare_exchange(ACTIVE, PUBLISHING, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| ApiError::not_found("unknown upload_id"))?;
        if !self.binding_is_live() {
            // A signed reconnect may still claim this complete partial.
            let state = if self.resume.is_some() {
                ACTIVE
            } else {
                CANCELLED
            };
            self.lifecycle.store(state, Ordering::Release);
            return Err(ApiError::not_found("unknown upload_id"));
        }
        Ok(())
    }

    pub(in crate::app) fn dispose(self) {
        self.cancel();
        let mut file = match self.file.try_lock() {
            Ok(file) => file,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            // The running service owns another Arc and will dispose its
            // cancelled payload when it settles. Cancellation need not wait.
            Err(TryLockError::WouldBlock) => return,
        };
        file.take();
    }
}

impl AppState {
    /// Collect dead binding resources under the app lock; staging is disposed
    /// by the caller after releasing it. A claimed finish retains its worker
    /// reference and settles publication even when its map entry is removed.
    pub(in crate::app) fn drop_retired_uploads(&mut self) -> Vec<Upload> {
        self.take_uploads(|upload| upload.resume.is_none() && !upload.binding_is_live())
    }

    pub(in crate::app) fn drop_ended_session_uploads(&mut self, session_id: &str) -> Vec<Upload> {
        self.take_uploads(|upload| {
            upload.resume.is_none() && upload.owner == session_id && !upload.binding_is_live()
        })
    }

    fn take_uploads(&mut self, remove: impl Fn(&Upload) -> bool) -> Vec<Upload> {
        let ids: Vec<String> = self
            .uploads
            .iter()
            .filter(|(_, upload)| remove(upload))
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| self.uploads.remove(&id))
            .inspect(Upload::cancel)
            .collect()
    }

    pub(in crate::app) fn upload_open_within(&self, root: &Path) -> bool {
        self.uploads.values().any(|upload| {
            upload.root.starts_with(root)
                || upload.attachment.as_ref().is_some_and(|a| a.within(root))
        })
    }

    pub fn spawn_upload_reaper(state: Arc<AppMutex>, interval: Duration) {
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(interval).await;
                let sweeping = Arc::clone(&state);
                crate::app::runtime::off_the_workers::off_the_workers(move || {
                    let removed = sweeping.lock().unwrap().take_idle_uploads(Instant::now());
                    for upload in removed {
                        upload.dispose();
                    }
                })
                .await;
            }
        });
    }

    fn take_idle_uploads(&mut self, now: Instant) -> Vec<Upload> {
        self.expire_receipts(now);
        self.take_uploads(|upload| {
            let idle = now.saturating_duration_since(upload.last_chunk_at);
            if upload.resume.is_some() {
                idle >= resume::RETENTION
            } else {
                !upload.binding_is_live() || idle >= UPLOAD_IDLE_TIMEOUT
            }
        })
    }

    #[cfg(test)]
    pub(in crate::app) fn reap_idle_uploads_at(&mut self, now: Instant) -> usize {
        let removed = self.take_idle_uploads(now);
        let count = removed.len();
        for upload in removed {
            upload.dispose();
        }
        count
    }

    fn owned_upload(&self, id: &str, caller: &SessionSender) -> Result<&Upload, ApiError> {
        let upload = self
            .uploads
            .get(id)
            .filter(|upload| {
                upload.active()
                    && upload.binding_is_live()
                    && caller.events_are_live()
                    && upload.event_scope == caller.read_scope()
                    && upload.owner == caller.session_id()
                    && upload.opening.is(&caller.opening())
            })
            .ok_or_else(|| ApiError::not_found("unknown upload_id"))?;
        upload.target.guard_archived_mutation(self)?;
        Ok(upload)
    }

    fn upload_is_current(&self, id: &str, upload: &Upload) -> Result<(), ApiError> {
        // A dispatched chunk may have reached disk just before disconnect.
        // Settle its confirmed offset even when the old reply cannot land.
        if upload.resume.is_none() || !upload.active() {
            upload.validate()?;
        }
        self.uploads
            .get(id)
            .filter(|current| current.same(upload))
            .map(|_| ())
            .ok_or_else(|| ApiError::not_found("unknown upload_id"))
    }

    pub(crate) fn fs_upload_abort(
        &mut self,
        params: FsUploadIdParams,
        caller: &SessionSender,
    ) -> Result<VerbReply, ApiError> {
        // The CAS decides cancellation while the map entry is still present.
        // A finish may have claimed publication after owned_upload's first read.
        self.owned_upload(&params.upload_id, caller)?.try_cancel()?;
        let upload = self
            .uploads
            .remove(&params.upload_id)
            .expect("owned upload");
        Ok(self.defer_file(
            vec![upload.root.clone()],
            move || {
                #[cfg(test)]
                super::service_test::service();
                // A preceding chunk/finish owns another reference; cancellation
                // prevents it publishing and its off-lock drop owns cleanup.
                upload.dispose();
                json!({})
            },
            |_app, answer| Ok(answer),
        ))
    }

    pub(crate) fn fs_upload_begin(
        &mut self,
        params: FsUploadBeginParams,
        caller: &SessionSender,
    ) -> Result<VerbReply, ApiError> {
        if params.size > MAX_UPLOAD_BYTES {
            return Err(ApiError::invalid_params(
                "This file exceeds the 1 GB upload limit.",
            ));
        }
        let (target, attachment) = Attachment::capture(self, &params)?;
        let resume = Resume::verify(&params, caller)?;
        if let Some(request) = &resume {
            if let Some(reply) = self.resume_upload(request, caller, attachment.as_ref())? {
                return Ok(reply);
            }
        }
        if params.resume_only == Some(true) {
            return Err(ApiError::not_found("No unfinished upload to cancel."));
        }
        let removed = self.take_idle_uploads(Instant::now());
        let removed_paths: Vec<_> = removed.iter().map(|upload| upload.root.clone()).collect();
        if !caller.events_are_live() {
            // No staging can be dropped under app on an admission refusal.
            return Ok(self.defer_file(
                removed_paths,
                move || {
                    for upload in removed {
                        upload.dispose();
                    }
                },
                |_app, ()| Err::<VerbReply, _>(ApiError::not_found("client session has ended")),
            ));
        }
        // The first RTC offer precedes hello, when the browser learns it
        // can persist a pairing hint. Never bind this fallback to the opening
        // or use it to authenticate a resume.
        let quota_group = caller.upload_quota_group().or_else(|| {
            let hint = uuid::Uuid::parse_str(params.quota_hint.as_deref()?).ok()?;
            Some(format!("rtc-{hint}"))
        });
        let owned = self
            .uploads
            .values()
            .filter(|upload| {
                upload.owner == caller.session_id()
                    || (quota_group.is_some() && quota_group == upload.quota_group)
                    || upload
                        .resume
                        .as_ref()
                        .zip(resume.as_ref())
                        .is_some_and(|(held, next)| held.same_client(next))
            })
            .count();
        if self.uploads.len() >= UPLOAD_TOTAL_LIMIT || owned >= UPLOAD_SESSION_LIMIT {
            return Ok(self.defer_file(
                removed_paths,
                move || {
                    for upload in removed {
                        upload.dispose();
                    }
                },
                |_app, ()| {
                    Err::<VerbReply, _>(ApiError::busy(
                        "too many open uploads; finish or abort an upload first",
                    ))
                },
            ));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let parent = params.parent.as_deref().unwrap_or_default();
        let path = match &attachment {
            Some(_) => crate::app::conversations::sanitize_attachment_name(&params.name),
            None if parent.is_empty() => params.name.clone(),
            None => format!("{parent}/{}", params.name),
        };
        let upload = Upload {
            root: target.recorded_root.clone(),
            path,
            attachment,
            resume,
            received: 0,
            ready: false,
            target: target.clone(),
            owner: caller.session_id().into(),
            quota_group,
            opening: caller.opening(),
            event_scope: caller.read_scope(),
            event_live: caller.event_liveness(),
            size: params.size,
            last_chunk_at: Instant::now(),
            file: Arc::new(Mutex::new(None)),
            lifecycle: Arc::new(AtomicU8::new(ACTIVE)),
        };
        self.uploads.insert(id.clone(), upload.clone());
        // Clean expired staging on the same off-lock preparation trip.
        let captured = target.clone();
        let create_home = upload.attachment.is_some();
        let mut paths = removed_paths;
        paths.push(target.recorded_root.clone());
        Ok(self.defer_file(
            paths,
            move || {
                for upload in removed {
                    upload.dispose();
                }
                if create_home {
                    std::fs::create_dir_all(&captured.recorded_root).map_err(|e| {
                        ApiError::internal(format!("Cannot create the attachments folder: {e}"))
                    })?;
                }
                captured.prepare()
            },
            move |app, prepared| {
                let result = app.start_upload_begin(id.clone(), upload, params, prepared);
                if result.is_err() {
                    app.uploads.remove(&id);
                }
                result
            },
        ))
    }

    fn discard_upload(&mut self, id: String, upload: Upload, error: ApiError) -> VerbReply {
        // A queued finish can outlive the opening that dispatched it.
        // A successor shares its file descriptor, never its lifecycle.
        if self
            .uploads
            .get(&id)
            .is_some_and(|current| !current.same(&upload))
        {
            return self.defer_file(Vec::new(), || (), |_app, ()| Err::<VerbReply, _>(error));
        }
        self.uploads.remove(&id);
        upload.cancel();
        self.defer_file(
            vec![upload.root.clone()],
            move || upload.dispose(),
            |_app, ()| Err::<VerbReply, _>(error),
        )
    }

    fn start_upload_begin(
        &mut self,
        id: String,
        mut upload: Upload,
        params: FsUploadBeginParams,
        prepared: Result<PreparedFile, ApiError>,
    ) -> Result<VerbReply, ApiError> {
        let prepared = prepared?;
        self.upload_is_current(&id, &upload)?;
        upload.target.validate(self, &prepared.root)?;
        upload.root = prepared.root.clone();
        self.uploads.get_mut(&id).expect("admitted upload").root = prepared.root.clone();
        let work = upload.clone();
        let ledger = StagingLedger::for_process(&self.state_root);
        Ok(self.defer_file(
            vec![prepared.root.clone()],
            move || {
                #[cfg(test)]
                super::service_test::service();
                work.validate()?;
                let mut file = work.file.lock().unwrap();
                work.validate()?;
                let payload = if let Some(attachment) = &work.attachment {
                    attachment.stage(&prepared.root, &id, work.size, &ledger)?
                } else {
                    let destination = Destination::open(
                        &prepared.root,
                        params.parent.as_deref().unwrap_or_default(),
                        &params.name,
                    )?;
                    let mut staged =
                        destination.stage(&id, params.replace.unwrap_or(false), &ledger)?;
                    staged.reserve(work.size)?;
                    UploadFile {
                        staged,
                        received: 0,
                        attachment: None,
                    }
                };
                let path = work.path.clone();
                *file = Some(payload);
                drop(file);
                Ok((id, path, work, prepared))
            },
            move |app, result: Result<_, ApiError>| match result {
                Ok((id, path, work, _prepared)) => {
                    let checked = app
                        .upload_is_current(&id, &work)
                        .and_then(|()| work.validate_scope(app, &_prepared.root));
                    if let Err(error) = checked {
                        return Ok(app.discard_upload(id, work, error));
                    }
                    app.uploads.get_mut(&id).expect("current upload").ready = true;
                    Ok(json!({"upload_id":id,"path":path,"chunk_bytes":UPLOAD_CHUNK_BYTES}).into())
                }
                Err(error) => {
                    app.uploads.retain(|_, current| !current.same(&upload));
                    Err(error)
                }
            },
        ))
    }

    pub(crate) fn fs_upload_chunk(
        &mut self,
        params: FsUploadChunkParams,
        caller: &SessionSender,
    ) -> Result<VerbReply, ApiError> {
        let upload = self.owned_upload(&params.upload_id, caller)?.clone();
        let target = upload.target.clone();
        Ok(self.prepare_file(target, move |app, _target, prepared| {
            let prepared = prepared?;
            app.upload_is_current(&params.upload_id, &upload)?;
            upload.validate_scope(app, &prepared.root)?;
            let work = upload.clone();
            Ok(app.defer_file(
                vec![prepared.root.clone()],
                move || {
                    let result = write_upload_chunk(&work, &params, &prepared.root);
                    if result.as_ref().is_err_and(|(_, fatal)| *fatal) {
                        work.file.lock().unwrap().take();
                    }
                    (result, params.upload_id, work, prepared)
                },
                move |app, (result, id, work, _prepared)| {
                    if let Err(error) = app.upload_is_current(&id, &work) {
                        return Ok(app.discard_upload(id, work, error));
                    }
                    match result {
                        Ok(received) => {
                            let current = app.uploads.get_mut(&id).expect("owned upload");
                            current.received = received;
                            current.last_chunk_at = Instant::now();
                            Ok(json!({"received":received}).into())
                        }
                        Err((error, fatal)) => {
                            if fatal {
                                app.uploads.remove(&id);
                            }
                            Err(error)
                        }
                    }
                },
            ))
        }))
    }

    pub(crate) fn fs_upload_finish(
        &mut self,
        params: FsUploadIdParams,
        caller: &SessionSender,
    ) -> Result<VerbReply, ApiError> {
        let upload = self.owned_upload(&params.upload_id, caller)?.clone();
        let mut target = upload.target.clone();
        if upload.attachment.is_none() {
            target.destination = Some(upload.path.clone());
        }
        Ok(self.prepare_file(target, move |app, target, prepared| {
            let prepared = match prepared.and_then(|prepared| {
                app.upload_is_current(&params.upload_id, &upload)?;
                upload.validate_scope(app, &prepared.root)?;
                Ok(prepared)
            }) {
                Ok(prepared) => prepared,
                Err(error) if error.code() == "busy" => return Err(error),
                Err(error) => return Ok(app.discard_upload(params.upload_id, upload, error)),
            };
            let reopened = app.file_reopen(&target)?;
            let work = upload.clone();
            let root = prepared.root.clone();
            Ok(app.defer_file(
                vec![root.clone()],
                move || {
                    let result = finish_upload(&work, &root, reopened);
                    if result.as_ref().is_err_and(|(_, fatal)| *fatal) {
                        work.file.lock().unwrap().take();
                    }
                    (result, params.upload_id, work, prepared)
                },
                move |app, (result, id, work, prepared)| {
                    app.settle_upload_finish(result, id, work, &target, &prepared.root)
                },
            ))
        }))
    }

    fn settle_upload_finish(
        &mut self,
        result: Result<FinishedUpload, UploadFailure>,
        id: String,
        upload: Upload,
        target: &FileTarget,
        root: &Path,
    ) -> Result<VerbReply, ApiError> {
        match result {
            Ok((answer, reopened)) => {
                // The publication claim already ordered finish before cancellation.
                // Removing an absent entry cannot resurrect an ended opening.
                self.uploads.remove(&id);
                self.publish_file_mutation(target, root, reopened, FilePublication::Board)?;
                if let Some(attachment) = &upload.attachment {
                    attachment.register(self, answer["path"].as_str().expect("published path"))?;
                }
                self.remember_finish(&upload, &id, &answer);
                Ok(answer.into())
            }
            Err((error, true)) => {
                self.uploads.remove(&id);
                Err(error)
            }
            Err((error, false)) => {
                if let Err(ended) = self.upload_is_current(&id, &upload) {
                    return Ok(self.discard_upload(id, upload, ended));
                }
                Err(error)
            }
        }
    }
}

fn write_upload_chunk(
    upload: &Upload,
    params: &FsUploadChunkParams,
    root: &Path,
) -> Result<u64, (ApiError, bool)> {
    #[cfg(test)]
    super::service_test::service();
    let checked = || -> Result<Vec<u8>, ApiError> {
        upload.validate()?;
        if root != upload.root {
            return Err(ApiError::invalid_params(
                "upload scope changed since upload began",
            ));
        }
        if params.content_b64.len() as u64 > UPLOAD_CHUNK_BYTES.div_ceil(3) * 4 {
            return Err(ApiError::invalid_params(
                "upload chunk exceeds the 4194304-byte limit",
            ));
        }
        crate::encoding::b64decode(&params.content_b64).map_err(ApiError::invalid_params)
    };
    let bytes = checked().map_err(|error| (error, false))?;
    let mut file = upload.file.lock().unwrap();
    let file = file
        .as_mut()
        .ok_or_else(|| (ApiError::busy("upload is still beginning"), false))?;
    file.staged
        .validate_parent(root)
        .map_err(|error| (error, false))?;
    if params.offset != file.received {
        return Err((
            ApiError::invalid_params("upload offset must equal received bytes"),
            false,
        ));
    }
    if bytes.len() as u64 > UPLOAD_CHUNK_BYTES || file.received + bytes.len() as u64 > upload.size {
        return Err((
            ApiError::invalid_params("upload chunk exceeds chunk size or declared upload size"),
            false,
        ));
    }
    upload.validate().map_err(|error| (error, false))?;
    file.staged
        .write_chunk(params.offset, &bytes)
        .map_err(|error| (error, true))?;
    if let Some(attachment) = &mut file.attachment {
        attachment
            .append(params.offset, &bytes)
            .map_err(|e| (e, true))?;
    }
    file.received += bytes.len() as u64;
    Ok(file.received)
}

fn finish_upload(
    upload: &Upload,
    root: &Path,
    reopened: Option<crate::workspace::FileReopen>,
) -> Result<FinishedUpload, UploadFailure> {
    #[cfg(test)]
    super::service_test::service();
    upload
        .validate()
        .map_err(|error| (error, upload.resume.is_none()))?;
    if root != upload.root {
        return Err((
            ApiError::invalid_params("upload scope changed since upload began"),
            true,
        ));
    }
    let mut file = upload.file.lock().unwrap();
    let active = file
        .as_mut()
        .ok_or_else(|| (ApiError::busy("upload is still beginning"), false))?;
    if active.received != upload.size {
        return Err((
            ApiError::invalid_params("upload must receive the declared size before finishing"),
            false,
        ));
    }
    active
        .staged
        .validate_parent(root)
        .map_err(|error| (error, true))?;
    #[cfg(test)]
    super::service_test::before_publish();
    upload
        .claim_publication()
        .map_err(|error| (error, upload.resume.is_none()))?;
    #[cfg(test)]
    super::service_test::after_publish_claim();
    let answer = match (&upload.attachment, &mut active.attachment) {
        (Some(target), Some(writer)) => writer
            .finish(target, root, &mut active.staged, upload.size)
            .map_err(|e| (e, true))?,
        _ => {
            let path = active
                .staged
                .finish(upload.size)
                .map_err(|error| (error, true))?;
            json!({"path":path,"size":upload.size})
        }
    };
    // Remove the published staging descriptor off-lock, including failures.
    file.take();
    Ok((answer, super::deferred::persist_reopen(reopened)))
}

#[cfg(test)]
mod binding_resources {
    use super::*;
    use std::sync::atomic::AtomicBool;

    fn context(opening: Opening, scope: u64) -> (SessionSender, Arc<AtomicBool>) {
        let live = Arc::new(AtomicBool::new(true));
        let check = live.clone();
        (
            SessionSender::legacy("same-session", opening, Arc::new(|_| true)).bound(
                scope,
                Arc::new(move || check.load(Ordering::Acquire)),
                Arc::new(Mutex::new(())),
            ),
            live,
        )
    }

    fn upload(root: &Path, state: &Path, context: &SessionSender) -> Upload {
        let destination = Destination::open(root, "", "finished.txt").unwrap();
        let staged = destination
            .stage(
                &uuid::Uuid::new_v4().to_string(),
                false,
                &StagingLedger::for_process(state),
            )
            .unwrap();
        Upload {
            target: FileTarget::host(root.to_path_buf()),
            attachment: None,
            resume: None,
            ready: true,
            received: 0,
            root: root.to_path_buf(),
            path: "finished.txt".into(),
            owner: context.session_id().into(),
            quota_group: None,
            opening: context.opening(),
            event_scope: context.read_scope(),
            event_live: context.event_liveness(),
            size: 0,
            last_chunk_at: Instant::now(),
            file: Arc::new(Mutex::new(Some(UploadFile {
                staged,
                attachment: None,
                received: 0,
            }))),
            lifecycle: Arc::new(AtomicU8::new(ACTIVE)),
        }
    }

    #[test]
    fn successor_cannot_use_old_binding_upload_and_reaper_releases_staging() {
        let root = tempfile::tempdir().unwrap();
        let opening = Opening::new();
        let (old, live) = context(opening.clone(), 1);
        let (new, _) = context(opening, 2);
        let state = tempfile::tempdir().unwrap();
        let mut app = AppState::new_unrooted(state.path(), "main", true, "unused.sock");
        app.uploads
            .insert("upload".into(), upload(root.path(), state.path(), &old));
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
        assert!(app
            .fs_upload_abort(
                FsUploadIdParams {
                    upload_id: "upload".into()
                },
                &new
            )
            .is_err());
        assert!(app
            .fs_upload_finish(
                FsUploadIdParams {
                    upload_id: "upload".into()
                },
                &new
            )
            .is_err());
        assert!(app
            .fs_upload_chunk(
                FsUploadChunkParams {
                    upload_id: "upload".into(),
                    offset: 0,
                    content_b64: String::new()
                },
                &new
            )
            .is_err());
        live.store(false, Ordering::Release);
        assert_eq!(app.reap_idle_uploads_at(Instant::now()), 1);
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
        assert!(app.uploads.is_empty());
    }

    #[test]
    fn publication_claim_settles_after_binding_replacement() {
        let root = tempfile::tempdir().unwrap();
        let (old, live) = context(Opening::new(), 1);
        let state = tempfile::tempdir().unwrap();
        let upload = upload(root.path(), state.path(), &old);
        upload.claim_publication().unwrap();
        live.store(false, Ordering::Release);
        assert!(upload.try_cancel().is_err());
        let mut file = upload.file.lock().unwrap();
        file.as_mut().unwrap().staged.finish(0).unwrap();
        file.take();
        assert!(root.path().join("finished.txt").is_file());
    }

    #[test]
    fn replaced_binding_cannot_continue_or_publish_its_upload() {
        let root = tempfile::tempdir().unwrap();
        let (old, live) = context(Opening::new(), 1);
        let state = tempfile::tempdir().unwrap();
        let upload = upload(root.path(), state.path(), &old);
        live.store(false, Ordering::Release);
        assert!(upload.validate().is_err());
        assert!(upload.claim_publication().is_err());
    }
}
