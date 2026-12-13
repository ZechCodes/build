//! An agent's own webhooks over MCP (#1519): the hook targets the calling
//! agent in its own project, no reply carries a credential, and both tools
//! are refused while webhooks are withheld.

use std::sync::{Arc, Mutex};

use super::project_agent::added_project;
use super::project_coordinator::{a_repo, a_state_root, add_worker, booted, ensure};
use super::*;
use crate::mcp::BridgeAction;
use crate::store::webhook_inbox::WebhookTarget;
use crate::webhook_controls::{
    CallList, ControlError, CreatedHook, HookDeletion, HookList, HookRequest, IssuedCredential,
    WebhookChangeFeed, WebhookChanges, WebhookSettings, CREDENTIAL_HEADER,
};

#[derive(Default)]
struct AgentHooks {
    feed: WebhookChangeFeed,
    asked: Mutex<Vec<Value>>,
    refuse: Option<ControlError>,
}

impl AgentHooks {
    fn note(&self, asked: Value) -> Result<(), ControlError> {
        self.asked.lock().unwrap().push(asked);
        self.refuse.map_or(Ok(()), Err)
    }

    fn asked(&self) -> Vec<Value> {
        self.asked.lock().unwrap().clone()
    }
}

fn target(target: &WebhookTarget) -> Value {
    json!([target.entity_id, target.agent_id])
}

impl WebhookSettings for AgentHooks {
    fn device_id(&self) -> &str {
        "dev-1"
    }

    fn changes(&self) -> WebhookChanges {
        self.feed.subscribe()
    }

    fn list(
        &self,
        _: Option<&str>,
        _: Option<&str>,
        _: u32,
        _: &std::collections::HashMap<String, String>,
    ) -> Result<HookList, ControlError> {
        unreachable!("settings reads are not agent tools")
    }

    fn calls(&self, _: &str, _: Option<&str>, _: u32) -> Result<CallList, ControlError> {
        unreachable!("settings reads are not agent tools")
    }

    fn delete(&self, _: &str, _: u64, _: &str) -> Result<HookDeletion, ControlError> {
        unreachable!("an agent deletes only through delete_own")
    }

    fn rotate(
        &self,
        _: &str,
        _: crate::http::hosted::webhook_device::RotationMode,
        _: &str,
    ) -> Result<IssuedCredential, ControlError> {
        unreachable!("no agent ever rotates a credential")
    }

    fn register(&self, request: HookRequest, _now_ms: u64) -> Result<CreatedHook, ControlError> {
        self.note(json!({"register": {
            "project_id": request.project_id,
            "target": target(&request.target),
            "script": request.script,
            "label": request.label,
        }}))?;
        Ok(CreatedHook {
            hook_id: "hk_new".into(),
            endpoint: "https://build.example/api/webhooks/calls".into(),
            header_name: CREDENTIAL_HEADER,
            created: true,
        })
    }

    fn delete_own(
        &self,
        owner: &WebhookTarget,
        hook_id: &str,
        operation_id: &str,
    ) -> Result<HookDeletion, ControlError> {
        self.note(json!({"delete_own": [target(owner), hook_id, operation_id]}))?;
        Ok(HookDeletion {
            hook_id: hook_id.into(),
            cancelled_pending: 2,
            revoked_at_ms: 1_800_000_610_000,
            revision: 8,
        })
    }

    fn target_removed(&self, removed: &WebhookTarget) -> Result<Vec<String>, ControlError> {
        self.note(json!({"target_removed": target(removed)}))?;
        Ok(Vec::new())
    }

    fn entity_removed(&self, entity_id: &str) -> Result<Vec<String>, ControlError> {
        self.note(json!({"entity_removed": entity_id}))?;
        Ok(Vec::new())
    }
}

struct Project {
    _home: tempfile::TempDir,
    _root: tempfile::TempDir,
    state: AppState,
    project_id: String,
    owner: String,
    worker: String,
}

fn project_with(hooks: Arc<AgentHooks>, webhooks: bool) -> Project {
    let (home, repo) = a_repo();
    let (root, state_root) = a_state_root();
    let mut state = booted(&state_root).with_webhook_settings(hooks);
    state.set_webhooks_for_test(webhooks);
    let project_id = added_project(&mut state, &repo);
    let owner = ensure(&mut state, &project_id);
    let worker = add_worker(&mut state, &owner, json!({}));
    Project {
        _home: home,
        _root: root,
        state,
        project_id,
        owner,
        worker,
    }
}

fn create() -> BridgeAction {
    BridgeAction::CreateWebhook {
        label: "CI results".into(),
        script: "/srv/hooks/ci.sh".into(),
    }
}

fn delete() -> BridgeAction {
    BridgeAction::DeleteWebhook {
        hook_id: "hk_1".into(),
    }
}

#[tokio::test]
async fn a_hook_targets_the_calling_agent_in_its_own_project() {
    let hooks = Arc::new(AgentHooks::default());
    let mut fx = project_with(hooks.clone(), true);

    let created = fx
        .state
        .agent_action(&fx.owner, &fx.worker, create())
        .unwrap();

    assert_eq!(
        hooks.asked(),
        [json!({"register": {
            "project_id": fx.project_id,
            "target": [fx.owner, fx.worker],
            "script": "/srv/hooks/ci.sh",
            "label": "CI results",
        }})]
    );
    assert_eq!(
        created,
        json!({
            "hook_id": "hk_new",
            "endpoint": "https://build.example/api/webhooks/calls",
            "header_name": "X-Build-Webhook-Token",
            "created": true,
            "credential": "The user gets this hook's credential once, from Settings, Webhooks. It is never shown to agents.",
        })
    );
}

#[tokio::test]
async fn an_agent_deletes_as_itself_under_one_retryable_operation() {
    let hooks = Arc::new(AgentHooks::default());
    let mut fx = project_with(hooks.clone(), true);

    let first = fx
        .state
        .agent_action(&fx.owner, &fx.worker, delete())
        .unwrap();
    let again = fx
        .state
        .agent_action(&fx.owner, &fx.worker, delete())
        .unwrap();

    let asked = json!({"delete_own": [[fx.owner, fx.worker], "hk_1", "agent-delete-hk_1"]});
    assert_eq!(hooks.asked(), [asked.clone(), asked]);
    assert_eq!(first, again);
    assert_eq!(
        first,
        json!({
            "hook_id": "hk_1",
            "state": "revoked",
            "cancelled_pending": 2,
            "revoked_at_ms": 1_800_000_610_000u64,
        })
    );
}

#[tokio::test]
async fn both_tools_are_refused_while_webhooks_are_withheld() {
    let hooks = Arc::new(AgentHooks::default());
    let mut fx = project_with(hooks.clone(), false);

    for action in [create(), delete()] {
        let refused = fx
            .state
            .agent_action(&fx.owner, &fx.worker, action)
            .unwrap_err();
        assert_eq!(refused, "Webhooks are not supported");
    }
    assert!(hooks.asked().is_empty());
}

#[tokio::test]
async fn a_refusal_names_what_went_wrong_without_blaming_the_agent() {
    let hooks = Arc::new(AgentHooks {
        refuse: Some(ControlError::Unsupported),
        ..AgentHooks::default()
    });
    let mut fx = project_with(hooks, true);

    let refused = fx
        .state
        .agent_action(&fx.owner, &fx.worker, create())
        .unwrap_err();
    assert_eq!(
        refused,
        "webhook handler scripts cannot run on this machine"
    );
}

#[tokio::test]
async fn removing_an_agent_retires_the_hooks_that_target_it_even_while_withheld() {
    let hooks = Arc::new(AgentHooks::default());
    let mut fx = project_with(hooks.clone(), false);

    fx.state
        .agent_remove(&json!({"entity_id": fx.owner, "agent_id": fx.worker}))
        .unwrap();

    assert_eq!(
        hooks.asked(),
        [json!({"target_removed": [fx.owner, fx.worker]})]
    );
}

#[tokio::test]
async fn a_failed_cleanup_never_blocks_removing_the_agent() {
    let hooks = Arc::new(AgentHooks {
        refuse: Some(ControlError::Store),
        ..AgentHooks::default()
    });
    let mut fx = project_with(hooks.clone(), true);

    let removed = fx
        .state
        .agent_remove(&json!({"entity_id": fx.owner, "agent_id": fx.worker}))
        .unwrap();

    assert_eq!(removed["agent_id"], fx.worker);
    assert_eq!(hooks.asked().len(), 1);
}

#[tokio::test]
async fn forgetting_a_run_retires_every_hook_its_agents_held() {
    let hooks = Arc::new(AgentHooks::default());
    let mut fx = project_with(hooks.clone(), true);

    fx.state.forget_run(&fx.owner);

    assert_eq!(hooks.asked(), [json!({"entity_removed": fx.owner})]);
}
