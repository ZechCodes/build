//! The daily check drives the same deferred suspension stages as the manual
//! verb. The workspace lease is held between stages, with I/O outside the app lock.

use super::{subject_from_workspace, AppMutex, AppState, LoggedAppLock, ReclaimPolicy};
use crate::app::workspaces::suspension::{Action, Automatic, WORKSPACE_NOT_QUIET};
use crate::app::DeferredNext;
use crate::reclaim::LifecycleRecord;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

pub(super) enum AutomaticOutcome {
    Active,
    Failed {
        reason: String,
        last_quiet: Box<LifecycleRecord>,
    },
}

pub(super) type AutomaticOutcomes = HashMap<String, AutomaticOutcome>;

impl AppState {
    pub(super) fn auto_suspend_quiet(
        state: &Arc<AppMutex>,
        now_ms: i64,
        policy: &ReclaimPolicy,
    ) -> AutomaticOutcomes {
        if !policy.auto_suspend {
            return HashMap::new();
        }
        let (day, candidates, live_policy) = {
            let app = LoggedAppLock::lock_device_read(state, "workspace.auto_suspend.candidates");
            let Some((day, owed)) =
                app.owed_idle_digests(now_ms, policy, &AutomaticOutcomes::new())
            else {
                return HashMap::new();
            };
            let candidates: Vec<_> = owed
                .into_iter()
                .flat_map(|(_, workspaces)| workspaces)
                .filter(|item| item.suspended.is_none() && !item.opted_out)
                .map(|item| (item.subject.workspace_id, item.record))
                .collect();
            (day.to_string(), candidates, app.reclaim_policy_now())
        };
        let mut outcomes = AutomaticOutcomes::new();
        let attempted = !candidates.is_empty();
        for (id, record) in candidates {
            if let Err(error) =
                Self::auto_suspend_one(state, &id, now_ms, policy, &day, &live_policy)
            {
                let outcome =
                    if crate::api::v1::reviews::errors::decode(&error).is_some_and(|error| {
                        error
                            .details()
                            .is_some_and(|details| details["reason"] == WORKSPACE_NOT_QUIET)
                    }) {
                        AutomaticOutcome::Active
                    } else {
                        AutomaticOutcome::Failed {
                            reason: explain(error),
                            last_quiet: Box::new(record),
                        }
                    };
                outcomes.insert(id, outcome);
            }
        }
        if attempted {
            Self::deliver_after_sweep(state);
        }
        outcomes
    }

    fn auto_suspend_one(
        state: &AppMutex,
        id: &str,
        now_ms: i64,
        policy: &ReclaimPolicy,
        day: &str,
        live_policy: &ReclaimPolicy,
    ) -> Result<(), String> {
        let mut job = {
            let mut app = Self::lock_prune(state, "workspace.auto_suspend.reserve", id);
            let Some(row) = app.workspaces.get(id) else {
                return Ok(());
            };
            if row.suspension.is_some()
                || row.auto_suspend_disabled()
                || app.reclaim_stop.load(std::sync::atomic::Ordering::Relaxed)
                || app.reclaim_policy_now() != *live_policy
                || app
                    .workspace_lifecycle
                    .get(id)
                    .is_none_or(|record| !record.idle)
            {
                return Ok(());
            }
            let subject = subject_from_workspace(
                row,
                Ok(Vec::new()),
                Vec::new(),
                app.workspace_boundary(row),
                app.conversation_activity_of(row),
                app.workspace_lifecycle.get(id).cloned(),
            );
            let action = Automatic {
                day: day.to_owned(),
                now_ms,
                policy: policy.clone(),
                subject,
                live_policy: live_policy.clone(),
            };
            let (_, work) = app
                .begin_workspace_suspension(id, Action::Suspend, Some(action))?
                .into_parts();
            app.claim_deferred(work.expect("suspend requires an inspection"), None)
        };
        #[cfg(test)]
        if let Some(hook) = BEFORE_INSPECT.with(std::cell::RefCell::take) {
            hook();
        }
        loop {
            let done = job.run();
            let mut app = Self::lock_prune(state, "workspace.auto_suspend.settle", id);
            match app.apply_deferred_stage("workspace.suspend", &Value::Null, done) {
                DeferredNext::Answered(result) => return result.map(drop),
                DeferredNext::Again(next) => job = next,
            }
        }
    }
}

fn explain(error: String) -> String {
    let Some(error_detail) = crate::api::v1::reviews::errors::decode(&error) else {
        return error;
    };
    let Some(blockers) = error_detail
        .details()
        .and_then(|details| details["blockers"].as_array())
    else {
        return error_detail.message().to_owned();
    };
    blockers
        .iter()
        .filter_map(|blocker| {
            let reason = blocker["reason"].as_str()?;
            Some(match blocker["directory"].as_str() {
                Some(directory) => format!("{directory}: {reason}"),
                None => reason.to_owned(),
            })
        })
        .collect::<Vec<_>>()
        .join("; ")
}

#[cfg(test)]
type BeforeInspect = Box<dyn FnOnce()>;
#[cfg(test)]
thread_local! {
    static BEFORE_INSPECT: std::cell::RefCell<Option<BeforeInspect>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(in crate::app) fn before_auto_suspend_inspection(hook: impl FnOnce() + 'static) {
    BEFORE_INSPECT.with_borrow_mut(|slot| assert!(slot.replace(Box::new(hook)).is_none()));
}
