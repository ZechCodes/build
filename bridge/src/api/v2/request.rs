//! Checks applied before either carrier admits the parsed request.
use super::{Error, RequestId};
use axum::http::{header, HeaderMap};

pub(crate) fn request_id(headers: &HeaderMap) -> Result<RequestId, Error> {
    let name = "x-build-request-id";
    if headers.get_all(name).iter().count() > 1 {
        return Err(Error::InvalidRequest);
    }
    let value = headers
        .get(name)
        .map(|value| value.to_str().map_err(|_| Error::InvalidRequest))
        .transpose()?;
    RequestId::new(value)
}

pub(crate) fn validate_headers(headers: &HeaderMap) -> Result<(), Error> {
    for name in [
        "x-build-session",
        "authorization",
        "content-type",
        "content-length",
        "content-encoding",
        "transfer-encoding",
        "x-build-request-id",
        "x-build-priority",
        "if-match",
        "if-none-match",
        "range",
        "idempotency-key",
        "x-build-confirmation",
        "x-build-after",
    ] {
        if headers.get_all(name).iter().count() > 1 {
            return Err(Error::InvalidRequest);
        }
    }
    if headers.contains_key(header::CONTENT_ENCODING) {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

pub(crate) fn validate_body(method: &str, length: usize) -> Result<(), Error> {
    if matches!(method, "GET" | "HEAD") && length != 0 {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}
