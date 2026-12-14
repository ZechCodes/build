use super::*;
use base64::engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use base64::Engine;
use serde_json::Value;

const ISSUER: &str = "https://build.example";
const DEVICE: &str = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

/// A paired identity with no HTTP endpoint and no browser binding: only the
/// approval the device route checks.
fn paired_identity() -> crate::identity::StoredIdentity {
    let mut identity = crate::identity::generate("webhook test");
    identity.device_id = DEVICE.into();
    identity.approved = true;
    identity.approved_by = Some(ISSUER.into());
    identity
}

fn claims(identity: &crate::identity::StoredIdentity, proof: &str) -> (Value, Value) {
    let key = jsonwebtoken::DecodingKey::from_ed_der(
        &STANDARD_NO_PAD
            .decode(identity.identity_public_key_b64.trim_end_matches('='))
            .unwrap(),
    );
    let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::EdDSA);
    validation.set_audience(&[format!("{ISSUER}/api/devices/{DEVICE}/webhooks")]);
    validation.set_issuer(&[DEVICE]);
    validation.validate_exp = false;
    let decoded = jsonwebtoken::decode::<Value>(proof, &key, &validation).unwrap();
    let header = serde_json::to_value(&decoded.header).unwrap();
    (header, decoded.claims)
}

#[test]
fn a_paired_identity_without_an_endpoint_signs_a_request_bound_proof() {
    let identity = paired_identity();
    let signer = WebhookDeviceSigner::new(&identity, ISSUER).unwrap();
    let body = br#"{"mode":"immediate","operation_id":"op-1"}"#;
    let path = format!("/api/devices/{DEVICE}/webhooks/hooks/hk_1/rotate");

    let proof = signer.sign("POST", &path, body, Some(4), 1_000).unwrap();
    let (header, claims) = claims(&identity, &proof);

    assert_eq!(header["typ"], "build-http-webhook-device+jwt");
    assert_eq!(header["alg"], "EdDSA");
    assert_eq!(claims["htm"], "POST");
    assert_eq!(claims["htu"], path);
    let digest = sha2::Sha256::digest(body);
    assert_eq!(claims["body_sha256"], URL_SAFE_NO_PAD.encode(digest));
    assert_eq!(claims["epoch"], 4);
    assert_eq!(claims["sub"], DEVICE);
    assert_eq!(
        (claims["iat"].as_u64(), claims["exp"].as_u64()),
        (Some(1_000), Some(1_030))
    );
}

#[test]
fn a_get_binds_the_empty_body_and_omits_an_unknown_epoch() {
    let identity = paired_identity();
    let signer = WebhookDeviceSigner::new(&identity, ISSUER).unwrap();
    let path = format!("/api/devices/{DEVICE}/webhooks/recipient-keys");
    let first = signer.sign("GET", &path, b"", None, 1_000).unwrap();
    let second = signer.sign("GET", &path, b"", None, 1_000).unwrap();
    let (_, first_claims) = claims(&identity, &first);
    let (_, second_claims) = claims(&identity, &second);

    assert_eq!(
        first_claims["body_sha256"],
        "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU"
    );
    assert!(first_claims.get("epoch").is_none());
    assert_ne!(
        first_claims["jti"], second_claims["jti"],
        "each proof is single-use"
    );
}

#[test]
fn a_path_outside_the_device_webhook_routes_is_not_signed() {
    let signer = WebhookDeviceSigner::new(&paired_identity(), ISSUER).unwrap();
    for path in [
        "/api/devices/other/webhooks/hooks".to_owned(),
        format!("/api/devices/{DEVICE}/hosted-tunnel"),
        format!("/api/devices/{DEVICE}/webhooksx"),
    ] {
        assert!(
            signer.sign("GET", &path, b"", None, 1_000).is_err(),
            "{path}"
        );
    }
}

#[test]
fn an_unapproved_or_other_issuer_identity_cannot_sign() {
    let mut identity = paired_identity();
    assert!(WebhookDeviceSigner::new(&identity, "https://other.example").is_err());
    identity.approved = false;
    assert!(WebhookDeviceSigner::new(&identity, ISSUER).is_err());
}

#[test]
fn hosted_errors_map_to_typed_failures() {
    let cases = [
        (
            404,
            r#"{"error":"hook_not_found"}"#,
            DeviceFailure::NotFound,
        ),
        (
            409,
            r#"{"error":"pending_changed","pending":3}"#,
            DeviceFailure::PendingChanged(3),
        ),
        (
            409,
            r#"{"error":"registration_conflict"}"#,
            DeviceFailure::Conflict,
        ),
        (
            409,
            r#"{"error":"cursor_conflict"}"#,
            DeviceFailure::Conflict,
        ),
        (
            401,
            r#"{"error":"device_proof_refused"}"#,
            DeviceFailure::Refused,
        ),
        (
            400,
            r#"{"error":"invalid_request"}"#,
            DeviceFailure::Refused,
        ),
        (
            503,
            r#"{"error":"webhooks_unavailable"}"#,
            DeviceFailure::Unavailable,
        ),
        (502, "<html>", DeviceFailure::Unavailable),
        (409, "not json", DeviceFailure::Refused),
    ];
    for (status, body, expected) in cases {
        let status = reqwest::StatusCode::from_u16(status).unwrap();
        assert_eq!(
            failure_from(status, body.as_bytes()),
            expected,
            "{status} {body}"
        );
    }
}

#[test]
fn a_registration_reply_keeps_no_secret() {
    let reply: Registration =
        serde_json::from_str(r#"{"hook_id":"hk_1","secret":"whsec_live_value","created":true}"#)
            .unwrap();
    let shown = format!("{reply:?}");
    assert_eq!(reply.hook_id, "hk_1");
    assert!(!shown.contains("whsec_live_value"), "{shown}");
}

#[test]
fn a_one_time_secret_never_shows_in_debug() {
    let secret: OneTimeSecret = serde_json::from_str(r#""whsec_live_value""#).unwrap();
    let shown = format!("{secret:?}");
    assert!(!shown.contains("whsec_live_value"), "{shown}");
    assert_eq!(secret.expose(), "whsec_live_value");
}

#[test]
fn a_hosted_hook_page_parses_with_its_last_call() {
    let page: HookPage = serde_json::from_value(serde_json::json!({
        "hooks": [{
            "hook_id": "hk_1", "label": "CI", "state": "active", "project_id": "proj-1",
            "target_agent_id": "agent-1", "handler_revision": format!("sha256:{}", "ab".repeat(32)),
            "created_at_ms": 1, "pending_count": 2, "oldest_pending_received_at_ms": 5,
            "stored_count": 1, "oldest_stored_received_at_ms": 4, "credential_version": 2,
            "rotated_at_ms": 9, "previous_valid_until_ms": null,
            "last_call": {
                "delivery_id": "dl_1", "status": "delivered", "received_at_ms": 4,
                "expires_at_ms": 604_800_004u64, "stored_at_ms": 4, "closed_at_ms": 8,
                "closed_code": "retention_elapsed", "settled_at_ms": 9,
                "failure_code": null, "body_bytes": 12
            }
        }],
        "next_cursor": null
    }))
    .unwrap();
    let hook = &page.hooks[0];
    assert_eq!(hook.credential_version, 2);
    assert_eq!(
        hook.last_call.as_ref().unwrap().closed_code.as_deref(),
        Some("retention_elapsed")
    );
}
