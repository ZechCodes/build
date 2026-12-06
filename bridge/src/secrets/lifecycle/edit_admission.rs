//! Edit admission around the bounded, off-lock opener and serialized writer.
use super::SecretService;
use crate::execution::CallContext;
use crate::secrets::clock::ClockState;
use crate::secrets::edit::{
    next_revision, EditIntent, EditMaterial, EditReply, EditRequest, ReceiptIntent,
};
use crate::secrets::upload::{EditContext, EditDestination, EditExpiry, SealedUploadOpener};
use crate::secrets::{Result, SecretError, SecretValue};
use crate::store::secrets::management::{
    edit::{
        authorize_edit_recipients, edit_highwater, edit_source, move_grant,
        require_edit_source_active, same_grant,
        settlement::{self, EditSettlement},
    },
    ManagementTarget,
};
use rusqlite::Transaction;
use std::fs::File;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::OwnedSemaphorePermit;

use super::versions::PublishGate;

const MAX_NEW_RECOVERIES: u32 = 32;

#[derive(Default)]
pub(super) struct RecoveryBudget {
    started: Option<Instant>,
    used: u32,
}

impl RecoveryBudget {
    fn admit(&mut self) -> Result<()> {
        let now = Instant::now();
        if self
            .started
            .is_none_or(|start| now.duration_since(start) >= Duration::from_secs(60))
        {
            self.started = Some(now);
            self.used = 0;
        }
        if self.used >= MAX_NEW_RECOVERIES {
            return Err(SecretError::Limit);
        }
        self.used += 1;
        Ok(())
    }
}

pub struct EditAdmission {
    pub(crate) opener: Arc<dyn EditOpener>,
    #[cfg(test)]
    pub(crate) writer: Option<Arc<dyn EditWriter>>,
}

impl EditAdmission {
    pub fn new(opener: Arc<SealedUploadOpener>) -> Self {
        Self {
            opener,
            #[cfg(test)]
            writer: None,
        }
    }
}

pub(crate) trait EditOpener: Send + Sync {
    fn open_edit(&self, sealed: &str, context: &EditContext) -> Result<SecretValue>;
}

impl EditOpener for SealedUploadOpener {
    fn open_edit(&self, sealed: &str, context: &EditContext) -> Result<SecretValue> {
        self.open_edit(sealed, context)
    }
}

#[cfg(test)]
pub(crate) struct Replacement {
    pub(crate) bytes: SecretValue,
    pub(crate) sealed_digest: [u8; 32],
}

#[cfg(test)]
pub(crate) trait EditWriter: Send + Sync {
    /// Read the exact apply receipt before comparing the source revision.
    fn replay_apply(
        &self,
        tx: &Transaction<'_>,
        context: &EditContext,
        sealed_digest: Option<&[u8; 32]>,
    ) -> Result<Option<EditReply>>;

    /// Settle a new apply in the final transaction. Material preparation is off-lock.
    fn apply(
        &self,
        tx: &Transaction<'_>,
        context: &EditContext,
        source: &ManagementTarget,
        replacement: Option<Replacement>,
    ) -> Result<EditReply>;

    fn recover(
        &self,
        tx: &Transaction<'_>,
        intent: &ReceiptIntent,
        source: &ManagementTarget,
    ) -> Result<EditReply>;
}

impl SecretService {
    /// The caller captures the service and registration under the app lock.
    /// Every subsequent phase, including the transaction and opening, is off-lock.
    pub fn admit_edit(
        &self,
        caller: &CallContext,
        request: EditRequest,
        admission: &EditAdmission,
    ) -> Result<EditReply> {
        self.require_edit_caller(caller)?;
        match request.bind(self.device_id())? {
            EditIntent::Apply(context, material) => ApplyAttempt {
                service: self,
                caller,
                context: &context,
                admission,
                digest: material.digest(),
            }
            .run(material),
            EditIntent::Recover(intent) => self.admit_recovery(caller, &intent, admission),
        }
    }

    fn require_edit_caller(&self, caller: &CallContext) -> Result<()> {
        if caller.is_verified_device(self.device_id()) && caller.execution_is_live() {
            Ok(())
        } else {
            Err(SecretError::Unauthorized)
        }
    }

    fn admit_recovery(
        &self,
        caller: &CallContext,
        intent: &ReceiptIntent,
        _admission: &EditAdmission,
    ) -> Result<EditReply> {
        let clock = self.state().clock();
        let result = self.inner.writer.durable_transaction_with_barrier(
            |tx| {
                self.require_edit_caller(caller)?;
                let now = clock.wall_seconds().max(edit_highwater(tx)?);
                let source = edit_source(
                    tx,
                    &intent.device_id,
                    intent.actor,
                    &intent.source,
                    &intent.secret_id,
                    now,
                )?;
                #[cfg(test)]
                if let Some(writer) = &_admission.writer {
                    return writer
                        .recover(tx, intent, &source)
                        .map(EditSettlement::replay);
                }
                settlement::recover(tx, intent, &source, now, || {
                    self.inner
                        .edit_recovery_budget
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner())
                        .admit()
                })
            },
            |_, _| self.require_edit_caller(caller),
        )?;
        Ok(self.finish_edit(result))
    }

    fn finish_edit(&self, result: EditSettlement) -> EditReply {
        self.inner.writer.publish_secret_changes(&result.changes);
        result.reply
    }

    #[cfg(test)]
    pub(crate) fn hold_edit_jobs_for_test(&self) -> Vec<tokio::sync::OwnedSemaphorePermit> {
        (0..crate::secrets::MAX_CONCURRENT_JOBS)
            .map(|_| self.job().unwrap())
            .collect()
    }
}

struct ApplyAttempt<'a> {
    service: &'a SecretService,
    caller: &'a CallContext,
    context: &'a EditContext,
    admission: &'a EditAdmission,
    digest: Option<[u8; 32]>,
}

impl ApplyAttempt<'_> {
    fn run(self, material: EditMaterial) -> Result<EditReply> {
        let gate = {
            // Other vault jobs take the clock guard before the SQL writer.
            let mut clock = self.service.state();
            self.service
                .inner
                .writer
                .inspect_secret_edit(|tx| self.check(tx, &mut clock, ApplyPhase::Preflight))?
        };
        let ApplyGate::New(checked) = gate else {
            return self.finish_without_material(SecretError::Conflict);
        };

        let permit = self.service.job()?;
        self.require_caller()?;
        let replacement = self.open(material);
        self.require_caller()?;
        #[cfg(test)]
        if let Some(writer) = &self.admission.writer {
            return self.apply_test_writer(writer.as_ref(), permit, replacement?);
        }
        match replacement.and_then(|value| self.prepare(&checked, value, permit)) {
            Ok(prepared) => self.publish(prepared),
            Err(error) => self.finish_without_material(error),
        }
    }

    fn require_caller(&self) -> Result<()> {
        self.service.require_edit_caller(self.caller)
    }

    fn open(&self, material: EditMaterial) -> Result<Option<SecretValue>> {
        match material {
            EditMaterial::Keep => Ok(None),
            EditMaterial::Replace { sealed_payload, .. } => self
                .admission
                .opener
                .open_edit(&sealed_payload, self.context)
                .map(Some),
        }
    }

    fn prepare(
        &self,
        checked: &CheckedApply,
        replacement: Option<SecretValue>,
        permit: OwnedSemaphorePermit,
    ) -> Result<crate::secrets::PreparedSecretVersion> {
        let context = self.context;
        let mut version = self
            .service
            .inner
            .writer
            .secret_version_context(&context.secret_id)?;
        version.expires_at = context.expiry.resolve(checked.source.current.expires_at);
        let material_version = if same_grant(&context.source, &context.destination) {
            next_revision(context.expected_revision)?
        } else {
            let EditDestination::Set { grant } = &context.destination else {
                return Err(SecretError::Invalid);
            };
            let now = self
                .service
                .state()
                .edit_observation(checked.now)?
                .effective_now;
            version = move_grant::successor_context(version, context, grant, now)?;
            1
        };
        self.service.prepare_version_with_job(
            (&context.secret_id, context.expected_revision),
            version,
            material_version,
            replacement,
            permit,
            File::sync_all,
        )
    }

    fn publish(&self, prepared: crate::secrets::PreparedSecretVersion) -> Result<EditReply> {
        let result = prepared.publish_checked(
            |tx, clock| match self.check(tx, clock, ApplyPhase::Final)? {
                ApplyGate::Replay(reply) => Ok(PublishGate::Replay(EditSettlement::replay(reply))),
                ApplyGate::New(checked) => Ok(PublishGate::Proceed(checked)),
            },
            |tx, checked, prepared| {
                settlement::apply(
                    tx,
                    self.context,
                    &checked.source,
                    self.digest.as_ref(),
                    prepared,
                    checked.now,
                )
            },
            || self.require_caller(),
        )?;
        Ok(self.service.finish_edit(result))
    }

    fn finish_without_material(&self, preparation_error: SecretError) -> Result<EditReply> {
        let mut clock = self.service.state();
        self.service.inner.writer.durable_transaction_with_barrier(
            |tx| match self.check(tx, &mut clock, ApplyPhase::Final)? {
                ApplyGate::Replay(reply) => Ok(reply),
                ApplyGate::New(_) => Err(preparation_error),
            },
            |_, _| self.require_caller(),
        )
    }

    #[cfg(test)]
    fn apply_test_writer(
        &self,
        writer: &dyn EditWriter,
        _permit: OwnedSemaphorePermit,
        replacement: Option<SecretValue>,
    ) -> Result<EditReply> {
        let replacement = replacement
            .zip(self.digest)
            .map(|(bytes, sealed_digest)| Replacement {
                bytes,
                sealed_digest,
            });
        let mut clock = self.service.state();
        self.service.inner.writer.durable_transaction_with_barrier(
            |tx| match self.check(tx, &mut clock, ApplyPhase::Final)? {
                ApplyGate::Replay(reply) => Ok(reply),
                ApplyGate::New(checked) => {
                    writer.apply(tx, self.context, &checked.source, replacement)
                }
            },
            |_, _| self.require_caller(),
        )
    }

    fn load_replay(&self, tx: &Transaction<'_>, now: i64) -> Result<Option<EditReply>> {
        #[cfg(test)]
        if let Some(writer) = &self.admission.writer {
            return writer.replay_apply(tx, self.context, self.digest.as_ref());
        }
        settlement::replay_apply(tx, self.context, self.digest.as_ref(), now)
    }

    fn check(
        &self,
        tx: &Transaction<'_>,
        clock: &mut ClockState,
        phase: ApplyPhase,
    ) -> Result<ApplyGate> {
        self.require_caller()?;
        let context = self.context;
        let observation = clock.edit_observation(edit_highwater(tx)?)?;
        let source = edit_source(
            tx,
            &context.device_id,
            &context.actor,
            &context.source,
            &context.secret_id,
            observation.effective_now,
        )?;
        require_edit_source_active(tx, &context.source)?;
        if let Some(reply) = self.load_replay(tx, observation.effective_now)? {
            return Ok(ApplyGate::Replay(reply));
        }
        self.service.vault()?;
        require_edit_revision(context, &source)?;
        let current = &source.current;
        if phase == ApplyPhase::Preflight
            && clock.expired_at(
                &current.id,
                current.created_at,
                current.attached_at,
                current.expires_at,
                &observation,
            )
        {
            return Err(SecretError::Expired);
        }
        phase.validate_deadline(context.expiry, observation.now, observation.rollback)?;
        authorize_edit_recipients(tx, context)?;
        Ok(ApplyGate::New(Box::new(CheckedApply {
            source,
            now: observation.effective_now,
        })))
    }
}

struct CheckedApply {
    source: ManagementTarget,
    now: i64,
}

enum ApplyGate {
    New(Box<CheckedApply>),
    Replay(EditReply),
}

fn require_edit_revision(context: &EditContext, source: &ManagementTarget) -> Result<()> {
    let current = &source.current;
    if current.attached_at.is_none() || current.revoked_at.is_some() || !current.blob_present {
        return Err(SecretError::Unavailable);
    }
    if current.revision != context.expected_revision {
        return Err(SecretError::Conflict);
    }
    let same_expiry = context.expiry.resolve(current.expires_at) == current.expires_at;
    if same_expiry
        && same_grant(&context.source, &context.destination)
        && context.value_mode == crate::secrets::upload::EditValueMode::Keep
    {
        return Err(SecretError::Invalid);
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ApplyPhase {
    Preflight,
    Final,
}

impl ApplyPhase {
    fn validate_deadline(self, expiry: EditExpiry, now: i64, rollback: bool) -> Result<()> {
        if !matches!(expiry, EditExpiry::Keep {}) && rollback {
            return Err(SecretError::ClockRollback);
        }
        if let EditExpiry::Set { expires_at } = expiry {
            let seconds = expires_at.checked_sub(now).ok_or(SecretError::Invalid)?;
            return match self {
                Self::Preflight => crate::secrets::upload::validate_upload_ttl(seconds),
                Self::Final if seconds > 0 => Ok(()),
                Self::Final => Err(SecretError::Expired),
            };
        }
        Ok(())
    }
}

#[test]
fn secret_edit_deadline_range_applies_at_admission_and_final_writer_rechecks_expiry() {
    let expiry = EditExpiry::Set { expires_at: 160 };
    assert!(ApplyPhase::Preflight
        .validate_deadline(expiry, 100, false)
        .is_ok());
    assert!(matches!(
        ApplyPhase::Preflight.validate_deadline(expiry, 101, false),
        Err(SecretError::Invalid)
    ));
    assert!(ApplyPhase::Final
        .validate_deadline(expiry, 159, false)
        .is_ok());
    assert!(matches!(
        ApplyPhase::Final.validate_deadline(expiry, 160, false),
        Err(SecretError::Expired)
    ));
}
