//! Account-bound HTTP authority, minted exclusively from the configured hosted API.
//!
//! Bearers live only in an outstanding request. The bounded cache holds their
//! SHA-256 digests and verified evidence; domain handlers receive neither.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::sync::{watch, Notify, OwnedSemaphorePermit};
use tokio::time::Instant;

use super::discovery::DeviceProofSigner;
use crate::execution::session::AuthorizationLease;

#[path = "auth/admission.rs"]
mod admission;
#[path = "auth/cache.rs"]
mod cache;
#[path = "auth/client.rs"]
mod client;
#[path = "auth/established.rs"]
mod established;
#[path = "auth/grant.rs"]
mod grant;

use admission::{
    AdmissionLimit, AdmissionPermit, Lane, UnknownSources, UNKNOWN_NETWORK_LIMIT,
    UNKNOWN_QUEUE_LIMIT,
};
#[cfg(test)]
use client::hex_digest;
pub(super) use client::token_digest;
use client::validate_destination;
use established::EstablishedBearers;
use grant::{Evidence, TokenState};
pub use grant::{HttpGrantBinding, VerifiedHttpGrant};

pub(super) type OpeningRenewalPermit = Arc<OwnedSemaphorePermit>;

pub(super) enum VerificationMode {
    Cached,
    Fresh,
    GrantRefresh,
    OpeningRenewal(OpeningRenewalPermit),
}

const CACHE_LIMIT: usize = 1024;
const NETWORK_LIMIT: usize = 8;
const WAITER_LIMIT: usize = 64;
const NETWORK_DEADLINE: Duration = Duration::from_secs(2);
const FRESHNESS: Duration = Duration::from_secs(30);
const REFRESH_AFTER: Duration = Duration::from_secs(20);
const RESPONSE_LIMIT: usize = 16 * 1024;
const TOKEN_LIMIT: usize = 2048;

/// How long hosted evidence stays fresh. Production always uses
/// `FRESHNESS`/`REFRESH_AFTER`; only `#[cfg(test)]` code can shorten them.
#[derive(Clone, Copy)]
struct Freshness {
    window: Duration,
    refresh_after: Duration,
}

impl Freshness {
    const PRODUCTION: Self = Self {
        window: FRESHNESS,
        refresh_after: REFRESH_AFTER,
    };
}

type TokenDigest = [u8; 32];
type Verification = Result<Arc<Evidence>, AuthError>;
type Pending = watch::Receiver<Option<Verification>>;
type FindOpening = dyn Fn(&HttpGrantBinding) -> Option<AuthorizationLease> + Send + Sync;

/// Deliberately contains no upstream error, URL, response body or credential.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AuthError {
    InvalidCredential,
    Expired,
    Closed,
    BindingMismatch,
    ForbiddenScope,
    Unavailable,
    /// Only a failed network lookup, never a local error or invalid reply.
    IssuerOutage,
    Overloaded,
    InvalidConfiguration,
}

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidCredential => "invalid HTTP credential",
            Self::Expired => "HTTP authorization expired",
            Self::Closed => "HTTP authorization closed",
            Self::BindingMismatch => "HTTP authorization binding changed",
            Self::ForbiddenScope => "HTTP scope denied",
            Self::Unavailable | Self::IssuerOutage => "hosted authorization unavailable",
            Self::Overloaded => "HTTP authorization capacity exceeded",
            Self::InvalidConfiguration => "invalid hosted authorization configuration",
        })
    }
}

impl std::error::Error for AuthError {}

// Kept private: only the configured paired-device signer can authenticate the
// production verifier. Tests substitute a signer without production bypasses.
trait AssertionSigner: Send + Sync {
    fn issuer(&self) -> &str;
    fn device_id(&self) -> &str;
    fn origin(&self) -> &str;
    fn option_id(&self) -> Option<&str> {
        None
    }
    fn endpoint_epoch(&self) -> &str;
    fn introspection_url(&self) -> String;
    fn assertion(&self, token_hash: &str, now: u64) -> Result<String, AuthError>;
}

impl AssertionSigner for DeviceProofSigner {
    fn issuer(&self) -> &str {
        self.issuer()
    }
    fn device_id(&self) -> &str {
        self.device_id()
    }
    fn origin(&self) -> &str {
        self.origin()
    }
    fn option_id(&self) -> Option<&str> {
        self.option_id()
    }
    fn endpoint_epoch(&self) -> &str {
        self.endpoint_epoch()
    }
    fn introspection_url(&self) -> String {
        self.introspection_url()
    }
    fn assertion(&self, hash: &str, now: u64) -> Result<String, AuthError> {
        self.introspection_assertion(hash, now)
            .map_err(|_| AuthError::Unavailable)
    }
}

#[derive(Clone)]
pub struct HttpAuthVerifier {
    inner: Arc<VerifierInner>,
}

struct VerifierInner {
    closed: Arc<AtomicBool>,
    authority_changed: Arc<Notify>,
    signer: Arc<dyn AssertionSigner>,
    client: reqwest::Client,
    cache: Mutex<HashMap<TokenDigest, CacheEntry>>,
    established: Mutex<EstablishedBearers>,
    find_opening: OnceLock<Box<FindOpening>>,
    network: AdmissionLimit,
    waiters: AdmissionLimit,
    jobs: AdmissionLimit,
    unknown_sources: Mutex<UnknownSources>,
    freshness: Freshness,
}

struct CacheEntry {
    // Preserve the shared revocation flag while a continued Opening uses it.
    // This never changes the freshness of reusable evidence.
    retain_until: Option<Instant>,
    state: Arc<TokenState>,
    evidence: Option<Arc<Evidence>>,
    expected_binding: Option<HttpGrantBinding>,
    pending: Option<Pending>,
}

enum Prepared {
    Ready(Arc<Evidence>),
    Pending(Pending, AdmissionPermit),
}

impl HttpAuthVerifier {
    /// The destination comes exclusively from the approved device configuration.
    pub fn new(signer: Arc<DeviceProofSigner>) -> Result<Self, AuthError> {
        validate_destination(signer.as_ref())?;
        let client = reqwest::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .referer(false)
            .connect_timeout(NETWORK_DEADLINE)
            .timeout(NETWORK_DEADLINE)
            .build()
            .map_err(|_| AuthError::InvalidConfiguration)?;
        Ok(Self::configured(signer, client))
    }

    fn configured(signer: Arc<dyn AssertionSigner>, client: reqwest::Client) -> Self {
        Self {
            inner: Arc::new(VerifierInner {
                closed: Arc::new(AtomicBool::new(false)),
                authority_changed: Arc::default(),
                signer,
                client,
                cache: Mutex::new(HashMap::new()),
                established: Mutex::default(),
                find_opening: OnceLock::new(),
                network: AdmissionLimit::new(NETWORK_LIMIT, UNKNOWN_NETWORK_LIMIT),
                waiters: AdmissionLimit::new(WAITER_LIMIT, UNKNOWN_QUEUE_LIMIT),
                jobs: AdmissionLimit::new(WAITER_LIMIT, UNKNOWN_QUEUE_LIMIT),
                unknown_sources: Mutex::default(),
                freshness: Freshness::PRODUCTION,
            }),
        }
    }

    /// Immediately fence every grant and in-flight lookup when HTTP is disabled
    /// or its configured endpoint is replaced. This verifier cannot be reopened.
    pub fn close(&self) {
        self.inner.closed.store(true, Ordering::Release);
        if let Ok(mut established) = self.inner.established.lock() {
            *established = EstablishedBearers::default();
        }
        self.inner.authority_changed.notify_waiters();
    }

    pub(super) fn find_live_openings(
        &self,
        find: impl Fn(&HttpGrantBinding) -> Option<AuthorizationLease> + Send + Sync + 'static,
    ) {
        let _ = self.inner.find_opening.set(Box::new(find));
    }

    pub(super) fn remember_opening(
        &self,
        opening: AuthorizationLease,
        matches_binding: impl Fn(&HttpGrantBinding) -> bool,
    ) {
        let Ok(cache) = self.inner.cache.lock() else {
            return;
        };
        let Ok(mut established) = self.inner.established.lock() else {
            return;
        };
        if self.inner.closed.load(Ordering::Acquire) || !opening.is_valid() {
            return;
        }
        let now = Instant::now();
        for evidence in cache.values().filter_map(|entry| entry.evidence.as_ref()) {
            if evidence.deadline > now && matches_binding(&evidence.binding) {
                established.remember(evidence, opening.clone());
            }
        }
    }

    pub async fn verify(&self, token: &str) -> Result<VerifiedHttpGrant, AuthError> {
        self.verify_from(token, None, VerificationMode::Cached)
            .await
    }

    /// Verifies afresh with hosted, never from cached evidence: how a live
    /// opening renews. A hosted refusal revokes every grant from this token.
    pub async fn revalidate(&self, token: &str) -> Result<VerifiedHttpGrant, AuthError> {
        self.verify_from(token, None, VerificationMode::Fresh).await
    }

    pub(super) async fn verify_from(
        &self,
        token: &str,
        source: Option<IpAddr>,
        mode: VerificationMode,
    ) -> Result<VerifiedHttpGrant, AuthError> {
        VerifiedHttpGrant::mint(self.evidence(token, source, mode).await?)
    }

    /// Proactively call at `refresh_at()`, including with a rotated family token.
    /// Failure leaves only the original, unchanged hard deadline in force.
    pub async fn refresh(
        &self,
        grant: &VerifiedHttpGrant,
        token: &str,
    ) -> Result<VerifiedHttpGrant, AuthError> {
        grant.check()?;
        {
            let previous = grant
                .lease
                .evidence
                .lock()
                .map_err(|_| AuthError::Unavailable)?;
            if !Arc::ptr_eq(&previous.token_state.verifier_closed, &self.inner.closed) {
                return Err(AuthError::BindingMismatch);
            }
        }
        let evidence = self
            .evidence(token, None, VerificationMode::GrantRefresh)
            .await?;
        if evidence.binding != grant.binding {
            grant.close();
            return Err(AuthError::BindingMismatch);
        }
        let mut previous = grant
            .lease
            .evidence
            .lock()
            .map_err(|_| AuthError::Unavailable)?;
        grant.check_evidence(&previous)?;
        if evidence.token_state.revoked.load(Ordering::Acquire)
            || Instant::now() >= evidence.deadline
        {
            return Err(AuthError::Expired);
        }
        *previous = evidence;
        Ok(grant.clone())
    }
}

#[cfg(test)]
#[path = "auth/tests.rs"]
mod tests;
