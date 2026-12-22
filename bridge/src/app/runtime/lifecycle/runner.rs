use super::claims::LifecycleClaim;
use crate::app::conversations::ResetScope;
use crate::app::runtime::sessions::TerminalCleanupCandidate;
use crate::app::AppState;
use crate::app::VerbReply;
use crate::lifecycle::{Performed, WorktreeMutation};
use std::path::PathBuf;

/// Write one lifecycle job's result down. The reply is the verb's answer, or
/// the next stage's work when settling starts another lifecycle job: that
/// stage goes back up to the drain by return value, like a verb's first one.
pub trait LifecycleSettlement<O>: Send + 'static {
    fn settle(self, state: &mut AppState, result: Result<O, String>) -> Result<VerbReply, String>;

    /// A settlement that hands work on can pass this claim to the next stage.
    fn settle_claimed(
        self,
        state: &mut AppState,
        result: Result<O, String>,
        _claim: &LifecycleClaim,
    ) -> Result<VerbReply, String>
    where
        Self: Sized,
    {
        self.settle(state, result)
    }
}

/// A closure settles with an answer (`Value`) or with whatever reply the
/// verb it calls gives back (`VerbReply`).
impl<O, F, R> LifecycleSettlement<O> for F
where
    F: FnOnce(&mut AppState, Result<O, String>) -> Result<R, String> + Send + 'static,
    R: Into<VerbReply>,
{
    fn settle(self, state: &mut AppState, result: Result<O, String>) -> Result<VerbReply, String> {
        self(state, result).map(Into::into)
    }
}

pub struct AppReservation {
    pub(super) claim: LifecycleClaim,
    pub(super) terminal_cleanup: Vec<TerminalCleanupCandidate>,
}

impl AppReservation {
    pub fn row_only(claim: LifecycleClaim) -> Self {
        Self {
            claim,
            terminal_cleanup: Vec::new(),
        }
    }
    fn roll_back(&self, _state: &mut AppState) {}
}

struct PendingLifecycle<T, S> {
    reservation: AppReservation,
    task: T,
    settlement: S,
    #[cfg(test)]
    gate: Option<crate::test_support::off_lock::OffLockGate>,
}
struct CompletedLifecycle<O, S> {
    reservation: AppReservation,
    result: Result<Performed<O>, String>,
    settlement: S,
}

trait DeferredLifecycle: Send {
    fn run(self: Box<Self>) -> Box<dyn ApplyLifecycle>;
}
trait ApplyLifecycle: Send {
    fn apply(self: Box<Self>, state: &mut AppState) -> Result<VerbReply, String>;
}

pub struct WorktreeLifecycleJob {
    work: Box<dyn DeferredLifecycle>,
    filesystem_paths: Option<Vec<PathBuf>>,
    settlement_scope: Option<ResetScope>,
}
/// The settlement and the reservation it needs. Without a scope it takes
/// the device.
pub struct LifecycleOutcome {
    settlement: Box<dyn ApplyLifecycle>,
    scope: Option<ResetScope>,
}

impl<T, S> DeferredLifecycle for PendingLifecycle<T, S>
where
    T: WorktreeMutation,
    S: LifecycleSettlement<T::Output>,
{
    fn run(self: Box<Self>) -> Box<dyn ApplyLifecycle> {
        #[cfg(test)]
        if let Some(gate) = &self.gate {
            gate.arrive();
        }
        Box::new(CompletedLifecycle {
            reservation: self.reservation,
            result: self.task.perform(),
            settlement: self.settlement,
        })
    }
}

impl<O, S> ApplyLifecycle for CompletedLifecycle<O, S>
where
    O: Send + 'static,
    S: LifecycleSettlement<O>,
{
    fn apply(self: Box<Self>, state: &mut AppState) -> Result<VerbReply, String> {
        let CompletedLifecycle {
            reservation,
            result,
            settlement,
        } = *self;
        let project_id = reservation.claim.row().project_id.as_deref();
        let answer = match result {
            Ok(Performed { change, output }) => {
                for root in &change.gone {
                    state.reap_terminal_candidates_at(&reservation.terminal_cleanup, root);
                }
                state.amend_checkouts(project_id, &change);
                match settlement.settle_claimed(state, Ok(output), &reservation.claim) {
                    Ok(answer) => Ok(answer),
                    Err(error) => {
                        state.amend_checkouts(project_id, &change);
                        reservation.roll_back(state);
                        Err(error)
                    }
                }
            }
            Err(error) => {
                let settled = settlement.settle_claimed(state, Err(error), &reservation.claim);
                reservation.roll_back(state);
                settled
            }
        };
        if reservation.claim.finish() {
            state.note_board_changed();
        }
        answer
    }
}

impl WorktreeLifecycleJob {
    pub fn run(self) -> LifecycleOutcome {
        LifecycleOutcome {
            settlement: self.work.run(),
            scope: self.settlement_scope,
        }
    }

    pub(in crate::app) fn set_settlement_scope(&mut self, scope: ResetScope) {
        self.settlement_scope = Some(scope);
    }

    pub(in crate::app) fn set_filesystem_paths(&mut self, paths: Vec<PathBuf>) {
        self.filesystem_paths = Some(paths);
    }

    pub(in crate::app) fn filesystem_paths(&self) -> Option<&[PathBuf]> {
        self.filesystem_paths.as_deref()
    }
}
impl LifecycleOutcome {
    pub fn apply(self, state: &mut AppState) -> Result<VerbReply, String> {
        self.settlement.apply(state)
    }

    pub(in crate::app) fn settlement_scope(&self) -> Option<&ResetScope> {
        self.scope.as_ref()
    }
}

#[cfg(not(test))]
pub fn bind_lifecycle<T, S>(
    reservation: AppReservation,
    task: T,
    settlement: S,
) -> WorktreeLifecycleJob
where
    T: WorktreeMutation,
    S: LifecycleSettlement<T::Output>,
{
    WorktreeLifecycleJob {
        work: Box::new(PendingLifecycle {
            reservation,
            task,
            settlement,
        }),
        filesystem_paths: None,
        settlement_scope: None,
    }
}

#[cfg(test)]
pub fn bind_lifecycle_with_gate<T, S>(
    reservation: AppReservation,
    task: T,
    settlement: S,
    gate: Option<crate::test_support::off_lock::OffLockGate>,
) -> WorktreeLifecycleJob
where
    T: WorktreeMutation,
    S: LifecycleSettlement<T::Output>,
{
    WorktreeLifecycleJob {
        work: Box::new(PendingLifecycle {
            reservation,
            task,
            settlement,
            gate,
        }),
        filesystem_paths: None,
        settlement_scope: None,
    }
}
