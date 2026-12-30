use super::*;
use crate::agent::derived_agent_id;
use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};

const MODEL: &str = "claude-opus-5";

fn choose_model(handler: &FrameHandler) -> Value {
    call(
        handler,
        "agent.choose",
        json!({
            "entity_id": A,
            "agent_id": derived_agent_id(A),
            "model": MODEL,
            "expected_choice_revision": 0,
        }),
    )
}

fn published_choice(handler: &FrameHandler) -> (Value, Value) {
    let answer = call(handler, "agent.list", json!({ "entity_id": A }));
    assert_eq!(answer["ok"], true, "{answer}");
    let agent = &answer["result"]["agents"][0];
    (agent["choice_revision"].clone(), agent["model"].clone())
}

#[test]
fn agent_choose_leaves_other_owners_free_during_its_save() {
    let fixture = Fixture::new();
    let reader = AppState::handler(Arc::clone(&fixture.state));
    let writer = reader.clone();
    let before = published_choice(&reader);
    let blocked = during_save(
        move || {
            let chosen = choose_model(&writer);
            assert_eq!(chosen["ok"], true, "{chosen}");
            assert_eq!(chosen["result"]["choice_revision"], 1);
        },
        fixture.activity(1, "independent activity"),
        || assert_eq!(published_choice(&reader), before),
    );
    assert!(
        !blocked,
        "an unrelated agent waited for the model choice save"
    );
    assert_eq!(published_choice(&reader), (json!(1), json!(MODEL)));
    assert!(fixture.durable(A).contains(MODEL));
}

#[test]
fn agent_choose_leaves_state_and_reads_available_behind_an_occupied_writer() {
    let fixture = Fixture::new();
    let reader = AppState::handler(Arc::clone(&fixture.state));
    let writer = reader.clone();
    let before = published_choice(&reader);
    let store = fixture.state.store().unwrap().clone();
    let held_writer = store.writer_for_test();
    let (saving, at_save) = mpsc::channel();
    let choice = std::thread::spawn(move || {
        save_probe::on_next_save(move || saving.send(()).unwrap());
        choose_model(&writer)
    });
    at_save
        .recv_timeout(WATCHDOG)
        .expect("choice reached its save");

    let discovery = ScopeSet::builder()
        .shared(&OwnerChain::default(), ScopeLevel::Device)
        .build();
    let app_available = fixture
        .state
        .try_scoped("choice.writer.test", discovery)
        .is_ok();
    let during = published_choice(&reader);

    drop(held_writer);
    let chosen = choice.join().unwrap();
    assert!(
        app_available,
        "the model choice held app state while waiting on SQLite"
    );
    assert_eq!(during, before);
    assert_eq!(chosen["ok"], true, "{chosen}");
    assert_eq!(published_choice(&reader), (json!(1), json!(MODEL)));
}

#[test]
fn agent_choose_keeps_the_previous_choice_when_persistence_fails() {
    let fixture = Fixture::new();
    let handler = AppState::handler(Arc::clone(&fixture.state));
    let before = published_choice(&handler);
    let durable = fixture.durable(A);
    fixture.state.store().unwrap().fail_next_write();

    let refused = choose_model(&handler);
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(published_choice(&handler), before);
    assert_eq!(fixture.durable(A), durable);

    let retry = choose_model(&handler);
    assert_eq!(retry["ok"], true, "{retry}");
    let stale = choose_model(&handler);
    assert_eq!(stale["ok"], false, "{stale}");
    assert_eq!(stale["error_code"], "conflict", "{stale}");
    assert_eq!(published_choice(&handler), (json!(1), json!(MODEL)));
}
