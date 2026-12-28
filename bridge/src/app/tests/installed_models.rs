//! What `models.list` offers once the installed CLIs have answered, and the
//! `models.changed` push that says they answered differently (#203).

use crate::app::AppMutex;
use std::sync::Mutex;

use super::*;
use crate::harness::dynamic_catalog::{DynamicHarness, DynamicModel, DynamicOffer, SelectionError};
use crate::harness::installed::{CliProbe, CliReading, ListedModel, Readings};

mod catalogue;

/// Every installed CLI at once: Claude Code at whatever version the test set,
/// and a codex that lists two models, one hidden.
struct InstalledClis {
    claude: Mutex<&'static str>,
}

impl InstalledClis {
    fn leaked(claude: &'static str) -> &'static Self {
        Box::leak(Box::new(Self {
            claude: Mutex::new(claude),
        }))
    }
}

impl CliProbe for InstalledClis {
    fn read(&self, binary: &str) -> CliReading {
        let version = |raw: &str| Some(semver::Version::parse(raw).unwrap());
        match binary {
            "claude" => CliReading {
                version: version(&self.claude.lock().unwrap()),
                listed: None,
            },
            "codex" => CliReading {
                version: version("0.155.1"),
                listed: Some(vec![
                    ListedModel {
                        resolved_id: None,
                        id: "gpt-6-sol".into(),
                        label: "GPT-6-Sol".into(),
                        hidden: false,
                        efforts: vec!["low".into(), "ultra".into()],
                        audio_input: false,
                    },
                    ListedModel {
                        resolved_id: None,
                        id: "gpt-reserve".into(),
                        label: "GPT-Reserve".into(),
                        hidden: true,
                        efforts: vec![],
                        audio_input: false,
                    },
                ]),
            },
            _ => CliReading::default(),
        }
    }
}

fn provider<'a>(listed: &'a Value, id: &str) -> &'a Value {
    listed["result"]["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|provider| provider["id"] == id)
        .unwrap_or_else(|| panic!("no {id} in {listed}"))
}

fn model_ids(provider: &Value) -> Vec<&str> {
    provider["models"]
        .as_array()
        .unwrap()
        .iter()
        .map(|model| model["id"].as_str().unwrap())
        .collect()
}

#[test]
fn models_list_offers_what_the_installed_clis_run() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(repo, dir.path().join("wt"), "main", true, "/tmp/m.sock")
        .with_cli_readings(Readings::answering_inline(InstalledClis::leaked("2.1.280")));

    let listed = state.handle(req("models.list", json!({})));

    assert_eq!(listed["ok"], true, "{listed}");
    for id in ["claude", "claude_adk"] {
        let claude = provider(&listed, id);
        assert!(!model_ids(claude).contains(&"claude-sonnet-5-5"), "{id}");
        assert!(model_ids(claude).contains(&"claude-opus-5-5"), "{id}");
        assert_eq!(claude["cli_name"], "Claude Code");
        assert_eq!(claude["cli_version"], "2.1.280");
        assert_eq!(
            claude["unavailable"],
            json!([
                { "id": "claude-fable-5-2", "label": "Claude Fable 5.2", "requires_cli": "2.1.319" },
                { "id": "claude-opus-5-6", "label": "Claude Opus 5.6", "requires_cli": "2.1.354" },
                { "id": "claude-sonnet-5-6", "label": "Claude Sonnet 5.6", "requires_cli": "2.1.354" },
                { "id": "claude-sonnet-5-5", "label": "Claude Sonnet 5.5", "requires_cli": "2.1.284" }
            ])
        );
    }
    assert!(
        !listed["result"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|model| model["id"] == "claude-sonnet-5-5"),
        "the flat list older clients read is the default harness's offer: {listed}"
    );
    for id in ["codex", "codex_app_server"] {
        let codex = provider(&listed, id);
        assert_eq!(model_ids(codex), ["gpt-6-sol"], "{id}");
        assert_eq!(codex["models"][0]["efforts"], json!(["low", "ultra"]));
        assert_eq!(codex["cli_name"], "Codex");
        assert_eq!(codex["cli_version"], "0.155.1");
        assert_eq!(codex["unavailable"], json!([]));
    }
}

#[test]
fn list_harnesses_answers_the_same_offer() {
    let (dir, repo) = init_repo();
    let state = AppState::new(repo, dir.path().join("wt"), "main", true, "/tmp/m.sock")
        .with_cli_readings(Readings::answering_inline(InstalledClis::leaked("2.1.280")));

    let table = state.harness_table();
    let claude = table["harnesses"]
        .as_array()
        .unwrap()
        .iter()
        .find(|harness| harness["id"] == "claude_adk")
        .unwrap();

    assert_eq!(claude["cli_version"], "2.1.280");
    assert_eq!(
        claude["unavailable"],
        json!([
            { "id": "claude-fable-5-2", "label": "Claude Fable 5.2", "requires_cli": "2.1.319" },
            { "id": "claude-opus-5-6", "label": "Claude Opus 5.6", "requires_cli": "2.1.354" },
            { "id": "claude-sonnet-5-6", "label": "Claude Sonnet 5.6", "requires_cli": "2.1.354" },
            { "id": "claude-sonnet-5-5", "label": "Claude Sonnet 5.5", "requires_cli": "2.1.284" }
        ])
    );
}

/// Run the bridge's list_harnesses handler against a real installed Codex by
/// hand, with an empty environment, scratch HOME/identity and Codex on PATH.
#[test]
#[ignore = "asks the Codex installed on this machine"]
fn list_harnesses_with_the_installed_codex() {
    struct InstalledCodex;
    impl CliProbe for InstalledCodex {
        fn read(&self, binary: &str) -> CliReading {
            if binary == "codex" {
                crate::harness::installed::CODEX_MODEL_LIST.read(binary)
            } else {
                CliReading::default()
            }
        }
    }
    let (dir, repo) = init_repo();
    let state = AppState::new(repo, dir.path().join("wt"), "main", true, "/tmp/m.sock")
        .with_cli_readings(Readings::answering_inline(&InstalledCodex));

    let table = state.harness_table();
    println!("list_harnesses: {table}");
    for id in ["codex", "codex_app_server"] {
        let codex = table["harnesses"]
            .as_array()
            .unwrap()
            .iter()
            .find(|harness| harness["id"] == id)
            .unwrap();
        assert!(codex["cli_version"].is_string(), "{codex}");
        assert!(!model_ids(codex).is_empty(), "{codex}");
    }
}

async fn next_models_changed(
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
    key: &str,
    within: Duration,
) -> Option<Value> {
    let deadline = tokio::time::Instant::now() + within;
    loop {
        let outbound = tokio::time::timeout_at(deadline, rx.recv()).await.ok()??;
        let event = SessionSender::decrypt_push(key, &outbound);
        if event["type"] == "models.changed" {
            return Some(event);
        }
    }
}

#[tokio::test]
async fn dynamic_catalog_uses_the_existing_push_and_harness_projection() {
    let (dir, repo) = init_repo();
    let readings = Readings::inert();
    let state = qa_state(&repo, dir.path())
        .with_cli_readings(readings.clone())
        .shared();
    let handler = AppState::handler(state.clone());
    let (session, mut rx, key) = SessionSender::observable("dynamic-catalog");
    handler.call(session.clone(), req("session.hello", json!({})));
    let legacy = handler.call(session.clone(), req("models.list", json!({})));
    let fixture: Value =
        serde_json::from_str(include_str!("../../../../fixtures/api/v1/models.list.json")).unwrap();
    let offer: crate::harness::dynamic_catalog::DynamicOffer =
        serde_json::from_value(fixture["dynamic_catalog"]["dynamic_harnesses"][0].clone()).unwrap();
    readings.publish_dynamic_offer(offer.clone());
    assert_eq!(
        next_models_changed(&mut rx, &key, Duration::from_secs(5)).await,
        Some(json!({"type": "models.changed", "bridge_epoch": session.bridge_epoch()}))
    );
    assert_eq!(
        handler.call(session.clone(), req("models.list", json!({})))["result"],
        legacy["result"]
    );
    let expanded = handler.call(
        session.clone(),
        req("models.list", json!({"include_dynamic": true})),
    );
    let expected = json!([offer]);
    assert_eq!(expanded["result"]["dynamic_harnesses"], expected);
    assert_eq!(
        state.lock().unwrap().harness_table()["dynamic_harnesses"],
        expected
    );
    let mut revisions = readings.changes();
    revisions.mark_unchanged();
    readings.publish_dynamic_offer(offer.clone());
    assert!(!revisions.has_changed().unwrap());

    let mut partial = offer;
    partial.providers[0].models.push(DynamicModel {
        id: "mock/../unrepresentable".into(),
        label: "private fixture metadata".into(),
        context_window: None,
        efforts: Vec::new(),
    });
    readings.publish_dynamic_offer(partial);
    assert!(revisions.has_changed().unwrap());
    let mut expected_partial = expected;
    expected_partial[0]["dropped_models"] = json!(1);
    let expanded = handler.call(
        session.clone(),
        req("models.list", json!({"include_dynamic": true})),
    );
    assert_eq!(expanded["result"]["dynamic_harnesses"], expected_partial);
    assert_eq!(
        handler.call(
            session,
            req("models.list", json!({"include_dynamic": false}))
        )["result"],
        legacy["result"]
    );
}

fn dynamic_catalog_fixture() -> Value {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../../fixtures/api/v1/models.list.json")).unwrap();
    fixture["dynamic_catalog"].clone()
}

fn large_pi_catalog(fixture: &Value) -> DynamicOffer {
    let large = &fixture["large_offer"];
    let count = large["provider_model_count"].as_u64().unwrap() as usize;
    let mut models: Vec<_> = (0..count - 2)
        .map(|index| {
            json!({
                "id": format!("openrouter/mock/model-{index}"),
                "label": format!("Fixture model {index}"),
                "efforts": [],
            })
        })
        .collect();
    models.insert(256, large["late_model"].clone());
    models.push(large["alias_model"].clone());
    serde_json::from_value(json!({
        "id": "pi_rpc",
        "label": "Pi",
        "discovery": {"state": "ready"},
        "providers": [
            {"id": "openrouter", "label": "OpenRouter", "availability": "available", "auth": "signed_in", "models": models},
            {"id": "local", "label": "Local", "availability": "available", "auth": "not_required",
             "models": [{"id": "local/free", "label": "Free Model", "efforts": []}]}
        ]
    })).unwrap()
}

fn assert_dynamic_projection(app: &mut AppState, expected: Value) {
    let reply = app.handle(req("models.list", json!({"include_dynamic": true})));
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["result"]["dynamic_harnesses"], expected);
    assert_eq!(app.harness_table()["dynamic_harnesses"], expected);
}

#[test]
fn dynamic_catalog_projects_all_401_models_and_a_second_provider() {
    let (dir, repo) = init_repo();
    let readings = Readings::inert();
    let mut app = qa_state(&repo, dir.path()).with_cli_readings(readings.clone());
    let fixture = dynamic_catalog_fixture();
    let pi = large_pi_catalog(&fixture);
    readings.publish_dynamic_offer(pi.clone());
    assert_dynamic_projection(&mut app, json!([pi]));

    let catalog = readings.dynamic_catalog_snapshot();
    let select = |id, effort| catalog.validate_selection(DynamicHarness::PiRpc, id, effort);
    let late = pi.providers[0].models[256].id.as_str();
    let alias = pi.providers[0].models[400].id.as_str();
    assert_eq!(late, "openrouter/openai/gpt-5.6-terra");
    assert_eq!(alias, "openrouter/~anthropic/claude-fable-latest");
    assert_eq!(select(late, Some("deep")).unwrap().id, late);
    assert_eq!(select(alias, Some("high")).unwrap().id, alias);
    assert_eq!(
        select(alias, Some("deep")),
        Err(SelectionError::InvalidEffort)
    );
    assert_eq!(
        select(late, Some("high")),
        Err(SelectionError::InvalidEffort)
    );
    assert_eq!(select("local/free", None).unwrap().id, "local/free");
}

#[test]
fn dynamic_catalog_overflow_replaces_one_offer_until_discovery_recovers() {
    let (dir, repo) = init_repo();
    let readings = Readings::inert();
    let mut app = qa_state(&repo, dir.path()).with_cli_readings(readings.clone());
    let fixture = dynamic_catalog_fixture();
    let open: DynamicOffer =
        serde_json::from_value(fixture["dynamic_harnesses"][0].clone()).unwrap();
    let mut pi = large_pi_catalog(&fixture);
    let late = pi.providers[0].models[256].id.clone();
    readings.publish_dynamic_offer(open.clone());
    readings.publish_dynamic_offer(pi.clone());
    let complete = readings.dynamic_catalog_snapshot();

    let mut oversized = pi.clone();
    oversized.providers[0]
        .models
        .extend((0..2048).map(|index| DynamicModel {
            id: format!("openrouter/overflow/model-{index}"),
            label: "\\".repeat(128),
            context_window: None,
            efforts: Vec::new(),
        }));
    oversized.providers[0].models.push(DynamicModel {
        id: "bad/../fixture".into(),
        label: "Discarded fixture".into(),
        context_window: None,
        efforts: Vec::new(),
    });
    readings.publish_dynamic_offer(oversized);
    assert_dynamic_projection(&mut app, json!([open, fixture["oversized_offer"]]));
    let overflow = readings.dynamic_catalog_snapshot();
    assert_eq!(
        overflow.validate_selection(DynamicHarness::PiRpc, &late, Some("deep")),
        Err(SelectionError::CatalogTooLarge),
    );
    overflow
        .validate_selection(
            DynamicHarness::OpenCode,
            "mock/org/mock:model",
            Some("meditative"),
        )
        .unwrap();
    complete
        .validate_selection(DynamicHarness::PiRpc, &late, Some("deep"))
        .unwrap();

    pi.providers[0].models.remove(256);
    readings.publish_dynamic_offer(pi.clone());
    assert_dynamic_projection(&mut app, json!([open, pi]));
    let recovered = readings.dynamic_catalog_snapshot();
    assert_eq!(
        recovered.validate_selection(DynamicHarness::PiRpc, &late, Some("deep")),
        Err(SelectionError::MissingModel),
    );
    recovered
        .validate_selection(
            DynamicHarness::PiRpc,
            &pi.providers[0].models.last().unwrap().id,
            Some("high"),
        )
        .unwrap();
}

#[tokio::test]
async fn a_greeted_session_hears_when_an_installed_cli_changes() {
    let (dir, repo) = init_repo();
    let clis = InstalledClis::leaked("2.1.280");
    let readings = Readings::answering_inline(clis);
    let state = qa_state(&repo, dir.path())
        .with_cli_readings(Arc::clone(&readings))
        .shared();
    let handler = AppState::handler(state);
    let (session, mut rx, key) = SessionSender::observable("models");

    let greeting = handler.call(session.clone(), req("session.hello", json!({})));
    assert!(greeting["result"]["events"]
        .as_array()
        .unwrap()
        .contains(&json!("models.changed")));
    assert!(greeting["result"]["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("models.installedCli")));
    let first = handler.call(session.clone(), req("models.list", json!({})));
    assert_eq!(first["ok"], true, "{first}");
    assert_eq!(provider(&first, "claude")["cli_version"], "2.1.280");
    // Startup warmed the immutable catalog before the greeting. Reading it
    // neither probes again nor announces a new observation.
    assert_eq!(
        next_models_changed(&mut rx, &key, Duration::from_millis(300)).await,
        None
    );

    // The same answer asked again is no news.
    readings.observe_version(
        "claude",
        &crate::harness::installed::VERSION_FLAG,
        &semver::Version::parse("2.1.280").unwrap(),
    );
    assert_eq!(
        next_models_changed(&mut rx, &key, Duration::from_millis(300)).await,
        None
    );

    // Claude Code is updated, and a session says so.
    *clis.claude.lock().unwrap() = "2.1.284";
    readings.observe_version(
        "claude",
        &crate::harness::installed::VERSION_FLAG,
        &semver::Version::parse("2.1.284").unwrap(),
    );
    assert!(next_models_changed(&mut rx, &key, Duration::from_secs(5))
        .await
        .is_some());
    let after = handler.call(session, req("models.list", json!({})));
    assert!(model_ids(provider(&after, "claude_adk")).contains(&"claude-sonnet-5-5"));
    assert_eq!(
        provider(&after, "claude_adk")["unavailable"],
        json!([
            { "id": "claude-fable-5-2", "label": "Claude Fable 5.2", "requires_cli": "2.1.319" },
            { "id": "claude-opus-5-6", "label": "Claude Opus 5.6", "requires_cli": "2.1.354" },
            { "id": "claude-sonnet-5-6", "label": "Claude Sonnet 5.6", "requires_cli": "2.1.354" }
        ])
    );
}

/// A client that opens its model picker reads `models.list`. The answer is
/// what the bridge holds; an answer over a minute old is asked for again
/// behind it, and what that finds arrives as `models.changed`.
#[tokio::test]
async fn reading_an_old_catalog_asks_the_clis_and_announces_only_what_changed() {
    let (dir, repo) = init_repo();
    let clis = InstalledClis::leaked("2.1.280");
    let start = std::time::Instant::now();
    let minutes = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let passed = Arc::clone(&minutes);
    let readings = Readings::answering_inline_at(
        clis,
        Arc::new(move || {
            let minutes = passed.load(std::sync::atomic::Ordering::SeqCst);
            start + Duration::from_secs(60 * minutes)
        }),
    );
    let a_minute_later = || minutes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let state = qa_state(&repo, dir.path())
        .with_cli_readings(readings)
        .shared();
    let handler = AppState::handler(state);
    let (session, mut rx, key) = SessionSender::observable("models-open");
    handler.call(session.clone(), req("session.hello", json!({})));
    let version = |listed: &Value| provider(listed, "claude")["cli_version"].clone();
    let list = || handler.call(session.clone(), req("models.list", json!({})));
    assert_eq!(version(&list()), "2.1.280");

    a_minute_later();
    list();
    assert_eq!(
        next_models_changed(&mut rx, &key, Duration::from_millis(300)).await,
        None,
        "the CLIs said the same again"
    );

    *clis.claude.lock().unwrap() = "2.1.284";
    list();
    assert_eq!(
        next_models_changed(&mut rx, &key, Duration::from_millis(300)).await,
        None,
        "they were asked under a minute ago"
    );

    a_minute_later();
    assert_eq!(version(&list()), "2.1.280", "the held catalog answers");
    assert!(next_models_changed(&mut rx, &key, Duration::from_secs(5))
        .await
        .is_some());
    assert_eq!(version(&list()), "2.1.284");
}

fn reviewers_sonnet_5_5_then_opus_5_5() -> crate::models::RoleModels {
    use crate::models::{AgentCapability, AgentRole, RoleModel};
    let reviewer = |model: &str| RoleModel {
        provider: Some(crate::models::AgentProvider::ClaudeAdk),
        model: model.into(),
        roles: vec![AgentRole::Reviewer],
        capability: AgentCapability::Generalist,
    };
    crate::models::RoleModels(vec![
        reviewer("claude-sonnet-5-5"),
        reviewer("claude-opus-5-5"),
    ])
}

/// A declared role is a default, not a pick: a model the installed CLI cannot
/// run gives the role to the user's next choice for it.
#[test]
fn a_role_passes_over_a_model_the_installed_cli_cannot_run() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(repo, dir.path().join("wt"), "main", true, "/tmp/m.sock")
        .with_cli_readings(Readings::answering_inline(InstalledClis::leaked("2.1.280")));
    state.role_models = reviewers_sonnet_5_5_then_opus_5_5();

    let table = state.harness_table();

    assert_eq!(
        table["roles_in_effect"]["reviewer"]["model"], "claude-opus-5-5",
        "{table}"
    );
    assert_eq!(
        table["role_models"][0]["model"], "claude-sonnet-5-5",
        "what the user declared is kept as they said it"
    );
}

#[test]
fn a_role_keeps_its_first_choice_where_the_cli_runs_it() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(repo, dir.path().join("wt"), "main", true, "/tmp/m.sock")
        .with_cli_readings(Readings::answering_inline(InstalledClis::leaked("2.1.284")));
    state.role_models = reviewers_sonnet_5_5_then_opus_5_5();

    assert_eq!(
        state.harness_table()["roles_in_effect"]["reviewer"]["model"],
        "claude-sonnet-5-5"
    );
}

/// The project agent is minted on the device's setting; a model there the CLI
/// cannot run leaves the harness's own default to start it.
#[test]
fn a_project_agent_set_to_an_unrunnable_model_starts_on_the_harness_default() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(repo, dir.path().join("wt"), "main", true, "/tmp/m.sock")
        .with_cli_readings(Readings::answering_inline(InstalledClis::leaked("2.1.280")));
    state.project_agent = crate::models::ProjectAgentChoice {
        provider: Some(crate::models::AgentProvider::ClaudeAdk),
        model: Some("claude-sonnet-5-5".into()),
        effort: Some("high".into()),
    };

    let choice = state.project_agent_choice();

    assert_eq!(choice.provider, crate::models::AgentProvider::ClaudeAdk);
    assert_eq!(choice.model, None);
    assert_eq!(choice.effort.as_deref(), Some("high"));

    state.project_agent.model = Some("claude-opus-5-5".into());
    assert_eq!(
        state.project_agent_choice().model.as_deref(),
        Some("claude-opus-5-5")
    );
}

/// Claude Code reports a version, as a session does: the stand-in answers it
/// at once.
fn claude_now_at(readings: &Arc<Readings>, clis: &InstalledClis, raw: &'static str) {
    *clis.claude.lock().unwrap() = raw;
    readings.observe_version(
        "claude",
        &crate::harness::installed::VERSION_FLAG,
        &semver::Version::parse(raw).unwrap(),
    );
}

fn agent_tab_count(state: &Arc<AppMutex>) -> usize {
    let app = state.lock().unwrap();
    app.session_registry
        .tab_keys()
        .iter()
        .filter(|key| !app.session_registry.tab_is_shell(key))
        .count()
}

/// A model the installed CLI cannot run is never started, on either road to a
/// session: `agent.add` refuses to make the agent, and an agent made while
/// the CLI could run it is refused its next start, with the same sentence on
/// the agent, on its conversation and on the message that asked. The message
/// is certainly undelivered, not uncertain.
#[test]
fn a_refused_model_never_spawns_and_says_why() {
    const REFUSAL: &str = "Build cannot start Claude Sonnet 5.5 here: Claude Code 2.1.280 is installed, and Claude Sonnet 5.5 needs 2.1.284 or newer. An older Claude Code refuses it or runs it with too small a context window. Update Claude Code, or choose another model.";
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = super::tracker::tracked(&state_root);
    let clis = InstalledClis::leaked("2.1.280");
    let readings = Readings::answering_inline(clis);
    state.cli_readings = Arc::clone(&readings);
    let workspace_id = super::project_agent::workspace(&mut state, &project_id, "sonnet");
    let conversation = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": workspace_id }),
    ));
    let entity_id = conversation["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    let on_sonnet = json!({
        "entity_id": entity_id,
        "provider": "claude_adk",
        "model": "claude-sonnet-5-5",
    });

    let refused = state.handle(req("agent.add", on_sonnet.clone()));

    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(refused["error"], REFUSAL);
    let listed = agent_roster(&mut state, json!({ "entity_id": entity_id }));
    assert_eq!(listed["result"]["agents"], json!([]), "no agent was made");

    // Made while Claude Code ran it, and started once.
    claude_now_at(&readings, clis, "2.1.284");
    let added = state.handle(req("agent.add", on_sonnet));
    assert_eq!(added["ok"], true, "{added}");
    let agent_id = added["result"]["agent"]["id"].as_str().unwrap().to_string();
    let post = |state: &Arc<AppMutex>, operation: &str| {
        let posted = state.lock().unwrap().handle(req(
            "thread.post",
            json!({
                "entity_id": entity_id,
                "agent_id": agent_id,
                "operation_id": operation,
                "body": "look at the retry path",
            }),
        ));
        assert_eq!(posted["ok"], true, "{posted}");
        deliver_pending_agent_turns(state);
    };
    let state = state.shared();
    post(&state, "op-while-it-ran");
    assert_eq!(agent_tab_count(&state), 1, "it ran on 2.1.284");

    // Claude Code goes back to 2.1.280, and the session ends.
    claude_now_at(&readings, clis, "2.1.280");
    {
        let mut app = state.lock().unwrap();
        let root = app.entity_agent_root(&entity_id).unwrap();
        let key = TabKey::agent(&AppState::canonical_root(&root), &agent_id);
        app.retire_tab(&key, "closed");
    }
    assert_eq!(agent_tab_count(&state), 0);
    post(&state, "op-refused");

    assert_eq!(agent_tab_count(&state), 0, "nothing was started");
    let mut app = state.lock().unwrap();
    let listed = agent_roster(&mut app, json!({ "entity_id": entity_id }));
    assert_eq!(
        listed["result"]["agents"][0]["start_error"], REFUSAL,
        "{listed}"
    );
    let run = run_detail(&mut app, json!({ "run_id": entity_id }));
    assert_eq!(run["result"]["last_error"], REFUSAL, "{run}");
    let message = app
        .agent_conversation(&entity_id, Some(&agent_id))
        .unwrap()
        .items
        .iter()
        .find_map(|item| match item {
            crate::thread::ThreadItem::Message(message)
                if message.operation_id.as_deref() == Some("op-refused") =>
            {
                Some(message.clone())
            }
            _ => None,
        })
        .expect("the refused operation owns a message");
    assert_eq!(
        message.delivery_status,
        Some(crate::thread::MessageDeliveryStatus::Failed)
    );
}
