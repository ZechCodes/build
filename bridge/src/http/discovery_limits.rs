//! Public proof signing is bounded independently from protected execution.
use std::collections::VecDeque;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::Duration;
use tokio::time::Instant;

use super::source_budget::{SourceBudget, SourceLimits};

const WINDOW: Duration = Duration::from_secs(60);
const REQUEST_LIMITS: SourceLimits = SourceLimits {
    per_source: 10,
    per_ipv6_site: 20,
    per_prefix: 40,
    max_prefixes: 1024,
    window: WINDOW,
};
const PROOF_LIMITS: SourceLimits = SourceLimits {
    per_source: 4,
    per_ipv6_site: 4,
    per_prefix: 4,
    max_prefixes: 128,
    window: WINDOW,
};
pub(super) const DEVICE_REQUESTS: usize = 600;
const _: () = assert!(PROOF_LIMITS.per_prefix * PROOF_LIMITS.max_prefixes < DEVICE_REQUESTS);

#[derive(Default)]
pub struct DiscoveryLimiter(Mutex<State>);

struct State {
    requests: SourceBudget,
    proofs: SourceBudget,
    device: VecDeque<Instant>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            requests: SourceBudget::new(REQUEST_LIMITS),
            proofs: SourceBudget::new(PROOF_LIMITS),
            device: VecDeque::new(),
        }
    }
}

impl DiscoveryLimiter {
    /// Bound unauthenticated work before reading a request body.
    pub fn admit_source(&self, peer: IpAddr) -> Option<IpAddr> {
        let source = super::source_bucket(peer);
        let mut state = self.0.lock().unwrap();
        let now = Instant::now();
        state.requests.admit(Some(source), now).then_some(source)
    }

    /// Bound signing attempts after validation and replay checks.
    pub fn admit_proof(&self, source: IpAddr) -> bool {
        let mut state = self.0.lock().unwrap();
        let now = Instant::now();
        while state
            .device
            .front()
            .is_some_and(|time| now.duration_since(*time) >= WINDOW)
        {
            state.device.pop_front();
        }
        if state.device.len() >= DEVICE_REQUESTS || !state.proofs.admit(Some(source), now) {
            return false;
        }
        state.device.push_back(now);
        true
    }
}
