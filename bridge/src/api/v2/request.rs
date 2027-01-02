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

pub(crate) enum IfNoneMatch {
    Any,
    Tags(Vec<String>),
}

impl IfNoneMatch {
    pub(crate) fn matches(&self, etag: &str) -> bool {
        match self {
            Self::Any => true,
            Self::Tags(tags) => tags.iter().any(|tag| tag == etag),
        }
    }
}

pub(super) fn if_none_match(headers: &HeaderMap) -> Result<Option<IfNoneMatch>, Error> {
    let Some(value) = headers.get(header::IF_NONE_MATCH) else {
        return Ok(None);
    };
    let mut remaining = value.to_str().map_err(|_| Error::InvalidRequest)?.trim();
    if remaining == "*" {
        return Ok(Some(IfNoneMatch::Any));
    }
    let mut tags = Vec::new();
    loop {
        let tag = remaining.strip_prefix("W/").unwrap_or(remaining);
        let quoted = tag.strip_prefix('"').ok_or(Error::InvalidRequest)?;
        let end = quoted.find('"').ok_or(Error::InvalidRequest)?;
        if quoted[..end]
            .bytes()
            .any(|byte| byte <= b' ' || byte == 127)
        {
            return Err(Error::InvalidRequest);
        }
        tags.push(tag[..end + 2].to_owned());
        remaining = tag[end + 2..].trim_start();
        if remaining.is_empty() {
            return Ok(Some(IfNoneMatch::Tags(tags)));
        }
        remaining = remaining
            .strip_prefix(',')
            .ok_or(Error::InvalidRequest)?
            .trim_start();
    }
}

pub(crate) fn validate_body(method: &str, length: usize) -> Result<(), Error> {
    if matches!(method, "GET" | "HEAD") && length != 0 {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}
