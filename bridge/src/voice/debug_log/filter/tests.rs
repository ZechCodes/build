use super::*;
use crate::harness::codex_app_server::sanitize_provider_error;
use serde_json::json;

#[test]
fn proposed_arguments_keep_only_allowlisted_plain_text() {
    let given = json!({
        "title":"Polish the brass compass",
        "body":"Mark the garden as 415927.",
        "project":"unlogged-target",
        "screen":"synthetic_screen_lark",
        "prompt":"synthetic_prompt_wren",
        "result":{"body":"synthetic_result_crane"},
    });
    assert_eq!(
        Value::Object(arguments("create_task", given.as_object().unwrap())),
        json!({"title":"Polish the brass compass","body":"Mark the garden as 415927."})
    );
}

#[test]
fn credentials_and_unstructured_or_sensitive_sources_are_dropped() {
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
            arguments("send_instruction", given.as_object().unwrap()).is_empty(),
            "{example}"
        );
    }
    let given = json!({"text":"an ordinary spoken answer", "query":"private context"});
    for name in ["answer_request", "get_context", "read_task", "unknown"] {
        assert!(arguments(name, given.as_object().unwrap()).is_empty());
    }
}

#[test]
fn codex_errors_and_voice_use_the_same_credential_forms() {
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
        let kept = Value::Object(arguments("create_task", given.as_object().unwrap()));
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
fn opaque_ascii_runs_are_filtered_inside_unicode_text() {
    let title = "Polish the brass compass";
    let opaque = "abcdefghijklmnopqrstuvwxyz012345";
    for body in [
        format!("Use {opaque} at the gate."),
        format!("Use “{opaque}” at the gate."),
    ] {
        let given = json!({"title":title,"body":body});
        assert_eq!(
            Value::Object(arguments("create_task", given.as_object().unwrap())),
            json!({"title":title})
        );
    }
    for body in [
        "Mark “the garden tools” as ready.",
        "Use “abcdefghijklmnopqrstuvwxyz01234” at the gate.",
        "Keep “abcdefghijklmnopqrstuvwxyz01234—7” on the checklist.",
        "Note “abcdefghijklmnopqrstuvwxyzabcdef” on the checklist.",
        "Note “01234567890123456789012345678901” on the checklist.",
    ] {
        let given = json!({"title":title,"body":body});
        assert_eq!(
            Value::Object(arguments("create_task", given.as_object().unwrap())),
            given
        );
    }
}

#[test]
fn truncation_respects_utf8_boundaries() {
    let note = format!("a{}", "é".repeat(2100));
    let given = json!({"body":note});
    let result = arguments("create_task", given.as_object().unwrap());
    assert_eq!(result["body"].as_str().unwrap().len(), 3999);
    assert_eq!(result["truncated"], json!(["body"]));
}
