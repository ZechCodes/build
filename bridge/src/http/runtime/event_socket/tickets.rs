use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use aws_lc_rs::rand::{SecureRandom, SystemRandom};
use axum::{
    body::Body,
    http::{header, Request, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::time::Instant;

use crate::{
    execution::session::RequestAuthorization,
    http::{listener::OutputAuthority, policy},
};

use super::super::{
    auth_refusal, bearer, body_refusal, grant_expiry, resource_session_id, resume_resource_opening,
    subscriptions::{stream_refusal, subscription_header, Streams},
    HttpResult, HttpState, VerifiedAuthority, LIFECYCLE_BYTES,
};
use crate::{execution::session::SessionLease, http::stream_slot::StreamError};

pub(super) const PATH: &str = "/v2/event-tickets";
const LIFETIME: Duration = Duration::from_secs(15);
const ISSUE_REFILL: Duration = Duration::from_secs(1);
const FAMILY_LIMIT: usize = 8;
const GLOBAL_LIMIT: usize = 128;

#[derive(Default)]
pub(in crate::http::runtime) struct Tickets(Mutex<Registry>);

#[derive(Default)]
struct Registry {
    pending: HashMap<[u8; 32], Ticket>,
    refill: HashMap<String, Instant>,
}

pub(super) struct Ticket {
    pub(super) session: SessionLease,
    pub(super) streams: Arc<Streams>,
    pub(super) authorization: RequestAuthorization,
    pub(super) predecessor: Option<String>,
    pub(super) carried_data: bool,
    authority: VerifiedAuthority,
    origin: String,
    expires: Instant,
}

impl Ticket {
    pub(super) fn valid(&self) -> bool {
        Instant::now() < self.expires
            && self.authorization.is_valid()
            && self.session.authorization().is_valid()
    }
}

impl Registry {
    fn reap(&mut self, now: Instant) {
        self.pending.retain(|_, ticket| ticket.valid());
        self.refill.retain(|_, next| *next > now);
    }

    fn charge(&mut self, family: &str, now: Instant) -> HttpResult<()> {
        let full_at = match self.refill.get(family) {
            Some(previous) => *previous + ISSUE_REFILL,
            None if self.refill.len() < super::super::MAX_OPENINGS => now + ISSUE_REFILL,
            None => return Err(super::overloaded()),
        };
        if full_at > now + ISSUE_REFILL * FAMILY_LIMIT as u32 {
            return Err(super::overloaded());
        }
        self.refill.insert(family.to_owned(), full_at);
        Ok(())
    }
}

impl Tickets {
    fn issue(&self, ticket: Ticket) -> HttpResult<String> {
        let mut registry = self.0.lock().unwrap();
        let now = Instant::now();
        registry.reap(now);
        if !ticket.valid() {
            return Err(super::unauthorized());
        }
        let family = &ticket.authority.identity.family_id;
        let previous = registry
            .pending
            .iter()
            .find(|(_, old)| old.session.opening().is(ticket.session.opening()))
            .map(|(digest, _)| *digest);
        let family_pending = registry
            .pending
            .values()
            .filter(|old| old.authority.identity.family_id == *family)
            .count();
        if previous.is_none()
            && (registry.pending.len() >= GLOBAL_LIMIT || family_pending >= FAMILY_LIMIT)
        {
            return Err(super::overloaded());
        }
        registry.charge(family, now)?;
        let mut raw = [0; 32];
        SystemRandom::new()
            .fill(&mut raw)
            .map_err(|_| super::unavailable())?;
        let digest = Sha256::digest(raw).into();
        if registry.pending.contains_key(&digest) {
            return Err(super::unavailable());
        }
        if let Some(previous) = previous {
            registry.pending.remove(&previous);
        }
        registry.pending.insert(digest, ticket);
        Ok(URL_SAFE_NO_PAD.encode(raw))
    }

    pub(super) fn redeem<T>(
        &self,
        raw: &[u8; 32],
        origin: policy::SocketOrigin<'_>,
        admit: impl FnOnce(&Ticket, &str) -> HttpResult<T>,
    ) -> HttpResult<T> {
        let mut registry = self.0.lock().unwrap();
        registry.reap(Instant::now());
        let digest: [u8; 32] = Sha256::digest(raw).into();
        let ticket = registry
            .pending
            .get(&digest)
            .ok_or_else(super::unauthorized)?;
        if !origin.matches_bridge(&ticket.authority.identity.origin) {
            return Err(policy::authority_mismatch().into());
        }
        if origin.caller() != ticket.origin {
            return Err(policy::origin_forbidden().into());
        }
        let result = admit(ticket, &ticket.authority.identity.family_id);
        // Capacity and authority are checked before publishing. A successful
        // publication spends the ticket while the same registry is locked.
        if result.is_ok() {
            registry.pending.remove(&digest);
        }
        result
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Offer {
    #[serde(default)]
    changed_data: bool,
}

pub(super) async fn issue(state: &HttpState, request: Request<Body>) -> HttpResult<Response> {
    if !state.accepting.load(std::sync::atomic::Ordering::Acquire) {
        return Err(super::unavailable());
    }
    if request.uri().query().is_some() {
        return Err(super::invalid());
    }
    let origin = policy::socket_origin(&request)?;
    let bearer = bearer(request.headers()).ok_or_else(super::unauthorized)?;
    let session_id = resource_session_id(request.headers())?;
    let authority = state
        .verify_bearer(bearer, session_id, request.extensions())
        .await
        .map_err(auth_refusal)?;
    authority
        .ensure_scope("bridge:read")
        .map_err(auth_refusal)?;
    if !origin.matches_bridge(&authority.identity.origin) {
        return Err(policy::authority_mismatch().into());
    }
    let opening =
        resume_resource_opening(state, session_id, &authority).map_err(super::session_refusal)?;
    let caller_origin = origin.caller().to_owned();
    let predecessor = subscription_header(request.headers())?.map(str::to_owned);
    let output = request
        .extensions()
        .get::<OutputAuthority>()
        .cloned()
        .ok_or_else(super::unavailable)?;
    let expires = authority.deadline.min(Instant::now() + LIFETIME);
    let body = crate::http::body::read_json_authorized(
        request.into_body(),
        LIFECYCLE_BYTES,
        expires,
        || opening.authorization.is_valid(),
    )
    .await
    .map_err(body_refusal)?;
    let offer: Offer = serde_json::from_value(body).map_err(|_| super::invalid())?;
    if !opening.streams.matches(predecessor.as_deref()) {
        return Err(stream_refusal(StreamError::Replaced));
    }
    let token = state.event_tickets.issue(Ticket {
        session: opening.session.clone(),
        streams: opening.streams,
        authorization: opening.authorization.clone(),
        authority,
        origin: caller_origin,
        expires,
        predecessor,
        carried_data: offer.changed_data,
    })?;
    let authorization = opening.authorization;
    let fence = output.bind(
        Arc::new(move || authorization.is_valid()),
        Arc::new(move || expires),
        opening.session.opening().clone(),
    );
    let encoded = serde_json::to_vec(&json!({
        "path": crate::http::listener::terminal_upgrade::EVENTS_PATH,
        "ticket": token,
        "expires_at": grant_expiry(expires),
    }))
    .expect("ticket is plain JSON");
    let body = Body::from(crate::http::body::authority_bytes(encoded, fence));
    Ok((
        StatusCode::CREATED,
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body,
    )
        .into_response())
}
