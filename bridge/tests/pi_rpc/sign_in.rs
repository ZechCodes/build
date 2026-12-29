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
const GUIDANCE: &str = "Sign in to the provider in Pi on this device or choose an available model";
pub(super) const BEFORE_SIGN_OUT: &str = "Pi fixture authenticated before sign-out";
pub(super) const AFTER_SIGN_IN: &str = "Pi fixture explicit send after signing in";
pub(super) const AFTER_CHOICE: &str = "Pi fixture explicit send after changing models";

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
    bridge.ok("agent.start", json!({"id":owner, "agent_id":switcher}));
    assert_start_guidance(&bridge, owner, &switcher, UNSIGNED_MODEL);
    bridge.ok(
        "agent.choose",
        json!({"entity_id":owner,"agent_id":switcher,"model":UNKNOWN_MODEL,"effort":"low"}),
    );
    assert_send_refused(&bridge, owner, &switcher, UNKNOWN_OPERATION, UNKNOWN_MODEL);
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
        calls + 2,
        "a refused prompt replayed or used a fallback model"
    );
    assert!(digest(&bridge, owner, &agent)["start_error"].is_null());
    assert_eq!(exact_session(root, &agent), session);
    shutdown_bridge(bridge, root);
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

fn assert_send_refused(bridge: &Bridge, owner: &str, agent: &str, operation: &str, model: &str) {
    post_prompt(bridge, owner, agent, operation, UNSENT);
    let receipt = wait_until(
        "the signed-out post did not settle",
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
        "the signed-out post was not marked failed in chat",
        || page(bridge, owner, agent),
        |page| {
            page["items"].as_array().unwrap().iter().any(|item| {
                item["data"]["operation_id"] == operation
                    && item["data"]["delivery_status"] == "failed"
            })
        },
    );
    assert_start_guidance(bridge, owner, agent, model);
}
