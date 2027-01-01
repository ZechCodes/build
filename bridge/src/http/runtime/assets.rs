//! HTTPS byte delivery, using existing Opening authority and socket fencing.

use std::{io, ops::Range};

use axum::http::{
    header::{ACCEPT_RANGES, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, ETAG, IF_MATCH},
    Method,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use bytes::Bytes;
use tokio::sync::OwnedSemaphorePermit;

use super::*;
use crate::app::asset_reads::{AssetLocator, AssetReader};

pub(in crate::http) const PATH: &str = "/v1/assets";
pub(in crate::http) const LOCATOR: &str = "x-build-asset";
const CHUNK_BYTES: u64 = 256 * 1024;

pub(super) async fn get_asset(State(state): State<HttpState>, request: Request<Body>) -> Response {
    asset_response(&state, request)
        .await
        .unwrap_or_else(|failure| *failure)
}

async fn asset_response(state: &HttpState, request: Request<Body>) -> HttpResult<Response> {
    let headers = request.headers();
    if request.method() != Method::GET {
        let mut error = refusal(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed");
        error
            .headers_mut()
            .insert(ALLOW, HeaderValue::from_static("GET"));
        return Err(error.into());
    }
    let bearer = bearer(headers).ok_or_else(invalid_credential)?;
    let session_id = resource_session_id(headers)?;
    let authority = state
        .verify_bearer(bearer, session_id, request.extensions())
        .await
        .map_err(|error| admission::unverified(state, error))?;
    authority
        .ensure_scope("bridge:read")
        .map_err(auth_refusal)?;
    let opening = resource_opening(state, session_id, &authority)?;
    let output = request
        .extensions()
        .get::<super::super::listener::OutputAuthority>()
        .cloned()
        .ok_or_else(|| refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable"))?;
    observe_output(state, &output);
    let locator = locator(&request)?;
    let permits = AssetPermits::acquire(state, &opening)?;
    let reader = open(
        state,
        locator,
        &opening.authorization,
        &output,
        permits.clone(),
    )
    .await?;
    let etag = reader.etag();
    check_version(headers, &etag)?;
    let slice = ByteSlice::select(headers, reader.size(), reader.mime())
        .map_err(|()| invalid_range(reader.size()))?;
    let mut response = Response::new(body(reader, &slice.span, opening, output, permits));
    slice.write_headers(&mut response, &etag);
    Ok(response)
}

fn invalid_credential() -> Box<Response> {
    refusal(StatusCode::UNAUTHORIZED, "invalid_credential").into()
}

fn locator(request: &Request<Body>) -> HttpResult<AssetLocator> {
    let invalid = || refusal(StatusCode::BAD_REQUEST, "invalid_params");
    if request.uri().query().is_some()
        || request
            .headers()
            .contains_key(axum::http::header::TRANSFER_ENCODING)
        || exact_header(request.headers(), CONTENT_LENGTH.as_str())
            .map_err(|_| invalid())?
            .is_some_and(|value| value != "0")
    {
        return Err(invalid().into());
    }
    let encoded = exact_header(request.headers(), LOCATOR)
        .map_err(|_| invalid())?
        .ok_or_else(invalid)?;
    let data = URL_SAFE_NO_PAD.decode(encoded).map_err(|_| invalid())?;
    serde_json::from_slice(&data).map_err(|_| invalid().into())
}

fn check_version(headers: &HeaderMap, etag: &str) -> HttpResult<()> {
    let expected = exact_header(headers, IF_MATCH.as_str())
        .map_err(|_| refusal(StatusCode::BAD_REQUEST, "invalid_params"))?;
    if expected.is_some_and(|expected| expected != etag) {
        return Err(refusal(StatusCode::PRECONDITION_FAILED, "asset_changed").into());
    }
    Ok(())
}

async fn open(
    state: &HttpState,
    locator: AssetLocator,
    authorization: &RequestAuthorization,
    output: &super::super::listener::OutputAuthority,
    permits: Arc<AssetPermits>,
) -> HttpResult<AssetReader> {
    let execution = state.execution.clone();
    let request = authorization.clone();
    let work = tokio::task::spawn_blocking(move || {
        let _permits = permits;
        if !request.is_valid() {
            return Err(invalid_credential());
        }
        execution.open_asset(locator).map_err(|error| {
            if matches!(error.code(), "conflict" | "stale_version") {
                return refusal(StatusCode::PRECONDITION_FAILED, "asset_changed").into();
            }
            api_refusal(error).into()
        })
    });
    let reader = tokio::select! {
        biased;
        _ = output.peer_closed() => return Err(invalid_credential()),
        result = work => result.map_err(|_| refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal"))??,
    };
    if !authorization.is_valid() {
        return Err(invalid_credential());
    }
    Ok(reader)
}

struct AssetPermits {
    _opening: OwnedSemaphorePermit,
    _bridge: OwnedSemaphorePermit,
}

impl AssetPermits {
    fn acquire(state: &HttpState, opening: &ResourceOpening) -> HttpResult<Arc<Self>> {
        let overloaded = || refusal(StatusCode::TOO_MANY_REQUESTS, "overloaded");
        let opening = opening.budget.try_asset_read().ok_or_else(overloaded)?;
        let bridge = state.execution.try_asset_read().ok_or_else(overloaded)?;
        Ok(Arc::new(Self {
            _opening: opening,
            _bridge: bridge,
        }))
    }
}

struct ActiveBody {
    authorization: RequestAuthorization,
    range: Range<u64>,
    reader: Option<AssetReader>,
    permits: Arc<AssetPermits>,
    ticket: Option<super::super::listener::OutputTicket>,
}

impl ActiveBody {
    async fn next(mut self) -> io::Result<Option<(Bytes, Self)>> {
        if self.range.is_empty() {
            return Ok(None);
        }
        if !self.authorization.is_valid() {
            return Err(io::Error::other("asset authorization ended"));
        }
        let length = (self.range.end - self.range.start).min(CHUNK_BYTES);
        let offset = self.range.start;
        let mut reader = self
            .reader
            .take()
            .expect("body owns the reader between polls");
        let permits = self.permits.clone();
        let (reader, bytes) = tokio::task::spawn_blocking(move || {
            let _permits = permits;
            let bytes = reader.read_at(offset, length as usize)?;
            Ok::<_, io::Error>((reader, bytes))
        })
        .await
        .map_err(io::Error::other)??;
        self.reader = Some(reader);
        self.range.start += length;
        Ok(Some((bytes.into(), self)))
    }
}

impl Drop for ActiveBody {
    fn drop(&mut self) {
        if let Some(ticket) = self.ticket.take() {
            ticket.release_with(self.permits.clone());
        }
    }
}

fn body(
    reader: AssetReader,
    span: &Range<u64>,
    opening: ResourceOpening,
    output: super::super::listener::OutputAuthority,
    permits: Arc<AssetPermits>,
) -> Body {
    let authorization = opening.authorization;
    let live = authorization.clone();
    let deadline = authorization
        .deadline()
        .expect("HTTP request has a deadline");
    output.track_write_progress();
    let ticket = output.bind(
        Arc::new(move || live.is_valid()),
        Arc::new(move || deadline),
        opening.session.opening().clone(),
    );
    Body::from_stream(futures_util::stream::try_unfold(
        ActiveBody {
            authorization,
            range: span.clone(),
            reader: Some(reader),
            permits,
            ticket: Some(ticket),
        },
        ActiveBody::next,
    ))
}

struct ByteSlice {
    span: Range<u64>,
    size: u64,
    partial: bool,
    mime: &'static str,
}

impl ByteSlice {
    fn select(headers: &HeaderMap, size: u64, mime: &'static str) -> Result<Self, ()> {
        let range = exact_header(headers, "range")?;
        let span = range.map_or(Ok(0..size), |value| parse_range(value, size).ok_or(()))?;
        Ok(Self {
            span,
            size,
            partial: range.is_some(),
            mime,
        })
    }

    fn write_headers(&self, response: &mut Response, etag: &str) {
        let headers = response.headers_mut();
        headers.insert(ETAG, HeaderValue::from_str(etag).expect("ASCII version"));
        headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        headers.insert(
            CONTENT_LENGTH,
            HeaderValue::from(self.span.end - self.span.start),
        );
        headers.insert(CONTENT_TYPE, HeaderValue::from_static(self.mime));
        if self.mime == "application/octet-stream" {
            headers.insert(CONTENT_DISPOSITION, HeaderValue::from_static("attachment"));
        }
        if self.partial {
            let range = format!(
                "bytes {}-{}/{}",
                self.span.start,
                self.span.end - 1,
                self.size
            );
            headers.insert(
                CONTENT_RANGE,
                HeaderValue::from_str(&range).expect("ASCII range"),
            );
            *response.status_mut() = StatusCode::PARTIAL_CONTENT;
        }
    }
}

fn parse_range(value: &str, size: u64) -> Option<Range<u64>> {
    if size == 0 {
        return None;
    }
    let (unit, bounds) = value.split_once('=')?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (first, last) = bounds.split_once('-')?;
    if first.is_empty() {
        let suffix = decimal(last)?;
        return (suffix > 0).then_some(size.saturating_sub(suffix)..size);
    }
    let start = decimal(first)?;
    let end = if last.is_empty() {
        size
    } else {
        decimal(last)?.saturating_add(1).min(size)
    };
    (start < end).then_some(start..end)
}

fn decimal(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

fn invalid_range(size: u64) -> Box<Response> {
    let mut error = refusal(StatusCode::RANGE_NOT_SATISFIABLE, "range_not_satisfiable");
    let headers = error.headers_mut();
    headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(
        CONTENT_RANGE,
        HeaderValue::from_str(&format!("bytes */{size}")).expect("ASCII range"),
    );
    error.into()
}
