use super::*;
use std::cell::Cell;

thread_local! { static SERIALIZED: Cell<usize> = const { Cell::new(0) }; }

pub(super) fn record_serialized() {
    SERIALIZED.with(|count| count.set(count.get() + 1));
}

fn serialized(work: impl FnOnce()) -> usize {
    let previous = SERIALIZED.replace(0);
    work();
    SERIALIZED.replace(previous)
}

struct Fixture {
    root: tempfile::TempDir,
    app: AppState,
    project: String,
    agents: Vec<(String, String)>,
}

impl Fixture {
    fn new(owners: usize, items: usize) -> Self {
        let root = tempfile::tempdir().unwrap();
        let context = crate::harness::HarnessContext::resolved(
            root.path().join("mcp.sock"),
            root.path().to_owned(),
        )
        .unwrap();
        let mut app =
            AppState::new_unrooted_configured(root.path().join("wt"), "main", true, context);
        let project = app.add_project(root.path().to_owned(), "main".into());
        let mut agents = Vec::new();
        for index in 0..owners {
            let owner = format!("tail-owner-{index}");
            let checkout = root.path().join(&owner);
            std::fs::create_dir(&checkout).unwrap();
            let mut run = crate::orchestrator::ActiveRun::workspace_conversation(
                crate::run::RunId::new(&owner),
                owner.clone(),
                checkout,
                Default::default(),
            );
            let agent = run
                .agents
                .add(owner.as_str(), Default::default(), "2026-10-19T00:00:00Z")
                .id
                .clone();
            for item in 0..items {
                run.agents.by_id_mut(&agent).unwrap().thread.post_user(
                    format!("resident message {item}"),
                    None,
                    "2026-10-19T00:00:00Z",
                );
            }
            app.projects.bind_entity(owner.clone(), project.clone());
            app.runs.insert(owner.clone(), run);
            agents.push((owner, agent));
        }
        app.initialize_snapshot_projection();
        Self {
            root,
            app,
            project,
            agents,
        }
    }

    fn thread(&self, index: usize) -> &Thread {
        let (owner, agent) = &self.agents[index];
        &self.app.runs[owner].agents.by_id(agent).unwrap().thread
    }

    fn thread_mut(&mut self, index: usize) -> &mut Thread {
        let (owner, agent) = &self.agents[index];
        self.app.mark_snapshot_owner_pending(owner);
        &mut self
            .app
            .runs
            .get_mut(owner)
            .unwrap()
            .agents
            .by_id_mut(agent)
            .unwrap()
            .thread
    }

    fn tip(&self, index: usize, cursor: u64) -> ThreadTip {
        let (owner, agent) = &self.agents[index];
        self.app
            .read_view
            .load()
            .facts
            .fact(&FactsRequest {
                entity_id: owner.clone(),
                thread: true,
                thread_after: vec![(agent.clone(), cursor)],
                ..Default::default()
            })
            .threads
            .remove(0)
    }

    fn publish_counted(&self) -> usize {
        serialized(|| self.app.publish_all_snapshot_projection())
    }
}

#[test]
fn metadata_only_global_publication_does_not_serialize_unchanged_tails() {
    let mut fixture = Fixture::new(16, 32);
    let summary = crate::session_summary::SessionSummary::default().updated(300);
    fixture
        .app
        .session_summaries
        .insert(fixture.project.clone(), summary);
    let count = fixture.publish_counted();
    eprintln!("metadata-only publication serialized {count} tail items");
    assert_eq!(
        count, 0,
        "metadata-only publication serialized {count} tail items"
    );
    assert_eq!(fixture.tip(0, 32).project_session, Some(summary));
}

#[test]
fn incremental_fact_capture_refreshes_shared_project_session_without_copying_unchanged_tails() {
    let mut fixture = Fixture::new(3, 8);
    let initial = crate::session_summary::SessionSummary::default().updated(300);
    fixture
        .app
        .session_summaries
        .insert(fixture.project.clone(), initial);
    fixture.app.publish_all_snapshot_projection();
    let previous = fixture.app.read_view.load();
    let changed = fixture.agents[0].0.clone();
    let unchanged = fixture.agents[1].0.clone();
    let tail = Arc::clone(&previous.facts.threads[&unchanged][0].items);
    assert_eq!(
        previous.facts.threads[&unchanged][0].tip.project_session,
        Some(initial)
    );

    let later = initial.updated(600);
    fixture
        .app
        .session_summaries
        .insert(fixture.project.clone(), later);
    let next = fixture.app.push_facts_incremental_snapshot(
        &previous.facts,
        previous.facts.lists.clone(),
        &BTreeSet::from([changed]),
    );
    assert!(Arc::ptr_eq(&tail, &next.threads[&unchanged][0].items));
    assert_eq!(
        previous.facts.threads[&unchanged][0].tip.project_session,
        Some(initial),
        "updating shared metadata must preserve the old committed root"
    );
    assert_eq!(
        next.threads[&unchanged][0].tip.project_session,
        Some(later),
        "an unchanged conversation still carries the current project session"
    );
}

#[test]
fn incremental_fact_capture_shares_unchanged_owners_and_matches_full_capture() {
    let mut fixture = Fixture::new(3, 8);
    for (owner, _) in &fixture.agents {
        let attention = fixture.app.board.attention_mut();
        attention.record_created_if_absent(owner, "2026-10-19T00:00:00Z".into());
        attention.seed_anchor(owner, "2026-10-19T00:00:00Z");
    }
    fixture.app.publish_all_snapshot_projection();
    let previous = fixture.app.read_view.load();
    let changed = fixture.agents[0].0.clone();
    let unchanged = fixture.agents[1].0.clone();
    let old_state = previous.facts.states[&changed].materialize();
    fixture
        .thread_mut(0)
        .post_agent("A new committed message", None, "2026-10-19T00:01:00Z");
    let next = fixture.app.push_facts_incremental_snapshot(
        &previous.facts,
        previous.facts.lists.clone(),
        &BTreeSet::from([changed.clone()]),
    );
    let full = fixture
        .app
        .push_facts_shared_snapshot(previous.facts.lists.clone());
    assert!(next.states[&unchanged].ptr_eq(&previous.facts.states[&unchanged]));
    assert!(Arc::ptr_eq(
        &next.threads[&unchanged][0].items,
        &previous.facts.threads[&unchanged][0].items
    ));
    assert_eq!(previous.facts.states[&changed].materialize(), old_state);
    assert_eq!(
        next.states.keys().collect::<Vec<_>>(),
        full.states.keys().collect::<Vec<_>>()
    );
    for (owner, state) in &next.states {
        assert_eq!(
            state.materialize(),
            full.states[owner].materialize(),
            "{owner}"
        );
    }
    for (owner, agent) in &fixture.agents {
        let request = FactsRequest {
            entity_id: owner.clone(),
            state: true,
            thread: true,
            terminals: true,
            thread_after: vec![(agent.clone(), 0)],
            ..Default::default()
        };
        assert_eq!(next.fact(&request), full.fact(&request), "{owner}");
    }
}

#[test]
fn changing_one_conversation_serializes_only_its_bounded_tail() {
    let mut fixture = Fixture::new(16, 32);
    let before = fixture.thread(0).last_sequence();
    fixture
        .thread_mut(0)
        .post_agent("one changed conversation", None, "2026-10-19T00:01:00Z");
    let count = fixture.publish_counted();
    eprintln!("one changed conversation serialized {count} tail items");
    assert!(
        count > 0,
        "changed local items must exercise the serializer counter"
    );
    assert!(
        count <= THREAD_PUSH_MAX_ITEMS,
        "one changed conversation serialized {count} items"
    );
    let tip = fixture.tip(0, before);
    assert_eq!(tip.since_sequence, Some(before));
    assert_eq!(tip.items.len(), 1);
    assert_eq!(tip.items[0]["data"]["body"], "one changed conversation");
}

#[test]
fn same_publication_sequence_removal_invalidates_the_cached_tail() {
    let mut fixture = Fixture::new(1, 32);
    let publication = fixture.thread(0).publication_sequence();
    let removed = fixture.thread_mut(0).items.pop().unwrap().sequence();
    assert_eq!(fixture.thread(0).publication_sequence(), publication);
    let count = fixture.publish_counted();
    assert!(count > 0 && count <= THREAD_PUSH_MAX_ITEMS);
    let tip = fixture.tip(0, 0);
    assert_eq!(
        tip.items,
        fixture
            .thread(0)
            .push_items_after(0, THREAD_PUSH_MAX_ITEMS)
            .unwrap()
    );
    assert!(tip
        .items
        .iter()
        .all(|row| row["data"]["sequence"] != removed));
}

fn historical_receipt() -> (Fixture, crate::store::CommittedThreadItems, u64) {
    let mut fixture = Fixture::new(1, THREAD_PUSH_MAX_ITEMS * 3);
    let mut complete = fixture.thread(0).clone();
    let before = complete.last_sequence();
    let tail = complete.items[complete.items.len() - 8..].to_vec();
    fixture
        .thread_mut(0)
        .adopt_stored_tail(tail, before - 8, before);
    fixture.app.publish_all_snapshot_projection();
    complete.set_legacy_delivery_status(1, 1, crate::thread::MessageDeliveryStatus::Seen);
    let delta = crate::store::CommittedThreadItems {
        conversation_id: complete.agent.id.clone(),
        thread_id: complete.id.clone(),
        generation_revision: complete.generation_revision,
        sequence: complete.last_sequence(),
        items: vec![complete.items[0].clone()],
    };
    fixture.app.apply_committed_thread_items(&delta);
    fixture.app.publish_all_snapshot_projection();
    (fixture, delta, before)
}

#[test]
fn reused_tail_retains_external_receipts_and_the_stored_history_floor() {
    let (fixture, delta, before) = historical_receipt();
    assert_eq!(fixture.publish_counted(), 0);
    let tip = fixture.tip(0, before);
    assert_eq!(tip.last_sequence, delta.sequence);
    assert_eq!(tip.items, vec![json!(delta.items[0])]);
    let gap = fixture.tip(0, 0);
    assert!(gap.items.is_empty());
    assert_eq!(gap.since_sequence, None);
}

#[test]
fn reset_tail_cannot_retain_an_older_external_receipt() {
    let (mut fixture, delta, _) = historical_receipt();
    let mut replacement = Thread::for_agent(&fixture.agents[0].1);
    replacement.generation_revision = 1;
    let replacement_id = replacement.id.clone();
    *fixture.thread_mut(0) = replacement;
    fixture.app.publish_all_snapshot_projection();
    fixture.app.apply_committed_thread_items(&delta);
    fixture.app.publish_all_snapshot_projection();
    let tip = fixture.tip(0, 0);
    assert_eq!(tip.thread_id.as_deref(), Some(replacement_id.as_str()));
    assert_eq!(tip.thread_generation_revision, Some(1));
    assert_eq!(tip.last_sequence, 0);
    assert!(tip.items.is_empty());
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct EntityMapWork {
    registry: usize,
    entities: usize,
    checkout_states: usize,
}

thread_local! {
    static ENTITY_MAP_WORK: Cell<EntityMapWork> = const { Cell::new(EntityMapWork {
        registry: 0,
        entities: 0,
        checkout_states: 0,
    }) };
}

fn count_entity_map_work(work: impl FnOnce()) -> EntityMapWork {
    let previous = ENTITY_MAP_WORK.replace(EntityMapWork::default());
    work();
    ENTITY_MAP_WORK.replace(previous)
}

fn record_entity_map_work(record: impl FnOnce(&mut EntityMapWork)) {
    let mut work = ENTITY_MAP_WORK.get();
    record(&mut work);
    ENTITY_MAP_WORK.set(work);
}

pub(super) fn record_registry_visit() {
    record_entity_map_work(|work| work.registry += 1);
}

pub(super) fn record_entity_visit() {
    record_entity_map_work(|work| work.entities += 1);
}

pub(super) fn record_checkout_state_visit() {
    record_entity_map_work(|work| work.checkout_states += 1);
}

fn warm_entity_maps(fixture: &mut Fixture) {
    for (owner, _) in &fixture.agents {
        let attention = fixture.app.board.attention_mut();
        attention.record_created_if_absent(owner, "2026-10-19T00:00:00Z".into());
        attention.seed_anchor(owner, "2026-10-19T00:00:00Z");
    }
    let work = count_entity_map_work(|| fixture.app.publish_all_snapshot_projection());
    assert!(work.registry >= fixture.agents.len(), "{work:?}");
    assert!(work.entities >= fixture.agents.len(), "{work:?}");
}

#[test]
fn compatible_owner_and_periodic_publications_reuse_entity_maps() {
    for owners in [16, 64] {
        let mut fixture = Fixture::new(owners, 1);
        warm_entity_maps(&mut fixture);
        let previous = fixture.app.read_view.load();
        let work = count_entity_map_work(|| {
            fixture
                .app
                .publish_owner_snapshot_projection(&fixture.agents[0].0);
        });
        assert_eq!(
            work,
            EntityMapWork::default(),
            "{owners} owners: publishing a stable layout revisited entity map inputs"
        );
        let work = count_entity_map_work(|| {
            let periodic = {
                let _ownership = fixture.app.begin_snapshot_ownership();
                fixture.app.capture_periodic_projection().unwrap()
            };
            fixture
                .app
                .publish_prepared_snapshot_projection(periodic.assemble());
        });
        assert_eq!(
            work,
            EntityMapWork::default(),
            "{owners} owners: upkeep revisited stable entity map inputs"
        );
        let accepted = fixture.app.read_view.load();
        assert_eq!(previous.facts.entities.len(), accepted.facts.entities.len());
        for (id, identity) in &previous.facts.entities {
            assert!(Arc::ptr_eq(identity, &accepted.facts.entities[id]), "{id}");
            assert!(accepted
                .facts
                .same_observation_generation(id, &previous.facts.observation_generation(id),));
        }
    }
}

#[test]
fn unrelated_entity_projection_keeps_a_separately_invalidated_observation_generation() {
    let mut fixture = Fixture::new(4, 1);
    warm_entity_maps(&mut fixture);
    let watcher = &fixture.agents[1].0;
    let previous = fixture.app.read_view.load();
    let previous_generation = previous.facts.observation_generation(watcher);
    fixture.app.read_view.publish_current(|current, version| {
        let mut facts = (*current.facts).clone();
        facts.invalidate_observations(std::slice::from_ref(watcher));
        Some(crate::app::read_view::SnapshotDelta::new(version).set_facts(Arc::new(facts)))
    });
    let invalidated = fixture.app.read_view.load();
    let current_generation = invalidated.facts.observation_generation(watcher);
    assert!(!Arc::ptr_eq(&previous_generation, &current_generation));

    fixture
        .app
        .publish_owner_snapshot_projection(&fixture.agents[0].0);
    let next = fixture.app.read_view.load();
    assert!(next
        .facts
        .same_observation_generation(watcher, &current_generation));
    assert!(Arc::ptr_eq(
        &previous.facts.entities[watcher],
        &next.facts.entities[watcher]
    ));
    assert!(next
        .facts
        .same_subject(watcher, &previous.facts.subjects[watcher]));
}

#[test]
fn incompatible_entity_layout_retires_removed_ids_and_replaces_moved_identities() {
    let mut fixture = Fixture::new(4, 1);
    warm_entity_maps(&mut fixture);
    let previous = fixture.app.read_view.load();
    let moving = &fixture.agents[0].0;
    let unrelated = &fixture.agents[1].0;
    let removed = &fixture.agents[2].0;
    let new_root = fixture.root.path().join("new-checkout");
    std::fs::create_dir(&new_root).unwrap();
    let workspace = "added-workspace";
    fixture.app.workspaces.adopt_root(
        &fixture.project,
        workspace.into(),
        workspace.into(),
        new_root.clone(),
        "source-1".into(),
        false,
    );
    fixture.app.runs.get_mut(moving).unwrap().worktree.path = new_root.clone();
    fixture.app.runs.remove(removed).unwrap();
    // Startup can register the same ID as a workspace as well as a run.
    fixture.app.workspaces.forget_memory(removed);
    let work = count_entity_map_work(|| fixture.app.publish_owner_snapshot_projection(moving));
    assert!(work.registry > 0 && work.entities > 0, "{work:?}");

    let accepted = fixture.app.read_view.load();
    let full = fixture
        .app
        .push_facts_shared_snapshot(accepted.facts.lists.clone());
    assert_eq!(
        accepted.facts.entities.keys().collect::<Vec<_>>(),
        full.entities.keys().collect::<Vec<_>>()
    );
    assert_eq!(accepted.facts.subjects[moving].root, new_root);
    assert!(!Arc::ptr_eq(
        &previous.facts.entities[moving],
        &accepted.facts.entities[moving]
    ));
    assert!(!accepted
        .facts
        .same_observation_generation(moving, &previous.facts.observation_generation(moving)));
    assert!(accepted.facts.entities.contains_key(workspace));
    assert!(!previous.facts.entities.contains_key(workspace));
    assert!(!accepted.facts.entities.contains_key(removed));
    assert!(!accepted.facts.observation_generations.contains_key(removed));
    assert!(previous.facts.entities.contains_key(removed));
    assert!(Arc::ptr_eq(
        &previous.facts.entities[unrelated],
        &accepted.facts.entities[unrelated]
    ));
}
