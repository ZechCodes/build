use super::*;
use base64::Engine;
use serde_json::Value;

const FIXTURE: &str = include_str!("../../../../planning/v2/fixtures/hosted-tunnel-claim.json");

#[test]
fn rtc_permission_header_distinguishes_legacy_and_rejects_ambiguity() {
    let mut headers = HeaderMap::new();
    assert_eq!(rtc_permission_header(&headers), Ok(None));
    headers.insert("x-build-rtc-allowed", "false".parse().unwrap());
    assert_eq!(rtc_permission_header(&headers), Ok(Some(false)));
    headers.append("x-build-rtc-allowed", "true".parse().unwrap());
    assert_eq!(rtc_permission_header(&headers), Err(ClaimFailure::Refused));
    headers.insert("x-build-rtc-allowed", "true".parse().unwrap());
    assert_eq!(rtc_permission_header(&headers), Ok(Some(true)));
    headers.insert("x-build-rtc-allowed", "unknown".parse().unwrap());
    assert_eq!(rtc_permission_header(&headers), Err(ClaimFailure::Refused));
}

#[test]
fn independent_rtc_requires_two_unambiguous_headers() {
    use RtcGrant::*;
    let mut headers = HeaderMap::new();
    assert_eq!(rtc_grant(&headers), Ok(None));
    headers.insert("x-build-rtc-allowed", "true".parse().unwrap());
    assert_eq!(rtc_grant(&headers), Ok(Some(Bootstrap)));
    headers.insert("x-build-rtc-independent", "true".parse().unwrap());
    assert_eq!(rtc_grant(&headers), Ok(Some(Independent)));
    headers.insert("x-build-rtc-allowed", "false".parse().unwrap());
    assert_eq!(rtc_grant(&headers), Ok(Some(Denied)));
    headers.remove("x-build-rtc-allowed");
    assert_eq!(rtc_grant(&headers), Ok(Some(Denied)));
    headers.insert("x-build-rtc-allowed", "true".parse().unwrap());
    headers.append("x-build-rtc-independent", "true".parse().unwrap());
    assert_eq!(rtc_grant(&headers), Ok(Some(Denied)));
    headers.insert("x-build-rtc-independent", "unknown".parse().unwrap());
    assert_eq!(rtc_grant(&headers), Ok(Some(Denied)));
}

#[test]
fn hosted_claim_proofs_match_issuer_fixture() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let mut identity = crate::identity::generate("hosted test");
    identity.device_id = fixture["device_id"].as_str().unwrap().into();
    identity.identity_private_key_b64 =
        base64::engine::general_purpose::STANDARD.encode((0u8..32).collect::<Vec<_>>());
    identity.identity_public_key_b64 = fixture["public_key_b64"].as_str().unwrap().into();
    let issuer = fixture["issuer"].as_str().unwrap();
    identity.approved_by = Some(issuer.into());
    identity.approved = true;
    let signer = PairedDeviceProof::new(&identity, issuer).unwrap();
    let key = jsonwebtoken::DecodingKey::from_ed_der(
        &base64::engine::general_purpose::STANDARD
            .decode(&identity.identity_public_key_b64)
            .unwrap(),
    );

    for case in fixture["cases"].as_array().unwrap() {
        let expected = &case["proof_claims"];
        let report = Report {
            mode: serde_json::from_value(expected["mode"].clone()).unwrap(),
            hosted_capable: expected["hosted_capable"].as_bool().unwrap(),
        };
        let challenge: Challenge =
            serde_json::from_value(case["challenge_response"]["body"].clone()).unwrap();
        let first = sign_challenge(&signer, report, expected["iat"].as_u64().unwrap() - 1).unwrap();
        let claim = sign_claim(
            &signer,
            report,
            &challenge,
            expected["iat"].as_u64().unwrap(),
        )
        .unwrap();
        let now = expected["iat"].as_u64().unwrap();
        assert_ne!(first, sign_challenge(&signer, report, now - 1).unwrap());
        assert_ne!(claim, sign_claim(&signer, report, &challenge, now).unwrap());
        assert_proof(
            &key,
            &first,
            CHALLENGE_TYPE,
            &case["challenge_proof_claims"],
        );
        // The released challenge stays byte-compatible across issuer versions.
        // Advertise independent RTC only inside the one-use signed claim.
        let mut upgraded = expected.clone();
        upgraded["independent_rtc"] = json!(true);
        assert_proof(&key, &claim, CLAIM_TYPE, &upgraded);
        let reply: Reply = serde_json::from_value(case["response"]["body"].clone()).unwrap();
        reply
            .validate(
                report,
                challenge
                    .validate(expected["iat"].as_u64().unwrap())
                    .unwrap(),
            )
            .unwrap();
    }
}

fn assert_proof(key: &jsonwebtoken::DecodingKey, proof: &str, typ: &str, expected: &Value) {
    let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::EdDSA);
    validation.validate_exp = false;
    validation.set_audience(&[expected["aud"].as_str().unwrap()]);
    let result = jsonwebtoken::decode::<Value>(proof, key, &validation).unwrap();
    assert_eq!(result.header.typ.as_deref(), Some(typ));
    let mut claims = result.claims;
    let key = claims.as_object_mut().unwrap().remove("jti").unwrap();
    assert_ne!(key, expected["jti"]);
    let mut expected = expected.clone();
    expected.as_object_mut().unwrap().remove("jti");
    assert_eq!(claims, expected);
}

#[test]
fn hosted_claim_rejects_cross_generation_and_unexpected_assignments() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let case = &fixture["cases"][2];
    let read = || serde_json::from_value::<Reply>(case["response"]["body"].clone()).unwrap();
    let report = Report {
        mode: OriginMode::Hosted,
        hosted_capable: true,
    };
    assert!(read().validate(report, Some(1)).is_err());
    assert!(read()
        .validate(
            Report {
                hosted_capable: false,
                ..report
            },
            Some(2251799813685265)
        )
        .is_err());
    assert!(read()
        .validate(
            Report {
                mode: OriginMode::Personal,
                ..report
            },
            Some(2251799813685265)
        )
        .is_err());
}

#[test]
fn hosted_claim_accepts_only_supported_host_prefixes() {
    let label = "0123456789abcdef".repeat(2);
    for prefix in ["b", "bd"] {
        assert!(valid_hostname(&format!("{prefix}-{label}.example.test")));
    }
    for prefix in ["", "B", "bD", "b-dev", "bb", "bda", "d"] {
        assert!(!valid_hostname(&format!("{prefix}-{label}.example.test")));
    }
    for invalid in [
        format!("bd-{}.example.test", &label[..31]),
        format!("bd-{}.example.test", label.to_uppercase()),
        format!("bd-{label}.example.test:8443"),
        format!("bd-{label}.example.test."),
    ] {
        assert!(!valid_hostname(&invalid), "{invalid}");
    }
}
