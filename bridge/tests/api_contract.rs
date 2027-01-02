//! The wire contract, as `fixtures/api/` states it (wire spec Part 2, step
//! 2.3): every fixture's `params` parses into the typed params of the method
//! it names, its `result` round-trips through the typed result unchanged, every
//! method `api::v1` serves has a fixture, every fixture names a method the
//! bridge serves, and `API_VERSION` is what `versions.json` calls current.
//!
//! The SPA reads the same files (`spa/test/apiContract.test.js`), so a shape
//! change is one edit both ends are held to.

use build_bridge::api::v1;
use build_bridge::api::{
    capabilities, API_VERSION, FEATURE_CAPABILITIES, LEGACY_METHODS, QA_METHODS,
    UNADVERTISED_CAPABILITIES,
};
use build_bridge::changes;
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

fn fixtures_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/api")
}

fn read_json(path: &Path) -> Value {
    let text = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// Every `fixtures/api/v1/<method>.json`, keyed by the method the file names.
fn method_fixtures() -> Vec<(String, Value)> {
    let dir = fixtures_root().join("v1");
    let mut fixtures: Vec<(String, Value)> = std::fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("{}: {e}", dir.display()))
        .map(|entry| entry.expect("readable entry").path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .filter(|path| {
            path.file_stem()
                .is_some_and(|stem| stem != "events" && stem != "writes.progress")
        })
        .map(|path| {
            let fixture = read_json(&path);
            let method = fixture["method"]
                .as_str()
                .unwrap_or_else(|| panic!("{}: no method", path.display()))
                .to_string();
            let stem = path.file_stem().unwrap().to_string_lossy().into_owned();
            assert_eq!(
                stem,
                method,
                "{}: file is named after its method",
                path.display()
            );
            (method, fixture)
        })
        .collect();
    fixtures.sort_by(|a, b| a.0.cmp(&b.0));
    fixtures
}

#[test]
fn api_version_is_what_versions_json_calls_current() {
    let versions = read_json(&fixtures_root().join("versions.json"));
    assert_eq!(versions["current"], API_VERSION);
    let major: u64 = API_VERSION.split('.').next().unwrap().parse().unwrap();
    let supported: Vec<u64> = versions["supported_majors"]
        .as_array()
        .expect("supported_majors is a list")
        .iter()
        .map(|v| v.as_u64().expect("a major"))
        .collect();
    assert!(supported.contains(&major), "{supported:?} lacks {major}");
    assert!(versions["deprecated"].is_array());
}

#[test]
fn environments_read_wire_is_additive_and_advertised() {
    assert_eq!(API_VERSION, "3.97.0");
    assert!(capabilities(false).contains(&"environments"));
    assert!(capabilities(false).contains(&"environments.create"));
    assert!(capabilities(false).contains(&"projects.addedSources"));
    assert!(capabilities(false).contains(&"environment.list"));

    let environment = read_json(&fixtures_root().join("v1/environment.list.json"));
    let rows = &environment["result"]["environments"];
    let row = &rows[0];
    assert_environment_fixture_row(row);
    assert_fixture_result_round_trips("environment.list", &environment["result"]);

    let board = read_json(&fixtures_root().join("v1/board.list.json"));
    assert_eq!(board["result"]["environments"], *rows);
    assert_fixture_result_round_trips("board.list", &board["result"]);

    let project = read_json(&fixtures_root().join("v1/project.list.json"));
    let project_row = &project["result"]["projects"][0];
    assert_project_environment_fixture_row(project_row, row);
    assert_fixture_result_round_trips("project.list", &project["result"]);

    assert_workspace_environment_fixture("workspace.list", "/workspaces/0", row);
    assert_workspace_environment_fixture("workspace.get", "", row);
}

fn assert_environment_fixture_row(row: &Value) {
    assert_required_fixture_row_fields(
        row,
        "environment",
        &[
            "environment_id",
            "name",
            "home_path",
            "is_git",
            "base_branch",
            "sources",
            "isolation",
            "isolation_effective",
            "project_ids",
            "device",
        ],
    );
    assert_eq!(row["project_ids"], serde_json::json!(["proj-1"]));
    assert!(row["sources"].is_array());
    assert!(row["device"].is_string());
}

fn assert_project_environment_fixture_row(project: &Value, environment: &Value) {
    assert_required_fixture_row_fields(
        project,
        "project",
        &[
            "environment_id",
            "environment_name",
            "project_key",
            "diverged",
            "device",
            "open_tasks",
            "total_tasks",
            "workspaces",
            "sources",
        ],
    );
    assert_eq!(project["environment_id"], environment["environment_id"]);
    assert_eq!(project["environment_name"], environment["name"]);
    assert_eq!(project["path"], environment["home_path"]);
    assert_eq!(project["diverged"], false);
}

fn assert_required_fixture_row_fields(row: &Value, kind: &str, fields: &[&str]) {
    for field in fields {
        assert!(row.get(*field).is_some(), "{kind} row lacks {field}");
    }
}

fn assert_fixture_result_round_trips(method: &str, result: &Value) {
    let (_, handler) = v1::methods()
        .iter()
        .find(|(name, _)| *name == method)
        .unwrap();
    assert_eq!(
        handler.round_trip_result(result).unwrap(),
        *result,
        "{method}"
    );
}

fn assert_workspace_environment_fixture(method: &str, pointer: &str, environment: &Value) {
    let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
    assert_eq!(
        fixture["result"].pointer(pointer).unwrap()["environment_id"],
        environment["environment_id"],
        "{method}"
    );
    assert_fixture_result_round_trips(method, &fixture["result"]);
    for example in fixture["examples"].as_array().into_iter().flatten() {
        assert_eq!(
            example["result"].pointer(pointer).unwrap()["environment_id"],
            environment["environment_id"],
            "{method}: example"
        );
        assert_fixture_result_round_trips(method, &example["result"]);
    }
}

#[test]
fn scoped_sync_wire_advertises_complete_device_projection() {
    assert_eq!(API_VERSION, "3.97.0");
    let methods: BTreeSet<_> = v1::methods().iter().map(|(name, _)| *name).collect();
    for method in ["sync.head", "sync.snapshot", "sync.changes"] {
        assert!(methods.contains(method), "missing typed {method}");
    }
    let advertised: BTreeSet<_> = capabilities(false).into_iter().collect();
    assert!(advertised.contains("sync.projectTasks"));
    assert!(advertised.contains("sync.task"));
    assert!(advertised.contains("sync.device"));

    for method in ["sync.head", "sync.snapshot", "sync.changes"] {
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        let handler = &v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap()
            .1;
        for example in fixture["examples"].as_array().unwrap() {
            handler.parse_params(&example["params"]).unwrap();
            assert_eq!(
                handler.round_trip_result(&example["result"]).unwrap(),
                example["result"],
                "{method}: resync fixture"
            );
        }
        let mut device = fixture["params"].clone();
        device["scope"] = serde_json::json!({"kind":"device"});
        handler.parse_params(&device).unwrap();
        device["scope"] = serde_json::json!({"kind":"unknown_device"});
        assert!(
            handler.parse_params(&device).is_err(),
            "unknown scopes must stay closed"
        );
    }
    let snapshot = read_json(&fixtures_root().join("v1/sync.snapshot.json"));
    assert_eq!(
        snapshot["result"]["records"][0]["selection"]["pending_present"],
        true
    );
    assert_eq!(
        snapshot["result"]["records"][0]["row"]["task"]["assignee"]["agent_id"],
        "Actual\0suffix"
    );
}

#[test]
fn bounded_task_timeline_is_an_explicit_additive_contract() {
    let fixture = read_json(&fixtures_root().join("v1/tasks.get.json"));
    assert_eq!(fixture["timeline_paging"]["since"], "3.35.0");
    assert_eq!(
        fixture["timeline_paging"]["capability"],
        "tasks.timelinePaged"
    );
    assert!(capabilities(false).contains(&"tasks.timelinePaged"));
    assert!(fixture["params"].get("timeline_paged").is_none());
    assert!(fixture["result"].get("has_more").is_none());
    assert!(fixture["result"].get("next_cursor").is_none());
    let paged = fixture["examples"]
        .as_array()
        .unwrap()
        .iter()
        .find(|example| example["params"]["timeline_paged"] == true)
        .unwrap();
    assert!(paged["result"]["has_more"].is_boolean());
    assert!(paged["result"]["next_cursor"].is_string());
    assert!(paged["result"]["task"]["unread_mentions"].is_u64());
    assert!(paged["result"]["task"]
        .get("last_reviewed_snapshot_id")
        .is_some());
    assert!(paged["result"]["timeline_incarnation"].is_string());
}

#[test]
fn bounded_task_reads_are_additive_and_independently_advertised() {
    let advertised = capabilities(false);
    assert!(advertised.contains(&"tasks.listSummaries"));
    assert!(advertised.contains(&"tasks.filterChoices"));
    assert!(!v1::methods()
        .iter()
        .any(|(name, _)| *name == "tasks.listSummaries"));
    let fixture = read_json(&fixtures_root().join("v1/tasks.list.json"));
    assert!(fixture["result"].get("summary").is_none());
    assert!(fixture["result"]["tasks"][0].get("body").is_some());
    let summary = &fixture["summaries"];
    assert_eq!(summary["since"], "3.26.0");
    assert_eq!(summary["default_limit"], 100);
    assert_eq!(summary["max_limit"], 500);
    assert_eq!(summary["empty_selection"], "invalid_params");
    assert_eq!(summary["max_result_bytes"], 1_048_576);
    assert_eq!(summary["max_row_with_identity_bytes"], 65_536);
}

#[test]
fn summary_examples_preserve_lightweight_rows_and_sparse_continuations() {
    let fixture = read_json(&fixtures_root().join("v1/tasks.list.json"));
    let examples: Vec<_> = fixture["examples"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|example| example["params"]["summary"] == true)
        .collect();
    assert!(
        examples.len() >= 3,
        "summary, sparse continuation and truncation witnesses"
    );
    for example in &examples {
        assert_eq!(example["result"]["summary"], true);
        assert!(example["result"]["identities"].is_object());
        for row in example["result"]["tasks"].as_array().unwrap() {
            assert_summary_row_shape(row);
        }
    }
    assert!(examples.iter().any(
        |example| example["result"]["tasks"] == serde_json::json!([])
            && example["result"]["next_cursor"].is_string()
    ));
    assert!(examples
        .iter()
        .any(|example| example["result"]["tasks"][0]["summary_truncated"] == true));
}

fn assert_summary_row_shape(row: &Value) {
    for field in ["body", "attachments", "identities", "timeline"] {
        assert!(row.get(field).is_none(), "summary exposes {field}");
    }
    for field in ["waiting_on", "blocks"] {
        assert!(row["dependencies"].get(field).is_none());
    }
    assert!(row["dependencies"]["blocked"].is_boolean());
}

#[test]
fn malformed_summary_pages_never_fall_back_to_legacy_empty_lists() {
    let fixture = read_json(&fixtures_root().join("v1/tasks.list.json"));
    let examples = fixture["examples"].as_array().unwrap();
    let (_, list_handler) = v1::methods()
        .iter()
        .find(|(name, _)| *name == "tasks.list")
        .unwrap();
    let mut malformed = examples
        .iter()
        .find(|example| example["result"]["tasks"] == serde_json::json!([]))
        .unwrap()["result"]
        .clone();
    malformed["summary"] = Value::Bool(false);
    assert!(
        list_handler.round_trip_result(&malformed).is_err(),
        "summary discriminator cannot fall through to legacy empty rows"
    );
    malformed["summary"] = Value::Bool(true);
    malformed.as_object_mut().unwrap().remove("identities");
    assert!(
        list_handler.round_trip_result(&malformed).is_err(),
        "summary identities cannot fall through to legacy empty rows"
    );
}

#[test]
fn filter_choices_are_bounded_and_keep_state_status_label_and_assignee_separate() {
    let choices = read_json(&fixtures_root().join("v1/tasks.filterChoices.json"));
    assert_eq!(choices["since"], "3.26.0");
    assert_eq!(choices["default_limit"], 100);
    assert_eq!(choices["max_limit"], 500);
    let (_, handler) = v1::methods()
        .iter()
        .find(|(name, _)| *name == "tasks.filterChoices")
        .unwrap();
    for dimension in ["label", "assignee", "status", "state"] {
        let params = serde_json::json!({"project_id":"proj-1", "dimension":dimension});
        assert!(handler.parse_params(&params).is_ok());
    }
    assert!(handler
        .parse_params(&serde_json::json!({"project_id":"proj-1", "dimension":"category"}))
        .is_err());
}

#[test]
fn oversized_task_read_fixtures_are_errors_without_success_or_continuation() {
    for method in ["tasks.list", "tasks.filterChoices"] {
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        let refusal = &fixture["refusals"][0]["reply"];
        let message = refusal["error"].as_str().unwrap();
        assert_eq!(
            refusal,
            &build_bridge::api::ApiError::unavailable(message)
                .into_reply(serde_json::json!("r-bounded-read"))
        );
        assert_eq!(refusal["ok"], false);
        assert_eq!(refusal["retryable"], false);
        assert!(refusal.get("result").is_none());
        assert!(refusal.get("next_cursor").is_none());
    }
}

#[test]
fn task_summary_params_preserve_legacy_nulls_and_reject_ambiguous_selections() {
    let (_, handler) = v1::methods()
        .iter()
        .find(|(name, _)| *name == "tasks.list")
        .unwrap();
    for (scalar, plural) in [
        ("state", "states"),
        ("status", "statuses"),
        ("label", "labels"),
        ("assignee", "assignees"),
    ] {
        let mut params = serde_json::json!({"project_id":"proj-1"});
        params[scalar] = Value::Null;
        assert!(
            handler.parse_params(&params).is_ok(),
            "legacy null {scalar}"
        );
        params[plural] = serde_json::json!([]);
        assert!(
            handler.parse_params(&params).is_err(),
            "ambiguous {scalar}+{plural}"
        );
        params.as_object_mut().unwrap().remove(scalar);
        params[plural] = Value::Null;
        assert!(
            handler.parse_params(&params).is_err(),
            "null selection {plural}"
        );
    }
    for field in ["limit", "cursor"] {
        let mut params = serde_json::json!({"project_id":"proj-1", "summary":true});
        params[field] = Value::Null;
        assert!(
            handler.parse_params(&params).is_err(),
            "summary null {field}"
        );
        params["summary"] = Value::Bool(false);
        assert!(handler.parse_params(&params).is_ok(), "legacy null {field}");
    }
}

#[test]
fn every_fixture_has_the_spec_shape() {
    for (method, fixture) in method_fixtures() {
        assert!(fixture["since"].is_string(), "{method}: since");
        assert!(fixture["params"].is_object(), "{method}: params");
        assert!(fixture.get("result").is_some(), "{method}: result");
        let errors = fixture["errors"]
            .as_array()
            .unwrap_or_else(|| panic!("{method}: errors"));
        for code in errors {
            let code = code
                .as_str()
                .unwrap_or_else(|| panic!("{method}: error code"));
            assert!(
                build_bridge::api::ApiError::CODES.contains(&code),
                "{method}: {code} is not an ApiError code"
            );
        }
    }
}

#[test]
fn every_v1_method_has_a_fixture_and_every_fixture_names_a_served_method() {
    let registered: BTreeSet<&str> = v1::methods().iter().map(|(name, _)| *name).collect();
    let fixtures: BTreeSet<String> = method_fixtures().into_iter().map(|(m, _)| m).collect();
    for method in &registered {
        assert!(
            fixtures.contains(*method),
            "{method}: no fixture in fixtures/api/v1/"
        );
    }
    for method in &fixtures {
        assert!(
            registered.contains(method.as_str())
                || LEGACY_METHODS.contains(&method.as_str())
                || QA_METHODS.contains(&method.as_str()),
            "{method}: fixture names a method the bridge does not serve"
        );
    }
    for method in LEGACY_METHODS.iter().chain(QA_METHODS) {
        assert!(
            !registered.contains(method),
            "{method}: served by v1, drop it from LEGACY_METHODS"
        );
    }
}

#[test]
fn every_fixture_verb_has_an_advertised_or_explicitly_withheld_capability() {
    let advertised: BTreeSet<&str> = capabilities(true).into_iter().collect();
    for (method, _) in method_fixtures() {
        assert!(
            advertised.contains(method.as_str())
                || UNADVERTISED_CAPABILITIES.contains(&method.as_str())
                || method == v1::voice_services::METHOD,
            "{method}: fixture verb absent from base, withheld and transport-scoped capabilities"
        );
    }
    let normal: BTreeSet<&str> = capabilities(false).into_iter().collect();
    let greeting_fixture = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert_eq!(
        greeting_fixture["result"]["capabilities"],
        serde_json::json!(capabilities(false)),
        "session.hello fixture must list every production capability"
    );
    for method in QA_METHODS {
        assert!(
            !normal.contains(method),
            "{method}: QA verb advertised in production"
        );
    }
    for feature in FEATURE_CAPABILITIES {
        assert!(
            normal.contains(feature)
                || UNADVERTISED_CAPABILITIES.contains(feature)
                || [
                    v1::voice_services::CAPABILITY,
                    v1::voice_services::DEBUG_CAPABILITY
                ]
                .contains(feature),
            "{feature}: feature absent from base, withheld and transport-scoped capabilities"
        );
    }
}

#[test]
fn voice_debug_keeps_the_capability_out_of_the_base_greeting() {
    let capability = v1::voice_services::DEBUG_CAPABILITY;
    assert!(!capabilities(false).contains(&capability));
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert_eq!(greeting["voice_debug"]["since"], "3.86.0");
    assert_eq!(
        greeting["voice_debug"]["capabilities"],
        serde_json::json!([capability])
    );
    let fixture = read_json(&fixtures_root().join("v1/voice.services.list.json"));
    assert_eq!(fixture["voice_debug"]["since"], "3.86.0");
    assert_eq!(fixture["voice_debug"]["capability"], capability);
    let list: v1::voice_services::ListResult =
        serde_json::from_value(fixture["result"].clone()).unwrap();
    assert!(list.debug_log_path.is_some());
    let old: v1::voice_services::ListResult =
        serde_json::from_value(fixture["examples"][0]["result"].clone()).unwrap();
    assert!(old.debug_log_path.is_none());
}

#[test]
fn scoped_uploads_and_entry_creation_have_separate_typed_contracts() {
    let advertised = capabilities(false);
    for (method, since) in [
        ("fs.createDirectory", "3.13.0"),
        ("fs.createFile", "3.16.0"),
        ("fs.uploadBegin", "3.13.0"),
        ("fs.uploadChunk", "3.13.0"),
        ("fs.uploadFinish", "3.13.0"),
        ("fs.uploadAbort", "3.13.0"),
    ] {
        assert!(advertised.contains(&method), "{method}: not announced");
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        assert_eq!(fixture["since"], since);
        let (_, handler) = v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap();
        for field in ["root", "source_path", "host_path", "caller", "session_id"] {
            // Scoped verbs take `source_path` (#360) only as a precondition the
            // bridge compares with its own source row; it never picks the root.
            if field == "source_path" && fixture.get("project_source_path").is_some() {
                continue;
            }
            let mut injected = fixture["params"].clone();
            injected[field] = serde_json::json!("/tmp/forged");
            assert!(
                handler.parse_params(&injected).is_err(),
                "{method}: accepted {field}"
            );
        }
    }
    for (method, field) in [("fs.uploadBegin", "size"), ("fs.uploadChunk", "offset")] {
        let (_, handler) = v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap();
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        for invalid in [
            serde_json::json!(-1),
            serde_json::json!(1.5),
            serde_json::json!("4"),
        ] {
            let mut params = fixture["params"].clone();
            params[field] = invalid;
            assert!(
                handler.parse_params(&params).is_err(),
                "{method}: accepted invalid {field}"
            );
        }
    }
    let begin = read_json(&fixtures_root().join("v1/fs.uploadBegin.json"));
    assert_eq!(begin["result"]["chunk_bytes"], 4 * 1_048_576);
    let abort = read_json(&fixtures_root().join("v1/fs.uploadAbort.json"));
    assert_eq!(abort["result"], serde_json::json!({}));
}

#[test]
fn media_page_features_are_announced_together() {
    let advertised: BTreeSet<&str> = capabilities(false).into_iter().collect();
    assert_eq!(API_VERSION, "3.97.0");
    assert!(advertised.contains("thread.attachmentChunks"));
    assert!(advertised.contains("fs.mediaRawPages"));
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert_eq!(greeting["result"]["api_version"], API_VERSION);
    assert!(greeting["result"]["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry == "thread.attachmentChunks"));
}

#[test]
fn workspace_lock_is_an_announced_typed_boolean_mutation() {
    assert!(capabilities(false).contains(&"workspace.set_locked"));
    let fixture = read_json(&fixtures_root().join("v1/workspace.set_locked.json"));
    assert_eq!(fixture["since"], "3.14.0");
    assert_eq!(fixture["params"]["locked"], true);
    assert_eq!(fixture["result"]["locked"], true);
    assert_eq!(
        fixture["result"]["workspace_id"],
        fixture["params"]["workspace_id"]
    );
    let (_, handler) = v1::methods()
        .iter()
        .find(|(name, _)| *name == "workspace.set_locked")
        .expect("workspace lock has a typed handler");
    for locked in [true, false] {
        let mut params = fixture["params"].clone();
        params["locked"] = serde_json::json!(locked);
        assert!(handler.parse_params(&params).is_ok());
        let mut result = fixture["result"].clone();
        result["locked"] = serde_json::json!(locked);
        assert_eq!(handler.round_trip_result(&result).unwrap(), result);
    }
    for invalid in [Value::Null, serde_json::json!("true"), serde_json::json!(1)] {
        let mut params = fixture["params"].clone();
        params["locked"] = invalid;
        assert!(handler.parse_params(&params).is_err());
    }
    for field in ["workspace_id", "locked"] {
        let mut absent = fixture["params"].clone();
        absent.as_object_mut().unwrap().remove(field);
        assert!(handler.parse_params(&absent).is_err());
    }
    let mut injected = fixture["params"].clone();
    injected["root"] = serde_json::json!("/tmp/forged");
    assert!(handler.parse_params(&injected).is_err());
}

#[test]
fn workspace_board_pushes_preserve_the_locked_workspace_row() {
    let workspaces: Vec<Value> = event_examples()
        .into_iter()
        .flat_map(|event| event["items"].as_array().cloned().unwrap_or_default())
        .flat_map(|item| {
            item["state"]["workspaces"]
                .as_array()
                .cloned()
                .unwrap_or_default()
        })
        .collect();
    assert!(workspaces.iter().any(|row| row["locked"] == true));
    for row in workspaces {
        let parsed: v1::workspace::WorkspaceListRow = typed(&row, "board workspace");
        assert_eq!(serde_json::to_value(parsed).unwrap(), row);
    }
}

#[test]
fn workspace_removal_contracts_name_the_locked_refusal() {
    for method in [
        "workspace.delete",
        "workspace.finish",
        "workspace.reclaim",
        "project.delete",
        "run.abandon",
        "run.git_action",
    ] {
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        assert!(
            fixture["errors"]
                .as_array()
                .unwrap()
                .iter()
                .any(|code| code == "locked"),
            "{method}: lock refusal is part of its contract"
        );
    }
}

#[test]
fn review_snapshots_and_selected_git_actions_have_separate_capabilities() {
    let advertised = capabilities(false);
    for method in ["snapshot", "get", "diff", "complete"] {
        let method = format!("tasks.review.{method}");
        assert!(advertised.contains(&method.as_str()));
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        assert_eq!(fixture["since"], "3.6.0");
    }
    assert!(advertised.contains(&"tasks.review.act"));
    let action = read_json(&fixtures_root().join("v1/tasks.review.act.json"));
    assert_eq!(action["since"], "3.8.0");
    assert_eq!(action["params"]["sources"][0]["merge"]["branch"], "main");
    let read = read_json(&fixtures_root().join("v1/tasks.review.diff.json"));
    assert_eq!(read["result"]["files_truncated"], false);
    let examples = read["examples"].as_array().unwrap();
    assert!(examples
        .iter()
        .any(|example| example["params"]["mode"] == "tree"));
    let blob = examples
        .iter()
        .find(|example| example["params"]["mode"] == "blob")
        .unwrap();
    assert_eq!(blob["result"]["editable"], false);
    assert_eq!(
        blob["result"]["range"]["version"].as_str().unwrap().len(),
        40
    );
}

#[test]
fn the_harness_inventory_is_announced_with_its_push() {
    let advertised = capabilities(false);
    for verb in ["harnesses.list", "harnesses.refresh"] {
        assert!(advertised.contains(&verb), "{verb}");
        let fixture = read_json(&fixtures_root().join(format!("v1/{verb}.json")));
        assert_eq!(fixture["since"], "3.18.0", "{verb}");
        assert_eq!(fixture["params"], serde_json::json!({}), "{verb}");
    }
    assert!(changes::ANNOUNCED_EVENTS.contains(&changes::HARNESSES_CHANGED_EVENT));
    let listed = read_json(&fixtures_root().join("v1/harnesses.list.json"));
    let contexts = listed["result"]["auth_contexts"].as_array().unwrap();
    let shared: Vec<_> = contexts
        .iter()
        .map(|context| (context["id"].clone(), context["harnesses"].clone()))
        .collect();
    assert_eq!(
        shared,
        [
            (
                serde_json::json!("claude"),
                serde_json::json!(["claude", "claude_adk"])
            ),
            (
                serde_json::json!("codex"),
                serde_json::json!(["codex", "codex_app_server"])
            ),
            (serde_json::json!("pi"), serde_json::json!(["pi"])),
        ]
    );
}

#[test]
fn pull_requests_announce_their_mutations_and_keep_legacy_reads() {
    let advertised = capabilities(false);
    assert_eq!(API_VERSION, "3.97.0");
    assert!(advertised.contains(&"tasks.review.pullRequests"));
    assert!(!advertised.contains(&"tasks.pullRequests"));
    for verb in [
        "open", "push", "update", "merge", "close", "reopen", "refresh",
    ] {
        let method = format!("tasks.review.{verb}");
        assert!(
            advertised.contains(&method.as_str()),
            "{method}: not announced"
        );
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        assert_eq!(fixture["since"], "3.15.0");
    }
    for verb in ["snapshot", "get", "diff", "act", "complete"] {
        let method = format!("tasks.review.{verb}");
        assert!(advertised.contains(&method.as_str()), "{method}: retired");
    }
}

#[test]
fn pull_request_contracts_refuse_caller_identity_and_paths_at_every_selection() {
    for verb in [
        "open", "push", "update", "merge", "close", "reopen", "refresh",
    ] {
        let method = format!("tasks.review.{verb}");
        let (_, handler) = v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap();
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        for field in [
            "source_path",
            "repo_path",
            "project_path",
            "actor",
            "agent_id",
        ] {
            let mut injected = fixture["params"].clone();
            injected[field] = serde_json::json!("/tmp/forged");
            assert!(
                handler.parse_params(&injected).is_err(),
                "{method}: accepted {field}"
            );
        }
        for selection in ["sources", "bases"] {
            if fixture["params"][selection].is_array() {
                for field in ["path", "repository_id", "actor"] {
                    let mut injected = fixture["params"].clone();
                    injected[selection][0][field] = serde_json::json!("/tmp/forged");
                    assert!(
                        handler.parse_params(&injected).is_err(),
                        "{method}: accepted {selection}.{field}"
                    );
                }
            }
        }
        if fixture["params"].get("expected_version").is_some() {
            let mut invalid = fixture["params"].clone();
            invalid["expected_version"] = serde_json::json!(-1);
            assert!(
                handler.parse_params(&invalid).is_err(),
                "{method}: negative version"
            );
        }
    }
}

#[test]
fn pull_request_fixtures_keep_sync_health_and_partial_git_results_visible() {
    let get = read_json(&fixtures_root().join("v1/tasks.review.get.json"));
    assert!(get["result"]["review"].get("mode").is_none());
    let observation = &get["examples"][1]["result"]["sync"][0];
    assert_eq!(observation["reviewed_snapshot_id"], "snapshot-1");
    assert_eq!(observation["commits_since_review"], 2);
    let refresh = read_json(&fixtures_root().join("v1/tasks.review.refresh.json"));
    assert_eq!(
        refresh["examples"][0]["result"]["sync"][1]["health"],
        "unavailable"
    );
    assert_eq!(
        refresh["examples"][1]["result"]["review"]["pull_request"]["status"],
        "closed"
    );
    let push = read_json(&fixtures_root().join("v1/tasks.review.push.json"));
    assert_eq!(
        push["examples"][0]["result"]["sources"][0]["status"],
        "published"
    );
    assert_eq!(
        push["examples"][0]["result"]["sources"][1]["status"],
        "failed"
    );
    assert_eq!(
        push["examples"][1]["params"]["sources"][0]["force_with_lease"],
        true
    );
    let merge = read_json(&fixtures_root().join("v1/tasks.review.merge.json"));
    assert_eq!(
        merge["examples"][0]["result"]["review"]["actions"][0]["status"],
        "succeeded"
    );
    assert_eq!(
        merge["examples"][0]["result"]["review"]["actions"][1]["status"],
        "failed"
    );
    assert_eq!(
        merge["examples"][0]["result"]["review"]["actions"][1]["steps"][1],
        serde_json::json!({
            "kind":"push","branch":"main","remote":"origin","status":"pending"
        })
    );
    assert_eq!(
        merge["examples"][1]["result"]["review"]["pull_request"]["status"],
        "merged"
    );
    assert_eq!(
        merge["examples"][1]["result"]["merge_intents"][0]["state"],
        "failed"
    );
}

#[test]
fn pull_request_summaries_are_additive_on_task_feed_and_workspace_reads() {
    for (method, pointer) in [
        ("tasks.get", "/task/review_summary"),
        ("tasks.list", "/tasks/0/review_summary"),
        ("board.list", "/items/0/review_summary"),
        ("workspace.get", "/active_review"),
        ("workspace.list", "/workspaces/0/active_review"),
    ] {
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        assert!(
            fixture["result"].pointer(pointer).is_none(),
            "{method}: legacy shape changed"
        );
        let summary = fixture["examples"]
            .as_array()
            .unwrap()
            .iter()
            .find_map(|example| example["result"].pointer(pointer))
            .unwrap_or_else(|| panic!("{method}: missing PR summary example"));
        let parsed: build_bridge::reviews::model::ReviewSummary = typed(summary, method);
        assert_eq!(serde_json::to_value(parsed).unwrap(), *summary);
    }
}

#[test]
fn pull_request_refusals_preserve_structured_details_across_the_deferred_boundary() {
    for verb in [
        "open", "push", "update", "merge", "close", "reopen", "refresh",
    ] {
        let method = format!("tasks.review.{verb}");
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        let refusals = fixture["refusals"].as_array().expect("PR refusal examples");
        assert!(!refusals.is_empty(), "{method}: no refusal examples");
        for refusal in refusals {
            let reply = &refusal["reply"];
            let encoded = format!(
                "review_api_error:{}",
                serde_json::json!({
                    "code":reply["error_code"], "message":reply["error"], "details":reply["details"]
                })
            );
            let error = build_bridge::api::ApiError::classify(encoded);
            assert_eq!(
                error.into_reply(reply["id"].clone()),
                *reply,
                "{method}: refusal changed"
            );
        }
    }
}

#[test]
fn pull_request_fixtures_require_branch_git_operation_and_merged_refusals() {
    for (verb, message, code, retryable, details) in [
        (
            "open",
            "dedicated review branch already exists for task: task-1",
            "conflict",
            false,
            serde_json::json!({
                "reason":"branch_collision","workspace_id":"workspace-1","directory_id":"dir-api",
                "recovery":"Restore the selected workspace and source placement, then retry the same request_id to resume or read its published result."
            }),
        ),
        (
            "merge",
            "A rebase of main is in progress in /sources/api.",
            "busy",
            true,
            serde_json::json!({
                "reason":"git_operation","task_id":"task-1","snapshot_id":"snapshot-1","directory_id":"dir-api",
                "recovery":"Read tasks.review.get and retry the saved merge plan after resolving its reported failure."
            }),
        ),
        (
            "reopen",
            "Only Closed unmerged PRs can reopen",
            "conflict",
            false,
            serde_json::json!({
                "reason":"conflict","task_id":"task-1","recovery":"Open a new PR after merge."
            }),
        ),
    ] {
        let method = format!("tasks.review.{verb}");
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        let refusal = fixture["refusals"]
            .as_array()
            .unwrap()
            .iter()
            .find(|refusal| refusal["reply"]["error"] == message)
            .unwrap_or_else(|| panic!("{method}: missing refusal for {message}"));
        assert_eq!(
            refusal["reply"],
            serde_json::json!({
                "id":405,"ok":false,"error":message,"error_code":code,"retryable":retryable,"details":details
            }),
            "{method}: refusal lost its production error details"
        );
        let (_, handler) = v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap();
        assert!(
            handler.parse_params(&refusal["params"]).is_ok(),
            "{method}: invalid refusal params"
        );
        if verb == "reopen" {
            assert_eq!(refusal["review_status"], "merged");
            assert_eq!(refusal["params"]["expected_version"], 7);
        }
    }
}

#[test]
fn pull_request_merge_records_git_mid_operation_without_losing_partial_results() {
    let fixture = read_json(&fixtures_root().join("v1/tasks.review.merge.json"));
    let message = "A rebase of main is in progress in /sources/ui.";
    let result = fixture["examples"]
        .as_array()
        .unwrap()
        .iter()
        .map(|example| &example["result"])
        .find(|result| result["review"]["actions"][1]["steps"][0]["error"] == message)
        .expect("merge: missing recorded Git mid-operation example");
    assert_eq!(result["review"]["pull_request"]["status"], "open");
    assert_eq!(result["review"]["actions"][0]["status"], "succeeded");
    assert_eq!(result["review"]["actions"][1]["directory_id"], "dir-ui");
    assert_eq!(result["review"]["actions"][1]["status"], "failed");
    assert_eq!(
        result["review"]["actions"][1]["steps"][0]["status"],
        "failed"
    );
    assert_eq!(
        result["review"]["actions"][1]["steps"][1],
        serde_json::json!({
            "kind":"push","branch":"main","remote":"origin","status":"pending"
        })
    );
    assert_eq!(result["merge_intents"][0]["state"], "failed");
    let parsed: build_bridge::api::v1::reviews::ReviewResult = typed(result, "merge Git operation");
    assert_eq!(serde_json::to_value(parsed).unwrap(), *result);
}

#[test]
fn conditional_task_body_writes_have_a_named_capability_and_distinct_refusal() {
    assert!(capabilities(false).contains(&"tasks.bodyPrecondition"));
    let update = read_json(&fixtures_root().join("v1/tasks.update.json"));
    assert_eq!(update["body_precondition"]["since"], "3.10.0");
    assert_eq!(
        update["body_precondition"]["capability"],
        "tasks.bodyPrecondition"
    );
    assert_eq!(
        update["body_precondition"]["params"],
        serde_json::json!(["expected_body_hash"])
    );
    assert!(update["errors"]
        .as_array()
        .unwrap()
        .iter()
        .any(|code| code == "stale_body"));
    let handler = v1::methods()
        .iter()
        .find(|(method, _)| *method == "tasks.update")
        .unwrap();
    assert!(handler.1.parse_params(&update["params"]).is_ok());
    let mut wrong = update["params"].clone();
    wrong["expected_body_hash"] = serde_json::json!(7);
    assert!(handler.1.parse_params(&wrong).is_err());
}

#[test]
fn review_action_params_are_typed_and_accept_no_caller_paths() {
    let handler = v1::methods()
        .iter()
        .find(|(name, _)| *name == "tasks.review.act")
        .unwrap();
    let valid = serde_json::json!({
        "task_id":"task-1", "expected_version":1, "snapshot_id":"snapshot-1",
        "sources":[{"directory_id":"dir-api", "merge":{"branch":"main"},
                    "push":{"remote":"origin", "branch":"release", "merge_action_id":"action-1"}}]
    });
    assert!(handler.1.parse_params(&valid).is_ok());
    for extra in ["source_path", "repo_path", "workspace_id", "actor"] {
        let mut injected = valid.clone();
        injected[extra] = serde_json::json!("/tmp/forged");
        assert!(
            handler.1.parse_params(&injected).is_err(),
            "accepted {extra}"
        );
    }
    let mut nested = valid.clone();
    nested["sources"][0]["merge"]["path"] = serde_json::json!("/tmp/forged");
    assert!(handler.1.parse_params(&nested).is_err());
    let mut wrong = valid;
    wrong["expected_version"] = serde_json::json!(-1);
    assert!(handler.1.parse_params(&wrong).is_err());
}

#[test]
fn every_fixture_parses_and_its_result_round_trips_through_the_typed_result() {
    let by_name: std::collections::BTreeMap<&str, &v1::Handler> = v1::methods()
        .iter()
        .map(|(name, handler)| (*name, handler))
        .collect();
    for (method, fixture) in method_fixtures() {
        let Some(handler) = by_name.get(method.as_str()) else {
            continue; // legacy: tolerated until its family converts
        };
        for (at, example) in examples_of(&fixture) {
            let method = format!("{method}{at}");
            handler
                .parse_params(&example["params"])
                .unwrap_or_else(|e| panic!("{method}: params do not parse: {e}"));
            let round_tripped = handler
                .round_trip_result(&example["result"])
                .unwrap_or_else(|e| panic!("{method}: result does not parse: {e}"));
            assert_eq!(
                serde_json::to_string(&round_tripped).unwrap(),
                serde_json::to_string(&example["result"]).unwrap(),
                "{method}: result changes shape through the typed result"
            );
        }
    }
}

/// A fixture's own params and result, then each of its further `examples`
/// (a paged `tasks.list`, #85), named by where it sits in the file.
fn examples_of(fixture: &Value) -> Vec<(String, &Value)> {
    let further = fixture["examples"].as_array().into_iter().flatten();
    std::iter::once((String::new(), fixture))
        .chain(further.enumerate().map(|(index, example)| {
            assert!(example["params"].is_object(), "examples[{index}]: params");
            assert!(example.get("result").is_some(), "examples[{index}]: result");
            (format!(" examples[{index}]"), example)
        }))
        .collect()
}

/// A param absent from a verb's declared shape cannot be swallowed: each
/// fixture's params, plus one field no verb declares, are refused naming that
/// field. Every fixture's own params parsing (above) is the other half — no
/// fixture sends a field its verb does not declare.
#[test]
fn every_v1_verb_refuses_a_param_its_shape_does_not_declare() {
    let fixtures: std::collections::BTreeMap<String, Value> =
        method_fixtures().into_iter().collect();
    for (method, handler) in v1::methods() {
        let mut params = fixtures[*method]["params"].clone();
        params["undeclared_by_any_verb"] = Value::Bool(false);
        let refused = handler
            .parse_params(&params)
            .expect_err(&format!("{method}: an undeclared param was swallowed"));
        let names_unknown = refused.contains("unknown param: undeclared_by_any_verb")
            || (refused.contains("unknown field") && refused.contains("`undeclared_by_any_verb`"));
        assert!(
            names_unknown,
            "{method}: the refusal names the param it did not know: {refused}"
        );
    }
}

// --------------------------------------------------- when a verb arrived ---

/// `1.24.0` as `(1, 24, 0)`.
fn version_parts(version: &str) -> (u64, u64, u64) {
    let parts: Vec<u64> = version
        .split('.')
        .map(|part| part.parse().unwrap_or_else(|e| panic!("{version}: {e}")))
        .collect();
    assert_eq!(parts.len(), 3, "{version} is not major.minor.patch");
    (parts[0], parts[1], parts[2])
}

fn string_set(manifest: &Value, key: &str) -> BTreeSet<String> {
    manifest[key]
        .as_array()
        .unwrap_or_else(|| panic!("manifest: {key} is a list"))
        .iter()
        .map(|name| name.as_str().expect("a name").to_string())
        .collect()
}

/// The one `fixtures/api/verbs-<minor>.json` there is, written by
/// `scripts/api-verbs-manifest.mjs`: the release before this one.
fn previous_release_manifest() -> Value {
    let names: Vec<String> = std::fs::read_dir(fixtures_root())
        .expect("fixtures/api")
        .map(|entry| entry.expect("readable entry").file_name())
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| name.starts_with("verbs-") && name.ends_with(".json"))
        .collect();
    assert_eq!(
        names.len(),
        1,
        "one manifest, the previous release's: {names:?}"
    );
    read_json(&fixtures_root().join(&names[0]))
}

/// Whether `previous` is the release right before `current`: the minor before
/// it, or for a new major's first minor, any release of the major before — or,
/// for a later patch of that first minor, its own first release. A minor held
/// for another change ([`HELD_MINORS`]) is stepped over.
fn directly_precedes(previous: (u64, u64, u64), current: (u64, u64, u64)) -> bool {
    match current {
        (major, 0, patch) => {
            previous.0 + 1 == major || (previous.0, previous.1) == (major, 0) && previous.2 < patch
        }
        (major, minor, _) => {
            previous.0 == major
                && previous.1 < minor
                && (previous.1 + 1..minor).all(|skipped| HELD_MINORS.contains(&(major, skipped)))
        }
    }
}

/// Minors given to a change that has not landed. Take one off once it has its
/// manifest. `apiContract.test.js` has the same list.
const HELD_MINORS: [(u64, u64); 0] = [];

/// Whether `current` may serve less than `previous` did: only the first
/// release of a new major, which is what makes it one. A later patch of it
/// compared against the major before would slip removals through unchecked.
fn may_remove(previous: (u64, u64, u64), current: (u64, u64, u64)) -> bool {
    previous.0 != current.0 && (current.1, current.2) == (0, 0)
}

#[test]
fn a_new_major_follows_any_release_of_the_one_before() {
    assert!(directly_precedes((1, 30, 0), (2, 0, 0)));
    assert!(directly_precedes((1, 29, 2), (1, 30, 0)));
    assert!(!directly_precedes((1, 28, 0), (1, 30, 0)));
    assert!(directly_precedes((3, 71, 0), (3, 72, 0)));
    assert!(!directly_precedes((3, 70, 0), (3, 72, 0)));
    assert!(!directly_precedes((1, 30, 0), (3, 0, 0)));
    assert!(!directly_precedes((1, 30, 0), (2, 1, 0)));
    assert!(directly_precedes((2, 0, 0), (2, 0, 1)));
    assert!(!directly_precedes((2, 0, 1), (2, 0, 1)));
}

#[test]
fn only_a_new_majors_first_release_may_remove() {
    assert!(may_remove((1, 30, 0), (2, 0, 0)));
    assert!(!may_remove((1, 30, 0), (2, 0, 1)), "2.0.1 is held to 2.0.0");
    assert!(!may_remove((2, 0, 0), (2, 0, 1)));
    assert!(!may_remove((1, 29, 0), (1, 30, 0)));
}

/// The registry against the previous release's manifest: a minor only adds,
/// so everything the previous minor served and announced is still here (a new
/// major may remove, which is what makes it one); and every verb or capability
/// it did not have declares, in its fixture, the release that introduced it.
/// The SPA's `apiContract.test.js` holds the fixtures to the same manifest.
#[test]
fn the_registry_adds_to_the_previous_minor_and_dates_what_it_added() {
    let (major, minor, patch) = version_parts(API_VERSION);
    let release = format!("{major}.{minor}.0");
    let manifest = previous_release_manifest();
    let previous = manifest["api_version"]
        .as_str()
        .expect("api_version")
        .to_string();
    let previous_parts = version_parts(&previous);
    assert!(
        directly_precedes(previous_parts, (major, minor, patch)),
        "{previous} is not the release before {API_VERSION}"
    );
    let removals_allowed = may_remove(previous_parts, (major, minor, patch));

    let served: BTreeSet<&str> = v1::methods()
        .iter()
        .map(|(name, _)| *name)
        .chain(LEGACY_METHODS.iter().copied())
        .chain(QA_METHODS.iter().copied())
        .collect();
    let announced: BTreeSet<&str> = capabilities(false).into_iter().collect();
    let verbs_before = string_set(&manifest, "verbs");
    let capabilities_before = string_set(&manifest, "capabilities");
    if !removals_allowed {
        for verb in &verbs_before {
            assert!(
                served.contains(verb.as_str()),
                "{verb}: served at {previous}, gone at {API_VERSION} (past a new major's \
                 first release, write the manifest from that release)"
            );
        }
        for capability in &capabilities_before {
            assert!(
                announced.contains(capability.as_str()),
                "{capability}: announced at {previous}, gone at {API_VERSION}"
            );
        }
    }

    let fixtures: std::collections::BTreeMap<String, Value> =
        method_fixtures().into_iter().collect();
    let since = |method: &str| {
        fixtures[method]["since"]
            .as_str()
            .expect("since")
            .to_string()
    };
    for (method, _) in v1::methods() {
        if !verbs_before.contains(*method) {
            assert_eq!(since(method), release, "{method}: new since {previous}");
        }
    }
    for capability in &announced {
        if !fixtures.contains_key(*capability) {
            continue; // a feature or a legacy verb: the SPA test covers these
        }
        let stated = since(capability);
        if capabilities_before.contains(*capability) {
            assert!(
                version_parts(&stated) < version_parts(&release),
                "{capability}: announced at {previous} but says since {stated}"
            );
        } else {
            assert_eq!(stated, release, "{capability}: announced since {previous}");
        }
    }
}

// ------------------------------------------------------------- the pushes ---

/// Every push the bridge sends on a session, as `fixtures/api/v1/events.json`
/// states them. The SPA reads the same list through `v1.parseEvent`.
fn event_examples() -> Vec<Value> {
    let path = fixtures_root().join("v1/events.json");
    let fixture = read_json(&path);
    assert!(fixture["since"].is_string(), "events.json: since");
    fixture["events"]
        .as_array()
        .unwrap_or_else(|| panic!("{}: events is a list", path.display()))
        .clone()
}

/// The receipt the intake pushes the moment it admits a request, as
/// `events.json` states it: the request's id, epoch, `accepted: true`, and no
/// verdict. The absence of `ok` is load-bearing — it is what tells a client
/// that this settles nothing and its answer is still coming.
#[test]
fn a_receipt_names_a_request_and_settles_nothing() {
    let fixture = read_json(&fixtures_root().join("v1/events.json"));
    let receipt = &fixture["receipt"];
    assert!(
        receipt["id"].is_u64() || receipt["id"].is_string(),
        "{receipt:?}"
    );
    assert_eq!(receipt["accepted"], Value::Bool(true), "{receipt:?}");
    assert!(receipt["bridge_epoch"].is_string(), "{receipt:?}");
    assert!(
        receipt.get("ok").is_none(),
        "a receipt carries no verdict: {receipt:?}"
    );
    assert!(receipt.get("result").is_none(), "{receipt:?}");
    assert_eq!(
        receipt.as_object().expect("an object").len(),
        3,
        "a receipt carries only the id, transport acceptance, and epoch: {receipt:?}"
    );
}

fn typed<T: serde::de::DeserializeOwned>(value: &Value, what: &str) -> T {
    serde_json::from_value(value.clone()).unwrap_or_else(|e| panic!("{what}: {e}"))
}

/// The `git` facts an item carries: the two keys a client compares against,
/// the surfaces it writes into its cache, and the size of the diff whether or
/// not the diff itself came with it.
fn check_git_facts(entity_id: &str, git: &Value) {
    for (key, value) in git.as_object().expect("git is an object") {
        let stated = match key.as_str() {
            "status_key" | "head" => value.is_string(),
            "status" | "log" | "unpushed" => value.is_object(),
            "diff" => value.is_object() || value.is_null(),
            "diff_bytes" => value.is_u64(),
            _ => panic!("{entity_id}: git.{key} is not a git fact"),
        };
        assert!(stated, "{entity_id}: git.{key} is the wrong shape");
    }
    if git.get("diff").is_some() {
        assert!(
            git["diff_bytes"].is_u64(),
            "{entity_id}: a diff says how big it is"
        );
    }
}

/// The `files` item: paths under the cap, and the flag that says the list
/// stopped naming them.
fn check_files(entity_id: &str, files: &Value) {
    let paths = files["paths"].as_array().expect("files.paths is a list");
    assert!(
        paths.iter().all(Value::is_string),
        "{entity_id}: files.paths are strings"
    );
    assert!(
        paths.len() <= changes::FILES_PER_FLUSH,
        "{entity_id}: files.paths is capped"
    );
    assert!(
        files["truncated"].is_boolean(),
        "{entity_id}: files.truncated is a bool"
    );
    if let Some(root) = files.get("root") {
        assert!(root["path"].is_string(), "{entity_id}: files.root.path");
        assert!(
            root["entries"].is_array(),
            "{entity_id}: files.root.entries"
        );
    }
}

/// The `state` item: an object always, and the board's own row carries the
/// revision a client compares against.
fn check_state(entity_id: &str, state: &Value) {
    assert!(state.is_object(), "{entity_id}: state is an object");
    if entity_id != changes::BOARD_ITEM_ID {
        return;
    }
    assert!(state["revision"].is_u64(), "board: state.revision");
    for (key, value) in state.as_object().expect("state is an object") {
        let stated = match key.as_str() {
            "revision" => value.is_u64(),
            // Which entities left the board, and the lists a client caches
            // whole — each present only when the change that noted it moved
            // one. `usage_limits` since 1.11.0: the harnesses out of usage on
            // this device.
            "removed" | "projects" | "workspaces" | "usage_limits" => value.is_array(),
            _ => panic!("board: state.{key} is not part of the board item"),
        };
        assert!(stated, "board: state.{key} is the wrong shape");
    }
}

/// Every key beside `entity_id` (and a source item's `project_source`) is
/// named after a [`changes::Kind`].
fn check_item_keys(entity_id: &str, item: &serde_json::Map<String, Value>) {
    let kinds: Vec<&str> = changes::KindSet::all()
        .iter()
        .map(changes::Kind::as_str)
        .collect();
    for key in item.keys() {
        assert!(
            key == "entity_id" || key == "project_source" || kinds.contains(&key.as_str()),
            "{entity_id}: {key} is not a kind"
        );
    }
}

/// A source item names its project, source and captured folder, and its
/// entity is the one those three mint (`changes.projectSources`).
fn check_project_source(entity_id: &str, source: &Value) {
    let field = |name: &str| {
        source[name]
            .as_str()
            .unwrap_or_else(|| panic!("{entity_id}: project_source.{name} is a string"))
    };
    assert_eq!(
        entity_id,
        changes::project_source_entity_id(
            field("project_id"),
            field("source_id"),
            field("source_path")
        ),
        "a source item's entity is its project, source and captured folder"
    );
    assert_eq!(
        source.as_object().unwrap().len(),
        3,
        "{entity_id}: {source}"
    );
}

/// One item of a `changes` frame: `entity_id`, and beside it only the kinds
/// that moved, each carrying what that kind serialises as.
fn check_changes_item(item: &Value) {
    let object = item.as_object().expect("an item is an object");
    let entity_id = object["entity_id"].as_str().expect("entity_id is a string");
    check_item_keys(entity_id, object);
    if let Some(source) = object.get("project_source") {
        check_project_source(entity_id, source);
    }
    if let Some(state) = object.get("state") {
        check_state(entity_id, state);
    }
    if let Some(thread) = object.get("thread") {
        let _: Vec<changes::ThreadTip> = typed(thread, "thread");
    }
    if let Some(git) = object.get("git") {
        check_git_facts(entity_id, git);
    }
    if let Some(files) = object.get("files") {
        check_files(entity_id, files);
    }
    if let Some(tasks) = object.get("tasks") {
        check_tasks(entity_id, tasks);
    }
}

/// The `tasks` item: the ids that moved, under the cap, and the flag that
/// says the list stopped naming them.
///
/// Its `entity_id` is a PROJECT — the one item whose entity is not a work item,
/// because a tracker belongs to a project and not to anything inside it.
fn check_tasks(entity_id: &str, tasks: &Value) {
    assert!(
        entity_id.starts_with("proj-"),
        "{entity_id}: a tasks item is about a project"
    );
    let ids = tasks["task_ids"]
        .as_array()
        .expect("tasks.task_ids is a list");
    assert!(
        ids.iter().all(Value::is_string),
        "{entity_id}: tasks.task_ids are strings"
    );
    assert!(
        ids.len() <= changes::TASKS_PER_FLUSH,
        "{entity_id}: tasks.task_ids is capped"
    );
    assert!(
        tasks["truncated"].is_boolean(),
        "{entity_id}: tasks.truncated is a bool"
    );
}

/// The terminal and signalling frames, which are `json!` literals rather than
/// typed structs (`screen.rs`, `rtc.rs`): their required keys are the contract.
fn check_untyped_push(event: &Value, keys: &[&str]) {
    for key in keys {
        assert!(
            event.get(*key).is_some_and(|value| !value.is_null()),
            "{}: {key}",
            event["type"]
        );
    }
}

/// Metadata only: which hooks in which project changed, never a credential,
/// endpoint or call body.
fn check_webhook_metadata_event(event: &Value) {
    let mut keys: Vec<&str> = event
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        ["hook_ids", "project_id", "revision", "truncated", "type"],
        "webhooks.changed carries ids and a revision only"
    );
    assert!(event["project_id"].is_string() || event["project_id"].is_null());
    assert!(event["hook_ids"]
        .as_array()
        .unwrap()
        .iter()
        .all(Value::is_string));
    assert!(event["revision"].is_u64());
    assert!(event["truncated"].is_boolean());
}

fn check_space_changed_event(event: &Value) {
    check_untyped_push(event, &["project_id", "space_id"]);
    assert!(event["project_id"].is_string());
    assert!(event["space_id"].is_string());
}

fn check_secret_metadata_event(event: &Value) {
    let mut fields = match event["scope"].as_str().expect("secret grant scope") {
        "device" => {
            assert_eq!(event["truncated"], true);
            assert_eq!(event["secret_ids"], serde_json::json!([]));
            vec!["type", "scope", "secret_ids", "revision"]
        }
        "project" => vec!["type", "scope", "project_id", "secret_ids", "revision"],
        "environment" => vec!["type", "scope", "environment_id", "secret_ids", "revision"],
        "agent" => {
            assert_eq!(event["thread_id"], event["generation"]);
            vec![
                "type",
                "scope",
                "entity_id",
                "conversation_id",
                "thread_id",
                "generation",
                "secret_ids",
                "revision",
            ]
        }
        other => panic!("unknown secret scope {other}"),
    };
    if event["truncated"] == true {
        fields.push("truncated");
    }
    let expected: BTreeSet<_> = fields.into_iter().collect();
    let actual: BTreeSet<_> = event
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        actual, expected,
        "secret events carry only IDs, revision and scope context"
    );
    for field in expected.difference(&BTreeSet::from(["secret_ids", "revision", "truncated"])) {
        assert!(event[*field]
            .as_str()
            .is_some_and(|value| !value.is_empty()));
    }
    assert!(event["revision"]
        .as_u64()
        .is_some_and(|revision| revision > 0));
    let ids = event["secret_ids"].as_array().expect("bounded secret ids");
    assert!(ids.len() <= 100 && (!ids.is_empty() || event["truncated"] == true));
    assert!(ids
        .iter()
        .all(|id| id.as_str().is_some_and(|id| id.starts_with("sec_"))));
}

fn check_library_event(event: &Value) {
    let change = build_bridge::project_library::LibraryChange {
        project_id: event["project_id"].as_str().map(str::to_string),
        revision: event["revision"].as_u64().expect("a revision"),
    };
    assert_eq!(*event, changes::library_changed_payload(&change));
}

fn check_alerts_changed_event(event: &Value) {
    let alerts: Vec<build_bridge::alert::Alert> = typed(&event["alerts"], "alerts");
    assert_eq!(
        *event,
        serde_json::json!(build_bridge::api::v1::alerts::AlertsChanged::new(
            event["project_id"].as_str().expect("a project"),
            event["revision"].as_u64().expect("a revision"),
            &alerts,
        ))
    );
}

#[test]
fn every_event_example_is_what_the_bridge_serialises() {
    let examples = event_examples();
    assert!(!examples.is_empty(), "events.json states no examples");
    for envelope in &examples {
        assert!(
            envelope["bridge_epoch"].is_string(),
            "every authenticated push carries its bridge epoch"
        );
        let mut payload = envelope.clone();
        payload.as_object_mut().unwrap().remove("bridge_epoch");
        let event = &payload;
        match event["type"].as_str().expect("an event names its type") {
            changes::CHANGES_EVENT => {
                assert!(event["subscription_id"].is_string(), "changes: id");
                let items = event["items"].as_array().expect("changes: items");
                assert!(!items.is_empty(), "changes: items is never empty");
                items.iter().for_each(check_changes_item);
            }
            "term.output" => check_untyped_push(event, &["term_id", "data", "cursor"]),
            "term.reset" => check_untyped_push(event, &["term_id", "data", "cursor"]),
            "term.closed" => check_untyped_push(event, &["term_id", "reason"]),
            "rtc.ice" => check_untyped_push(event, &["candidate"]),
            "bridge.restarting" | changes::ICONS_CHANGED_EVENT => {
                assert_eq!(event.as_object().unwrap().len(), 1)
            }
            "writes.progress" => {
                let progress: build_bridge::api::writes::WriteProgressEvent =
                    typed(envelope, "write progress");
                assert_eq!(serde_json::to_value(progress).unwrap(), *envelope);
            }
            "writes.confirmed" => {
                let confirmation: build_bridge::api::writes::WriteConfirmation =
                    typed(envelope, "write confirmation");
                assert_eq!(serde_json::to_value(confirmation).unwrap(), *envelope);
            }
            "rtc.diagnostics" => check_untyped_push(event, &["event", "reason", "candidates"]),
            "bridge.update_status" => {
                let mut status = event.clone();
                status.as_object_mut().unwrap().remove("type");
                let parsed: build_bridge::update::UpdateStatus = typed(&status, "bridge update");
                assert_eq!(
                    serde_json::to_value(parsed).unwrap(),
                    status,
                    "bridge update event is the status wire shape plus type"
                );
            }
            changes::SPACE_CHANGED_EVENT => check_space_changed_event(event),
            changes::SECRETS_CHANGED_EVENT => check_secret_metadata_event(event),
            changes::WEBHOOKS_CHANGED_EVENT => check_webhook_metadata_event(event),
            changes::LIBRARY_CHANGED_EVENT => check_library_event(event),
            changes::COMPACTION_CHANGED_EVENT => {
                let scope = event["scope"].as_str().expect("scope");
                assert!(["device", "project", "workspace", "conversation"].contains(&scope));
                assert_eq!(
                    *event,
                    changes::compaction_changed_payload(scope, event["owner_id"].as_str())
                );
            }
            changes::ALERTS_CHANGED_EVENT => check_alerts_changed_event(event),
            changes::MODELS_CHANGED_EVENT => {
                assert_eq!(*event, changes::models_changed_payload());
            }
            changes::HARNESSES_CHANGED_EVENT => {
                let revision = event["revision"].as_u64().expect("a revision");
                assert_eq!(*event, changes::harnesses_changed_payload(revision));
            }
            other => panic!("{other}: the bridge sends no such push"),
        }
    }
}

/// Every push the bridge sends has an example. The announced change events are
/// the list the greeting carries; the rest are the session's own frames.
#[test]
fn every_push_the_bridge_sends_has_an_example() {
    let seen: BTreeSet<String> = event_examples()
        .iter()
        .map(|event| event["type"].as_str().unwrap().to_string())
        .collect();
    let sent = changes::ANNOUNCED_EVENTS.iter().copied().chain([
        "term.output",
        "term.reset",
        "term.closed",
        "rtc.ice",
    ]);
    for kind in sent {
        assert!(seen.contains(kind), "{kind}: no example in events.json");
    }
}

#[test]
fn candidate_diagnostics_are_announced_without_exposing_peer_addresses() {
    assert!(capabilities(false).contains(&"rtc.candidateDiagnostics"));
    assert!(changes::ANNOUNCED_EVENTS.contains(&"rtc.diagnostics"));
    let diagnostics = event_examples()
        .into_iter()
        .find(|event| event["type"] == "rtc.diagnostics")
        .expect("candidate diagnostics fixture");
    assert_eq!(diagnostics["reason"], "mdns-unresolved");
    assert_eq!(diagnostics["candidates"]["host_mdns"], 1);
    assert_eq!(diagnostics["candidates"]["mdns_unresolved"], 1);
    assert!(diagnostics.get("address").is_none());
    assert!(diagnostics.get("candidate").is_none());
}

#[test]
fn candidate_diagnostics_use_the_existing_wire_fixture_envelopes() {
    for name in ["session.hello", "events"] {
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{name}.json")));
        assert!(
            fixture.get("candidate_diagnostics").is_none(),
            "feature version documentation belongs with the capability, not as a wire fixture field"
        );
    }
}

#[test]
fn project_file_sources_are_announced_with_scoped_contract_examples() {
    assert!(capabilities(false).contains(&"fs.projectSources"));
    for method in ["fs.tree", "fs.read", "fs.write"] {
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        assert_eq!(fixture["project_sources"]["since"], "3.9.0");
        assert_eq!(
            fixture["project_sources"]["capability"],
            "fs.projectSources"
        );
        let example = fixture["examples"]
            .as_array()
            .unwrap()
            .iter()
            .find(|example| example["params"]["project_id"] == "proj-1")
            .unwrap();
        assert_eq!(example["params"]["source_id"], "source-2");
        let handler = &v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap()
            .1;
        handler.parse_params(&example["params"]).unwrap();
        assert_eq!(
            handler.round_trip_result(&example["result"]).unwrap(),
            example["result"]
        );
    }
}

#[test]
fn project_source_paths_are_announced_on_every_scoped_file_verb() {
    assert!(capabilities(false).contains(&"fs.projectSourcePath"));
    for method in [
        "fs.tree",
        "fs.read",
        "fs.write",
        "fs.createDirectory",
        "fs.createFile",
        "fs.uploadBegin",
    ] {
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        assert_eq!(fixture["project_source_path"]["since"], "3.17.0");
        assert_eq!(
            fixture["project_source_path"]["capability"],
            "fs.projectSourcePath"
        );
        let example = fixture["examples"]
            .as_array()
            .unwrap()
            .iter()
            .find(|example| example["params"]["source_path"].is_string())
            .unwrap_or_else(|| panic!("{method}: no source_path example"));
        let handler = &v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap()
            .1;
        handler.parse_params(&example["params"]).unwrap();
    }
}

#[test]
fn watch_scoped_unread_is_announced_with_its_semantics() {
    assert!(capabilities(false).contains(&"unread.watchScoped"));
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert_eq!(greeting["watch_scoped_unread"]["since"], "3.19.0");
    assert_eq!(greeting["watch_scoped_unread"]["unwatched_count"], 0);
}

#[test]
fn thread_page_activity_mode_is_typed_and_optional() {
    let handler = &v1::methods()
        .iter()
        .find(|(name, _)| *name == "thread.page")
        .unwrap()
        .1;
    let original = serde_json::json!({"entity_id": "run-7", "limit": 20});
    handler.parse_params(&original).unwrap();
    for activity in ["bounded", "newest"] {
        let mut params = original.clone();
        params["activity"] = serde_json::json!(activity);
        handler.parse_params(&params).unwrap();
    }
    for invalid in [
        serde_json::json!("all"),
        serde_json::json!("Newest"),
        serde_json::json!(true),
        serde_json::json!(1),
        serde_json::json!({}),
    ] {
        let mut params = original.clone();
        params["activity"] = invalid;
        assert!(handler.parse_params(&params).is_err());
    }
}

#[test]
fn lean_activity_is_announced_with_newest_item_and_exact_digest() {
    assert_eq!(API_VERSION, "3.97.0");
    assert!(capabilities(false).contains(&"threads.leanActivity"));
    let fixture = read_json(&fixtures_root().join("v1/thread.page.json"));
    assert_eq!(fixture["lean_activity"]["since"], "3.20.0");
    assert_eq!(
        fixture["lean_activity"]["capability"],
        "threads.leanActivity"
    );
    let example = fixture["examples"]
        .as_array()
        .unwrap()
        .iter()
        .find(|example| example["params"]["activity"] == "newest")
        .expect("lean page example");
    let digest = &example["result"]["activity_digests"][0];
    assert_eq!(digest["rows"], 8);
    assert_eq!(digest["tool_calls"], 6);
    let items = example["result"]["items"].as_array().unwrap();
    let newest = items
        .iter()
        .filter(|item| item["type"] == "event")
        .collect::<Vec<_>>();
    assert_eq!(newest.len(), 1);
    assert_eq!(newest[0]["data"]["sequence"], digest["through_sequence"]);
}

#[test]
fn lean_activity_fixture_examples_match_reachable_pages() {
    use build_bridge::thread::{Thread, ThreadItem};
    let fixture = read_json(&fixtures_root().join("v1/thread.page.json"));
    let examples: Vec<_> = fixture["examples"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|example| example["params"]["activity"] == "newest")
        .collect();
    let newest = examples[0]["result"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "event")
        .unwrap();
    let message = &fixture["result"]["items"][0];
    let mut thread = Thread::new("run-7");
    for sequence in 1..=29 {
        let mut item = message.clone();
        item["data"]["sequence"] = serde_json::json!(sequence);
        item["data"]["id"] = serde_json::json!(format!("message-{sequence}"));
        item["data"]["body"] = serde_json::json!("read the post path");
        thread
            .items
            .push(serde_json::from_value::<ThreadItem>(item).unwrap());
    }
    for sequence in 30..=37 {
        let mut item = newest.clone();
        item["data"]["sequence"] = serde_json::json!(sequence);
        item["data"]["id"] = serde_json::json!(format!("event-{sequence}"));
        if matches!(sequence, 35 | 36) {
            item["data"]["event"] = serde_json::json!("narration");
            item["data"].as_object_mut().unwrap().remove("outcome");
        }
        thread
            .items
            .push(serde_json::from_value::<ThreadItem>(item).unwrap());
    }
    thread
        .items
        .push(serde_json::from_value::<ThreadItem>(message.clone()).unwrap());
    thread.normalize("run-7");
    for example in examples {
        let params = &example["params"];
        let actual = thread.wire_value_page_newest_activity(
            params["after_sequence"].as_u64(),
            params["before_sequence"].as_u64(),
            params["limit"].as_u64().unwrap() as usize,
            params["newest"].as_bool().unwrap_or(false),
        );
        for field in [
            "items",
            "activity_digests",
            "thread_total",
            "thread_last_sequence",
            "oldest_sequence",
            "has_more",
        ] {
            assert_eq!(actual[field], example["result"][field], "{params}: {field}");
        }
    }
}

/// The seventeen Git verbs a project source's Changes uses, each of which
/// takes `project_id` + `source_id` + `source_path` since 3.21.0 (#529).
const PROJECT_SOURCE_GIT_VERBS: [&str; 17] = [
    "git.status",
    "git.diff",
    "git.changeset_diff",
    "git.log",
    "git.show",
    "git.unpushed",
    "git.refs",
    "git.stage",
    "git.discard",
    "git.commit",
    "git.fetch",
    "git.pull",
    "git.push",
    "git.stash",
    "git.stash_pop",
    "git.merge_abort",
    "git.checkout_ref",
];

#[test]
fn project_source_git_is_announced_on_every_git_verb_with_an_example() {
    assert!(capabilities(false).contains(&"git.projectSources"));
    for method in PROJECT_SOURCE_GIT_VERBS {
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        assert_eq!(fixture["project_sources"]["since"], "3.21.0", "{method}");
        assert_eq!(
            fixture["project_sources"]["capability"], "git.projectSources",
            "{method}"
        );
        assert_eq!(
            fixture["project_sources"]["refused_with"]["moved"], "conflict",
            "{method}"
        );
        assert!(
            fixture["errors"]
                .as_array()
                .unwrap()
                .contains(&serde_json::json!("conflict")),
            "{method}: a moved source is refused with conflict"
        );
        let example = fixture["examples"]
            .as_array()
            .unwrap()
            .iter()
            .find(|example| example["params"]["source_path"].is_string())
            .unwrap_or_else(|| panic!("{method}: no project source example"));
        assert_eq!(example["params"]["source_id"], "source-2", "{method}");
        let handler = &v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap()
            .1;
        handler.parse_params(&example["params"]).unwrap();
        assert_eq!(
            handler.round_trip_result(&example["result"]).unwrap(),
            example["result"],
            "{method}"
        );
    }
}

#[test]
fn project_source_changes_are_announced_with_a_scope_and_an_item() {
    assert!(capabilities(false).contains(&"changes.projectSources"));
    let fixture = read_json(&fixtures_root().join("v1/changes.subscribe.json"));
    let sources = &fixture["project_sources"];
    assert_eq!(sources["since"], "3.21.0");
    assert_eq!(sources["capability"], "changes.projectSources");
    let handler = &v1::methods()
        .iter()
        .find(|(name, _)| *name == "changes.subscribe")
        .unwrap()
        .1;
    handler.parse_params(&sources["params"]).unwrap();
    assert_eq!(sources["params"]["scope"]["kind"], "project_source");

    let source_items: Vec<Value> = event_examples()
        .into_iter()
        .filter(|event| event["subscription_id"] == sources["params"]["subscription_id"])
        .flat_map(|event| event["items"].as_array().cloned().unwrap_or_default())
        .collect();
    assert!(!source_items.is_empty(), "events.json has a source frame");
    for item in &source_items {
        let scope = &sources["params"]["scope"];
        for field in ["project_id", "source_id", "source_path"] {
            assert_eq!(item["project_source"][field], scope[field], "{item}");
        }
    }
}

/// Project workers ride one capability: the roster read that asks for them,
/// each agent's purpose, the pin by id, and the only purpose `agent.add`
/// accepts. The legacy shape is the pinned coordinator alone.
#[test]
fn project_workers_are_announced_with_their_roster_read_and_purposes() {
    assert_eq!(API_VERSION, "3.97.0");
    let advertised = capabilities(false);
    assert!(advertised.contains(&"agents.projectWorkers"));
    assert!(advertised.contains(&"agent.list"));
    let list = read_json(&fixtures_root().join("v1/agent.list.json"));
    assert_eq!(list["since"], "3.21.0");
    assert_eq!(
        list["project_workers"]["capability"],
        "agents.projectWorkers"
    );
    assert_eq!(list["params"]["include_project_workers"], true);
    let agents = list["result"]["agents"].as_array().unwrap();
    assert_eq!(agents[0]["id"], list["result"]["pinned_agent_id"]);
    let purposes: Vec<&str> = agents
        .iter()
        .map(|agent| agent["project_role"].as_str().unwrap())
        .collect();
    assert_eq!(purposes, ["coordinator", "worker"]);
    let add = read_json(&fixtures_root().join("v1/agent.add.json"));
    assert_eq!(add["project_workers"]["since"], "3.21.0");
    assert_eq!(add["project_workers"]["params"][0], "project_role");
    let remove = read_json(&fixtures_root().join("v1/agent.remove.json"));
    assert_eq!(remove["pinned_coordinator"]["since"], "3.21.0");
}

/// Terminal selectors are separately advertised: file/Git source capabilities
/// never authorize sending a new selector to an older terminal implementation.
#[test]
fn project_source_terminals_are_announced_with_exact_scope_and_legacy_examples() {
    assert!(capabilities(false).contains(&"term.projectSources"));
    for method in ["term.create", "term.list", "term.attach", "term.close"] {
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        let sources = &fixture["project_sources"];
        assert_eq!(sources["since"], "3.21.0", "{method}");
        assert_eq!(sources["capability"], "term.projectSources", "{method}");
        assert_eq!(
            sources["params"],
            serde_json::json!(["project_id", "source_id", "source_path"])
        );
        assert_eq!(sources["refused_with"]["moved"], "conflict", "{method}");
        assert_eq!(
            sources["refused_with"]["foreign_terminal"], "not_found",
            "{method}"
        );
        assert_eq!(sources["plain_folder"], "supported", "{method}");
        assert!(
            fixture["params"].get("source_id").is_none(),
            "{method}: legacy example retained"
        );
        let example = &fixture["examples"][0];
        assert_eq!(example["params"]["source_id"], "source-2", "{method}");
        assert!(example["params"]["source_path"].is_string(), "{method}");
        assert!(fixture["errors"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!("conflict")));
    }
}

#[test]
fn sync_base_path_precondition_is_announced_and_typed() {
    assert!(capabilities(false).contains(&"sources.syncBasePath"));
    let fixture = read_json(&fixtures_root().join("v1/project.sync_source.json"));
    assert_eq!(fixture["source_path"]["capability"], "sources.syncBasePath");
    assert_eq!(fixture["source_path"]["since"], "3.21.0");
    let handler = &v1::methods()
        .iter()
        .find(|(method, _)| *method == "project.sync_source")
        .unwrap()
        .1;
    assert!(
        handler.parse_params(&fixture["params"]).is_ok(),
        "legacy sync remains valid"
    );
    assert!(handler
        .parse_params(&fixture["examples"][0]["params"])
        .is_ok());
    let mut malformed = fixture["examples"][0]["params"].clone();
    malformed["source_path"] = serde_json::json!(5);
    assert!(handler.parse_params(&malformed).is_err());
}

/// A task handed to a new project worker, and an assignment a client can
/// retry, ride one capability: the `new_project_agent` assignee kind and
/// `operation_id` on `tasks.assign`, whose dispatch names no workspace and
/// echoes the client's id.
#[test]
fn project_worker_assignment_is_announced_with_its_kind_and_operation_id() {
    assert_eq!(API_VERSION, "3.97.0");
    assert!(capabilities(false).contains(&"tasks.assignProjectAgent"));
    let assign = read_json(&fixtures_root().join("v1/tasks.assign.json"));
    let example = &assign["project_agent_assignment"];
    assert_eq!(example["since"], "3.21.0");
    assert_eq!(example["capability"], "tasks.assignProjectAgent");
    let params: v1::tasks::TasksAssignParams =
        serde_json::from_value(example["params"].clone()).expect("the example params parse");
    assert_eq!(params.operation_id.as_deref(), Some("op-assign-7c1e"));
    assert_eq!(params.assignee["kind"], "new_project_agent");
    let dispatch = &example["dispatch"];
    assert_eq!(dispatch["kind"], params.assignee["kind"]);
    assert_eq!(dispatch["operation_id"], example["params"]["operation_id"]);
    assert!(dispatch["workspace_id"].is_null(), "{dispatch}");
    serde_json::from_value::<v1::tasks::TaskDispatch>(dispatch.clone())
        .expect("the example dispatch is a TaskDispatch");
}

#[test]
fn waiting_on_contract_announces_scoped_verbs_in_the_unreleased_minor() {
    let advertised = capabilities(false);
    assert!(advertised.contains(&"tasks.waitingOn"));
    assert!(!advertised.contains(&"tasks.link"));
    for method in [
        "tasks.waiting_on.add",
        "tasks.waiting_on.remove",
        "tasks.waiting_on.blocks",
    ] {
        assert!(advertised.contains(&method), "{method}: absent capability");
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        assert_eq!(fixture["since"], "3.21.0");
        let (_, handler) = v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap();
        for field in [
            "actor",
            "blocked",
            "unblocked",
            "generation",
            "operation_id",
            "resolved_by",
        ] {
            let mut injected = fixture["params"].clone();
            injected[field] = serde_json::json!(true);
            assert!(
                handler.parse_params(&injected).is_err(),
                "{method}: accepted {field}"
            );
        }
    }
}

#[test]
fn waiting_on_contract_pins_delivery_states_and_resolution_provenance() {
    let fixture = read_json(&fixtures_root().join("v1/tasks.assign.json"));
    let states: BTreeSet<_> = fixture["examples"]
        .as_array()
        .expect("waiting assignment examples")
        .iter()
        .filter_map(|example| example["delivery_state"].as_str())
        .collect();
    assert_eq!(
        states,
        BTreeSet::from(["waiting", "queued", "failed", "delivered"])
    );
    let get = read_json(&fixtures_root().join("v1/tasks.get.json"));
    let reasons: BTreeSet<_> = get["examples"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|example| {
            example["result"]["task"]["dependencies"]["waiting_on"]
                .as_array()
                .into_iter()
                .flatten()
        })
        .filter_map(|edge| edge["resolved_by"].as_str())
        .collect();
    assert_eq!(
        reasons,
        BTreeSet::from(["close", "done", "review_approved"])
    );
}

#[test]
fn waiting_on_contract_pins_closed_blocker_notices_and_unblock_payload() {
    let fixture = read_json(&fixtures_root().join("v1/thread.page.json"));
    let notice = fixture["examples"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|example| example["result"]["items"].as_array().into_iter().flatten())
        .map(|item| &item["data"])
        .find(|message| message["task_notice"]["action"] == "unblocked")
        .expect("closed prerequisite notice");
    let body = notice["body"].as_str().unwrap();
    for instruction in [
        "closed without Done",
        "assess",
        "comment_task",
        "an ask alert",
    ] {
        assert!(body.contains(instruction), "missing {instruction}");
    }
    assert!(notice.get("mentions_user").is_none());
    let get = read_json(&fixtures_root().join("v1/tasks.get.json"));
    let event = get["examples"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|example| {
            example["result"]["timeline"]
                .as_array()
                .into_iter()
                .flatten()
        })
        .find(|entry| entry["kind"] == "unblocked")
        .expect("unblock event");
    for key in [
        "resolved_task_ids",
        "closed_without_done_task_ids",
        "removed_task_ids",
        "cause_event_ids",
    ] {
        assert!(event["payload"][key].is_array(), "missing {key}");
    }
}

/// Project purpose survives an unnamed worker leaving the roster. These
/// optional identity facts share the unreleased worker minor and require no
/// request gating; old task identities remain valid.
#[test]
fn project_task_identities_document_purpose_after_worker_removal() {
    for method in ["tasks.get", "tasks.list"] {
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        assert_eq!(fixture["project_identities"]["since"], "3.21.0", "{method}");
        let example = fixture["examples"]
            .as_array()
            .unwrap()
            .iter()
            .find(|example| {
                let task = if method == "tasks.get" {
                    &example["result"]["task"]
                } else {
                    &example["result"]["tasks"][0]
                };
                task["identities"]["project-removed-worker"].is_object()
            })
            .expect("removed project worker identity example");
        let task = if method == "tasks.get" {
            &example["result"]["task"]
        } else {
            &example["result"]["tasks"][0]
        };
        let worker = &task["identities"]["project-removed-worker"];
        assert_eq!(worker["project_role"], "worker", "{method}");
        assert_eq!(worker["name"], Value::Null, "{method}");
        assert_eq!(worker["available"], false, "{method}");
        assert_eq!(
            task["identities"]["project-pin"]["project_role"],
            "coordinator"
        );
        let handler = &v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap()
            .1;
        assert_eq!(
            handler.round_trip_result(&example["result"]).unwrap(),
            example["result"]
        );
    }
    let thread = read_json(&fixtures_root().join("v1/thread.page.json"));
    assert_eq!(thread["project_identities"]["since"], "3.21.0");
    let notice = &thread["project_identities"]["notice"];
    let typed: build_bridge::thread::TaskNotice = serde_json::from_value(notice.clone()).unwrap();
    assert_eq!(serde_json::to_value(typed).unwrap(), *notice);
    assert_eq!(notice["actor"]["identity"]["project_role"], "worker");
    assert_eq!(notice["actor"]["identity"]["name"], Value::Null);
}

#[test]
fn retention_floor_is_an_additive_generation_scoped_contract() {
    assert!(capabilities(false).contains(&"thread.retention"));
    for method in ["thread.page", "thread.activity", "thread.user_messages"] {
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        assert_eq!(fixture["result"]["history_start_sequence"], 30);
    }
}

#[test]
fn task_aggregate_membership_wire_contract() {
    let advertised = capabilities(false);
    for capability in [
        "tasks.counts",
        "tasks.lookup",
        "tasks.listWatched",
        "tasks.listAttention",
        "tasks.listLinkedWorkspace",
        "tasks.listTracked",
        "tasks.listReviewMode",
        "tasks.listOrder",
        "tasks.listReadiness",
        "tasks.listExcludeAssignee",
    ] {
        assert!(advertised.contains(&capability), "missing {capability}");
    }
    let (_, handler) = v1::methods()
        .iter()
        .find(|(name, _)| *name == "tasks.list")
        .unwrap();
    for (field, value) in [
        ("watched", serde_json::json!(true)),
        ("attention_rule", serde_json::json!("asked")),
        ("linked_workspace_id", serde_json::json!("workspace-1")),
        ("tracker_agent_id", serde_json::json!("agent-1")),
        ("exclude_review_mode", serde_json::json!("snapshot")),
        ("order", serde_json::json!("anchor")),
        ("done_since", serde_json::json!(0)),
        ("unfinished", serde_json::json!(true)),
        ("blocked", serde_json::json!(false)),
        ("held", serde_json::json!(false)),
        ("undelivered", serde_json::json!(false)),
        ("exclude_assignee", serde_json::json!({"kind":"user"})),
    ] {
        let mut params = serde_json::json!({"project_id":"proj-1"});
        params[field] = value.clone();
        assert!(
            handler.parse_params(&params).is_err(),
            "legacy selector {field}"
        );
        params["summary"] = serde_json::json!(true);
        assert!(
            handler.parse_params(&params).is_ok(),
            "summary selector {field}"
        );
        params[field] = Value::Null;
        assert!(
            handler.parse_params(&params).is_err(),
            "null selector {field}"
        );
    }
}

#[test]
fn exact_task_aggregate_fixtures_pin_bounds_and_generation_refusal() {
    for method in ["tasks.counts", "tasks.lookup"] {
        let fixture = read_json(&fixtures_root().join("v1").join(format!("{method}.json")));
        assert_eq!(fixture["since"], "3.27.0");
        assert_eq!(fixture["max_result_bytes"], 65_536);
        assert!(fixture["result"]["basis"].is_string());
        if method == "tasks.counts" {
            assert_eq!(
                fixture["basis_fencing"]["scenarios"]
                    .as_array()
                    .unwrap()
                    .len(),
                3
            );
            assert_eq!(
                fixture["basis_fencing"]["mutation_reply"],
                "No query basis is returned by mutation acknowledgment."
            );
        }
    }
}

#[test]
fn exact_task_stream_fixtures_pin_partition_and_generation_refusal() {
    let fixture = read_json(&fixtures_root().join("v1/tasks.list.json"));
    let exact = &fixture["exact_queries"];
    assert_eq!(exact["summary_required"], true);
    let (_, handler) = v1::methods()
        .iter()
        .find(|(name, _)| *name == "tasks.list")
        .unwrap();
    for stream in exact["agent_surface_streams"]["streams"]
        .as_array()
        .unwrap()
    {
        assert!(
            handler.parse_params(&stream["params"]).is_ok(),
            "{}",
            stream["group"]
        );
    }
    let tracked = exact["agent_surface_streams"]["streams"]
        .as_array()
        .unwrap()
        .iter()
        .find(|stream| stream["group"] == "Tracked")
        .unwrap();
    assert_eq!(
        tracked["params"]["exclude_assignee"]["agent_id"],
        tracked["params"]["tracker_agent_id"]
    );
    assert!(tracked["params"].get("state").is_none());
    assert!(tracked["params"].get("status").is_none());

    assert_eq!(
        exact["generation_mismatch"]["details"]["reason"],
        "task_query_basis_changed"
    );
    assert_eq!(exact["generation_mismatch"]["details"]["restart"], true);
}

#[test]
fn review_commit_reads_and_anchors_are_independently_announced() {
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    let advertised = capabilities(false);
    for capability in [
        "tasks.review.commits",
        "tasks.review.commit",
        "tasks.review.since",
        "git.showPaths",
        "tasks.review.anchorCommit",
    ] {
        assert!(advertised.contains(&capability), "missing {capability}");
        assert!(
            greeting["result"]["capabilities"]
                .as_array()
                .unwrap()
                .iter()
                .any(|value| value == capability),
            "greeting missing {capability}"
        );
    }
}

#[test]
fn review_commit_read_fixtures_parse_typed_requests_and_results() {
    let fixture = read_json(&fixtures_root().join("v1/tasks.review.diff.json"));
    assert_eq!(fixture["commit_reads"]["since"], "3.28.0");
    for mode in ["commits", "commit", "since"] {
        let example = fixture["examples"]
            .as_array()
            .unwrap()
            .iter()
            .find(|example| example["params"]["mode"] == mode)
            .unwrap();
        serde_json::from_value::<v1::reviews::ReviewDiffParams>(example["params"].clone())
            .unwrap_or_else(|error| panic!("{mode} params: {error}"));
        serde_json::from_value::<build_bridge::reviews::read::ReviewReadResult>(
            example["result"].clone(),
        )
        .unwrap_or_else(|error| panic!("{mode} result: {error}"));
    }
}

#[test]
fn since_review_fixtures_expose_previous_head_and_base_fallback() {
    let fixture = read_json(&fixtures_root().join("v1/tasks.review.diff.json"));
    for baseline in ["previous_head", "base"] {
        let example = fixture["examples"]
            .as_array()
            .unwrap()
            .iter()
            .find(|example| example["result"]["since_baseline"] == baseline)
            .unwrap();
        assert_eq!(example["params"]["mode"], "since");
        if baseline == "base" {
            assert_eq!(example["result"]["rewritten"], true);
        }
        let result = serde_json::from_value::<build_bridge::reviews::read::ReviewReadResult>(
            example["result"].clone(),
        )
        .expect("typed since result");
        let encoded = serde_json::to_value(result).unwrap();
        assert_eq!(encoded["since_baseline"], baseline);
    }
}

#[test]
fn review_open_work_task_link_has_an_independent_capability() {
    assert!(capabilities(false).contains(&"tasks.review.forTask"));
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert!(greeting["result"]["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|value| value == "tasks.review.forTask"));
    let fixture = read_json(&fixtures_root().join("v1/tasks.review.open.json"));
    let params: v1::reviews::ReviewOpenParams =
        serde_json::from_value(fixture["params"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(params).unwrap()["for_task_id"],
        "task-work-1"
    );
    assert_eq!(
        fixture["result"]["task"]["links"]["parent_task_id"],
        "task-work-1"
    );
    let opened: v1::reviews::ReviewOpenResult =
        serde_json::from_value(fixture["result"].clone()).unwrap();
    let encoded = serde_json::to_value(opened).unwrap();
    assert!(encoded["review"]["pull_request"]
        .get("for_task_id")
        .is_none());
    assert_eq!(encoded["task"]["links"]["parent_task_id"], "task-work-1");
    let workspace = read_json(&fixtures_root().join("v1/workspace.get.json"));
    let detail: v1::workspace::WorkspaceDetail =
        serde_json::from_value(workspace["examples"][0]["result"].clone()).unwrap();
    let encoded = serde_json::to_value(detail).unwrap();
    assert_eq!(
        encoded["active_review"]["parent_task_id"],
        "task-01K5ZQ8M4T0J7WQ2R6X3YB9C4D"
    );
}

#[test]
fn work_task_detail_fixture_preserves_bounded_child_review_links() {
    let fixture = read_json(&fixtures_root().join("v1/tasks.get.json"));
    let detail: v1::tasks::TaskDetail = serde_json::from_value(fixture["result"].clone()).unwrap();
    let encoded = serde_json::to_value(detail).unwrap();
    assert_eq!(encoded["task"]["linked_reviews"][0]["number"], 13);
    assert_eq!(
        encoded["task"]["linked_reviews"][0]["parent_task_id"],
        encoded["task"]["id"]
    );
    assert!(encoded["task"].get("linked_reviews_truncated").is_none());
}

#[test]
fn review_verdict_loop_features_are_independently_announced() {
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    for capability in [
        "tasks.review.reject",
        "tasks.review.author",
        "tasks.review.verdictDelivery",
    ] {
        assert!(
            capabilities(false).contains(&capability),
            "missing {capability}"
        );
        assert!(greeting["result"]["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|value| value == capability));
    }
    let fixture = read_json(&fixtures_root().join("v1/tasks.comment.json"));
    assert_eq!(fixture["verdict_loop"]["since"], "3.30.0");
    assert_eq!(fixture["verdict_loop"]["reject"]["body_required"], true);
    let (_, handler) = v1::methods()
        .iter()
        .find(|(name, _)| *name == "tasks.comment")
        .unwrap();
    assert!(handler
        .parse_params(&fixture["verdict_loop"]["reject"]["params"])
        .is_ok());
}

#[test]
fn review_delivery_retry_is_a_strict_typed_mutation() {
    let (_, handler) = v1::methods()
        .iter()
        .find(|(name, _)| *name == "tasks.review.retryDelivery")
        .expect("retry delivery method");
    assert!(handler
        .parse_params(&serde_json::json!({"task_id":"task-1","comment_id":"comment-1"}))
        .is_ok());
    assert!(handler
        .parse_params(
            &serde_json::json!({"task_id":"task-1","comment_id":"comment-1","recipient":"other"})
        )
        .is_err());
}

#[test]
fn review_service_notice_markers_are_additive_read_only_wire_fields() {
    let fixture = read_json(&fixtures_root().join("v1/tasks.get.json"));
    assert_eq!(fixture["review_notices"]["since"], "3.30.0");
    for marker in [
        "revision_ready",
        "verdict_undelivered",
        "revision_undelivered",
    ] {
        let example = fixture["examples"]
            .as_array()
            .unwrap()
            .iter()
            .find(|example| example["result"]["timeline"][0]["review_notice"] == marker)
            .expect("review notice example");
        let comment: v1::tasks::TaskCommentView =
            serde_json::from_value(example["result"]["timeline"][0].clone()).unwrap();
        assert_eq!(
            serde_json::to_value(comment).unwrap()["review_notice"],
            marker
        );
        assert_eq!(example["result"]["timeline"][0]["author"]["kind"], "build");
    }
    let (_, handler) = v1::methods()
        .iter()
        .find(|(name, _)| *name == "tasks.comment")
        .unwrap();
    assert!(handler.parse_params(&serde_json::json!({"task_id":"task-1","body":"Spoofed service notice","review_notice":"revision_ready"})).is_err());
}

#[test]
fn snapshot_retirement_announces_legacy_summary_marker() {
    assert_eq!(API_VERSION, "3.97.0");
    assert!(capabilities(false).contains(&"tasks.review.snapshotRetired"));
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert_eq!(greeting["result"]["api_version"], API_VERSION);
    assert!(greeting["result"]["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|value| value == "tasks.review.snapshotRetired"));
    let fixture = read_json(&fixtures_root().join("v1/tasks.list.json"));
    assert_eq!(fixture["legacy_reviews"]["since"], "3.31.0");
    let result = &fixture["legacy_reviews"]["result"];
    let parsed: v1::tasks::TaskSummaries = serde_json::from_value(result.clone()).unwrap();
    assert_eq!(serde_json::to_value(parsed).unwrap(), *result);
    assert_eq!(result["tasks"][0]["legacy_review"], true);
    assert!(result["tasks"][0].get("review_summary").is_none());
}

#[test]
fn workspace_legacy_review_markers_survive_typed_serialization() {
    for method in ["workspace.get", "workspace.list"] {
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        assert_eq!(fixture["legacy_reviews"]["since"], "3.31.0");
        assert_eq!(
            fixture["legacy_reviews"]["capability"],
            "tasks.review.snapshotRetired"
        );
        let (_, handler) = v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap();
        let result = &fixture["legacy_reviews"]["result"];
        assert_eq!(
            handler.round_trip_result(result).unwrap(),
            *result,
            "{method}"
        );
        let row = if method == "workspace.get" {
            result
        } else {
            &result["workspaces"][0]
        };
        assert_eq!(row["legacy_review"], true);
        assert!(row.get("active_review").is_none());
    }
}

#[test]
fn secrets_contract_is_advertised_with_the_complete_feature() {
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    for names in [
        &greeting["result"]["events"],
        &greeting["result"]["changes"]["kinds"],
    ] {
        assert!(names
            .as_array()
            .unwrap()
            .iter()
            .any(|name| name == "secrets.changed"));
    }

    let registered: BTreeSet<_> = v1::methods().iter().map(|(name, _)| *name).collect();
    let advertised: BTreeSet<_> = capabilities(true).into_iter().collect();
    for method in [
        "secrets.create",
        "secrets.list",
        "secrets.revoke",
        "secrets.audit",
    ] {
        assert!(registered.contains(method), "missing {method}");
        assert!(!UNADVERTISED_CAPABILITIES.contains(&method));
        assert!(advertised.contains(method), "missing advertised {method}");
    }
    for feature in [
        "secrets.attachments",
        "secrets.sealedUpload",
        "secrets.metadataEvents",
    ] {
        assert!(!UNADVERTISED_CAPABILITIES.contains(&feature));
        assert!(advertised.contains(feature), "missing advertised {feature}");
    }
}

#[test]
fn creation_attempt_contracts_are_additive_and_strict() {
    assert_eq!(API_VERSION, "3.97.0");
    assert!(capabilities(false).contains(&"environments"));
    assert!(capabilities(false).contains(&"environments.create"));
    assert!(capabilities(false).contains(&"projects.addedSources"));
    for method in [
        "environment.create",
        "environment.discard_unused",
        "environment.create_project",
        "project.discard_unused",
    ] {
        let (_, handler) = v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap_or_else(|| panic!("missing creation method {method}"));
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        handler.parse_params(&fixture["params"]).unwrap();
        assert_eq!(
            handler.round_trip_result(&fixture["result"]).unwrap(),
            fixture["result"]
        );
        let mut invalid = fixture["params"].clone();
        invalid["unknown_creation_param"] = serde_json::json!(true);
        assert!(handler.parse_params(&invalid).is_err());
    }
    let (_, workspace) = v1::methods()
        .iter()
        .find(|(name, _)| *name == "workspace.create")
        .unwrap();
    let fixture = read_json(&fixtures_root().join("v1/workspace.create.json"));
    assert!(fixture["params"]["continues"].is_string());
    workspace.parse_params(&fixture["params"]).unwrap();
}

#[test]
fn project_deletion_preview_is_the_3_77_capability_addition() {
    let previous = read_json(&fixtures_root().join("history/verbs-3.76.json"));
    let previous = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.77.json"));
    assert_eq!(released["api_version"], "3.77.0");
    let released = string_set(&released, "capabilities");
    let added: BTreeSet<_> = released.difference(&previous).map(String::as_str).collect();
    assert_eq!(
        added,
        BTreeSet::from(["project.delete_preview", "projects.deletePreview"])
    );
}

#[test]
fn project_only_creation_omits_workspace_in_the_request_and_result() {
    let previous = read_json(&fixtures_root().join("history/verbs-3.75.json"));
    let released = read_json(&fixtures_root().join("history/verbs-3.76.json"));
    assert_eq!(released["api_version"], "3.76.0");
    let added = string_set(&released, "capabilities");
    let previous = string_set(&previous, "capabilities");
    assert_eq!(
        added
            .difference(&previous)
            .map(String::as_str)
            .collect::<Vec<_>>(),
        ["project_only_creation"]
    );
    for method in ["environment.create", "environment.create_project"] {
        let (_, handler) = v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap();
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        let params_with = |edit: fn(&mut Value)| {
            let mut params = fixture["params"].clone();
            let project = if method == "environment.create" {
                &mut params["project"]
            } else {
                &mut params
            };
            edit(project);
            params
        };
        let null = params_with(|project| project["workspace"] = Value::Null);
        assert!(handler.parse_params(&null).is_err(), "{method}");
        let unknown =
            params_with(|project| project["project_agent"] = serde_json::json!({"unknown":true}));
        assert!(handler.parse_params(&unknown).is_err(), "{method}");
        let params = params_with(|project| {
            project
                .as_object_mut()
                .unwrap()
                .remove("workspace")
                .unwrap();
            project["project_agent"] = serde_json::json!({});
        });
        handler.parse_params(&params).unwrap();
        let mut result = fixture["result"].clone();
        result.as_object_mut().unwrap().remove("workspace").unwrap();
        assert_eq!(
            handler.round_trip_result(&result).unwrap(),
            result,
            "{method}"
        );
    }
}

#[test]
fn creation_progress_fixture_is_typed_and_nonterminal() {
    let fixture = read_json(&fixtures_root().join("v1/writes.progress.json"));
    for event in fixture["events"].as_array().unwrap() {
        let value: build_bridge::api::writes::WriteProgressEvent = typed(event, "write progress");
        assert_eq!(serde_json::to_value(value).unwrap(), *event);
        assert!(event.get("outcome").is_none());
    }
}

#[test]
fn environment_edit_contracts_are_advertised_and_strict() {
    assert_eq!(API_VERSION, "3.97.0");
    for feature in ["projects.rename", "environments.rename"] {
        assert!(capabilities(false).contains(&feature));
        assert!(!UNADVERTISED_CAPABILITIES.contains(&feature));
    }
    for method in [
        "project.rename",
        "environment.rename",
        "environment.add_source",
        "environment.remove_source",
        "environment.update_source",
        "environment.sync_source",
        "environment.set_isolation",
    ] {
        let (_, handler) = v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap_or_else(|| panic!("missing released method {method}"));
        assert!(!UNADVERTISED_CAPABILITIES.contains(&method));
        assert!(capabilities(false).contains(&method));
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        assert_eq!(fixture["since"], "3.39.0");
        handler.parse_params(&fixture["params"]).unwrap();
        assert_eq!(
            handler.round_trip_result(&fixture["result"]).unwrap(),
            fixture["result"]
        );
        let mut invalid = fixture["params"].clone();
        invalid["unknown_edit_param"] = serde_json::json!(true);
        assert!(handler.parse_params(&invalid).is_err());
    }
}

#[test]
fn project_archive_wire_is_strict_additive_and_advertised() {
    assert_eq!(API_VERSION, "3.97.0");
    assert!(capabilities(false).contains(&"projects.archive"));
    for method in ["project.archive", "project.restore"] {
        assert!(capabilities(false).contains(&method));
        assert!(!UNADVERTISED_CAPABILITIES.contains(&method));
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        assert_eq!(fixture["since"], "3.39.0");
        let (_, handler) = v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap();
        handler.parse_params(&fixture["params"]).unwrap();
        assert_eq!(
            handler.round_trip_result(&fixture["result"]).unwrap(),
            fixture["result"]
        );
        let mut invalid = fixture["params"].clone();
        invalid["unknown_archive_param"] = serde_json::json!(true);
        assert!(handler.parse_params(&invalid).is_err());
    }
    let project = read_json(&fixtures_root().join("v1/project.list.json"));
    assert!(project["result"]["projects"][0]
        .get("archived_at")
        .is_some());
}

#[test]
fn environment_and_project_delete_contracts_are_additive_and_strict() {
    assert_eq!(API_VERSION, "3.97.0");
    for name in [
        "environments.delete",
        "projects.deleteTasks",
        "projects.deletePreview",
        "project.delete_preview",
        "environment.delete",
    ] {
        assert!(capabilities(false).contains(&name));
    }
    for method in ["environment.delete", "project.delete"] {
        let (_, handler) = v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap();
        let params = if method == "environment.delete" {
            serde_json::json!({"environment_id":"env-1"})
        } else {
            serde_json::json!({"project_id":"proj-1","confirm":true,"tasks":"delete","confirmation":"preview"})
        };
        handler.parse_params(&params).unwrap();
        let mut invalid = params.clone();
        invalid["unexpected"] = serde_json::json!(true);
        assert!(handler.parse_params(&invalid).is_err());
        invalid = params;
        invalid["tasks"] = serde_json::json!("keep");
        assert!(handler.parse_params(&invalid).is_err());
    }
}

#[test]
fn secrets_contract_includes_environment_scope() {
    use build_bridge::api::v1::secrets::{ListParams, SecretScope};
    use serde_json::json;
    assert_eq!(API_VERSION, "3.97.0");
    assert!(capabilities(false).contains(&"secrets.environmentScope"));
    for method in ["secrets.list", "secrets.revoke", "secrets.audit"] {
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        let handler = v1::methods()
            .iter()
            .find(|(name, _)| *name == method)
            .unwrap()
            .1;
        let mut params = fixture["params"].clone();
        params["scope"] = json!({"environment_id":"env-synthetic"});
        handler.parse_params(&params).unwrap();
        params["scope"]["unknown"] = json!(true);
        assert!(handler.parse_params(&params).is_err());
    }
    for scope in [
        json!({}),
        json!({"environment_id":""}),
        json!({"project_id":"p","environment_id":"e"}),
        json!({"environment_id":"e","stage":{"owner_id":"o","conversation_id":"a","generation":"g","draft_id":null}}),
    ] {
        assert!(
            serde_json::from_value::<SecretScope>(scope).map_or(true, |s| s.validate().is_err())
        );
    }
    let parsed: ListParams =
        serde_json::from_value(json!({"scope":{"environment_id":"env-synthetic"}})).unwrap();
    assert!(parsed.scope.validate().is_ok());
    let list = read_json(&fixtures_root().join("v1/secrets.list.json"));
    let mut params = list["params"].clone();
    let legacy: ListParams = serde_json::from_value(params.clone()).unwrap();
    assert!(!legacy.include_environment);
    assert!(serde_json::to_value(legacy)
        .unwrap()
        .get("include_environment")
        .is_none());
    params["include_environment"] = json!(true);
    assert!(
        serde_json::from_value::<ListParams>(params.clone())
            .unwrap()
            .include_environment
    );
    params["include_environment"] = json!("true");
    assert!(serde_json::from_value::<ListParams>(params).is_err());
    let fixture = read_json(&fixtures_root().join("v1/secrets.create.json"));
    let mut params = fixture["params"].clone();
    params["grant"] = json!({"scope":"environment","environment_id":"env-synthetic"});
    let handler = v1::methods()
        .iter()
        .find(|(name, _)| *name == "secrets.create")
        .unwrap()
        .1;
    handler.parse_params(&params).unwrap();
    params["grant"]["project_id"] = json!("p");
    assert!(handler.parse_params(&params).is_err());
}

/// Sub-task placement (#1217 S1) and the sub-task selectors (#1220 S2) are
/// announced once the board shows sub-tasks (#1224 S5), in the greeting
/// fixture's `subtasks` block as well as its capability list.
#[test]
fn subtask_capabilities_are_announced_in_the_greeting() {
    assert_eq!(API_VERSION, "3.97.0");
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert_eq!(greeting["subtasks"]["since"], "3.43.0");
    for name in ["tasks.subtasks", "tasks.listSubtasks"] {
        assert!(!UNADVERTISED_CAPABILITIES.contains(&name), "{name}");
        assert!(FEATURE_CAPABILITIES.contains(&name), "{name}");
        assert!(capabilities(false).contains(&name), "{name}");
        assert!(capabilities(true).contains(&name), "{name}");
        assert!(
            greeting["subtasks"]["capabilities"]
                .as_array()
                .unwrap()
                .contains(&serde_json::json!(name)),
            "{name}"
        );
    }
}

/// S2 (#1220): sub-task counts, the parent digest and the list selectors are
/// served under their own feature name. The sub-task selectors parse as the fixture pins them, need `summary`,
/// and refuse null like every exact selector.
#[test]
fn subtask_selector_fixture_parses_and_needs_a_summary_list() {
    let fixture = read_json(&fixtures_root().join("v1/tasks.list.json"));
    let pinned = &fixture["subtask_queries"];
    assert_eq!(pinned["since"], "3.43.0");
    assert_eq!(pinned["capability"], "tasks.listSubtasks");
    assert_eq!(pinned["advertised"], true);
    let (_, handler) = v1::methods()
        .iter()
        .find(|(name, _)| *name == "tasks.list")
        .unwrap();
    assert!(handler.parse_params(&pinned["example"]).is_ok());
    for name in pinned["selectors"].as_object().unwrap().keys() {
        let value = if name == "parent_task_id" {
            serde_json::json!("task-parent")
        } else {
            serde_json::json!(true)
        };
        let listed =
            serde_json::json!({"project_id":"proj-1","summary":true, name.as_str(): value});
        assert!(handler.parse_params(&listed).is_ok(), "{name}");
        let bare = serde_json::json!({"project_id":"proj-1", name.as_str(): value});
        assert!(handler.parse_params(&bare).is_err(), "{name} needs summary");
        let null = serde_json::json!({"project_id":"proj-1","summary":true, name.as_str(): null});
        assert!(handler.parse_params(&null).is_err(), "{name} refuses null");
    }
}

#[test]
fn task_secret_detail_retains_its_read_only_release() {
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    let advertised = greeting["result"]["capabilities"].as_array().unwrap();
    assert_eq!(greeting["result"]["api_version"], API_VERSION);
    assert!(advertised.contains(&Value::from("tasks.secretDetail")));
    assert!(capabilities(false).contains(&"tasks.secretDetail"));
    assert!(!build_bridge::api::writes::ACK_CONFIRM_METHODS.contains(&"tasks.secretDetail"));
    let fixture = read_json(&fixtures_root().join("v1/tasks.secretDetail.json"));
    assert_eq!(fixture["since"], "3.45.0");
    assert_eq!(fixture["result"]["task"]["secrets"][0]["scope"], "project");
    assert_eq!(
        fixture["result"]["timeline"][1]["secrets"],
        serde_json::json!([])
    );
    assert!(fixture["result"]["timeline"][0].get("secrets").is_none());
}

#[test]
fn task_secret_attachments_are_advertised_in_the_feature_minor() {
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert_eq!(API_VERSION, "3.97.0");
    assert_eq!(greeting["task_secret_attachments"]["since"], "3.46.0");
    assert_eq!(
        greeting["task_secret_attachments"]["capabilities"],
        serde_json::json!(["tasks.secretAttachments"])
    );
    for qa_agent in [false, true] {
        assert!(capabilities(qa_agent).contains(&"tasks.secretAttachments"));
    }
}

#[test]
fn agent_turn_open_is_optional_on_the_digest() {
    use build_bridge::api::v1::thread::AgentDigest;

    let fixture = read_json(&fixtures_root().join("v1/agent.add.json"));
    let mut row = fixture["result"]["agent"].clone();
    assert_eq!(fixture["turn_open"]["since"], "3.47.0");
    assert!(capabilities(false).contains(&"agents.turnOpen"));

    for open in [true, false] {
        row["turn_open"] = serde_json::json!(open);
        let digest: AgentDigest = serde_json::from_value(row.clone()).unwrap();
        assert_eq!(digest.turn_open, Some(open));
        assert_eq!(serde_json::to_value(digest).unwrap()["turn_open"], open);
    }
    row.as_object_mut().unwrap().remove("turn_open");
    let legacy: AgentDigest = serde_json::from_value(row).unwrap();
    assert!(legacy.turn_open.is_none());
    assert!(serde_json::to_value(legacy)
        .unwrap()
        .get("turn_open")
        .is_none());
}

#[test]
fn secret_management_is_advertised_in_its_feature_minor() {
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert_eq!(API_VERSION, "3.97.0");
    assert_eq!(greeting["secret_management"]["since"], "3.49.0");
    assert_eq!(
        greeting["secret_management"]["capabilities"],
        serde_json::json!(["secrets.management"])
    );

    let staged = read_json(&fixtures_root().join("history/verbs-3.48.json"));
    assert_eq!(staged["api_version"], "3.48.0");
    let older = staged["capabilities"].as_array().unwrap();
    for name in ["secrets.edit", "secrets.inventory"] {
        assert!(older.contains(&Value::from(name)));
        let fixture = read_json(&fixtures_root().join(format!("v1/{name}.json")));
        assert_eq!(fixture["since"], "3.48.0");
    }
    assert!(!older.contains(&Value::from("secrets.management")));
    let released = read_json(&fixtures_root().join("history/verbs-3.49.json"));
    assert_eq!(released["api_version"], "3.49.0");
    assert!(released["capabilities"]
        .as_array()
        .unwrap()
        .contains(&Value::from("secrets.management")));
    assert!(capabilities(false).contains(&"secrets.management"));
}

#[test]
fn task_asks_have_a_feature_capability_and_synchronous_dismissal() {
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert_eq!(greeting["task_asks"]["since"], "3.51.0");
    let capabilities = capabilities(false);
    let staged = read_json(&fixtures_root().join("history/verbs-3.50.json"));
    assert_eq!(staged["api_version"], "3.50.0");
    let previous_capabilities = staged["capabilities"].as_array().unwrap();
    for name in ["tasks.asks", "tasks.dismiss_ask"] {
        assert!(capabilities.contains(&name));
        assert!(!previous_capabilities.contains(&Value::from(name)));
    }
    assert!(!greeting["result"]["ack_confirm_methods"]
        .as_array()
        .unwrap()
        .contains(&Value::from("tasks.dismiss_ask")));

    let dismissal = read_json(&fixtures_root().join("v1/tasks.dismiss_ask.json"));
    assert_eq!(dismissal["since"], "3.51.0");
    assert_eq!(
        dismissal["result"]["comment_id"],
        dismissal["params"]["comment_id"]
    );
    assert_fixture_result_round_trips("tasks.dismiss_ask", &dismissal["result"]);
}

#[test]
fn failed_message_dismissal_has_a_feature_capability_and_immediate_write() {
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert_eq!(greeting["failed_message_dismissal"]["since"], "3.52.0");
    let capabilities = capabilities(false);
    let before_dismissal = read_json(&fixtures_root().join("history/verbs-3.51.json"));
    assert_eq!(before_dismissal["api_version"], "3.51.0");
    let before_capabilities = string_set(&before_dismissal, "capabilities");
    for name in ["threads.dismissFailed", "thread.dismiss_failed"] {
        assert!(capabilities.contains(&name));
        assert!(!before_capabilities.contains(name));
    }
    assert!(!greeting["result"]["ack_confirm_methods"]
        .as_array()
        .unwrap()
        .contains(&Value::from("thread.dismiss_failed")));
}

#[test]
fn review_approval_waits_are_the_3_53_capability_addition() {
    let before = read_json(&fixtures_root().join("history/verbs-3.52.json"));
    assert_eq!(before["api_version"], "3.52.0");
    let before_capabilities = string_set(&before, "capabilities");
    for name in ["threads.dismissFailed", "thread.dismiss_failed"] {
        assert!(before_capabilities.contains(name));
    }
    let released = read_json(&fixtures_root().join("history/verbs-3.53.json"));
    assert_eq!(released["api_version"], "3.53.0");
    let added: Vec<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !before_capabilities.contains(name))
        .collect();
    assert_eq!(added, ["tasks.waitingOnReviewApproval"]);
}

const WEBHOOK_SETTINGS_VERBS: [&str; 4] = [
    "webhooks.list",
    "webhooks.calls",
    "webhooks.delete",
    "webhooks.rotate",
];

/// 3.54.0 served the webhook settings verbs but announced nothing new: the
/// verbs and `webhooks.v1` stayed withheld until delivery was wired (#1520).
#[test]
fn webhook_settings_were_the_withheld_3_54_addition() {
    let before = read_json(&fixtures_root().join("history/verbs-3.53.json"));
    let released = read_json(&fixtures_root().join("history/verbs-3.54.json"));
    assert_eq!(released["api_version"], "3.54.0");
    assert_eq!(
        string_set(&released, "capabilities"),
        string_set(&before, "capabilities")
    );
    let released_verbs = string_set(&released, "verbs");
    for method in WEBHOOK_SETTINGS_VERBS {
        assert!(!released_verbs.contains(method), "{method}");
    }
}

/// 3.55.0 first advertises `webhooks.v1` and the four settings verbs, once
/// verified calls reach agents (#1520). Clients still gate on the capability.
#[test]
fn webhooks_are_the_3_55_capability_addition() {
    let previous = read_json(&fixtures_root().join("history/verbs-3.54.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.55.json"));
    assert_eq!(released["api_version"], "3.55.0");
    let added: BTreeSet<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    let expected: BTreeSet<_> = WEBHOOK_SETTINGS_VERBS
        .into_iter()
        .chain(["webhooks.v1"])
        .map(String::from)
        .collect();
    assert_eq!(added, expected);
    for name in &expected {
        assert!(
            !UNADVERTISED_CAPABILITIES.contains(&name.as_str()),
            "{name}"
        );
    }
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    let advertised = greeting["result"]["capabilities"].as_array().unwrap();
    for name in &expected {
        assert!(advertised.contains(&Value::from(name.as_str())), "{name}");
    }
    for method in WEBHOOK_SETTINGS_VERBS {
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        assert_eq!(fixture["since"], "3.55.0", "{method}");
    }
}

/// 3.56.0 adds `inbox.messageFacts`: optional `last_message_at` and
/// `ended_at` on agent digests and `last_comment_at` on task summaries
/// (#1611). No verb changes; absent fields mean unknown.
#[test]
fn inbox_message_facts_are_the_3_56_capability_addition() {
    let previous = read_json(&fixtures_root().join("history/verbs-3.55.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.56.json"));
    assert_eq!(released["api_version"], "3.56.0");
    let added: Vec<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    assert_eq!(added, ["inbox.messageFacts"]);
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert!(greeting["result"]["capabilities"]
        .as_array()
        .unwrap()
        .contains(&Value::from("inbox.messageFacts")));
}

/// 3.57.0 adds `rift.install`: the two verbs that offer and run the confirmed
/// install of the pinned Rift CLI. Older bridges announce neither.
#[test]
fn rift_install_is_the_3_57_capability_addition() {
    let previous = read_json(&fixtures_root().join("history/verbs-3.56.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.57.json"));
    assert_eq!(released["api_version"], "3.57.0");
    let added: Vec<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    assert_eq!(
        added,
        [
            "bridge.install_rift",
            "bridge.rift_install_status",
            "rift.install"
        ]
    );
    for method in ["bridge.install_rift", "bridge.rift_install_status"] {
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        assert_eq!(fixture["since"], "3.57.0", "{method}");
    }
}

/// 3.58.0 adds `compaction.harnessDefault`: the word `"harness_default"` as a
/// scope or conversation compaction choice. No verb changes. Bridges without
/// it accept only numbers and null.
#[test]
fn harness_default_compaction_is_the_3_58_capability_addition() {
    let previous = read_json(&fixtures_root().join("history/verbs-3.57.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.58.json"));
    assert_eq!(released["api_version"], "3.58.0");
    let added: Vec<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    assert_eq!(added, ["compaction.harnessDefault"]);
    let methods = v1::methods();
    for method in [
        "settings.get",
        "settings.set",
        "project.set_compaction",
        "workspace.set_compaction",
        "conversation.settings",
        "agent.list",
    ] {
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        let note = &fixture["harness_default_compaction"];
        assert_eq!(note["since"], "3.58.0", "{method}");
        assert_eq!(note["capability"], "compaction.harnessDefault", "{method}");
        let handler = &methods.iter().find(|(name, _)| *name == method).unwrap().1;
        for example in fixture["examples"].as_array().unwrap() {
            handler.parse_params(&example["params"]).unwrap();
            assert_eq!(
                handler.round_trip_result(&example["result"]).unwrap(),
                example["result"],
                "{method}"
            );
        }
    }
}

/// 3.59.0 adds `device.metrics`: CPU, memory and drive readings. Bridges
/// without it announce no such capability, so clients never ask them.
#[test]
fn device_metrics_is_the_3_59_capability_addition() {
    let previous = read_json(&fixtures_root().join("history/verbs-3.58.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.59.json"));
    assert_eq!(released["api_version"], "3.59.0");
    let added: Vec<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    assert_eq!(added, ["device.metrics"]);
    let methods = v1::methods();
    let handler = &methods
        .iter()
        .find(|(name, _)| *name == "device.metrics")
        .unwrap()
        .1;
    handler.parse_params(&serde_json::json!({})).unwrap();
    handler
        .parse_params(&serde_json::json!({"path": "/"}))
        .unwrap_err();
    for state in ["warming-up", "stale", "partial", "unsupported"] {
        let reply = read_json(&fixtures_root().join(format!("device-metrics/{state}.json")));
        assert_eq!(handler.round_trip_result(&reply).unwrap(), reply, "{state}");
    }
}

/// 3.60.0 marks the models a recording reaches as sound. The mark is absent
/// everywhere else, so clients read a missing one as "cannot listen".
#[test]
fn model_audio_input_is_the_3_60_capability_addition() {
    let previous = read_json(&fixtures_root().join("history/verbs-3.59.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.60.json"));
    assert_eq!(released["api_version"], "3.60.0");
    let added: Vec<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    assert_eq!(added, ["models.audioInput"]);
    let fixture = read_json(&fixtures_root().join("v1/models.list.json"));
    let note = &fixture["audio_input"];
    assert_eq!(note["since"], "3.60.0");
    assert_eq!(note["capability"], "models.audioInput");
    let marked = |provider: &Value| {
        let models = provider["models"].as_array().unwrap();
        models
            .iter()
            .filter(|model| model["audio_input"] == true)
            .count()
    };
    let providers = fixture["result"]["providers"].as_array().unwrap();
    assert_eq!(providers.iter().map(marked).collect::<Vec<_>>(), [0, 1]);
}

#[test]
fn dynamic_catalog_has_an_additive_wire_shape_and_a_reserved_capability() {
    let fixture = read_json(&fixtures_root().join("v1/models.list.json"));
    let contract = &fixture["dynamic_catalog"];
    let capability = build_bridge::api::DYNAMIC_MODEL_CATALOG_CAPABILITY;
    assert_eq!(contract["since"], "3.82.0");
    assert_eq!(contract["capability"], capability);
    assert_eq!(contract["advertised"], false);
    assert!(UNADVERTISED_CAPABILITIES.contains(&capability));
    for qa in [false, true] {
        assert!(!capabilities(qa).contains(&capability));
    }
    let methods = v1::methods();
    let handler = &methods
        .iter()
        .find(|(name, _)| *name == "models.list")
        .unwrap()
        .1;
    handler.parse_params(&contract["params"]).unwrap();
    handler
        .parse_params(&serde_json::json!({"include_dynamic": null}))
        .unwrap_err();
    handler
        .parse_params(&serde_json::json!({"include_dynamic": true, "unknown": true}))
        .unwrap_err();
    let legacy = &fixture["result"];
    assert_eq!(handler.round_trip_result(legacy).unwrap(), *legacy);
    let mut extended = legacy.clone();
    extended["dynamic_harnesses"] = contract["dynamic_harnesses"].clone();
    assert_eq!(handler.round_trip_result(&extended).unwrap(), extended);
    extended["dynamic_harnesses"][1] = contract["partial_offer"].clone();
    assert_eq!(handler.round_trip_result(&extended).unwrap(), extended);

    let mut explicit_zero = extended.clone();
    explicit_zero["dynamic_harnesses"][0]["dropped_models"] = serde_json::json!(0);
    assert_eq!(handler.round_trip_result(&explicit_zero).unwrap(), extended);
}

#[test]
fn dynamic_catalog_overflow_round_trips_as_a_discovery_error() {
    let fixture = read_json(&fixtures_root().join("v1/models.list.json"));
    let mut reply = fixture["result"].clone();
    reply["dynamic_harnesses"] = serde_json::json!([fixture["dynamic_catalog"]["oversized_offer"]]);
    let methods = v1::methods();
    let handler = &methods
        .iter()
        .find(|(name, _)| *name == "models.list")
        .unwrap()
        .1;
    assert_eq!(handler.round_trip_result(&reply).unwrap(), reply);
    assert_eq!(
        reply["dynamic_harnesses"][0]["discovery"],
        serde_json::json!({"state":"error","code":"catalog_too_large"})
    );
}

#[test]
fn settings_wire_preserves_dynamic_role_and_default_selections() {
    use build_bridge::api::v1::board::{ProjectAgentView, RoleModelView, SettingsSetParams};
    let long_id = format!("mock/org/{}:model", "x".repeat(300));
    let role = serde_json::json!({
        "provider": "pi_rpc", "model": long_id, "roles": ["reviewer"],
        "capability": "generalist"
    });
    let project_default = serde_json::json!({
        "provider": "opencode", "model": "mock/org/claude@20250514", "effort": "meditative"
    });
    let params = serde_json::json!({
        "role_models": [role], "project_agent": project_default
    });
    assert_eq!(
        v1::normalize_as::<SettingsSetParams>(&params).unwrap(),
        params
    );
    let role_view: RoleModelView = serde_json::from_value(role.clone()).unwrap();
    let default_view: ProjectAgentView = serde_json::from_value(project_default.clone()).unwrap();
    assert_eq!(serde_json::to_value(role_view).unwrap(), role);
    assert_eq!(serde_json::to_value(default_view).unwrap(), project_default);
}

/// 3.61.0 adds the readings kept over time and what one project has been doing
/// and occupies. Each method name is its own capability, so clients never ask
/// a bridge without it.
#[test]
fn device_history_and_project_details_are_the_3_61_capability_additions() {
    const ADDED: [&str; 5] = [
        "device.metrics_history",
        "project.activity",
        "project.activity_commits",
        "project.disk",
        "project.measure_disk",
    ];
    let previous = read_json(&fixtures_root().join("history/verbs-3.60.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.61.json"));
    assert_eq!(released["api_version"], "3.61.0");
    let added: Vec<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    assert_eq!(added, ADDED);
    let methods = v1::methods();
    for method in ADDED {
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        assert_eq!(fixture["since"], "3.61.0", "{method}");
        let handler = &methods.iter().find(|(name, _)| *name == method).unwrap().1;
        handler.parse_params(&fixture["params"]).unwrap();
        let mut unknown = fixture["params"].clone();
        unknown["path"] = Value::from("/");
        handler.parse_params(&unknown).unwrap_err();
    }
}

/// 3.62.0 snoozes tasks and agents and lets the user end a chat. Two feature
/// names announce the row facts and the ending, beside the verbs themselves.
#[test]
fn snooze_and_ending_a_chat_are_the_3_62_capability_additions() {
    let previous = read_json(&fixtures_root().join("history/verbs-3.61.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.62.json"));
    assert_eq!(released["api_version"], "3.62.0");
    let added: Vec<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    assert_eq!(
        added,
        [
            "conversation.complete",
            "conversation.snooze",
            "conversation.unsnooze",
            "inbox.completeChat",
            "inbox.snooze",
            "tasks.snooze",
            "tasks.unsnooze",
        ]
    );
}

/// 3.68.0 reads what a project's agents published. Publishing has no verb:
/// only an agent's own tools do it.
#[test]
fn project_pages_and_assets_are_the_3_68_capability_additions() {
    const ADDED: [&str; 3] = ["project.asset_read", "project.library", "project.page"];
    let previous = read_json(&fixtures_root().join("history/verbs-3.67.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.68.json"));
    assert_eq!(released["api_version"], "3.68.0");
    let added: Vec<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    assert_eq!(added, ADDED);
    let methods = v1::methods();
    for method in ADDED {
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        assert_eq!(fixture["since"], "3.68.0", "{method}");
        let handler = &methods.iter().find(|(name, _)| *name == method).unwrap().1;
        handler.parse_params(&fixture["params"]).unwrap();
        let mut unknown = fixture["params"].clone();
        unknown["path"] = Value::from("/");
        handler.parse_params(&unknown).unwrap_err();
    }
}

/// 3.69.0 adds alerts and levels, all of them named in the greeting along with
/// the event that follows them (#423, #426).
#[test]
fn alerts_and_levels_are_the_3_69_capability_additions() {
    use build_bridge::api::v1::alerts::{ALERTS_CAPABILITY, ALERT_METHODS};
    let previous = read_json(&fixtures_root().join("history/verbs-3.68.json"));
    let released = read_json(&fixtures_root().join("history/verbs-3.69.json"));
    assert_eq!(released["api_version"], "3.69.0");
    let expected: BTreeSet<_> = ALERT_METHODS
        .into_iter()
        .chain([ALERTS_CAPABILITY])
        .map(String::from)
        .chain(string_set(&previous, "capabilities"))
        .collect();
    assert_eq!(string_set(&released, "capabilities"), expected);
    assert!(!UNADVERTISED_CAPABILITIES.contains(&ALERTS_CAPABILITY));
    assert!(ALERT_METHODS
        .iter()
        .all(|method| !UNADVERTISED_CAPABILITIES.contains(method)));
    let greeting = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert!(string_set(&greeting["result"], "events").contains("alerts.changed"));
    let methods = v1::methods();
    for method in ALERT_METHODS {
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        assert_eq!(fixture["since"], "3.69.0", "{method}");
        assert!(methods.iter().any(|(name, _)| *name == method), "{method}");
    }
}

/// 3.70.0 says where the user's own messages are, and nothing they say.
#[test]
fn user_message_marks_are_the_3_70_capability_addition() {
    const METHOD: &str = "thread.user_messages";
    let previous = read_json(&fixtures_root().join("history/verbs-3.69.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.70.json"));
    assert_eq!(released["api_version"], "3.70.0");
    let added: Vec<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    assert_eq!(added, [METHOD]);
    let fixture = read_json(&fixtures_root().join(format!("v1/{METHOD}.json")));
    assert_eq!(fixture["since"], "3.70.0");
    for message in fixture["result"]["messages"].as_array().unwrap() {
        let fields: Vec<_> = message.as_object().unwrap().keys().collect();
        assert_eq!(fields, ["created_at", "id", "sequence"]);
    }
}

/// 3.71.0 adds only Voice names, which a greeting carries when that bridge has
/// Voice turned on. The static greeting stays as 3.70.0 left it (#1941).
#[test]
fn the_3_71_voice_additions_stay_out_of_the_static_greeting() {
    let before = read_json(&fixtures_root().join("history/verbs-3.70.json"));
    let released = read_json(&fixtures_root().join("history/verbs-3.71.json"));
    assert_eq!(released["api_version"], "3.71.0");
    for names in ["verbs", "capabilities"] {
        assert_eq!(string_set(&released, names), string_set(&before, names));
    }
    let greeted = capabilities(false);
    assert!(!greeted.iter().any(|name| name.starts_with("voice.")));
}

/// 3.72.0 adds transcription: recordings turned into text on the device.
#[test]
fn transcription_is_the_3_72_capability_addition() {
    use build_bridge::api::v1::transcription::{TRANSCRIPTION_CAPABILITY, TRANSCRIPTION_METHODS};
    let previous = read_json(&fixtures_root().join("history/verbs-3.70.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.72.json"));
    assert_eq!(released["api_version"], "3.72.0");
    let added: BTreeSet<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    let expected = TRANSCRIPTION_METHODS
        .into_iter()
        .chain([TRANSCRIPTION_CAPABILITY])
        .map(String::from);
    assert_eq!(added, expected.collect());
    for method in TRANSCRIPTION_METHODS {
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        assert_eq!(fixture["since"], "3.72.0", "{method}");
        assert!(fixture["result"].get("key").is_none(), "{method}");
    }
}

/// 3.73.0 adds Build's own transcription engine: installed on request, never
/// from an address the caller names.
#[test]
fn the_transcription_engine_is_the_3_73_capability_addition() {
    use build_bridge::api::v1::transcription_engine::{ENGINE_CAPABILITY, ENGINE_METHODS};
    let previous = read_json(&fixtures_root().join("history/verbs-3.72.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.73.json"));
    assert_eq!(released["api_version"], "3.73.0");
    let added: BTreeSet<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    let expected = ENGINE_METHODS
        .into_iter()
        .chain([ENGINE_CAPABILITY])
        .map(String::from);
    assert_eq!(added, expected.collect());
    for method in ENGINE_METHODS {
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        assert_eq!(fixture["since"], "3.73.0", "{method}");
    }
    let install = read_json(&fixtures_root().join("v1/transcription.engine_install.json"));
    let named: Vec<_> = install["params"].as_object().unwrap().keys().collect();
    assert_eq!(named, ["release"]);
}

#[test]
fn chat_replies_are_advertised_and_typed() {
    let previous = read_json(&fixtures_root().join("history/verbs-3.74.json"));
    let previous_capabilities = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.75.json"));
    assert_eq!(released["api_version"], "3.75.0");
    let added: BTreeSet<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !previous_capabilities.contains(name))
        .collect();
    assert_eq!(added, BTreeSet::from(["thread.replies".to_string()]));

    let fixture = read_json(&fixtures_root().join("v1/thread.post.json"));
    let params = &fixture["examples"][0]["params"];
    let typed = v1::parse_params::<v1::thread::ThreadPostParams>(params).unwrap();
    assert_eq!(typed.reply_to.as_deref(), Some("message-45"));
    let mut invalid = params.clone();
    invalid["reply_to"] = serde_json::json!({ "message_id": "message-45" });
    assert!(v1::parse_params::<v1::thread::ThreadPostParams>(&invalid).is_err());

    let fixture = read_json(&fixtures_root().join("v1/thread.page.json"));
    let page = &fixture["examples"][0]["result"];
    assert_fixture_result_round_trips("thread.page", page);
    assert_eq!(
        page["items"][0]["data"]["reply_to"]["message_id"],
        "message-45"
    );
}

/// 3.78.0 adds only `voice.clock.v1`, which a greeting carries when that bridge
/// has Voice turned on (#2002).
#[test]
fn the_3_78_voice_addition_stays_out_of_the_static_greeting() {
    let previous = read_json(&fixtures_root().join("history/verbs-3.77.json"));
    let voice = read_json(&fixtures_root().join("history/verbs-3.78.json"));
    assert_eq!(voice["api_version"], "3.78.0");
    assert_eq!(
        string_set(&voice, "capabilities"),
        string_set(&previous, "capabilities")
    );
    assert!(!capabilities(false).contains(&"voice.clock.v1"));
}

/// An indefinite snooze is `until: null`, said out loud: leaving `until` out
/// is refused, so a client's slip cannot silence an item for good.
#[test]
fn a_snooze_names_its_end_or_says_there_is_none() {
    let methods = v1::methods();
    for method in ["tasks.snooze", "conversation.snooze", "alerts.snooze"] {
        let handler = &methods.iter().find(|(name, _)| *name == method).unwrap().1;
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        let mut params = fixture["params"].clone();
        for until in [
            serde_json::json!("2026-09-20T13:00:00Z"),
            serde_json::json!(null),
        ] {
            params["until"] = until;
            handler.parse_params(&params).unwrap();
        }
        params.as_object_mut().unwrap().remove("until");
        handler.parse_params(&params).unwrap_err();
    }
}

/// Live audio is additive. No session, audio or transcript is a journaled write.
#[test]
fn live_transcription_is_the_3_74_capability_addition() {
    assert_eq!(API_VERSION, "3.97.0");
    let previous = read_json(&fixtures_root().join("history/verbs-3.73.json"));
    let before = string_set(&previous, "capabilities");
    let released = read_json(&fixtures_root().join("history/verbs-3.74.json"));
    assert_eq!(released["api_version"], "3.74.0");
    let added: BTreeSet<_> = string_set(&released, "capabilities")
        .into_iter()
        .filter(|name| !before.contains(name))
        .collect();
    let methods = [
        "transcription.live_append",
        "transcription.live_cancel",
        "transcription.live_start",
        "transcription.live_status",
    ];
    assert_eq!(
        added,
        methods
            .into_iter()
            .chain(["transcription.live"])
            .map(String::from)
            .collect()
    );
    let hello = read_json(&fixtures_root().join("v1/session.hello.json"));
    let journal = string_set(&hello["result"], "ack_confirm_methods");
    for method in methods {
        let fixture = read_json(&fixtures_root().join(format!("v1/{method}.json")));
        assert_eq!(fixture["since"], "3.74.0", "{method}");
        assert!(!journal.contains(method));
    }
}

#[test]
fn comment_readers_are_the_only_3_79_addition() {
    let previous = read_json(&fixtures_root().join("history/verbs-3.78.json"));
    let released = read_json(&fixtures_root().join("history/verbs-3.79.json"));
    assert_eq!(released["api_version"], "3.79.0");
    let mut expected = string_set(&previous, "capabilities");
    expected.insert("tasks.commentReads".into());
    assert_eq!(string_set(&released, "capabilities"), expected);
    let hello = read_json(&fixtures_root().join("v1/session.hello.json"));
    assert_eq!(hello["comment_reads"]["since"], "3.79.0");
    // The base greeting stayed unchanged until single-alert snoozes in 3.84.
    expected.extend(["alerts.snooze".to_string(), "alerts.unsnooze".to_string()]);
    let snooze = read_json(&fixtures_root().join("history/verbs-3.84.json"));
    assert_eq!(string_set(&snooze, "capabilities"), expected);
    expected.insert("fs.largeUploads".into());
    let voice_logs = read_json(&fixtures_root().join("history/verbs-3.86.json"));
    assert_eq!(string_set(&voice_logs, "capabilities"), expected);
    expected.insert("agents.projectWorkerSurfaces".into());
    let sensors = read_json(&fixtures_root().join("history/verbs-3.89.json"));
    assert_eq!(string_set(&sensors, "capabilities"), expected);
    expected.insert("connections.setup".into());
    let connections = read_json(&fixtures_root().join("history/verbs-3.90.json"));
    assert_eq!(string_set(&connections, "capabilities"), expected);
    expected.extend(["workspace.resume".into(), "workspace.suspend".into()]);
    let suspension = read_json(&fixtures_root().join("history/verbs-3.91.json"));
    assert_eq!(string_set(&suspension, "capabilities"), expected);
    expected.extend(
        [
            "inbox.pin",
            "conversation.set_inbox_pin",
            "tasks.set_inbox_pin",
        ]
        .map(String::from),
    );
    let pinned = read_json(&fixtures_root().join("history/verbs-3.92.json"));
    assert_eq!(string_set(&pinned, "capabilities"), expected);
    expected.insert("workspace.set_auto_suspend".into());
    let preferences = read_json(&fixtures_root().join("history/verbs-3.93.json"));
    assert_eq!(string_set(&preferences, "capabilities"), expected);
    expected.insert("agent.rename".into());
    let renamed = read_json(&fixtures_root().join("history/verbs-3.94.json"));
    assert_eq!(string_set(&renamed, "capabilities"), expected);
    expected.extend(["icon.list", "icon.read", "icon.set", "icons.v1"].map(String::from));
    let icons = read_json(&fixtures_root().join("history/verbs-3.95.json"));
    assert_eq!(string_set(&icons, "capabilities"), expected);
    let detail = read_json(&fixtures_root().join("v1/tasks.secretDetail.json"));
    let readers = &detail["result"]["timeline"][1]["readers"];
    assert!(readers[0]["read_at"].is_string());
    assert!(readers[1]["read_at"].is_null());
}

#[test]
fn spaces_are_the_only_3_96_capability_addition() {
    let hello = read_json(&fixtures_root().join("v1/session.hello.json"));
    let icons = read_json(&fixtures_root().join("history/verbs-3.95.json"));
    let mut expected = string_set(&icons, "capabilities");
    expected.extend(
        [
            "project.set_space",
            "space.key_get",
            "space.key_install",
            "spaces.v1",
        ]
        .map(String::from),
    );
    let spaces = previous_release_manifest();
    assert_eq!(string_set(&spaces, "capabilities"), expected);
    assert_eq!(string_set(&hello["result"], "capabilities"), expected);
}

#[test]
fn workspace_suspension_adds_only_opt_in_operations_and_fields() {
    let hello = read_json(&fixtures_root().join("v1/session.hello.json"));
    for operation in [
        "workspace.suspend",
        "workspace.resume",
        "workspace.set_auto_suspend",
    ] {
        assert!(capabilities(false).contains(&operation));
        assert!(hello["result"]["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|verb| verb == operation));
    }
    let fixture = read_json(&fixtures_root().join("v1/workspace.list.json"));
    let rows = fixture["examples"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|item| {
            let rows = item["result"]["workspaces"].as_array()?;
            rows.iter().find(|row| row["status"] == "suspended")
        })
        .expect("suspended workspace fixture");
    // The fields an older client reads still name the same workspace/owner.
    #[derive(serde::Deserialize)]
    struct PreviousRow {
        workspace_id: String,
        entity_id: String,
        status: String,
    }
    let old: PreviousRow = serde_json::from_value(rows.clone()).unwrap();
    assert_eq!(old.workspace_id, "ws-3f2a91c4");
    assert_eq!(old.entity_id, "run-8c41d2f0");
    assert_eq!(old.status, "suspended");
}
