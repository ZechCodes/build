//! A person's request to hear nothing about one task or agent for a while.
//!
//! A snooze is a fact on the item it quiets, with an absolute end, so it means
//! the same on every device and after a restart. It says nothing about the
//! work itself: messages, unread records, and Watch go on unchanged.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};
use time::format_description::well_known::Rfc3339;
use time::{OffsetDateTime, UtcOffset};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snooze {
    /// When alerts resume, in RFC3339 UTC. `None` lasts until the person ends it.
    pub until: Option<String>,
}

impl Snooze {
    /// The snooze a person asked for at `now`. The end must be a real moment
    /// still ahead, because one already over would silence nothing.
    pub fn requested(until: Option<&str>, now: OffsetDateTime) -> Result<Self, String> {
        let Some(until) = until else {
            return Ok(Self { until: None });
        };
        let end = OffsetDateTime::parse(until, &Rfc3339)
            .ok()
            .and_then(|end| end.checked_to_offset(UtcOffset::UTC))
            .ok_or("invalid until: use an RFC3339 time")?;
        if end <= now {
            return Err("invalid until: the time must be in the future".into());
        }
        let until = end
            .format(&Rfc3339)
            .map_err(|_| "invalid until: use an RFC3339 time")?;
        Ok(Self { until: Some(until) })
    }

    /// Whether alerts are quiet at `now`. They resume at `until` itself. An end
    /// nobody can read counts as over, so a damaged record cannot hide alerts
    /// forever.
    pub fn is_active(&self, now: OffsetDateTime) -> bool {
        match &self.until {
            None => true,
            Some(until) => OffsetDateTime::parse(until, &Rfc3339).is_ok_and(|end| now < end),
        }
    }
}

/// The snoozes set while this process runs, by task or agent id, and the clock
/// that ends them.
///
/// The item's own record is the truth. This copy exists for a push already on
/// its way out, off the app lock: it asks here, last, whether the person has
/// snoozed the item since. Nothing is in flight at boot, so it starts empty.
#[derive(Clone, Default)]
pub struct SnoozeGate(Arc<Mutex<GateState>>);

#[derive(Default)]
struct GateState {
    snoozes: HashMap<String, Snooze>,
    #[cfg(test)]
    frozen_at: Option<OffsetDateTime>,
}

impl GateState {
    fn now(&self) -> OffsetDateTime {
        #[cfg(test)]
        if let Some(at) = self.frozen_at {
            return at;
        }
        OffsetDateTime::now_utc()
    }
}

impl SnoozeGate {
    fn state(&self) -> MutexGuard<'_, GateState> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn now(&self) -> OffsetDateTime {
        self.state().now()
    }

    /// Whether the snooze on an item's record is quiet right now.
    pub fn silences(&self, snooze: Option<&Snooze>) -> bool {
        snooze.is_some_and(|snooze| snooze.is_active(self.now()))
    }

    /// Follow a saved change to one item's snooze.
    pub fn record(&self, item_id: &str, snooze: Option<Snooze>) {
        let mut state = self.state();
        let now = state.now();
        state.snoozes.retain(|_, snooze| snooze.is_active(now));
        match snooze {
            Some(snooze) => state.snoozes.insert(item_id.to_string(), snooze),
            None => state.snoozes.remove(item_id),
        };
    }

    /// The check a push about `item_id` makes just before it leaves.
    pub fn departure(&self, item_id: &str) -> Departure {
        Departure {
            gate: self.clone(),
            item_id: item_id.to_string(),
            alert_ids: Vec::new(),
        }
    }

    #[cfg(test)]
    pub(crate) fn freeze_at(&self, at: OffsetDateTime) {
        self.state().frozen_at = Some(at);
    }
}

/// One pending push's question to the [`SnoozeGate`].
pub struct Departure {
    gate: SnoozeGate,
    item_id: String,
    alert_ids: Vec<String>,
}

impl Departure {
    pub(crate) fn carrying_alerts(mut self, ids: impl IntoIterator<Item = String>) -> Self {
        self.alert_ids.extend(ids);
        self
    }

    pub fn is_silenced(&self) -> bool {
        let state = self.gate.state();
        let now = state.now();
        std::iter::once(&self.item_id)
            .chain(&self.alert_ids)
            .filter_map(|id| state.snoozes.get(id))
            .any(|snooze| snooze.is_active(now))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::macros::datetime;

    const NOW: OffsetDateTime = datetime!(2026-08-01 12:00 UTC);

    #[test]
    fn a_snooze_is_quiet_until_its_end_and_not_at_it() {
        let snooze = Snooze::requested(Some("2026-08-01T13:00:00Z"), NOW).unwrap();
        let end = datetime!(2026-08-01 13:00 UTC);
        assert!(snooze.is_active(NOW));
        assert!(snooze.is_active(end - time::Duration::nanoseconds(1)));
        assert!(!snooze.is_active(end));
        assert!(!snooze.is_active(end + time::Duration::days(1)));
    }

    #[test]
    fn a_snooze_without_an_end_stays_quiet_and_says_so_on_the_wire() {
        let snooze = Snooze::requested(None, NOW).unwrap();
        assert!(snooze.is_active(NOW + time::Duration::days(36_500)));
        assert_eq!(
            serde_json::to_value(&snooze).unwrap(),
            serde_json::json!({"until": null})
        );
    }

    #[test]
    fn an_end_is_kept_in_utc() {
        let snooze = Snooze::requested(Some("2026-08-02T09:00:00-04:00"), NOW).unwrap();
        assert_eq!(snooze.until.as_deref(), Some("2026-08-02T13:00:00Z"));
    }

    #[test]
    fn an_end_that_is_malformed_or_not_ahead_is_refused() {
        for until in [
            "",
            "tomorrow",
            "2026-08-02",
            "2026-08-01T12:00:00Z",
            "2026-07-31T12:00:00Z",
            "9999-12-31T23:59:59-23:00",
        ] {
            assert!(
                Snooze::requested(Some(until), NOW).is_err(),
                "{until} was accepted"
            );
        }
    }

    #[test]
    fn a_pending_push_follows_its_own_item_s_snooze_and_the_clock() {
        let gate = SnoozeGate::default();
        gate.freeze_at(NOW);
        let (task, other) = (gate.departure("task-1"), gate.departure("task-2"));
        let snooze = Snooze::requested(Some("2026-08-01T13:00:00Z"), gate.now()).unwrap();
        gate.record("task-1", Some(snooze.clone()));
        assert!(task.is_silenced() && !other.is_silenced());
        gate.record("task-1", None);
        assert!(!task.is_silenced());
        gate.record("task-1", Some(snooze));
        gate.freeze_at(datetime!(2026-08-01 13:00 UTC));
        assert!(!task.is_silenced());
    }

    #[test]
    fn an_alert_snoozed_in_flight_quiets_only_its_own_push() {
        let gate = SnoozeGate::default();
        gate.freeze_at(NOW);
        let first = gate.departure("task-1").carrying_alerts(["al-1".into()]);
        let second = gate.departure("task-1").carrying_alerts(["al-2".into()]);
        let task = gate.departure("task-1");
        let end = "2026-08-01T13:00:00Z";
        gate.record("al-1", Some(Snooze::requested(Some(end), NOW).unwrap()));
        assert!(first.is_silenced());
        assert!(!second.is_silenced() && !task.is_silenced());
        gate.freeze_at(datetime!(2026-08-01 13:00 UTC));
        assert!(!first.is_silenced());
    }

    #[test]
    fn an_unreadable_saved_end_does_not_hide_alerts() {
        let snooze = Snooze {
            until: Some("whenever".into()),
        };
        assert!(!snooze.is_active(NOW));
    }
}
