//! Admission: from a stored call, which names the hosted project, to the
//! run the hook's agent lives in.
//!
//! The socket stores what the hosted side sends, so a call's
//! `binding.target.entity_id` is the hosted hook's project id; the run is
//! known only to this device's hook registry. The stored row, the socket gate
//! and every retry keep that project binding. The run is resolved afresh from
//! a validated active hook record at claim and again at admission, the agents
//! confirm the live run still belongs to the project and owns the agent, and
//! only the copy handed to them carries the run.
//!
//! At admission the inbox's drain asks `already_enqueued`, then
//! `targets.check`, then `enqueue`, all for one message. The fallible
//! registry read happens in `check`, after receipt reconciliation, where an
//! `Err` ends the drain without charging the message. The checked result is
//! carried to `enqueue` for that call only through a one-call slot.

use super::runner::StopSignal;
use super::targets::LocalRegistry;
use crate::store::webhook_inbox::{
    PendingWebhookMessage, WebhookBinding, WebhookCallId, WebhookFailureCode, WebhookTarget,
};
use crate::store::StoreError;
use crate::webhook_inbox::{
    DrainReport, EnqueueError, TargetCheck, WebhookInbox, WebhookMessageSink, WebhookTargets,
};
use std::cell::RefCell;
use std::sync::{Mutex, PoisonError};

/// The agents' side of admission: why no message for `target` (a run and
/// agent) may land for a hook bound to `project_id`, if none may.
pub trait AgentRoster {
    fn webhook_target_refusal(
        &self,
        project_id: &str,
        target: &WebhookTarget,
    ) -> Option<WebhookFailureCode>;
}

/// Both the claim probe and the drain use the device's own admission policy.
pub trait SharedAgents {
    type Agents: WebhookMessageSink + AgentRoster;
    fn lock_agents(&self) -> impl std::ops::DerefMut<Target = Self::Agents> + '_;
}

impl<T: AgentRoster + WebhookMessageSink> SharedAgents for Mutex<T> {
    type Agents = T;
    fn lock_agents(&self) -> impl std::ops::DerefMut<Target = T> + '_ {
        self.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl<T: SharedAgents> AgentRoster for T {
    fn webhook_target_refusal(
        &self,
        project_id: &str,
        target: &WebhookTarget,
    ) -> Option<WebhookFailureCode> {
        self.lock_agents()
            .webhook_target_refusal(project_id, target)
    }
}

/// The claim's check: the registry's validated record, then the agents on
/// the run it names. A refused hook never reaches the agents.
pub struct ClaimTargets<'a, R: ?Sized> {
    registry: &'a LocalRegistry,
    roster: &'a R,
}

impl<'a, R: AgentRoster + ?Sized> ClaimTargets<'a, R> {
    pub fn new(registry: &'a LocalRegistry, roster: &'a R) -> Self {
        Self { registry, roster }
    }
}

impl<R: AgentRoster + ?Sized> WebhookTargets for ClaimTargets<'_, R> {
    fn check(&self, id: &WebhookCallId, binding: &WebhookBinding) -> Result<TargetCheck, String> {
        let run = match self.registry.resolve(id, binding)? {
            Ok(run) => run,
            Err(code) => return Ok(TargetCheck::Refuse(code)),
        };
        Ok(
            match self
                .roster
                .webhook_target_refusal(&binding.target.entity_id, &run)
            {
                Some(code) => TargetCheck::Refuse(code),
                None => TargetCheck::Deliver,
            },
        )
    }
}

/// Post up to `limit` queued messages to the runs their hooks name. `gate`
/// is checked before the registry and again after it, since the registry
/// read can wait on the writer; the agents' final ownership check and
/// the post happen together inside `agents`, under whatever lock its caller
/// holds for the whole drain.
///
/// Once `stop` is signalled no further post starts: a stop that lands
/// during the receipt or registry reads leaves that message queued,
/// uncharged, for the next process to reconcile by its operation id.
pub fn drain_resolved<S: WebhookMessageSink + AgentRoster>(
    inbox: &WebhookInbox<'_>,
    gate: &dyn WebhookTargets,
    registry: &LocalRegistry,
    agents: &mut S,
    stop: &StopSignal,
    now_ms: u64,
    limit: usize,
) -> Result<DrainReport, StoreError> {
    let slot = Slot::default();
    let targets = ResolvingTargets {
        gate,
        registry,
        stop,
        slot: &slot,
    };
    let mut sink = ResolvedSink {
        agents,
        slot: &slot,
    };
    inbox.drain_messages(&targets, &mut sink, now_ms, limit)
}

/// The run `check` resolved for one call, waiting for that call's
/// `enqueue`.
pub(crate) struct Resolved {
    pub(crate) call: WebhookCallId,
    pub(crate) run: WebhookTarget,
}

pub(crate) type Slot = RefCell<Option<Resolved>>;

struct ResolvingTargets<'a> {
    gate: &'a dyn WebhookTargets,
    registry: &'a LocalRegistry,
    stop: &'a StopSignal,
    slot: &'a Slot,
}

/// Why a check that passed still does not admit: the runner is stopping.
/// Like any unanswered check it charges nothing.
const STOPPING: &str = "webhook runner stopping";

impl WebhookTargets for ResolvingTargets<'_> {
    fn check(&self, id: &WebhookCallId, binding: &WebhookBinding) -> Result<TargetCheck, String> {
        self.slot.borrow_mut().take();
        if let refused @ TargetCheck::Refuse(_) = self.gate.check(id, binding)? {
            return Ok(refused);
        }
        let run = match self.registry.resolve(id, binding)? {
            Ok(run) => run,
            Err(code) => return Ok(TargetCheck::Refuse(code)),
        };
        // The registry read may have waited on the writer, long enough for
        // the socket to drop or a new welcome to remove the hook.
        if let refused @ TargetCheck::Refuse(_) = self.gate.check(id, binding)? {
            return Ok(refused);
        }
        if self.stop.is_stopped() {
            return Err(STOPPING.to_owned());
        }
        *self.slot.borrow_mut() = Some(Resolved {
            call: id.clone(),
            run,
        });
        Ok(TargetCheck::Deliver)
    }
}

pub(crate) struct ResolvedSink<'a, S> {
    agents: &'a mut S,
    slot: &'a Slot,
}

/// `deliver_step` always checks a message right before enqueueing it, so the
/// slot holds that call's run. Anything else is a bug; it fails closed with
/// a charged retry and never falls back to the stored project binding.
const NOT_RESOLVED: &str = "webhook message reached admission without its checked run";

impl<S: WebhookMessageSink + AgentRoster> WebhookMessageSink for ResolvedSink<'_, S> {
    fn already_enqueued(&self, operation_id: &str) -> Result<bool, String> {
        self.agents.already_enqueued(operation_id)
    }

    fn enqueue(&mut self, message: &PendingWebhookMessage) -> Result<(), EnqueueError> {
        let run = match self.slot.borrow_mut().take() {
            Some(resolved) if resolved.call == message.id => resolved.run,
            _ => return Err(EnqueueError::Retry(NOT_RESOLVED.to_owned())),
        };
        if let Some(code) = self
            .agents
            .webhook_target_refusal(&message.binding.target.entity_id, &run)
        {
            return Err(EnqueueError::Refused(code));
        }
        let mut for_run = message.clone();
        for_run.binding.target = run;
        self.agents.enqueue(&for_run)
    }
}

#[cfg(test)]
impl<'a, S> ResolvedSink<'a, S> {
    pub(crate) fn for_test(agents: &'a mut S, slot: &'a Slot) -> Self {
        Self { agents, slot }
    }
}
