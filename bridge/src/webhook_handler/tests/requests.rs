//! Request validation: what may reach a script, and what is refused first.

use super::*;

#[test]
fn delivery_ids_are_stable_tokens_only() {
    assert!(DeliveryId::new("dlv_01-AB").is_ok());
    assert!(DeliveryId::new(&"a".repeat(128)).is_ok());
    for refused in ["", "a b", "../x", "$(id)", "a;b", "dlv\n", "é"] {
        assert_eq!(
            DeliveryId::new(refused).unwrap_err(),
            RequestError::InvalidDeliveryId,
            "{refused:?}"
        );
    }
    assert!(DeliveryId::new(&"a".repeat(129)).is_err());
}

#[test]
fn signature_names_are_allowlisted_case_insensitively() {
    let metadata = SignatureMetadata::new("X-Hub-Signature-256", b"sha256=ab").unwrap();
    assert_eq!(metadata.name(), "x-hub-signature-256");
    assert_eq!(metadata.value(), "sha256=ab");
    for name in SIGNATURE_HEADERS {
        assert!(SignatureMetadata::new(name, b"v").is_ok(), "{name}");
    }
    for refused in [
        "authorization",
        "Authorization",
        "cookie",
        "set-cookie",
        "x-gitlab-token",
        "x-build-token",
        "proxy-authorization",
        "",
    ] {
        assert_eq!(
            SignatureMetadata::new(refused, b"v").unwrap_err(),
            RequestError::UnknownSignatureHeader,
            "{refused:?}"
        );
    }
}

#[test]
fn signature_header_allowlist_matches_the_envelope_minus_credentials() {
    let mut names = SIGNATURE_HEADERS.to_vec();
    names.sort_unstable();
    let mut expected = vec![
        "content-type",
        "x-hub-signature-256",
        "x-hub-signature",
        "x-github-event",
        "x-github-delivery",
        "x-github-hook-id",
        "x-gitlab-event",
        "x-gitlab-event-uuid",
        "stripe-signature",
        "x-slack-signature",
        "x-slack-request-timestamp",
        "webhook-id",
        "webhook-timestamp",
        "webhook-signature",
        "svix-id",
        "svix-timestamp",
        "svix-signature",
    ];
    expected.sort_unstable();
    assert_eq!(names, expected);
}

#[test]
fn signature_values_are_bounded_printable_ascii() {
    assert!(SignatureMetadata::new("webhook-id", &[b'a'; 1024]).is_ok());
    assert!(SignatureMetadata::new("webhook-id", b" ~'\"$();`|&<>").is_ok());
    for refused in [
        &b""[..],
        &[b'a'; 1025][..],
        b"a\nb",
        b"a\rb",
        b"a\0b",
        b"a\x7fb",
        b"a\tb",
        "é".as_bytes(),
    ] {
        assert_eq!(
            SignatureMetadata::new("webhook-id", refused).unwrap_err(),
            RequestError::InvalidSignatureValue,
            "{refused:?}"
        );
    }
}

fn header(name: &str) -> SignatureMetadata {
    SignatureMetadata::new(name, b"v").unwrap()
}

fn request_with(signatures: Vec<SignatureMetadata>) -> Result<WebhookRequest, RequestError> {
    WebhookRequest::new(
        DeliveryId::new("dlv").unwrap(),
        Vec::new(),
        received_at(),
        signatures,
    )
}

#[test]
fn requests_refuse_duplicate_names_case_insensitively() {
    let duplicate = vec![header("Webhook-Id"), header("webhook-id")];
    assert_eq!(
        request_with(duplicate).unwrap_err(),
        RequestError::DuplicateSignatureHeader
    );
}

#[test]
fn requests_carry_at_most_sixteen_headers() {
    let sixteen: Vec<_> = SIGNATURE_HEADERS[..16].iter().map(|n| header(n)).collect();
    assert_eq!(request_with(sixteen).unwrap().signatures().len(), 16);
    let seventeen: Vec<_> = SIGNATURE_HEADERS[..17].iter().map(|n| header(n)).collect();
    assert_eq!(
        request_with(seventeen).unwrap_err(),
        RequestError::TooManySignatureHeaders
    );
}

#[test]
fn request_bodies_are_at_most_one_mebibyte() {
    let at_limit = vec![0u8; MAX_BODY_BYTES];
    assert_eq!(MAX_BODY_BYTES, 1024 * 1024);
    let delivery = || DeliveryId::new("dlv").unwrap();
    assert!(WebhookRequest::new(delivery(), at_limit, received_at(), Vec::new()).is_ok());
    let over = vec![0u8; MAX_BODY_BYTES + 1];
    assert_eq!(
        WebhookRequest::new(delivery(), over, received_at(), Vec::new()).unwrap_err(),
        RequestError::BodyTooLarge
    );
}

#[test]
fn request_debug_and_errors_never_show_payloads() {
    let request = WebhookRequest::new(
        DeliveryId::new("dlv").unwrap(),
        b"BODY-SECRET".to_vec(),
        received_at(),
        vec![SignatureMetadata::new("stripe-signature", b"SIG-SECRET").unwrap()],
    )
    .unwrap();
    let shown = format!("{request:?}");
    assert!(!shown.contains("BODY-SECRET"), "{shown}");
    assert!(!shown.contains("SIG-SECRET"), "{shown}");
    let refused = SignatureMetadata::new("webhook-id", b"VALUE-SECRET\n").unwrap_err();
    assert!(!format!("{refused} {refused:?}").contains("VALUE-SECRET"));
}
