use super::*;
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
    let long = format!("mock/org/{}", "M".repeat(MAX_ID - "mock/org/".len()));
    assert_eq!(DynamicModelId::parse(&long).unwrap().model, &long[5..]);
    assert_eq!(DynamicModelId::parse(&format!("{long}x")), None);
    for invalid in [
        "",
        "mock",
        "/model",
        "mock/",
        "mock//model",
        "mock/../model",
        "mock/-flag",
        "mock/~-flag",
        "mock/~../model",
        "mock/~/model",
        "mock/~~name",
        "mo:ck/model",
        "mock/ model",
        "mock/one/mödel",
        "mock/model\n",
        "mock/model?key",
    ] {
        assert_eq!(DynamicModelId::parse(invalid), None, "{invalid:?}");
    }
    for provider in AgentProvider::ALL {
        for model in [id, &long, alias] {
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
    assert!(AgentProvider::from_wire("opencode").is_none());
    assert!(AgentProvider::from_wire("pi_rpc").is_none());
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
        make_provider("-bad".into()),
        first,
        make_provider("mock".into()),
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
        providers,
    }
    .sanitized();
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
