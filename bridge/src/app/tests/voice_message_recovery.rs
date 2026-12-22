//! What happens to a recording between being accepted and being heard (#295):
//! the model changes, the task moves on, or the bridge stops.
//!
//! Turns are delivered by hand here, so each case chooses what happens between
//! accepting a message and handing it over.

use super::voice_messages::{
    codex, configured, heard, picture, recording, run_session, Conversation, LISTENER, TEXT_ONLY,
    VOICE,
};
use super::*;
use std::path::Path;

const OPERATION: &str = "voice-operation";

fn working() -> Conversation {
    Conversation::with(LISTENER, |_| {
        DictatedSession::reporting(AgentStatus::Working)
            .interruptible()
            .confirming_turns()
    })
}

/// A session that keeps what was stored at the moment of each handoff.
fn stopping_before_the_send(state_root: &Path) -> DictatedSession {
    let root = state_root.to_path_buf();
    confirming().before_each_send(move || keep_store(&root, "before-send"))
}

fn confirming() -> DictatedSession {
    DictatedSession::reporting(AgentStatus::Waiting).confirming_turns()
}

fn keep_store(root: &Path, name: &str) {
    copy_directory(&root.join("store"), &root.join(name));
}

fn copy_directory(from: &Path, to: &Path) {
    let _ = std::fs::remove_dir_all(to);
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_directory(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

impl Conversation {
    fn accept_post(&self, body: &str, files: &[(&str, Vec<u8>)], operation: Option<&str>) {
        let mut params = self.post_params(body, files);
        if let Some(operation) = operation {
            params["operation_id"] = json!(operation);
        }
        self.accept("thread.post", params);
    }

    /// A saved comment carrying a recording, its handoff still to come.
    fn accept_comment(&self, sound: &str) -> String {
        let task_id = self.held_task();
        self.deliver();
        self.accept(
            "tasks.comment",
            self.comment_params(&task_id, "", &[(VOICE, recording(sound))]),
        );
        task_id
    }

    fn deliver(&self) {
        deliver_pending_agent_turns(&self.state);
    }

    fn turns_naming_the_recording(&self) -> usize {
        let turns = self.log.turns();
        turns.iter().filter(|turn| turn.contains(VOICE)).count()
    }

    /// Build's comments on the task about its recording, in this state.
    fn build_says(&self, task_id: &str, state: &str) -> usize {
        self.comments(task_id)
            .iter()
            .filter(|comment| {
                comment["id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with(&format!("tc-recording-{state}-")))
            })
            .count()
    }

    fn comments(&self, task_id: &str) -> Vec<Value> {
        let task = self.ask("tasks.get", json!({ "task_id": task_id }));
        let mut found = Vec::new();
        collect_comments(&task, &mut found);
        found
    }

    fn user_comments(&self, task_id: &str) -> usize {
        self.comments(task_id)
            .iter()
            .filter(|comment| comment["author"]["kind"] == "user")
            .count()
    }

    fn confirm(&self, token: &str) {
        let instance = {
            let app = self.state.lock().unwrap();
            crate::thread::SessionInstance {
                id: "confirming-session".into(),
                entity_id: self.owner.clone(),
                agent_id: self.agent.clone(),
                conversation_id: app
                    .resolve_conversation_address(&self.owner, Some(&self.agent))
                    .unwrap()
                    .conversation_id,
                checkout: self.state_root.path().display().to_string(),
            }
        };
        assert!(
            crate::app::runtime::delivery::receipts::record_receipts_for_test(
                &self.state,
                instance,
                crate::harness::TurnReceiptSnapshot {
                    seen_operation_ids: vec![token.into()],
                    uncertain_operation_ids: Vec::new(),
                },
            )
        );
    }

    /// Stop the bridge and open it again, on what was stored now or on what
    /// was kept earlier.
    async fn restart(self, kept: Option<&str>) -> Self {
        let (dirs, ids) = self.stop().await;
        let root = dirs.1.path().to_path_buf();
        if let Some(kept) = kept {
            copy_directory(&root.join(kept), &root.join("store"));
        }
        let app = super::project_agent::rooted(&root)
            .with_config(root.join("config.json"))
            .unwrap()
            .with_task_store(root.join("store"))
            .unwrap();
        Self::around(configured(app), dirs, ids, confirming())
    }
}

fn collect_comments(value: &Value, found: &mut Vec<Value>) {
    match value {
        Value::Array(items) => items.iter().for_each(|item| collect_comments(item, found)),
        Value::Object(fields) => {
            if fields.contains_key("author") && fields.contains_key("body") {
                found.push(value.clone());
            }
            fields
                .values()
                .for_each(|field| collect_comments(field, found));
        }
        _ => {}
    }
}

#[tokio::test]
async fn a_model_changed_after_acceptance_leaves_the_turn_running_and_the_recording_kept() {
    let chat = working();
    chat.accept_post(
        "And this",
        &[picture(), (VOICE, recording("mixed"))],
        Some(OPERATION),
    );
    chat.choose(TEXT_ONLY);
    chat.deliver();

    assert!(!chat.log.interrupted());
    assert!(chat.log.turns().is_empty(), "{:?}", chat.log.turns());
    let message = chat.message_with_a_recording();
    assert_eq!(message["delivery_status"], "failed", "{message}");
    assert_eq!(message["body"], "And this");
    assert_eq!(message["attachments"].as_array().unwrap().len(), 2);
    let app = chat.state.lock().unwrap();
    let receipt = app.operation_receipt(OPERATION).unwrap().unwrap();
    let error = receipt.execution_error.unwrap();
    assert!(error.contains(TEXT_ONLY), "{error}");
    let agent = app.entity_agents(&chat.owner).unwrap();
    let agent = agent.by_id(&chat.agent).unwrap();
    assert!(agent.start_error.is_none(), "{:?}", agent.start_error);
    assert!(agent.working_since.is_some());
}

#[tokio::test]
async fn a_message_after_a_refused_recording_still_goes() {
    let chat = working();
    chat.accept_post("", &[(VOICE, recording("refused"))], Some(OPERATION));
    chat.choose(TEXT_ONLY);
    chat.deliver();
    chat.accept_post("carry on", &[], Some("next-operation"));
    chat.deliver();
    let turns = chat.log.turns();
    assert_eq!(turns.len(), 1, "{turns:?}");
    assert!(turns[0].contains("carry on"), "{turns:?}");
    assert!(chat.heard().is_empty());
}

#[tokio::test]
async fn a_saved_comment_says_it_was_not_handed_over_and_goes_once_when_it_can() {
    let chat = working();
    let task_id = chat.accept_comment("held");
    let before = chat.log.turns().len();
    chat.choose(TEXT_ONLY);
    chat.deliver();
    chat.choose(TEXT_ONLY);
    chat.deliver();
    assert_eq!(chat.log.turns().len(), before, "{:?}", chat.log.turns());
    assert!(!chat.log.interrupted());
    assert_eq!(chat.build_says(&task_id, "held"), 1);

    chat.choose(LISTENER);
    chat.deliver();
    chat.choose(LISTENER);
    chat.deliver();
    assert_eq!(chat.heard(), vec![recording("held")]);
    assert_eq!(chat.build_says(&task_id, "held"), 1);
    assert_eq!(chat.user_comments(&task_id), 1);
}

#[tokio::test]
async fn unrelated_messages_go_while_a_recording_is_held() {
    let chat = working();
    let task_id = chat.accept_comment("held");
    chat.choose(TEXT_ONLY);
    chat.accept(
        "tasks.comment",
        chat.comment_params(&task_id, "and a typed one", &[]),
    );
    let before = chat.log.turns().len();
    chat.deliver();
    chat.accept_post("typed in chat", &[], None);
    chat.deliver();

    let turns = chat.log.turns()[before..].concat();
    assert!(turns.contains("typed in chat"), "{turns}");
    assert_eq!(chat.turns_naming_the_recording(), 0, "{turns}");
    assert!(chat.heard().is_empty());
    assert_eq!(chat.build_says(&task_id, "held"), 1);
    chat.choose(LISTENER);
    chat.deliver();
    assert_eq!(chat.heard(), vec![recording("held")]);
}

#[tokio::test]
async fn a_new_assignee_never_receives_a_held_recording() {
    let chat = working();
    let task_id = chat.accept_comment("held");
    chat.choose(TEXT_ONLY);
    chat.deliver();

    let next_log = SessionLog::default();
    let next = {
        let mut app = chat.state.lock().unwrap();
        let added = app.handle(req("agent.add", json!({ "entity_id": chat.owner })));
        let next = added["result"]["agent"]["id"].as_str().unwrap().to_string();
        app.set_agent_model_choice(&chat.owner, &next, codex(LISTENER))
            .unwrap();
        run_session(&mut app, &chat.owner, &next, confirming(), &next_log);
        next
    };
    chat.accept(
        "tasks.assign",
        json!({ "task_id": task_id, "assignee": { "kind": "agent", "agent_id": next } }),
    );
    chat.deliver();
    chat.accept(
        "tasks.comment",
        chat.comment_params(&task_id, "over to you", &[]),
    );
    chat.deliver();
    assert!(!next_log.turns().is_empty());
    assert!(heard(&next_log).is_empty());

    chat.choose(LISTENER);
    chat.deliver();
    assert_eq!(chat.heard(), vec![recording("held")]);
    assert!(heard(&next_log).is_empty());
    assert_eq!(chat.build_says(&task_id, "held"), 1);
}

#[tokio::test]
async fn a_restart_while_a_recording_is_held_neither_loses_nor_repeats_it() {
    let chat = working();
    let task_id = chat.accept_comment("held");
    chat.choose(TEXT_ONLY);
    chat.deliver();
    let chat = chat.restart(None).await;
    chat.deliver();
    chat.choose(TEXT_ONLY);
    chat.deliver();
    assert!(chat.heard().is_empty());
    assert_eq!(chat.build_says(&task_id, "held"), 1);
    assert_eq!(chat.build_says(&task_id, "unconfirmed"), 0);

    chat.choose(LISTENER);
    chat.deliver();
    assert_eq!(chat.heard(), vec![recording("held")]);
    let token = format!("@legacy/{}", chat.message_with_a_recording()["sequence"]);
    chat.confirm(&token);
    let chat = chat.restart(None).await;
    chat.choose(LISTENER);
    chat.deliver();
    assert!(chat.heard().is_empty());
    assert_eq!(chat.build_says(&task_id, "held"), 1);
}

/// Where the bridge stopped, for a recording it had started to hand over.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Stop {
    BeforeTheSend,
    BeforeTheConfirmation,
    AfterTheConfirmation,
}

const STOPS: [Stop; 3] = [
    Stop::BeforeTheSend,
    Stop::BeforeTheConfirmation,
    Stop::AfterTheConfirmation,
];

impl Stop {
    async fn restart(self, chat: Conversation, token: &str) -> Conversation {
        if self == Stop::AfterTheConfirmation {
            chat.confirm(token);
        }
        let kept = (self == Stop::BeforeTheSend).then_some("before-send");
        chat.restart(kept).await
    }

    fn expected_status(self) -> &'static str {
        match self {
            Stop::AfterTheConfirmation => "seen",
            _ => "uncertain",
        }
    }
}

#[tokio::test]
async fn a_chat_recording_is_never_replayed_after_a_stop() {
    for stop in STOPS {
        let chat = Conversation::with(LISTENER, stopping_before_the_send);
        chat.accept_post("", &[(VOICE, recording("chat"))], Some(OPERATION));
        chat.deliver();
        assert_eq!(chat.heard(), vec![recording("chat")]);
        let chat = stop.restart(chat, OPERATION).await;
        chat.deliver();

        let message = chat.message_with_a_recording();
        assert_eq!(
            message["delivery_status"],
            stop.expected_status(),
            "{stop:?}"
        );
        assert_eq!(message["attachments"].as_array().unwrap().len(), 1);
        assert!(chat.heard().is_empty(), "{stop:?}");
    }
}

#[tokio::test]
async fn a_comments_recording_is_never_replayed_after_a_stop() {
    for stop in STOPS {
        let chat = Conversation::with(LISTENER, stopping_before_the_send);
        let task_id = chat.accept_comment("comment");
        chat.deliver();
        assert_eq!(chat.heard(), vec![recording("comment")]);
        let token = format!("@legacy/{}", chat.message_with_a_recording()["sequence"]);
        let chat = stop.restart(chat, &token).await;
        chat.choose(LISTENER);
        chat.deliver();

        let message = chat.message_with_a_recording();
        assert_eq!(
            message["delivery_status"],
            stop.expected_status(),
            "{stop:?}"
        );
        assert!(chat.heard().is_empty(), "{stop:?}");
        let warnings = usize::from(stop != Stop::AfterTheConfirmation);
        assert_eq!(
            chat.build_says(&task_id, "unconfirmed"),
            warnings,
            "{stop:?}"
        );
        let chat = chat.restart(None).await;
        assert_eq!(
            chat.build_says(&task_id, "unconfirmed"),
            warnings,
            "{stop:?}"
        );
    }
}
