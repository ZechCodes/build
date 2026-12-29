use std::{future::poll_fn, str};

use hyper::{
    body::{Body, Incoming},
    client::conn::http1,
    header::{self, HeaderName},
    upgrade::Upgraded,
    Request, Response, StatusCode, Version,
};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio_tungstenite::{
    tungstenite::{
        handshake::{client::generate_key, derive_accept_key},
        protocol::{Role, WebSocketConfig},
    },
    WebSocketStream,
};

use super::{decode, require_live, Endpoint, ProviderError, MAX_MESSAGE_BYTES};

pub(super) const SUBPROTOCOL: &str = "build.voice.service.v1";
const MAX_HTTP_BODY: u64 = 1024;

pub(super) type Socket = WebSocketStream<TokioIo<Upgraded>>;

pub(super) async fn upgrade(
    endpoint: &Endpoint,
    is_live: impl Fn() -> bool,
) -> Result<Socket, ProviderError> {
    let stream = endpoint.open().await?;
    require_live(is_live)?;
    let (mut sender, connection) = http1::Builder::new()
        .max_headers(32)
        .max_buf_size(16 * 1024)
        .handshake(TokioIo::new(stream))
        .await
        .map_err(http_error)?;
    let key = generate_key();
    let request = Request::get("/v1/realtime")
        .header(header::HOST, endpoint.authority())
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket")
        .header(header::SEC_WEBSOCKET_KEY, &key)
        .header(header::SEC_WEBSOCKET_VERSION, "13")
        .header(header::SEC_WEBSOCKET_PROTOCOL, SUBPROTOCOL)
        .body(String::new())
        .map_err(|_| ProviderError::Protocol)?;

    let exchange = async {
        let response = sender.send_request(request).await.map_err(http_error)?;
        let io = verify_upgrade(response, &key).await?;
        let config = WebSocketConfig {
            write_buffer_size: 0,
            max_write_buffer_size: 2 * MAX_MESSAGE_BYTES,
            max_message_size: Some(MAX_MESSAGE_BYTES),
            max_frame_size: Some(MAX_MESSAGE_BYTES),
            ..WebSocketConfig::default()
        };
        Ok(WebSocketStream::from_raw_socket(TokioIo::new(io), Role::Client, Some(config)).await)
    };
    let connection = connection.with_upgrades();
    tokio::pin!(connection, exchange);
    tokio::select! {
        biased;
        result = &mut exchange => result,
        _ = &mut connection => exchange.await,
    }
}

fn http_error(error: hyper::Error) -> ProviderError {
    if error.is_parse() {
        ProviderError::Protocol
    } else {
        ProviderError::Unavailable
    }
}

async fn verify_upgrade(
    response: Response<Incoming>,
    key: &str,
) -> Result<Upgraded, ProviderError> {
    if response.version() != Version::HTTP_11 {
        return Err(ProviderError::Protocol);
    }
    match response.status() {
        StatusCode::SWITCHING_PROTOCOLS if selected(&response, key) => {
            hyper::upgrade::on(response).await.map_err(http_error)
        }
        StatusCode::SERVICE_UNAVAILABLE if is_json(&response) => {
            let body = bounded_json_body(response.into_body()).await?;
            Err(v1_unavailable(&body))
        }
        _ => Err(ProviderError::Protocol),
    }
}

fn selected(response: &Response<Incoming>, key: &str) -> bool {
    one_header(response, header::SEC_WEBSOCKET_PROTOCOL) == Some(SUBPROTOCOL)
        && one_header(response, header::SEC_WEBSOCKET_ACCEPT)
            == Some(&derive_accept_key(key.as_bytes()))
        && !response
            .headers()
            .contains_key(header::SEC_WEBSOCKET_EXTENSIONS)
        && one_header(response, header::UPGRADE)
            .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
        && response
            .headers()
            .get_all(header::CONNECTION)
            .into_iter()
            .any(|value| {
                value.to_str().is_ok_and(|value| {
                    value
                        .split(',')
                        .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
                })
            })
}

fn one_header(response: &Response<Incoming>, name: HeaderName) -> Option<&str> {
    let mut values = response.headers().get_all(name).into_iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

pub(in crate::voice) fn is_json(response: &Response<Incoming>) -> bool {
    one_header(response, header::CONTENT_TYPE)
        .and_then(|value| value.split(';').next())
        .is_some_and(|media| media.trim().eq_ignore_ascii_case("application/json"))
}

pub(in crate::voice) async fn bounded_json_body(
    mut body: Incoming,
) -> Result<Value, ProviderError> {
    if body
        .size_hint()
        .upper()
        .is_some_and(|size| size > MAX_HTTP_BODY)
    {
        return Err(ProviderError::Protocol);
    }
    let mut bytes = Vec::new();
    while let Some(frame) = poll_fn(|cx| std::pin::Pin::new(&mut body).poll_frame(cx)).await {
        let frame = frame.map_err(|_| ProviderError::Protocol)?;
        if let Some(data) = frame.data_ref() {
            if bytes.len() + data.len() > MAX_HTTP_BODY as usize {
                return Err(ProviderError::Protocol);
            }
            bytes.extend_from_slice(data);
        }
    }
    decode(str::from_utf8(&bytes).map_err(|_| ProviderError::Protocol)?)
}

pub(in crate::voice) fn v1_unavailable(value: &Value) -> ProviderError {
    match value["state"].as_str() {
        Some("busy") => ProviderError::Busy,
        Some("starting") => ProviderError::NotReady,
        _ => ProviderError::Protocol,
    }
}
