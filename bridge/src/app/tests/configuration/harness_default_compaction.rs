//! The harness default: what a fresh device uses, what any scope may choose
//! over a numeric parent, and what a client that only knows the legacy scalar
//! must not undo by echoing it.

use super::compaction_policy_scopes::{
    all_cells, assert_harness_default, assert_policy, call, config_on_disk, named_workspace,
    plain_project, policy_agent, scope_app, workspace_owner,
};
use super::*;
use crate::compaction::{CompactionScope, CompactionSource};

const LEGACY_SCALAR: u64 = 200_000;

fn all_harnesses(value: Value) -> Value {
    let mut map = json!({});
    for provider in AgentProvider::ALL {
        map[provider.wire_id()] = value.clone();
    }
    map
}

fn set(state: &mut AppState, params: Value) -> Value {
    call(state, "settings.set", params)
}

fn device_policy(state: &mut AppState) -> Value {
    call(state, "settings.get", json!({}))["compaction_thresholds"].clone()
}

/// The device policy now, and again from a bridge that only has the file.
fn assert_device_policy(state: &mut AppState, root: &Path, expected: &Value) {
    assert_eq!(&device_policy(state), expected, "before a reload");
    assert_eq!(
        &device_policy(&mut scope_app(root)),
        expected,
        "after a reload"
    );
}

/// Harness default everywhere but Claude and Pi, which hold numbers.
fn mixed_policy() -> Value {
    let mut mixed = all_harnesses(json!("harness_default"));
    mixed["claude"] = json!(300_000);
    mixed["pi"] = json!(120_000);
    mixed
}

fn mixed_device(root: &Path) -> AppState {
    let mut state = scope_app(root);
    set(
        &mut state,
        json!({"compaction_thresholds": {"claude": 300_000, "pi": 120_000}}),
    );
    state
}

/// What a client that knows no per-harness thresholds sends when it saves one
/// changed setting by posting back every setting it read.
fn whole_settings_echo(state: &mut AppState) -> Value {
    let read = call(state, "settings.get", json!({}));
    let mut echo = json!({"watch_agent_filed_tasks": true});
    for key in [
        "default_harness",
        "agent_modes",
        "isolation",
        "role_models",
        "compact_above_tokens",
    ] {
        echo[key] = read[key].clone();
    }
    assert_eq!(echo["compact_above_tokens"], LEGACY_SCALAR);
    echo
}

#[test]
fn a_fresh_device_defers_to_every_harness_and_an_unrelated_save_keeps_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = scope_app(dir.path());
    let expected = all_harnesses(json!("harness_default"));
    assert_device_policy(&mut state, dir.path(), &expected);
    let saved = set(&mut state, json!({"watch_agent_filed_tasks": true}));
    assert_eq!(saved["compact_above_tokens"], LEGACY_SCALAR);
    assert_device_policy(&mut state, dir.path(), &expected);
}

#[test]
fn a_legacy_echo_of_the_unchanged_scalar_keeps_harness_defaults() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = scope_app(dir.path());
    let expected = all_harnesses(json!("harness_default"));
    set(
        &mut state,
        json!({"watch_agent_filed_tasks": true, "compact_above_tokens": LEGACY_SCALAR}),
    );
    assert_device_policy(&mut state, dir.path(), &expected);
    let echo = whole_settings_echo(&mut state);
    let saved = set(&mut state, echo);
    assert_eq!(saved["watch_agent_filed_tasks"], true);
    assert_device_policy(&mut state, dir.path(), &expected);
}

#[test]
fn a_legacy_echo_of_the_unchanged_scalar_keeps_a_mixed_policy() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = mixed_device(dir.path());
    let echo = whole_settings_echo(&mut state);
    set(&mut state, echo);
    assert_device_policy(&mut state, dir.path(), &mixed_policy());
    let mut restarted = scope_app(dir.path());
    let echo = whole_settings_echo(&mut restarted);
    set(&mut restarted, echo);
    assert_device_policy(&mut restarted, dir.path(), &mixed_policy());
}

#[test]
fn a_scalar_sent_alone_is_deliberate_even_when_it_repeats_the_reported_value() {
    let expected = all_harnesses(json!(LEGACY_SCALAR));
    for open in [scope_app, mixed_device] {
        let dir = tempfile::tempdir().unwrap();
        let mut state = open(dir.path());
        set(&mut state, json!({"compact_above_tokens": LEGACY_SCALAR}));
        assert_device_policy(&mut state, dir.path(), &expected);
    }
}

#[test]
fn a_changed_scalar_is_deliberate_alongside_other_settings() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = mixed_device(dir.path());
    let mut echo = whole_settings_echo(&mut state);
    echo["compact_above_tokens"] = json!(250_000);
    let saved = set(&mut state, echo);
    assert_eq!(saved["compact_above_tokens"], 250_000);
    assert_device_policy(&mut state, dir.path(), &all_harnesses(json!(250_000)));
}

#[test]
fn explicit_harness_choices_apply_alongside_other_settings() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = scope_app(dir.path());
    let saved = set(
        &mut state,
        json!({
            "watch_agent_filed_tasks": true,
            "compaction_thresholds": {"claude": LEGACY_SCALAR, "pi": 120_000},
        }),
    );
    assert_eq!(saved["compact_above_tokens"], LEGACY_SCALAR);
    let mut expected = all_harnesses(json!("harness_default"));
    expected["claude"] = json!(LEGACY_SCALAR);
    expected["pi"] = json!(120_000);
    assert_device_policy(&mut state, dir.path(), &expected);
}

#[test]
fn a_harness_default_overrides_a_numeric_parent_at_every_scope() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = scope_app(dir.path());
    let (project, _) = plain_project(&mut state, dir.path(), "source");
    let workspace = named_workspace(&mut state, &project, "working");
    let owner = workspace_owner(&mut state, &workspace);
    let agent = policy_agent(&mut state, &owner, AgentProvider::Claude);
    let deferred = json!({"claude": "harness_default"});
    let numeric = |tokens: u64| json!({"claude": tokens});

    set(
        &mut state,
        json!({"compaction_thresholds": numeric(300_000)}),
    );
    assert_policy(&state, &owner, &agent, 300_000, CompactionSource::Device);

    call(
        &mut state,
        "project.set_compaction",
        json!({"project_id": project, "compaction_thresholds": deferred}),
    );
    let from_project = CompactionSource::Project(project.clone());
    assert_harness_default(&state, &owner, &agent, from_project.clone());

    call(
        &mut state,
        "workspace.set_compaction",
        json!({"workspace_id": workspace, "compaction_thresholds": numeric(150_000)}),
    );
    let from_workspace = CompactionSource::Workspace(workspace.clone());
    assert_policy(&state, &owner, &agent, 150_000, from_workspace.clone());

    let conversation = |state: &mut AppState, limit: Value| {
        call(
            state,
            "conversation.settings",
            json!({"entity_id": owner, "agent_id": agent, "max_context_tokens": limit}),
        )
    };
    let chosen = conversation(&mut state, json!("harness_default"));
    assert_eq!(chosen["max_context_tokens"], "harness_default");
    assert_eq!(chosen["compact_at_tokens"], Value::Null);
    let from_conversation = CompactionSource::Conversation(agent.clone());
    assert_harness_default(&state, &owner, &agent, from_conversation);

    // Clearing inherits again, which is not the same as the harness default.
    let cleared = conversation(&mut state, Value::Null);
    assert_eq!(cleared["max_context_tokens"], Value::Null);
    assert_eq!(cleared["compact_at_tokens"], 150_000);
    assert_policy(&state, &owner, &agent, 150_000, from_workspace.clone());

    call(
        &mut state,
        "workspace.set_compaction",
        json!({"workspace_id": workspace, "compaction_thresholds": deferred}),
    );
    assert_harness_default(&state, &owner, &agent, from_workspace);
    call(
        &mut state,
        "workspace.set_compaction",
        json!({"workspace_id": workspace, "compaction_thresholds": {"claude": null}}),
    );
    assert_harness_default(&state, &owner, &agent, from_project);
}

#[test]
fn harness_defaults_reload_at_every_scope_and_leave_numeric_maps_numeric() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = scope_app(dir.path());
    let (project, _) = plain_project(&mut state, dir.path(), "source");
    let workspace = named_workspace(&mut state, &project, "working");
    let scopes = [
        CompactionScope::Device,
        CompactionScope::Project(project.clone()),
        CompactionScope::Workspace(workspace.clone()),
    ];
    let patch = json!({"claude": "harness_default", "pi": 120_000});
    for scope in &scopes {
        state
            .patch_compaction_thresholds(scope.clone(), &all_cells(None))
            .unwrap();
        state
            .patch_compaction_thresholds(scope.clone(), &patch)
            .unwrap();
    }

    // An older bridge refuses to start on a word in a numeric map, so the
    // choice it cannot read is stored beside the map instead.
    let disk = config_on_disk(dir.path());
    let numeric = json!({"pi": 120_000});
    let deferred = json!(["claude"]);
    let stored_project = &disk["projects"][0];
    for (map, list) in [
        (
            &disk["compaction_thresholds"],
            &disk["compaction_harness_defaults"],
        ),
        (
            &stored_project["compaction_thresholds"],
            &stored_project["compaction_harness_defaults"],
        ),
        (
            &disk["workspace_compaction_thresholds"][&workspace],
            &disk["workspace_compaction_harness_defaults"][&workspace],
        ),
    ] {
        assert_eq!(map, &numeric);
        assert_eq!(list, &deferred);
    }

    let restarted = scope_app(dir.path());
    for scope in &scopes {
        assert_eq!(
            restarted.compaction_thresholds(scope).unwrap().read_value(),
            patch,
            "{scope:?}"
        );
    }
}
