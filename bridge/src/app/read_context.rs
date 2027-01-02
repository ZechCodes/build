//! Immutable admission and identity overlays for independent SQL reads.
//! Producers publish while already owning the app; readers never acquire it.

mod device_sync;
mod mcp_addresses;
mod mcp_bootstrap;
mod mcp_history;
#[cfg(test)]
mod tests;
#[cfg(test)]
pub(in crate::app) use mcp_addresses::metrics as mcp_metadata_metrics;
pub(in crate::app) use mcp_addresses::{FrozenMcpAddress, IssuedCodingAddress, McpAddresses};
pub(in crate::app) use mcp_bootstrap::{HarnessSettings, McpBootstrap};
pub(in crate::app) mod mcp_tasks;

use super::conversations::sql_read::{ThreadReadContext, ThreadReadFence};
use super::runtime::deferred::{BoardNoticePhase, BoardNoticeTiming};
use super::scopes::owners::{record_id, OwnerResolveError, ScopeOwners};
use super::scopes::{OwnerChain, ScopeKey, ScopeSet};
use super::tracker::{TaskReadContext, TaskReadFence};
use super::AppState;
use crate::api::{self, ApiError};
use crate::store::{ReadConnection, ReadTransaction};
use crate::transport::Frame;
use arc_swap::ArcSwapOption;
use serde_json::Value;
use std::sync::Arc;

pub(in crate::app) type ReadContextSlot = Arc<ArcSwapOption<ReadContext>>;

#[derive(Clone)]
pub(in crate::app) struct ReadContext {
    tasks: TaskReadContext,
    threads: ThreadReadContext,
    deleting_project: bool,
    deletion_addresses: std::collections::HashSet<String>,
    pub(in crate::app) mutations: super::mutations::MutationAuthority,
    addresses: Arc<McpAddresses>,
    scope_owners: ScopeOwners,
    bootstrap: Arc<McpBootstrap>,
}

/// Captured once when the handler is constructed, rather than consulting
/// AppState for update admission or for any part of a read's result.
enum ReadFence {
    Thread(ThreadReadFence),
    Task(TaskReadFence),
    /// Nothing the answer names can change hands after the read.
    Unowned,
}

#[derive(Clone)]
pub(crate) struct ReadService {
    context: ReadContextSlot,
    admission: Option<Arc<crate::update::AdmissionGate>>,
    writer: Option<crate::store::StoreWriter>,
    device_ready: bool,
    task_secret_refs: bool,
    pub(crate) event_bus: Arc<crate::changes::ChangeBus>,
    event_views: crate::application_events::views::ReadView,
}

impl ReadContext {
    pub(in crate::app) fn memory_counts(&self) -> [(&'static str, usize); 3] {
        self.scope_owners.memory_counts()
    }

    pub(in crate::app) fn reclaim_probe_claims(&self, id: &str) -> Option<ScopeSet> {
        self.scope_owners.reclaim_probe_claims(id)
    }

    pub(in crate::app) fn tasks(&self) -> &TaskReadContext {
        &self.tasks
    }

    pub(in crate::app) fn deleting_project(&self) -> bool {
        self.deleting_project
    }

    pub(in crate::app) fn workspace_scope_owner(&self, id: &str) -> Option<OwnerChain> {
        self.scope_owners.workspace_owner(id)
    }

    pub(in crate::app) fn conversation_target(
        &self,
        owner: &str,
        agent: &str,
    ) -> Option<IssuedCodingAddress> {
        Some(self.addresses.resolve(owner, Some(agent)).ok()?.issued)
    }

    /// Discover from one published revision. A collision, retired sibling
    /// with the same bare ID or inconsistent binding requires Device.
    pub(in crate::app) fn delivery_owners(
        &self,
        owner: &str,
        agent: Option<&str>,
    ) -> Option<Vec<OwnerChain>> {
        self.addresses
            .conversation_members(owner, agent)?
            .into_iter()
            .map(|(record, id, binding)| {
                let sibling = match &record {
                    ScopeKey::Plan(key) => ScopeKey::Run(key.clone()),
                    ScopeKey::Run(key) => ScopeKey::Plan(key.clone()),
                    _ => return None,
                };
                let chain = self.resolve_scope_owner(None, Some(id)).ok()?;
                (!self.scope_owners.contains(&sibling)
                    && chain.record.as_ref() == Some(&record)
                    && chain.conversation.as_deref() == Some(binding))
                .then_some(chain)
            })
            .collect()
    }

    /// Callers that already loaded the published read context can resolve a
    /// scope directly. They can resolve again from the latest context after
    /// waiting for admission to detect project, workspace or binding changes.
    pub(crate) fn resolve_scope_owner(
        &self,
        record: Option<&ScopeKey>,
        agent: Option<&str>,
    ) -> Result<OwnerChain, OwnerResolveError> {
        if let (Some(ScopeKey::Task(task)), None) = (record, agent) {
            return self.tasks.task_scope_owner(task);
        }
        self.scope_owners.resolve(record, agent)
    }
}

impl AppState {
    pub(in crate::app) fn current_reclaim_probe_claims(&self, id: &str) -> Option<ScopeSet> {
        let current = self.read_context.load();
        let context = current.as_deref()?;
        if !context.scope_owners.observations_current(self) {
            return None;
        }
        context.reclaim_probe_claims(id)
    }

    pub(crate) fn resolve_scope_owner(
        &self,
        record: Option<&ScopeKey>,
        agent: Option<&str>,
    ) -> Result<OwnerChain, OwnerResolveError> {
        let current = self.read_context.load();
        let context = current.as_ref().ok_or(OwnerResolveError::Uninitialized)?;
        // Under the app guard we can detect observed paths and registry edits
        // that have not reached the immutable admission context yet.
        if !context.scope_owners.observations_current(self) {
            return Err(OwnerResolveError::UncertainRoot);
        }
        context.resolve_scope_owner(record, agent)
    }

    pub(in crate::app) fn has_read_owner(&self, key: &ScopeKey) -> bool {
        self.read_context
            .load()
            .as_ref()
            .is_some_and(|context| context.scope_owners.contains(key))
    }

    pub(in crate::app) fn initialize_read_context(&self) {
        if self.read_context.load().is_some() {
            return;
        }
        let initial = Arc::new(ReadContext {
            tasks: self.task_read_context(),
            threads: self.thread_read_context(),
            addresses: Arc::new(McpAddresses::capture(self)),
            scope_owners: ScopeOwners::capture(self),
            bootstrap: Arc::new(McpBootstrap::capture(self)),
            deleting_project: self.project_deletion_in_progress,
            deletion_addresses: self.deletion_pending_addresses(),
            mutations: super::mutations::MutationAuthority::capture(self),
        });
        #[cfg(debug_assertions)]
        self.assert_presence_projects(&initial);
        self.read_context
            .compare_and_swap(&None::<Arc<ReadContext>>, Some(initial));
        self.adopt_cold_task_admission();
    }

    /// A commit that saw the overlay cold recorded its keys only in the seed,
    /// possibly after the overlay's first capture. Take the seed again now that
    /// every later commit also reaches the overlay.
    fn adopt_cold_task_admission(&self) {
        self.update_read_overlay(|previous| {
            let mut next = previous.clone();
            next.tasks.admission_keys = (**self.task_admission_seed.load()).clone();
            next
        });
    }

    /// Only this owner's durable save can add identities to read admission.
    /// Failed saves may remove live identities, but cannot install a candidate
    /// roster or change the Store-free fallback's committed fields.
    pub(in crate::app) fn publish_read_owner(&self, owner: &str, saved: bool) {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("read_context.owner");
        self.update_read_context(|previous| {
            let mut next = previous.clone();
            next.scope_owners.publish_owner(self, owner, saved);
            if saved {
                next.threads.update_owner(self, owner);
                Arc::make_mut(&mut next.addresses).update_owner(self, owner);
                if !self.snapshot_projection_initialized() {
                    Arc::make_mut(&mut next.bootstrap).update_owner(self, owner);
                }
            } else {
                next.threads.retain_owner_agents(self, owner);
                Arc::make_mut(&mut next.addresses).retain_owner_agents(self, owner);
            }
            next.tasks = self.task_read_context_after(&previous.tasks);
            next.tasks
                .retain_live_owners(&previous.tasks, self, Some((owner, saved)));
            next.deleting_project = self.project_deletion_in_progress;
            next.deletion_addresses = self.deletion_pending_addresses();
            next.mutations = super::mutations::MutationAuthority::capture(self);
            next
        });
    }

    /// Reset installs every alias and canonical head in one publication.
    pub(in crate::app) fn publish_read_owners(&self, owners: &std::collections::HashSet<String>) {
        self.update_read_context(|previous| {
            let mut next = previous.clone();
            for owner in owners {
                next.scope_owners.update_owner(self, owner, true);
                next.threads.update_owner(self, owner);
                Arc::make_mut(&mut next.addresses).update_owner(self, owner);
                if !self.snapshot_projection_initialized() {
                    Arc::make_mut(&mut next.bootstrap).update_owner(self, owner);
                }
            }
            next.tasks = self.task_read_context_after(&previous.tasks);
            next.scope_owners.refresh_metadata(self);
            next.tasks
                .retain_saved_owners(&previous.tasks, self, owners);
            next.deleting_project = self.project_deletion_in_progress;
            next.deletion_addresses = self.deletion_pending_addresses();
            next.mutations = super::mutations::MutationAuthority::capture(self);
            next
        });
    }

    pub(in crate::app) fn forget_read_owner(&self, key: &ScopeKey) {
        let owner = record_id(key).expect("only a plan or run can retire a read owner");
        self.publish_owner_snapshot_projection(owner);
        self.update_read_context(|previous| {
            let mut next = previous.clone();
            next.threads.forget_owner(owner);
            next.scope_owners.forget_owner(self, key);
            Arc::make_mut(&mut next.addresses).forget_owner(self, owner);
            next.tasks = self.task_read_context_after(&previous.tasks);
            next.tasks.retain_live_owners(&previous.tasks, self, None);
            next.tasks.forget_live_owner(owner);
            next.mutations = super::mutations::MutationAuthority::capture(self);
            next
        });
    }

    /// Project/workspace links are published independently
    /// of roster admission. A board invalidation cannot expose a failed save.
    pub(in crate::app) fn publish_read_metadata(&self) {
        let _ownership = self.begin_snapshot_ownership();
        self.publish_snapshot_projection();
        self.publish_read_metadata_only();
    }

    pub(in crate::app) fn publish_read_metadata_observed(
        &self,
        timing: &mut BoardNoticeTiming,
        refill: Option<&str>,
    ) -> bool {
        let ownership = timing.measure(BoardNoticePhase::SnapshotPrepare, || {
            self.begin_snapshot_ownership()
        });
        let published = self.publish_snapshot_projection_observed(timing, refill);
        timing.measure(BoardNoticePhase::ReadMetadata, || {
            self.publish_read_metadata_only();
            drop(ownership);
        });
        published
    }

    /// Refresh admission metadata after a separately prepared publication.
    /// Attention changes do not establish that a roster save succeeded.
    pub(in crate::app) fn publish_read_metadata_only(&self) {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("read_context.metadata");
        self.update_read_context(|previous| self.read_metadata_from(previous));
    }

    /// Called only after the projection CAS accepts its inputs. Re-read the
    /// winning observations without capturing any candidate roster.
    pub(in crate::app) fn publish_scope_observations(&self) {
        if self
            .read_context
            .load()
            .as_ref()
            .is_none_or(|context| context.scope_owners.observations_current(self))
        {
            return;
        }
        self.update_read_overlay(|previous| {
            let mut next = previous.clone();
            next.scope_owners.refresh_metadata(self);
            next
        });
    }

    /// Compare the two presence routes while this producer still owns the
    /// registry that supplied the candidate's project paths. A session worker
    /// may legitimately be reading an older context after a project change.
    #[cfg(debug_assertions)]
    fn assert_presence_projects(&self, candidate: &ReadContext) {
        use std::collections::BTreeSet;
        if let Ok(projects) = candidate.presence_projects() {
            debug_assert_eq!(
                projects.collect::<BTreeSet<_>>(),
                self.projects
                    .iter()
                    .map(|project| &project.id)
                    .collect::<BTreeSet<_>>(),
                "presence project IDs differ"
            );
        }
    }

    /// Use this for captures that rebuild task project paths. Updates that
    /// carry forward a previous revision go straight to `update_read_overlay`.
    fn update_read_context(&self, mut update: impl FnMut(&ReadContext) -> ReadContext) {
        self.update_read_overlay(|previous| {
            let next = update(previous);
            #[cfg(debug_assertions)]
            self.assert_presence_projects(&next);
            next
        });
    }

    /// Task ownership for admission, as the latest overlay publishes it. The
    /// attach-time seed answers only until the overlay first exists.
    pub(in crate::app) fn task_admission_keys(&self) -> imbl::HashMap<String, String> {
        self.read_context.load().as_deref().map_or_else(
            || (**self.task_admission_seed.load()).clone(),
            |context| context.tasks.admission_keys.clone(),
        )
    }

    pub(in crate::app) fn task_admission_key(&self, task: &str) -> Option<String> {
        match self.read_context.load().as_deref() {
            Some(context) => context.tasks.admission_keys.get(task).cloned(),
            None => self.task_admission_seed.load().get(task).cloned(),
        }
    }

    /// Task commits can add an admission key without publishing any new agent
    /// or project observations. A commit never starts the overlay: a cold
    /// overlay keeps admission on the whole-device fallback, and the seed
    /// carries the key until the overlay adopts it.
    pub(in crate::app) fn publish_task_admission(&self, entries: &[(String, String)]) {
        let insert = |keys: &mut imbl::HashMap<String, String>| {
            for (task, key) in entries {
                keys.insert(task.clone(), key.clone());
            }
        };
        self.publish_task_admission_change(insert);
    }

    /// A finished task deletion retires every key of the deleted project.
    pub(in crate::app) fn retire_task_admission_project(&self, project_key: &str) {
        let retire = |keys: &mut imbl::HashMap<String, String>| {
            keys.retain(|_, key| key.as_str() != project_key);
        };
        self.publish_task_admission_change(retire);
    }

    /// The seed changes first, so an overlay started after this commit read
    /// the seed either already holds the change or receives it here.
    fn publish_task_admission_change(&self, change: impl Fn(&mut imbl::HashMap<String, String>)) {
        self.task_admission_seed.rcu(|current| {
            let mut next = (**current).clone();
            change(&mut next);
            next
        });
        self.update_read_overlay(|previous| {
            let mut next = previous.clone();
            change(&mut next.tasks.admission_keys);
            next
        });
    }

    /// Stand in for a producer that published this task's project key, so a
    /// test can tell the overlay apart from any other record of ownership.
    #[cfg(test)]
    pub(in crate::app) fn publish_task_admission_for_test(&self, task: &str, key: &str) {
        self.update_read_overlay(|previous| {
            let mut next = previous.clone();
            next.tasks
                .admission_keys
                .insert(task.to_owned(), key.to_owned());
            next
        });
    }

    /// A sibling may commit a different overlay while this candidate is being
    /// built. Recompute from its accepted root on conflict. Keep persistence,
    /// notices, and other one-shot effects outside the retryable update.
    fn update_read_overlay(&self, mut update: impl FnMut(&ReadContext) -> ReadContext) {
        self.read_context.rcu(|current| {
            current
                .as_deref()
                .map(|previous| Arc::new(update(previous)))
        });
    }

    fn read_metadata_from(&self, previous: &ReadContext) -> ReadContext {
        let mut addresses = Arc::clone(&previous.addresses);
        Arc::make_mut(&mut addresses).refresh_order(self);
        let mut scope_owners = previous.scope_owners.clone();
        scope_owners.refresh_metadata(self);
        let mut next = ReadContext {
            scope_owners,
            tasks: self.task_read_context_after(&previous.tasks),
            threads: previous.threads.clone(),
            addresses,
            bootstrap: Arc::clone(&previous.bootstrap),
            deleting_project: self.project_deletion_in_progress,
            deletion_addresses: self.deletion_pending_addresses(),
            mutations: super::mutations::MutationAuthority::capture(self),
        };
        next.tasks.retain_live_owners(&previous.tasks, self, None);
        next
    }

    /// Before first snapshot warming, a listener reads its committed settings
    /// from this seed. A successful config save replaces only those fields.
    pub(in crate::app) fn publish_read_cold_harness_settings(&self) {
        if self.snapshot_projection_initialized() {
            return;
        }
        let Some(previous) = self.read_context.load_full() else {
            return;
        };
        let settings = &previous.bootstrap.settings;
        if settings.default_harness == self.default_harness
            && settings.role_models == self.role_models
        {
            return;
        }
        self.update_read_overlay(|previous| {
            let mut next = previous.clone();
            Arc::make_mut(&mut next.bootstrap).settings = HarnessSettings {
                default_harness: self.default_harness,
                role_models: self.role_models.clone(),
            };
            next
        });
    }

    /// A receipt transition must not republish a borrowed or unsaved roster.
    pub(in crate::app) fn publish_read_operations(&self) {
        self.update_read_overlay(|previous| self.read_operations_from(previous));
    }

    fn read_operations_from(&self, previous: &ReadContext) -> ReadContext {
        let mut next = previous.clone();
        next.threads.refresh_operations(self);
        next
    }

    pub(in crate::app) fn read_service(&self) -> ReadService {
        let event_bus = self.changes();
        let event_views = event_view_reader(
            self.read_context.clone(),
            self.store.as_ref().map(crate::store::Store::read_pool),
            event_bus.facts_reader(),
        );
        ReadService {
            context: Arc::clone(&self.read_context),
            admission: self.update_admission(),
            writer: self.store.as_ref().map(crate::store::Store::writer),
            device_ready: self.snapshot_projection_initialized(),
            task_secret_refs: self.secret_service().is_some(),
            event_bus,
            event_views,
        }
    }
}

impl ReadService {
    pub(in crate::app) fn mcp_input_snapshot(
        &self,
    ) -> (
        Arc<McpAddresses>,
        Arc<McpBootstrap>,
        bool,
        std::collections::HashSet<String>,
    ) {
        let current = self.context.load_full().expect("initialized read context");
        (
            Arc::clone(&current.addresses),
            Arc::clone(&current.bootstrap),
            current.deleting_project,
            current.deletion_addresses.clone(),
        )
    }

    #[cfg(test)]
    pub(in crate::app) fn mcp_addresses(&self) -> Arc<McpAddresses> {
        Arc::clone(
            &self
                .context
                .load_full()
                .expect("initialized read context")
                .addresses,
        )
    }

    pub(in crate::app) fn call(
        &self,
        frame: Frame,
        mut connection: Option<ReadConnection>,
    ) -> Value {
        let id = frame.payload.get("id").cloned().unwrap_or(Value::Null);
        let method = frame.payload["method"].as_str().unwrap_or("");
        let params = frame
            .payload
            .get("params")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        let result = self.read(method, &params, connection.as_mut());
        #[cfg(test)]
        let _serialization = crate::timing::phase_samples::phase("reply.shape");
        api::reply(id, result)
    }

    pub(crate) fn event_agent_owner(&self, agent: &str) -> Option<String> {
        let context = self.context.load();
        context
            .as_ref()?
            .addresses
            .agent_owner(agent)
            .map(str::to_owned)
    }

    pub(crate) fn event_thread_owner(&self, thread: &str) -> Option<String> {
        let context = self.context.load();
        Some(context.as_ref()?.addresses.thread_target(thread)?.owner)
    }

    pub(crate) fn event_views(&self) -> crate::application_events::views::ReadView {
        self.event_views.clone()
    }

    pub(crate) fn v2_event_view(
        &self,
        target: &crate::application_events::watch::Target,
        connection: Option<ReadConnection>,
    ) -> Result<Value, crate::api::v2::Error> {
        let facts = self.event_bus.facts_reader();
        event_view(&self.context, facts.as_ref(), target, connection)
            .filter(|(_, fence)| fence.valid(&self.context))
            .map(|(view, _)| view.response())
            .ok_or(crate::api::v2::Error::NotFound)
    }

    pub(crate) fn v2_task_list(
        &self,
        input: crate::api::v2::Input,
        connection: Option<ReadConnection>,
    ) -> Result<Value, crate::api::v2::Error> {
        use crate::api::v2::{Error, Input};
        let Input::ListTasks(list) = input else {
            return Err(Error::Internal);
        };
        self.v2_task_read(connection, |tasks, read| {
            let (page, fence) =
                tasks.v2_list(read, &list, crate::execution::session::DEVICE_PRINCIPAL)?;
            let page = serde_json::to_value(page).map_err(|_| Error::Internal)?;
            Ok((page, fence))
        })
    }

    pub(crate) fn v2_task_detail(
        &self,
        input: crate::api::v2::Input,
        connection: Option<ReadConnection>,
    ) -> Result<Value, crate::api::v2::Error> {
        use crate::api::v2::{Error, Input};
        let Input::GetTask(task_id) = input else {
            return Err(Error::Internal);
        };
        self.v2_task_read(connection, |tasks, read| tasks.v2_detail(read, &task_id))
    }

    pub(crate) fn v2_task_history(
        &self,
        input: crate::api::v2::Input,
        connection: Option<ReadConnection>,
    ) -> Result<Value, crate::api::v2::Error> {
        use crate::api::v2::{Error, Input};
        let Input::TaskHistory(request) = input else {
            return Err(Error::Internal);
        };
        if request.view.include_secret_refs && !self.task_secret_refs {
            return Err(Error::Forbidden);
        }
        self.v2_task_read(connection, |tasks, read| {
            tasks.v2_history(read, &request, crate::execution::session::DEVICE_PRINCIPAL)
        })
    }

    fn v2_task_read(
        &self,
        connection: Option<ReadConnection>,
        project: impl FnOnce(
            &TaskReadContext,
            &ReadTransaction<'_>,
        ) -> Result<(Value, TaskReadFence), crate::api::v2::Error>,
    ) -> Result<Value, crate::api::v2::Error> {
        use crate::api::v2::Error;
        let _lease = self
            .admission
            .as_ref()
            .map(|gate| gate.try_enter_read().ok_or(Error::Busy))
            .transpose()?;
        let context = self.context.load_full().ok_or(Error::Unavailable)?;
        if context.deleting_project {
            return Err(Error::Unavailable);
        }
        let mut connection = connection.ok_or(Error::Unavailable)?;
        let (page, fence) = connection
            .read(|read| project(&context.tasks, read))
            .map_err(Error::store)??;
        let current = self.context.load_full().ok_or(Error::Unavailable)?;
        if current.deleting_project || fence.deletion_pending(&current.deletion_addresses) {
            return Err(Error::Unavailable);
        }
        current
            .tasks
            .validate_fence(&fence)
            .map_err(|_| Error::NotFound)?;
        Ok(page)
    }

    pub(crate) fn v2_thread_messages(
        &self,
        list: &crate::api::v2::threads::ListMessages,
        connection: Option<ReadConnection>,
    ) -> Result<Value, crate::api::v2::Error> {
        use crate::api::v2::Error;
        let _lease = self
            .admission
            .as_ref()
            .map(|gate| gate.try_enter_read().ok_or(Error::Busy))
            .transpose()?;
        let context = self.context.load_full().ok_or(Error::Unavailable)?;
        if context.deleting_project {
            return Err(Error::Unavailable);
        }
        let target = context
            .addresses
            .thread_target(&list.thread)
            .ok_or(Error::NotFound)?;
        let mut connection = connection.ok_or(Error::Unavailable)?;
        let page = connection
            .read(|read| {
                let (owner, canonical) = read
                    .load_agent_record(&target.conversation)
                    .map_err(Error::store)?
                    .ok_or(Error::NotFound)?;
                if owner != target.canonical_owner
                    || canonical.thread.id != target.thread_id
                    || canonical.thread.generation_revision != target.generation
                {
                    return Err(Error::CursorExpired);
                }
                super::conversations::sql_read::v2::page(
                    read,
                    list,
                    &target.conversation,
                    target.generation,
                )
            })
            .map_err(Error::store)??;
        let current = self.context.load_full().ok_or(Error::Unavailable)?;
        if current.deleting_project
            || current.addresses.thread_target(&list.thread).as_ref() != Some(&target)
        {
            return Err(Error::CursorExpired);
        }
        Ok(page)
    }

    fn read(
        &self,
        method: &str,
        params: &Value,
        connection: Option<&mut ReadConnection>,
    ) -> Result<Value, ApiError> {
        #[cfg(test)]
        let admission = crate::timing::phase_samples::stage("sync.admission");
        let _lease = self
            .admission
            .as_ref()
            .map(|gate| {
                gate.try_enter_read()
                    .ok_or_else(|| ApiError::busy("bridge update handoff in progress"))
            })
            .transpose()?;
        let params = crate::api::v1::normalize_read_params(method, params)?;
        let context = self
            .context
            .load_full()
            .expect("read context initialized before admission");
        if context.deleting_project
            && (method.starts_with("tasks.")
                || method.starts_with("sync.")
                || method.starts_with("icon."))
        {
            return Err(ApiError::unavailable(
                super::rpc::PROJECT_DELETION_IN_PROGRESS,
            ));
        }
        #[cfg(test)]
        drop(admission);
        let (result, fence) = match connection {
            Some(connection) => connection
                .read(|read| Self::query(&context, Some(read), method, &params))
                .map_err(|error| ApiError::classify(error.to_string()))??,
            None => Self::query(&context, None, method, &params)?,
        };
        self.validate_fence(&fence)?;
        crate::api::v1::check_read_result(method, result)
    }

    fn query(
        context: &ReadContext,
        transaction: Option<&ReadTransaction<'_>>,
        method: &str,
        params: &Value,
    ) -> Result<(Value, ReadFence), ApiError> {
        if method.starts_with("thread.") {
            let (answer, fence) = context
                .threads
                .read_scoped(transaction, method, params)
                .map_err(thread_error)?;
            return Ok((answer, ReadFence::Thread(fence)));
        }
        let read = transaction
            .ok_or_else(|| task_error("tasks need a durable store; this bridge has none".into()))?;
        if method.starts_with("sync.") {
            return Self::query_sync(context, read, method, params);
        }
        // These use one committed snapshot. Icon revisions are immutable,
        // and installation in the browser is fenced by owner and revision.
        let unowned = match method {
            "alerts.list" => Some(super::alerts::read_list(read, &context.tasks, params)?),
            "icon.list" => Some(super::icons::list(read)?),
            "icon.read" => Some(super::icons::image_at(
                read,
                params["project_id"].as_str().unwrap_or_default(),
                params["agent_id"].as_str(),
                params["revision"].as_str().unwrap_or_default(),
            )?),
            _ => None,
        };
        if let Some(answer) = unowned {
            return Ok((answer, ReadFence::Unowned));
        }
        let fence = context
            .tasks
            .validate_scope(read, method, params)
            .map_err(task_error)?;
        let answer = match method {
            "tasks.counts" => context.tasks.tasks_counts(read, params),
            "tasks.lookup" => context.tasks.tasks_lookup(read, params),
            "tasks.list" => context.tasks.tasks_list(read, params),
            "tasks.filterChoices" => context.tasks.tasks_filter_choices(read, params),
            "tasks.get" => context.tasks.tasks_get(read, params),
            "tasks.secretDetail" => context.tasks.tasks_secret_detail(read, params),
            "tasks.waiting_on.blocks" => context.tasks.tasks_waiting_on_blocks(read, params),
            _ => return Err(ApiError::unknown_method(method)),
        }
        .map_err(task_error)?;
        Ok((answer, ReadFence::Task(fence)))
    }
    fn query_sync(
        context: &ReadContext,
        read: &ReadTransaction<'_>,
        method: &str,
        params: &Value,
    ) -> Result<(Value, ReadFence), ApiError> {
        let asked = params
            .get("scope")
            .cloned()
            .ok_or_else(|| ApiError::invalid_params("missing required param: scope"))?;
        let asked: crate::api::v1::sync::Scope = serde_json::from_value(asked)
            .map_err(|error| ApiError::invalid_params(error.to_string()))?;
        #[cfg(test)]
        let scope_resolution = crate::timing::phase_samples::stage("sync.scope_resolution");
        let admission = context.tasks.sync_scope(read, &asked).map_err(task_error)?;
        #[cfg(test)]
        drop(scope_resolution);
        let epoch = crate::bridge_epoch::current();
        let now = crate::store::sync::now_ms();
        #[cfg(test)]
        let recovery = crate::timing::phase_samples::stage("sync.recovery");
        let (answer, fence) = match method {
            "sync.head" => {
                let params: crate::api::v1::sync::HeadParams =
                    serde_json::from_value(params.clone())
                        .map_err(|error| ApiError::invalid_params(error.to_string()))?;
                match admission {
                    super::tracker::TaskSyncAdmission::Active(scope, fence) => (
                        scope.head(read, params.cursor.as_deref(), epoch, now),
                        ReadFence::Task(fence),
                    ),
                    super::tracker::TaskSyncAdmission::Removed(scope, missing) => {
                        let Some(cursor) = params.cursor.as_deref() else {
                            return Err(task_error(missing));
                        };
                        let answer = scope
                            .removed_head(read, cursor, epoch, now)
                            .map_err(|error| removed_sync_error(error, &missing))?;
                        (Ok(answer), ReadFence::Unowned)
                    }
                    super::tracker::TaskSyncAdmission::Unavailable(message) => {
                        return Err(ApiError::retryable_unavailable(message))
                    }
                }
            }
            "sync.snapshot" => {
                let params: crate::api::v1::sync::SnapshotParams =
                    serde_json::from_value(params.clone())
                        .map_err(|error| ApiError::invalid_params(error.to_string()))?;
                match admission {
                    super::tracker::TaskSyncAdmission::Active(scope, fence) => (
                        scope.snapshot(
                            read,
                            params.page.as_deref(),
                            params.limit.unwrap_or(100) as usize,
                            epoch,
                            now,
                        ),
                        ReadFence::Task(fence),
                    ),
                    super::tracker::TaskSyncAdmission::Removed(scope, missing) => {
                        let Some(page) = params.page.as_deref() else {
                            return Err(task_error(missing));
                        };
                        let answer = scope
                            .removed_snapshot(read, page, epoch, now)
                            .map_err(|error| removed_sync_error(error, &missing))?;
                        (Ok(answer), ReadFence::Unowned)
                    }
                    super::tracker::TaskSyncAdmission::Unavailable(message) => {
                        return Err(ApiError::retryable_unavailable(message))
                    }
                }
            }
            "sync.changes" => {
                let params: crate::api::v1::sync::ChangesParams =
                    serde_json::from_value(params.clone())
                        .map_err(|error| ApiError::invalid_params(error.to_string()))?;
                match admission {
                    super::tracker::TaskSyncAdmission::Active(scope, fence) => (
                        scope.changes(
                            read,
                            &params.cursor,
                            params.continuation.as_deref(),
                            params.limit.unwrap_or(100) as usize,
                            epoch,
                            now,
                        ),
                        ReadFence::Task(fence),
                    ),
                    super::tracker::TaskSyncAdmission::Removed(scope, missing) => {
                        let answer = scope
                            .removed_changes(
                                read,
                                &params.cursor,
                                params.continuation.as_deref(),
                                epoch,
                                now,
                            )
                            .map_err(|error| removed_sync_error(error, &missing))?;
                        (Ok(answer), ReadFence::Unowned)
                    }
                    super::tracker::TaskSyncAdmission::Unavailable(message) => {
                        return Err(ApiError::retryable_unavailable(message))
                    }
                }
            }
            _ => return Err(ApiError::unknown_method(method)),
        };
        let answer = answer.map_err(sync_error)?;
        #[cfg(test)]
        drop(recovery);
        Ok((answer, fence))
    }

    fn validate_fence(&self, fence: &ReadFence) -> Result<(), ApiError> {
        let latest = self.context.load_full().expect("initialized context");
        match fence {
            ReadFence::Thread(fence) => latest.threads.validate_fence(fence).map_err(thread_error),
            ReadFence::Task(_) if latest.deleting_project => Err(ApiError::unavailable(
                super::rpc::PROJECT_DELETION_IN_PROGRESS,
            )),
            ReadFence::Task(fence) => latest.tasks.validate_fence(fence).map_err(task_error),
            ReadFence::Unowned => Ok(()),
        }
    }
}

fn thread_error(error: String) -> ApiError {
    crate::api::v1::thread::refine(ApiError::classify(error))
}

fn task_error(error: String) -> ApiError {
    crate::api::v1::tasks::refine(ApiError::classify(error))
}

fn sync_error(error: crate::store::sync::SyncError) -> ApiError {
    use crate::store::sync::SyncError;
    match error {
        SyncError::InvalidRequest(message) => ApiError::invalid_params(message),
        SyncError::MalformedCursor | SyncError::ScopeMismatch | SyncError::FutureCursor => {
            ApiError::invalid_params(error.to_string())
        }
        SyncError::Unavailable(message) => ApiError::unavailable(message),
        SyncError::Store(error) => ApiError::classify(error.to_string()),
        SyncError::Database(error) => ApiError::internal(error.to_string()),
    }
}

fn removed_sync_error(error: crate::store::sync::SyncError, missing: &str) -> ApiError {
    match error {
        crate::store::sync::SyncError::MalformedCursor
        | crate::store::sync::SyncError::ScopeMismatch
        | crate::store::sync::SyncError::FutureCursor => task_error(missing.into()),
        other => sync_error(other),
    }
}

impl ReadContext {
    pub(in crate::app) fn presence_projects(
        &self,
    ) -> Result<impl Iterator<Item = &String>, ApiError> {
        if self.deleting_project {
            return Err(ApiError::unavailable(
                super::rpc::PROJECT_DELETION_IN_PROGRESS,
            ));
        }
        Ok(self.tasks.project_ids())
    }

    pub(in crate::app) fn secret_stage_project_key(
        &self,
        caller: &crate::secrets::SecretCaller,
    ) -> Option<&str> {
        if !self.validates_secret_caller(caller) {
            return None;
        }
        self.tasks.secret_stage_project_key(&caller.project_id)
    }

    pub(in crate::app) fn validates_secret_caller(
        &self,
        caller: &crate::secrets::SecretCaller,
    ) -> bool {
        if self.deleting_project
            || self.deletion_addresses.contains(&caller.project_id)
            || self.deletion_addresses.contains(&caller.owner_id)
            || self.deletion_addresses.contains(&caller.canonical_owner_id)
        {
            return false;
        }
        let address = IssuedCodingAddress {
            owner: caller.owner_id.clone(),
            agent: caller.agent_id.clone(),
            canonical_owner: caller.canonical_owner_id.clone(),
            conversation: caller.conversation_id.clone(),
            thread_id: caller.thread_id.clone(),
            generation: caller.generation_revision,
        };
        caller.generation == caller.thread_id
            && self.addresses.validate(&address).is_ok()
            && self.addresses.project_for(&address) == Some(caller.project_id.as_str())
    }
}

fn event_view_reader(
    context: ReadContextSlot,
    pool: Option<crate::store::ReadPool>,
    facts: Option<crate::changes::FactsSource>,
) -> crate::application_events::views::ReadView {
    use crate::application_events::{views::ReadSnapshot, watch::Target};
    Arc::new(move |target| {
        let connection = match target {
            Target::Task { .. } => Some(pool.as_ref()?.try_acquire()?),
            _ => None,
        };
        let (view, fence) = event_view(&context, facts.as_ref(), target, connection)?;
        let context = context.clone();
        Some(ReadSnapshot::new(view, move || fence.valid(&context)))
    })
}

enum EventViewFence {
    Agent { id: String, owner: String },
    Task(TaskReadFence),
}

impl EventViewFence {
    fn valid(&self, context: &ReadContextSlot) -> bool {
        let Some(held) = context.load_full().filter(|held| !held.deleting_project) else {
            return false;
        };
        match self {
            Self::Agent { id, owner } => held.addresses.agent_owner(id) == Some(owner.as_str()),
            Self::Task(fence) => held.tasks.event_fence_is_live(fence),
        }
    }
}

fn event_view(
    context: &ReadContextSlot,
    facts: Option<&crate::changes::FactsSource>,
    target: &crate::application_events::watch::Target,
    connection: Option<ReadConnection>,
) -> Option<(crate::application_events::views::Snapshot, EventViewFence)> {
    use crate::{
        application_events::{views::Snapshot, watch::Target},
        changes::FactsRequest,
    };
    let held = context.load_full()?;
    if held.deleting_project {
        return None;
    }
    match target {
        Target::Agent { agent_id } => {
            let owner = held.addresses.agent_owner(agent_id)?;
            let records = facts?(&[FactsRequest {
                entity_id: owner.into(),
                state: true,
                ..Default::default()
            }]);
            let row = records
                .iter()
                .find(|record| record.entity_id == owner && !record.withdrawn)?
                .state
                .as_ref()?;
            let view = Snapshot::agent(agent_id, row)?;
            Some((
                view,
                EventViewFence::Agent {
                    id: agent_id.clone(),
                    owner: owner.to_owned(),
                },
            ))
        }
        Target::Task { task_id } => {
            let params = serde_json::json!({"scope":{"kind":"task","task_id":task_id}});
            let (response, fence) = connection?
                .read(|read| ReadService::query_sync(&held, read, "sync.snapshot", &params))
                .ok()?
                .ok()?;
            let ReadFence::Task(fence) = fence else {
                return None;
            };
            Some((Snapshot::task(&response)?, EventViewFence::Task(fence)))
        }
        _ => None,
    }
}

#[cfg(test)]
mod v2_task_fence_tests {
    use super::*;
    use crate::api::v2::{match_request, Input, RequestId, Response};
    use axum::http::{header::IF_NONE_MATCH, HeaderMap, StatusCode};

    #[test]
    fn v2_task_reads_refuse_either_published_deletion_address_after_sql() {
        let home = tempfile::tempdir().unwrap();
        let repo = crate::git_fixture::init_repo_named(home.path(), "repo");
        let context = crate::harness::HarnessContext::resolved(
            home.path().join("mcp.sock"),
            home.path().to_path_buf(),
        )
        .unwrap();
        let mut app =
            AppState::new_unrooted_configured(home.path().join("worktrees"), "main", true, context)
                .with_task_store(home.path().join("store"))
                .unwrap();
        let project = app.add_project(repo, "main".into());
        let key = app.project(&project).unwrap().project_key.clone();
        let store = app.attached_store_for_test().unwrap();
        let [task]: [crate::tracker::Task; 1] = store
            .seed_tracker_tasks_for_test([crate::tracker::Task::drafted(
                &key,
                "guarded task",
                crate::tracker::Actor::User,
                "2027-01-01T00:00:00Z",
            )])
            .unwrap()
            .try_into()
            .unwrap();
        app.initialize_read_context();
        let reads = app.read_service();
        let pool = store.read_pool();
        let mut db = rusqlite::Connection::open(home.path().join("store/build.db")).unwrap();
        let reference = crate::store::secrets::task_detail_testing::seed_bindings(
            &mut db,
            crate::store::secrets::TaskSecretOwner {
                project_id: &project,
                task_id: &task.id,
                comment_id: None,
            },
            1,
        )
        .remove(0);
        let target = format!("/v2/tasks/{}", task.id);
        let history_target = format!("{target}/timeline?include=task,secret_refs");
        let id = RequestId::new(Some("fence")).unwrap();
        let baseline = reads
            .v2_task_detail(Input::GetTask(task.id.clone()), pool.try_acquire())
            .unwrap();
        let baseline = Response::ok(&id, baseline).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(IF_NONE_MATCH, baseline.headers["etag"].parse().unwrap());

        let attempt = |path: &str, address: &String| {
            let mut matched = match_request("GET", path).unwrap();
            matched.read_headers(&headers).unwrap();
            let receipt = reads.v2_task_read(pool.try_acquire(), |tasks, read| {
                let projection = match matched.input {
                    Input::GetTask(id) => tasks.v2_detail(read, &id)?,
                    Input::TaskHistory(request) => {
                        let page = tasks.v2_history(
                            read,
                            &request,
                            crate::execution::session::DEVICE_PRINCIPAL,
                        )?;
                        assert_eq!(page.0["task"]["secrets"][0]["secret_id"], reference);
                        page
                    }
                    _ => panic!("expected a task detail or history read"),
                };
                app.update_read_overlay(|current| {
                    let mut next = current.clone();
                    next.deletion_addresses.insert(address.clone());
                    next
                });
                Ok(projection)
            });
            let response = receipt
                .and_then(|value| Response::ok(&id, value))
                .map(|value| value.conditional(matched.if_none_match.as_ref()))
                .unwrap_or_else(|error| error.respond(&id));
            app.update_read_overlay(|current| {
                let mut next = current.clone();
                next.deletion_addresses.clear();
                next
            });
            (
                response.status,
                response.body["code"].as_str().map(str::to_owned),
            )
        };
        let result = [
            attempt(&target, &project),
            attempt(&history_target, &project),
            attempt(&target, &key),
            attempt(&history_target, &key),
        ];
        let refused = (StatusCode::SERVICE_UNAVAILABLE, Some("unavailable".into()));
        assert_eq!(result, std::array::from_fn(|_| refused.clone()));
    }
}

#[cfg(test)]
mod presence_tests {
    use super::*;

    fn fixture(root: &std::path::Path) -> AppState {
        let app = AppState::new(root, root.join("worktrees"), "main", true, "/tmp/mcp.sock");
        app.initialize_read_context();
        app
    }

    #[cfg(debug_assertions)]
    #[test]
    #[should_panic(expected = "presence project IDs differ")]
    fn presence_rejects_substituted_project_in_fresh_publication() {
        let root = tempfile::tempdir().unwrap();
        let app = fixture(root.path());
        let project = app.projects.ids().next().unwrap();
        app.update_read_context(|previous| {
            let mut candidate = app.read_metadata_from(previous);
            candidate.tasks.update_scope_project(project, None);
            candidate
                .tasks
                .update_scope_project("wrong", Some("other".into()));
            candidate
        });
    }

    #[test]
    fn presence_keeps_each_reader_on_its_own_project_revision() {
        let root = tempfile::tempdir().unwrap();
        let mut app = fixture(root.path());
        let project = app.projects.at(0).id.clone();
        let before = app.read_context.load_full().unwrap();
        app.projects.remove(&project);
        // A receipt update can carry the old paths until metadata catches up.
        app.publish_read_operations();
        app.publish_read_metadata_only();
        let after = app.read_context.load_full().unwrap();
        assert!(before.presence_projects().unwrap().eq([&project]));
        assert_eq!(after.presence_projects().unwrap().count(), 0);
    }
}
