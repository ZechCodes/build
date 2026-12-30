//! One step of the runner at a time, on a blocking thread: claim, open,
//! run, settle; drain admissions; recover leases; prune.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use super::admission::{drain_resolved, ClaimTargets, SharedAgents};
use super::call::{prepare, Prepared};
use super::keys::{prune_retired_keys, PruneError};
use super::targets::LocalRegistry;
use crate::store::webhook_inbox::{ClaimedWebhookCall, WebhookFailureCode, WebhookSettlement};
use crate::store::{Store, StoreError};
use crate::webhook_crypto::{KeyStoreError, RecipientKeyStore};
use crate::webhook_handler::{
    HandlerFailure, HandlerLimits, ScriptRevision, ScriptStore, WebhookRequest,
};
use crate::webhook_inbox::{ClaimError, DrainReport, TargetCheck, WebhookInbox, WebhookTargets};
use crate::webhook_socket::RevocationGate;

/// How long past its script's deadline a claim stays leased, so a run that
/// ends at its deadline still settles under its own lease.
const LEASE_MARGIN_MS: u64 = 60_000;

/// Calls one tick runs before it admits, bounding the time between drains.
pub const RUN_BATCH: usize = 4;

/// Admissions under one hold of the app lock; the lock is released between
/// ticks.
pub const DRAIN_BATCH: usize = 4;

/// Reported outcomes are forgotten after this long. Hosted history and
/// settings already hold them; the relay retains a call for at most seven
/// days, so a replay this late cannot arrive.
pub const REPORTED_OUTCOME_HORIZON_MS: u64 = 30 * 24 * 60 * 60 * 1000;

/// Runs one opened call's pinned script. Blocks; the runner calls it from a
/// blocking thread and never under the app lock.
pub trait CallHandler: Send + Sync {
    fn run(
        &self,
        revision: &ScriptRevision,
        request: &WebhookRequest,
    ) -> Result<String, HandlerFailure>;

    /// How long a claim is held for one run of this handler.
    fn lease_ms(&self) -> u64;
}

/// The production handler: #1513's pinned scripts under fixed limits.
pub struct PinnedScripts {
    scripts: ScriptStore,
    limits: HandlerLimits,
}

impl PinnedScripts {
    pub fn new(scripts: ScriptStore, limits: HandlerLimits) -> Self {
        Self { scripts, limits }
    }
}

impl CallHandler for PinnedScripts {
    fn run(
        &self,
        revision: &ScriptRevision,
        request: &WebhookRequest,
    ) -> Result<String, HandlerFailure> {
        self.scripts
            .run(revision, request, &self.limits)
            .map(|input| input.into_text())
    }

    fn lease_ms(&self) -> u64 {
        let deadline = u64::try_from(self.limits.deadline().as_millis()).unwrap_or(u64::MAX);
        deadline.saturating_add(LEASE_MARGIN_MS)
    }
}

/// Milliseconds since the epoch, in the key store's clock domain.
pub type RunnerClock = Arc<dyn Fn() -> u64 + Send + Sync>;

/// Set once at daemon stop; every step checks it before it claims, before
/// it starts a script and before each admission.
#[derive(Debug, Clone, Default)]
pub struct StopSignal(Arc<AtomicBool>);

impl StopSignal {
    pub fn stop(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_stopped(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// What a runner is built from.
pub struct RunnerParts<A> {
    pub store: Store,
    /// The same instance (and so the same lock) registration uses.
    pub keys: RecipientKeyStore,
    pub gate: RevocationGate,
    pub handler: Arc<dyn CallHandler>,
    /// The app state behind the app lock.
    pub agents: Arc<A>,
    pub clock: RunnerClock,
}

/// What one [`WebhookRunner::run_one`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ran {
    /// Nothing claimable: every pending call is done, waiting or refused.
    Idle,
    /// The runner is stopping: nothing was claimed, or the claim went back.
    Stopped,
    /// The call was refused before any script: it could not be opened, or
    /// its hook was no longer in force when the script was due to start.
    Refused(WebhookFailureCode),
    /// The call settled with its script's answer: queued, or failed.
    Settled(Result<(), WebhookFailureCode>),
}

/// Why a step did nothing. None of these charge the call an attempt.
#[derive(Debug, thiserror::Error)]
pub enum RunError {
    /// No current hook list, or the registry did not answer.
    #[error(transparent)]
    Claim(#[from] ClaimError),
    /// The keyring could not be read; the claim was handed back.
    #[error("webhook keyring unreadable: {0}")]
    Keys(KeyStoreError),
    #[error(transparent)]
    Store(#[from] StoreError),
}

pub struct WebhookRunner<A> {
    store: Store,
    keys: RecipientKeyStore,
    gate: RevocationGate,
    registry: LocalRegistry,
    handler: Arc<dyn CallHandler>,
    agents: Arc<A>,
    clock: RunnerClock,
    stop: StopSignal,
    #[cfg(test)]
    probe: Option<Box<dyn Fn(Waypoint) + Send + Sync>>,
}

impl<A: SharedAgents> WebhookRunner<A> {
    pub fn new(parts: RunnerParts<A>) -> Self {
        Self {
            registry: LocalRegistry::new(parts.store.clone()),
            store: parts.store,
            keys: parts.keys,
            gate: parts.gate,
            handler: parts.handler,
            agents: parts.agents,
            clock: parts.clock,
            stop: StopSignal::default(),
            #[cfg(test)]
            probe: None,
        }
    }

    pub fn gate(&self) -> &RevocationGate {
        &self.gate
    }

    pub fn stop_signal(&self) -> StopSignal {
        self.stop.clone()
    }

    fn now(&self) -> u64 {
        (self.clock)()
    }

    /// Every call left running by the last process goes back to pending (or
    /// fails once out of attempts). Must succeed before the first claim and
    /// before the socket dials.
    pub fn recover_after_restart(&self) -> Result<usize, StoreError> {
        WebhookInbox::new(&self.store).recover_after_restart(self.now())
    }

    /// Return calls whose lease ran out. Returns how many changed.
    pub fn maintain(&self) -> Result<usize, StoreError> {
        WebhookInbox::new(&self.store).recover_expired(self.now())
    }

    /// Drop retired keys no stored call needs, then reported outcomes past
    /// [`REPORTED_OUTCOME_HORIZON_MS`]. Never takes the app lock.
    pub fn prune(&self) -> Result<(), PruneError> {
        let now = self.now();
        prune_retired_keys(&self.store, &self.keys, now)?;
        self.store
            .webhook_prune_reported(now.saturating_sub(REPORTED_OUTCOME_HORIZON_MS))?;
        Ok(())
    }

    /// Claim the oldest deliverable call and run it to a settlement. The
    /// claim passes the socket's hook list, then the local registry and the
    /// roster; the script runs outside the app lock.
    ///
    /// The stop signal is read before the claim and again just before the
    /// script, after the roster check (which may have waited on the app
    /// lock) and the keyring read (which may have waited on the key store):
    /// a claim made before a stop is handed back uncharged and its script
    /// never starts.
    pub fn run_one(&self) -> Result<Ran, RunError> {
        if self.stop.is_stopped() {
            return Ok(Ran::Stopped);
        }
        let inbox = WebhookInbox::new(&self.store);
        let targets = self
            .gate
            .then(ClaimTargets::new(&self.registry, &*self.agents));
        let Some(claimed) = inbox.claim(self.now(), self.handler.lease_ms(), &targets)? else {
            return Ok(Ran::Idle);
        };
        self.reached(Waypoint::Prepare);
        let prepared = match prepare(&self.keys, &claimed) {
            Ok(prepared) => prepared,
            Err(error) => {
                self.hand_back(&claimed)?;
                return Err(RunError::Keys(error));
            }
        };
        if self.stop.is_stopped() {
            self.hand_back(&claimed)?;
            return Ok(Ran::Stopped);
        }
        if matches!(prepared, Prepared::Ready { .. }) {
            if let Some(ran) = self.recheck_binding(&claimed)? {
                return Ok(ran);
            }
        }
        self.settle(&inbox, &claimed, prepared)
    }

    /// Check the claim's hook again just before its script: the connection
    /// may have ended, or a fresh welcome or a local revocation may have
    /// dropped the hook, while the claim waited on the roster and the
    /// keyring. With no hook list the claim goes back uncharged; a hook no
    /// longer in force refuses the call. `None` means the script may start.
    ///
    /// Read the connection gate after the local registry snapshot, then
    /// check for a stop before giving the claim to the handler.
    fn recheck_binding(&self, claimed: &ClaimedWebhookCall) -> Result<Option<Ran>, RunError> {
        let current = match self.registry.check(&claimed.id, &claimed.binding) {
            Ok(TargetCheck::Deliver) => {
                self.reached(Waypoint::Recheck);
                self.gate.check(&claimed.id, &claimed.binding)
            }
            refused => refused,
        };
        if self.stop.is_stopped() {
            self.hand_back(claimed)?;
            return Ok(Some(Ran::Stopped));
        }
        match current {
            Ok(TargetCheck::Deliver) => Ok(None),
            Ok(TargetCheck::Refuse(code)) => {
                let refusal = WebhookSettlement::Refused(code);
                self.store
                    .webhook_settle(&claimed.id, claimed.attempt, refusal, self.now())?;
                Ok(Some(Ran::Refused(code)))
            }
            Err(unavailable) => {
                self.hand_back(claimed)?;
                Err(ClaimError::TargetsUnavailable(unavailable).into())
            }
        }
    }

    fn settle(
        &self,
        inbox: &WebhookInbox<'_>,
        claimed: &ClaimedWebhookCall,
        prepared: Prepared,
    ) -> Result<Ran, RunError> {
        let output = match prepared {
            Prepared::Refused(code) => {
                let refusal = WebhookSettlement::Refused(code);
                self.store
                    .webhook_settle(&claimed.id, claimed.attempt, refusal, self.now())?;
                return Ok(Ran::Refused(code));
            }
            Prepared::ScriptFailed(code) => Err(code),
            Prepared::Ready { revision, request } => self
                .handler
                .run(&revision, &request)
                .map_err(|failure| failure_code(&failure)),
        };
        inbox.complete(claimed, output.clone(), self.now())?;
        Ok(Ran::Settled(output.map(drop)))
    }

    /// Return a claim untried; its attempt is not charged.
    fn hand_back(&self, claimed: &ClaimedWebhookCall) -> Result<(), StoreError> {
        self.store
            .webhook_release_claim(&claimed.id, claimed.attempt)
    }

    /// Admit up to `limit` queued messages under one hold of the app lock,
    /// one at a time. The stop signal is read after the lock wait, before
    /// each admission and again after its receipt and registry reads; a
    /// post that landed before a stop is reconciled by its operation id on
    /// the next drain. With nothing due the lock is never taken.
    pub fn drain(&self, limit: usize) -> Result<DrainReport, StoreError> {
        let mut report = DrainReport::default();
        if self.stop.is_stopped() || !self.admission_due()? {
            return Ok(report);
        }
        self.reached(Waypoint::AppLock);
        let mut agents = self.agents.lock_agents();
        let inbox = WebhookInbox::new(&self.store);
        for _ in 0..limit {
            if self.stop.is_stopped() {
                break;
            }
            let one = drain_resolved(
                &inbox,
                &self.gate,
                &self.registry,
                &mut *agents,
                &self.stop,
                self.now(),
                1,
            )?;
            report.delivered += one.delivered;
            report.refused += one.refused;
            report.retry += one.retry;
            if one == DrainReport::default() || one.retry > 0 {
                break;
            }
        }
        Ok(report)
    }

    /// Whether any queued message is due for admission. Read before the app
    /// lock, so an idle tick takes neither the lock nor its exclusive Device
    /// scope, and never waits on the store's writer while holding them. A
    /// message queued just after this read waits for the next tick.
    fn admission_due(&self) -> Result<bool, StoreError> {
        let due = self.store.webhook_pending_messages(self.now(), 1)?;
        Ok(!due.is_empty())
    }

    /// One bounded round of background work: return expired leases, run
    /// up to [`RUN_BATCH`] calls, admit up to [`DRAIN_BATCH`] messages under
    /// one hold of the app lock, then prune if `prune`. Returns whether more
    /// work may be waiting, so the service goes again without idling.
    /// Failures are logged by kind only and leave the work for a later tick.
    pub fn tick(&self, prune: bool) -> bool {
        log_failure("lease recovery", self.maintain());
        let ran = self.run_batch();
        let admitted = match self.drain(DRAIN_BATCH) {
            Ok(report) => report.delivered + report.refused > 0,
            Err(error) => {
                log_failure::<()>("admission", Err(error));
                false
            }
        };
        if prune {
            log_failure("pruning", self.prune());
        }
        ran || admitted
    }

    /// Run calls until none is claimable, a step fails or the batch is full.
    fn run_batch(&self) -> bool {
        let mut ran = false;
        for _ in 0..RUN_BATCH {
            match self.run_one() {
                Ok(Ran::Idle | Ran::Stopped) => break,
                Ok(Ran::Refused(_) | Ran::Settled(_)) => ran = true,
                // No hook list (between connections) or a registry outage:
                // nothing was charged and nothing is wrong to report.
                Err(RunError::Claim(ClaimError::TargetsUnavailable(_))) => break,
                Err(error) => {
                    log_failure::<()>("run", Err(error));
                    break;
                }
            }
        }
        ran
    }

    fn reached(&self, _at: Waypoint) {
        #[cfg(test)]
        if let Some(probe) = &self.probe {
            probe(_at);
        }
    }

    /// Call `probe` at each [`Waypoint`], so tests can land a stop exactly
    /// there.
    #[cfg(test)]
    pub(crate) fn with_probe(mut self, probe: impl Fn(Waypoint) + Send + Sync + 'static) -> Self {
        self.probe = Some(Box::new(probe));
        self
    }
}

/// Points a step passes where a stop may land while it waits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Waypoint {
    /// After the entry stop check, about to wait for the app lock.
    AppLock,
    /// After the claim, about to read the keyring.
    Prepare,
    /// The registry snapshot permits the script. The connection and the
    /// stop signal are about to make their final decision.
    Recheck,
}

/// The inbox code for a script failure. Every handler code has one; an
/// unknown one is reported as a setup failure rather than dropped.
fn failure_code(failure: &HandlerFailure) -> WebhookFailureCode {
    failure
        .code()
        .parse()
        .unwrap_or(WebhookFailureCode::HandlerSetupFailed)
}

/// Log a failed background step by its error alone: store, keyring and
/// claim errors name what failed, never a call's contents.
fn log_failure<T>(step: &str, result: Result<T, impl std::fmt::Display>) {
    if let Err(error) = result {
        crate::logline::say(format!("webhook runner: {step} failed: {error}"));
    }
}
