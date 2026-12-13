//! The bridge's half of `fixtures/webhook/envelope-v1.json`, plus the key
//! lifecycle the hosted side cannot see.

use super::*;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hpke::aead::ChaCha20Poly1305;
use hpke::kdf::HkdfSha256;
use hpke::kem::X25519HkdfSha256;
use hpke::{Deserializable, OpModeS, Serializable};
use std::collections::BTreeSet;

const DAY_MS: u64 = 24 * 60 * 60 * 1000;

fn vector() -> serde_json::Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../fixtures/webhook/envelope-v1.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn b64u(value: &serde_json::Value) -> Vec<u8> {
    URL_SAFE_NO_PAD.decode(value.as_str().unwrap()).unwrap()
}

fn text(value: &serde_json::Value) -> String {
    value.as_str().unwrap().to_owned()
}

/// The fixture's recipient, loaded through the stored form #1520 persists.
fn fixture_keyring(vector: &serde_json::Value) -> RecipientKeyring {
    let recipient = &vector["recipient"];
    let stored = serde_json::json!({
        "device_id": recipient["device_id"],
        "next_version": recipient["key_version"].as_u64().unwrap() + 1,
        "keys": [{
            "version": recipient["key_version"],
            "device_epoch": recipient["device_epoch"],
            "private_key": recipient["private_key"],
            "created_at_ms": 1,
            "published_at_ms": 2,
            "retired_at_ms": null,
        }],
    });
    RecipientKeyring::from_stored(serde_json::from_value(stored).unwrap()).unwrap()
}

fn expected_from(case: &serde_json::Value) -> EnvelopeHeader {
    EnvelopeHeader {
        device_id: text(&case["device_id"]),
        hook_id: text(&case["hook_id"]),
        delivery_id: text(&case["delivery_id"]),
        handler_revision: text(&case["handler_revision"]),
        device_epoch: case["device_epoch"].as_u64().unwrap(),
        key_version: case["key_version"].as_u64().unwrap(),
        received_at_ms: case["received_at_ms"].as_u64().unwrap(),
    }
}

fn header(delivery_id: &str, device_epoch: u64, key_version: u64) -> EnvelopeHeader {
    EnvelopeHeader {
        device_id: "dev-1".into(),
        hook_id: "hook-1".into(),
        delivery_id: delivery_id.into(),
        handler_revision: "rev-1".into(),
        device_epoch,
        key_version,
        received_at_ms: 1_797_133_801_234,
    }
}

/// A CSPRNG for the test sealer, on the libsodium source the bridge already
/// uses (`hpke` wants `rand_core` 0.9's traits).
struct SodiumRng;

impl hpke::rand_core::RngCore for SodiumRng {
    fn next_u32(&mut self) -> u32 {
        u32::from_le_bytes(crate::transport::random_bytes(4).try_into().unwrap())
    }
    fn next_u64(&mut self) -> u64 {
        u64::from_le_bytes(crate::transport::random_bytes(8).try_into().unwrap())
    }
    fn fill_bytes(&mut self, dst: &mut [u8]) {
        dst.copy_from_slice(&crate::transport::random_bytes(dst.len()));
    }
}

impl hpke::rand_core::CryptoRng for SodiumRng {}

/// What the hosted ingress does, for envelopes the fixture cannot hold
/// (keys generated in the test).
fn seal(public_key: &[u8], header: &EnvelopeHeader, plaintext: &[u8]) -> Vec<u8> {
    let encoded = encode_header(header);
    let public = <X25519HkdfSha256 as hpke::Kem>::PublicKey::from_bytes(public_key).unwrap();
    let info = [INFO_LABEL, encoded.as_slice()].concat();
    let (enc, ciphertext) =
        hpke::single_shot_seal::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256, _>(
            &OpModeS::Base,
            &public,
            &info,
            plaintext,
            b"",
            &mut SodiumRng,
        )
        .unwrap();
    [encoded, enc.to_bytes().to_vec(), ciphertext].concat()
}

fn body_only(body: &[u8]) -> Vec<u8> {
    [&[0u8, 0][..], body].concat()
}

fn public_key(registration: &RecipientKeyRegistration) -> Vec<u8> {
    URL_SAFE_NO_PAD
        .decode(&registration.public_key_b64url)
        .unwrap()
}

#[test]
fn fixture_valid_envelopes_open_to_their_exact_contents() {
    let vector = vector();
    let keyring = fixture_keyring(&vector);
    for case in vector["valid"].as_array().unwrap() {
        let envelope = b64u(&case["envelope"]);
        let expected = expected_from(case);
        assert_eq!(
            peek_binding(&envelope).unwrap(),
            expected,
            "{}",
            case["name"]
        );
        let opened = keyring.open(&envelope, &expected).unwrap();
        assert_eq!(opened.header, expected);
        assert_eq!(opened.body, b64u(&case["body"]), "{}", case["name"]);
        let headers: Vec<(String, Vec<u8>)> = case["headers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|pair| (text(&pair[0]), b64u(&pair[1])))
            .collect();
        let opened_headers: Vec<(String, Vec<u8>)> = opened
            .signature_headers
            .iter()
            .map(|h| (h.name.clone(), h.value.as_bytes().to_vec()))
            .collect();
        assert_eq!(opened_headers, headers, "{}", case["name"]);
    }
}

#[test]
fn fixture_header_value_bounds_are_one_and_1024_bytes() {
    let vector = vector();
    let bounds = vector["valid"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "binary_body_value_bounds")
        .unwrap();
    let lengths: Vec<usize> = bounds["headers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|pair| b64u(&pair[1]).len())
        .collect();
    assert_eq!(lengths, [1, MAX_HEADER_VALUE_BYTES]);
}

#[test]
fn fixture_invalid_envelopes_fail_closed_with_the_named_error() {
    let vector = vector();
    let keyring = fixture_keyring(&vector);
    let fallback = expected_from(&vector["valid"][0]);
    for case in vector["invalid"].as_array().unwrap() {
        let envelope = b64u(&case["envelope"]);
        let expected = peek_binding(&envelope).unwrap_or_else(|_| fallback.clone());
        let error = keyring.open(&envelope, &expected).unwrap_err();
        assert_eq!(
            format!("{error:?}"),
            text(&case["error"]),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn an_oversized_envelope_is_refused_before_it_is_read() {
    let keyring = fixture_keyring(&vector());
    let envelope = vec![ENVELOPE_VERSION; MAX_ENVELOPE_BYTES + 1];
    let expected = header("d", 2, 7);
    assert_eq!(keyring.open(&envelope, &expected), Err(OpenError::TooLarge));
    assert_eq!(peek_binding(&envelope), Err(OpenError::TooLarge));
}

#[test]
fn an_envelope_for_another_device_is_wrong_device() {
    let vector = vector();
    let case = &vector["valid"][0];
    let envelope = b64u(&case["envelope"]);
    let mut stored = fixture_keyring(&vector).to_stored();
    stored.device_id = "dev-other".into();
    let keyring = RecipientKeyring::from_stored(stored).unwrap();
    assert_eq!(
        keyring.open(&envelope, &expected_from(case)),
        Err(OpenError::WrongDevice)
    );
}

#[test]
fn any_field_differing_from_the_delivered_binding_is_a_mismatch() {
    let vector = vector();
    let keyring = fixture_keyring(&vector);
    let case = &vector["valid"][0];
    let envelope = b64u(&case["envelope"]);
    let changes: [fn(&mut EnvelopeHeader); 6] = [
        |h| h.hook_id.push('x'),
        |h| h.delivery_id.push('x'),
        |h| h.handler_revision.push('x'),
        |h| h.device_epoch += 1,
        |h| h.key_version += 1,
        |h| h.received_at_ms += 1,
    ];
    for change in changes {
        let mut expected = expected_from(case);
        change(&mut expected);
        assert_eq!(
            keyring.open(&envelope, &expected),
            Err(OpenError::BindingMismatch)
        );
    }
}

#[test]
fn a_header_count_over_the_limit_is_disallowed() {
    let mut keyring = RecipientKeyring::new("dev-1");
    let registration = keyring.generate_next(2, 10).unwrap();
    let mut plaintext = vec![0u8, (MAX_HEADERS + 1) as u8];
    for name in SIGNATURE_HEADER_ALLOWLIST
        .iter()
        .chain(["content-type"].iter())
    {
        plaintext.push(name.len() as u8);
        plaintext.extend_from_slice(name.as_bytes());
        plaintext.extend_from_slice(&1u32.to_be_bytes());
        plaintext.push(b'v');
    }
    let expected = header("d-many", 2, registration.key_version);
    let envelope = seal(&public_key(&registration), &expected, &plaintext);
    assert_eq!(
        keyring.open(&envelope, &expected),
        Err(OpenError::DisallowedHeader)
    );
}

#[test]
fn a_body_over_the_limit_is_too_large() {
    let mut keyring = RecipientKeyring::new("dev-1");
    let registration = keyring.generate_next(2, 10).unwrap();
    let expected = header("d-big", 2, registration.key_version);
    let plaintext = body_only(&vec![b'b'; MAX_BODY_BYTES + 1]);
    let envelope = seal(&public_key(&registration), &expected, &plaintext);
    assert_eq!(keyring.open(&envelope, &expected), Err(OpenError::TooLarge));
    let fits = body_only(&vec![b'b'; MAX_BODY_BYTES]);
    let envelope = seal(&public_key(&registration), &expected, &fits);
    assert_eq!(
        keyring.open(&envelope, &expected).unwrap().body.len(),
        MAX_BODY_BYTES
    );
}

#[test]
fn a_key_from_another_pairing_epoch_does_not_open() {
    let mut keyring = RecipientKeyring::new("dev-1");
    let registration = keyring.generate_next(2, 10).unwrap();
    let expected = header("d-epoch", 3, registration.key_version);
    let envelope = seal(&public_key(&registration), &expected, &body_only(b"{}"));
    assert_eq!(
        keyring.open(&envelope, &expected),
        Err(OpenError::UnknownKey)
    );
}

#[test]
fn generated_keys_open_what_their_registration_public_key_seals() {
    let mut keyring = RecipientKeyring::new("dev-1");
    let registration = keyring.generate_next(2, 10).unwrap();
    assert_eq!(registration.key_version, 1);
    assert_eq!(registration.device_id, "dev-1");
    assert_eq!(registration.device_epoch, 2);
    assert_eq!(public_key(&registration).len(), 32);
    let expected = header("d-1", 2, 1);
    let envelope = seal(
        &public_key(&registration),
        &expected,
        &body_only(b"exact\0bytes"),
    );
    let opened = keyring.open(&envelope, &expected).unwrap();
    assert_eq!(opened.body, b"exact\0bytes");
    assert!(opened.signature_headers.is_empty());
}

#[test]
fn revocation_is_immediate_and_never_reuses_the_version() {
    let mut keyring = RecipientKeyring::new("dev-1");
    let registration = keyring.generate_next(2, 10).unwrap();
    keyring.confirm_published(1, 11).unwrap();
    let expected = header("d-1", 2, 1);
    let envelope = seal(&public_key(&registration), &expected, &body_only(b"{}"));
    assert!(keyring.revoke(1));
    assert!(!keyring.revoke(1));
    assert_eq!(
        keyring.open(&envelope, &expected),
        Err(OpenError::UnknownKey)
    );
    assert_eq!(keyring.generate_next(2, 12).unwrap().key_version, 2);
}

#[test]
fn publishing_a_key_retires_older_ones_which_keep_opening_until_pruned() {
    let mut keyring = RecipientKeyring::new("dev-1");
    let first = keyring.generate_next(2, 0).unwrap();
    keyring.confirm_published(1, 0).unwrap();
    let old = header("d-old", 2, 1);
    let envelope = seal(&public_key(&first), &old, &body_only(b"{}"));
    keyring.generate_next(2, DAY_MS).unwrap();
    keyring.confirm_published(2, DAY_MS).unwrap();
    let none = BTreeSet::new();

    let last_kept = DAY_MS + RETIRED_KEY_RETENTION_MS - 1;
    assert!(keyring.prune(last_kept, &none).is_empty());
    assert!(keyring.open(&envelope, &old).is_ok());

    assert_eq!(keyring.prune(last_kept + 1, &none), vec![1]);
    assert_eq!(keyring.open(&envelope, &old), Err(OpenError::UnknownKey));
    assert!(
        keyring.prune(u64::MAX, &none).is_empty(),
        "current key stays"
    );
}

#[test]
fn retention_is_seven_days_and_an_hour() {
    assert_eq!(RETIRED_KEY_RETENTION_MS, 7 * DAY_MS + 60 * 60 * 1000);
}

#[test]
fn a_local_backlog_keeps_a_retired_key_until_its_last_receipt_releases_it() {
    let mut keyring = RecipientKeyring::new("dev-1");
    let first = keyring.generate_next(2, 0).unwrap();
    keyring.confirm_published(1, 0).unwrap();
    let a = header("d-backlog-a", 2, 1);
    let b = header("d-backlog-b", 2, 1);
    let sealed_a = seal(&public_key(&first), &a, &body_only(b"a"));
    let sealed_b = seal(&public_key(&first), &b, &body_only(b"b"));
    keyring.generate_next(2, 0).unwrap();
    keyring.confirm_published(2, 0).unwrap();
    let past_retention = 30 * DAY_MS;

    let both_pending = BTreeSet::from([1]);
    assert!(keyring.prune(past_retention, &both_pending).is_empty());
    assert_eq!(keyring.open(&sealed_a, &a).unwrap().body, b"a");

    let b_pending = BTreeSet::from([1]);
    assert!(keyring.prune(past_retention + 1, &b_pending).is_empty());
    assert_eq!(keyring.open(&sealed_b, &b).unwrap().body, b"b");

    assert_eq!(keyring.prune(past_retention + 2, &BTreeSet::new()), vec![1]);
    assert_eq!(keyring.open(&sealed_b, &b), Err(OpenError::UnknownKey));
}

#[test]
fn revocation_wins_over_a_backlog_that_still_needs_the_key() {
    let mut keyring = RecipientKeyring::new("dev-1");
    let first = keyring.generate_next(2, 0).unwrap();
    let pending = header("d-pending", 2, 1);
    let envelope = seal(&public_key(&first), &pending, &body_only(b"{}"));
    assert!(keyring.revoke(1));
    assert!(keyring.prune(0, &BTreeSet::from([1])).is_empty());
    assert_eq!(
        keyring.open(&envelope, &pending),
        Err(OpenError::UnknownKey)
    );
}

#[test]
fn confirming_an_unknown_version_is_refused() {
    let mut keyring = RecipientKeyring::new("dev-1");
    assert_eq!(
        keyring.confirm_published(1, 0),
        Err(KeyringError::UnknownVersion)
    );
}

#[test]
fn the_stored_form_round_trips_and_keeps_the_version_high_water_mark() {
    let mut keyring = RecipientKeyring::new("dev-1");
    let first = keyring.generate_next(2, 5).unwrap();
    keyring.confirm_published(1, 6).unwrap();
    keyring.generate_next(2, 7).unwrap();
    keyring.revoke(2);
    let json = serde_json::to_string(&keyring.to_stored()).unwrap();
    let restored = RecipientKeyring::from_stored(serde_json::from_str(&json).unwrap()).unwrap();

    let expected = header("d-stored", 2, 1);
    let envelope = seal(&public_key(&first), &expected, &body_only(b"kept"));
    assert_eq!(restored.open(&envelope, &expected).unwrap().body, b"kept");
    let mut restored = restored;
    assert_eq!(restored.generate_next(2, 8).unwrap().key_version, 3);
}

#[test]
fn a_damaged_stored_key_is_refused() {
    let mut stored = fixture_keyring(&vector()).to_stored();
    stored.keys[0].private_key = URL_SAFE_NO_PAD.encode([1u8; 31]);
    assert!(RecipientKeyring::from_stored(stored).is_err());

    let mut stored = fixture_keyring(&vector()).to_stored();
    stored.next_version = stored.keys[0].version;
    assert!(RecipientKeyring::from_stored(stored).is_err());
}

#[test]
fn the_fixture_registration_challenge_and_signature_reproduce() {
    let vector = vector();
    let fixture = &vector["registration"];
    let registration = RecipientKeyRegistration {
        device_id: text(&fixture["device_id"]),
        device_epoch: fixture["device_epoch"].as_u64().unwrap(),
        key_version: fixture["key_version"].as_u64().unwrap(),
        public_key_b64url: text(&fixture["public_key"]),
        created_at_ms: fixture["created_at_ms"].as_u64().unwrap(),
    };
    assert_eq!(registration.challenge(), text(&fixture["challenge"]));
    let signature = registration
        .sign(&text(&fixture["identity_private_key"]))
        .unwrap();
    assert_eq!(signature, text(&fixture["signature"]));
}

#[test]
fn a_generated_registration_is_signed_by_the_device_identity() {
    let identity = crate::transport::generate_identity_keypair();
    let mut keyring = RecipientKeyring::new("dev-1");
    let registration = keyring.generate_next(4, 1_797_133_700_000).unwrap();
    let challenge = registration.challenge();
    assert_eq!(
        challenge,
        format!(
            "webhook-recipient-key.v1.dev-1.4.1.{}.1797133700000",
            registration.public_key_b64url
        )
    );
    let signature = registration.sign(&identity.private_key_b64).unwrap();
    crate::transport::verify_message_b64(
        &identity.public_key_b64,
        challenge.as_bytes(),
        &signature,
    )
    .unwrap();
}

#[test]
fn a_keyring_refuses_a_malformed_device_id() {
    assert!(RecipientKeyring::from_stored(StoredRecipientKeyring {
        device_id: "dev 1".into(),
        next_version: 1,
        keys: vec![],
    })
    .is_err());
}

#[test]
fn errors_carry_no_content() {
    let all = [
        OpenError::UnsupportedVersion,
        OpenError::Malformed,
        OpenError::WrongDevice,
        OpenError::BindingMismatch,
        OpenError::UnknownKey,
        OpenError::Decrypt,
        OpenError::DisallowedHeader,
        OpenError::TooLarge,
    ];
    for error in all {
        assert!(!error.to_string().is_empty());
        assert_eq!(std::mem::size_of_val(&error), 1);
    }
}
