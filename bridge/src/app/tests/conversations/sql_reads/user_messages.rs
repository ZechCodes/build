//! `thread.user_messages` in both lanes: the SQL snapshot and the app.

use super::super::reset::reset_params;
use super::*;
use crate::thread::user_message_cases::shared_conversation;

const METHOD: &str = "thread.user_messages";

/// The shared cases as a stored run's conversation, and the sequences listed.
fn shared_run(state: &mut AppState, owner: &str) -> (PersistedRun, Vec<u64>) {
    let mut record = fake_run_record(owner);
    let (shared, listed) = shared_conversation();
    let thread = &mut record.agents[0].thread;
    let last = shared.last_sequence();
    thread.adopt_stored_tail(shared.items, 0, last);
    state.store.as_ref().unwrap().save_run(&record).unwrap();
    state.runs.insert(
        owner.into(),
        crate::orchestrator::ActiveRun::reattach(&record, ".build/plan.md".into()),
    );
    (record, listed)
}

async fn stored(state: &AppState, params: &Value) -> Result<Value, String> {
    let context = state.thread_read_context();
    let mut reader = state.store.as_ref().unwrap().read_pool().acquire().await;
    reader
        .read(|tx| context.read(Some(tx), METHOD, params))
        .unwrap()
}

fn sequences(answer: &Value) -> Vec<u64> {
    answer["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["sequence"].as_u64().unwrap())
        .collect()
}

#[tokio::test]
async fn both_lanes_list_the_same_messages_and_continue_from_the_end() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (record, listed) = shared_run(&mut state, "run-marks");
    let last = record.agents[0].thread.last_sequence();
    for extra in [
        json!({}),
        json!({"limit": 1}),
        json!({"limit": 3, "after_sequence": 4}),
        json!({"after_sequence": last}),
        json!({"agent_id": "missing"}),
        json!({"thread_id": "stale"}),
        json!({"conversation_id": "stale"}),
    ] {
        let mut params = extra;
        params["entity_id"] = json!(record.id);
        assert_eq!(
            stored(&state, &params).await,
            state.thread_user_messages(&params),
            "{params}"
        );
    }
    let whole = stored(&state, &json!({"entity_id": record.id}))
        .await
        .unwrap();
    assert_eq!(sequences(&whole), listed);
    assert_eq!(whole["through_sequence"], last);
    assert_eq!(whole["has_more"], false);
    assert_eq!(whole["thread_id"], record.agents[0].thread.id);
    let nothing_new = json!({"entity_id": record.id, "after_sequence": last});
    let nothing_new = stored(&state, &nothing_new).await.unwrap();
    assert_eq!(sequences(&nothing_new), Vec::<u64>::new());
    assert_eq!(nothing_new["through_sequence"], last);
}

#[test]
fn a_store_free_bridge_answers_from_memory() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (record, listed) = shared_run(&mut state, "run-memory-marks");
    state.store = None;
    let params = json!({"entity_id": record.id});
    let answer = state.thread_read_context().read(None, METHOD, &params);
    assert_eq!(sequences(answer.as_ref().unwrap()), listed);
    assert_eq!(answer, state.thread_user_messages(&params));
}

#[tokio::test]
async fn a_reset_leaves_none_of_the_earlier_messages() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (record, _) = shared_run(&mut state, "run-reset-marks");
    let project_id = state.project_at(0).id.clone();
    state.projects.bind_entity(record.id.clone(), project_id);
    let earlier = record.agents[0].thread.id.clone();
    let params = reset_params(&state, &record.id);
    let reset = state.handle(req("conversation.reset", params));
    assert_eq!(reset["ok"], true, "{reset}");
    let answer = stored(&state, &json!({"entity_id": record.id}))
        .await
        .unwrap();
    assert_eq!(sequences(&answer), Vec::<u64>::new());
    assert_ne!(answer["thread_id"], json!(earlier));
}

#[tokio::test]
async fn pruned_messages_are_not_listed_even_before_their_rows_go() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let mut record = stored_read_run(&mut state, "run-pruned-marks", 4);
    record.agents[0].thread.set_legacy_delivery_status(
        1,
        6,
        crate::thread::MessageDeliveryStatus::Seen,
    );
    let store = state.store.as_ref().unwrap();
    store.save_run(&record).unwrap();
    let agent_id = &record.agents[0].id;
    let database = rusqlite::Connection::open(dir.path().join("store/build.db")).unwrap();
    let opening: String = database
        .query_row(
            "SELECT item FROM thread_items WHERE agent_id = ?1 AND sequence = 1",
            [agent_id],
            |row| row.get(0),
        )
        .unwrap();
    store
        .prune_conversation_batch(
            agent_id,
            crate::store::RetentionPolicy {
                min_messages: 1,
                max_messages: 1,
                max_age_days: 7,
            },
            "2026-10-20T00:00:00Z",
        )
        .unwrap();
    // A large prune deletes in batches, so a row can outlive its floor.
    database
        .execute(
            "INSERT INTO thread_items(agent_id, sequence, updated_sequence, message, item)
             VALUES (?1, 1, 1, 1, ?2)",
            [agent_id, &opening],
        )
        .unwrap();
    for after in [0, 1, 5] {
        let params = json!({"entity_id": record.id, "after_sequence": after});
        let answer = stored(&state, &params).await.unwrap();
        assert_eq!(answer["history_start_sequence"], 6, "{answer}");
        assert_eq!(sequences(&answer), [6], "{answer}");
    }
}
