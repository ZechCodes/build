//! Native authority/CORS/header policy, independent of bearer authentication.
use axum::{
    extract::{Request, State},
    http::{header, HeaderName, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    Json, Router,
};
use tower_http::cors::CorsLayer;

use super::{discovery::CanonicalOrigin, limits::MAX_HEADER_BYTES, runtime::assets};

const INVALID_ALLOWED_ORIGIN: &str = "invalid configured HTTP allowed origin";

// OPTIONS carries the preflight. These are the resource methods it can allow.
const RESOURCE_METHODS: [Method; 5] = [
    Method::GET,
    Method::POST,
    Method::PUT,
    Method::PATCH,
    Method::DELETE,
];

const REQUEST_HEADERS: [&str; 14] = [
    "authorization",
    "content-type",
    "accept",
    "x-build-session",
    "x-build-subscription",
    "idempotency-key",
    "x-build-after",
    "x-build-request-id",
    "x-build-priority",
    "last-event-id",
    assets::LOCATOR,
    "range",
    "if-match",
    "if-none-match",
];

#[derive(Clone)]
pub struct HttpPolicy {
    authority: axum::http::uri::Authority,
    origins: Vec<HeaderValue>,
}

impl HttpPolicy {
    /// The listener origin has already passed CanonicalOrigin validation.
    pub fn new(origin: &str, allowed: &[String]) -> Result<Self, String> {
        let authority = origin
            .strip_prefix("https://")
            .ok_or("HTTP origin must be HTTPS")?
            .parse()
            .map_err(|_| "invalid canonical HTTP authority")?;
        let origins = allowed
            .iter()
            .map(|origin| {
                let origin = CanonicalOrigin::parse(origin).map_err(|_| INVALID_ALLOWED_ORIGIN)?;
                HeaderValue::from_str(origin.as_str()).map_err(|_| INVALID_ALLOWED_ORIGIN)
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self { authority, origins })
    }

    pub(super) fn canonical_allowed_origins(&self) -> Vec<String> {
        self.origins
            .iter()
            .map(|origin| {
                origin
                    .to_str()
                    .expect("canonical HTTPS origins are ASCII")
                    .to_owned()
            })
            .collect()
    }

    pub fn apply(self, router: Router) -> Router {
        let cors = CorsLayer::new()
            .allow_origin(self.origins.clone())
            .allow_methods(RESOURCE_METHODS)
            .allow_headers(REQUEST_HEADERS.map(HeaderName::from_static))
            .expose_headers([
                HeaderName::from_static("x-request-id"),
                HeaderName::from_static("x-build-request-id"),
                header::LOCATION,
                header::RETRY_AFTER,
                header::ETAG,
                header::ACCEPT_RANGES,
                header::CONTENT_RANGE,
                header::CONTENT_DISPOSITION,
            ]);
        router
            .layer(cors)
            .layer(middleware::from_fn_with_state(self, guard))
    }

    fn check(&self, request: &Request) -> Result<(), (StatusCode, &'static str)> {
        let bytes: usize = request
            .headers()
            .iter()
            .map(|(name, value)| name.as_str().len() + value.as_bytes().len() + 4)
            .sum();
        if bytes > MAX_HEADER_BYTES {
            return Err((
                StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE,
                "headers_too_large",
            ));
        }
        let host = request
            .headers()
            .get(header::HOST)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<axum::http::uri::Authority>().ok());
        if !host
            .as_ref()
            .is_some_and(|host| self.matches_authority(host))
        {
            return Err((StatusCode::MISDIRECTED_REQUEST, "authority_mismatch"));
        }
        if request
            .uri()
            .authority()
            .is_some_and(|authority| !self.matches_authority(authority))
            || request
                .uri()
                .scheme_str()
                .is_some_and(|scheme| scheme != "https")
        {
            return Err((StatusCode::MISDIRECTED_REQUEST, "authority_mismatch"));
        }
        if request.headers().contains_key(header::CONTENT_ENCODING) {
            return Err((
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "content_encoding_unsupported",
            ));
        }
        let mut origins = request.headers().get_all(header::ORIGIN).iter();
        if origins
            .next()
            .is_some_and(|origin| !self.origins.contains(origin))
            || (request.uri().path() == assets::PATH && origins.next().is_some())
        {
            return Err((StatusCode::FORBIDDEN, "origin_forbidden"));
        }
        if request.method() == Method::OPTIONS {
            self.preflight(request)?;
        }
        Ok(())
    }

    fn matches_authority(&self, authority: &axum::http::uri::Authority) -> bool {
        !authority.as_str().contains('@')
            && authority.host().eq_ignore_ascii_case(self.authority.host())
            && authority.port_u16().unwrap_or(443) == self.authority.port_u16().unwrap_or(443)
    }

    fn preflight(&self, request: &Request) -> Result<(), (StatusCode, &'static str)> {
        let method = request
            .headers()
            .get(header::ACCESS_CONTROL_REQUEST_METHOD)
            .and_then(|value| value.to_str().ok());
        if !request.headers().contains_key(header::ORIGIN)
            || !method
                .is_some_and(|method| RESOURCE_METHODS.iter().any(|allowed| allowed == method))
        {
            return Err((StatusCode::FORBIDDEN, "preflight_forbidden"));
        }
        if let Some(headers) = request
            .headers()
            .get(header::ACCESS_CONTROL_REQUEST_HEADERS)
        {
            let names = headers
                .to_str()
                .map_err(|_| (StatusCode::FORBIDDEN, "preflight_forbidden"))?;
            if names.split(',').any(|name| {
                let name = name.trim();
                if name.eq_ignore_ascii_case("if-none-match") {
                    return !allows_if_none_match(method, request.uri().path());
                }
                !REQUEST_HEADERS
                    .iter()
                    .any(|allowed| name.eq_ignore_ascii_case(allowed))
            }) {
                return Err((StatusCode::FORBIDDEN, "preflight_forbidden"));
            }
        }
        Ok(())
    }
}

fn allows_if_none_match(method: Option<&str>, path: &str) -> bool {
    use crate::api::v2::{match_request, TASK_DETAIL_CAPABILITY};

    match method {
        Some("GET") => match_request("GET", path)
            .is_ok_and(|matched| matched.operation.id == TASK_DETAIL_CAPABILITY),
        Some("PUT") => path.starts_with("/v2/subscriptions/"),
        _ => false,
    }
}

/// Upgrade credentials require one explicit configured caller Origin in
/// addition to the listener's verified bridge authority.
pub(super) struct SocketOrigin<'a> {
    caller: &'a str,
    policy: &'a HttpPolicy,
}

impl SocketOrigin<'_> {
    pub(super) fn caller(&self) -> &str {
        self.caller
    }

    pub(super) fn matches_bridge(&self, origin: &str) -> bool {
        origin
            .strip_prefix("https://")
            .and_then(|authority| authority.parse().ok())
            .is_some_and(|authority| self.policy.matches_authority(&authority))
    }
}

pub(super) fn socket_origin(request: &Request) -> Result<SocketOrigin<'_>, Box<Response>> {
    let forbidden = || Box::new(origin_forbidden());
    let policy = request
        .extensions()
        .get::<HttpPolicy>()
        .ok_or_else(forbidden)?;
    let headers = request.headers();
    if headers.get_all(header::HOST).iter().count() != 1 {
        return Err(authority_mismatch().into());
    }
    let mut origins = headers.get_all(header::ORIGIN).iter();
    let value = origins.next().ok_or_else(forbidden)?;
    let caller = value.to_str().map_err(|_| forbidden())?;
    if origins.next().is_some()
        || !caller.starts_with("https://")
        || !policy.origins.contains(value)
    {
        return Err(forbidden());
    }
    Ok(SocketOrigin { caller, policy })
}

pub(super) fn origin_forbidden() -> Response {
    policy_refusal(StatusCode::FORBIDDEN, "origin_forbidden")
}

pub(super) fn authority_mismatch() -> Response {
    policy_refusal(StatusCode::MISDIRECTED_REQUEST, "authority_mismatch")
}

fn policy_refusal(status: StatusCode, code: &'static str) -> Response {
    (
        status,
        Json(serde_json::json!({
            "error": "HTTP request policy refused",
            "error_code": code,
            "retryable": false,
            "request_id": uuid::Uuid::new_v4().to_string(),
        })),
    )
        .into_response()
}

async fn guard(State(policy): State<HttpPolicy>, mut request: Request, next: Next) -> Response {
    let asset = request.uri().path() == assets::PATH;
    let mut response = match policy.check(&request) {
        Ok(()) => {
            request.extensions_mut().insert(policy);
            next.run(request).await
        }
        Err((status, code)) => policy_refusal(status, code),
    };
    set_cache_policy(response.headers_mut(), asset);
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if !response.headers().contains_key(header::VARY) {
        response
            .headers_mut()
            .insert(header::VARY, HeaderValue::from_static("Origin"));
    }
    response
}

fn set_cache_policy(headers: &mut axum::http::HeaderMap, asset: bool) {
    let cache_control = if asset {
        "private, no-store, no-transform"
    } else {
        "no-store"
    };
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    if asset {
        headers.insert("cdn-cache-control", HeaderValue::from_static("no-store"));
        headers.insert(
            "cloudflare-cdn-cache-control",
            HeaderValue::from_static("no-store"),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, routing::get};
    use tower::ServiceExt;

    #[tokio::test]
    async fn canonicalizes_configured_origins_for_cors() {
        let policy = HttpPolicy::new(
            "https://bridge.example",
            &[
                "HTTPS://App.Example:443/".into(),
                "https://App.Example:8443/".into(),
            ],
        )
        .unwrap();
        let router = policy.apply(Router::new().route("/", get(|| async { StatusCode::OK })));

        for method in [Method::GET, Method::OPTIONS] {
            for origin in ["https://app.example", "https://app.example:8443"] {
                let response = request(&router, &method, origin).await;
                assert_eq!(response.status(), StatusCode::OK, "{method} from {origin}");
                assert_eq!(
                    response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
                    origin
                );
            }
        }

        for origin in [
            "HTTPS://App.Example:443/",
            "https://app.example:9443",
            "https://app.example.evil",
        ] {
            let response = request(&router, &Method::GET, origin).await;
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{origin}");
            assert!(!response
                .headers()
                .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
        }
    }

    #[test]
    fn rejects_invalid_configured_origins() {
        for origin in [
            "*",
            "null",
            "http://app.example",
            "https://app.example/path",
            "https://app.example?query",
            "https://app.example#fragment",
            "https://user@app.example",
        ] {
            assert!(
                HttpPolicy::new("https://bridge.example", &[origin.into()]).is_err(),
                "{origin}"
            );
        }
    }

    #[tokio::test]
    async fn v2_task_detail_allows_conditional_get_preflight() {
        let origin = "https://app.example";
        let policy = HttpPolicy::new("https://bridge.example", &[origin.into()]).unwrap();
        let router = policy.apply(
            Router::new()
                .route("/v2/tasks/{task}", get(|| async { StatusCode::OK }))
                .route(
                    "/v2/tasks/{task}/timeline",
                    get(|| async { StatusCode::OK }),
                ),
        );
        for (path, expected) in [
            ("/v2/tasks/task-id", StatusCode::OK),
            ("/v2/tasks/task-id/timeline", StatusCode::FORBIDDEN),
        ] {
            let response = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::OPTIONS)
                        .uri(path)
                        .header(header::HOST, "bridge.example")
                        .header(header::ORIGIN, origin)
                        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "GET")
                        .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "if-none-match")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), expected, "{path}");
            if expected == StatusCode::OK {
                assert!(response.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS]
                    .to_str()
                    .unwrap()
                    .split(',')
                    .any(|name| name.trim() == "if-none-match"));
            }
        }
    }

    async fn request(router: &Router, method: &Method, origin: &str) -> Response {
        let mut request = axum::http::Request::builder()
            .method(method)
            .uri("/")
            .header(header::HOST, "bridge.example")
            .header(header::ORIGIN, origin);
        if method == Method::OPTIONS {
            request = request.header(header::ACCESS_CONTROL_REQUEST_METHOD, Method::GET.as_str());
        }
        router
            .clone()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap()
    }
}
