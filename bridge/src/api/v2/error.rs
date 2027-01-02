use axum::http::StatusCode;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Debug)]
pub(crate) enum Error {
    InvalidTarget,
    TargetTooLong,
    InvalidQuery,
    InvalidRequest,
    InvalidCursor,
    #[allow(dead_code)] // History resources use this when their saved position expires.
    CursorExpired,
    StreamRequired,
    StreamReplaced,
    WatchExists,
    WatchConflict,
    UnsupportedData,
    Unauthorized,
    Forbidden,
    NotFound,
    MethodNotAllowed(Vec<&'static str>),
    Busy,
    Overloaded,
    Unavailable,
    Internal,
}

pub(crate) struct RequestId(String);

impl RequestId {
    pub(crate) fn generated() -> Self {
        Self(uuid::Uuid::new_v4().to_string())
    }

    pub(crate) fn new(value: Option<&str>) -> Result<Self, Error> {
        match value {
            None => Ok(Self::generated()),
            Some(value)
                if !value.is_empty()
                    && value.len() <= 128
                    && value.bytes().all(|byte| byte.is_ascii_graphic()) =>
            {
                Ok(Self(value.into()))
            }
            Some(_) => Err(Error::InvalidRequest),
        }
    }
    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

pub(crate) struct Response {
    pub status: StatusCode,
    pub headers: BTreeMap<&'static str, String>,
    pub body: Value,
}

impl Response {
    pub(crate) fn ok(id: &RequestId, body: impl Serialize) -> Result<Self, Error> {
        use sha2::{Digest, Sha256};
        let body = serde_json::to_value(body).map_err(|_| Error::Internal)?;
        let etag = format!("\"{:x}\"", Sha256::digest(body.to_string().as_bytes()));
        let mut response = Self::new(StatusCode::OK, id, body);
        response.headers.insert("etag", etag);
        Ok(response)
    }

    pub(crate) fn conditional(mut self, condition: Option<&super::request::IfNoneMatch>) -> Self {
        if condition.is_some_and(|condition| condition.matches(&self.headers["etag"])) {
            self.status = StatusCode::NOT_MODIFIED;
            self.headers.remove("content-type");
            self.body = Value::Null;
        }
        self
    }

    pub(crate) fn has_body(&self) -> bool {
        !matches!(
            self.status,
            StatusCode::NO_CONTENT | StatusCode::NOT_MODIFIED
        )
    }

    fn new(status: StatusCode, id: &RequestId, body: Value) -> Self {
        Self {
            status,
            headers: [
                ("content-type", "application/json".into()),
                ("cache-control", "private, no-store".into()),
                ("x-build-request-id", id.0.clone()),
            ]
            .into(),
            body,
        }
    }
}

impl Error {
    pub(crate) fn store(error: crate::store::StoreError) -> Self {
        crate::logline::say(format!("v2 store read failed: {error}"));
        Self::Internal
    }

    pub(crate) fn projection(error: String) -> Self {
        crate::logline::say(format!("v2 task projection failed: {error}"));
        Self::Internal
    }

    pub(crate) fn respond(self, id: &RequestId) -> Response {
        let (status, code, message) = self.contract();
        let mut response = Response::new(
            status,
            id,
            json!({
                "status": status.as_u16(), "code": code, "message": message,
                "request_id": id.0, "retryable": matches!(self, Self::Busy | Self::Unavailable | Self::Overloaded),
            }),
        );
        if let Self::MethodNotAllowed(methods) = self {
            response.headers.insert("allow", methods.join(", "));
        }
        response
    }

    fn contract(&self) -> (StatusCode, &'static str, &'static str) {
        use StatusCode as S;
        match self {
            Self::InvalidTarget => (
                S::BAD_REQUEST,
                "invalid_target",
                "The request target is invalid.",
            ),
            Self::TargetTooLong => (
                S::URI_TOO_LONG,
                "target_too_long",
                "The request target is too long.",
            ),
            Self::InvalidQuery => (
                S::BAD_REQUEST,
                "invalid_query",
                "One or more query fields are invalid.",
            ),
            Self::InvalidRequest => (
                S::BAD_REQUEST,
                "invalid_request",
                "The request metadata or body is invalid.",
            ),
            Self::InvalidCursor => (
                S::BAD_REQUEST,
                "invalid_cursor",
                "Start a new page for these filters.",
            ),
            Self::CursorExpired => (
                S::GONE,
                "cursor_expired",
                "Start again from a fresh page or snapshot.",
            ),
            Self::StreamRequired => (
                S::CONFLICT,
                "stream_required",
                "Register the current application stream.",
            ),
            Self::StreamReplaced => (
                S::CONFLICT,
                "stream_replaced",
                "The application stream was replaced.",
            ),
            Self::WatchExists => (
                S::PRECONDITION_FAILED,
                "subscription_exists",
                "The watch already exists.",
            ),
            Self::WatchConflict => (
                S::CONFLICT,
                "subscription_conflict",
                "Choose a new watch ID.",
            ),
            Self::UnsupportedData => (
                S::UNPROCESSABLE_ENTITY,
                "unsupported_data",
                "The stored task data cannot be used for this query.",
            ),
            Self::Unauthorized => (
                S::UNAUTHORIZED,
                "unauthorized",
                "A current bridge session is required.",
            ),
            Self::Forbidden => (
                S::FORBIDDEN,
                "forbidden",
                "The session cannot access this resource.",
            ),
            Self::NotFound => (S::NOT_FOUND, "not_found", "The resource was not found."),
            Self::MethodNotAllowed(_) => (
                S::METHOD_NOT_ALLOWED,
                "method_not_allowed",
                "The method is not allowed for this resource.",
            ),
            Self::Busy => (
                S::SERVICE_UNAVAILABLE,
                "busy",
                "The bridge is busy. Retry shortly.",
            ),
            Self::Overloaded => (
                S::TOO_MANY_REQUESTS,
                "overloaded",
                "The bridge has too many requests. Retry shortly.",
            ),
            Self::Unavailable => (
                S::SERVICE_UNAVAILABLE,
                "unavailable",
                "The resource is temporarily unavailable.",
            ),
            Self::Internal => (
                S::INTERNAL_SERVER_ERROR,
                "internal",
                "The bridge could not complete this request.",
            ),
        }
    }
}
