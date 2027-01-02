//! Every PATCH asks the issuer. If it is down, only the live Opening's
//! exact credential can carry it until the next check. The ordinary verifier
//! cache never grants this exception to a new session or another Opening.
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

use axum::{
    body::Body,
    extract::{Path, State},
    http::{header::CONTENT_TYPE, HeaderValue, Request, StatusCode},
    response::Response,
};
use tokio::time::Instant;

use super::{
    auth_refusal, bearer, opening_body, refusal, request_source, AuthError, HttpResult, HttpState,
    LegacyVoiceOffer, OpeningRenewalPermit, VerifiedAuthority,
};
use crate::execution::session::SessionLease;
use crate::http::auth::token_digest;
use crate::http::listener::OutputAuthority;

pub(super) const MAX_OPENING_RENEWALS: usize = 2;

type Check = Arc<dyn Fn() -> bool + Send + Sync>;
type Deadline = Arc<dyn Fn() -> Instant + Send + Sync>;

/// Serialize installation (not network I/O) so a late outage cannot
/// switch an Opening back to a credential that has since been replaced.
pub(super) struct OpeningCredential {
    current: VerifiedAuthority,
    continued: bool,
}

impl OpeningCredential {
    pub(super) fn new(authority: &VerifiedAuthority) -> Self {
        Self {
            current: authority.clone(),
            continued: false,
        }
    }

    fn during_outage(
        &self,
        state: &HttpState,
        bearer: &str,
    ) -> Result<VerifiedAuthority, AuthError> {
        let digest = token_digest(bearer)?;
        if digest != self.current.credential_digest || !self.current.is_live() {
            return Err(AuthError::Unavailable);
        }
        let authority = state.verifier.continue_opening(digest)?;
        if !self.current.same_credential(&authority) {
            return Err(AuthError::BindingMismatch);
        }
        Ok(authority)
    }
}

/// Only session-bound requests can read the private continuation. PATCH
/// always goes back to the issuer, and POST /v1/sessions never comes here.
pub(super) fn continued_authority(
    state: &HttpState,
    id: &str,
    bearer: &str,
) -> Option<VerifiedAuthority> {
    let credential = state.openings.lock().unwrap().get(id)?.credential.clone();
    let held = credential.lock().unwrap();
    (held.continued
        && held.current.credential_digest == token_digest(bearer).ok()?
        && held.current.is_live())
    .then(|| held.current.clone())
}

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
    let result = state
        .verifier
        .revalidate(
            bearer,
            request_source(request.extensions()),
            reserve_renewal(state, session_id).map_err(auth_refusal)?,
        )
        .await;
    let verified = match result {
        Ok(authority) => Some(authority),
        Err(AuthError::IssuerOutage) => None,
        Err(error) => return Err(auth_refusal(error).into()),
    };
    let output = request
        .extensions()
        .get::<OutputAuthority>()
        .cloned()
        .ok_or_else(|| refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable"))?;
    let (mounted, generation, voice_scope, legacy_voice, credential, streams) = {
        let openings = state.openings.lock().unwrap();
        match openings.get(session_id) {
            Some(opening)
                if verified
                    .as_ref()
                    .is_none_or(|a| a.identity == opening.identity) =>
            {
                (
                    opening.session.clone(),
                    opening.generation.clone(),
                    opening.voice_scope.clone(),
                    opening.legacy_voice.clone(),
                    opening.credential.clone(),
                    opening.streams.clone(),
                )
            }
            _ => return Err(refusal(StatusCode::NOT_FOUND, "not_found").into()),
        }
    };
    if verified
        .as_ref()
        .is_some_and(|authority| authority.ensure_scope("bridge:read").is_err())
    {
        streams.close_when(|stream| stream.event_socket().is_some());
        return Err(auth_refusal(AuthError::ForbiddenScope).into());
    }
    let (session, authority) =
        install(state, &mounted, &voice_scope, &credential, verified, bearer)?;
    let greeting = state
        .execution
        .greeting(&session)
        .map_err(|_| unauthorized())?;
    // A renewal that lost a race to a later one reports the deadline in force.
    let in_force = session
        .authorization()
        .deadline()
        .unwrap_or(authority.deadline);
    let (body, _) = opening_body(
        state,
        session_id,
        &generation,
        greeting,
        in_force,
        &authority,
        LegacyVoiceOffer::Pinned(legacy_voice.as_ref()),
    );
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

fn install(
    state: &HttpState,
    mounted: &SessionLease,
    voice_scope: &AtomicBool,
    credential: &Mutex<OpeningCredential>,
    verified: Option<VerifiedAuthority>,
    bearer: &str,
) -> HttpResult<(SessionLease, VerifiedAuthority)> {
    let mut held = credential.lock().unwrap();
    let continued = verified.is_none();
    let authority = match verified {
        Some(authority) => authority,
        None => held.during_outage(state, bearer).map_err(auth_refusal)?,
    };
    authority
        .ensure_scope("bridge:read")
        .map_err(auth_refusal)?;
    let session = resume(
        state,
        mounted,
        &authority,
        voice_scope,
        held.continued && !continued,
    )?;
    if session.authorization().deadline() == Some(authority.deadline) {
        held.current = authority.clone();
        held.continued = continued;
    }
    Ok((session, authority))
}

fn reserve_renewal(
    state: &HttpState,
    session_id: &str,
) -> Result<Option<OpeningRenewalPermit>, AuthError> {
    // The random session ID qualifies a rotated bearer for capacity only.
    // This cap leaves capacity for other Openings even if that ID leaks.
    let opening = state
        .openings
        .lock()
        .unwrap()
        .get(session_id)
        .map(|opening| (opening.session.clone(), opening.renewal_slots.clone()));
    let Some((_, slots)) = opening.filter(|(session, _)| session.authorization().is_valid()) else {
        return Ok(None);
    };
    let permit = slots
        .try_acquire_owned()
        .map_err(|_| AuthError::Overloaded)?;
    Ok(Some(Arc::new(permit)))
}

fn resume(
    state: &HttpState,
    mounted: &SessionLease,
    authority: &VerifiedAuthority,
    voice_scope: &AtomicBool,
    after_outage: bool,
) -> HttpResult<SessionLease> {
    let resume = || {
        if !state.accepting.load(Ordering::SeqCst) {
            return Err(refusal(StatusCode::UNAUTHORIZED, "invalid_credential").into());
        }
        let sessions = state.execution.sessions();
        if after_outage {
            sessions.resume_after_outage(authority.caller(), mounted.id())
        } else {
            sessions.resume(authority.caller(), mounted.id())
        }
        .ok()
        .filter(|session| session.opening().is(mounted.opening()))
        .ok_or_else(|| refusal(StatusCode::UNAUTHORIZED, "invalid_credential").into())
    };
    match (&state.voice, state.terminal_tickets.as_deref()) {
        (Some(voice), terminal) => voice
            .tickets
            .renew(authority, voice_scope, terminal, resume),
        (None, Some(terminal)) => terminal.renew(authority, resume, |_| {}),
        (None, None) => resume(),
    }
}
