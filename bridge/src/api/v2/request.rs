//! Checks applied before either carrier admits the parsed request.
use super::{Error, RequestId};
use axum::http::{header, HeaderMap, HeaderValue};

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
    if headers
        .keys()
        .any(|name| headers.get_all(name).iter().count() > 1)
    {
        return Err(Error::InvalidRequest);
    }
    if headers.contains_key(header::CONTENT_ENCODING) {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

pub(crate) fn request_priority(headers: &HeaderMap) -> Result<crate::timing::Priority, Error> {
    use crate::timing::Priority;
    match headers.get("x-build-priority").map(HeaderValue::to_str) {
        None | Some(Ok("user")) => Ok(Priority::Foreground),
        Some(Ok("background")) => Ok(Priority::Background),
        _ => Err(Error::InvalidRequest),
    }
}

pub(crate) fn validate_body(method: &str, length: usize) -> Result<(), Error> {
    if matches!(method, "GET" | "HEAD") && length != 0 {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}
