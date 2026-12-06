//! Edit admission around the bounded, off-lock opener and serialized writer.
use super::SecretService;
use crate::execution::CallContext;
use crate::secrets::clock::ClockState;
use crate::secrets::edit::{EditIntent, EditMaterial, EditReply, EditRequest, ReceiptIntent};
use crate::secrets::upload::{EditContext, EditExpiry, SealedUploadOpener};
use crate::secrets::{Result, SecretError, SecretValue};
use crate::store::secrets::management::{
    edit::{
        authorize_edit_recipients, edit_highwater, edit_source, require_edit_source_active,
        same_grant,
    },
    ManagementTarget,
};
use rusqlite::Transaction;
use std::sync::Arc;

pub(crate) struct EditAdmission {
    pub(crate) opener: Arc<dyn EditOpener>,
    pub(crate) writer: Arc<dyn EditWriter>,
}

pub(crate) trait EditOpener: Send + Sync {
    fn open_edit(&self, sealed: &str, context: &EditContext) -> Result<SecretValue>;
}

impl EditOpener for SealedUploadOpener {
    fn open_edit(&self, sealed: &str, context: &EditContext) -> Result<SecretValue> {
        self.open_edit(sealed, context)
    }
}

pub(crate) struct Replacement {
    pub(crate) bytes: SecretValue,
    pub(crate) sealed_digest: [u8; 32],
}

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
    pub(crate) fn admit_edit(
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
            EditIntent::Recover(intent) => {
                self.admit_recovery(caller, &intent, admission.writer.as_ref())
            }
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
        writer: &dyn EditWriter,
    ) -> Result<EditReply> {
        let clock = self.state().clock();
        self.inner.writer.durable_transaction_with_barrier(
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
                writer.recover(tx, intent, &source)
            },
            |_, _| self.require_edit_caller(caller),
        )
    }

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
        let store = &self.service.inner.writer;
        let potential_replay = {
            // Other vault jobs take the clock guard before the SQL writer.
            let mut clock = self.service.state();
            store.inspect_secret_edit(|tx| {
                self.check(tx, &mut clock, ApplyPhase::Preflight)
                    .map(|gate| matches!(gate, ApplyGate::Replay(_)))
            })?
        };

        let (_permit, prepared) = if potential_replay {
            (None, Ok(PreparedApply::Replay))
        } else {
            let permit = self.service.job()?;
            self.require_caller()?;
            (Some(permit), self.open(material))
        };

        self.require_caller()?;
        let prepared = prepared?;
        let mut clock = self.service.state();
        store.durable_transaction_with_barrier(
            |tx| match self.check(tx, &mut clock, ApplyPhase::Final)? {
                ApplyGate::Replay(reply) => Ok(reply),
                ApplyGate::New(source) => self.admission.writer.apply(
                    tx,
                    self.context,
                    &source,
                    prepared.into_material()?,
                ),
            },
            |_, _| self.require_caller(),
        )
    }

    fn require_caller(&self) -> Result<()> {
        self.service.require_edit_caller(self.caller)
    }

    fn open(&self, material: EditMaterial) -> Result<PreparedApply> {
        let replacement = match material {
            EditMaterial::Keep => None,
            EditMaterial::Replace {
                sealed_payload,
                sealed_digest,
            } => Some(Replacement {
                bytes: self
                    .admission
                    .opener
                    .open_edit(&sealed_payload, self.context)?,
                sealed_digest,
            }),
        };
        Ok(PreparedApply::Material(replacement))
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
        if let Some(reply) =
            self.admission
                .writer
                .replay_apply(tx, context, self.digest.as_ref())?
        {
            return Ok(ApplyGate::Replay(reply));
        }
        self.service.vault()?;
        require_edit_revision(context, &source)?;
        let current = &source.current;
        if clock.expired_at(
            &current.id,
            current.created_at,
            current.attached_at,
            current.expires_at,
            &observation,
        ) {
            return Err(SecretError::Expired);
        }
        phase.validate_deadline(context.expiry, observation.now, observation.rollback)?;
        authorize_edit_recipients(tx, context)?;
        Ok(ApplyGate::New(Box::new(source)))
    }
}

enum PreparedApply {
    Replay,
    Material(Option<Replacement>),
}

impl PreparedApply {
    fn into_material(self) -> Result<Option<Replacement>> {
        match self {
            Self::Replay => Err(SecretError::Conflict),
            Self::Material(replacement) => Ok(replacement),
        }
    }
}

enum ApplyGate {
    New(Box<ManagementTarget>),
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
    let same_expiry = match context.expiry {
        EditExpiry::Keep {} => true,
        EditExpiry::None {} => current.expires_at.is_none(),
        EditExpiry::Set { expires_at } => current.expires_at == Some(expires_at),
    };
    if same_expiry
        && same_grant(&context.source, &context.destination)
        && context.value_mode == crate::secrets::upload::EditValueMode::Keep
    {
        return Err(SecretError::Invalid);
    }
    Ok(())
}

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
