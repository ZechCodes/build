use super::*;
use crate::harness::harness_for;
use crate::harness::installed::Readings;
use crate::models::{AgentProvider, ModelChoice};
use serde_json::{json, Value};
use std::sync::Arc;

fn fixture_offers() -> Value {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../../fixtures/api/v1/models.list.json")).unwrap();
    fixture["dynamic_catalog"]["dynamic_harnesses"].clone()
}

fn fixture_readings() -> Arc<Readings> {
    let readings = Readings::inert();
    for offer in serde_json::from_value::<Vec<DynamicOffer>>(fixture_offers()).unwrap() {
        readings.publish_dynamic_offer(offer);
    }
    readings
}

#[test]
fn dynamic_catalog_keeps_the_full_model_suffix_and_bounds_ids() {
    let id = "mock/org/mock:model";
    let expected = DynamicModelId {
        provider: "mock",
        model: "org/mock:model",
    };
    assert_eq!(DynamicModelId::parse(id), Some(expected));
    let alias = "openrouter/~anthropic/claude-fable-latest";
    let parsed = DynamicModelId::parse(alias).unwrap();
    assert_eq!(parsed.provider, "openrouter");
    assert_eq!(parsed.model, "~anthropic/claude-fable-latest");
    for model in [
        "@cf/meta/llama-4-scout-17b-16e-instruct",
        "publishers/anthropic/models/claude-sonnet-4@20250514",
        "~~name/~-flag/~../~/nested/-version",
        r#"repo/v2?key=%2f#ref!$;'\"<>+[](){}"#,
        "日本語/Cafe\u{301}/é/🧪",
    ] {
        let id = format!("mock/{model}");
        assert_eq!(DynamicModelId::parse(&id).unwrap().model, model);
    }
    let long = format!("mock/org/{}", "M".repeat(MAX_ID - "mock/org/".len()));
    assert_eq!(DynamicModelId::parse(&long).unwrap().model, &long[5..]);
    assert_eq!(DynamicModelId::parse(&format!("{long}x")), None);
    let multibyte = format!("mock/{}x", "é".repeat(253));
    assert_eq!(multibyte.len(), MAX_ID);
    assert!(DynamicModelId::parse(&multibyte).is_some());
    assert!(DynamicModelId::parse(&format!("{multibyte}é")).is_none());
    for invalid in [
        "",
        "mock",
        "/model",
        "mock/",
        "mock//model",
        "mock/../model",
        "mock/-flag",
        "mock/.",
        "mock/one/..",
        "mock/one/.",
        "mock/one/",
        "mo:ck/model",
        "mock/ model",
        "mock/model\n",
        "mock/mo\u{7f}del",
        "mock/mo\u{85}del",
        "mock/mo\u{a0}del",
        "mock/mo\u{2003}del",
        "mock/mo\u{2028}del",
        "mock/mo\u{061c}del",
        "mock/mo\u{200f}del",
        "mock/mo\u{202e}del",
        "mock/mo\u{2066}del",
    ] {
        assert_eq!(DynamicModelId::parse(invalid), None, "{invalid:?}");
    }
}

#[test]
fn dynamic_catalog_validation_keeps_static_model_ids_scoped() {
    let long = format!("mock/org/{}", "M".repeat(MAX_ID - "mock/org/".len()));
    let dynamic_ids = [
        "mock/org/mock:model",
        long.as_str(),
        "openrouter/~anthropic/claude-fable-latest",
    ];
    for provider in AgentProvider::ALL {
        for model in dynamic_ids {
            assert!(
                ModelChoice {
                    provider,
                    model: Some(model.into()),
                    effort: None
                }
                .validate()
                .is_err(),
                "{provider:?} accepted {model}"
            );
        }
    }
    assert_eq!(
        AgentProvider::from_wire("opencode"),
        Some(AgentProvider::OpenCode)
    );
    let pi_rpc = AgentProvider::from_wire("pi_rpc").expect("registered private Pi harness");
    assert_eq!(pi_rpc.wire_id(), "pi_rpc");
    assert_eq!(pi_rpc.label(), "Pi");
    assert!(!AgentProvider::ALL.contains(&pi_rpc));
    assert_eq!(harness_for(AgentProvider::Pi).lineage_name(), "Pi");
    assert_eq!(harness_for(pi_rpc).lineage_name(), "pi_rpc");
}

#[test]
fn dynamic_catalog_distinguishes_missing_choices_from_effort_and_provider_state() {
    use DynamicHarness::OpenCode;
    use SelectionError::*;

    let catalog = fixture_readings().dynamic_catalog_snapshot();
    let model = "mock/org/mock:model";
    let selection = |id, effort| catalog.validate_selection(OpenCode, id, effort);
    assert_eq!(selection(model, Some("meditative")).unwrap().id, model);
    assert_eq!(selection("local/free", None).unwrap().id, "local/free");
    assert_eq!(selection("mock/missing", None), Err(MissingModel));
    assert_eq!(selection("missing/provider-model", None), Err(MissingModel));
    assert_eq!(
        selection("mock/plain", Some("meditative")),
        Err(InvalidEffort)
    );
    assert_eq!(selection(model, Some("MEDItative")), Err(InvalidEffort));
    assert_eq!(selection(model, Some("--flag")), Err(InvalidEffort));
    assert_eq!(selection("mock", None), Err(InvalidModel));
    assert_eq!(selection("private/model", None), Err(SignedOut));
    assert_eq!(selection("pending/model", None), Err(ProviderUnavailable));
}

#[test]
fn dynamic_catalog_omitted_rows_keep_saved_choices_unresolved() {
    use DynamicHarness::OpenCode;
    use SelectionError::*;

    let readings = fixture_readings();
    let mut offer = fixture_offers()[0].clone();
    let exact = "mock/Publishers/claude@20250514/Cafe\u{301}";
    let vertex = "google-vertex-anthropic/claude-sonnet-4@20250514";
    offer["providers"][0]["models"][0]["id"] = json!(exact);
    offer["providers"].as_array_mut().unwrap().push(json!({
        "id": "google-vertex-anthropic", "label": "Vertex AI",
        "availability": "available", "auth": "signed_in",
        "models": [{"id": vertex, "label": "Dated Vertex model", "efforts": ["high"]}],
    }));
    readings.publish_dynamic_offer(serde_json::from_value(offer.clone()).unwrap());

    let mut partial = offer.clone();
    partial["providers"][0]["models"][1]["id"] = json!("mock/flag-like/../invalid");
    readings.publish_dynamic_offer(serde_json::from_value(partial).unwrap());

    let catalog = readings.dynamic_catalog_snapshot();
    let select = |id, effort| catalog.validate_selection(OpenCode, id, effort);
    assert_eq!(select(exact, Some("meditative")).unwrap().id, exact);
    assert_eq!(select(exact, Some("MEDItative")), Err(InvalidEffort));
    assert_eq!(select(vertex, Some("high")).unwrap().id, vertex);
    assert_eq!(select(vertex, Some("meditative")), Err(InvalidEffort));
    for id in [
        "mock/plain",
        "mock/publishers/claude@20250514/Cafe\u{301}",
        "mock/Publishers/claude@20250514/Café",
        "absent/model",
    ] {
        assert_eq!(select(id, None), Err(IncompleteCatalog));
    }
    assert_eq!(select("private/model", None), Err(SignedOut));
    assert_eq!(select("pending/model", None), Err(ProviderUnavailable));
    assert_eq!(select("mock/../model", None), Err(InvalidModel));
}

#[test]
fn dynamic_catalog_partial_offer_keeps_saved_choices_unresolved_until_a_complete_read() {
    use DynamicHarness::OpenCode;
    use SelectionError::*;

    let readings = fixture_readings();
    let mut offer = fixture_offers()[0].clone();
    let exact = "mock/org/mock:model";
    offer["providers"][0]["models"]
        .as_array_mut()
        .unwrap()
        .remove(1);
    offer["complete"] = json!(false);
    readings.publish_dynamic_offer(serde_json::from_value(offer.clone()).unwrap());
    let unresolved = readings.dynamic_catalog_snapshot();
    assert_eq!(unresolved.offer(OpenCode).unwrap().dropped_models, 0);
    assert_eq!(
        unresolved.validate_selection(OpenCode, "mock/plain", None),
        Err(IncompleteCatalog)
    );
    assert_eq!(
        unresolved.validate_selection(OpenCode, "pending/model", None),
        Err(IncompleteCatalog)
    );
    assert_eq!(
        unresolved
            .validate_selection(OpenCode, exact, Some("meditative"))
            .unwrap()
            .id,
        exact
    );

    offer["complete"] = json!(true);
    readings.publish_dynamic_offer(serde_json::from_value(offer).unwrap());
    let complete = readings.dynamic_catalog_snapshot();
    for id in ["mock/plain", "absent/model"] {
        assert_eq!(
            complete.validate_selection(OpenCode, id, None),
            Err(MissingModel)
        );
    }
    assert_eq!(
        complete
            .validate_selection(OpenCode, exact, Some("meditative"))
            .unwrap()
            .id,
        exact
    );
    assert!(json!(complete.offer(OpenCode))
        .get("dropped_models")
        .is_none());
}

#[test]
fn dynamic_catalog_keeps_selection_exact_as_each_harness_updates() {
    use DynamicHarness::{OpenCode, PiRpc};
    use SelectionError::*;

    let readings = fixture_readings();
    let prior = readings.dynamic_catalog_snapshot();
    let model = "mock/org/mock:model";
    assert_eq!(
        prior.validate_selection(PiRpc, model, None),
        Err(DiscoveryUnavailable)
    );

    let mut pi = prior.offer(OpenCode).unwrap().clone();
    pi.id = PiRpc;
    pi.discovery = Discovery::Loading;
    readings.publish_dynamic_offer(pi.clone());
    assert_eq!(
        readings
            .dynamic_catalog_snapshot()
            .validate_selection(PiRpc, model, None),
        Err(DiscoveryUnavailable)
    );
    pi.discovery = Discovery::Ready;
    pi.providers[0].models[0].efforts = vec!["off".into()];
    readings.publish_dynamic_offer(pi);
    let ready = readings.dynamic_catalog_snapshot();
    assert_eq!(
        ready
            .validate_selection(PiRpc, model, Some("off"))
            .unwrap()
            .id,
        model
    );
    assert_eq!(
        ready.validate_selection(PiRpc, model, Some("meditative")),
        Err(InvalidEffort)
    );

    let mut next = ready.offer(OpenCode).unwrap().clone();
    next.providers[0].models.remove(0);
    readings.publish_dynamic_offer(next);
    let saved = (OpenCode, model, Some("meditative"));
    assert_eq!(
        readings
            .dynamic_catalog_snapshot()
            .validate_selection(saved.0, saved.1, saved.2),
        Err(MissingModel),
    );
    assert_eq!(
        prior
            .validate_selection(saved.0, saved.1, saved.2)
            .unwrap()
            .id,
        saved.1
    );
}

#[test]
fn dynamic_catalog_exports_only_typed_metadata() {
    let offers = fixture_offers();
    let mut raw = offers[0].clone();
    raw["settings"] = json!({"login": "fixture-config-sentinel"});
    raw["providers"][0]["headers"] = json!({"authorization": "fixture-header-sentinel"});
    raw["providers"][0]["models"][0]["token"] = json!("fixture-model-sentinel");
    raw["providers"][0]["credentials"] = json!({"access": "fixture-auth-sentinel"});
    let mut failed = offers[1].clone();
    failed["discovery"]["message"] = json!("fixture-diagnostic-sentinel");
    let readings = Readings::inert();
    readings.publish_dynamic_offer(serde_json::from_value(raw).unwrap());
    readings.publish_dynamic_offer(serde_json::from_value(failed).unwrap());
    assert_eq!(json!(*readings.dynamic_catalog_snapshot()), offers);
}

#[test]
fn dynamic_catalog_budget_counts_escaped_utf8_and_stops_at_the_limit() {
    let value = json!({"label": "é \" \\"});
    let encoded = serde_json::to_vec(&value).unwrap();
    let mut exact = SerializedBudget(encoded.len());
    serde_json::to_writer(&mut exact, &value).unwrap();
    assert_eq!(exact.0, 0);
    let mut too_short = SerializedBudget(encoded.len() - 1);
    assert!(serde_json::to_writer(&mut too_short, &value)
        .unwrap_err()
        .is_io());

    let fixture: Value =
        serde_json::from_str(include_str!("../../../../fixtures/api/v1/models.list.json")).unwrap();
    assert_eq!(
        fixture["dynamic_catalog"]["max_offer_bytes"],
        MAX_OFFER_BYTES
    );
}

#[test]
fn dynamic_catalog_bounds_metadata_and_drops_mismatched_or_duplicate_rows() {
    let make_model = |id: String| DynamicModel {
        id,
        label: "oversized".repeat(MAX_LABEL),
        context_window: Some(MAX_CONTEXT_WINDOW + 1),
        efforts: [
            "--flag".into(),
            "a".repeat(MAX_SHORT_ID + 1),
            "effort-0".into(),
        ]
        .into_iter()
        .chain((0..20).map(|i| format!("effort-{i}")))
        .collect(),
    };
    let make_provider = |id: String| DynamicProvider {
        id,
        label: "header\nlabel".into(),
        availability: Availability::Available,
        auth: Auth::NotRequired,
        models: Vec::new(),
    };
    let mut first = make_provider("mock".into());
    first.models = [
        make_model("other/one".into()),
        make_model("mock/model-0".into()),
    ]
    .into_iter()
    .chain((0..3).map(|i| make_model(format!("mock/model-{i}"))))
    .collect();
    let mut providers = vec![
        DynamicProvider {
            models: vec![make_model("-bad/private-row".into())],
            ..make_provider("-bad".into())
        },
        first,
        DynamicProvider {
            models: vec![make_model("mock/duplicate-provider-row".into())],
            ..make_provider("mock".into())
        },
    ];
    providers.extend((0..40).map(|i| make_provider(format!("mock-{i}"))));
    providers
        .last_mut()
        .unwrap()
        .models
        .push(make_model("mock-39/late".into()));
    let sanitized = DynamicOffer {
        id: DynamicHarness::OpenCode,
        label: "untrusted label".into(),
        discovery: Discovery::Ready,
        complete: None,
        dropped_models: 0,
        providers,
    }
    .sanitized();
    let wire = json!(sanitized);
    assert_eq!(wire["dropped_models"], 4);
    assert!(!wire.to_string().contains("private-row"));
    assert!(!wire.to_string().contains("duplicate-provider-row"));
    assert_eq!(sanitized.label, "OpenCode");
    assert_eq!(sanitized.providers.len(), 41);
    assert_eq!(sanitized.providers[40].models[0].id, "mock-39/late");
    let provider = &sanitized.providers[0];
    assert_eq!(provider.label, "mock");
    assert_eq!(provider.models.len(), 3);
    let model = &provider.models[0];
    assert_eq!(model.id, "mock/model-0");
    assert_eq!(model.label, model.id);
    assert_eq!(model.context_window, None);
    assert_eq!(model.efforts.len(), 20);
    assert_eq!(model.efforts[0], "effort-0");
    assert_eq!(model.efforts[19], "effort-19");
}

#[test]
fn dynamic_catalog_fallback_label_ends_at_a_utf8_boundary() {
    let id = format!("mock/{}", "🧪".repeat(40));
    let mut model = DynamicModel {
        id: id.clone(),
        label: "界".repeat(MAX_LABEL),
        context_window: None,
        efforts: Vec::new(),
    };
    model.sanitize();
    assert_eq!(model.id, id);
    assert_eq!(model.label, format!("mock/{}", "🧪".repeat(30)));
}

#[test]
#[ignore = "requires ID-only captures from Pi 1.4.0 and OpenCode 2.6.7"]
fn dynamic_catalog_preserves_the_installed_tool_corpora() {
    use std::collections::BTreeMap;

    let mut losses = Vec::new();
    for (file, harness, expected_models, expected_providers) in [
        ("pi.ids", DynamicHarness::PiRpc, 1599, 41),
        ("opencode.ids", DynamicHarness::OpenCode, 10, 1),
    ] {
        let root = std::env::var_os("BUILD_MODEL_ID_CORPORA").unwrap();
        let ids = std::fs::read_to_string(std::path::Path::new(&root).join(file)).unwrap();
        let mut by_provider = BTreeMap::<&str, Vec<Value>>::new();
        for id in ids.lines() {
            let (provider, _) = id.split_once('/').unwrap();
            by_provider.entry(provider).or_default().push(json!({
                "id": id, "label": id, "efforts": [],
            }));
        }
        assert_eq!(ids.lines().count(), expected_models);
        assert_eq!(by_provider.len(), expected_providers);
        let providers: Vec<_> = by_provider
            .into_iter()
            .map(|(provider, models)| {
                json!({
                    "id": provider, "label": provider, "availability": "available",
                    "auth": "not_required", "models": models,
                })
            })
            .collect();
        let offer = serde_json::from_value(json!({
            "id": harness, "label": "", "discovery": {"state": "ready"}, "providers": providers,
        }))
        .unwrap();
        let readings = Readings::inert();
        readings.publish_dynamic_offer(offer);
        let catalog = readings.dynamic_catalog_snapshot();
        let published = catalog.offer(harness).unwrap();
        let retained = published
            .providers
            .iter()
            .map(|row| row.models.len())
            .sum::<usize>();
        eprintln!("{harness:?}: {retained}/{expected_models} models retained");
        if retained != expected_models {
            losses.push((harness, expected_models - retained));
            continue;
        }
        assert!(json!(published).get("dropped_models").is_none());
        for id in ids.lines() {
            let (provider, model) = id.split_once('/').unwrap();
            let parsed = DynamicModelId::parse(id).unwrap();
            assert_eq!((parsed.provider, parsed.model), (provider, model));
            assert_eq!(
                catalog.validate_selection(harness, id, None).unwrap().id,
                id
            );
        }
    }
    assert!(losses.is_empty(), "dropped rows: {losses:?}");
}
