use base64::engine::general_purpose::STANDARD_NO_PAD;
use base64::Engine;
use jsonwebtoken::{Algorithm, DecodingKey, Validation};
use serde_json::Value;

use super::*;

const ISSUER: &str = "https://app.example";
const DEVICE: &str = "11111111-1111-4111-8111-111111111111";

/// An approved identity with no endpoint, endpoint state or browser binding.
fn approved_identity() -> StoredIdentity {
    let mut identity = crate::identity::generate("webhook socket proof");
    identity.device_id = DEVICE.into();
    identity.approved = true;
    identity.approved_by = Some(ISSUER.into());
    identity
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// Verify `proof` with the device's public key and the pinned audience.
fn verified(identity: &StoredIdentity, proof: &str, audience: &str) -> Value {
    let header = jsonwebtoken::decode_header(proof).unwrap();
    assert_eq!(header.alg, Algorithm::EdDSA);
    assert_eq!(header.typ.as_deref(), Some("build-http-webhook-socket+jwt"));
    let public = STANDARD_NO_PAD
        .decode(identity.identity_public_key_b64.trim_end_matches('='))
        .unwrap();
    let mut validation = Validation::new(Algorithm::EdDSA);
    validation.set_audience(&[audience]);
    jsonwebtoken::decode::<Value>(proof, &DecodingKey::from_ed_der(&public), &validation)
        .unwrap()
        .claims
}

#[test]
fn a_paired_identity_alone_signs_a_verifiable_nonce_proof() {
    let identity = approved_identity();
    let signer = WebhookSocketProof::new(&identity, ISSUER).unwrap();
    let issued = now();
    let proof = signer.nonce_proof("challenge-nonce", issued).unwrap();
    let claims = verified(&identity, &proof, &proof_audience(ISSUER, DEVICE));
    assert_eq!(claims["nonce"], "challenge-nonce");
    assert_eq!(claims["iss"], DEVICE);
    assert_eq!(claims["sub"], DEVICE);
    assert_eq!(claims["iat"], issued);
    assert_eq!(
        claims["exp"].as_u64().unwrap() - claims["iat"].as_u64().unwrap(),
        30
    );
    assert_eq!(signer.device_id(), DEVICE);
    assert_eq!(signer.issuer(), ISSUER);
}

#[test]
fn the_audience_is_the_hosted_webhook_socket_path_exactly() {
    let identity = approved_identity();
    let signer = WebhookSocketProof::new(&identity, ISSUER).unwrap();
    let pinned =
        "https://app.example/api/devices/11111111-1111-4111-8111-111111111111/webhook-socket";
    assert_eq!(proof_audience(ISSUER, DEVICE), pinned);
    let proof = signer.nonce_proof("n", now()).unwrap();
    assert_eq!(verified(&identity, &proof, pinned)["aud"], pinned);
}

#[test]
fn an_identity_approved_by_another_origin_cannot_build_the_signer() {
    let mut identity = approved_identity();
    identity.approved_by = Some("https://elsewhere.example".into());
    assert!(matches!(
        WebhookSocketProof::new(&identity, ISSUER),
        Err(ProofError::UnapprovedIdentity)
    ));
}
