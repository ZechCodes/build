//! Public proof signing is bounded independently from protected execution.
use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::Duration;
use tokio::time::Instant;

const WINDOW: Duration = Duration::from_secs(60);
const SOURCE_REQUESTS: usize = 10;
const MAX_REQUEST_SOURCES: usize = 1024;
const SOURCE_PROOFS: usize = 4;
const MAX_SIGNING_SOURCES: usize = 128;
pub(super) const DEVICE_REQUESTS: usize = 600;
const _: () = assert!(SOURCE_PROOFS * MAX_SIGNING_SOURCES < DEVICE_REQUESTS);

#[derive(Default)]
pub struct DiscoveryLimiter(Mutex<State>);

#[derive(Default)]
struct State {
    requests: HashMap<IpAddr, VecDeque<Instant>>,
    proofs: HashMap<IpAddr, VecDeque<Instant>>,
    device: VecDeque<Instant>,
}

impl DiscoveryLimiter {
    /// Bound unauthenticated work before reading a request body.
    pub fn admit_source(&self, peer: IpAddr) -> Option<IpAddr> {
        let source = super::source_bucket(peer);
        let mut state = self.0.lock().unwrap();
        let now = Instant::now();
        admit_for_source(
            &mut state.requests,
            source,
            now,
            SOURCE_REQUESTS,
            MAX_REQUEST_SOURCES,
        )
        .then_some(source)
    }

    /// Bound signing attempts after validation and replay checks.
    pub fn admit_proof(&self, source: IpAddr) -> bool {
        let mut state = self.0.lock().unwrap();
        let now = Instant::now();
        trim(&mut state.device, now);
        if state.device.len() >= DEVICE_REQUESTS
            || !admit_for_source(
                &mut state.proofs,
                source,
                now,
                SOURCE_PROOFS,
                MAX_SIGNING_SOURCES,
            )
        {
            return false;
        }
        state.device.push_back(now);
        true
    }
}

fn admit_for_source(
    sources: &mut HashMap<IpAddr, VecDeque<Instant>>,
    source: IpAddr,
    now: Instant,
    request_limit: usize,
    source_limit: usize,
) -> bool {
    if sources.len() >= source_limit && !sources.contains_key(&source) {
        sources.retain(|_, requests| {
            requests
                .back()
                .is_some_and(|latest| now.duration_since(*latest) < WINDOW)
        });
        if sources.len() >= source_limit {
            return false;
        }
    }
    let requests = sources.entry(source).or_default();
    trim(requests, now);
    if requests.len() >= request_limit {
        return false;
    }
    requests.push_back(now);
    true
}

fn trim(requests: &mut VecDeque<Instant>, now: Instant) {
    while requests
        .front()
        .is_some_and(|time| now.duration_since(*time) >= WINDOW)
    {
        requests.pop_front();
    }
}
