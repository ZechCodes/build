//! A voice message reaches the agent as sound or not at all (#261, #295): the
//! turn carries the recording where the installed CLI lists the model with
//! audio input and Build's connection to it passes sound on.
//!
//! Three ways in (a new message, one sent while the agent works, a task
//! comment), each with a recording alone and beside another file.

use super::project_agent::workspace;
use super::tracker::{filed, tracked};
use super::*;
use crate::app::AppMutex;
use crate::harness::installed::{CliProbe, CliReading, ListedModel, Readings};

pub(super) const LISTENER: &str = "gpt-6.3-astra";
pub(super) const TEXT_ONLY: &str = "gpt-6-sol";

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

pub(super) struct Conversation {
    _home: tempfile::TempDir,
    pub(super) state_root: tempfile::TempDir,
    pub(super) state: Arc<AppMutex>,
    handler: FrameHandler,
    pub(super) project: String,
    pub(super) owner: String,
    pub(super) agent: String,
    pub(super) log: SessionLog,
}

pub(super) fn codex(model: &str) -> ModelChoice {
    ModelChoice {
        provider: AgentProvider::CodexAppServer,
        model: Some(model.into()),
        effort: None,
    }
}

/// `app` as these tests need it: Codex's list answered here, and no wait
/// before a notice goes out.
pub(super) fn configured(app: AppState) -> AppState {
    let mut app = app.with_cli_readings(Readings::answering_inline(&CodexWithAudio));
    app.delivery_queue
        .set_notice_settle_window_for_test(Duration::ZERO);
    // The first question only starts the reading.
    crate::harness::installed::held_recording_refusal(&app.cli_readings, &codex(LISTENER));
    app
}

impl Conversation {
    pub(super) fn with(
        model: &str,
        session: impl FnOnce(&std::path::Path) -> DictatedSession,
    ) -> Self {
        let state_root = tempfile::tempdir().unwrap();
        let (home, app, project) = tracked(state_root.path());
        let mut app = configured(
            app.with_config(state_root.path().join("config.json"))
                .unwrap(),
        );
        app.persist();
        let workspace = workspace(&mut app, &project, "voice");
        let ensured = app.handle(req(
            "workspace.ensure_conversation",
            json!({ "workspace_id": workspace }),
        ));
        let owner = ensured["result"]["run_id"].as_str().unwrap().to_string();
        let added = app.handle(req("agent.add", json!({ "entity_id": owner })));
        let agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();
        app.set_agent_model_choice(&owner, &agent, codex(model))
            .unwrap();
        let session = session(state_root.path());
        Self::around(app, (home, state_root), (project, owner, agent), session)
    }

    /// Serve `app`, with `session` as the agent's running session.
    pub(super) fn around(
        mut app: AppState,
        (home, state_root): (tempfile::TempDir, tempfile::TempDir),
        (project, owner, agent): (String, String, String),
        session: DictatedSession,
    ) -> Self {
        let log = SessionLog::default();
        run_session(&mut app, &owner, &agent, session, &log);
        app.initialize_snapshot_projection();
        let state = app.shared();
        let handler = AppState::handler(Arc::clone(&state));
        Self {
            _home: home,
            state_root,
            state,
            handler,
            project,
            owner,
            agent,
            log,
        }
    }

    fn listening(status: AgentStatus) -> Self {
        Self::with(LISTENER, |_| DictatedSession::reporting(status))
    }

    /// Everything but the running bridge, for the next one to open.
    pub(super) async fn stop(
        self,
    ) -> (
        (tempfile::TempDir, tempfile::TempDir),
        (String, String, String),
    ) {
        let running = Arc::downgrade(&self.state);
        drop((self.state, self.handler));
        wait_for(Duration::from_secs(10), || {
            (running.strong_count() == 0).then_some(())
        })
        .await
        .expect("the bridge stops");
        (
            (self._home, self.state_root),
            (self.project, self.owner, self.agent),
        )
    }

    /// Ask without the frame handler, which would deliver at once.
    pub(super) fn accept(&self, method: &str, params: Value) {
        let answer = self.state.lock().unwrap().handle(req(method, params));
        assert_eq!(answer["ok"], true, "{answer}");
    }

    pub(super) fn try_ask(&self, method: &str, params: Value) -> Value {
        call(&self.handler, method, params)
    }

    pub(super) fn ask(&self, method: &str, params: Value) -> Value {
        let answered = self.try_ask(method, params);
        assert_eq!(answered["ok"], true, "{method}: {answered}");
        answered["result"].clone()
    }

    pub(super) fn post_params(&self, body: &str, files: &[(&str, Vec<u8>)]) -> Value {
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
        json!({
            "entity_id": self.owner, "agent_id": self.agent,
            "conversation_id": self.agent, "body": body, "attachments": attachments,
        })
    }

    fn post(&self, body: &str, files: &[(&str, Vec<u8>)]) {
        self.ask("thread.post", self.post_params(body, files));
    }

    /// A task this agent holds.
    pub(super) fn held_task(&self) -> String {
        let task = {
            let mut app = self.state.lock().unwrap();
            filed(&mut app, &self.project, "listen")
        };
        let task_id = task["id"].as_str().unwrap().to_string();
        self.assign(&task_id, &self.agent);
        task_id
    }

    /// Assign without the frame handler, whose own delivery would run beside
    /// a test that delivers by hand.
    fn assign(&self, task_id: &str, agent: &str) {
        self.accept(
            "tasks.assign",
            json!({
                "task_id": task_id,
                "assignee": { "kind": "agent", "agent_id": agent },
            }),
        );
    }

    pub(super) fn comment_params(
        &self,
        task_id: &str,
        body: &str,
        files: &[(&str, Vec<u8>)],
    ) -> Value {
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
        json!({ "task_id": task_id, "body": body, "attachments": attachments })
    }

    /// Comment on a task this agent holds.
    fn comment(&self, body: &str, files: &[(&str, Vec<u8>)]) {
        let task_id = self.held_task();
        self.ask("tasks.comment", self.comment_params(&task_id, body, files));
    }

    pub(super) fn choose(&self, model: &str) {
        self.state
            .lock()
            .unwrap()
            .set_agent_model_choice(&self.owner, &self.agent, codex(model))
            .unwrap();
    }

    /// The user's message carrying a voice message, as the thread shows it.
    pub(super) fn message_with_a_recording(&self) -> Value {
        let page = self.ask(
            "thread.page",
            json!({ "entity_id": self.owner, "agent_id": self.agent, "limit": 100 }),
        );
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| &item["data"])
            .find(|message| {
                message["attachments"]
                    .as_array()
                    .is_some_and(|files| files.iter().any(|file| file["name"] == VOICE))
            })
            .cloned()
            .unwrap_or_else(|| panic!("no recording in {page}"))
    }

    /// The bytes of every recording handed over as sound so far.
    pub(super) fn heard(&self) -> Vec<Vec<u8>> {
        heard(&self.log)
    }

    /// The turn names the upload, and nothing is handed over as sound.
    async fn is_handed_the_upload_by_name(&self) {
        wait_for(Duration::from_secs(10), || {
            let turns = self.log.turns();
            turns.iter().any(|turn| turn.contains(UPLOAD)).then_some(())
        })
        .await
        .unwrap_or_else(|| panic!("the upload never arrived: {:?}", self.log.turns()));
        assert!(self.heard().is_empty());
    }

    pub(super) async fn hears_exactly(&self, recording: Vec<u8>) {
        wait_for(Duration::from_secs(10), || {
            (!self.heard().is_empty()).then_some(())
        })
        .await
        .unwrap_or_else(|| panic!("no recording arrived: {:?}", self.log.turns()));
        assert_eq!(self.heard(), vec![recording]);
    }
}

pub(super) fn heard(log: &SessionLog) -> Vec<Vec<u8>> {
    log.audio()
        .concat()
        .iter()
        .map(|path| {
            assert!(path.is_absolute(), "{path:?}");
            std::fs::read(path).unwrap()
        })
        .collect()
}

/// Put `session` behind `agent`, running on the model it is set to.
pub(super) fn run_session(
    app: &mut AppState,
    owner: &str,
    agent: &str,
    session: DictatedSession,
    log: &SessionLog,
) {
    let root = app.entity_agent_root(owner).unwrap();
    let session = session
        .natively_accepting(codex(LISTENER))
        .natively_accepting(codex(TEXT_ONLY))
        .recording_into(log);
    insert_agent_tab(app, &root, owner, agent, session);
}

/// A WebM's head as Chromium records it, with sound no other case shares.
pub(super) fn recording(sound: &str) -> Vec<u8> {
    [b"\x1aE\xdf\xa3 A_OPUS ".as_slice(), sound.as_bytes()].concat()
}

/// Named as the SPA's recorder names its files.
pub(super) const VOICE: &str = "voice-message-2026-12-22-10-00-00.webm";

/// A file the user attached, named much like a recording.
const UPLOAD: &str = "voice-message-notes.mp3";

pub(super) fn picture() -> (&'static str, Vec<u8>) {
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
async fn thread_reply_with_a_recording_delivers_the_quote_and_audio() {
    let chat = Conversation::listening(AgentStatus::Waiting);
    let target = chat
        .state
        .lock()
        .unwrap()
        .edit_agent_conversation(&chat.owner, &chat.agent, |thread, _| {
            Ok(thread.post_agent("Which file?", None, "2026-12-22T09:59:00Z"))
        })
        .unwrap();
    let mut params = chat.post_params("", &[picture(), (VOICE, recording("voice reply"))]);
    params["operation_id"] = json!("voice-reply");
    params["reply_to"] = json!(target);
    chat.ask("thread.post", params);
    chat.hears_exactly(recording("voice reply")).await;

    let turns = chat.log.turns().concat();
    assert!(turns.contains("Which file?"), "{turns}");
    assert!(turns.contains("quoted history"), "{turns}");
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

#[tokio::test]
async fn a_task_reply_with_a_recording_and_file_carries_the_quoted_comment() {
    let chat = Conversation::listening(AgentStatus::Waiting);
    let task = chat.held_task();
    let first = chat.ask(
        "tasks.comment",
        chat.comment_params(&task, "", &[picture()]),
    );
    let first = &first["comment"]["id"];
    let mut params = chat.comment_params(&task, "", &[picture(), (VOICE, recording("reply"))]);
    params["reply_to"] = first.clone();

    let reply = chat.ask("tasks.comment", params);

    assert_eq!(reply["comment"]["reply_to"], *first);
    assert_eq!(reply["comment"]["attachments"].as_array().unwrap().len(), 2);
    assert_eq!(
        reply["comment"]["reply_quote"],
        json!({"author": "You", "excerpt": "Attachment"})
    );
    chat.hears_exactly(recording("reply")).await;
    let notice = chat.message_with_a_recording();
    let body = notice["body"].as_str().unwrap();
    assert!(
        body.contains(&format!(
            "\n\nQuoted task comment {} from the user\n> Attachment",
            first.as_str().unwrap(),
        )),
        "{body}"
    );
}

/// A model Codex does not list with audio input, and a connection Build
/// passes no sound through.
fn deaf_choices() -> [ModelChoice; 2] {
    [
        codex(TEXT_ONLY),
        ModelChoice {
            provider: AgentProvider::Codex,
            model: Some(LISTENER.into()),
            effort: None,
        },
    ]
}

fn unable_to_listen(choice: ModelChoice) -> Conversation {
    let chat = Conversation::listening(AgentStatus::Waiting);
    chat.state
        .lock()
        .unwrap()
        .set_agent_model_choice(&chat.owner, &chat.agent, choice)
        .unwrap();
    chat
}

fn says_what_the_connection_cannot_do(error: &Value) {
    let error = error.as_str().unwrap();
    assert!(error.contains("Codex"), "{error}");
    assert!(!error.contains("listen"), "{error}");
}

#[tokio::test]
async fn a_voice_message_no_one_can_pass_on_is_refused_with_its_files() {
    for choice in deaf_choices() {
        let chat = unable_to_listen(choice);
        let mut params =
            chat.post_params("Look at this", &[picture(), (VOICE, recording("refused"))]);
        params["operation_id"] = json!("refused-voice");
        let answer = chat.ask("thread.post", params);
        says_what_the_connection_cannot_do(&answer["operation_error"]);
        let message = chat.message_with_a_recording();
        assert_eq!(message["delivery_status"], "failed", "{message}");
        assert_eq!(message["body"], "Look at this");
        assert_eq!(message["attachments"].as_array().unwrap().len(), 2);
        assert!(chat.log.turns().is_empty(), "{:?}", chat.log.turns());
    }
}

#[tokio::test]
async fn a_task_comment_no_one_can_pass_on_is_not_saved() {
    for choice in deaf_choices() {
        let chat = unable_to_listen(choice);
        let task_id = chat.held_task();
        let params = chat.comment_params(&task_id, "Look", &[(VOICE, recording("refused"))]);
        let answer = chat.try_ask("tasks.comment", params);
        assert_eq!(answer["ok"], false, "{answer}");
        let task = chat.ask("tasks.get", json!({ "task_id": task_id }));
        assert!(!task.to_string().contains(VOICE), "{task}");
    }
}

/// Only what the user says into the recorder must be heard. Audio they attach
/// is a file, and an agent can open a file by name.
#[tokio::test]
async fn an_audio_file_that_is_not_a_voice_message_still_goes_by_name() {
    let chat = unable_to_listen(codex(TEXT_ONLY));
    chat.post("Convert this", &[("interview.webm", recording("file"))]);
    wait_for(Duration::from_secs(10), || {
        (!chat.log.turns().is_empty()).then_some(())
    })
    .await
    .expect("the message is delivered");
    assert!(chat.log.turns()[0].contains("interview.webm"));
    assert_eq!(chat.heard(), Vec::<Vec<u8>>::new());
}

#[tokio::test]
async fn an_upload_named_like_a_recording_goes_by_name_in_chat() {
    let chat = unable_to_listen(codex(TEXT_ONLY));
    let answer = chat.ask(
        "thread.post",
        chat.post_params("Convert this", &[(UPLOAD, b"ID3 notes".to_vec())]),
    );
    assert!(answer["operation_error"].is_null(), "{answer}");
    chat.is_handed_the_upload_by_name().await;
}

#[tokio::test]
async fn an_upload_named_like_a_recording_goes_by_name_in_a_task_comment() {
    let chat = unable_to_listen(codex(TEXT_ONLY));
    let task_id = chat.held_task();
    let params = chat.comment_params(&task_id, "Convert this", &[(UPLOAD, b"ID3 notes".to_vec())]);
    let answer = chat.try_ask("tasks.comment", params);
    assert_eq!(answer["ok"], true, "{answer}");
    let task = chat.ask("tasks.get", json!({ "task_id": task_id }));
    assert!(task.to_string().contains(UPLOAD), "{task}");
    chat.is_handed_the_upload_by_name().await;
}

/// Accepted without delivering: the terminal route would start a real CLI.
#[tokio::test]
async fn an_upload_named_like_a_recording_is_accepted_on_every_text_only_route() {
    for choice in deaf_choices() {
        let chat = unable_to_listen(choice);
        let task_id = chat.held_task();
        let upload = [(UPLOAD, b"ID3 notes".to_vec())];
        chat.accept(
            "tasks.comment",
            chat.comment_params(&task_id, "Convert this", &upload),
        );
        let params = chat.post_params("Convert this", &upload);
        let answer = chat
            .state
            .lock()
            .unwrap()
            .handle(req("thread.post", params));
        assert_eq!(answer["ok"], true, "{answer}");
        let refusal = &answer["result"]["operation_error"];
        assert!(refusal.is_null(), "{answer}");
    }
}

#[tokio::test]
async fn a_recording_in_any_recorder_format_is_refused_where_it_cannot_be_heard() {
    for extension in ["webm", "m4a", "ogg"] {
        let chat = unable_to_listen(codex(TEXT_ONLY));
        let name = format!("voice-message-2026-12-22-10-00-00.{extension}");
        let files = [(name.as_str(), recording(extension))];
        let mut params = chat.post_params("Look", &files);
        params["operation_id"] = json!("refused-format");
        let answer = chat.ask("thread.post", params);
        says_what_the_connection_cannot_do(&answer["operation_error"]);

        let task_id = chat.held_task();
        let params = chat.comment_params(&task_id, "Look", &files);
        let answer = chat.try_ask("tasks.comment", params);
        assert_eq!(answer["ok"], false, "{answer}");
    }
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
