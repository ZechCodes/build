use super::*;
use crate::execution::session::Opening;

#[test]
fn nonce_belongs_to_one_live_opening_and_cannot_be_used_twice() {
    let mut approvals = Approvals::default();
    let opening = Opening::testing();
    let nonce = approvals.issue(&opening).unwrap();
    assert!(approvals.spend(&Opening::testing(), &nonce).is_err());
    assert!(Approvals::default().spend(&opening, &nonce).is_err());
    assert!(approvals.spend(&opening, &nonce).is_ok());
    assert!(approvals.spend(&opening, &nonce).is_err());
}

#[test]
fn proof_covers_the_exact_request_and_reply_key() {
    let keys = crate::transport::generate_identity_keypair();
    let key = keys.public_key_b64.trim_end_matches('=');
    let reply = B64.encode([14; 32]);
    let data = json!(["build.connection-setup.v1","device","generation","nonce",key,reply,{"action":"disable","revision":9}]);
    let raw = serde_json::to_vec(&data).unwrap();
    let signature = crate::transport::sign_message_b64(&keys.private_key_b64, &raw).unwrap();
    let verify = |v: &Value, nonce: &str| {
        verified(
            &serde_json::to_vec(v).unwrap(),
            signature.trim_end_matches('='),
            "device",
            nonce,
        )
    };
    assert!(verify(&data, "nonce").is_ok());
    assert!(verify(&data, "other").is_err());
    for (index, value) in [
        (0, json!("wrong audience")),
        (5, json!(B64.encode([13; 32]))),
        (6, json!({"action":"disable","revision":10})),
    ] {
        let mut changed = data.clone();
        changed[index] = value;
        assert!(verify(&changed, "nonce").is_err());
    }
}

#[test]
fn an_expired_or_abandoned_challenge_cannot_authorize_a_new_opening() {
    let mut approvals = Approvals::default();
    let opening = Opening::testing();
    let nonce = approvals.issue(&opening).unwrap();
    approvals.0.get_mut(&nonce).unwrap().1 -= Duration::from_secs(31);
    assert!(approvals.spend(&opening, &nonce).is_err());
    for _ in 1..16 {
        approvals.issue(&opening).unwrap();
    }
    assert!(approvals.issue(&opening).is_err());
}

fn test_profile(problem: &str) -> (tempfile::TempDir, Value) {
    use crate::http::connections::cli;
    use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair};
    use std::{fs, os::unix::fs::PermissionsExt};

    let root = crate::test_support::private_tempdir();
    let mut ca = CertificateParams::default();
    ca.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    let ca_key = KeyPair::generate().unwrap();
    let ca = ca.self_signed(&ca_key).unwrap();
    let key = KeyPair::generate().unwrap();
    let mut leaf = CertificateParams::new(vec!["desk.example".into()]).unwrap();
    match problem {
        "certificate_expired" => leaf.not_after = rcgen::date_time_ymd(2001, 1, 1),
        "future" => leaf.not_before = rcgen::date_time_ymd(2999, 1, 1),
        _ => {}
    }
    let leaf = leaf.signed_by(&key, &ca, &ca_key).unwrap();
    let mut args = [
        "profile",
        "add",
        "--label",
        "Desk",
        "--bind",
        "127.0.0.1:9443",
    ]
    .map(String::from)
    .to_vec();
    for (flag, pem) in [
        ("--key", key.serialize_pem()),
        ("--cert", leaf.pem()),
        ("--ca", ca.pem()),
    ] {
        if flag == "--ca" && problem == "certificate_untrusted" {
            continue;
        }
        let path = root.path().join(flag);
        fs::write(&path, pem).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        args.extend([flag.into(), path.to_str().unwrap().into()]);
    }
    cli::run(root.path(), &args).unwrap();
    if problem == "missing" {
        fs::remove_file(root.path().join("--cert")).unwrap();
    }
    let list = owner::apply(root.path(), json!({"action":"list"})).unwrap();
    let origin = if problem == "certificate_name" {
        "https://other.example"
    } else {
        "https://desk.example"
    };
    let request = json!({"action":"test","revision":list["revision"],"origin":origin,"profile_id":list["profiles"][0]["id"]});
    (root, request)
}

#[tokio::test]
async fn certificate_reasons_require_explicit_support_and_only_describe_local_profiles() {
    for problem in [
        "certificate_name",
        "certificate_expired",
        "certificate_untrusted",
        "future",
        "missing",
    ] {
        let (root, mut request) = test_profile(problem);
        let run = |request| apply(root.path().into(), Opening::testing(), request);
        assert!(run(request.clone()).await.is_err());
        for flag in [json!("true"), json!(1), json!(false), Value::Null] {
            request["certificate_reasons"] = flag;
            assert!(run(request.clone()).await.is_err());
        }
        request["certificate_reasons"] = json!(true);
        let result = run(request).await;
        if problem.starts_with("certificate_") {
            assert_eq!(result.unwrap(), json!({"reason":problem}));
        } else {
            assert!(result.is_err());
        }
        let list = owner::apply(root.path(), json!({"action":"list"})).unwrap();
        assert_eq!(list["certificate_reasons"], json!(true));
        assert_eq!(list["addresses"], json!([]));
    }
}
