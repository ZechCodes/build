use serde_json::json;

use super::*;
use crate::rtc::voice::wire::VoiceWire;
use crate::transport;

const EPOCH: &str = "epoch-1";
const ATTEMPT: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

struct Offered {
    admission: Admission,
    codec: VoiceCodec,
    proof: Value,
    at: Instant,
}

/// An admission that has issued its challenge, and the proof that answers it.
fn offered() -> Offered {
    let codec = VoiceCodec::for_test("s-1", &transport::generate_session_key(), "device-1");
    let mut admission = Admission::new(EPOCH);
    let at = Instant::now();
    let begin = json!({"domain": "voice_begin_v1", "attempt": ATTEMPT});
    assert!(matches!(
        admission.step(message(begin), &codec, at, None),
        Step::Challenge
    ));
    let mut proof = serde_json::to_value(admission.challenge().unwrap()).unwrap();
    assert_eq!(proof["domain"], "voice_challenge_v1");
    proof["domain"] = json!("voice_proof_v1");
    proof["role"] = json!("voice");
    proof["device_id"] = json!("device-1");
    proof["session_id"] = json!("s-1");
    Offered {
        admission,
        codec,
        proof,
        at,
    }
}

fn message(value: Value) -> ClientMessage {
    serde_json::from_value(value).unwrap()
}

impl Offered {
    fn prove(&mut self, proof: Value, after: Duration) -> Step {
        self.admission
            .step(message(proof), &self.codec, self.at + after, None)
    }
}

#[tokio::test]
async fn a_challenge_answered_in_time_admits_one_attempt_once() {
    let mut offered = offered();
    let proof = offered.proof.clone();
    let Step::Admit(admitted) = offered.prove(proof.clone(), Duration::from_secs(4)) else {
        panic!("the proof fits");
    };
    assert_eq!(admitted.attempt, ATTEMPT);
    assert!(!admitted.local_debug);
    assert!(matches!(
        offered.prove(proof, Duration::from_secs(4)),
        Step::Refuse { attempt } if attempt == ATTEMPT
    ));
}

#[tokio::test]
async fn local_debug_requires_a_bound_opt_in_on_this_proof() {
    let binding = "3c3c94b7-0169-4adf-bf97-2bfb9e42b8f8";
    for (fields, expected) in [
        (json!({"local_debug": true}), None),
        (
            json!({"service_id": "desk", "binding": binding, "local_debug": null}),
            None,
        ),
        (
            json!({"service_id": "desk", "binding": binding, "local_debug": false}),
            None,
        ),
        (
            json!({"service_id": "desk", "binding": binding, "local_debug": "true"}),
            None,
        ),
        (
            json!({"service_id": "desk", "binding": binding}),
            Some(false),
        ),
        (
            json!({"service_id": "desk", "binding": binding, "local_debug": true}),
            Some(true),
        ),
    ] {
        let mut offered = offered();
        let mut proof = offered.proof.clone();
        proof
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let admitted = match offered.prove(proof.clone(), Duration::ZERO) {
            Step::Admit(admitted) => Some(admitted.local_debug),
            Step::Refuse { .. } => None,
            _ => panic!("expected a decision"),
        };
        assert_eq!(admitted, expected);
        assert!(matches!(
            offered.prove(proof, Duration::ZERO),
            Step::Refuse { .. }
        ));
    }
}

#[tokio::test]
async fn a_late_proof_is_refused() {
    let mut offered = offered();
    let proof = offered.proof.clone();
    assert!(matches!(
        offered.prove(proof, PROOF_LIFETIME),
        Step::Refuse { .. }
    ));
}

#[tokio::test]
async fn a_proof_for_anything_else_is_refused_and_spends_the_challenge() {
    for field in [
        "role",
        "device_id",
        "session_id",
        "bridge_epoch",
        "attempt",
        "challenge",
        "peer",
    ] {
        let mut offered = offered();
        let mut wrong = offered.proof.clone();
        wrong[field] = json!("another");
        assert!(
            matches!(offered.prove(wrong, Duration::ZERO), Step::Refuse { .. }),
            "{field}"
        );
        let proof = offered.proof.clone();
        assert!(
            matches!(offered.prove(proof, Duration::ZERO), Step::Refuse { .. }),
            "{field}: the challenge was already spent"
        );
    }
}

#[tokio::test]
async fn a_proof_made_on_another_peer_or_for_an_older_challenge_is_refused() {
    let elsewhere = offered().proof;
    let mut offered = offered();
    assert!(matches!(
        offered.prove(elsewhere, Duration::ZERO),
        Step::Refuse { .. }
    ));

    let begin = json!({"domain": "voice_begin_v1", "attempt": ATTEMPT});
    offered.prove(begin, Duration::ZERO);
    let older = offered.proof.clone();
    assert!(matches!(
        offered.prove(older, Duration::ZERO),
        Step::Refuse { .. }
    ));
}

#[tokio::test]
async fn a_tool_list_past_its_cap_is_refused() {
    let mut offered = offered();
    let mut proof = offered.proof.clone();
    proof["tools"] = json!(["x".repeat(TOOL_REQUEST_BYTES)]);
    assert!(matches!(
        offered.prove(proof, Duration::ZERO),
        Step::Refuse { .. }
    ));
}

#[tokio::test]
async fn a_partial_or_null_selection_is_refused_and_spends_the_challenge() {
    let binding = "3c3c94b7-0169-4adf-bf97-2bfb9e42b8f8";
    for fields in [
        json!({"service_id": "desk"}),
        json!({"binding": binding}),
        json!({"service_id": null, "binding": null}),
        json!({"service_id": "desk", "binding": null}),
        json!({"service_id": "desk", "binding": binding.to_uppercase()}),
    ] {
        let mut offered = offered();
        let mut proof = offered.proof.clone();
        proof
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        assert!(matches!(
            offered.prove(proof, Duration::ZERO),
            Step::Refuse { .. }
        ));
        let proof = offered.proof.clone();
        assert!(matches!(
            offered.prove(proof, Duration::ZERO),
            Step::Refuse { .. }
        ));
    }
}

#[tokio::test]
async fn traffic_of_an_ended_session_is_ignored_and_a_bad_attempt_is_not() {
    let mut offered = offered();
    for late in [
        json!({"domain": "voice_frame_v1", "attempt": ATTEMPT, "frame": "{}"}),
        json!({"domain": "voice_pong_v1", "attempt": ATTEMPT}),
        json!({"domain": "voice_end_v1", "attempt": ATTEMPT}),
    ] {
        assert!(matches!(offered.prove(late, Duration::ZERO), Step::Nothing));
    }
    assert!(offered.admission.challenge().is_none(), "end withdraws it");
    let begin = json!({"domain": "voice_begin_v1", "attempt": "short"});
    assert!(matches!(
        offered.prove(begin, Duration::ZERO),
        Step::Malformed
    ));
}

#[test]
fn unknown_fields_and_domains_do_not_read() {
    let key = transport::generate_session_key();
    let codec = VoiceCodec::for_test("s-1", &key, "device-1");
    let reads = |payload| {
        let envelope = crate::carrier::testing::client_request(&key, "s-1", "data", payload);
        VoiceWire::default()
            .read(&codec, &serde_json::to_string(&envelope).unwrap())
            .is_some()
    };
    assert!(reads(
        json!({"domain": "voice_begin_v1", "attempt": ATTEMPT})
    ));
    assert!(!reads(
        json!({"domain": "voice_begin_v1", "attempt": ATTEMPT, "extra": 1})
    ));
    assert!(!reads(json!({"domain": "rtc.offer", "attempt": ATTEMPT})));
}
