use super::run_recovery::{RunRecoveryEvidence, RunRecoveryWork};
use crate::app::runtime::deferred::JobKind;
#[cfg(test)]
use crate::app::OffLockGate;
use crate::app::{
    plan_state_str, run_state_str, AppMutex, AppState, ImplementationCaller, OffLockJob,
    PendingAgentTurn,
};
use crate::operation::{OperationReceipt, OperationStatus};
use crate::orchestrator::{ActivePlan, ActiveRun};
use crate::plan::PlanEvent;
use crate::run::{RunEvent, RunState, StageProgressState, StagePublication};
use crate::store::{now_rfc3339, PersistedArchivedWorktree, PersistedPlan, PersistedRun, Store};
use serde_json::{json, Value};
use std::collections::HashMap;

pub(in crate::app) struct StoredTasks {
    pub(in crate::app) store: Store,
    pub(in crate::app) plans: Vec<PersistedPlan>,
    pub(in crate::app) runs: Vec<PersistedRun>,
    pub(in crate::app) archived_worktrees: Vec<PersistedArchivedWorktree>,
    pub(in crate::app) captures: Vec<crate::capture::Capture>,
    pub(in crate::app) attention: HashMap<String, crate::attention::Attention>,
    pub(in crate::app) operations: Vec<OperationReceipt>,
}

pub(in crate::app) use crate::lifecycle::{
    classify_stage_publication, StagePublicationQuery, StagePublications,
};

/// One vanished run, with git's verdict on its stages already in hand.
pub(in crate::app) struct DecidedVanishedRun {
    pub(in crate::app) run_id: String,
    pub(in crate::app) published: StagePublications,
}

/// A project can be removed and restored at the same ID and path. Keep
/// its original registration through both workers and final settlement.
pub(in crate::app) struct VanishedRunQuery {
    project_id: Option<String>,
    registration: Option<u64>,
    stages: StagePublicationQuery,
}

impl VanishedRunQuery {
    fn current_on_worker(&self, state: &AppMutex) -> bool {
        // Return a bool so the guard cannot span a path probe or a fetch.
        crate::timing::LoggedAppLock::lock(state, "app.vanished_run.validate")
            .vanished_binding_is_current(self)
    }
}

/// The vanished runs one board read found, on their way to a verdict.
pub(in crate::app) struct VanishedRunSweep {
    pub(in crate::app) queries: Vec<VanishedRunQuery>,
    #[cfg(test)]
    pub(in crate::app) gate: Option<OffLockGate>,
}

impl VanishedRunSweep {
    /// The board observation can be stale. Confirm absence without touching Git.
    fn probe(self, current: impl Fn(&VanishedRunQuery) -> bool) -> Vec<VanishedRunQuery> {
        #[cfg(test)]
        if let Some(gate) = self.gate {
            gate.arrive();
        }
        self.queries
            .into_iter()
            .filter(current)
            .filter(|query| matches!(query.stages.checkout.try_exists(), Ok(false)))
            .collect()
    }
}

impl OffLockJob for VanishedRunSweep {
    const APPLY_LABEL: &str = "app.off_lock_job.apply.vanished_run_sweep";
    type Claim = ();
    type Decided = Vec<VanishedRunQuery>;

    fn kind(&self) -> JobKind {
        JobKind::VanishedRunSweep
    }

    fn claim(&mut self) {}

    fn decide(self) -> Self::Decided {
        self.probe(|_| true)
    }

    fn decide_on_worker(self, state: &AppMutex) -> Self::Decided {
        self.probe(|query| query.current_on_worker(state))
    }

    fn apply(state: &mut AppState, (): (), mut missing: Self::Decided) {
        missing.retain(|query| state.vanished_query_is_current(query));
        if missing
            .iter()
            .any(|query| !query.stages.completions.is_empty())
        {
            // Keep the single-flight claim until Git settles or abandons it.
            state.run_off_lock(VanishedStageCheck(missing));
            return;
        }
        state.archive_vanished_runs(
            missing
                .into_iter()
                .map(|query| DecidedVanishedRun {
                    run_id: query.stages.run_id,
                    published: StagePublications::default(),
                })
                .collect(),
        );
    }

    fn abandon(state: &mut AppState, (): ()) {
        state.vanished_run_sweep_in_flight = false;
    }
}

/// Only a still-current missing run may refresh its upstream tracking ref.
pub(in crate::app) struct VanishedStageCheck(pub(in crate::app) Vec<VanishedRunQuery>);

impl VanishedStageCheck {
    fn classify(
        self,
        current: impl Fn(&VanishedRunQuery) -> bool,
    ) -> Vec<(VanishedRunQuery, StagePublications)> {
        self.0
            .into_iter()
            // Check lazily. A preceding fetch in this batch can take long
            // enough for a later run to change bindings.
            .filter(current)
            .filter_map(|query| {
                let published = query.stages.classify_vanished()?;
                Some((query, published))
            })
            .collect()
    }
}

impl OffLockJob for VanishedStageCheck {
    const APPLY_LABEL: &str = "app.off_lock_job.apply.vanished_stage_check";
    type Claim = ();
    type Decided = Vec<(VanishedRunQuery, StagePublications)>;

    fn kind(&self) -> JobKind {
        JobKind::VanishedStageCheck
    }

    fn claim(&mut self) {}

    fn decide(self) -> Self::Decided {
        self.classify(|_| true)
    }

    fn decide_on_worker(self, state: &AppMutex) -> Self::Decided {
        self.classify(|query| query.current_on_worker(state))
    }

    fn apply(state: &mut AppState, (): (), decided: Self::Decided) {
        let current = decided
            .into_iter()
            .filter(|(query, _)| state.vanished_query_is_current(query))
            .map(|(query, published)| DecidedVanishedRun {
                run_id: query.stages.run_id,
                published,
            })
            .collect();
        state.archive_vanished_runs(current);
    }

    fn abandon(state: &mut AppState, (): ()) {
        state.vanished_run_sweep_in_flight = false;
    }
}

/// Write git's verdict onto a vanished run's stages: one whose commits never
/// left this machine, or that never completed, is marked incomplete.
/// Returns the stages that were. Pure bookkeeping — the git it judges by is
/// [`StagePublicationQuery::classify_vanished`].
pub(in crate::app) fn reconcile_missing_run_worktree(
    active: &mut ActiveRun,
    published: &StagePublications,
) -> Vec<String> {
    let mut affected = Vec::new();
    for progress in &mut active.stages {
        let publication = published.of(&progress.stage_id);
        progress.publication = publication;
        let in_flight = progress.state != StageProgressState::Completed;
        if publication == StagePublication::Local || in_flight {
            progress.invalidation_reason = Some(
                "Task worktree disappeared before this stage's commits were verified pushed or merged"
                    .to_string(),
            );
            affected.push(progress.stage_id.clone());
        }
    }
    affected
}

/// What the checkout's archive record adds to an archived row: how it was
/// finished, and where it stood when it was. Overwrites only the keys it owns,
/// so a run's own facts (title, state, the branch it ran on) survive.
pub(in crate::app) fn merge_archived_worktree_facts(
    row: &mut serde_json::Map<String, Value>,
    record: &PersistedArchivedWorktree,
) {
    row.insert("worktree_id".into(), json!(record.worktree_id));
    row.insert("action".into(), json!(record.action));
    row.insert("head_sha".into(), json!(record.head_sha));
    row.insert("upstream".into(), json!(record.upstream));
    row.insert("unpushed".into(), json!(record.unpushed));
    row.insert("dirty_files".into(), json!(record.dirty_files));
    if row.get("finished_at").is_none_or(Value::is_null) {
        row.insert("finished_at".into(), json!(record.archived_at));
    }
}

/// What a conversation says when the agent's PROCESS ended with a turn still in
/// flight: nobody is coming back to hand it over, so the turn is closed here.
///
/// `Interrupted` rather than `IdleUnreported`, because the two differ by whether
/// the agent is still there. `IdleUnreported` reads "went quiet without
/// reporting done" — an agent alive at its prompt with nothing to say. A killed
/// harness is not quiet, it is gone, which is exactly what `Interrupted` already
/// means ("the session did not survive"); boot recovery writes the same event
/// for the same reason after a daemon restart. It is attention-class, and that
/// class is what ENDS a turn — so `working_since` goes `None`, the row and the
/// agent's bubble stop claiming work is happening, and the entry says why.
pub(in crate::app) fn record_session_loss_in_thread(
    thread: &mut crate::thread::Thread,
    loss: crate::thread::SessionLoss,
    now: &str,
) {
    thread.push_event(
        crate::thread::ThreadEventKind::Interrupted,
        Some(loss.summary().to_string()),
        None,
        None,
        now,
    );
}

pub(in crate::app) fn load_stored_tasks(
    dir: std::path::PathBuf,
    config: Option<&serde_json::Value>,
    config_absent: bool,
) -> Result<StoredTasks, String> {
    let store = match config {
        Some(config) => Store::new_with_secret_config(dir, config),
        None if config_absent => Store::new_with_absent_config(dir),
        None => Store::new(dir),
    }
    .map_err(|error| error.to_string())?;
    store
        .refuse_a_rolled_back_store()
        .map_err(|error| error.to_string())?;
    match store.import_json_store() {
        Ok(0) => {}
        Ok(imported) => eprintln!("store: imported {imported} records from the JSON store"),
        Err(error) => return Err(format!("store import failed: {error}")),
    }
    match store.end_tracking_on_finished_tasks() {
        Ok(0) => {}
        Ok(ended) => eprintln!("store: ended tracking on {ended} finished tasks"),
        // Bookkeeping: a store that could not drop them still serves.
        Err(error) => eprintln!("store: ending tracking on finished tasks: {error}"),
    }
    match store.triage_parentless_into_later() {
        Ok(0) => {}
        Ok(triaged) => eprintln!("store: moved {triaged} parentless agent tasks into Later"),
        // Bookkeeping too: a store that could not triage still serves.
        Err(error) => eprintln!("store: triaging parentless tasks into Later: {error}"),
    }
    match store.follow_work_for_the_user() {
        Ok(0) => {}
        Ok(followed) => eprintln!("store: followed {followed} tasks assigned to the user"),
        // Bookkeeping again: they are followed at their next assignment.
        Err(error) => eprintln!("store: following tasks assigned to the user: {error}"),
    }
    for source in store
        .review_action_source_paths()
        .map_err(|error| error.to_string())?
    {
        if let Err(error) = crate::reviews::git_actions::recover_pr_fences(&source) {
            eprintln!("review fence recovery: {}: {error}", source.display());
        }
    }
    for source in store
        .recoverable_review_actions()
        .map_err(|error| error.to_string())?
        .into_iter()
        .map(|action| action.source_path)
        .collect::<std::collections::HashSet<_>>()
    {
        match crate::reviews::git_actions::recover_temporary_worktrees(&source) {
            Ok(count) if count > 0 => eprintln!(
                "review recovery: removed {count} temporary checkouts for {}",
                source.display()
            ),
            Ok(_) => {}
            Err(error) => eprintln!("review recovery: {}: {error}", source.display()),
        }
    }
    crate::reviews::merge::recover(&store)?;
    let interrupted = store
        .interrupt_review_actions()
        .map_err(|error| error.to_string())?;
    if interrupted > 0 {
        eprintln!("store: marked {interrupted} interrupted review actions");
    }
    // Recovery mutates operation-owned messages and the thread sequence kept
    // in each agent skeleton. Read plans and runs only after those writes, or
    // restoration would hydrate the pre-recovery copies and later overwrite
    // the recovered status with stale state.
    let operations = store
        .recover_operations()
        .map_err(|error| error.to_string())?;
    Ok(StoredTasks {
        plans: store.load_all_plans().map_err(|error| error.to_string())?,
        runs: store.load_all_runs().map_err(|error| error.to_string())?,
        archived_worktrees: store
            .load_all_archived_worktrees()
            .map_err(|error| error.to_string())?,
        captures: store
            .load_all_captures()
            .map_err(|error| error.to_string())?,
        attention: store
            .read_attention()
            .map_err(|error| format!("load attention: {error}"))?,
        operations,
        store,
    })
}

#[cfg(test)]
pub(in crate::app) fn unregistered_restore_for(
    active: &ActiveRun,
) -> crate::worktree::UnregisteredRestore {
    super::run_recovery::restore_ownership(active.adopted)
}

impl AppState {
    pub(in crate::app) fn restore_stored_tasks(
        &mut self,
        stored: StoredTasks,
    ) -> Result<(), String> {
        let StoredTasks {
            store,
            plans,
            runs,
            archived_worktrees,
            captures,
            attention,
            operations,
        } = stored;
        self.board.attention_mut().replace_entries(attention);
        self.comment_reads =
            crate::app::comment_reads::CommentReads::start(store.clone(), self.changes())?;
        self.store = Some(store);
        self.recover_project_deletions()?;
        self.board.replace_archived(
            archived_worktrees
                .into_iter()
                .map(|record| (record.worktree_id.clone(), record))
                .collect(),
        );
        self.recover_captures(captures)?;
        self.restore_plans_before_runs(plans, runs)?;
        self.settle_project_rosters();
        self.rebuild_session_summaries()?;
        self.rebuild_user_session()?;
        self.restore_workspace_lifecycle()?;
        self.restore_source_syncs()?;
        self.restore_operations(operations);
        self.seed_conversation_attention_sequences();
        self.seed_anchors_for_records_without_one();
        self.migrate_legacy_dismissals();
        self.close_recovered_working_intervals();
        self.initialize_device_lifecycle()?;
        self.rebuild_provider_notice_retries();
        self.tell_unconfirmed_recordings(None);
        Ok(())
    }

    pub(in crate::app) fn restore_operations(&mut self, operations: Vec<OperationReceipt>) {
        for receipt in operations {
            if receipt.status == OperationStatus::Queued {
                let receipt = self.receipt_for_reader(receipt);
                if let Some(turn) = PendingAgentTurn::for_delivery_operation(&receipt) {
                    self.delivery_queue.enqueue(turn);
                }
            }
        }
    }

    pub(in crate::app) fn restore_plans_before_runs(
        &mut self,
        plans: Vec<PersistedPlan>,
        runs: Vec<PersistedRun>,
    ) -> Result<(), String> {
        for record in plans {
            self.recover_plan(record)?;
        }
        for record in runs {
            self.recover_run(record)?;
        }
        Ok(())
    }

    /// Historical records carry a stable project key, even while the configured
    /// project is parked or deleted. Recover only an existing identity whose
    /// home is reachable; a record never registers a project.
    fn bind_recovered_project(&mut self, entity_id: &str, key: &str) -> Option<String> {
        self.projects
            .retain_entity_path(entity_id.to_string(), key.to_string());
        let project = self.project_by_key(key)?;
        if !project.home_path.exists() {
            return None;
        }
        let project_id = project.id.clone();
        self.projects
            .bind_entity(entity_id.to_string(), project_id.clone());
        Some(project_id)
    }

    /// An archived boot hydrates the saved record without interpreting missing
    /// disks as a lifecycle transition. Identity still binds when its home is gone.
    fn bind_archived_recovery(&mut self, entity: &str, key: &str) -> bool {
        if !self
            .archived_project_keys()
            .iter()
            .any(|archived| archived == key)
        {
            return false;
        }
        self.projects
            .retain_entity_path(entity.to_string(), key.to_string());
        if let Some(project) = self.project_by_key(key).map(|project| project.id.clone()) {
            self.projects.bind_entity(entity.to_string(), project);
        }
        true
    }

    fn recovery_repo_location(&self, key: &str) -> String {
        self.project_by_key(key)
            .map(|project| project.home_path.display().to_string())
            .unwrap_or_else(|| key.to_string())
    }

    /// Re-attach one persisted plan on boot. The canonical docs live in the
    /// store, so a vanished scratch docs dir never abandons or archives a
    /// plan — a plan that was mid-draft simply surfaces `Interrupted` (its
    /// session died with the daemon); the next revision dispatch remakes the
    /// workspace from the store. Recovery never abandons a plan.
    pub(in crate::app) fn recover_plan(&mut self, record: PersistedPlan) -> Result<(), String> {
        self.committed_entities.remember_plan(record.clone());
        let plan_id = record.id.clone();
        let mut active = ActivePlan::reattach(&record);

        let archived = self.bind_archived_recovery(&plan_id, &record.project_path);
        let mut state_changed = false;
        if !archived {
            if active.plan.state.is_working() {
                // The drafting session died with the daemon; the docs are safe in
                // the store. Surface it interrupted (persisted so the verdict
                // survives the next restart too).
                active
                    .plan
                    .apply(PlanEvent::Interrupt)
                    .map_err(|e| format!("recover {plan_id}: {e}"))?;
                // Say so on the conversation: unread is event-driven, so a parked
                // plan whose session died goes quiet unless the event exists.
                active.agents.sole_thread_mut().push_event(
                    crate::thread::ThreadEventKind::Interrupted,
                    Some("Build restarted; the drafting session did not survive".to_string()),
                    None,
                    None,
                    now_rfc3339(),
                );
                state_changed = true;
            }

            // Project ids are persisted, but historical records identify their
            // project by its opaque key. Never recreate a deleted identity from
            // a record, even when its old home still exists.
            let repo_location = self.recovery_repo_location(&record.project_path);
            if self
                .bind_recovered_project(&plan_id, &record.project_path)
                .is_none()
            {
                // The repo is gone; the plan can't be re-dispatched, but its docs
                // remain readable from the store. Keep it legible with a reason.
                eprintln!(
                "recover {plan_id}: project repo {} is gone; plan kept (docs live in the store)",
                repo_location
            );
                if !active.plan.state.is_terminal() {
                    active.last_error = Some(format!("project repo missing at {repo_location}"));
                    state_changed = true;
                }
            }
        }

        // A boot transition (e.g. drafting → interrupted) is a real state
        // change and stamps now; otherwise keep the record's stamp. Old
        // records carry none — fall back to their updated_at. Seed the
        // last-observed state from the (post-recovery) plan so the first
        // post-boot mutation in the same state doesn't false-stamp.
        let state_changed_at = if state_changed {
            now_rfc3339()
        } else {
            record
                .state_changed_at
                .unwrap_or_else(|| record.updated_at.clone())
        };
        self.board.attention_mut().restore_entity_clocks(
            plan_id.clone(),
            record.created_at,
            record.updated_at,
            state_changed_at,
            plan_state_str(&active.plan.state),
        );
        if state_changed {
            self.persist_plan_record(&plan_id, &active)?;
        }
        self.plans.insert(plan_id.clone(), active);
        self.publish_read_owner(&plan_id, true);
        Ok(())
    }

    /// Re-attach one persisted run on boot. The worktree survived on disk (or
    /// it did not); the PTY session died with the previous daemon. A working
    /// state becomes `Interrupted`; a non-terminal run whose worktree vanished
    /// is `Abandoned` (worktree gone, branch kept — exactly what `Abandoned`
    /// means); the repo-missing arms park an adopted run needs-attention and
    /// abandon a native one, both with a reason.
    pub(in crate::app) fn recover_run(&mut self, record: PersistedRun) -> Result<(), String> {
        self.committed_entities.remember_run(record.clone());
        let run_id = record.id.clone();
        // Re-derive `plan_path` from the owning plan (recovered first); adopted
        // runs and orphaned links fall back to the convention default.
        let plan_path = record
            .plan_id
            .as_ref()
            .and_then(|pid| self.plans.get(pid))
            .map(|plan| plan.plan_path.clone())
            .unwrap_or_else(|| crate::templates::DEFAULT_PLAN_PATH.to_string());
        let active = ActiveRun::reattach(&record, plan_path);
        if self.bind_archived_recovery(&run_id, &record.project_path) {
            self.restored_recovery.deferred.insert(run_id.clone());
            self.board.attention_mut().restore_entity_clocks(
                run_id.clone(),
                record.created_at,
                record.updated_at.clone(),
                record.state_changed_at.unwrap_or(record.updated_at),
                run_state_str(&active.run.state),
            );
            self.runs.insert(run_id.clone(), active);
            self.publish_read_owner(&run_id, true);
            return Ok(());
        }

        let work = self.capture_run_recovery(&record, &active);
        let evidence = work.decide();
        self.apply_recovered_run(record, active, evidence)
    }

    pub(super) fn capture_run_recovery(
        &mut self,
        record: &PersistedRun,
        active: &ActiveRun,
    ) -> RunRecoveryWork {
        let project_id = self.bind_recovered_project(&record.id, &record.project_path);
        let isolation = project_id
            .as_deref()
            .and_then(|id| self.projects.get(id))
            .map(|project| self.project_isolation(project))
            .unwrap_or_default();
        RunRecoveryWork {
            record: record.clone(),
            worktree: active.worktree.clone(),
            worktrees: project_id
                .as_deref()
                .and_then(|id| self.projects.get(id))
                .map(|project| project.orch.worktrees().clone()),
            project_id,
            isolation,
            repo_location: self.recovery_repo_location(&record.project_path),
            project_owner: self.is_project_scratch(&record.project_path, &active.worktree.path),
            checkout_away: self.workspaces.storage_away(&active.worktree.path)
                || self.suspended_workspace_at(&active.worktree.path).is_some(),
        }
    }

    pub(super) fn apply_recovered_run(
        &mut self,
        record: PersistedRun,
        mut active: ActiveRun,
        evidence: RunRecoveryEvidence,
    ) -> Result<(), String> {
        let run_id = record.id.clone();
        let RunRecoveryEvidence {
            project_id,
            repo_location,
            publication,
            scratch,
            missing,
            missing_publications,
        } = evidence;
        let (mut state_changed, mut recovery_event) =
            self.recover_run_publication(&mut active, publication);
        let project_owner = self.is_project_scratch(&record.project_path, &active.worktree.path);
        if let Some(Err(error)) = scratch {
            active.last_error = Some(error);
            state_changed = true;
        }
        let (changed, event) = self.recover_missing_run_worktree(
            &run_id,
            &mut active,
            project_id.as_deref(),
            &repo_location,
            missing,
            missing_publications,
        )?;
        state_changed |= changed;
        recovery_event = event.or(recovery_event);
        let mut interrupted = false;
        if !active.run.state.is_terminal() && active.run.state.is_working() {
            active
                .run
                .apply(RunEvent::Interrupt)
                .map_err(|e| format!("recover {run_id}: {e}"))?;
            interrupted = true;
            state_changed = true;
        }

        if project_id.is_none() && !active.run.state.is_terminal() {
            if active.adopted || project_owner {
                // Automated actions never touch an adopted worktree: park the
                // run needs-attention instead of abandoning.
                eprintln!(
                    "recover {run_id}: project repo {} is gone; parking adopted run",
                    repo_location
                );
                if active.run.state.is_working() {
                    active
                        .run
                        .apply(RunEvent::Interrupt)
                        .map_err(|e| format!("recover {run_id}: {e}"))?;
                    interrupted = true;
                }
                active.last_error = Some(format!("project repo missing at {repo_location}"));
                state_changed = true;
            } else {
                // No project to route to and no repo to advance on: abandon it
                // so it stays legible with a reason rather than an orphan.
                eprintln!(
                    "recover {run_id}: project repo {} is gone; abandoning",
                    repo_location
                );
                active
                    .run
                    .apply(RunEvent::Abandon)
                    .map_err(|e| format!("recover {run_id}: {e}"))?;
                active.last_error = Some(format!("project repo missing at {repo_location}"));
                state_changed = true;
            }
        } else if project_id.is_none() {
            eprintln!(
                "recover {run_id}: project repo {} is gone; run kept as history",
                repo_location
            );
        }

        if let (Some(task_id), Some((event, summary))) = (
            active.run.plan_id.as_ref().map(|id| id.0.clone()),
            recovery_event,
        ) {
            if let Ok(mut task) = self.take_plan(&task_id) {
                let mut links = vec![crate::thread::ThreadLink::Implementation {
                    task_id: task_id.clone(),
                    implementation_id: run_id.clone(),
                }];
                if active.worktree.path.exists() {
                    links.push(crate::thread::ThreadLink::Worktree {
                        worktree_id: crate::worktree::external_worktree_id(&active.worktree.path),
                    });
                }
                task.agents.sole_thread_mut().push_event_with_links(
                    event,
                    Some(summary),
                    None,
                    None,
                    links,
                    now_rfc3339(),
                );
                let persisted = self.finish_plan_mutation(task_id, task);
                persisted?;
            }
        }

        if interrupted {
            self.record_on_run_conversation(&mut active, |thread| {
                thread.push_event(
                    crate::thread::ThreadEventKind::Interrupted,
                    Some("Build restarted; the agent session did not survive".to_string()),
                    None,
                    None,
                    now_rfc3339(),
                );
            })?;
        }

        // Same restore discipline as recover_plan: a boot transition stamps
        // now, otherwise keep the record's stamp (falling back to updated_at
        // for pre-field records); seed last-state from the recovered run.
        let state_changed_at = if state_changed {
            now_rfc3339()
        } else {
            record
                .state_changed_at
                .unwrap_or_else(|| record.updated_at.clone())
        };
        self.board.attention_mut().restore_entity_clocks(
            run_id.clone(),
            record.created_at,
            record.updated_at,
            state_changed_at,
            run_state_str(&active.run.state),
        );
        if state_changed {
            self.persist_run_record(&run_id, &active)?;
        }
        self.runs.insert(run_id.clone(), active);
        self.publish_read_owner(&run_id, true);
        Ok(())
    }

    fn recover_missing_run_worktree(
        &mut self,
        run_id: &str,
        active: &mut ActiveRun,
        project_id: Option<&str>,
        repo_location: &str,
        missing: Option<Result<(crate::worktree::Worktree, Option<String>), String>>,
        published: StagePublications,
    ) -> Result<(bool, Option<(crate::thread::ThreadEventKind, String)>), String> {
        let mut state_changed = false;
        let mut recovery_event = None;
        if let Some(restored) = missing {
            match restored {
                Ok((worktree, downgrade)) => {
                    active.worktree = worktree;
                    if let Some(reason) = downgrade {
                        self.note_isolation_downgrade(run_id, active, &reason);
                    }
                    recovery_event = Some((
                        crate::thread::ThreadEventKind::WorktreeRecreated,
                        format!(
                            "Recreated the Task worktree from branch {}",
                            active.worktree.branch()
                        ),
                    ));
                    state_changed = true;
                }
                // A Task's implementation keeps its record: its branch is
                // the lineage the Task's stages were built on, and only the
                // human can say how to get it back.
                Err(error) if active.run.plan_id.is_some() && project_id.is_some() => {
                    active.last_error =
                        Some(format!("Build could not restore this worktree: {error}"));
                    recovery_event = Some((
                        crate::thread::ThreadEventKind::RecoveryFailed,
                        format!("Could not restore the worktree: {error}"),
                    ));
                    state_changed = true;
                }
                Err(error) => {
                    let affected = reconcile_missing_run_worktree(active, &published);
                    active
                        .run
                        .apply(RunEvent::Abandon)
                        .map_err(|e| format!("recover {run_id}: {e}"))?;
                    active.last_error = Some(if project_id.is_some() {
                        format!("worktree recovery failed: {error}")
                    } else {
                        format!("project repo missing at {repo_location}")
                    });
                    recovery_event = Some((
                        crate::thread::ThreadEventKind::RecoveryFailed,
                        format!(
                            "Could not recover the worktree: {error}. {} stage(s) were marked incomplete",
                            affected.len()
                        ),
                    ));
                    state_changed = true;
                }
            }
        }
        Ok((state_changed, recovery_event))
    }

    fn recover_run_publication(
        &mut self,
        active: &mut ActiveRun,
        publication: StagePublication,
    ) -> (bool, Option<(crate::thread::ThreadEventKind, String)>) {
        let Some(attempt) = active.publication_attempt.clone() else {
            return (false, None);
        };
        let proven = match attempt.action.as_str() {
            "push" => matches!(
                publication,
                StagePublication::Pushed | StagePublication::Merged
            ),
            "merge" | "merge_push" => publication == StagePublication::Merged,
            _ => false,
        };
        if proven {
            for progress in &mut active.stages {
                if progress.completion_sha.is_some() {
                    progress.publication = publication;
                    progress.invalidation_reason = None;
                }
            }
            if matches!(attempt.action.as_str(), "merge" | "merge_push") {
                active.run.state = RunState::Merged;
            }
            active.publication_attempt = None;
            active.last_error = None;
            let recovery_event = Some((
                if publication == StagePublication::Merged {
                    crate::thread::ThreadEventKind::Merged
                } else {
                    crate::thread::ThreadEventKind::Pushed
                },
                format!(
                    "Recovered interrupted {} from verified refs at {}",
                    attempt.action, attempt.candidate_sha
                ),
            ));
            (true, recovery_event)
        } else {
            active.last_error = Some(format!(
                "interrupted {} is not yet proven by configured refs (candidate {})",
                attempt.action, attempt.candidate_sha
            ));
            (true, None)
        }
    }

    pub(in crate::app) fn close_recovered_working_intervals(&mut self) {
        if self
            .board
            .attention_mut()
            .close_recovered_working_intervals()
        {
            self.persist_attention();
        }
    }

    /// Write down what the restore found: the checkout is back (or was never
    /// really gone), and the Task's conversation says which. A restore that
    /// failed is refused with git's reason.
    pub(in crate::app) fn settle_restored_checkout(
        &mut self,
        task_id: String,
        run_id: String,
        restored: crate::lifecycle::RestoredCheckout,
        caller: Box<dyn ImplementationCaller>,
    ) -> Result<Value, String> {
        let crate::lifecycle::RestoredCheckout {
            checkout_stood,
            restored,
            downgrade,
        } = restored;
        let worktree = match restored {
            Ok(worktree) => worktree,
            Err(error) => {
                return caller.settle(
                    self,
                    Err(format!("Build could not restore this worktree: {error}")),
                );
            }
        };
        let settled = (|| -> Result<(), String> {
            let mut active = self.take_run(&run_id)?;
            active.worktree = worktree;
            active.last_error = None;
            if let Some(reason) = downgrade {
                self.note_isolation_downgrade(&run_id, &mut active, &reason);
            }
            let worktree_id = crate::worktree::external_worktree_id(&active.worktree.path);
            self.finish_run_mutation(run_id.clone(), active)?;
            let mut task = self.take_plan(&task_id)?;
            task.agents.sole_thread_mut().push_event_with_links(
                if checkout_stood {
                    crate::thread::ThreadEventKind::WorktreeReused
                } else {
                    crate::thread::ThreadEventKind::WorktreeRecreated
                },
                Some(if checkout_stood {
                    "Verified and reused the original Task worktree".to_string()
                } else {
                    "Recreated the Task worktree from its original branch".to_string()
                }),
                None,
                None,
                vec![
                    crate::thread::ThreadLink::Implementation {
                        task_id: task_id.clone(),
                        implementation_id: run_id.clone(),
                    },
                    crate::thread::ThreadLink::Worktree { worktree_id },
                ],
                now_rfc3339(),
            );
            self.finish_plan_mutation(task_id.clone(), task)
        })();
        caller.settle(self, settled.map(|()| run_id.as_str()))
    }

    /// Runs whose checkout vanished, on their way to Archived, decided off the
    /// state lock.
    ///
    /// Checking a run's upstream takes a fetch and two graph walks per stage,
    /// and every board read used to pay for it inline.
    /// Now the board answers with the runs it still has and the sweep archives
    /// them behind it — the same bargain the scan and the diffstats make.
    /// Single-flight: a sweep already running absorbs the next poll's.
    pub(in crate::app) fn sweep_vanished_runs(&mut self) {
        if self.vanished_run_sweep_in_flight {
            return;
        }
        self.recut_project_scratches();
        let queries: Vec<VanishedRunQuery> = self
            .runs
            .iter()
            .filter(|(run_id, _)| {
                self.refuse_archived_entity(run_id).is_ok()
                    && !self.restored_recovery.deferred.contains(*run_id)
            })
            .filter(|(run_id, active)| {
                !active.run.state.is_terminal()
                    && active.run.state != RunState::Created
                    && matches!(active.worktree.path.try_exists(), Ok(false))
                    && !self.is_project_conversation_owner(run_id)
                    && !self.workspaces.storage_away(&active.worktree.path)
                    && self.suspended_workspace_at(&active.worktree.path).is_none()
            })
            .map(|(run_id, active)| self.vanished_query(run_id, active))
            .collect();
        self.schedule_vanished_runs(queries);
    }

    pub(in crate::app) fn schedule_vanished_runs(&mut self, queries: Vec<VanishedRunQuery>) {
        if let Some(sweep) = self.claim_vanished_runs(queries) {
            self.run_off_lock(sweep);
        }
    }

    pub(in crate::app) fn claim_vanished_runs(
        &mut self,
        queries: Vec<VanishedRunQuery>,
    ) -> Option<VanishedRunSweep> {
        if queries.is_empty() || self.vanished_run_sweep_in_flight {
            return None;
        }
        self.vanished_run_sweep_in_flight = true;
        Some(VanishedRunSweep {
            queries,
            #[cfg(test)]
            gate: self.off_lock_gate.clone(),
        })
    }

    /// Cut again the scratch of every live project owner that lost it. A
    /// project's owner is never archived as a vanished run: its scratch is
    /// Build's to make, and archiving it would retire its pinned agent.
    fn recut_project_scratches(&self) {
        for (run_id, active) in &self.runs {
            if self.refuse_archived_entity(run_id).is_err()
                || self.run_recovery_reserved(run_id)
                || active.run.state.is_terminal()
                || active.worktree.path.is_dir()
                || !self.is_project_conversation_owner(run_id)
            {
                continue;
            }
            if let Err(error) = crate::app::projects::recut_project_scratch(&active.worktree.path) {
                eprintln!("{run_id}: {error}");
            }
        }
    }

    /// A run the user deletes must disappear from Build. Any live run whose
    /// worktree vanished retires to Archived: session ended, git's stale
    /// worktree record pruned — the record stays as quiet history. `Created` is
    /// exempt (its worktree may legitimately not exist yet).
    pub(in crate::app) fn archive_vanished_runs(&mut self, decided: Vec<DecidedVanishedRun>) {
        self.vanished_run_sweep_in_flight = false;
        for DecidedVanishedRun { run_id, published } in decided {
            if self.refuse_archived_entity(&run_id).is_err()
                || self.restored_recovery.deferred.contains(&run_id)
            {
                continue;
            }
            // The checkout may have come back, or the run may have been
            // abandoned outright, while the sweep was asking git.
            if self.runs.get(&run_id).is_none_or(|active| {
                !matches!(active.worktree.path.try_exists(), Ok(false))
                    || self.workspaces.storage_away(&active.worktree.path)
                    || self.suspended_workspace_at(&active.worktree.path).is_some()
            }) || self.is_project_conversation_owner(&run_id)
            {
                continue;
            }
            let Ok(mut active) = self.take_run(&run_id) else {
                continue;
            };
            let task_id = active.run.plan_id.as_ref().map(|id| id.0.clone());
            let branch = active.worktree.branch();
            let affected_stages = reconcile_missing_run_worktree(&mut active, &published);
            let worktree_id = crate::worktree::external_worktree_id(&active.worktree.path);
            match active.run.apply(RunEvent::Archive) {
                Ok(_) => {
                    self.prune_worktree_records(&run_id);
                    eprintln!(
                        "archived {run_id}: its worktree {} was deleted outside Build",
                        active.worktree.path.display()
                    );
                }
                Err(e) => eprintln!("archive {run_id}: {e}"),
            }
            let persisted = self.finish_run_mutation(run_id.clone(), active);
            if let Err(e) = persisted {
                eprintln!("archive {run_id}: {e}");
            }
            if let Some(task_id) = task_id {
                if let Ok(mut task) = self.take_plan(&task_id) {
                    task.agents.sole_thread_mut().push_event_with_links(
                        crate::thread::ThreadEventKind::WorktreeDeleted,
                        Some(format!(
                            "Implementation worktree disappeared; {} stage(s) were reconciled",
                            affected_stages.len()
                        )),
                        None,
                        None,
                        vec![
                            crate::thread::ThreadLink::Implementation {
                                task_id: task_id.clone(),
                                implementation_id: run_id.clone(),
                            },
                            crate::thread::ThreadLink::Worktree {
                                worktree_id: worktree_id.clone(),
                            },
                        ],
                        now_rfc3339(),
                    );
                    for stage_id in &affected_stages {
                        if let Some(stage) = task.stages.iter().find(|stage| &stage.id == stage_id)
                        {
                            task.agents.sole_thread_mut().push_event_with_links(
                                crate::thread::ThreadEventKind::StageInvalidated,
                                Some(format!("Stage “{}” is incomplete", stage.title)),
                                None,
                                None,
                                vec![
                                    crate::thread::ThreadLink::TaskStage {
                                        task_id: task_id.clone(),
                                        stage_id: stage.id.clone(),
                                        path: stage.path.clone(),
                                    },
                                    crate::thread::ThreadLink::Implementation {
                                        task_id: task_id.clone(),
                                        implementation_id: run_id.clone(),
                                    },
                                ],
                                now_rfc3339(),
                            );
                        }
                    }
                    let persisted = self.finish_plan_mutation(task_id.clone(), task);
                    if let Err(e) = persisted {
                        eprintln!("archive {run_id}: task event persist failed: {e}");
                    }
                    // The checkout went away under Build with nothing merged,
                    // so the task is back in the inbox. Say which branch it
                    // lost, or its reappearance is unexplained.
                    self.note_implementation_abandoned(
                        &task_id,
                        &run_id,
                        &branch,
                        "deleted outside Build",
                    );
                }
            }
        }
    }

    /// Clear every stale record of a checkout in the run's project — the
    /// sweep after one went away outside Build. Best effort, which is the
    /// façade's own policy for it: nothing the caller asked for depends on it.
    pub(in crate::app) fn prune_worktree_records(&self, run_id: &str) {
        let Some(project) = self
            .projects
            .project_id_of(run_id)
            .and_then(|project_id| self.projects.get(project_id))
        else {
            return;
        };
        project.orch.worktrees().prune();
    }

    /// What one run's stages have to be judged against, taken under the lock so
    /// [`StagePublicationQuery::classify`] can ask git without it.
    pub(in crate::app) fn stage_publication_query(
        &self,
        run_id: &str,
        active: &ActiveRun,
    ) -> StagePublicationQuery {
        self.publication_query_for_branch(run_id, active, active.worktree.branch())
    }

    /// Once the checkout is missing, the recorded branch is the same fallback
    /// used by Worktree::branch. Do not reopen the directory during settlement.
    pub(in crate::app) fn vanished_query(
        &self,
        run_id: &str,
        active: &ActiveRun,
    ) -> VanishedRunQuery {
        let project_id = self.projects.project_id_of(run_id);
        VanishedRunQuery {
            project_id: project_id.map(str::to_owned),
            registration: project_id
                .and_then(|id| self.projects.get(id))
                .map(|project| project.registration_generation),
            stages: self.publication_query_for_branch(
                run_id,
                active,
                active.worktree.recorded_branch.clone(),
            ),
        }
    }

    fn vanished_query_is_current(&self, query: &VanishedRunQuery) -> bool {
        self.vanished_binding_is_current(query)
            && !self.is_project_conversation_owner(&query.stages.run_id)
    }

    /// Compare only in-memory inputs. In particular, checking the live
    /// checkout's HEAD or canonicalizing it here would itself be a stale probe.
    fn vanished_binding_is_current(&self, query: &VanishedRunQuery) -> bool {
        let id = &query.stages.run_id;
        let Some(active) = self.runs.get(id) else {
            return false;
        };
        if self.delivery_owner_held(id) || self.restored_recovery.deferred.contains(id) {
            return false;
        }
        let project_id = self.projects.project_id_of(id);
        let project = project_id.and_then(|id| self.projects.get(id));
        let stages = &query.stages;
        let completed = active
            .stages
            .iter()
            .filter_map(|stage| Some((&stage.stage_id, stage.completion_sha.as_ref()?)));
        !active.run.state.is_terminal()
            && active.run.state != RunState::Created
            && project_id == query.project_id.as_deref()
            && project.map(|p| p.registration_generation) == query.registration
            && project.map(|p| p.orch.worktrees().repo_path())
                == stages.worktrees.as_ref().map(|manager| manager.repo_path())
            && active.worktree.path == stages.checkout
            && active.worktree.recorded_branch == stages.branch
            && active.worktree.base_branch == stages.base_branch
            && completed.eq(stages.completions.iter().map(|(id, sha)| (id, sha)))
    }

    fn publication_query_for_branch(
        &self,
        run_id: &str,
        active: &ActiveRun,
        branch: String,
    ) -> StagePublicationQuery {
        StagePublicationQuery {
            run_id: run_id.to_string(),
            worktrees: self
                .projects
                .project_id_of(run_id)
                .and_then(|project_id| self.projects.get(project_id))
                .map(|project| project.orch.worktrees().clone()),
            checkout: active.worktree.path.clone(),
            branch,
            base_branch: active.worktree.base_branch.clone(),
            completions: active
                .stages
                .iter()
                .filter_map(|progress| {
                    Some((progress.stage_id.clone(), progress.completion_sha.clone()?))
                })
                .collect(),
        }
    }
}

#[cfg(test)]
mod review_boot_tests {
    use super::*;
    use crate::git_fixture::{git_command, git_in, init_repo};
    use crate::isolation::worktree::materialize_review_target;
    use crate::reviews::actions::{ActionStatus, ActionStep, ReviewAction, StepKind, StepStatus};
    use crate::reviews::model::ReviewSnapshot;
    use crate::tracker::{Actor, Task};

    #[test]
    fn boot_reclaims_owned_checkout_before_interrupting_review_row() {
        let (temp, repo) = init_repo();
        git_in(&repo, &["branch", "target"]);
        let owner = tempfile::Builder::new()
            .prefix("build-review-merge-")
            .tempdir()
            .unwrap();
        let checkout = owner
            .path()
            .join(format!("review-{}", uuid::Uuid::new_v4()));
        materialize_review_target(&repo, "target", &checkout).unwrap();
        let state = temp.path().join("state");
        let task_id = {
            let store = Store::new(&state).unwrap();
            let task = store
                .create_tracker_task(
                    Task::drafted(
                        repo.to_str().unwrap(),
                        "review",
                        Actor::User,
                        "2026-10-02T19:00:00Z",
                    ),
                    &[],
                )
                .unwrap();
            store
                .save_review_snapshot(
                    &task.id,
                    "workspace",
                    0,
                    ReviewSnapshot {
                        publication: None,
                        id: "snapshot".into(),
                        number: 0,
                        created_at: "2026-10-02T19:00:00Z".into(),
                        author: Actor::User,
                        directories: vec![],
                    },
                )
                .unwrap();
            store
                .start_review_actions(
                    &task.id,
                    1,
                    &[ReviewAction {
                        id: "action".into(),
                        snapshot_id: "snapshot".into(),
                        directory_id: "dir".into(),
                        source_name: "source".into(),
                        source_path: repo.clone(),
                        actor: Actor::User,
                        started_at: "2026-10-02T19:00:00Z".into(),
                        finished_at: None,
                        status: ActionStatus::Running,
                        steps: vec![ActionStep {
                            kind: StepKind::Merge,
                            branch: "target".into(),
                            remote: None,
                            merge_action_id: None,
                            status: StepStatus::Running,
                            input_head: None,
                            result_head: None,
                            error: None,
                            warning: None,
                        }],
                    }],
                )
                .unwrap();
            task.id
        };
        let recovered = load_stored_tasks(state, None, false).unwrap();
        assert!(!checkout.exists());
        assert!(
            git_command(&repo, &["show-ref", "--verify", "refs/heads/target"])
                .status()
                .unwrap()
                .success()
        );
        assert_eq!(
            recovered
                .store
                .load_review(&task_id)
                .unwrap()
                .unwrap()
                .actions[0]
                .status,
            ActionStatus::Interrupted
        );
    }
}
