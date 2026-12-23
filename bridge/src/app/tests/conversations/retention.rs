use super::*;
use crate::store::{RetentionBatch, RetentionPolicy, RESIDENT_CONVERSATION_TAIL};

const MESSAGE_AT: &str = "2026-12-01T12:00:00Z";
const PRUNE_AT: &str = "2026-12-14T12:00:00Z";

#[test]
fn retention_publication_trims_push_tips_and_rejects_an_old_generation() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let mut record = fake_run_record("retention-push");
    let agent = &mut record.agents[0];
    agent
        .thread
        .post_agent_offering("old", Vec::new(), "2026-10-01T00:00:00Z", false);
    agent
        .thread
        .post_agent_offering("kept", Vec::new(), "2026-10-24T00:00:00Z", false);
    let conversation_id = agent.id.clone();
    let floor = agent.thread.items.last().unwrap().sequence();
    let high = agent.thread.last_sequence();
    let mut boundary = crate::store::RetentionBoundary {
        thread_id: agent.thread.id.clone(),
        history_start_sequence: floor,
        high_watermark: high,
    };
    state.runs.insert(
        record.id.clone(),
        crate::orchestrator::ActiveRun::reattach(&record, ".build/plan.md".into()),
    );
    state.initialize_snapshot_projection();
    state.publish_retention_boundary(&conversation_id, boundary.clone(), 1);
    let tips = state.thread_tips(&record.id, &[(conversation_id.clone(), 0)]);
    assert_eq!(tips[0].history_start_sequence, Some(floor));
    assert!(tips[0]
        .items
        .iter()
        .all(|item| item["data"]["sequence"].as_u64().unwrap() >= floor));
    assert_eq!(tips[0].last_sequence, high);
    boundary.thread_id = "old-generation".into();
    boundary.history_start_sequence = high + 100;
    state.publish_retention_boundary(&conversation_id, boundary, 100);
    assert_eq!(
        state.thread_tips(&record.id, &[])[0].history_start_sequence,
        Some(floor)
    );
}

fn retention_policy(keep: usize) -> RetentionPolicy {
    RetentionPolicy {
        min_messages: keep,
        max_messages: keep,
        max_age_days: 7,
    }
}

fn append_messages(
    state: &mut AppState,
    owner: &str,
    conversation: &str,
    count: usize,
) -> Result<(), String> {
    state.edit_agent_conversation(owner, conversation, |thread, _| {
        for _ in 0..count {
            thread.post_agent("message", None, MESSAGE_AT);
        }
        Ok(())
    })
}

fn publish_batch(state: &mut AppState, batch: RetentionBatch) {
    state.publish_retention_boundary(
        &batch.conversation_id,
        batch.boundary.unwrap(),
        batch.items_deleted,
    );
}

#[derive(Debug, PartialEq, Eq)]
struct RetentionState {
    live_floor: Option<u64>,
    live_total: u64,
    pushed_floor: Option<u64>,
    published_total: u64,
    committed_floor: Option<u64>,
    committed_sequences: Vec<u64>,
}

fn retention_state(state: &AppState, owner: &str, conversation: &str) -> RetentionState {
    let thread = state.agent_conversation(owner, Some(conversation)).unwrap();
    let store = state.require_store().unwrap();
    let view = state.read_view.load();
    let history = view.history(conversation).unwrap();
    let published = history.render(&json!({"thread_after_sequence": 0}));
    RetentionState {
        live_floor: thread.history_start_sequence,
        live_total: thread.total_item_count(),
        pushed_floor: state.thread_tips(owner, &[])[0].history_start_sequence,
        published_total: published["thread_total"].as_u64().unwrap(),
        committed_floor: store
            .thread_retention_boundary(conversation)
            .unwrap()
            .map(|boundary| boundary.history_start_sequence),
        committed_sequences: store
            .thread_items(conversation)
            .unwrap()
            .iter()
            .map(crate::thread::ThreadItem::sequence)
            .collect(),
    }
}

fn retained(floor: Option<u64>, last: u64) -> RetentionState {
    let first = floor.unwrap_or(1);
    RetentionState {
        live_floor: floor,
        live_total: last - first + 1,
        pushed_floor: floor,
        published_total: last - first + 1,
        committed_floor: floor,
        committed_sequences: (first..=last).collect(),
    }
}

fn fail_message_save(state: &mut AppState, owner: &str, conversation: &str) {
    state.require_store().unwrap().fail_next_write();
    assert!(append_messages(state, owner, conversation, 1).is_err());
}

#[test]
fn plan_retention_survives_failed_save_and_successful_retry() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let owner = file_legacy_task(&mut state, "pruned plan");
    let conversation = primary_agent_id(&state, &owner);
    // Filing the plan posts its goal as an unread message. Acknowledge it so
    // the retention policy can prune it along with the next oldest message.
    state
        .edit_agent_conversation(&owner, &conversation, |thread, _| {
            assert_eq!(thread.read_unread(MESSAGE_AT).len(), 1);
            Ok(())
        })
        .unwrap();
    append_messages(&mut state, &owner, &conversation, 5).unwrap();
    let batch = state
        .require_store()
        .unwrap()
        .prune_conversation_batch(&conversation, retention_policy(4), PRUNE_AT)
        .unwrap();
    assert_eq!(batch.items_deleted, 2);
    publish_batch(&mut state, batch);
    let pruned = retention_state(&state, &owner, &conversation);

    fail_message_save(&mut state, &owner, &conversation);
    let restored = retention_state(&state, &owner, &conversation);
    append_messages(&mut state, &owner, &conversation, 1).unwrap();
    let retried = retention_state(&state, &owner, &conversation);

    assert_eq!(
        [pruned, restored, retried],
        [
            retained(Some(4), 7),
            retained(Some(4), 7),
            retained(Some(4), 8)
        ],
        "history after prune, failed save, and successful retry",
    );
}

#[test]
fn run_retention_keeps_intervening_rows_after_two_prunes_and_a_failed_save() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let owner = adopted_run(&mut state, &repo, dir.path(), "pruned-run");
    let conversation = primary_agent_id(&state, &owner);
    let initial = RESIDENT_CONVERSATION_TAIL + 6;
    let last = initial as u64;
    append_messages(&mut state, &owner, &conversation, initial).unwrap();
    let store = state.require_store().unwrap().clone();
    let first = store
        .prune_conversation_batch(&conversation, retention_policy(initial - 2), PRUNE_AT)
        .unwrap();
    assert_eq!(first.items_deleted, 2);
    publish_batch(&mut state, first);
    assert_eq!(
        retention_state(&state, &owner, &conversation),
        retained(Some(3), last)
    );

    let second = store
        .prune_conversation_batch(&conversation, retention_policy(initial - 4), PRUNE_AT)
        .unwrap();
    assert_eq!(second.items_deleted, 2);
    // The store can accept new rows while publication of a committed batch
    // waits for the owner. Applying the floor must keep those newer rows.
    append_messages(&mut state, &owner, &conversation, 1).unwrap();
    publish_batch(&mut state, second);
    let pruned = retention_state(&state, &owner, &conversation);

    fail_message_save(&mut state, &owner, &conversation);
    let restored = retention_state(&state, &owner, &conversation);
    append_messages(&mut state, &owner, &conversation, 1).unwrap();
    let retried = retention_state(&state, &owner, &conversation);
    assert_eq!(
        [pruned, restored, retried],
        [
            retained(Some(5), last + 1),
            retained(Some(5), last + 1),
            retained(Some(5), last + 2),
        ],
        "history after the second prune, failed save, and successful retry",
    );
}

#[test]
fn retention_publication_leaves_a_saved_thread_of_a_different_generation_alone() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let owner = adopted_run(&mut state, &repo, dir.path(), "retention-other-thread");
    let conversation = primary_agent_id(&state, &owner);
    append_messages(&mut state, &owner, &conversation, 6).unwrap();
    let store = state.require_store().unwrap().clone();
    let mut saved = store
        .load_all_runs()
        .unwrap()
        .into_iter()
        .find(|record| record.id == owner)
        .unwrap();
    let agent = saved
        .agents
        .iter_mut()
        .find(|agent| agent.id == conversation)
        .unwrap();
    let mut other_thread = agent.thread.clone();
    other_thread.id = "different-thread-generation".into();
    agent.thread = other_thread.clone();
    state.committed_entities.remember_run(saved);

    let batch = store
        .prune_conversation_batch(&conversation, retention_policy(4), PRUNE_AT)
        .unwrap();
    assert_eq!(batch.items_deleted, 2);
    publish_batch(&mut state, batch);
    assert_eq!(
        retention_state(&state, &owner, &conversation),
        retained(Some(3), 6)
    );

    fail_message_save(&mut state, &owner, &conversation);
    let restored = state
        .agent_conversation(&owner, Some(&conversation))
        .unwrap();
    assert_eq!(restored, &other_thread);
}

#[test]
fn rolled_back_prune_does_not_advance_the_restored_floor() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let owner = adopted_run(&mut state, &repo, dir.path(), "retention-rollback");
    let conversation = primary_agent_id(&state, &owner);
    append_messages(&mut state, &owner, &conversation, 6).unwrap();
    let store = state.require_store().unwrap().clone();
    store
        .writer_for_test()
        .execute_batch(
            "CREATE TEMP TRIGGER refuse_retention_floor BEFORE INSERT ON conversation_retention
             BEGIN SELECT RAISE(ABORT, 'injected failure after retention delete'); END;",
        )
        .unwrap();
    let error = store
        .prune_conversation_batch(&conversation, retention_policy(4), PRUNE_AT)
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("injected failure after retention delete"));
    assert_eq!(
        retention_state(&state, &owner, &conversation),
        retained(None, 6)
    );

    fail_message_save(&mut state, &owner, &conversation);
    assert_eq!(
        retention_state(&state, &owner, &conversation),
        retained(None, 6)
    );
    append_messages(&mut state, &owner, &conversation, 1).unwrap();
    assert_eq!(
        retention_state(&state, &owner, &conversation),
        retained(None, 7)
    );
}
