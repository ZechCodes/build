//! EdgeIn hands requests on to Dory, through a whole voice session (#1974).

use std::time::Duration;

use serde_json::{json, Value};
use tokio::time::{advance, pause, resume, timeout};
use tokio_tungstenite::{tungstenite::protocol::Role, WebSocketStream};

use super::{
    config::Trial,
    dory::tests::{Asked, StandIn},
    edgeinstant::tests::{
        add_synthetic_call, finish_synthetic_reply, send, send_synthetic_call,
        synthetic_provider_with_screen,
    },
    end_turn_tests::{fixture, Session},
    *,
};

const DEADLINE: Duration = Duration::from_secs(5);

async fn open() -> (Session, StandIn) {
    let dory = StandIn::start().await;
    let tools: ToolDefinitions = serde_json::from_value(fixture()["definitions"].clone()).unwrap();
    let offered = handoff::offer(&tools).unwrap();
    let (port, model) = synthetic_provider_with_screen(&offered).await;
    let trial = Trial {
        screen: true,
        dory: Some(dory.config()),
    };
    let service = VoiceService::for_trial(port, trial);
    (Session::serve(service, tools, model).await, dory)
}

async fn hand_on(session: &mut Session, turn: u64, request: &str) {
    let request = json!({"request":request});
    send_synthetic_call(&mut session.model, turn, "do_in_build", &request).await;
}

/// Dory looks for tasks, and the page gets the call.
async fn find_tasks(session: &mut Session, asked: Asked) -> Value {
    asked.call(&[("find_tasks", json!({"query":"x"}))]).await;
    let call = session.heard().await;
    assert_eq!(call["name"], "find_tasks");
    call
}

fn show(name: &str) -> Value {
    json!({"kind":"build.screen", "screen":{"project":{"name":name, "device":"The Beast"}}})
}

fn last(asked: &Asked) -> &Value {
    asked.body["messages"].as_array().unwrap().last().unwrap()
}

async fn answer_to_model(session: &mut Session) -> Value {
    let told = session.told().await;
    assert_eq!(told["item"]["type"], "function_call_output");
    serde_json::from_str(told["item"]["output"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn dory_answers_with_what_the_page_tells_it() {
    timeout(DEADLINE, async {
        let (mut session, dory) = open().await;
        hand_on(&mut session, 1, "What is left?").await;
        let asked = dory.asked().await;
        let functions = asked.body["tools"].as_array().unwrap();
        assert_eq!(functions.len(), 1);
        assert_eq!(functions[0]["function"]["name"], "find_tasks");
        assert_eq!(last(&asked)["content"], "What is left?");

        let call = find_tasks(&mut session, asked).await;
        assert_eq!(call["call_id"], "dory_1");
        assert_eq!(call["arguments"], json!({"query":"x"}));
        assert!(call.get("unprompted").is_none());
        session.answer("dory_1").await;
        let asked = dory.asked().await;
        assert_eq!(
            last(&asked),
            &json!({"role":"tool", "tool_call_id":"dory_1", "content":"{}"})
        );
        asked.say("Two tasks.").await;
        assert_eq!(answer_to_model(&mut session).await["answer"], "Two tasks.");

        // The next request can refer to this one.
        hand_on(&mut session, 2, "And on Goblin?").await;
        let asked = dory.asked().await;
        let said = asked.body["messages"].as_array().unwrap();
        assert_eq!(said[1]["content"], "What is left?");
        assert_eq!(said[4]["content"], "Two tasks.");
        assert_eq!(said[5]["content"], "And on Goblin?");
        drop(asked);
        session.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn both_models_read_the_screen_the_user_spoke_in_front_of() {
    timeout(DEADLINE, async {
        let (mut session, dory) = open().await;
        session.send(show("Relay")).await;
        let first = session.told().await;
        assert_eq!(first["type"], "edgeinstant.screen.update");
        assert_eq!(first["id"], 1);
        // It changes after the model has taken the first for its reply.
        session.send(show("Harbor Site")).await;
        assert_eq!(session.told().await["id"], 2);

        send(
            &mut session.model,
            json!({"type":"response.output_item.added", "turn":1, "response_id":"resp_1",
                "output_index":0, "screen_id":1,
                "item":{"type":"message", "role":"assistant", "id":"item_1"}}),
        )
        .await;
        let request = json!({"request":"What is left here?"});
        add_synthetic_call(
            &mut session.model,
            (1, 1),
            "call_1",
            "do_in_build",
            &request,
        )
        .await;
        finish_synthetic_reply(&mut session.model, 1).await;
        let asked = dory.asked().await;
        let said = format!("{}\n\nWhat is left here?", first["text"].as_str().unwrap());
        assert_eq!(last(&asked)["content"], said);
        assert!(said.contains("Relay"));
        drop(asked);

        session
            .send(json!({"kind":"build.screen", "screen":null}))
            .await;
        // Dory's failure is answered first or second, so look for the screen.
        let (one, other) = (session.told().await, session.told().await);
        let update = if one["id"] == 3 { one } else { other };
        assert_eq!(
            update,
            json!({"type":"edgeinstant.screen.update", "id":3, "text":null})
        );
        session.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn after_an_update_every_step_says_that_nobody_asked() {
    timeout(DEADLINE, async {
        let (mut session, dory) = open().await;
        session.say("Task 12 is done.").await;
        session.told().await;
        assert_eq!(session.told().await["type"], "response.create");
        hand_on(&mut session, 1, "File a task").await;
        for id in ["dory_1", "dory_2"] {
            let asked = dory.asked().await;
            let request = asked.body["messages"][1]["content"].as_str().unwrap();
            assert!(request.starts_with("The user did not ask for this."));
            let call = find_tasks(&mut session, asked).await;
            assert_eq!(
                (&call["call_id"], &call["unprompted"]),
                (&json!(id), &json!(true))
            );
            session.answer(id).await;
        }
        session.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn an_interruption_stops_dory_and_its_calls() {
    timeout(DEADLINE, async {
        let (mut session, dory) = open().await;
        let cancelled = |turn: u64| {
            json!({"type":"edgeinstant.function_calls.cancelled", "turn":turn,
                "response_id":format!("resp_{turn}"), "call_ids":[format!("call_{turn}")]})
        };
        hand_on(&mut session, 1, "File a task").await;
        let asked = dory.asked().await;
        send(&mut session.model, cancelled(1)).await;
        asked.dropped().await;

        hand_on(&mut session, 2, "File a task").await;
        let asked = dory.asked().await;
        find_tasks(&mut session, asked).await;
        send(&mut session.model, cancelled(2)).await;
        let retired = session.heard().await;
        assert_eq!(retired["kind"], "build.call_retired");
        assert_eq!(retired["call_id"], "dory_1");

        // An answer that crossed with it goes nowhere. The next request is new.
        session.answer("dory_1").await;
        hand_on(&mut session, 3, "Never mind, what is left?").await;
        let asked = dory.asked().await;
        assert_eq!(last(&asked)["content"], "Never mind, what is left?");
        asked.say("Nothing.").await;
        assert_eq!(answer_to_model(&mut session).await["answer"], "Nothing.");
        session.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn the_page_can_hold_or_end_the_turn_dory_works_for() {
    timeout(DEADLINE, async {
        let (mut session, dory) = open().await;
        hand_on(&mut session, 1, "File ten tasks").await;
        let asked = dory.asked().await;
        find_tasks(&mut session, asked).await;
        session.end_turn("dory_1").await;
        assert_eq!(session.heard().await["call_id"], "dory_1");
        assert_eq!(session.told().await["type"], "conversation.item.truncate");

        hand_on(&mut session, 2, "What is left?").await;
        let asked = dory.asked().await;
        session
            .send(json!({"kind":"build.hold", "held":true, "turn":0, "samples":0, "generation":1}))
            .await;
        asked.dropped().await;
        assert_eq!(session.told().await["type"], "response.cancel");
        session.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn a_failure_part_way_says_what_was_done() {
    timeout(DEADLINE, async {
        let (mut session, dory) = open().await;
        hand_on(&mut session, 1, "What is left?").await;
        let asked = dory.asked().await;
        find_tasks(&mut session, asked).await;
        session.answer("dory_1").await;
        dory.asked().await.fail().await;
        assert_eq!(
            answer_to_model(&mut session).await,
            json!({"unfinished":"failed", "calls":[{"function":"find_tasks", "outcome":"answered"}]})
        );
        session.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn the_page_drops_a_call_before_the_model_says_it_did_not_finish() {
    let dory = StandIn::start().await;
    let tools: ToolDefinitions = serde_json::from_value(fixture()["definitions"].clone()).unwrap();
    let offered = handoff::offer(&tools).unwrap();
    let (port, model) = synthetic_provider_with_screen(&offered).await;
    let endpoint = endpoint::Endpoint::Port(port);
    let (mut input, output) = edgeinstant::connect(&endpoint, offered, Briefing::default())
        .await
        .unwrap();
    let mut model = model.await.unwrap();
    let (bridge, page) = tokio::io::duplex(32 * 1024);
    let mut bridge = WebSocketStream::from_raw_socket(bridge, Role::Server, None).await;
    let mut page = WebSocketStream::from_raw_socket(page, Role::Client, None).await;
    let mut peer = Peer {
        socket: &mut bridge,
        wire: Wire::new(Uuid::new_v4()),
        is_live: || true,
        takes_notices: true,
    };
    let handoffs = Handoffs::new(Dory::new(dory.config()).unwrap(), tools);
    let mut flow = Flow::new(Some(handoffs), None);
    let call = ToolCall {
        turn: 1,
        response_id: "resp_1".into(),
        call_id: "call_1".into(),
        name: "do_in_build".into(),
        arguments: serde_json::from_value(json!({"request":"File a task"})).unwrap(),
        unprompted: false,
    };
    flow.tool(&mut peer, &mut input, &output, call)
        .await
        .unwrap();
    let wanted = Reply {
        text: String::new(),
        calls: vec![dory::Wanted {
            name: "find_tasks".into(),
            arguments: "{}".into(),
        }],
    };
    flow.dory(&mut peer, &mut input, Ok(wanted)).await.unwrap();

    pause();
    advance(Duration::from_secs(290)).await;
    flow.expire_handoffs(&mut peer, &mut input).await.unwrap();
    resume();
    page.next().await.unwrap().unwrap();
    let retired = page.next().await.unwrap().unwrap().into_data();
    let retired: Value = serde_json::from_slice(&retired).unwrap();
    assert_eq!(
        (&retired["call_id"], &retired["reason"]),
        (&json!("dory_1"), &json!("expired"))
    );
    let told = model.next().await.unwrap().unwrap();
    let told: Value = serde_json::from_str(told.to_text().unwrap()).unwrap();
    assert_eq!(told["item"]["call_id"], "call_1");
    assert!(told["item"]["output"]
        .as_str()
        .unwrap()
        .contains("out_of_time"));

    // The user approves on screen just too late.
    let late = ToolResult::new("dory_1".into(), "{}".into());
    flow.tool_result(&mut peer, &mut input, late).await.unwrap();
    assert!(flow.calls.next_deadline().is_none());
}

#[tokio::test]
async fn a_page_that_was_not_offered_it_cannot_send_the_screen() {
    timeout(DEADLINE, async {
        let mut session = Session::connect(json!([])).await;
        session.send(show("Relay")).await;
        assert_eq!(session.heard().await["code"], "protocol");
        session.close().await;
    })
    .await
    .unwrap();
}

#[test]
fn only_a_trial_offers_to_take_the_screen() {
    for screen in [true, false] {
        let service = VoiceService::for_trial(1024, Trial { screen, dory: None });
        let mut greeting = json!({"capabilities":[]});
        service.advertise(&mut greeting);
        let offered = greeting["capabilities"].as_array().unwrap();
        assert_eq!(offered.contains(&json!("voice.screen.v1")), screen);
    }
}
