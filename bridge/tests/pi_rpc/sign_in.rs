use std::path::Path;

use super::{
    add, digest, exact_session, page, post_prompt, prompt_replied, shutdown_bridge, wait_idle,
    wait_until, Bridge, Provider, MODEL,
};
use serde_json::{json, Value};

const UNSIGNED_MODEL: &str = "unsigned/no-login";
const UNKNOWN_MODEL: &str = "mock/unlisted-model";
const UNSENT: &str = "Pi fixture prompt without credentials";
const UNSENT_OPERATION: &str = "op-pi-fixture-signed-out";
const UNKNOWN_OPERATION: &str = "op-pi-fixture-unknown-model";
const LIVE_UNSIGNED_OPERATION: &str = "op-pi-fixture-live-signed-out";
const LIVE_UNKNOWN_OPERATION: &str = "op-pi-fixture-live-unknown-model";
const GUIDANCE: &str = "Sign in to the provider in Pi on this device or choose an available model";
pub(super) const BEFORE_SIGN_OUT: &str = "Pi fixture authenticated before sign-out";
pub(super) const AFTER_SIGN_IN: &str = "Pi fixture explicit send after signing in";
pub(super) const AFTER_CHOICE: &str = "Pi fixture explicit send after changing models";
pub(super) const AFTER_LIVE_SIGN_OUT: &str = "Pi fixture resumed the live agent after sign-out";
pub(super) const AFTER_LIVE_UNKNOWN: &str =
    "Pi fixture resumed the live agent after an unknown model";
pub(super) const AFTER_LIVE_RESTART: &str = "Pi fixture live refusal persisted across restart";

pub(super) fn check(root: &Path, exe: &Path, provider: &Provider, owner: &str) {
    let agent_dir = root.join("pi");
    let models = agent_dir.join("models.json");
    let mut config: Value = serde_json::from_slice(&std::fs::read(&models).unwrap()).unwrap();
    config["providers"]["unsigned"] = json!({
        "api":"openai-completions", "baseUrl":format!("{}/v1", provider.address),
        "models":[{"id":"no-login", "reasoning":true, "contextWindow":100000, "maxTokens":2048}]
    });
    std::fs::write(&models, config.to_string()).unwrap();
    let credentials = agent_dir.join("auth.json");
    let sign_in = || {
        std::fs::write(
            &credentials,
            json!({"unsigned":{"type":"api_key","key":"synthetic-unsigned-fixture"}}).to_string(),
        )
        .unwrap();
    };
    sign_in();

    let bridge = Bridge::boot_native(root, exe.to_path_buf());
    let agent = add(
        &bridge,
        owner,
        "Sign-in fixture",
        "pi_rpc",
        Some(UNSIGNED_MODEL),
        None,
    );
    let switcher = add(
        &bridge,
        owner,
        "Model-choice fixture",
        "pi_rpc",
        Some(UNSIGNED_MODEL),
        Some("low"),
    );
    prompt_replied(
        &bridge,
        owner,
        &agent,
        "op-pi-fixture-signed-in",
        BEFORE_SIGN_OUT,
    );
    let state = digest(&bridge, owner, &agent);
    let effort = state["active_effort"].as_str().unwrap();
    wait_idle(&bridge, owner, &agent, UNSIGNED_MODEL, effort);
    assert_eq!(provider.first(BEFORE_SIGN_OUT).model, "no-login");
    let session = exact_session(root, &agent);
    shutdown_bridge(bridge, root);
    std::fs::remove_file(&credentials).unwrap();

    let bridge = Bridge::boot_native(root, exe.to_path_buf());
    let calls = provider.total();
    assert_send_refused(&bridge, owner, &agent, UNSENT_OPERATION, UNSIGNED_MODEL);
    assert_start_guidance(&bridge, owner, &agent, UNSIGNED_MODEL);
    bridge.ok("agent.start", json!({"id":owner, "agent_id":switcher}));
    assert_start_guidance(&bridge, owner, &switcher, UNSIGNED_MODEL);
    bridge.ok(
        "agent.choose",
        json!({"entity_id":owner,"agent_id":switcher,"model":UNKNOWN_MODEL,"effort":"low"}),
    );
    assert_send_refused(&bridge, owner, &switcher, UNKNOWN_OPERATION, UNKNOWN_MODEL);
    assert_start_guidance(&bridge, owner, &switcher, UNKNOWN_MODEL);
    assert_eq!(
        provider.total(),
        calls,
        "an unavailable selection reached a provider"
    );

    bridge.ok(
        "agent.choose",
        json!({"entity_id":owner,"agent_id":switcher,"model":MODEL,"effort":"low"}),
    );
    post_prompt(&bridge, owner, &switcher, UNKNOWN_OPERATION, UNSENT);
    prompt_replied(
        &bridge,
        owner,
        &switcher,
        "op-pi-fixture-sign-in-switch",
        AFTER_CHOICE,
    );
    wait_idle(&bridge, owner, &switcher, MODEL, "low");
    assert_eq!(provider.first(AFTER_CHOICE).model, "org/mock:model");
    assert_eq!(provider.count(AFTER_CHOICE), 1);
    assert!(digest(&bridge, owner, &switcher)["start_error"].is_null());
    eprintln!("Pi fixture: live model refusals and explicit recovery");
    let live_refusals = check_live_refusals(&bridge, provider, owner, &switcher);

    sign_in();
    post_prompt(&bridge, owner, &agent, UNSENT_OPERATION, UNSENT);
    prompt_replied(
        &bridge,
        owner,
        &agent,
        "op-pi-fixture-sign-in-retry",
        AFTER_SIGN_IN,
    );
    wait_idle(&bridge, owner, &agent, UNSIGNED_MODEL, effort);
    assert_eq!(provider.first(AFTER_SIGN_IN).model, "no-login");
    assert_eq!(provider.count(AFTER_SIGN_IN), 1);
    assert_eq!(
        provider.total(),
        calls + 4,
        "a refused prompt replayed or used a fallback model"
    );
    assert!(digest(&bridge, owner, &agent)["start_error"].is_null());
    assert_eq!(exact_session(root, &agent), session);
    shutdown_bridge(bridge, root);

    let bridge = Bridge::boot_native(root, exe.to_path_buf());
    check_live_restart(&bridge, provider, owner, &switcher, &live_refusals);
    shutdown_bridge(bridge, root);
}

fn check_live_refusals(
    bridge: &Bridge,
    provider: &Provider,
    owner: &str,
    agent: &str,
) -> Vec<(&'static str, Value)> {
    let calls_before = provider.total();
    let live = wait_idle(bridge, owner, agent, MODEL, "low");
    assert!(live["surface_session_generation"].is_string());
    let mut refusals = Vec::new();
    for (offset, (model, operation, recovery_operation, recovery)) in [
        (
            UNSIGNED_MODEL,
            LIVE_UNSIGNED_OPERATION,
            "op-pi-fixture-live-sign-in-retry",
            AFTER_LIVE_SIGN_OUT,
        ),
        (
            UNKNOWN_MODEL,
            LIVE_UNKNOWN_OPERATION,
            "op-pi-fixture-live-choice-retry",
            AFTER_LIVE_UNKNOWN,
        ),
    ]
    .into_iter()
    .enumerate()
    {
        bridge.ok(
            "agent.choose",
            json!({"entity_id":owner,"agent_id":agent,"model":model,"effort":"low"}),
        );
        let original = assert_send_refused(bridge, owner, agent, operation, model);
        let state = wait_idle(bridge, owner, agent, MODEL, "low");
        assert_eq!(
            state["surface_session_generation"],
            live["surface_session_generation"]
        );
        assert_eq!(
            provider.total(),
            calls_before + offset,
            "live refusal reached a provider"
        );

        bridge.ok(
            "agent.choose",
            json!({"entity_id":owner,"agent_id":agent,"model":MODEL,"effort":"low"}),
        );
        post_prompt(bridge, owner, agent, operation, UNSENT);
        prompt_replied(bridge, owner, agent, recovery_operation, recovery);
        wait_idle(bridge, owner, agent, MODEL, "low");
        assert_eq!(provider.count(recovery), 1);
        assert_eq!(provider.total(), calls_before + offset + 1);
        assert_eq!(
            assert_failed_delivery(bridge, owner, agent, operation),
            original
        );
        refusals.push((operation, original));
    }
    refusals
}

fn check_live_restart(
    bridge: &Bridge,
    provider: &Provider,
    owner: &str,
    agent: &str,
    refusals: &[(&str, Value)],
) {
    let calls = provider.total();
    for (operation, original) in refusals {
        assert_eq!(
            &assert_failed_delivery(bridge, owner, agent, operation),
            original
        );
        post_prompt(bridge, owner, agent, operation, UNSENT);
    }
    prompt_replied(
        bridge,
        owner,
        agent,
        "op-pi-fixture-live-restart",
        AFTER_LIVE_RESTART,
    );
    wait_idle(bridge, owner, agent, MODEL, "low");
    assert_eq!(provider.count(AFTER_LIVE_RESTART), 1);
    assert_eq!(provider.total(), calls + 1);
    for (operation, original) in refusals {
        assert_eq!(
            &assert_failed_delivery(bridge, owner, agent, operation),
            original
        );
    }
}

fn assert_start_guidance(bridge: &Bridge, owner: &str, agent: &str, model: &str) {
    let state = wait_until(
        "the signed-out selection did not report a start error",
        || digest(bridge, owner, agent),
        |state| state["start_error"].is_string(),
    );
    assert_eq!(state["model"], model);
    assert!(
        state["start_error"].as_str().unwrap().contains(GUIDANCE),
        "{state}"
    );
}

fn assert_send_refused(
    bridge: &Bridge,
    owner: &str,
    agent: &str,
    operation: &str,
    model: &str,
) -> Value {
    post_prompt(bridge, owner, agent, operation, UNSENT);
    let receipt = assert_failed_delivery(bridge, owner, agent, operation);
    assert_eq!(digest(bridge, owner, agent)["model"], model);
    receipt
}

fn assert_failed_delivery(bridge: &Bridge, owner: &str, agent: &str, operation: &str) -> Value {
    let receipt = wait_until(
        "Pi did not settle the refused post with an operation error",
        || {
            bridge.ok(
                "thread.operation",
                json!({
                "entity_id":owner, "agent_id":agent, "operation_id":operation,
                    }),
            )
        },
        |receipt| receipt["operation_error"].is_string(),
    );
    assert_eq!(receipt["status"], "delivered", "{receipt}");
    assert!(
        receipt["operation_error"]
            .as_str()
            .unwrap()
            .contains(GUIDANCE),
        "{receipt}"
    );
    wait_until(
        "the refused post was not marked failed in chat",
        || page(bridge, owner, agent),
        |page| {
            let mut posts = page["items"].as_array().unwrap().iter().filter(|item| {
                item["data"]["operation_id"] == operation && item["data"]["role"] == "user"
            });
            posts
                .next()
                .is_some_and(|post| post["data"]["delivery_status"] == "failed")
                && posts.next().is_none()
        },
    );
    receipt
}
