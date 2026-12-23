//! Bounded, immutable inputs for a push flush. No application/store handle is
//! consulted while rendering these rows and conversation tails.

mod entities;
mod terminals;

use super::observations::{CheckoutObservation, ObservationRequest, ObservationSink};
use super::{AppState, CheckoutSubject, ReadSubject};
use crate::app::read_view::shared_json::DigestPatch;
use crate::app::read_view::{ReadViewSlot, SharedJson};
use crate::app::runtime::terminals::TerminalScope;
use crate::app::AppMutex;
use crate::changes::{BoardLists, EntityFacts, FactsRequest, ThreadTip, THREAD_PUSH_MAX_ITEMS};
use crate::thread::Thread;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};

#[derive(Clone, Default)]
pub(in crate::app) struct PushFacts {
    pub(super) subjects: imbl::OrdMap<String, Arc<CheckoutSubject>>,
    checkout_scopes: Option<Arc<CheckoutScopes>>,
    entities: imbl::OrdMap<String, Arc<()>>,
    observation_generations: imbl::OrdMap<String, Arc<()>>,
    registry_entities: Option<Arc<BTreeSet<String>>>,
    unclassified_entities: BTreeSet<String>,
    pub(super) observed: BTreeMap<String, Arc<CheckoutObservation>>,
    states: imbl::OrdMap<String, SharedJson>,
    checkout_state_ids: BTreeSet<String>,
    terminals: BTreeMap<String, Arc<Value>>,
    threads: BTreeMap<String, Vec<PushThread>>,
    lists: SharedJson,
    pub(super) summaries: imbl::OrdMap<String, (String, Vec<PathBuf>)>,
}

impl PushFacts {
    pub(in crate::app) fn memory_counts(&self) -> [(&'static str, usize); 6] {
        let mut tail_items = 0;
        let mut edited_items = 0;
        for thread in self.threads.values().flatten() {
            tail_items += thread.items.len();
            edited_items += thread.external.len();
        }
        [
            ("push_checkout_subjects", self.subjects.len()),
            ("push_checkout_observations", self.observed.len()),
            ("push_state_rows", self.states.len()),
            ("push_terminal_rows", self.terminals.len()),
            ("push_thread_items", tail_items),
            ("push_edited_thread_items", edited_items),
        ]
    }
}

#[cfg(test)]
impl PushFacts {
    pub(in crate::app) fn entity_fact_for_test(
        &self,
        request: &FactsRequest,
    ) -> (bool, EntityFacts) {
        (
            self.entities.contains_key(&request.entity_id),
            self.fact(request),
        )
    }

    pub(in crate::app) fn state_for_test(&self, owner: &str) -> Option<SharedJson> {
        self.states.get(owner).cloned()
    }

    pub(in crate::app) fn checkout_scope_for_test(
        &self,
        owner: &str,
    ) -> Option<(PathBuf, Option<String>)> {
        self.subjects
            .get(owner)
            .map(|subject| (subject.root.clone(), subject.base_branch.clone()))
    }

    pub(in crate::app) fn workspace_list_for_test(&self) -> SharedJson {
        self.lists
            .field("workspaces")
            .expect("published workspace list")
    }
}

#[derive(Clone)]
struct PushThread {
    tip: ThreadTip,
    floor: u64,
    source: TailSource,
    items: Arc<Vec<(u64, Value)>>,
    external: Arc<BTreeMap<u64, (u64, Value)>>,
    external_sequence: u64,
}

/// Tip identity fences resets/bindings; this local shape also detects a
/// withdrawn resident item whose monotonic publication counter did not move.
#[derive(Clone, Copy, PartialEq, Eq)]
struct TailSource {
    publication_sequence: u64,
    total_count: u64,
    resident_from: u64,
    resident_count: usize,
    first_sequence: Option<u64>,
    last_sequence: Option<u64>,
}

impl TailSource {
    fn capture(thread: &Thread) -> Self {
        Self {
            publication_sequence: thread.publication_sequence(),
            total_count: thread.total_item_count(),
            resident_from: thread.resident_from_sequence(),
            resident_count: thread.items.len(),
            first_sequence: thread
                .items
                .first()
                .map(crate::thread::ThreadItem::sequence),
            last_sequence: thread.items.last().map(crate::thread::ThreadItem::sequence),
        }
    }
}

impl PushThread {
    fn recapture(tip: ThreadTip, thread: &Thread, previous: Option<&Self>) -> Self {
        let previous = previous.filter(|previous| same_tip_identity(&previous.tip, &tip));
        if let Some(previous) =
            previous.filter(|previous| previous.source == TailSource::capture(thread))
        {
            let mut retained = previous.clone();
            retained.tip = tip;
            retained.tip.last_sequence = retained.tip.last_sequence.max(retained.external_sequence);
            retained.trim_history();
            return retained;
        }
        let mut captured = Self::capture(tip, thread);
        if let Some(previous) = previous {
            captured.merge_previous(previous);
        }
        captured.trim_history();
        captured
    }

    fn trim_history(&mut self) {
        let Some(floor) = self.tip.history_start_sequence else {
            return;
        };
        self.floor = self.floor.max(floor.saturating_sub(1));
        Arc::make_mut(&mut self.items)
            .retain(|(latest, item)| item["data"]["sequence"].as_u64().unwrap_or(*latest) >= floor);
        Arc::make_mut(&mut self.external).retain(|sequence, _| *sequence >= floor);
    }

    fn capture(tip: ThreadTip, thread: &Thread) -> Self {
        // Keep only the newest mutation counters, not the resident history.
        // The greatest omitted counter certifies every supported cursor.
        let mut newest = BTreeSet::new();
        for item in &thread.items {
            newest.insert(item.latest_sequence());
            if newest.len() > THREAD_PUSH_MAX_ITEMS + 1 {
                newest.pop_first();
            }
        }
        let mut floor = if newest.len() > THREAD_PUSH_MAX_ITEMS {
            newest.first().copied().unwrap_or(0)
        } else {
            0
        };
        if thread.forward_page_reaches_stored_history(floor) {
            floor = thread
                .items
                .first()
                .map(|item| item.sequence().saturating_sub(1))
                .unwrap_or(thread.last_sequence());
        }
        let items = thread
            .items
            .iter()
            .filter(|item| item.latest_sequence() > floor)
            .map(|item| {
                #[cfg(test)]
                tail_tests::record_serialized();
                (item.latest_sequence(), json!(item))
            })
            .collect();
        Self {
            tip,
            floor,
            source: TailSource::capture(thread),
            items: Arc::new(items),
            external: Arc::new(BTreeMap::new()),
            external_sequence: 0,
        }
    }

    fn merge_previous(&mut self, previous: &Self) {
        self.external_sequence = previous.external_sequence;
        self.tip.last_sequence = self.tip.last_sequence.max(previous.external_sequence);
        let mut merged = self
            .items
            .iter()
            .map(|(latest, item)| {
                let sequence = item["data"]["sequence"].as_u64().unwrap_or(*latest);
                (sequence, (*latest, item.clone()))
            })
            .collect::<BTreeMap<_, _>>();
        for (sequence, (latest, item)) in previous.external.iter() {
            if merged.get(sequence).is_none_or(|(held, _)| held < latest) {
                merged.insert(*sequence, (*latest, item.clone()));
                Arc::make_mut(&mut self.external).insert(*sequence, (*latest, item.clone()));
            }
        }
        if !self.external.is_empty() {
            self.floor = self.floor.max(previous.floor);
        }
        while merged.len() > THREAD_PUSH_MAX_ITEMS {
            let (&sequence, (latest, _)) =
                merged.iter().min_by_key(|(_, (latest, _))| latest).unwrap();
            self.floor = self.floor.max(*latest);
            merged.remove(&sequence);
        }
        Arc::make_mut(&mut self.external)
            .retain(|sequence, (latest, _)| *latest > self.floor && merged.contains_key(sequence));
        self.items = Arc::new(
            merged
                .into_values()
                .filter(|(latest, _)| *latest > self.floor)
                .collect(),
        );
    }

    fn apply_committed(&mut self, delta: &crate::store::CommittedThreadItems) {
        self.tip.last_sequence = self.tip.last_sequence.max(delta.sequence);
        self.external_sequence = self.external_sequence.max(delta.sequence);
        let mut selected = BTreeMap::new();
        for (latest, value) in self.items.iter() {
            let sequence = value["data"]["sequence"].as_u64().unwrap_or(*latest);
            select_push_item(
                &mut selected,
                sequence,
                *latest,
                PushItem::Published(value),
                &mut self.floor,
            );
        }
        for item in &delta.items {
            select_push_item(
                &mut selected,
                item.sequence(),
                item.latest_sequence(),
                PushItem::Committed(item),
                &mut self.floor,
            );
        }
        let mut external = BTreeMap::new();
        let mut items = Vec::new();
        for (sequence, (latest, item)) in selected {
            if latest <= self.floor {
                continue;
            }
            let retained =
                matches!(&item, PushItem::Committed(_)) || self.external.contains_key(&sequence);
            let value = item.render();
            if retained {
                external.insert(sequence, (latest, value.clone()));
            }
            items.push((latest, value));
        }
        self.items = Arc::new(items);
        self.external = Arc::new(external);
        self.trim_history();
    }

    fn render(&self, after: &[(String, u64)]) -> ThreadTip {
        let mut tip = self.tip.clone();
        if let Some((_, since)) = after
            .iter()
            .find(|(id, _)| *id == tip.agent_id)
            .filter(|(_, since)| *since >= self.floor)
        {
            tip.since_sequence = Some(*since);
            tip.items = self
                .items
                .iter()
                .filter(|(sequence, _)| sequence > since)
                .map(|(_, item)| item.clone())
                .collect();
        }
        tip
    }
}

enum PushItem<'a> {
    Published(&'a Value),
    Committed(&'a crate::thread::ThreadItem),
}

impl PushItem<'_> {
    fn render(self) -> Value {
        match self {
            Self::Published(value) => value.clone(),
            Self::Committed(item) => json!(item),
        }
    }
}

fn select_push_item<'a>(
    selected: &mut BTreeMap<u64, (u64, PushItem<'a>)>,
    sequence: u64,
    latest: u64,
    item: PushItem<'a>,
    floor: &mut u64,
) {
    if selected
        .get(&sequence)
        .is_none_or(|(held, _)| *held <= latest)
    {
        selected.insert(sequence, (latest, item));
    }
    if selected.len() > THREAD_PUSH_MAX_ITEMS {
        let (&sequence, (latest, _)) = selected
            .iter()
            .min_by_key(|(_, (latest, _))| latest)
            .unwrap();
        *floor = (*floor).max(*latest);
        selected.remove(&sequence);
    }
}

pub(in crate::app) type FactsHandle = Arc<OnceLock<FactsSource>>;

pub(in crate::app) struct FactsSource {
    pub(super) view: ReadViewSlot,
    observations: Arc<ObservationSink>,
}

impl FactsSource {
    pub(in crate::app) fn new(view: ReadViewSlot, state: Weak<AppMutex>) -> Self {
        Self {
            observations: Arc::new(ObservationSink::new(view.clone(), state)),
            view,
        }
    }

    /// Whether the last committed facts list `source` where the client
    /// opened it, with Git when `git` is asked for: the source subscription
    /// check answered without the app mutex (#1549). `false` is not a
    /// refusal — the facts may not have caught up with a source just added.
    pub(in crate::app) fn lists_project_source(
        &self,
        source: &crate::changes::ProjectSourceScope,
        git: bool,
    ) -> bool {
        self.view
            .load()
            .facts
            .subjects
            .get(source.entity_id())
            .is_some_and(|subject| {
                subject.terminal_source.as_ref() == Some(source) && (!git || subject.diff.is_some())
            })
    }

    pub(super) fn entity_ids(&self) -> Vec<String> {
        // This callback defines board membership, including departure notices.
        // A surviving terminal-only workspace alias must not keep its removed
        // conversation on the board. Terminal notes reach subscribers directly.
        self.view.load().facts.subjects.keys().cloned().collect()
    }
}

impl PushFacts {
    pub(in crate::app) fn patch_terminal_attention(
        &mut self,
        patch: &mut crate::app::read_view::shared_json::AttentionPatch<'_>,
    ) {
        self.patch_states_and_lists(|row| patch.apply(row));
    }

    #[cfg(test)]
    pub(in crate::app) fn apply_committed_history_delta(
        &mut self,
        delta: &crate::store::CommittedThreadItems,
    ) {
        let mut patch =
            DigestPatch::new(&delta.thread_id, delta.generation_revision, delta.sequence);
        self.apply_committed_history_delta_with_patch(delta, &mut patch);
    }

    pub(in crate::app) fn apply_committed_history_delta_with_patch(
        &mut self,
        delta: &crate::store::CommittedThreadItems,
        patch: &mut DigestPatch<'_>,
    ) {
        for thread in self.threads.values_mut().flatten().filter(|thread| {
            thread.tip.conversation_id.as_deref() == Some(delta.conversation_id.as_str())
                && thread.tip.thread_id.as_deref() == Some(delta.thread_id.as_str())
                && thread.tip.thread_generation_revision == Some(delta.generation_revision)
        }) {
            thread.apply_committed(delta);
        }
        self.patch_states_and_lists(|row| patch.apply(row));
    }

    fn patch_states_and_lists(&mut self, mut patch: impl FnMut(&SharedJson) -> Option<SharedJson>) {
        let mut states = self.states.clone();
        for (owner, state) in &self.states {
            if let Some(next) = patch(state) {
                states.insert(owner.clone(), next);
            }
        }
        self.states = states;
        if let Some(next) = patch(&self.lists) {
            self.lists = next;
        }
    }

    pub(in crate::app) fn source_sync_git_inputs(
        &self,
    ) -> BTreeMap<&Path, Vec<Option<&crate::source_sync::GitSyncInputs>>> {
        let mut inputs = BTreeMap::<_, Vec<_>>::new();
        for (entity, observed) in &self.observed {
            let Some(evidence) = &observed.source_git else {
                continue;
            };
            if let Some(path) = self
                .subjects
                .get(entity)
                .and_then(|subject| subject.source_sync_root.as_deref())
            {
                inputs
                    .entry(path)
                    .or_default()
                    .push(evidence.inputs.as_deref());
            }
        }
        inputs
    }

    pub(super) fn observation_generation(&self, entity: &str) -> Arc<()> {
        Arc::clone(
            self.observation_generations
                .get(entity)
                .expect("every published checkout has an observation generation"),
        )
    }

    pub(super) fn same_observation_generation(&self, entity: &str, generation: &Arc<()>) -> bool {
        self.observation_generations
            .get(entity)
            .is_some_and(|current| Arc::ptr_eq(current, generation))
    }

    pub(super) fn invalidate_observations(&mut self, entities: &[String]) {
        for entity in entities {
            if !self.entities.contains_key(entity) {
                self.unclassified_entities.insert(entity.clone());
            }
            self.observation_generations
                .insert(entity.clone(), Arc::new(()));
            self.observed.remove(entity);
        }
    }

    pub(super) fn same_subject(&self, entity: &str, subject: &Arc<CheckoutSubject>) -> bool {
        self.subjects
            .get(entity)
            .is_some_and(|current| Arc::ptr_eq(current, subject))
    }

    fn fact(&self, request: &FactsRequest) -> EntityFacts {
        let mut fact = EntityFacts {
            entity_id: request.entity_id.clone(),
            state: if request.lists.is_empty() {
                request
                    .state
                    .then(|| {
                        self.states
                            .get(&request.entity_id)
                            .map(SharedJson::materialize)
                    })
                    .flatten()
            } else {
                Some(self.lists(request.lists))
            },
            terminals: request
                .terminals
                .then(|| {
                    self.terminals
                        .get(&request.entity_id)
                        .map(|terminals| terminals.as_ref().clone())
                })
                .flatten(),
            threads: if request.thread {
                self.threads
                    .get(&request.entity_id)
                    .into_iter()
                    .flatten()
                    .map(|thread| thread.render(&request.thread_after))
                    .collect()
            } else {
                Vec::new()
            },
            ..EntityFacts::default()
        };
        self.copy_observed(request, &mut fact);
        fact
    }

    fn copy_observed(&self, request: &FactsRequest, fact: &mut EntityFacts) {
        let Some(observed) = self
            .observed
            .get(&request.entity_id)
            .map(|observed| &observed.facts)
        else {
            return;
        };
        if request.git {
            fact.status_key = observed.status_key.clone();
            fact.head = observed.head.clone();
            fact.status = observed.status.clone();
            fact.log = observed.log.clone();
            fact.unpushed = observed.unpushed.clone();
            fact.diff = observed.diff.clone();
            fact.diff_bytes = observed.diff_bytes;
        }
        if request.files {
            fact.root_listing = observed.root_listing.clone();
        }
    }

    fn observation_request(&self, request: &FactsRequest) -> Option<ObservationRequest> {
        if !request.git && !request.files {
            return None;
        }
        let subject = self.subjects.get(&request.entity_id)?;
        Some(ObservationRequest::new(
            &request.entity_id,
            subject,
            self,
            request.git,
            request.files,
        ))
    }

    fn withdraw_replaced(&self, current: &Self, facts: &mut [EntityFacts]) {
        for fact in facts {
            let same = match (
                self.entities.get(&fact.entity_id),
                current.entities.get(&fact.entity_id),
            ) {
                (Some(old), Some(live)) => Arc::ptr_eq(old, live),
                _ => {
                    fact.entity_id == crate::changes::BOARD_ITEM_ID
                        && (self.entities.ptr_eq(&current.entities)
                            || self.entities.iter().all(|(entity, old)| {
                                current
                                    .entities
                                    .get(entity)
                                    .is_some_and(|live| Arc::ptr_eq(old, live))
                            }))
                }
            };
            if !same {
                *fact = EntityFacts {
                    entity_id: std::mem::take(&mut fact.entity_id),
                    withdrawn: true,
                    ..EntityFacts::default()
                };
            }
        }
    }

    pub(in crate::app) fn with_lists(mut self, lists: SharedJson) -> Self {
        self.lists = lists;
        self
    }

    pub(in crate::app) fn with_source_sync_lists(
        mut self,
        projects: SharedJson,
        environments: SharedJson,
    ) -> Self {
        let mut lists = self.lists.fields().expect("published list fields").clone();
        lists.insert("projects".into(), projects);
        lists.insert("environments".into(), environments);
        self.lists = SharedJson::object(lists);
        self
    }

    fn lists(&self, requested: BoardLists) -> Value {
        let fields = [
            ("projects", requested.projects),
            ("environments", requested.environments),
            ("workspaces", requested.workspaces),
            ("usage_limits", requested.usage_limits),
        ];
        Value::Object(
            fields
                .into_iter()
                .filter(|(_, wanted)| *wanted)
                .filter_map(|(name, _)| {
                    self.lists
                        .field(name)
                        .map(|value| (name.to_owned(), value.materialize()))
                })
                .collect(),
        )
    }
}

/// Every logical value in one flush comes from one committed root. External
/// observations are generation-fenced after their I/O and applied separately.
pub(in crate::app) fn entity_facts(
    handle: &FactsHandle,
    requests: &[FactsRequest],
) -> Vec<EntityFacts> {
    let Some(source) = handle.get() else {
        return Vec::new();
    };
    let snapshot = source.view.load();
    let mut facts = requests
        .iter()
        .map(|request| snapshot.facts.fact(request))
        .collect::<Vec<_>>();
    let observations = requests
        .iter()
        .filter_map(|request| snapshot.facts.observation_request(request))
        .collect();
    let current = source.view.load();
    snapshot.facts.withdraw_replaced(&current.facts, &mut facts);
    source.observations.submit(observations);
    facts
}

impl AppState {
    pub(in crate::app) fn push_facts_shared_snapshot(&self, lists: SharedJson) -> PushFacts {
        self.capture_owner_facts(&self.read_view.load().facts, lists, None, &|id| {
            self.entity_state_shared_item(id)
        })()
    }

    fn push_thread_tails(&self, owner: &str, previous: &PushFacts) -> Vec<PushThread> {
        let tips = {
            #[cfg(test)]
            let _phase = crate::timing::phase_samples::phase("publication.push_facts.thread_tips");
            self.thread_tips(owner, &[])
        };
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.push_facts.thread_recapture");
        tips.into_iter()
            .filter_map(|tip| {
                let agent = self
                    .entity_agents(owner)
                    .ok()?
                    .iter()
                    .find(|agent| agent.id == tip.agent_id)?;
                let thread = self
                    .agent_conversation(owner, Some(&agent.id))
                    .unwrap_or(&agent.thread);
                let old = previous
                    .threads
                    .get(owner)
                    .into_iter()
                    .flatten()
                    .find(|old| same_tip_identity(&old.tip, &tip));
                Some(PushThread::recapture(tip, thread, old))
            })
            .collect()
    }

    fn capture_push_checkouts(
        &self,
        snapshot: &mut PushFacts,
        previous: &PushFacts,
        layout_reusable: bool,
        state: impl Fn(&str) -> Option<SharedJson>,
    ) -> CapturedCheckouts {
        let cached = previous
            .checkout_scopes
            .as_ref()
            .filter(|scopes| layout_reusable && scopes.matches(self));
        let captured = if let Some(scopes) = cached {
            snapshot.subjects = previous.subjects.clone();
            snapshot.summaries = previous.summaries.clone();
            CapturedCheckouts {
                subjects: previous.subjects.clone(),
                scopes: Arc::clone(scopes),
                reused: true,
            }
        } else {
            self.capture_checkout_scopes(snapshot)
        };
        #[cfg(test)]
        let _checkouts_phase =
            crate::timing::phase_samples::phase("publication.push_facts.checkouts");
        for entity in captured.scopes.by_entity.keys() {
            if !snapshot.states.contains_key(entity) {
                if let Some(state) = state(entity) {
                    snapshot.set_board_state(entity.clone(), state);
                }
            }
        }
        captured
    }

    fn capture_checkout_scopes(&self, snapshot: &mut PushFacts) -> CapturedCheckouts {
        let subjects = {
            #[cfg(test)]
            let _phase =
                crate::timing::phase_samples::phase("publication.push_facts.checkout_subjects");
            let subjects = self.checkout_subjects();
            #[cfg(test)]
            super::checkout_work::build_subjects(subjects.len());
            subjects
        };
        let source_roots = self
            .projects
            .live_source_paths()
            .map(|path| self.cached_snapshot_root(path))
            .collect::<BTreeSet<_>>();
        let mut scopes = CheckoutScopes::capture(self);
        let subjects = subjects
            .into_iter()
            .map(|(entity, mut subject)| {
                let mut scope = subject.terminal_scope();
                scope.root = self.cached_snapshot_root(&scope.root);
                if source_roots.contains(&scope.root) {
                    subject.source_sync_root = Some(scope.root.clone());
                }
                if let Some(workspace) = self.workspace_snapshot_for_conversation(&entity, None) {
                    let repositories = workspace
                        .directories
                        .iter()
                        .filter(|directory| directory.is_git)
                        .map(|directory| directory.path.clone())
                        .collect();
                    snapshot
                        .summaries
                        .insert(entity.clone(), (workspace.id.clone(), repositories));
                }
                scopes.by_entity.insert(entity.clone(), scope);
                (entity, Arc::new(subject))
            })
            .collect();
        CapturedCheckouts {
            subjects,
            scopes: Arc::new(scopes),
            reused: false,
        }
    }
}

struct CapturedCheckouts {
    subjects: imbl::OrdMap<String, Arc<CheckoutSubject>>,
    scopes: Arc<CheckoutScopes>,
    reused: bool,
}

struct CheckoutScopes {
    external_inputs: Arc<()>,
    projects: Vec<(String, PathBuf, String)>,
    by_entity: BTreeMap<String, TerminalScope>,
}

impl CheckoutScopes {
    fn capture(app: &AppState) -> Self {
        Self {
            external_inputs: Arc::clone(app.board.diff().external_inputs()),
            projects: Self::project_inputs(app)
                .map(|(id, root, branch)| (id.to_owned(), root.to_owned(), branch.to_owned()))
                .collect(),
            by_entity: BTreeMap::new(),
        }
    }

    fn matches(&self, app: &AppState) -> bool {
        Arc::ptr_eq(&self.external_inputs, app.board.diff().external_inputs())
            && self
                .projects
                .iter()
                .map(|(id, root, branch)| (id.as_str(), root.as_path(), branch.as_str()))
                .eq(Self::project_inputs(app))
    }

    fn project_inputs(app: &AppState) -> impl Iterator<Item = (&str, &Path, &str)> {
        app.projects
            .iter()
            .filter(|project| project.is_git)
            .map(|project| {
                (
                    project.id.as_str(),
                    project.repo_path.as_path(),
                    project.base_branch.as_str(),
                )
            })
    }
}

impl PushFacts {
    /// Compare against the root that supplied the inherited scopes and tails.
    fn assemble_push_checkouts(
        &mut self,
        previous: &PushFacts,
        checkouts: CapturedCheckouts,
        tabs: &impl Fn(&TerminalScope) -> Vec<Value>,
    ) -> Option<BTreeSet<String>> {
        let CapturedCheckouts {
            subjects,
            scopes,
            reused,
        } = checkouts;
        let mut changed = BTreeSet::new();
        for (entity, scope) in &scopes.by_entity {
            self.terminals
                .insert(entity.clone(), Arc::new(json!({"tabs": tabs(scope)})));
            let subject =
                self.checkout_subject_for_install(previous, entity, &subjects[entity], reused);
            if previous.same_subject(entity, &subject) {
                if let Some(observed) = previous.observed.get(entity) {
                    self.observed.insert(entity.clone(), Arc::clone(observed));
                }
            } else if reused {
                changed.insert(entity.clone());
                self.subjects.insert(entity.clone(), subject);
                continue;
            }
            if !reused {
                self.subjects.insert(entity.clone(), subject);
            }
        }
        self.checkout_scopes = Some(scopes);
        reused.then_some(changed)
    }

    fn checkout_subject_for_install(
        &self,
        previous: &PushFacts,
        entity: &str,
        candidate: &Arc<CheckoutSubject>,
        reused: bool,
    ) -> Arc<CheckoutSubject> {
        let retained = previous.subjects.get(entity).filter(|old| {
            (reused || same_checkout(old, candidate))
                && previous.summaries.get(entity) == self.summaries.get(entity)
                && same_threads(previous.threads.get(entity), self.threads.get(entity))
        });
        if let Some(retained) = retained {
            Arc::clone(retained)
        } else if reused {
            // A new conversation identity needs a new subject generation.
            #[cfg(test)]
            super::checkout_work::build_subjects(1);
            Arc::new(candidate.as_ref().clone())
        } else {
            Arc::clone(candidate)
        }
    }
}

fn same_tip_identity(left: &ThreadTip, right: &ThreadTip) -> bool {
    left.agent_id == right.agent_id
        && left.conversation_id == right.conversation_id
        && left.thread_id == right.thread_id
        && left.thread_generation_revision == right.thread_generation_revision
}

fn same_threads(left: Option<&Vec<PushThread>>, right: Option<&Vec<PushThread>>) -> bool {
    let left = left.into_iter().flatten();
    let right = right.into_iter().flatten();
    left.clone().count() == right.clone().count()
        && left
            .zip(right)
            .all(|(left, right)| same_tip_identity(&left.tip, &right.tip))
}

fn checkout_base(subject: &CheckoutSubject) -> Option<&str> {
    match subject.diff.as_deref() {
        Some(ReadSubject::Run { base_sha, .. }) => base_sha.as_deref(),
        _ => None,
    }
}

fn same_checkout(left: &CheckoutSubject, right: &CheckoutSubject) -> bool {
    left.root == right.root
        && left.source_sync_root == right.source_sync_root
        && left.base_branch == right.base_branch
        && left.namespace == right.namespace
        && checkout_base(left) == checkout_base(right)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tip(thread: &Thread) -> ThreadTip {
        ThreadTip {
            agent_id: "agent".into(),
            last_sequence: thread.last_sequence(),
            ..ThreadTip::default()
        }
    }

    #[test]
    fn bounded_tail_preserves_new_mutations_of_old_items_and_tip_only_gaps() {
        let mut thread = Thread::for_agent("agent");
        for index in 0..(THREAD_PUSH_MAX_ITEMS * 4) {
            thread.post_user(index.to_string(), None, "now");
        }
        let after = thread.last_sequence();
        thread.set_legacy_delivery_status(1, 1, crate::thread::MessageDeliveryStatus::Seen);
        let snapshot = PushThread::capture(tip(&thread), &thread);
        assert_eq!(snapshot.items.len(), THREAD_PUSH_MAX_ITEMS);
        let delta = snapshot.render(&[("agent".into(), after)]);
        assert_eq!(delta.since_sequence, Some(after));
        assert_eq!(
            delta.items,
            thread
                .push_items_after(after, THREAD_PUSH_MAX_ITEMS)
                .unwrap()
        );
        assert_eq!(delta.items[0]["data"]["sequence"], 1);
        let gap = snapshot.render(&[("agent".into(), 0)]);
        assert!(gap.items.is_empty());
        assert_eq!(gap.since_sequence, None);
        let initial = snapshot.render(&[]);
        assert!(initial.items.is_empty());
        assert_eq!(initial.last_sequence, thread.last_sequence());
    }

    #[test]
    fn bounded_tail_does_not_certify_a_cursor_below_resident_history() {
        let mut complete = Thread::for_agent("agent");
        for index in 0..32 {
            complete.post_user(index.to_string(), None, "now");
        }
        let mut thread = Thread::for_agent("agent");
        thread.adopt_stored_tail(complete.items[24..].to_vec(), 24, complete.last_sequence());
        let snapshot = PushThread::capture(tip(&thread), &thread);
        assert!(snapshot.render(&[("agent".into(), 20)]).items.is_empty());
        assert_eq!(
            snapshot.render(&[("agent".into(), 24)]).items,
            thread.push_items_after(24, THREAD_PUSH_MAX_ITEMS).unwrap()
        );
    }

    #[test]
    fn committed_historical_mutations_survive_recapture_without_restoring_removed_items() {
        let mut complete = Thread::for_agent("agent");
        for index in 0..(THREAD_PUSH_MAX_ITEMS * 3) {
            complete.post_user(index.to_string(), None, "now");
        }
        let before = complete.last_sequence();
        let mut resident = Thread::for_agent("agent");
        resident.adopt_stored_tail(
            complete.items[complete.items.len() - 8..].to_vec(),
            before - 8,
            before,
        );
        let mut published = PushThread::capture(tip(&resident), &resident);
        complete.set_legacy_delivery_status(1, 1, crate::thread::MessageDeliveryStatus::Seen);
        let delta = crate::store::CommittedThreadItems {
            conversation_id: "agent".into(),
            thread_id: complete.id.clone(),
            generation_revision: 0,
            sequence: complete.last_sequence(),
            items: vec![complete.items[0].clone()],
        };
        published.apply_committed(&delta);
        let removed = resident.items.pop().unwrap().sequence();
        let mut recaptured = PushThread::capture(tip(&resident), &resident);
        recaptured.merge_previous(&published);
        let tip = recaptured.render(&[("agent".into(), before)]);
        assert_eq!(tip.last_sequence, delta.sequence);
        assert_eq!(tip.items, vec![json!(delta.items[0])]);
        assert!(recaptured
            .items
            .iter()
            .all(|(_, value)| value["data"]["sequence"] != removed));
        assert!(recaptured.items.len() <= THREAD_PUSH_MAX_ITEMS);
    }

    #[test]
    fn retained_floor_discards_external_historical_mutations_on_recapture() {
        let mut complete = Thread::for_agent("agent");
        for index in 0..32 {
            complete.post_user(index.to_string(), None, "now");
        }
        let mut resident = Thread::for_agent("agent");
        resident.adopt_stored_tail(complete.items[24..].to_vec(), 24, complete.last_sequence());
        let mut published = PushThread::capture(tip(&resident), &resident);
        complete.set_legacy_delivery_status(1, 1, crate::thread::MessageDeliveryStatus::Seen);
        published.apply_committed(&crate::store::CommittedThreadItems {
            conversation_id: "agent".into(),
            thread_id: complete.id.clone(),
            generation_revision: 0,
            sequence: complete.last_sequence(),
            items: vec![complete.items[0].clone()],
        });
        resident.apply_retention_boundary(20, complete.last_sequence(), 19);
        let mut newer_tip = tip(&resident);
        newer_tip.history_start_sequence = Some(20);
        let retained = PushThread::recapture(newer_tip, &resident, Some(&published));
        assert!(retained
            .items
            .iter()
            .all(|(_, item)| item["data"]["sequence"].as_u64().unwrap() >= 20));
        assert!(retained.external.keys().all(|sequence| *sequence >= 20));
    }

    #[test]
    fn invalidating_observations_preserves_pending_canonical_facts() {
        let mut before = PushFacts::default();
        before.entities.insert("run".into(), Arc::new(()));
        before
            .observation_generations
            .insert("run".into(), Arc::new(()));
        let mut current = before.clone();
        current.invalidate_observations(&["run".into()]);
        assert!(!current.same_observation_generation("run", &before.observation_generation("run")));
        let mut facts = vec![EntityFacts {
            entity_id: "run".into(),
            state: Some(json!({"title":"committed"})),
            ..EntityFacts::default()
        }];
        before.withdraw_replaced(&current, &mut facts);
        assert!(!facts[0].withdrawn);
        assert_eq!(facts[0].state, Some(json!({"title":"committed"})));
    }

    #[test]
    fn a_recreated_owner_cannot_reuse_a_deleted_generations_facts() {
        let mut before = PushFacts::default();
        before.entities.insert("run".into(), Arc::new(()));
        let mut recreated = PushFacts::default();
        recreated.entities.insert("run".into(), Arc::new(()));
        let mut facts = vec![EntityFacts {
            entity_id: "run".into(),
            state: Some(json!({"name":"old"})),
            ..EntityFacts::default()
        }];
        before.withdraw_replaced(&recreated, &mut facts);
        assert!(facts[0].withdrawn);
        assert!(facts[0].state.is_none());
    }
}

mod owner_capture;

#[cfg(test)]
mod tail_tests;

#[cfg(test)]
mod sharing_tests;
