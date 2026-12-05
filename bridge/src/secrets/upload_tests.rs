use super::*;
use crate::secrets::{GrantScope, StageContext, TaskStageContext};
use dryoc::classic::crypto_box::crypto_box_seal;
use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};

fn context() -> UploadContext {
    UploadContext {
        device_id: "device-test".into(),
        creator: "user-test".into(),
        request_id: "557ab895-85e0-4c94-82ad-f16fcb0dd11c".into(),
        name: "TEST_TOKEN".into(),
        ttl_seconds: Some(3600),
        grant: GrantScope::Project {
            project_id: "project-test".into(),
        },
        stage: StageContext {
            owner_id: "owner-test".into(),
            conversation_id: "conversation-test".into(),
            generation: "generation-test".into(),
            draft_id: None,
        },
    }
}

fn opener() -> SealedUploadOpener {
    SealedUploadOpener::new(&BASE64.encode([7u8; 32])).unwrap()
}

fn envelope() -> Value {
    json!({"domain": "build.secrets.upload", "version": 1, "context": context(), "value_b64": BASE64.encode("synthetic-secret-value")})
}

fn sealed_plain(plain: &[u8]) -> String {
    let secret = [7u8; 32];
    let mut public = [0; 32];
    crypto_scalarmult_base(&mut public, &secret);
    let mut ciphertext = vec![0; plain.len() + SEAL_BYTES];
    crypto_box_seal(&mut ciphertext, plain, &public).unwrap();
    BASE64.encode(ciphertext)
}

fn padded(value: &Value) -> Vec<u8> {
    let encoded = serde_json::to_vec(value).unwrap();
    let mut padded = vec![0; PADDED_BYTES];
    padded[..4].copy_from_slice(&(encoded.len() as u32).to_be_bytes());
    padded[4..4 + encoded.len()].copy_from_slice(&encoded);
    padded
}

fn open_javascript(value: &str) -> SecretValue {
    open_javascript_context(value, &context())
}

fn open_javascript_context(value: &str, expected: &UploadContext) -> SecretValue {
    let sealed = seal_javascript(value, &serde_json::to_value(expected).unwrap());
    opener().open(&sealed, expected).unwrap()
}

fn seal_javascript(value: &str, context: &Value) -> String {
    seal_javascript_using(value, context, "secrets-upload.mjs")
}

fn seal_javascript_using(value: &str, context: &Value, fixture: &str) -> String {
    let mut public = [0; 32];
    crypto_scalarmult_base(&mut public, &[7u8; 32]);
    let input = json!({"deviceTransportPublicKeyB64": BASE64.encode(public), "context": context, "value": value});
    let mut child = Command::new("node")
        .arg(format!(
            "{}/../transport/js/testing/{fixture}",
            env!("CARGO_MANIFEST_DIR")
        ))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(serde_json::to_string(&input).unwrap().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "JS sealing helper failed");
    String::from_utf8(output.stdout).unwrap()
}

#[path = "edit_tests.rs"]
mod edit_tests;

#[test]
fn javascript_sealing_opens_exact_utf8_value() {
    let value = " synthetic-é-test\n ";
    assert_eq!(open_javascript(value).as_bytes(), value.as_bytes());
}

#[test]
fn javascript_maximum_size_newline_and_control_values_round_trip() {
    for value in ["\n".repeat(16 * 1024), "\u{1}".repeat(16 * 1024)] {
        assert_eq!(open_javascript(&value).as_bytes(), value.as_bytes());
    }
}

#[test]
fn every_bound_context_field_is_compared_with_authorized_outer_context() {
    let ciphertext = sealed_plain(&padded(&envelope()));
    let original = serde_json::to_value(context()).unwrap();
    let changes = [
        ("/device_id", json!("other-device")),
        ("/creator", json!("other-user")),
        ("/request_id", json!("557ab895-85e0-4c94-82ad-f16fcb0dd11d")),
        ("/name", json!("OTHER_TOKEN")),
        ("/ttl_seconds", Value::Null),
        ("/grant/project_id", json!("other-project")),
        (
            "/grant",
            json!({"scope":"agent", "agent_id":"agent", "conversation_id":"conversation", "generation":"generation"}),
        ),
        ("/stage/owner_id", json!("other-owner")),
        ("/stage/conversation_id", json!("other-conversation")),
        ("/stage/generation", json!("other-generation")),
        ("/stage/draft_id", json!("draft-test")),
    ];
    for (pointer, value) in changes {
        let mut changed = original.clone();
        *changed.pointer_mut(pointer).unwrap() = value;
        let expected: UploadContext = serde_json::from_value(changed).unwrap();
        assert!(
            opener().open(&ciphertext, &expected).is_err(),
            "accepted changed {pointer}"
        );
    }
}

#[test]
fn ciphertext_tamper_wrong_key_and_wrong_size_are_refused() {
    let sealed = sealed_plain(&padded(&envelope()));
    let mut bytes = BASE64.decode(&sealed).unwrap();
    bytes[80] ^= 1;
    assert!(opener().open(&BASE64.encode(bytes), &context()).is_err());
    let wrong_key = SealedUploadOpener::new(&BASE64.encode([8u8; 32])).unwrap();
    assert!(wrong_key.open(&sealed, &context()).is_err());
    for invalid in [String::new(), "!".repeat(50000), BASE64.encode([0u8; 64])] {
        assert!(opener().open(&invalid, &context()).is_err());
    }
}

#[test]
fn domain_version_unknown_fields_and_value_limits_are_strict() {
    for (field, change) in [
        ("domain", json!("other.domain")),
        ("version", json!(2)),
        ("extra", json!(true)),
        ("value_b64", json!("")),
        ("value_b64", json!(BASE64.encode(b"has\0nul"))),
        ("value_b64", json!(BASE64.encode(vec![b'x'; 16385]))),
        ("value_b64", json!("malformed!")),
        ("value_b64", json!(BASE64.encode([0xff]))),
        ("value", json!("previous-unadvertised-format")),
    ] {
        let mut body = envelope();
        body[field] = change;
        assert!(
            opener()
                .open(&sealed_plain(&padded(&body)), &context())
                .is_err(),
            "accepted {field}"
        );
    }
}

#[test]
fn padding_must_have_exact_size_length_and_zero_tail() {
    let good = padded(&envelope());
    let mut nonzero = good.clone();
    nonzero[PADDED_BYTES - 1] = 1;
    let mut wrong_length = good.clone();
    wrong_length[..4].copy_from_slice(&(PADDED_BYTES as u32).to_be_bytes());
    for invalid in [
        nonzero,
        wrong_length,
        good[..100].to_vec(),
        vec![0; PADDED_BYTES],
    ] {
        assert!(opener().open(&sealed_plain(&invalid), &context()).is_err());
    }
}

#[test]
fn invalid_private_key_is_refused() {
    assert!(SealedUploadOpener::new("bad").is_err());
    assert!(SealedUploadOpener::new(&BASE64.encode([0; 31])).is_err());
}

#[test]
fn nullable_ttl_agent_grant_and_provisional_draft_round_trip() {
    let mut expected = context();
    expected.ttl_seconds = None;
    expected.stage.draft_id = Some("draft-synthetic".into());
    expected.grant = GrantScope::Agent {
        agent_id: "agent-synthetic".into(),
        conversation_id: expected.stage.conversation_id.clone(),
        generation: expected.stage.generation.clone(),
    };
    let mut body = envelope();
    body["context"] = serde_json::to_value(&expected).unwrap();
    body["value_b64"] = json!(BASE64.encode(vec![b'x'; 16 * 1024]));
    let value = opener()
        .open(&sealed_plain(&padded(&body)), &expected)
        .unwrap();
    assert_eq!(value.as_bytes().len(), 16 * 1024);
}

#[test]
fn upload_context_enforces_name_uuid_and_ttl_limits() {
    let original = serde_json::to_value(context()).unwrap();
    for (field, changed) in [
        ("name", json!("invalid name")),
        ("name", json!("x".repeat(65))),
        ("request_id", json!("not-a-uuid")),
        ("ttl_seconds", json!(0)),
        ("ttl_seconds", json!(59)),
        ("ttl_seconds", json!(2_592_001)),
    ] {
        let mut body = original.clone();
        body[field] = changed;
        let invalid: UploadContext = serde_json::from_value(body).unwrap();
        assert!(invalid.validate().is_err(), "accepted invalid {field}");
    }
}

#[test]
fn javascript_environment_grant_opens_exact_utf8_value() {
    let mut expected = context();
    expected.grant = GrantScope::Environment {
        environment_id: "env-test".into(),
    };
    for value in [
        " synthetic-é-environment\n ".to_string(),
        "\n".repeat(16 * 1024),
    ] {
        assert_eq!(
            open_javascript_context(&value, &expected).as_bytes(),
            value.as_bytes()
        );
    }
}

fn task_upload_vectors() -> [Value; 3] {
    ["new_body", "body", "comment"].map(|target| {
        let mut upload = serde_json::to_value(context()).unwrap();
        upload["stage"] = json!({
            "kind": "task", "project_id": "project-test", "target": target,
            "draft_id": "557ab895-85e0-4c94-82ad-f16fcb0dd11e"
        });
        if target != "new_body" {
            upload["stage"]["task_id"] = json!("task-00000000000000000000000001");
        }
        upload
    })
}

#[test]
fn task_stage_javascript_vectors_open_in_rust() {
    let value = " synthetic-é-task\n\u{1} ".repeat(512);
    for vector in task_upload_vectors() {
        let expected: UploadContext<TaskStageContext> =
            serde_json::from_value(vector.clone()).unwrap();
        let ciphertext = seal_javascript(&value, &vector);
        assert_eq!(ciphertext.len(), ENCODED_BYTES);
        assert_eq!(
            opener().open(&ciphertext, &expected).unwrap().as_bytes(),
            value.as_bytes()
        );
    }
}

fn changed_task_upload_contexts(original: &Value) -> Vec<(&'static str, Value)> {
    let changes = [
        ("/device_id", json!("other-device")),
        ("/creator", json!("other-creator")),
        ("/request_id", json!("557ab895-85e0-4c94-82ad-f16fcb0dd11d")),
        ("/name", json!("OTHER_FIXTURE")),
        ("/ttl_seconds", Value::Null),
        (
            "/stage/draft_id",
            json!("557ab895-85e0-4c94-82ad-f16fcb0dd112"),
        ),
        ("/stage/target", json!("body")),
        ("/stage/task_id", json!("task-00000000000000000000000002")),
    ];
    let mut contexts: Vec<_> = changes
        .into_iter()
        .map(|(pointer, change)| {
            let mut changed = original.clone();
            *changed.pointer_mut(pointer).unwrap() = change;
            (pointer, changed)
        })
        .collect();
    let mut different_project = original.clone();
    different_project["stage"]["project_id"] = json!("other-project");
    different_project["grant"]["project_id"] = json!("other-project");
    contexts.push(("project and grant", different_project));
    contexts.push(("new_body stage", task_upload_vectors()[0].clone()));
    contexts
}

#[test]
fn task_stage_upload_compares_every_authenticated_outer_field() {
    let original = &task_upload_vectors()[2];
    let ciphertext = seal_javascript("synthetic fixture", original);
    for (field, changed) in changed_task_upload_contexts(original) {
        let expected: UploadContext<TaskStageContext> = serde_json::from_value(changed).unwrap();
        expected.validate().unwrap();
        assert!(
            matches!(
                opener().open(&ciphertext, &expected),
                Err(SecretError::Invalid)
            ),
            "accepted changed {field}"
        );
    }
    // The exact legacy outer shape is valid on its own.
    assert!(context().validate().is_ok());
    assert!(opener().open(&ciphertext, &context()).is_err());

    let task: UploadContext<TaskStageContext> = serde_json::from_value(original.clone()).unwrap();
    assert!(opener()
        .open(&sealed_plain(&padded(&envelope())), &task)
        .is_err());
}

fn malformed_task_stages() -> Vec<Value> {
    let [new_body, body, comment] = task_upload_vectors();
    let new_body = &new_body["stage"];
    let body = &body["stage"];
    let comment = &comment["stage"];
    [
        (new_body, "kind", json!("thread")),
        (new_body, "target", json!("unknown")),
        (new_body, "owner_id", json!("thread-owner")),
        (body, "conversation_id", json!("thread-conversation")),
        (comment, "generation", json!("thread-generation")),
        (new_body, "task_id", Value::Null),
        (new_body, "task_id", json!("task-00000000000000000000000001")),
        (body, "task_id", Value::Null),
        (body, "task_id", json!("")),
        (comment, "task_id", json!("bad\0id")),
        (comment, "draft_id", json!("557AB895-85E0-4C94-82AD-F16FCB0DD11E")),
        (comment, "draft_id", json!("not-a-uuid")),
        (comment, "draft_id", Value::Null),
        (new_body, "project_id", json!("")),
        (body, "project_id", json!("é".repeat(65))),
    ].into_iter().map(|(source, field, value)| {
        let mut changed = (*source).clone();
        changed[field] = value;
        changed
    }).chain([
        json!({"kind":"task", "target":"body", "project_id":"project-test", "draft_id":new_body["draft_id"]}),
        json!({"kind":"task", "target":"comment", "project_id":"project-test", "task_id":comment["task_id"]}),
    ]).collect()
}

fn assert_invalid_task_upload(context: Value, expected: &UploadContext<TaskStageContext>) {
    if let Ok(decoded) = serde_json::from_value::<UploadContext<TaskStageContext>>(context.clone())
    {
        assert!(
            decoded.validate().is_err(),
            "invalid task metadata passed validation"
        );
    }
    let mut body = envelope();
    body["context"] = context;
    assert!(opener()
        .open(&sealed_plain(&padded(&body)), expected)
        .is_err());
}

#[test]
fn task_stage_upload_rejects_malformed_mixed_and_nonmatching_contexts() {
    let original = &task_upload_vectors()[2];
    let expected = serde_json::from_value(original.clone()).unwrap();
    for stage in malformed_task_stages() {
        let mut changed = original.clone();
        changed["stage"] = stage;
        if let Some(project) = changed["stage"]["project_id"].as_str() {
            // A project ID can be malformed even when stage and grant agree.
            changed["grant"]["project_id"] = json!(project);
        }
        assert_invalid_task_upload(changed, &expected);
    }
    for grant in [
        json!({"scope":"project", "project_id":"other-project"}),
        json!({"scope":"environment", "environment_id":"env-test"}),
        json!({"scope":"agent", "agent_id":"agent-test", "conversation_id":"conversation-test", "generation":"generation-test"}),
    ] {
        let mut changed = original.clone();
        changed["grant"] = grant;
        assert_invalid_task_upload(changed, &expected);
    }
}
