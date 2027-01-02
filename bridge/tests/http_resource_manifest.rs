//! Generated transport placement must cover the real shared typed wire registry.
use build_bridge::api::{v1, LEGACY_METHODS, QA_METHODS};
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}
fn json(path: impl AsRef<Path>) -> Value {
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

#[test]
fn every_registered_method_is_explicitly_mapped_or_deliberately_excluded() {
    let manifest = json(root().join("fixtures/api/http/resource-manifest.json"));
    let methods: BTreeSet<_> = v1::methods()
        .iter()
        .map(|(name, _)| *name)
        .chain(LEGACY_METHODS.iter().copied())
        .chain(QA_METHODS.iter().copied())
        .collect();
    let exported: BTreeSet<_> = manifest["operations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|op| op["method"].as_str().unwrap())
        .collect();
    let excluded: BTreeSet<_> = manifest["exclusions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|op| op["method"].as_str().unwrap())
        .collect();
    assert!(exported.is_disjoint(&excluded));
    assert_eq!(
        exported.union(&excluded).copied().collect::<BTreeSet<_>>(),
        methods
    );
    for name in [
        "environment.list",
        "agent.start",
        "agent.interrupt",
        "session.hello",
        "term.list",
        "ping",
    ] {
        assert!(exported.contains(name), "nonterminal consumer {name}");
    }
    for name in ["agent.attach", "term.input", "rtc.offer", "stream.start"] {
        assert!(excluded.contains(name));
    }
}

#[test]
fn generated_examples_are_accepted_by_the_existing_typed_registry() {
    let manifest = json(root().join("fixtures/api/http/resource-manifest.json"));
    for (method, handler) in v1::methods() {
        let op = manifest["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|op| op["method"] == *method)
            .unwrap();
        assert!(op["contract"]["source"]
            .as_str()
            .unwrap()
            .starts_with("bridge/src/api/v1/"));
        let fixture = json(root().join(format!("fixtures/api/v1/{method}.json")));
        handler
            .parse_params(&fixture["params"])
            .unwrap_or_else(|e| panic!("{method}: {e}"));
        assert_eq!(
            handler.round_trip_result(&fixture["result"]).unwrap(),
            fixture["result"],
            "{method}"
        );
        let mut invalid = fixture["params"].clone();
        invalid["unrecognized_http_param"] = serde_json::json!(true);
        assert!(
            handler.parse_params(&invalid).is_err(),
            "{method} silently accepted unknown field"
        );
    }
}

#[test]
fn retired_legacy_writes_keep_http_routes_for_structured_refusals() {
    let manifest = json(root().join("fixtures/api/http/resource-manifest.json"));
    for method in [
        "tasks.review.snapshot",
        "tasks.review.act",
        "tasks.review.complete",
    ] {
        assert!(
            manifest["operations"]
                .as_array()
                .unwrap()
                .iter()
                .any(|operation| operation["method"] == method),
            "missing compatibility route {method}"
        );
    }
    assert_eq!(manifest["operations"].as_array().unwrap().len(), 232);
}

#[test]
fn creation_attempts_have_explicit_http_resources() {
    let manifest = json(root().join("fixtures/api/http/resource-manifest.json"));
    for (method, path) in [
        ("environment.create", "/v1/environments"),
        (
            "environment.discard_unused",
            "/v1/environments/{environment_id}/unused-discards",
        ),
        (
            "environment.create_project",
            "/v1/environments/{environment_id}/projects",
        ),
        (
            "project.discard_unused",
            "/v1/projects/{project_id}/unused-discards",
        ),
    ] {
        let operation = manifest["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|operation| operation["method"] == method)
            .unwrap_or_else(|| panic!("missing creation resource {method}"));
        assert_eq!(operation["verb"], "POST");
        assert_eq!(operation["path"], path);
    }
}

#[test]
fn terminal_contract_stays_outside_the_resource_manifest() {
    let manifest = json(root().join("fixtures/api/http/resource-manifest.json"));
    let contract = json(root().join("fixtures/api/http/terminal-websocket-v1.json"));
    let terminal_exclusions: BTreeSet<_> = manifest["exclusions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|op| {
            op["reason"]
                .as_str()
                .unwrap()
                .contains("WSS with WebRTC fallback")
        })
        .map(|op| op["method"].as_str().unwrap())
        .collect();
    assert_eq!(
        terminal_exclusions,
        BTreeSet::from([
            "agent.attach",
            "term.ack",
            "term.attach",
            "term.close",
            "term.create",
            "term.input",
            "term.resize"
        ]),
    );
    for path in ["/v1/terminal", "/v1/terminal-tickets"] {
        assert!(manifest["operations"]
            .as_array()
            .unwrap()
            .iter()
            .all(|op| op["path"] != path));
    }
    assert_eq!(
        manifest["transport"]["terminal"],
        contract["opening"]["base"]["transport"]["terminal"]
    );
    assert!(manifest["transport"].get("terminal_websocket").is_none());
}

#[test]
fn task_secret_detail_has_a_named_post_resource() {
    let manifest = json(root().join("fixtures/api/http/resource-manifest.json"));
    let path = "/v1/tasks/{task_id}/secret-detail-queries";
    let operation = manifest["operations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|operation| operation["method"] == "tasks.secretDetail")
        .unwrap();
    assert_eq!(operation["operationId"], "tasks_secretDetail");
    assert_eq!(operation["verb"], "POST");
    assert_eq!(operation["path"], path);
    assert_eq!(operation["pathParams"], serde_json::json!(["task_id"]));
    assert_eq!(operation["requires_events"], false);
    assert_eq!(operation["requestMaxBytes"], 8192);
    let openapi = json(root().join("fixtures/api/http/openapi.json"));
    assert_eq!(
        openapi["paths"][path]["post"]["operationId"],
        "tasks_secretDetail"
    );
}

#[test]
fn secret_management_resources_are_post_with_distinct_caps() {
    let manifest = json(root().join("fixtures/api/http/resource-manifest.json"));
    let operations = manifest["operations"].as_array().unwrap();
    for (method, id, path, max_bytes) in [
        (
            "secrets.inventory",
            "secrets_inventory",
            "/v1/secrets/inventory-queries",
            8192,
        ),
        (
            "secrets.edit",
            "secrets_edit",
            "/v1/secrets/{secret_id}/edits",
            65536,
        ),
    ] {
        let operation = operations
            .iter()
            .find(|operation| operation["method"] == method)
            .unwrap_or_else(|| panic!("missing {method}"));
        assert_eq!(operation["operationId"], id);
        assert_eq!(operation["verb"], "POST");
        assert_eq!(operation["path"], path);
        assert_eq!(operation["requestMaxBytes"], max_bytes);
        assert_eq!(operation["requires_events"], false);
    }
}

#[test]
fn workspace_suspension_has_explicit_http_resources() {
    let manifest = json(root().join("fixtures/api/http/resource-manifest.json"));
    for (method, path, verb) in [
        (
            "workspace.suspend",
            "/v1/workspaces/{workspace_id}/suspensions",
            "POST",
        ),
        (
            "workspace.resume",
            "/v1/workspaces/{workspace_id}/resumptions",
            "POST",
        ),
        (
            "workspace.set_auto_suspend",
            "/v1/workspaces/{workspace_id}/auto-suspension",
            "PUT",
        ),
    ] {
        let row = manifest["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["method"] == method)
            .unwrap_or_else(|| panic!("missing {method}"));
        assert_eq!(row["verb"], verb);
        assert_eq!(row["path"], path);
        assert_eq!(row["requires_events"], false);
    }
}

#[test]
fn icons_use_optional_routes_with_bounded_uploads() {
    let manifest = json(root().join("fixtures/api/http/resource-manifest.json"));
    let optional = json(root().join("fixtures/api/http/optional-operations.json"));
    for (method, verb, path) in [
        ("icon.list", "GET", "/v1/icons"),
        ("icon.read", "POST", "/v1/icon-queries"),
        ("icon.set", "PUT", "/v1/icons"),
    ] {
        let route = manifest["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|route| route["method"] == method)
            .unwrap();
        assert_eq!(route["verb"], verb);
        assert_eq!(route["path"], path);
        assert!(optional["legacy_client_optional"]
            .as_array()
            .unwrap()
            .contains(&route["operationId"]));
        if method == "icon.set" {
            assert_eq!(route["requestMaxBytes"], 196608);
        }
    }
}
