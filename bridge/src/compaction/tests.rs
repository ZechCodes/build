use super::*;
use serde_json::json;

#[test]
fn a_threshold_parses_tokens_or_the_harness_default_and_nothing_else() {
    assert_eq!(
        CompactionThreshold::parse(&json!(150_000)),
        Ok(CompactionThreshold::Tokens(150_000))
    );
    assert_eq!(
        CompactionThreshold::parse(&json!("harness_default")),
        Ok(CompactionThreshold::HarnessDefault)
    );
    for invalid in [
        json!(0),
        json!(-1),
        json!(1.5),
        json!("150000"),
        json!("Harness_Default"),
        json!({"harness_default": true}),
        json!(MAX_SAFE_TOKENS + 1),
    ] {
        assert!(CompactionThreshold::parse(&invalid).is_err(), "{invalid}");
    }
}

#[test]
fn a_harness_default_has_no_token_count_and_reads_as_its_wire_word() {
    let harness = CompactionThreshold::HarnessDefault;
    assert_eq!(harness.tokens(), None);
    assert_eq!(harness.read_value(), json!("harness_default"));
    assert_eq!(CompactionThreshold::Tokens(9).tokens(), Some(9));
    assert_eq!(CompactionThreshold::Tokens(9).read_value(), json!(9));
    assert_eq!(
        CompactionThreshold::Tokens(MAX_SAFE_TOKENS + 1).read_value(),
        json!({"tokens_decimal": (MAX_SAFE_TOKENS + 1).to_string()})
    );
}

#[test]
fn a_patch_sets_removes_and_selects_the_harness_default_per_provider() {
    let base = CompactionThresholds::broadcast(CompactionThreshold::Tokens(300_000));
    let next = base
        .patched(&json!({"claude": "harness_default", "pi": null, "codex": 120_000}))
        .unwrap();
    assert_eq!(
        next.get(AgentProvider::Claude),
        Some(CompactionThreshold::HarnessDefault)
    );
    assert_eq!(next.get(AgentProvider::Pi), None);
    assert_eq!(
        next.get(AgentProvider::Codex),
        Some(CompactionThreshold::Tokens(120_000))
    );
    assert_eq!(
        next.read_value(),
        json!({"claude": "harness_default", "claude_adk": 300_000,
            "codex": 120_000, "codex_app_server": 300_000})
    );
    assert!(base.patched(&json!({"claude": "auto"})).is_err());
}

/// Older bridges refuse a non-numeric threshold in the numeric map and would
/// not start, so the harness default is stored beside it as a provider list.
#[test]
fn stored_harness_defaults_stay_out_of_the_numeric_map_and_round_trip() {
    let map = CompactionThresholds::broadcast(CompactionThreshold::Tokens(200_000))
        .patched(&json!({"codex": "harness_default", "pi": "harness_default"}))
        .unwrap();
    let (numeric, harness) = map.stored_values();
    assert_eq!(
        numeric,
        json!({"claude": 200_000, "claude_adk": 200_000, "codex_app_server": 200_000})
    );
    assert_eq!(harness, json!(["codex", "pi"]));
    assert_eq!(
        CompactionThresholds::from_config(&numeric, Some(&harness)).unwrap(),
        map
    );
    assert!(CompactionThresholds::from_config(&json!({}), Some(&json!(["nobody"]))).is_err());
    assert!(CompactionThresholds::from_config(&json!({}), Some(&json!("codex"))).is_err());
}

#[test]
fn a_resolved_harness_default_reports_no_tokens() {
    let policy = ResolvedCompactionPolicy {
        threshold: CompactionThreshold::HarnessDefault,
        source: CompactionSource::Default,
    };
    assert_eq!(policy.tokens(), None);
    assert_eq!(
        policy.observation(),
        json!({"tokens": null, "harness_default": true, "source": {"kind": "default"}})
    );
    assert_eq!(
        ResolvedCompactionPolicy::at(200_000, CompactionSource::Device).observation(),
        json!({"tokens": 200_000, "source": {"kind": "device"}})
    );
}
