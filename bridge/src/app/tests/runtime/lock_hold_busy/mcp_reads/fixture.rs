//! Seed saved task/comment/review witnesses before any timed work starts.
use super::*;
use crate::harness::installed::{CliProbe, CliReading, Readings};

const COMMENT: &str = "focused #741 saved comment witness";

struct NoInstalledClis;

impl CliProbe for NoInstalledClis {
    fn read(&self, _: &str) -> CliReading {
        CliReading::default()
    }
}

pub(super) struct Fixture {
    workspace: String,
    task: String,
    dependent: String,
    comment: String,
    snapshot: String,
    directory: String,
    router: String,
    project: String,
    coordinator: String,
    history_owner: String,
    history_agent: String,
    blob: Vec<u8>,
}

impl Fixture {
    pub(super) fn example() -> Self {
        Self {
            workspace: "read-workspace".into(),
            task: "read-task".into(),
            dependent: "read-dependent".into(),
            comment: "read-comment".into(),
            snapshot: "read-snapshot".into(),
            directory: "read-directory".into(),
            router: "read-router".into(),
            project: "read-project".into(),
            coordinator: "read-coordinator".into(),
            history_owner: "read-owner".into(),
            history_agent: "read-agent".into(),
            blob: Vec::new(),
        }
    }

    pub(super) fn seed(
        app: &mut AppState,
        workspace: &str,
        task: &str,
        dependent: &str,
        history_owner: &str,
        history_agent: &str,
    ) -> Self {
        let linked = app.handle(req(
            "tasks.waiting_on.add",
            json!({"task_id":dependent,"waiting_on":[task]}),
        ));
        assert_eq!(linked["ok"], true, "{linked}");
        let comment = app.handle(req("tasks.comment", json!({"task_id":task,"body":COMMENT})));
        assert_eq!(comment["ok"], true, "{comment}");
        let saved = crate::app::tests::reviews::legacy_review_reply(
            app,
            json!({"task_id":task,"workspace_id":workspace,"expected_version":0}),
        );
        assert_eq!(saved["ok"], true, "{saved}");
        let snapshot = saved["result"]["review"]["snapshots"]
            .as_array()
            .unwrap()
            .last()
            .unwrap();
        let directory = &snapshot["directories"][0];
        assert_eq!(directory["status"], "git", "{directory}");
        let (_, router) =
            crate::app::tests::routing::router::captured(app, "focused busy read router");
        app.test_install_mcp_token(router.clone(), format!("busy-token-{router}"));
        let project = app.project_at(0).id.clone();
        let (_, coordinator) = crate::app::tests::project_agent::project_agent(app, &project);
        app.test_install_mcp_token(coordinator.clone(), format!("busy-token-{coordinator}"));
        app.cli_readings = Readings::answering_inline(&NoInstalledClis);
        Self {
            workspace: workspace.into(),
            task: task.into(),
            dependent: dependent.into(),
            comment: comment["result"]["comment"]["id"].as_str().unwrap().into(),
            snapshot: snapshot["id"].as_str().unwrap().into(),
            directory: directory["id"].as_str().unwrap().into(),
            router,
            project,
            coordinator,
            history_owner: history_owner.into(),
            history_agent: history_agent.into(),
            blob: std::fs::read(app.project_at(0).repo_path.join("README.md")).unwrap(),
        }
    }

    pub(super) fn cases(&self) -> [BridgeAction; TOOLS.len()] {
        [
            BridgeAction::TrackerTaskDependents {
                task_id: self.task.clone(),
                limit: Some(1),
                cursor: None,
            },
            BridgeAction::SearchConversation {
                query: crate::thread::ConversationQuery {
                    text: Some("Busy request 0:".into()),
                    ..Default::default()
                },
            },
            BridgeAction::TrackerReadReview {
                task_id: self.task.clone(),
                snapshot_id: self.snapshot.clone(),
                directory_id: self.directory.clone(),
                commit: None,
                from_snapshot_id: None,
                limit: None,
                cursor: None,
                mode: crate::reviews::read::ReviewReadMode::Blob,
                path: Some("README.md".into()),
                paths: Vec::new(),
                patch: false,
                range: Some(crate::body_page::FileRange {
                    offset: 0,
                    bytes: 4,
                    raw: None,
                }),
            },
            BridgeAction::TrackerReadComment {
                comment_id: self.comment.clone(),
            },
            BridgeAction::ListWork,
            BridgeAction::ListWorkspaces,
            self.read_conversation(),
            self.get_review(),
            self.get_task(),
            BridgeAction::ListHarnesses,
            BridgeAction::ListWorkspaceAgents {
                workspace_id: self.workspace.clone(),
            },
            BridgeAction::ListProjectAgents,
            BridgeAction::ListProjects,
            BridgeAction::ListProjectSources,
        ]
    }

    pub(super) fn get_task(&self) -> BridgeAction {
        BridgeAction::TrackerGetTask {
            task_id: self.task.clone(),
        }
    }

    pub(super) fn get_review(&self) -> BridgeAction {
        BridgeAction::TrackerGetReview {
            task_id: self.task.clone(),
        }
    }

    pub(super) fn read_conversation(&self) -> BridgeAction {
        BridgeAction::ReadConversation {
            entity_id: self.history_owner.clone(),
            agent_id: Some(self.history_agent.clone()),
            limit: HISTORY_ITEMS,
        }
    }

    pub(super) fn task_list(&self) -> BridgeAction {
        BridgeAction::TrackerListTasks {
            state: None,
            status: None,
            label: None,
            limit: Some(20),
            cursor: None,
        }
    }

    pub(super) fn frame(&self, agent: &str, action: &BridgeAction) -> Value {
        let endpoint = if action.allowed_on(crate::mcp::McpSurface::Router) {
            &self.router
        } else if action.allowed_on(crate::mcp::McpSurface::Coding) {
            agent
        } else {
            &self.coordinator
        };
        json!({"task_id":endpoint,"session_token":format!("busy-token-{endpoint}"),"request":action})
    }

    pub(super) fn assert_reply(&self, action: &BridgeAction, reply: &Value) {
        assert_eq!(reply["ok"], true, "{}: {reply}", action.tool_name());
        let value = &reply["result"];
        match action {
            BridgeAction::TrackerTaskDependents { .. } => {
                assert_contains(&value["blocks"], "task_id", &self.dependent)
            }
            BridgeAction::SearchConversation { .. } => assert_search(value),
            BridgeAction::TrackerReadReview { .. } => self.assert_review_blob(value),
            BridgeAction::TrackerReadComment { .. } => self.assert_comment(value),
            BridgeAction::ListWork => assert_contains(&value["work"], "task_id", &self.task),
            BridgeAction::ListWorkspaces => {
                assert_contains(&value["workspaces"], "workspace_id", &self.workspace)
            }
            BridgeAction::ReadConversation { .. } => self.assert_conversation(value),
            BridgeAction::TrackerGetReview { .. } => {
                assert_contains(&value["review"]["snapshots"], "id", &self.snapshot)
            }
            BridgeAction::TrackerGetTask { .. } => self.assert_task(value),
            BridgeAction::ListHarnesses => assert_nonempty(&value["harnesses"]),
            BridgeAction::ListWorkspaceAgents { .. } => self.assert_workspace_agents(value),
            BridgeAction::ListProjectAgents => self.assert_project_agents(value),
            BridgeAction::ListProjects => {
                assert_contains(&value["projects"], "project_id", &self.project)
            }
            BridgeAction::ListProjectSources => self.assert_project_sources(value),
            BridgeAction::TrackerListTasks { .. } => assert_nonempty(&value["tasks"]),
            _ => panic!("unexpected focused read: {}", action.tool_name()),
        }
    }

    fn assert_review_blob(&self, value: &Value) {
        assert_eq!(
            crate::encoding::b64decode(value["content_b64"].as_str().unwrap()).unwrap(),
            self.blob
        );
    }

    fn assert_comment(&self, value: &Value) {
        assert_eq!(value["comment_id"], self.comment);
        assert_eq!(value["body"], COMMENT);
    }

    fn assert_conversation(&self, value: &Value) {
        assert_eq!(value["agent_id"], self.history_agent);
        assert!(value["transcript"]
            .as_str()
            .unwrap()
            .contains("Busy request 0:"));
    }

    fn assert_task(&self, value: &Value) {
        assert_eq!(value["task"]["id"], self.task);
    }

    fn assert_workspace_agents(&self, value: &Value) {
        assert_eq!(value["workspace_id"], self.workspace);
        assert!(value["agents"].is_array());
    }

    fn assert_project_agents(&self, value: &Value) {
        assert_eq!(value["project_id"], self.project);
        assert_contains(&value["agents"], "id", &self.coordinator);
    }

    fn assert_project_sources(&self, value: &Value) {
        assert_eq!(value["project_id"], self.project);
        assert_nonempty(&value["sources"]);
    }
}

fn assert_search(value: &Value) {
    assert!(value["hits"]
        .as_array()
        .unwrap()
        .iter()
        .any(|hit| hit["excerpt"]
            .as_str()
            .unwrap_or_default()
            .contains("Busy request 0:")));
}

fn assert_nonempty(rows: &Value) {
    assert!(!rows.as_array().unwrap().is_empty());
}

fn assert_contains(rows: &Value, field: &str, expected: &str) {
    assert!(rows
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row[field] == expected));
}
