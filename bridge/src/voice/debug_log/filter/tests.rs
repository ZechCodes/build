use super::*;
use crate::harness::codex_app_server::sanitize_provider_error;
use serde_json::json;

#[test]
fn proposed_arguments_keep_only_bounded_dictation_without_tainted_words() {
    for (field, exposed) in [
        ("screen", "synthetic_screen_lark"),
        ("prompt", "synthetic_prompt_wren"),
        ("result", "synthetic_result_crane"),
        ("nested", "synthetic_private_tern"),
    ] {
        let mut filter = Filter::default();
        filter.exclude(&json!({field: {"body": [exposed]}}));
        let echo = format!("Please copy {} into a task", exposed.to_uppercase());
        let given =
            json!({"title":"Polish the brass compass", "body":echo, "project":"unlogged-target"});
        assert_eq!(
            filter.arguments("create_task", given.as_object().unwrap()),
            json!({"title":"Polish the brass compass"})
                .as_object()
                .unwrap()
                .clone()
        );
    }
}

#[test]
fn credentials_and_unstructured_or_sensitive_sources_are_dropped() {
    let filter = Filter::default();
    for example in [
        "password=synthetic-otter",
        "Bearer synthetic value",
        "api key is synthetic",
        "X-API-Key: synthetic-otter",
        "X-Auth-Token: synthetic-owl",
        "Set-Cookie: synthetic-hawk",
        "ghp_syntheticSyntheticSynthetic",
        "sk-syntheticSyntheticSynthetic",
        "https://user:synthetic@local.test/",
        "-----BEGIN PRIVATE KEY-----",
        "synthetic_SECRET_marker",
        "{\"private\":\"synthetic\"}",
        "zero\u{200b}width",
    ] {
        let given = json!({"text":example,"agent":"unlogged-target"});
        assert!(
            filter
                .arguments("send_instruction", given.as_object().unwrap())
                .is_empty(),
            "{example}"
        );
    }
    let given = json!({"text":"an ordinary spoken answer", "query":"private context"});
    for name in ["answer_request", "get_context", "read_task", "unknown"] {
        assert!(filter
            .arguments(name, given.as_object().unwrap())
            .is_empty());
    }
}

#[test]
fn codex_errors_and_voice_use_the_same_credential_forms() {
    let filter = Filter::default();
    let title = "Polish the brass compass";
    for (body, credential) in [
        ("glpat-maplefixture", Some("glpat-maplefixture")),
        ("passwd=maplefixture", Some("maplefixture")),
        ("apikey=maplefixture", Some("maplefixture")),
        ("key=maplefixture", Some("maplefixture")),
        ("accessToken = maplefixture", Some("maplefixture")),
        ("other_key: maplefixture", Some("maplefixture")),
        ("X-API-Key: maplefixture", Some("maplefixture")),
        ("X-Auth-Token: maplefixture", Some("maplefixture")),
        ("Cookie: maplefixture", Some("maplefixture")),
        ("Set-Cookie: maplefixture", Some("maplefixture")),
        ("Bring the map: mark the route (use a pencil).", None),
        ("Revision = draft; read it again, please.", None),
    ] {
        let given = json!({"title":title,"body":body});
        let kept = Value::Object(filter.arguments("create_task", given.as_object().unwrap()));
        // Codex's formatter independently cuts error payloads at punctuation.
        // Check the shared detector directly before applying that formatter.
        let spans = credential_spans(body);
        if let Some(credential) = credential {
            assert!(
                spans.iter().any(|span| &body[span.clone()] == credential),
                "{body}"
            );
            let error = sanitize_provider_error(&format!("Provider timed out; {body}"));
            assert!(error.starts_with("Provider timed out"), "{body}");
            assert!(!error.contains(credential), "{body}");
            assert_eq!(kept, json!({"title":title}), "{body}");
        } else {
            assert!(spans.is_empty(), "{body}");
            assert_eq!(kept, given, "{body}");
        }
    }
}

#[test]
fn exclusion_overflow_disables_text_and_truncation_respects_utf8_boundaries() {
    let mut filter = Filter::default();
    let note = "é".repeat(2100);
    let given = json!({"body":note});
    let result = filter.arguments("create_task", given.as_object().unwrap());
    assert_eq!(result["body"].as_str().unwrap().len(), 4000);
    assert_eq!(result["truncated"], json!(["body"]));
    filter.exclude(&json!((0..5000)
        .map(|i| format!("quiet{i:04}"))
        .collect::<Vec<_>>()));
    assert!(filter
        .arguments("create_task", given.as_object().unwrap())
        .is_empty());
}

#[test]
fn a_number_inside_a_result_cannot_be_echoed_as_text() {
    let mut filter = Filter::default();
    filter.exclude(&json!({"result":[{"reference":415927}]}));
    assert!(!filter.accepts("Add 415927 to the note"));
    assert!(filter.accepts("Polish the brass compass"));
}
