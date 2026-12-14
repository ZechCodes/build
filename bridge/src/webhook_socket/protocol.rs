//! Frames of the webhook socket and their size limits. Every frame is one
//! JSON object in a text message.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

use crate::store::webhook_inbox::{
    SealedWebhookCall, WebhookBinding, WebhookCallId, WebhookTarget, MAX_IDENTIFIER_BYTES,
    MAX_SEALED_BYTES,
};

/// Largest message and frame the hosted service may send.
pub const MAX_INBOUND_BYTES: usize = 2 * 1024 * 1024;
/// Largest message the bridge sends.
pub const MAX_OUTBOUND_BYTES: usize = 32 * 1024;
/// Unpadded base64url length of the largest sealed envelope.
pub const MAX_ENVELOPE_CHARS: usize = (MAX_SEALED_BYTES * 4).div_ceil(3);
/// Bytes in a challenge nonce.
const NONCE_BYTES: usize = 32;

/// Inbound limits for the socket.
pub fn websocket_config() -> WebSocketConfig {
    WebSocketConfig {
        max_message_size: Some(MAX_INBOUND_BYTES),
        max_frame_size: Some(MAX_INBOUND_BYTES),
        ..WebSocketConfig::default()
    }
}

/// One live hook of this pairing.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Hook {
    pub hook_id: String,
    pub project_id: String,
    pub target_agent_id: String,
    pub handler_revision: String,
}

/// A `welcome` or `hooks` frame: the complete live hook list.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct HookList {
    pub device_epoch: u64,
    pub hooks: Vec<Hook>,
}

/// What an outcome or stored ack says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AckResult {
    Applied,
    AlreadyApplied,
    Refused,
    Invalid,
}

/// A frame from the hosted service.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Inbound {
    Challenge {
        nonce: String,
        issuer: String,
    },
    Welcome(HookList),
    Hooks(HookList),
    Call(Result<SealedWebhookCall, RejectedCall>),
    StoredAck {
        delivery_id: String,
        result: AckResult,
    },
    OutcomeAck {
        delivery_id: String,
        result: AckResult,
    },
    /// An unknown type, or a known one that did not parse.
    Unreadable,
}

/// A call frame that cannot be stored. It is nacked `invalid` when its
/// delivery id is readable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RejectedCall {
    pub delivery_id: Option<String>,
}

#[derive(Deserialize)]
struct Head {
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
struct ChallengeFrame {
    nonce: String,
    issuer: String,
}

#[derive(Deserialize)]
struct AckFrame {
    delivery_id: String,
    result: AckResult,
}

#[derive(Deserialize)]
struct DeliveryOnly {
    delivery_id: Option<String>,
}

#[derive(Deserialize)]
struct CallFrame {
    delivery_id: String,
    hook_id: String,
    project_id: String,
    target_agent_id: String,
    handler_revision: String,
    device_epoch: u64,
    key_version: u64,
    received_at_ms: u64,
    envelope: String,
}

/// Parse one text message. Calls are bound to `device_id`, this bridge.
pub fn parse_inbound(text: &str, device_id: &str) -> Inbound {
    let Ok(head) = serde_json::from_str::<Head>(text) else {
        return Inbound::Unreadable;
    };
    let parsed = match head.kind.as_str() {
        "challenge" => {
            serde_json::from_str::<ChallengeFrame>(text).map(|frame| Inbound::Challenge {
                nonce: frame.nonce,
                issuer: frame.issuer,
            })
        }
        "welcome" => serde_json::from_str(text).map(Inbound::Welcome),
        "hooks" => serde_json::from_str(text).map(Inbound::Hooks),
        "stored_ack" => serde_json::from_str::<AckFrame>(text).map(|ack| Inbound::StoredAck {
            delivery_id: ack.delivery_id,
            result: ack.result,
        }),
        "outcome_ack" => serde_json::from_str::<AckFrame>(text).map(|ack| Inbound::OutcomeAck {
            delivery_id: ack.delivery_id,
            result: ack.result,
        }),
        "call" => return Inbound::Call(parse_call(text, device_id)),
        _ => return Inbound::Unreadable,
    };
    parsed.unwrap_or(Inbound::Unreadable)
}

fn parse_call(text: &str, device_id: &str) -> Result<SealedWebhookCall, RejectedCall> {
    let rejected = || RejectedCall {
        delivery_id: serde_json::from_str::<DeliveryOnly>(text)
            .ok()
            .and_then(|frame| frame.delivery_id)
            .filter(|id| valid_identifier(id)),
    };
    let frame: CallFrame = serde_json::from_str(text).map_err(|_| rejected())?;
    frame.into_call(device_id).ok_or_else(rejected)
}

impl CallFrame {
    fn into_call(self, device_id: &str) -> Option<SealedWebhookCall> {
        let identifiers = [
            device_id,
            &self.delivery_id,
            &self.hook_id,
            &self.project_id,
            &self.target_agent_id,
            &self.handler_revision,
        ];
        let numbers = [self.device_epoch, self.key_version, self.received_at_ms];
        let valid = identifiers.iter().all(|id| valid_identifier(id))
            && numbers.iter().all(|n| i64::try_from(*n).is_ok());
        if !valid {
            return None;
        }
        let sealed = decode_envelope(&self.envelope)?;
        Some(SealedWebhookCall {
            id: WebhookCallId {
                device_id: device_id.to_owned(),
                device_epoch: self.device_epoch,
                delivery_id: self.delivery_id,
            },
            binding: WebhookBinding {
                hook_id: self.hook_id,
                handler_revision: self.handler_revision,
                key_version: self.key_version,
                target: WebhookTarget {
                    entity_id: self.project_id,
                    agent_id: self.target_agent_id,
                },
            },
            received_at_ms: self.received_at_ms,
            sealed,
        })
    }
}

/// Strict unpadded base64url, bounded before it is decoded.
fn decode_envelope(envelope: &str) -> Option<Vec<u8>> {
    if envelope.is_empty() || envelope.len() > MAX_ENVELOPE_CHARS {
        return None;
    }
    let sealed = URL_SAFE_NO_PAD.decode(envelope).ok()?;
    (!sealed.is_empty() && sealed.len() <= MAX_SEALED_BYTES).then_some(sealed)
}

/// The inbox's identifier rule: 1 to 128 printable ASCII bytes.
pub fn valid_identifier(value: &str) -> bool {
    (1..=MAX_IDENTIFIER_BYTES).contains(&value.len())
        && value.bytes().all(|byte| byte.is_ascii_graphic())
}

/// A challenge nonce: unpadded base64url of 32 bytes.
pub fn valid_nonce(nonce: &str) -> bool {
    nonce.len() <= 64
        && URL_SAFE_NO_PAD
            .decode(nonce)
            .is_ok_and(|bytes| bytes.len() == NONCE_BYTES)
}

/// Why a call was not stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NackReason {
    Conflict,
    Storage,
    Invalid,
}

/// A frame from the bridge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Outbound {
    Auth {
        proof: String,
    },
    Stored {
        delivery_id: String,
    },
    Nack {
        delivery_id: String,
        reason: NackReason,
    },
    Outcome {
        delivery_id: String,
        status: &'static str,
        code: Option<&'static str>,
    },
}

impl Outbound {
    /// The frame's text, or `None` when it would exceed the outbound limit.
    pub fn to_text(&self) -> Option<String> {
        let text = serde_json::to_string(self).ok()?;
        (text.len() <= MAX_OUTBOUND_BYTES).then_some(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const DEVICE: &str = "6f1c2a8e-0000-4000-8000-000000000001";

    fn call_json(envelope: &str) -> serde_json::Value {
        json!({
            "type": "call", "delivery_id": "del-1", "hook_id": "hook-1",
            "project_id": "project-1", "target_agent_id": "agent-1",
            "handler_revision": "rev-1", "device_epoch": 3, "key_version": 2,
            "received_at_ms": 1_765_000_000_000u64, "envelope": envelope,
        })
    }

    fn rejected(delivery_id: Option<&str>) -> Inbound {
        Inbound::Call(Err(RejectedCall {
            delivery_id: delivery_id.map(str::to_owned),
        }))
    }

    #[test]
    fn inbound_limits_are_two_mebibytes_per_message_and_frame() {
        let config = websocket_config();
        assert_eq!(config.max_message_size, Some(2 * 1024 * 1024));
        assert_eq!(config.max_frame_size, Some(2 * 1024 * 1024));
        assert_eq!(MAX_ENVELOPE_CHARS, 1_485_483);
    }

    #[test]
    fn a_call_frame_becomes_this_devices_sealed_call() {
        let text = call_json(&URL_SAFE_NO_PAD.encode(b"sealed\xff")).to_string();
        let Inbound::Call(Ok(call)) = parse_inbound(&text, DEVICE) else {
            panic!("call parsed");
        };
        assert_eq!(call.id.device_id, DEVICE);
        assert_eq!(call.id.device_epoch, 3);
        assert_eq!(call.id.delivery_id, "del-1");
        assert_eq!(call.binding.hook_id, "hook-1");
        assert_eq!(call.binding.handler_revision, "rev-1");
        assert_eq!(call.binding.key_version, 2);
        assert_eq!(call.binding.target.entity_id, "project-1");
        assert_eq!(call.binding.target.agent_id, "agent-1");
        assert_eq!(call.sealed, b"sealed\xff");
    }

    #[test]
    fn the_largest_envelope_parses_and_one_byte_more_is_rejected() {
        let largest = URL_SAFE_NO_PAD.encode(vec![7u8; MAX_SEALED_BYTES]);
        assert_eq!(largest.len(), MAX_ENVELOPE_CHARS);
        let text = call_json(&largest).to_string();
        assert!(text.len() < MAX_INBOUND_BYTES);
        assert!(matches!(parse_inbound(&text, DEVICE), Inbound::Call(Ok(_))));
        let over = URL_SAFE_NO_PAD.encode(vec![7u8; MAX_SEALED_BYTES + 1]);
        let text = call_json(&over).to_string();
        assert_eq!(parse_inbound(&text, DEVICE), rejected(Some("del-1")));
    }

    #[test]
    fn envelopes_are_strict_unpadded_base64url() {
        for envelope in [
            "",
            "c2VhbGVk/w==",
            "c2VhbGVk_w==",
            "c2VhbGVk+w",
            "not base64!",
        ] {
            let text = call_json(envelope).to_string();
            assert_eq!(
                parse_inbound(&text, DEVICE),
                rejected(Some("del-1")),
                "{envelope:?}"
            );
        }
        let text = call_json("c2VhbGVk_w").to_string();
        assert!(matches!(parse_inbound(&text, DEVICE), Inbound::Call(Ok(_))));
    }

    #[test]
    fn identifiers_are_bounded_and_unreadable_ids_get_no_nack() {
        let mut frame = call_json("c2VhbGVk");
        frame["hook_id"] = json!("h".repeat(MAX_IDENTIFIER_BYTES + 1));
        assert_eq!(
            parse_inbound(&frame.to_string(), DEVICE),
            rejected(Some("del-1"))
        );
        frame["hook_id"] = json!("has space");
        assert_eq!(
            parse_inbound(&frame.to_string(), DEVICE),
            rejected(Some("del-1"))
        );
        frame["hook_id"] = json!("hook-1");
        frame["key_version"] = json!(u64::MAX);
        assert_eq!(
            parse_inbound(&frame.to_string(), DEVICE),
            rejected(Some("del-1"))
        );
        frame["delivery_id"] = json!("d".repeat(MAX_IDENTIFIER_BYTES + 1));
        assert_eq!(parse_inbound(&frame.to_string(), DEVICE), rejected(None));
        let missing = json!({"type": "call", "delivery_id": "del-2"});
        assert_eq!(
            parse_inbound(&missing.to_string(), DEVICE),
            rejected(Some("del-2"))
        );
    }

    #[test]
    fn control_frames_parse_and_unknown_ones_are_unreadable() {
        let welcome = json!({"type": "welcome", "device_epoch": 4, "hooks": [{
            "hook_id": "h", "project_id": "p", "target_agent_id": "a", "handler_revision": "r"
        }]});
        assert_eq!(
            parse_inbound(&welcome.to_string(), DEVICE),
            Inbound::Welcome(HookList {
                device_epoch: 4,
                hooks: vec![Hook {
                    hook_id: "h".into(),
                    project_id: "p".into(),
                    target_agent_id: "a".into(),
                    handler_revision: "r".into(),
                }],
            })
        );
        let ack = json!({"type": "outcome_ack", "delivery_id": "d", "result": "already_applied"});
        assert_eq!(
            parse_inbound(&ack.to_string(), DEVICE),
            Inbound::OutcomeAck {
                delivery_id: "d".into(),
                result: AckResult::AlreadyApplied
            }
        );
        for text in [
            "not json",
            r#"{"type":"mystery"}"#,
            r#"{"type":"welcome","device_epoch":"x","hooks":[]}"#,
            r#"{"type":"outcome_ack","delivery_id":"d","result":"maybe"}"#,
        ] {
            assert_eq!(parse_inbound(text, DEVICE), Inbound::Unreadable, "{text}");
        }
    }

    #[test]
    fn outbound_frames_have_the_spec_shapes() {
        let text = |frame: Outbound| -> serde_json::Value {
            serde_json::from_str(&frame.to_text().unwrap()).unwrap()
        };
        assert_eq!(
            text(Outbound::Stored {
                delivery_id: "d".into()
            }),
            json!({"type": "stored", "delivery_id": "d"})
        );
        assert_eq!(
            text(Outbound::Nack {
                delivery_id: "d".into(),
                reason: NackReason::Conflict
            }),
            json!({"type": "nack", "delivery_id": "d", "reason": "conflict"})
        );
        assert_eq!(
            text(Outbound::Outcome {
                delivery_id: "d".into(),
                status: "delivered",
                code: None
            }),
            json!({"type": "outcome", "delivery_id": "d", "status": "delivered", "code": null})
        );
        assert_eq!(
            Outbound::Auth {
                proof: "x".repeat(MAX_OUTBOUND_BYTES)
            }
            .to_text(),
            None
        );
    }

    #[test]
    fn nonces_are_32_bytes_of_unpadded_base64url() {
        assert!(valid_nonce(&URL_SAFE_NO_PAD.encode([1u8; 32])));
        assert!(!valid_nonce(&URL_SAFE_NO_PAD.encode([1u8; 31])));
        assert!(!valid_nonce(""));
    }
}
