//! Partition source-rate accounting by wide network prefix.

use std::{
    collections::{HashMap, VecDeque},
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    time::Duration,
};
use tokio::time::Instant;

pub(super) struct SourceLimits {
    pub(super) per_source: usize,
    pub(super) per_ipv6_site: usize,
    pub(super) per_prefix: usize,
    pub(super) max_prefixes: usize,
    pub(super) window: Duration,
}

pub(super) struct SourceBudget {
    limits: SourceLimits,
    prefixes: HashMap<Option<IpAddr>, VecDeque<Admission>>,
}

struct SourceKeys {
    source: Option<IpAddr>,
    site: Option<Ipv6Addr>,
    prefix: Option<IpAddr>,
}

struct Admission {
    at: Instant,
    source: Option<IpAddr>,
    site: Option<Ipv6Addr>,
}

impl SourceBudget {
    pub(super) fn new(limits: SourceLimits) -> Self {
        Self {
            limits,
            prefixes: HashMap::new(),
        }
    }

    pub(super) fn clear(&mut self) {
        self.prefixes.clear();
    }

    pub(super) fn admit(&mut self, source: Option<IpAddr>, now: Instant) -> bool {
        let keys = SourceKeys::new(source);
        let window = self.limits.window;
        let active = |at| now.duration_since(at) < window;
        if self.prefixes.len() >= self.limits.max_prefixes
            && !self.prefixes.contains_key(&keys.prefix)
        {
            self.prefixes
                .retain(|_, entries| entries.back().is_some_and(|last| active(last.at)));
            if self.prefixes.len() >= self.limits.max_prefixes {
                return false;
            }
        }

        let entries = self.prefixes.entry(keys.prefix).or_default();
        while entries.front().is_some_and(|first| !active(first.at)) {
            entries.pop_front();
        }
        if !keys.can_admit(entries, &self.limits) {
            return false;
        }
        entries.push_back(Admission {
            at: now,
            source: keys.source,
            site: keys.site,
        });
        true
    }
}

impl SourceKeys {
    fn new(source: Option<IpAddr>) -> Self {
        let source = source.map(super::source_bucket);
        let (site, prefix) = match source {
            Some(IpAddr::V4(address)) => {
                let [a, b, c, _] = address.octets();
                (None, Some(Ipv4Addr::new(a, b, c, 0).into()))
            }
            Some(IpAddr::V6(address)) => {
                let address = u128::from(address);
                (
                    Some(Ipv6Addr::from(address & (u128::MAX << 80))),
                    Some(Ipv6Addr::from(address & (u128::MAX << 96)).into()),
                )
            }
            None => (None, None),
        };
        Self {
            source,
            site,
            prefix,
        }
    }

    fn can_admit(&self, entries: &VecDeque<Admission>, limits: &SourceLimits) -> bool {
        if entries.len() >= limits.per_prefix {
            return false;
        }
        // A prefix keeps at most its own allowance of events. Counting its
        // narrower shares therefore has bounded cost and needs no extra tables.
        let same_source = entries.iter().filter(|entry| entry.source == self.source);
        let same_site = entries.iter().filter(|entry| entry.site == self.site);
        same_source.count() < limits.per_source
            && (self.site.is_none() || same_site.count() < limits.per_ipv6_site)
    }
}
