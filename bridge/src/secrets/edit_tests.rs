use super::*;

#[test]
fn edit_codec_javascript_maximum_size_control_value_opens_in_rust() {
    let mut context = edit_context();
    let max_text = json!("\u{1}".repeat(128));
    context["device_id"] = max_text.clone();
    context["actor"] = max_text.clone();
    for selector in ["/source", "/destination/grant"] {
        for (field, value) in context
            .pointer_mut(selector)
            .unwrap()
            .as_object_mut()
            .unwrap()
        {
            if field != "scope" {
                *value = max_text.clone();
            }
        }
    }
    let value = "é\n\u{1}".repeat(4096);
    let sealed = seal_javascript_using(&value, &context, "secret-edit.mjs");
    assert_eq!(sealed.len(), ENCODED_BYTES);
    let mut request = context.clone();
    request["mode"] = json!("apply");
    request["sealed_payload"] = json!(&sealed);
    assert!(serde_json::to_vec(&request).unwrap().len() <= MAX_EDIT_REQUEST_BYTES);
    let expected = serde_json::from_value(context).unwrap();
    let opened = opener().open_edit(&sealed, &expected).unwrap();
    assert!(opened.as_bytes() == value.as_bytes());
}

#[test]
fn edit_codec_javascript_opens_each_selector_and_intent_variant() {
    for (source, destination, expiry) in [
        (
            json!({"scope": "task_attachments", "project_id": "project"}),
            json!({"mode": "keep"}),
            json!({"mode": "keep"}),
        ),
        (
            json!({"scope": "project", "project_id": "project"}),
            json!({"mode": "set", "grant": {"scope": "environment", "environment_id": "env"}}),
            json!({"mode": "none"}),
        ),
        (
            json!({"scope": "environment", "environment_id": "env"}),
            json!({"mode": "set", "grant": {"scope": "project", "project_id": "project"}}),
            json!({"mode": "set", "expires_at": 9_007_199_254_740_991u64}),
        ),
    ] {
        let mut context = edit_context();
        context["source"] = source;
        context["destination"] = destination;
        context["expiry"] = expiry;
        context["expected_revision"] = json!(9_007_199_254_740_991u64);
        let value = "synthetic-é\n";
        let sealed = seal_javascript_using(value, &context, "secret-edit.mjs");
        let expected = serde_json::from_value(context).unwrap();
        let opened = opener().open_edit(&sealed, &expected).unwrap();
        assert!(opened.as_bytes() == value.as_bytes());
    }
}

fn edit_context() -> Value {
    serde_json::from_str(include_str!(
        "../../../transport/js/testing/secret-edit-context.json"
    ))
    .unwrap()
}

fn edit_envelope() -> Value {
    json!({
        "domain": "build.secrets.edit", "version": 1, "kind": "replace",
        "context": edit_context(), "value_b64": BASE64.encode("synthetic")
    })
}

#[test]
fn edit_codec_binds_every_authorized_outer_field() {
    let original = edit_context();
    let sealed = seal_javascript_using("synthetic", &original, "secret-edit.mjs");
    for (field, changed) in [
        ("/device_id", json!("other-device")),
        ("/actor", json!("other-user")),
        (
            "/operation_id",
            json!("557ab895-85e0-4c94-82ad-f16fcb0dd11a"),
        ),
        (
            "/secret_id",
            json!("sec_557ab895-85e0-4c94-82ad-f16fcb0dd11b"),
        ),
        (
            "/source",
            json!({"scope": "project", "project_id": "source-project"}),
        ),
        ("/source/project_id", json!("other-project")),
        ("/source/owner_id", json!("other-owner")),
        ("/source/agent_id", json!("other-agent")),
        ("/source/conversation_id", json!("other-conversation")),
        ("/source/generation", json!("other-generation")),
        ("/expected_revision", json!(8)),
        ("/destination", json!({"mode": "keep"})),
        (
            "/destination/grant",
            json!({"scope": "environment", "environment_id": "environment"}),
        ),
        ("/destination/grant/project_id", json!("other-project")),
        ("/destination/grant/owner_id", json!("other-owner")),
        ("/destination/grant/agent_id", json!("other-agent")),
        (
            "/destination/grant/conversation_id",
            json!("other-conversation"),
        ),
        ("/destination/grant/generation", json!("other-generation")),
        ("/value_mode", json!("keep")),
        ("/expiry", json!({"mode": "none"})),
        ("/expiry", json!({"mode": "keep"})),
        ("/expiry/expires_at", json!(1_800_000_001)),
    ] {
        let mut changed_context = original.clone();
        *changed_context.pointer_mut(field).unwrap() = changed;
        let expected: EditContext = serde_json::from_value(changed_context).unwrap();
        expected.validate().unwrap();
        assert!(
            matches!(
                opener().open_edit(&sealed, &expected),
                Err(SecretError::Invalid)
            ),
            "accepted changed {field}"
        );
    }
}

#[test]
fn edit_codec_refuses_create_and_edit_substitution() {
    let expected = serde_json::from_value(edit_context()).unwrap();
    let legacy = sealed_plain(&padded(&envelope()));
    assert!(matches!(
        opener().open_edit(&legacy, &expected),
        Err(SecretError::Invalid)
    ));

    let mut body = edit_envelope();
    let edit = sealed_plain(&padded(&body));
    assert!(matches!(
        opener().open(&edit, &context()),
        Err(SecretError::Invalid)
    ));

    // Isolate the domain check from the structural differences between codecs.
    body["domain"] = json!("build.secrets.upload");
    assert_invalid_edit_body(&body);
}

fn assert_invalid_edit_body(body: &Value) {
    let expected = serde_json::from_value(edit_context()).unwrap();
    let sealed = sealed_plain(&padded(body));
    assert!(matches!(
        opener().open_edit(&sealed, &expected),
        Err(SecretError::Invalid)
    ));
}

#[test]
fn edit_codec_refuses_invalid_envelopes_and_value_modes() {
    for (field, change) in [
        ("/version", json!(2)),
        ("/kind", json!("keep")),
        ("/context/value_mode", json!("keep")),
        ("/context/value_mode", json!("unknown")),
        ("/value_b64", json!(null)),
        ("/value_b64", json!("")),
        ("/value_b64", json!("not-base64!")),
        ("/value_b64", json!(BASE64.encode([0xff]))),
        ("/value_b64", json!(BASE64.encode(b"has\0nul"))),
        ("/value_b64", json!(BASE64.encode(vec![b'x'; 16385]))),
    ] {
        let mut body = edit_envelope();
        *body.pointer_mut(field).unwrap() = change;
        assert_invalid_edit_body(&body);
    }
    let mut body = edit_envelope();
    body.as_object_mut().unwrap().remove("value_b64");
    assert_invalid_edit_body(&body);
    body["value_b64"] = json!(BASE64.encode("synthetic"));
    body["context"]["destination"]["project_id"] = json!("mixed");
    assert_invalid_edit_body(&body);
}

#[test]
fn edit_codec_refuses_invalid_outer_context_before_opening() {
    for (field, change) in [
        ("device_id", json!("é".repeat(65))),
        ("actor", json!("has\0nul")),
        (
            "operation_id",
            json!("557AB895-85E0-4C94-82AD-F16FCB0DD11E"),
        ),
        ("secret_id", json!("missing-prefix")),
        ("source", json!({"scope": "agent", "agent_id": "agent"})),
        (
            "source",
            json!({"scope": "project", "project_id": "project", "environment_id": "mixed"}),
        ),
        ("expected_revision", json!(-1)),
        ("expected_revision", json!(0)),
        ("expected_revision", json!(9_007_199_254_740_992u64)),
        ("destination", json!({"mode": "keep", "grant": null})),
        (
            "destination",
            json!({"mode": "set", "grant": {"scope": "task_attachments", "project_id": "project"}}),
        ),
        ("value_mode", json!({"replace": null})),
        ("expiry", json!({"mode": "none", "expires_at": null})),
        ("expiry", json!({"mode": "keep", "expires_at": 1})),
        ("expiry", json!({"mode": "set", "expires_at": 1.5})),
        (
            "expiry",
            json!({"mode": "set", "expires_at": 9_007_199_254_740_992u64}),
        ),
    ] {
        let mut context = edit_context();
        context[field] = change;
        if let Ok(expected) = serde_json::from_value::<EditContext>(context) {
            assert!(
                matches!(expected.validate(), Err(SecretError::Invalid)),
                "accepted invalid {field}"
            );
        }
    }
}

#[test]
fn edit_codec_refuses_malformed_frame_padding_and_ciphertext() {
    let good = padded(&edit_envelope());
    let mut nonzero_tail = good.clone();
    nonzero_tail[PADDED_BYTES - 1] = 1;
    let mut overfilled = good.clone();
    overfilled[..4].copy_from_slice(&(PADDED_BYTES as u32 - 3).to_be_bytes());
    let mut truncated_json = good.clone();
    truncated_json[..4].copy_from_slice(&1u32.to_be_bytes());
    truncated_json[5..].fill(0);
    let expected = serde_json::from_value(edit_context()).unwrap();
    for plain in [
        nonzero_tail,
        overfilled,
        truncated_json,
        good[..PADDED_BYTES - 1].to_vec(),
        [good.as_slice(), &[0]].concat(),
        vec![0; PADDED_BYTES],
    ] {
        let sealed = sealed_plain(&plain);
        assert!(matches!(
            opener().open_edit(&sealed, &expected),
            Err(SecretError::Invalid)
        ));
    }
    let sealed = sealed_plain(&good);
    let mut bytes = BASE64.decode(&sealed).unwrap();
    bytes[80] ^= 1;
    for invalid in [
        BASE64.encode(bytes),
        sealed[..sealed.len() - 1].into(),
        "!".repeat(ENCODED_BYTES),
        "A".repeat(64 * 1024 + 1),
    ] {
        assert!(matches!(
            opener().open_edit(&invalid, &expected),
            Err(SecretError::Invalid)
        ));
    }
}

#[test]
fn edit_codec_refuses_replacement_when_both_contexts_request_keep() {
    let mut body = edit_envelope();
    body["context"]["value_mode"] = json!("keep");
    let expected = serde_json::from_value(body["context"].clone()).unwrap();
    let sealed = sealed_plain(&padded(&body));
    assert!(matches!(
        opener().open_edit(&sealed, &expected),
        Err(SecretError::Invalid)
    ));
}
