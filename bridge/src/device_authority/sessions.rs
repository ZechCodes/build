//! An independent, read-only sign-in check. A failed request has no authority
//! to end a connection. Neither status codes nor a partial response suffice.
use crate::relay::DeviceIdentity;
use crate::{presence, transport};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use uuid::Uuid;

#[async_trait::async_trait]
pub(crate) trait SessionCheck: Send + Sync {
    async fn refused(&self, session: Uuid) -> bool;
}

pub(super) struct Issuer {
    identity: DeviceIdentity,
    endpoint: String,
    client: reqwest::Client,
}

impl Issuer {
    pub(super) fn new(api: &str, identity: &DeviceIdentity) -> Self {
        Self {
            identity: identity.clone(),
            endpoint: format!("{}/api/rtc/session", api.trim_end_matches('/')),
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(8))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("build RTC session client"),
        }
    }

    fn request(&self, session: Uuid, timestamp: i64) -> Option<Value> {
        let device = &self.identity.device_id;
        let challenge = format!("rtc-session.{device}.{session}.{timestamp}");
        let signature = transport::sign_message_b64(
            &self.identity.identity_private_key_b64,
            challenge.as_bytes(),
        )
        .ok()?;
        Some(json!({
            "device_id": device,
            "rtc_session_id": session.to_string(),
            "timestamp": timestamp,
            "signature_b64": signature,
        }))
    }
}

struct Decision {
    active: bool,
}

// Derived struct deserialization also accepts positional arrays. Only
// an object with one boolean field carries a decision from the issuer.
impl<'de> Deserialize<'de> for Decision {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Object;
        impl<'de> serde::de::Visitor<'de> for Object {
            type Value = Decision;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an RTC sign-in decision")
            }
            fn visit_map<M: serde::de::MapAccess<'de>>(
                self,
                mut map: M,
            ) -> Result<Decision, M::Error> {
                let Some((field, active)) = map.next_entry::<String, bool>()? else {
                    return Err(serde::de::Error::missing_field("active"));
                };
                if field != "active" || map.next_key::<serde::de::IgnoredAny>()?.is_some() {
                    return Err(serde::de::Error::custom("unexpected RTC decision field"));
                }
                Ok(Decision { active })
            }
        }
        deserializer.deserialize_map(Object)
    }
}

#[async_trait::async_trait]
impl SessionCheck for Issuer {
    async fn refused(&self, session: Uuid) -> bool {
        let now = time::OffsetDateTime::now_utc().unix_timestamp();
        let Some(body) = self.request(session, now) else {
            return false;
        };
        let Ok(reply) = self.client.post(&self.endpoint).json(&body).send().await else {
            return false;
        };
        reply.status() == reqwest::StatusCode::OK
            && presence::short_reply::<Decision>(reply)
                .await
                .is_some_and(|decision| !decision.active)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn only_an_explicit_signed_session_decision_ends_access() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api = format!("http://{}", listener.local_addr().unwrap());
        let pair = transport::generate_identity_keypair();
        let device = DeviceIdentity {
            device_id: Uuid::new_v4().to_string(),
            identity_private_key_b64: pair.private_key_b64,
        };
        let session = Uuid::new_v4();
        let issuer = Issuer::new(&api, &device);
        for (status, body, truncated, denied) in [
            (200, r#"{"active":false}"#, true, false),
            (503, r#"{"active":false}"#, false, false),
            (404, "Not Found", false, false),
            (401, r#"{"active":false}"#, false, false),
            (200, r#"{"active":"false"}"#, false, false),
            (200, "[false]", false, false),
            (200, r#"{"active":true,"active":false}"#, false, false),
            (200, r#"{"active":true}"#, false, false),
            (200, r#"{"active":false}"#, false, true),
        ] {
            let serve = async {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = vec![];
                let request: Value = loop {
                    assert!(socket.read_buf(&mut bytes).await.unwrap() > 0);
                    let Some(body) = bytes.windows(4).position(|w| w == b"\r\n\r\n") else {
                        continue;
                    };
                    if let Ok(value) = serde_json::from_slice(&bytes[body + 4..]) {
                        break value;
                    }
                };
                assert!(bytes.starts_with(b"POST /api/rtc/session "));
                let challenge = format!(
                    "rtc-session.{}.{session}.{}",
                    device.device_id, request["timestamp"]
                );
                transport::verify_message_b64(
                    &pair.public_key_b64,
                    challenge.as_bytes(),
                    request["signature_b64"].as_str().unwrap(),
                )
                .unwrap();
                // A transport error after a syntactically valid prefix is still an outage.
                let length = body.len() + usize::from(truncated);
                let reply = format!("HTTP/1.1 {status} Test\r\nConnection: close\r\nContent-Length: {length}\r\n\r\n{body}");
                socket.write_all(reply.as_bytes()).await.unwrap();
            };
            let ((), refused) = tokio::join!(serve, issuer.refused(session));
            assert_eq!(refused, denied);
        }
    }
}
