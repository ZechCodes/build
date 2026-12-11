//! `PATCH /v1/sessions/{id}`: a bearer hosted verifies afresh, of the opening's
//! exact binding, renews the opening's lifecycle authority. Its live stream and
//! event pushes follow that authority, so renewal is the only way past the
//! first grant; a refused or late renewal leaves the existing deadline alone,
//! and an expired lifecycle stays ended.
use std::sync::{atomic::Ordering, Arc};

use axum::{
    body::Body,
    extract::{Path, State},
    http::{header::CONTENT_TYPE, HeaderValue, Request, StatusCode},
    response::Response,
};
use tokio::time::Instant;

use super::{
    auth_refusal, bearer, opening_body, refusal, request_source, HttpResult, HttpState,
    VerifiedAuthority,
};
use crate::execution::session::SessionLease;
use crate::http::listener::OutputAuthority;

type Check = Arc<dyn Fn() -> bool + Send + Sync>;
type Deadline = Arc<dyn Fn() -> Instant + Send + Sync>;

/// The opening's lifecycle fences, re-read on every poll so renewal moves them.
pub(super) fn lifecycle_fences(session: &SessionLease) -> (Check, Deadline) {
    let lifecycle = session.authorization();
    let deadline = lifecycle.clone();
    (
        Arc::new(move || lifecycle.is_valid()),
        Arc::new(move || deadline.deadline().unwrap_or_else(Instant::now)),
    )
}

pub(super) async fn renew(
    Path(session_id): Path<String>,
    State(state): State<HttpState>,
    request: Request<Body>,
) -> Response {
    renewed(&state, &session_id, request)
        .await
        .unwrap_or_else(|error| *error)
}

async fn renewed(
    state: &HttpState,
    session_id: &str,
    request: Request<Body>,
) -> HttpResult<Response> {
    let unauthorized = || refusal(StatusCode::UNAUTHORIZED, "invalid_credential");
    if !state.accepting.load(Ordering::SeqCst) {
        return Err(unauthorized().into());
    }
    let bearer = bearer(request.headers()).ok_or_else(unauthorized)?;
    // An unverified bearer changes nothing: hosted revocation reaches the
    // opening through the revoked token's own grants, not through this reply.
    let authority = state
        .verifier
        .revalidate(
            bearer,
            request_source(request.extensions()),
            has_live_opening(state, session_id),
        )
        .await
        .map_err(auth_refusal)?;
    authority
        .ensure_scope("bridge:read")
        .map_err(auth_refusal)?;
    let output = request
        .extensions()
        .get::<OutputAuthority>()
        .cloned()
        .ok_or_else(|| refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable"))?;
    let (mounted, generation) = {
        let openings = state.openings.lock().unwrap();
        match openings.get(session_id) {
            Some(opening) if opening.identity == authority.identity => {
                (opening.session.clone(), opening.generation.clone())
            }
            _ => return Err(refusal(StatusCode::NOT_FOUND, "not_found").into()),
        }
    };
    let session = resume(state, &mounted, &authority)?;
    let greeting = state
        .execution
        .greeting(&session)
        .map_err(|_| unauthorized())?;
    // A renewal that lost a race to a later one reports the deadline in force.
    let in_force = session
        .authorization()
        .deadline()
        .unwrap_or(authority.deadline);
    let body = opening_body(state, session_id, &generation, greeting, in_force);
    let encoded = serde_json::to_vec(&body).expect("the opening is plain JSON");
    let (check, deadline) = lifecycle_fences(&session);
    let ticket = output.bind(check, deadline, session.opening().clone());
    let mut response = Response::new(Body::from(crate::http::body::authority_bytes(
        encoded, ticket,
    )));
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    Ok(response)
}

fn has_live_opening(state: &HttpState, session_id: &str) -> bool {
    // The random session ID is issued only to a verified caller. It qualifies
    // a rotated bearer for verification capacity; it grants no authority.
    let session = state
        .openings
        .lock()
        .unwrap()
        .get(session_id)
        .map(|opening| opening.session.clone());
    session.is_some_and(|session| session.authorization().is_valid())
}

fn resume(
    state: &HttpState,
    mounted: &SessionLease,
    authority: &VerifiedAuthority,
) -> HttpResult<SessionLease> {
    let resume = || {
        if !state.accepting.load(Ordering::SeqCst) {
            return Err(refusal(StatusCode::UNAUTHORIZED, "invalid_credential").into());
        }
        state
            .execution
            .sessions()
            .resume(authority.caller(), mounted.id())
            .ok()
            .filter(|session| session.opening().is(mounted.opening()))
            .ok_or_else(|| refusal(StatusCode::UNAUTHORIZED, "invalid_credential").into())
    };
    match &state.terminal_tickets {
        Some(tickets) => tickets.renew(authority, resume),
        None => resume(),
    }
}
