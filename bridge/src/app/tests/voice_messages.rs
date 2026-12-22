//! A voice message reaches the agent as sound (#261): the turn carries the
//! recording itself on a verified route, and only the file's name elsewhere.
//!
//! Three ways in (a new message, one sent while the agent works, a task
//! comment), each with a recording alone and beside another file.

use super::project_agent::workspace;
use super::tracker::{filed, tracked};
use super::*;
use crate::app::AppMutex;
use crate::harness::installed::{CliProbe, CliReading, ListedModel, Readings};

const LISTENER: &str = "gpt-6.3-astra";
const TEXT_ONLY: &str = "gpt-6-sol";
const ROUTES: &[(AgentProvider, &str)] = &[
    (AgentProvider::CodexAppServer, LISTENER),
    // Verified once, but the installed CLI no longer lists it with audio.
    (AgentProvider::CodexAppServer, TEXT_ONLY),
];

struct CodexWithAudio;

impl CliProbe for CodexWithAudio {
    fn read(&self, _binary: &str) -> CliReading {
        let model = |id: &str, audio_input| ListedModel {
            resolved_id: None,
            id: id.into(),
            label: id.into(),
            hidden: false,
            efforts: Vec::new(),
            audio_input,
        };
        CliReading {
            version: Some(semver::Version::new(0, 178, 0)),
            listed: Some(vec![model(LISTENER, true), model(TEXT_ONLY, false)]),
        }
    }
}

struct Conversation {
    _home: tempfile::TempDir,
    _state_root: tempfile::TempDir,
    state: Arc<AppMutex>,
    handler: FrameHandler,
    project: String,
    owner: String,
    agent: String,
    log: SessionLog,
}

impl Conversation {
    fn with(status: AgentStatus, model: &str, routes: &'static [(AgentProvider, &str)]) -> Self {
        let state_root = tempfile::tempdir().unwrap();
        let (home, app, project) = tracked(state_root.path());
        let mut app =
            app.with_cli_readings(Readings::answering_inline(&CodexWithAudio).hearing_on(routes));
        app.delivery_queue
            .set_notice_settle_window_for_test(Duration::ZERO);
        let workspace = workspace(&mut app, &project, "voice");
        let ensured = app.handle(req(
            "workspace.ensure_conversation",
            json!({ "workspace_id": workspace }),
        ));
        let owner = ensured["result"]["run_id"].as_str().unwrap().to_string();
        let added = app.handle(req("agent.add", json!({ "entity_id": owner })));
        let agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();
        let choice = ModelChoice {
            provider: AgentProvider::CodexAppServer,
            model: Some(model.into()),
            effort: None,
        };
        app.set_agent_model_choice(&owner, &agent, choice.clone())
            .unwrap();
        let root = app.workspaces.get(&workspace).unwrap().root.clone();
        let log = SessionLog::default();
        insert_agent_tab(
            &mut app,
            &root,
            &owner,
            &agent,
            DictatedSession::reporting(status)
                .natively_accepting(choice)
                .recording_into(&log),
        );
        app.initialize_snapshot_projection();
        let state = app.shared();
        let handler = AppState::handler(Arc::clone(&state));
        Self {
            _home: home,
            _state_root: state_root,
            state,
            handler,
            project,
            owner,
            agent,
            log,
        }
    }

    fn listening(status: AgentStatus) -> Self {
        Self::with(status, LISTENER, ROUTES)
    }

    fn ask(&self, method: &str, params: Value) -> Value {
        let answered = call(&self.handler, method, params);
        assert_eq!(answered["ok"], true, "{method}: {answered}");
        answered["result"].clone()
    }

    fn post(&self, body: &str, files: &[(&str, Vec<u8>)]) {
        let attachments: Vec<Value> = files
            .iter()
            .map(|(name, bytes)| {
                self.ask(
                    "thread.attach",
                    json!({
                        "entity_id": self.owner, "agent_id": self.agent,
                        "filename": name, "content_b64": b64encode(bytes),
                    }),
                )
            })
            .collect();
        self.ask(
            "thread.post",
            json!({
                "entity_id": self.owner, "agent_id": self.agent,
                "conversation_id": self.agent, "body": body, "attachments": attachments,
            }),
        );
    }

    /// Comment on a task this agent holds.
    fn comment(&self, body: &str, files: &[(&str, Vec<u8>)]) {
        let task = {
            let mut app = self.state.lock().unwrap();
            filed(&mut app, &self.project, "listen")
        };
        let task_id = task["id"].as_str().unwrap();
        self.ask(
            "tasks.assign",
            json!({
                "task_id": task_id,
                "assignee": { "kind": "agent", "agent_id": self.agent },
            }),
        );
        let attachments: Vec<Value> = files
            .iter()
            .map(|(name, bytes)| {
                self.ask(
                    "tasks.attach",
                    json!({
                        "project_id": self.project,
                        "filename": name, "content_b64": b64encode(bytes),
                    }),
                )
            })
            .collect();
        self.ask(
            "tasks.comment",
            json!({ "task_id": task_id, "body": body, "attachments": attachments }),
        );
    }

    /// The bytes of every recording handed over as sound so far.
    fn heard(&self) -> Vec<Vec<u8>> {
        self.log
            .audio()
            .concat()
            .iter()
            .map(|path| {
                assert!(path.is_absolute(), "{path:?}");
                std::fs::read(path).unwrap()
            })
            .collect()
    }

    async fn hears_exactly(&self, recording: Vec<u8>) {
        wait_for(Duration::from_secs(10), || {
            (!self.heard().is_empty()).then_some(())
        })
        .await
        .unwrap_or_else(|| panic!("no recording arrived: {:?}", self.log.turns()));
        assert_eq!(self.heard(), vec![recording]);
    }
}

/// A WebM's head as Chromium records it, with sound no other case shares.
fn recording(sound: &str) -> Vec<u8> {
    [b"\x1aE\xdf\xa3 A_OPUS ".as_slice(), sound.as_bytes()].concat()
}

const VOICE: &str = "voice-message.webm";

fn picture() -> (&'static str, Vec<u8>) {
    ("shot.png", b"\x89PNG\r\n\x1a\nshot".to_vec())
}

#[tokio::test]
async fn a_new_voice_message_arrives_as_sound() {
    let chat = Conversation::listening(AgentStatus::Waiting);
    chat.post("", &[(VOICE, recording("new"))]);
    chat.hears_exactly(recording("new")).await;
}

#[tokio::test]
async fn a_new_message_with_a_file_hands_over_only_the_recording_as_sound() {
    let chat = Conversation::listening(AgentStatus::Waiting);
    chat.post("", &[picture(), (VOICE, recording("new mixed"))]);
    chat.hears_exactly(recording("new mixed")).await;
    let turns = chat.log.turns().concat();
    assert!(turns.contains("shot.png"), "{turns}");
}

#[tokio::test]
async fn a_voice_message_steers_a_working_agent_as_sound() {
    let chat = Conversation::listening(AgentStatus::Working);
    chat.post("", &[(VOICE, recording("steer"))]);
    chat.hears_exactly(recording("steer")).await;
}

#[tokio::test]
async fn steering_with_a_file_hands_over_only_the_recording_as_sound() {
    let chat = Conversation::listening(AgentStatus::Working);
    chat.post("", &[picture(), (VOICE, recording("steer mixed"))]);
    chat.hears_exactly(recording("steer mixed")).await;
}

#[tokio::test]
async fn a_task_comment_that_is_only_a_recording_reaches_its_holder_as_sound() {
    let chat = Conversation::listening(AgentStatus::Waiting);
    chat.comment("", &[(VOICE, recording("comment"))]);
    chat.hears_exactly(recording("comment")).await;
}

#[tokio::test]
async fn a_task_comment_with_a_file_hands_over_only_the_recording_as_sound() {
    let chat = Conversation::listening(AgentStatus::Waiting);
    chat.comment("", &[picture(), (VOICE, recording("comment mixed"))]);
    chat.hears_exactly(recording("comment mixed")).await;
}

/// The words still name the file, so an agent that cannot listen can say so.
async fn only_the_name_arrives(chat: Conversation) {
    chat.post("", &[(VOICE, recording("unheard"))]);
    wait_for(Duration::from_secs(10), || {
        (!chat.log.turns().is_empty()).then_some(())
    })
    .await
    .expect("the message is delivered");
    assert_eq!(chat.heard(), Vec::<Vec<u8>>::new());
    assert!(
        chat.log.turns()[0].contains(VOICE),
        "{:?}",
        chat.log.turns()
    );
}

#[tokio::test]
async fn a_model_not_listed_with_audio_input_gets_the_files_name() {
    only_the_name_arrives(Conversation::with(AgentStatus::Waiting, TEXT_ONLY, ROUTES)).await;
}

#[tokio::test]
async fn a_route_nobody_verified_gets_the_files_name() {
    only_the_name_arrives(Conversation::with(AgentStatus::Waiting, LISTENER, &[])).await;
}

#[tokio::test]
async fn a_task_comment_with_neither_words_nor_files_is_refused() {
    let chat = Conversation::listening(AgentStatus::Waiting);
    let task = {
        let mut app = chat.state.lock().unwrap();
        filed(&mut app, &chat.project, "listen")
    };
    let answered = call(
        &chat.handler,
        "tasks.comment",
        json!({ "task_id": task["id"], "body": "", "attachments": [] }),
    );
    assert_eq!(answered["ok"], false, "{answered}");
}
