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
