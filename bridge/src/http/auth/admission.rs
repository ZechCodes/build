use std::{net::IpAddr, sync::Arc, time::Duration};

use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    time::Instant,
};

use super::AuthError;
use crate::http::source_budget::{SourceBudget, SourceLimits};

pub(super) const UNKNOWN_QUEUE_LIMIT: usize = 48;
pub(super) const UNKNOWN_NETWORK_LIMIT: usize = 5;
const SOURCE_WINDOW: Duration = Duration::from_secs(10);
const SOURCE_LIMIT: usize = 16;
const IPV6_SITE_LIMIT: usize = 32;
const PREFIX_LIMIT: usize = 64;
const MAX_PREFIXES: usize = 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Lane {
    Established,
    Unknown,
}

/// Unknown work must hold both permits. Established work may use any free
/// slot in the total pool, including the capacity unknown work cannot reach.
pub(super) struct AdmissionLimit {
    total: Arc<Semaphore>,
    unknown: Arc<Semaphore>,
}

pub(super) struct AdmissionPermit {
    _total: OwnedSemaphorePermit,
    _unknown: Option<OwnedSemaphorePermit>,
}

impl AdmissionLimit {
    pub(super) fn new(total: usize, unknown: usize) -> Self {
        Self {
            total: Arc::new(Semaphore::new(total)),
            unknown: Arc::new(Semaphore::new(unknown)),
        }
    }

    pub(super) fn try_acquire(&self, lane: Lane) -> Result<AdmissionPermit, AuthError> {
        let unknown = (lane == Lane::Unknown)
            .then(|| self.unknown.clone().try_acquire_owned())
            .transpose()
            .map_err(|_| AuthError::Overloaded)?;
        let total = self
            .total
            .clone()
            .try_acquire_owned()
            .map_err(|_| AuthError::Overloaded)?;
        Ok(AdmissionPermit {
            _total: total,
            _unknown: unknown,
        })
    }

    pub(super) async fn acquire(&self, lane: Lane) -> Result<AdmissionPermit, AuthError> {
        let unknown = match lane {
            Lane::Established => None,
            Lane::Unknown => Some(
                self.unknown
                    .clone()
                    .acquire_owned()
                    .await
                    .map_err(|_| AuthError::Unavailable)?,
            ),
        };
        let total = self
            .total
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| AuthError::Unavailable)?;
        Ok(AdmissionPermit {
            _total: total,
            _unknown: unknown,
        })
    }

    #[cfg(test)]
    pub(super) fn available(&self) -> usize {
        self.total.available_permits()
    }
}

pub(super) struct UnknownSources {
    started: Instant,
    budget: SourceBudget,
}

impl Default for UnknownSources {
    fn default() -> Self {
        Self {
            started: Instant::now(),
            budget: SourceBudget::new(SourceLimits {
                per_source: SOURCE_LIMIT,
                per_ipv6_site: IPV6_SITE_LIMIT,
                per_prefix: PREFIX_LIMIT,
                max_prefixes: MAX_PREFIXES,
                window: SOURCE_WINDOW,
            }),
        }
    }
}

impl UnknownSources {
    /// The listener supplies the source identity. Missing source metadata
    /// shares one bucket.
    pub(super) fn admit(&mut self, source: Option<IpAddr>, now: Instant) -> Result<(), AuthError> {
        if now.duration_since(self.started) >= SOURCE_WINDOW {
            self.started = now;
            self.budget.clear();
        }
        self.budget
            .admit(source, now)
            .then_some(())
            .ok_or(AuthError::Overloaded)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_windows_bound_each_peer_and_the_number_of_tracked_prefixes() {
        let mut sources = UnknownSources::default();
        let now = Instant::now();
        for _ in 0..SOURCE_LIMIT {
            assert_eq!(
                sources.admit(Some("192.0.2.1".parse().unwrap()), now),
                Ok(())
            );
        }
        assert_eq!(
            sources.admit(Some("::ffff:192.0.2.1".parse().unwrap()), now),
            Err(AuthError::Overloaded)
        );
        for index in 1..MAX_PREFIXES {
            let peer = IpAddr::V6(std::net::Ipv6Addr::from((index as u128) << 96));
            assert_eq!(sources.admit(Some(peer), now), Ok(()));
        }
        assert_eq!(sources.admit(None, now), Err(AuthError::Overloaded));
        assert_eq!(sources.admit(None, now + SOURCE_WINDOW), Ok(()));
    }
}

#[cfg(test)]
#[test]
fn ipv6_siblings_share_an_unknown_bearer_budget() {
    let mut sources = UnknownSources::default();
    let now = Instant::now();
    for suffix in 0..SOURCE_LIMIT {
        let peer = format!("2001:db8:1:2::{suffix:x}").parse().unwrap();
        assert_eq!(sources.admit(Some(peer), now), Ok(()));
    }
    let sibling = "2001:db8:1:2::ffff".parse().unwrap();
    assert_eq!(
        sources.admit(Some(sibling), now),
        Err(AuthError::Overloaded)
    );
    let neighbor = "2001:db8:1:3::ffff".parse().unwrap();
    assert_eq!(sources.admit(Some(neighbor), now), Ok(()));
}

#[cfg(test)]
#[test]
fn an_ipv6_site_cannot_fill_the_unknown_bearer_source_table() {
    let mut sources = UnknownSources::default();
    let start = Instant::now();
    for round in 0..3 {
        let now = start + Duration::from_secs(9 * round);
        for subnet in 0..MAX_PREFIXES {
            let peer = format!("2001:db8:1:{subnet:x}::1").parse().unwrap();
            let _admission = sources.admit(Some(peer), now);
        }
        assert_eq!(
            sources.admit(Some("192.0.2.77".parse().unwrap()), now),
            Ok(()),
            "a separate prefix keeps its own admission share in round {round}"
        );
    }
}

#[cfg(test)]
#[test]
fn unknown_bearers_share_ipv6_site_and_wide_prefix_budgets() {
    let mut sources = UnknownSources::default();
    let now = Instant::now();
    for site in 1..=2 {
        for subnet in 0..IPV6_SITE_LIMIT {
            let peer = format!("2001:db8:{site:x}:{subnet:x}::1").parse().unwrap();
            assert_eq!(sources.admit(Some(peer), now), Ok(()));
        }
        let another_subnet = format!("2001:db8:{site:x}:ff::1").parse().unwrap();
        assert_eq!(
            sources.admit(Some(another_subnet), now),
            Err(AuthError::Overloaded)
        );
    }
    let same_wide_prefix = "2001:db8:3::1".parse().unwrap();
    assert_eq!(
        sources.admit(Some(same_wide_prefix), now),
        Err(AuthError::Overloaded)
    );
    let separate_wide_prefix = "2001:db9:3::1".parse().unwrap();
    assert_eq!(sources.admit(Some(separate_wide_prefix), now), Ok(()));
}

#[cfg(test)]
#[test]
fn unknown_bearers_share_ipv4_prefix_budgets() {
    let mut sources = UnknownSources::default();
    let now = Instant::now();
    for host in 1..=PREFIX_LIMIT as u8 {
        let peer = IpAddr::V4(std::net::Ipv4Addr::new(192, 0, 2, host));
        assert_eq!(sources.admit(Some(peer), now), Ok(()));
    }
    assert_eq!(
        sources.admit(Some("192.0.2.65".parse().unwrap()), now),
        Err(AuthError::Overloaded)
    );
    assert_eq!(
        sources.admit(Some("198.51.100.1".parse().unwrap()), now),
        Ok(())
    );
}
