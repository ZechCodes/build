//! What each harness is handed for a fixed set of deliveries, pinned byte for
//! byte in `golden/<harness>/<scenario>.txt`.
//!
//! The scenarios are the messages Build sends most: the user in the thread,
//! a cold start, the user or an agent handing over a task, task notices, and
//! a provider command, alone and among other words. Each harness's own tests feed them through its session
//! and compare what reached the child with the file here, so a change to the
//! words or their framing shows up as a diff to a file a reviewer can read.
//!
//! `UPDATE_GOLDENS=1` rewrites the files instead of comparing them.

use std::path::PathBuf;

use crate::models::AgentProvider;
use crate::operation::OperationPayload;
use crate::thread::ThreadMessage;

/// Every harness, by the directory its golden files live in.
pub(crate) const HARNESSES: [(AgentProvider, &str); 5] = [
    (AgentProvider::ClaudeAdk, "adk"),
    (AgentProvider::Claude, "claude"),
    (AgentProvider::Codex, "codex"),
    (AgentProvider::CodexAppServer, "codex_app_server"),
    (AgentProvider::Pi, "pi"),
];

/// How the delivery reached the agent: an accepted operation, or the unread
/// thread a nudge reads.
enum Scope {
    Native(&'static str),
    Legacy,
}

/// One delivery, rendered the way the queue renders it for a provider.
pub(crate) struct Scenario {
    pub name: &'static str,
    payload: OperationPayload,
    scope: Scope,
    cold: bool,
    ask_agent_name: bool,
    ask_workspace_name: bool,
}

impl Scenario {
    /// The text Build hands `provider`'s session for this delivery: the
    /// queue's prompt with its attachments framed, as `deliver` frames it.
    pub(crate) fn prompt(&self, provider: AgentProvider) -> String {
        let mut prompt = match self.scope {
            Scope::Native(operation_id) => {
                self.payload
                    .delivery_prompt(operation_id, self.cold, provider)
            }
            Scope::Legacy => self.payload.legacy_delivery_prompt(self.cold, provider),
        };
        let mut attachments = self.payload.turn_attachments();
        if self.ask_workspace_name {
            prompt = format!(
                "{}{prompt}",
                crate::operation::workspace_name_note(provider)
            );
        }
        if self.ask_agent_name {
            prompt = format!("{}{prompt}", crate::operation::agent_name_note(provider));
            attachments.tools.push(super::BuildTool::SetName);
        }
        if self.ask_workspace_name {
            attachments.tools.push(super::BuildTool::SetWorkspaceName);
        }
        super::turn_text(
            crate::harness::harness_for(provider),
            prompt,
            self.payload.message_kind(provider),
            attachments,
        )
    }
}

fn message(value: serde_json::Value) -> ThreadMessage {
    let mut base = serde_json::json!({
        "id": "message-7",
        "sequence": 7,
        "updated_sequence": 7,
        "role": "user",
        "created_at": "2026-11-02T12:00:00Z",
    });
    base.as_object_mut()
        .unwrap()
        .extend(value.as_object().unwrap().clone());
    serde_json::from_value(base).expect("a scenario message")
}

fn payload(messages: Vec<ThreadMessage>) -> OperationPayload {
    OperationPayload {
        start_sequence: 7,
        end_sequence: 7,
        messages,
        prior_context: "The previous revision changed the parser.".to_string(),
        tells_sender_context: false,
        secret_environment: None,
    }
}

fn task_envelope() -> serde_json::Value {
    serde_json::json!({
        "task_id": "task-42",
        "number": 42,
        "title": "Fix the parser",
        "links": {"workspace_ids": ["ws-1"]},
    })
}

fn task_notice(actor: serde_json::Value, action: &str) -> serde_json::Value {
    let mut notice = serde_json::json!({"actor": actor, "action": action});
    if action == "commented" {
        notice["comment_id"] = serde_json::json!("tc-9");
    }
    notice
}

/// The user writing in the thread from a workspace, with a file attached.
fn user_in_thread() -> ThreadMessage {
    message(serde_json::json!({
        "body": "inspect the screenshot",
        "attachments": [{
            "name": "failure.png",
            "path": ".build/attachments/failure.png",
            "mime": "image/png",
            "size": 123
        }],
        "viewing_context": {
            "version": 1,
            "items": [{"kind": "workspace", "workspace_id": "ws-1", "name": "parser"}]
        },
    }))
}

/// The user writing in the thread while looking at a task.
fn user_looking_at_task() -> ThreadMessage {
    message(serde_json::json!({
        "body": "is this one done?",
        "viewing_context": {
            "version": 1,
            "items": [{"kind": "task", "task_id": "task-42", "number": 42, "title": "Fix the parser"}]
        },
    }))
}

/// Another agent handing over a task.
fn agent_assignment() -> ThreadMessage {
    let name = crate::project_roster::coordinator_name("Build");
    message(serde_json::json!({
        "body": format!("{name} assigned you Build task #42 — Fix the parser"),
        "from_agent": {"id": "project-1", "name": name},
        "from_task": task_envelope(),
    }))
}

/// The user handing over a task from the board.
fn user_assignment() -> ThreadMessage {
    message(serde_json::json!({
        "body": "The user assigned you Build task #42 — Fix the parser",
        "from_task": task_envelope(),
    }))
}

/// Build telling a tracker about a comment on a task.
fn comment_notice(actor: serde_json::Value, who: &str) -> ThreadMessage {
    message(serde_json::json!({
        "body": format!("New comment tc-9 on #42 from {who} — read_comment for their message, answer on the task with comment_task."),
        "from_build": true,
        "from_task": task_envelope(),
        "task_notice": task_notice(actor, "commented"),
    }))
}

/// Build telling a tracker a task moved.
fn moved_notice() -> ThreadMessage {
    message(serde_json::json!({
        "body": format!("#42 moved to In review by {}.", crate::project_roster::coordinator_name("Build")),
        "from_build": true,
        "from_task": task_envelope(),
        "task_notice": {
            "actor": {"kind": "agent", "agent_id": "project-1"},
            "action": "moved",
            "to": "in_review"
        },
    }))
}

/// Build telling an agent how its ask on a task ended.
fn alert_answered() -> ThreadMessage {
    message(serde_json::json!({
        "body": "Your ask on #42 Fix the parser was answered by the user.\n\nAsk: Which grammar?\n\nAnswer: The strict one.",
        "from_build": true,
        "from_task": task_envelope(),
    }))
}

/// Build telling an agent that a task was blocked again.
fn dependency_notice(operation_id: &str) -> ThreadMessage {
    message(serde_json::json!({
        "body": "Task #42 — Fix the parser (task-42) is blocked again by prerequisites [\"task-7\"]. This is informational; it does not dispatch another assignment. Read the current task with get_task.",
        "from_task": task_envelope(),
        "operation_id": operation_id,
        "delivery_status": "queued",
    }))
}

/// Another agent reporting to the project agent, with how full its context
/// was when it wrote.
fn agent_report() -> ThreadMessage {
    message(serde_json::json!({
        "body": "The parser fix is ready for review.",
        "from_agent": {
            "id": "agent-3",
            "name": "Parser",
            "context": {"tokens": 190000, "compact_at": 200000, "at": "2026-11-02T11:59:00Z"}
        },
    }))
}

/// A message with no words, only an attachment.
fn attachment_only() -> ThreadMessage {
    message(serde_json::json!({
        "body": "",
        "attachments": [{
            "name": "failure.png",
            "path": ".build/attachments/failure.png",
            "mime": "image/png",
            "size": 123
        }],
    }))
}

/// A provider command, which must reach the provider untouched.
fn compact_command() -> ThreadMessage {
    message(serde_json::json!({"body": "/compact"}))
}

fn secret_message() -> ThreadMessage {
    message(serde_json::json!({
        "body": "Use these credentials for the deployment.",
        "secrets": [
            {"name": "TEST_TOKEN", "secret_id": "sec_00000000-0000-4000-8000-000000000001", "scope": "project", "ttl_seconds": null, "expires_at": null},
            {"name": "DEPLOY_TOKEN", "secret_id": "sec_00000000-0000-4000-8000-000000000002", "scope": "agent", "ttl_seconds": 3600, "expires_at": "2026-11-02T13:00:00Z"}
        ]
    }))
}

pub(crate) fn scenarios() -> Vec<Scenario> {
    const DEPENDENCY_NOTICE_OPERATION: &str = "task-dependency-notice-te-1-agent-1";
    let native = |name, messages, cold| Scenario {
        name,
        payload: payload(messages),
        scope: Scope::Native("op-1"),
        cold,
        ask_agent_name: false,
        ask_workspace_name: false,
    };
    let legacy = |name, messages| Scenario {
        name,
        payload: payload(messages),
        scope: Scope::Legacy,
        cold: false,
        ask_agent_name: false,
        ask_workspace_name: false,
    };
    let workspace_naming = Scenario {
        name: "first_delivery_asking_workspace_name",
        ask_workspace_name: true,
        ..native("unused", vec![user_in_thread()], false)
    };
    let both_names = Scenario {
        name: "first_delivery_asking_both_names",
        ask_agent_name: true,
        ask_workspace_name: true,
        ..native("unused", vec![user_in_thread()], false)
    };
    vec![
        workspace_naming,
        both_names,
        native("user_in_thread", vec![user_in_thread()], false),
        native("user_in_thread_cold", vec![user_in_thread()], true),
        native("user_looking_at_task", vec![user_looking_at_task()], false),
        native("agent_assignment", vec![agent_assignment()], false),
        legacy(
            "user_task_comment",
            vec![comment_notice(
                serde_json::json!({"kind": "user"}),
                "the user",
            )],
        ),
        legacy(
            "agent_task_comment",
            vec![comment_notice(
                serde_json::json!({"kind": "agent", "agent_id": "agent-3"}),
                "agent agent-3",
            )],
        ),
        legacy("task_moved", vec![moved_notice()]),
        legacy("alert_answered", vec![alert_answered()]),
        Scenario {
            scope: Scope::Native(DEPENDENCY_NOTICE_OPERATION),
            ..native(
                "dependency_notice",
                vec![dependency_notice(DEPENDENCY_NOTICE_OPERATION)],
                false,
            )
        },
        native("user_assignment", vec![user_assignment()], false),
        native("attachment_only", vec![attachment_only()], false),
        Scenario {
            name: "attached_secrets",
            payload: OperationPayload {
                secret_environment: Some(crate::thread::SecretEnvironment::Dev),
                ..payload(vec![secret_message()])
            },
            scope: Scope::Native("op-1"),
            cold: false,
            ask_agent_name: false,
            ask_workspace_name: false,
        },
        Scenario {
            name: "agent_report_to_project_agent",
            payload: OperationPayload {
                tells_sender_context: true,
                ..payload(vec![agent_report()])
            },
            scope: Scope::Native("op-1"),
            cold: false,
            ask_agent_name: false,
            ask_workspace_name: false,
        },
        native("compact_command", vec![compact_command()], false),
        native(
            "compact_among_other_words",
            vec![compact_command(), user_in_thread()],
            false,
        ),
        Scenario {
            name: "first_delivery_asking_a_name",
            ask_agent_name: true,
            ..native("unused", vec![user_in_thread()], false)
        },
    ]
}

/// Whether this run rewrites the goldens. An empty `UPDATE_GOLDENS=` is unset,
/// so a stray export cannot turn every comparison into a write.
fn updating() -> bool {
    std::env::var_os("UPDATE_GOLDENS").is_some_and(|value| !value.is_empty())
}

fn golden_path(harness: &str, scenario: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("src/agent_message/golden")
        .join(harness)
        .join(format!("{scenario}.txt"))
}

/// Compare what `harness` was handed for `scenario` with its golden file, or
/// rewrite the file under `UPDATE_GOLDENS=1`.
pub(crate) fn assert_golden(harness: &str, scenario: &str, actual: &str) {
    let path = golden_path(harness, scenario);
    if updating() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, actual).unwrap();
        return;
    }
    let expected = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    assert_eq!(
        actual,
        expected,
        "{harness}/{scenario} differs from {}",
        path.display()
    );
}

/// Every golden file belongs to a harness and a scenario that still exist,
/// so a renamed scenario cannot leave a stale file behind that pins nothing.
#[test]
fn every_golden_file_is_a_live_scenario() {
    if updating() {
        // The harness tests are rewriting the files alongside this one.
        return;
    }
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/agent_message/golden");
    let names: Vec<&str> = scenarios().iter().map(|scenario| scenario.name).collect();
    for (_, harness) in HARNESSES {
        let mut found: Vec<String> = std::fs::read_dir(root.join(harness))
            .unwrap_or_else(|error| panic!("{harness}: {error}"))
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        found.sort();
        let mut expected: Vec<String> = names.iter().map(|name| format!("{name}.txt")).collect();
        expected.sort();
        assert_eq!(found, expected, "{harness}");
    }
}

/// The terminal harnesses: what lands on the child's stdin for each delivery,
/// paste frame and submit key included, written by each harness's own spec.
/// Each harness runs its scenarios in turn; the harnesses run side by side.
#[tokio::test]
async fn terminal_harnesses_are_handed_their_golden_bytes() {
    tokio::join!(
        hand_over_every_scenario(AgentProvider::Claude, "claude"),
        hand_over_every_scenario(AgentProvider::Codex, "codex"),
        hand_over_every_scenario(AgentProvider::Pi, "pi"),
    );
}

async fn hand_over_every_scenario(provider: AgentProvider, harness: &str) {
    use crate::harness::{AgentSession, Turn};
    use crate::pty::PtySession;
    use std::time::Duration;

    for (index, scenario) in scenarios().into_iter().enumerate() {
        let directory = tempfile::tempdir().unwrap();
        let capture = directory.path().join("stdin.txt");
        let mut spec = capture_spec(provider, directory.path(), &capture);
        if index > 0 {
            // The first scenario uses the provider's real pacing. The rest
            // still exercise the same submit path and compare the exact bytes.
            spec.settle = Duration::ZERO;
            spec.submit_delay = spec.submit_delay.min(Duration::from_millis(1));
        }
        let size = portable_pty::PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        };
        let session = PtySession::spawn(&spec, None, size).unwrap();
        // The child turns paste mode on once its tty is raw.
        assert!(session.ready_within(Duration::from_secs(5)));
        session
            .send_turn(&Turn::new(scenario.prompt(provider)))
            .unwrap();
        let captured = captured_through_submit(&capture).await;
        assert_golden(harness, scenario.name, &captured);
        session.end();
    }
}

/// `provider`'s real launch spec — its submit key, submit delay and settle —
/// with the binary swapped for a shell that puts its tty in raw mode, turns
/// paste mode on, and writes everything it reads to `capture`.
fn capture_spec(
    provider: AgentProvider,
    directory: &std::path::Path,
    capture: &std::path::Path,
) -> crate::pty::HarnessSpec {
    use crate::harness::{harness_for, HarnessContext};
    use crate::models::ModelChoice;
    use crate::orchestrator::SpawnOptions;

    let checkout = directory.join("checkout");
    let state_root = directory.join("state");
    std::fs::create_dir_all(&checkout).unwrap();
    std::fs::create_dir_all(&state_root).unwrap();
    let choice = ModelChoice {
        provider,
        ..ModelChoice::default()
    };
    let options = SpawnOptions {
        cwd: checkout,
        owner_id: "agent-1".to_string(),
        ..SpawnOptions::default()
    };
    let context = HarnessContext {
        channel: crate::config::Channel::Prod,
        state_root,
        bridge_exe: directory.join("unused-bridge"),
        mcp_socket: directory.join("unused-socket"),
    };
    let mut spec = harness_for(provider)
        .spec(&choice, &options, &context)
        .unwrap();
    spec.binary = "sh".to_string();
    spec.args = vec![
        "-c".to_string(),
        "stty raw -echo && printf '\\033[?2004h' && cat > \"$1\"".to_string(),
        "build-stdin-capture".to_string(),
        capture.to_string_lossy().into_owned(),
    ];
    spec.env.clear();
    spec
}

/// What the child has read once its input ends in the submit key (raw, so
/// `\r` arrives as written) and has stopped growing. The deadline only bounds
/// a broken run; a settled read returns as soon as it is stable.
async fn captured_through_submit(capture: &std::path::Path) -> String {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut last = String::new();
    loop {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let contents = std::fs::read_to_string(capture).unwrap_or_default();
        let settled = !contents.is_empty() && contents.ends_with('\r') && contents == last;
        if settled || std::time::Instant::now() > deadline {
            return contents;
        }
        last = contents;
    }
}
