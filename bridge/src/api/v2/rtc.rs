//! Application metadata and exact body bytes inside a bound RTC data frame.
use super::{validate_body, validate_headers, Error, RequestId, Response};
use crate::execution::{CallContext, ExecutionService};
use axum::http::{HeaderMap, HeaderName, HeaderValue};
use serde::{de, Deserialize, Deserializer};
use serde_json::{json, Value};

const MAX_METADATA_BYTES: usize = 16 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Metadata {
    method: String,
    path: String,
    headers: WireHeaders,
    length: usize,
}

struct WireHeaders(HeaderMap);

impl<'de> Deserialize<'de> for WireHeaders {
    fn deserialize<D: Deserializer<'de>>(source: D) -> Result<Self, D::Error> {
        struct Headers;
        impl<'de> de::Visitor<'de> for Headers {
            type Value = WireHeaders;

            fn expecting(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                out.write_str("application headers with one value apiece")
            }

            fn visit_map<M: de::MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut headers = HeaderMap::new();
                while let Some((name, value)) = map.next_entry::<String, String>()? {
                    let name =
                        HeaderName::from_bytes(name.as_bytes()).map_err(de::Error::custom)?;
                    let value = HeaderValue::from_str(&value).map_err(de::Error::custom)?;
                    headers.append(name, value);
                }
                Ok(WireHeaders(headers))
            }
        }
        source.deserialize_map(Headers)
    }
}

fn metadata(raw: &str) -> Result<(Metadata, &str), Error> {
    let (head, body) = raw.split_once('\n').unwrap_or((raw, ""));
    if head.len() > MAX_METADATA_BYTES {
        return Err(Error::InvalidRequest);
    }
    let meta: Metadata = serde_json::from_str(head).map_err(|_| Error::InvalidRequest)?;
    Ok((meta, body))
}

fn validate_wire(meta: &Metadata, body: &str) -> Result<(), Error> {
    validate_headers(&meta.headers.0)?;
    if meta.length != body.len()
        || [
            "authorization",
            "x-build-session",
            "transfer-encoding",
            "content-length",
        ]
        .iter()
        .any(|name| meta.headers.0.contains_key(*name))
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate(meta: &Metadata, body: &str) -> Result<super::Matched, Error> {
    validate_wire(meta, body)?;
    let mut matched = super::match_request(&meta.method, &meta.path)?;
    matched.priority = super::request_priority(&meta.headers.0)?;
    validate_body(matched.operation.method, body.len())?;
    Ok(matched)
}

pub(crate) async fn accept(execution: &ExecutionService, sender: CallContext, payload: Value) {
    // The bound app channel authenticates the owner device.
    accept_with_scope(execution, sender, payload, |scope| scope == "bridge:read").await;
}

pub(crate) async fn accept_with_scope(
    execution: &ExecutionService,
    sender: CallContext,
    payload: Value,
    allows: impl FnOnce(&str) -> bool,
) {
    let Some(wire_id) = payload["id"]
        .as_str()
        .filter(|id| RequestId::new(Some(id)).is_ok())
    else {
        return;
    };
    let default = || RequestId::new(Some(wire_id)).expect("validated frame ID");
    let reply_sender = sender.clone();
    let reply_id = wire_id.to_string();
    let complete = move |response| reply_sender.push_read_reply(output(&reply_id, response));
    let (meta, body) = match payload["request"]
        .as_str()
        .ok_or(Error::InvalidRequest)
        .and_then(metadata)
    {
        Ok(parts) => parts,
        Err(error) => return complete(error.respond(&default())),
    };
    let id = if meta.headers.0.contains_key("x-build-request-id") {
        match super::request_id(&meta.headers.0) {
            Ok(id) => id,
            Err(error) => return complete(error.respond(&default())),
        }
    } else {
        default()
    };
    if sender.verified_device().is_none() || !sender.opening().has_greeted() {
        return complete(Error::Unauthorized.respond(&id));
    }
    if let Err(error) = validate_wire(&meta, body) {
        return complete(error.respond(&id));
    }
    if let Some(response) = crate::application_events::rtc::request(
        execution,
        &sender,
        &meta.method,
        &meta.path,
        &meta.headers.0,
        body,
        &id,
    ) {
        return complete(response.unwrap_or_else(|error| error.respond(&id)));
    }
    if let Err(error) =
        crate::application_events::rtc::check_binding(execution, &sender, &meta.headers.0)
    {
        return complete(error.respond(&id));
    }
    let matched = match validate(&meta, body) {
        Ok(matched) if allows(matched.operation.scope) => matched,
        Ok(_) => return complete(Error::Forbidden.respond(&id)),
        Err(error) => return complete(error.respond(&id)),
    };
    sender.push_read_reply(json!({"id":wire_id,"accepted":true}));
    execution.submit_v2(sender, matched, id, complete).await;
}

pub(crate) fn output(wire_id: &str, response: Response) -> Value {
    let body = if response.status == axum::http::StatusCode::NO_CONTENT {
        String::new()
    } else {
        response.body.to_string()
    };
    let meta =
        json!({"status":response.status.as_u16(),"headers":response.headers,"length":body.len()});
    json!({"id": wire_id, "resource": format!("{meta}\n{body}")})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v2_frame_rejects_ambiguous_headers_and_body() {
        for raw in [
            r#"{"method":"GET","path":"/v2/projects/p/tasks","headers":{"Accept":"a","accept":"b"},"length":0}"#,
            "{\"method\":\"GET\",\"path\":\"/v2/projects/p/tasks\",\"headers\":{},\"length\":2}\n{}",
            r#"{"method":"GET","path":"/v2/projects/p/tasks","headers":{},"length":2}"#,
        ] {
            let (meta, body) = metadata(raw).unwrap();
            assert!(matches!(validate(&meta, body), Err(Error::InvalidRequest)));
        }
    }
}
