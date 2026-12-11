use std::{collections::HashMap, net::IpAddr, sync::Arc, time::Duration};

use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    time::Instant,
};

use super::AuthError;

pub(super) const UNKNOWN_QUEUE_LIMIT: usize = 48;
pub(super) const UNKNOWN_NETWORK_LIMIT: usize = 5;
const SOURCE_WINDOW: Duration = Duration::from_secs(10);
const SOURCE_LIMIT: usize = 16;
const MAX_SOURCES: usize = 1024;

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
    counts: HashMap<Option<IpAddr>, usize>,
}

impl Default for UnknownSources {
    fn default() -> Self {
        Self {
            started: Instant::now(),
            counts: HashMap::new(),
        }
    }
}

impl UnknownSources {
    /// The listener supplies the source identity. Missing source metadata
    /// shares one bucket.
    pub(super) fn admit(&mut self, source: Option<IpAddr>, now: Instant) -> Result<(), AuthError> {
        if now.duration_since(self.started) >= SOURCE_WINDOW {
            self.started = now;
            self.counts.clear();
        }
        let source = source.map(super::super::source_bucket);
        if self.counts.len() >= MAX_SOURCES && !self.counts.contains_key(&source) {
            return Err(AuthError::Overloaded);
        }
        let count = self.counts.entry(source).or_default();
        if *count >= SOURCE_LIMIT {
            return Err(AuthError::Overloaded);
        }
        *count += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_windows_bound_each_peer_and_the_number_of_tracked_peers() {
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
        for index in 1..MAX_SOURCES {
            let peer = IpAddr::V6(std::net::Ipv6Addr::from((index as u128) << 64));
            assert_eq!(sources.admit(Some(peer), now), Ok(()));
        }
        assert_eq!(sources.admit(None, now), Err(AuthError::Overloaded));
        assert_eq!(sources.admit(None, now + SOURCE_WINDOW), Ok(()));
        assert_eq!(sources.counts.len(), 1);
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
