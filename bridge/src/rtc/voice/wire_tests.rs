use serde_json::{json, Value};

use super::*;
use crate::carrier::testing::client_request;
use crate::rtc::binding::{fresh_token, CLEAR_PROTOCOL};
use crate::transport;

const ATTEMPT: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

/// The bridge's wire for one voice channel, with the client's half of it.
struct Ends {
    key: String,
    codec: VoiceCodec,
    wire: VoiceWire,
    challenge: String,
}

impl Ends {
    fn new() -> Self {
        let key = transport::generate_session_key();
        Self {
            codec: VoiceCodec::for_test("s-1", &key, "device-1"),
            key,
            wire: VoiceWire::default(),
            challenge: fresh_token(),
        }
    }

    /// Ends whose client has just sent a proof asking for plain frames.
    fn proven() -> Self {
        let ends = Self::new();
        assert!(ends.hears_sealed(ends.proof(Some(CLEAR_PROTOCOL))));
        ends
    }

    fn proof(&self, payload_protocol: Option<&str>) -> Value {
        let mut proof = json!({
            "domain": "voice_proof_v1", "role": "voice", "device_id": "device-1",
            "session_id": "s-1", "bridge_epoch": "epoch", "attempt": ATTEMPT,
            "challenge": self.challenge, "peer": "peer",
        });
        if let Some(name) = payload_protocol {
            proof["payload_protocol"] = json!(name);
        }
        proof
    }

    fn hears(&self, text: &str) -> bool {
        self.wire.read(&self.codec, text).is_some()
    }

    fn hears_sealed(&self, payload: Value) -> bool {
        let envelope = client_request(&self.key, "s-1", "data", payload);
        self.hears(&serde_json::to_string(&envelope).unwrap())
    }

    fn says(&self, message: &ServerMessage<'_>) -> Value {
        serde_json::from_str(&self.wire.write(&self.codec, message).unwrap()).unwrap()
    }

    fn accepts(&self) -> Value {
        self.says(&ServerMessage::Accepted {
            attempt: ATTEMPT,
            payload_protocol: ClearPayloads::DtlsJson,
        })
    }

    fn opened(&self, sealed: Value) -> Value {
        let envelope = serde_json::from_value(sealed).expect("a sealed envelope");
        transport::decrypt_envelope(&self.key, &envelope)
            .unwrap()
            .payload
    }
}

fn plain(challenge: &str, seq: u64, payload: Value) -> String {
    json!({
        "protocol": CLEAR_PROTOCOL, "binding_id": challenge, "seq": seq,
        "frame_type": "data", "payload": payload,
    })
    .to_string()
}

fn pong() -> Value {
    json!({"domain": "voice_pong_v1", "attempt": ATTEMPT})
}

fn end() -> Value {
    json!({"domain": "voice_end_v1", "attempt": ATTEMPT})
}

const PING: ServerMessage<'static> = ServerMessage::Ping { attempt: ATTEMPT };
const END: ServerMessage<'static> = ServerMessage::End {
    attempt: ATTEMPT,
    code: None,
};

#[tokio::test]
async fn a_client_that_asks_for_nothing_stays_sealed_both_ways() {
    let ends = Ends::new();
    assert!(ends.hears_sealed(ends.proof(None)));
    assert!(ends.hears_sealed(pong()));
    assert!(!ends.hears(&plain(&ends.challenge, 1, pong())));
    assert_eq!(ends.opened(ends.says(&PING))["domain"], "voice_ping_v1");
}

#[tokio::test]
async fn an_unknown_protocol_makes_the_proof_unreadable() {
    let ends = Ends::new();
    for name in ["dtls-json-v2", "secretbox-v1", ""] {
        assert!(!ends.hears_sealed(ends.proof(Some(name))), "{name}");
    }
}

#[tokio::test]
async fn a_client_speaks_plain_from_its_proof_to_its_end_and_is_sealed_after() {
    let ends = Ends::proven();
    assert!(ends.hears(&plain(&ends.challenge, 1, pong())));
    assert!(ends.hears(&plain(&ends.challenge, 2, end())));
    assert!(!ends.hears(&plain(&ends.challenge, 3, pong())));
    assert!(ends.hears_sealed(json!({"domain": "voice_begin_v1", "attempt": ATTEMPT})));
}

#[tokio::test]
async fn nothing_plain_is_read_before_a_proof_asks_for_it() {
    let ends = Ends::new();
    for payload in [pong(), end(), ends.proof(Some(CLEAR_PROTOCOL))] {
        assert!(!ends.hears(&plain(&ends.challenge, 1, payload)));
    }
}

/// What a client says to one end, given what that end knows.
type Spoken<'a> = &'a dyn Fn(&Ends) -> String;

#[tokio::test]
async fn a_plain_session_takes_only_its_own_next_frame() {
    let other = fresh_token();
    let begin = json!({"domain": "voice_begin_v1", "attempt": ATTEMPT});
    let elsewhere = json!({"domain": "voice_end_v1", "attempt": other});
    let challenge = |ends: &Ends| ends.challenge.clone();
    let refused: [(&str, Spoken); 7] = [
        ("a gap", &|ends| plain(&challenge(ends), 2, pong())),
        ("no sequence", &|ends| plain(&challenge(ends), 0, pong())),
        ("another binding", &|_| plain(&other, 1, pong())),
        ("a begin", &|ends| plain(&challenge(ends), 1, begin.clone())),
        ("a proof", &|ends| {
            plain(&challenge(ends), 1, ends.proof(Some(CLEAR_PROTOCOL)))
        }),
        ("another attempt's end", &|ends| {
            plain(&challenge(ends), 1, elsewhere.clone())
        }),
        ("a close", &|ends| {
            plain(&challenge(ends), 1, pong()).replace("\"data\"", "\"close\"")
        }),
    ];
    for (what, text) in refused {
        let ends = Ends::proven();
        assert!(!ends.hears(&text(&ends)), "{what}");
    }
    let ends = Ends::proven();
    assert!(!ends.hears_sealed(pong()), "a sealed message");
    let ends = Ends::proven();
    assert!(ends.hears(&plain(&ends.challenge, 1, pong())));
    assert!(!ends.hears(&plain(&ends.challenge, 1, pong())), "a replay");
}

#[tokio::test]
async fn the_bridge_speaks_plain_from_its_acceptance_to_its_end_and_is_sealed_after() {
    let ends = Ends::proven();
    let accepted = ends.opened(ends.accepts());
    assert_eq!(
        accepted,
        json!({"domain": "voice_accepted_v1", "attempt": ATTEMPT,
            "payload_protocol": CLEAR_PROTOCOL})
    );
    for (seq, message, domain) in [(1, PING, "voice_ping_v1"), (2, END, "voice_end_v1")] {
        let frame = ends.says(&message);
        assert_eq!(frame["binding_id"], json!(ends.challenge));
        assert_eq!(frame["seq"], json!(seq));
        assert_eq!(frame["payload"]["domain"], domain);
    }
    assert_eq!(ends.opened(ends.says(&END))["domain"], "voice_end_v1");
}

#[tokio::test]
async fn a_refused_client_is_told_so_sealed_while_its_own_half_is_plain() {
    let ends = Ends::proven();
    assert_eq!(ends.opened(ends.says(&END)), end());
    assert!(ends.hears(&plain(&ends.challenge, 1, end())));
    assert!(ends.hears_sealed(json!({"domain": "voice_begin_v1", "attempt": ATTEMPT})));
}

#[tokio::test]
async fn the_bridge_cannot_accept_what_no_client_asked_for() {
    let ends = Ends::new();
    let accepted = ServerMessage::Accepted {
        attempt: ATTEMPT,
        payload_protocol: ClearPayloads::DtlsJson,
    };
    assert!(ends.wire.write(&ends.codec, &accepted).is_none());

    let other = fresh_token();
    let another_attempt = ServerMessage::Accepted {
        attempt: &other,
        payload_protocol: ClearPayloads::DtlsJson,
    };
    let ends = Ends::proven();
    assert!(ends.wire.write(&ends.codec, &another_attempt).is_none());
}
