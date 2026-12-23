//! The part of a project's unread total that belongs to snoozed tasks.
//!
//! The total itself stays raw. Each entry says how much of it is quiet and
//! until when, so a client can end a snooze on its own clock without asking.
use crate::snooze::Snooze;
use serde_json::{json, Value};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

/// The most finite ends one answer names, so it stays inside its byte limit.
const MAX_ENDS: usize = 256;

/// The entries still quiet at `now`: earliest end first, the endless one last.
///
/// Past [`MAX_ENDS`] the latest ends share one entry under the earliest of
/// them, so a client may show unread news early but never hides it too long.
pub(super) fn entries(stored: Vec<(Option<String>, u64)>, now: OffsetDateTime) -> Vec<Value> {
    let (mut finite, mut endless) = (Vec::new(), Vec::new());
    for (until, unread) in stored {
        let snooze = Snooze { until };
        if !snooze.is_active(now) {
            continue;
        }
        let end = snooze
            .until
            .as_deref()
            .and_then(|until| OffsetDateTime::parse(until, &Rfc3339).ok());
        match end {
            Some(end) => finite.push((end, snooze.until, unread)),
            None => endless.push((snooze.until, unread)),
        }
    }
    finite.sort_by_key(|(end, _, _)| *end);
    let beyond: u64 = finite.iter().skip(MAX_ENDS).map(|entry| entry.2).sum();
    finite.truncate(MAX_ENDS);
    if let Some(last) = finite.last_mut() {
        last.2 += beyond;
    }
    finite
        .into_iter()
        .map(|(_, until, unread)| (until, unread))
        .chain(endless)
        .map(|(until, unread)| json!({"until": until, "unread": unread}))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::macros::datetime;
    use time::Duration;

    const NOON: OffsetDateTime = datetime!(2026-08-01 12:00 UTC);

    fn at(end: OffsetDateTime) -> Option<String> {
        Some(end.format(&Rfc3339).unwrap())
    }

    #[test]
    fn an_end_leaves_at_its_own_moment_and_the_endless_entry_stays() {
        let stored = vec![
            (None, 4),
            (at(NOON), 1),
            (at(NOON + Duration::HOUR), 3),
            // Later than the whole second, though it sorts before it as text.
            (at(NOON + Duration::milliseconds(500)), 2),
        ];
        assert_eq!(
            entries(stored, NOON),
            vec![
                json!({"until": "2026-08-01T12:00:00.5Z", "unread": 2}),
                json!({"until": "2026-08-01T13:00:00Z", "unread": 3}),
                json!({"until": null, "unread": 4}),
            ]
        );
        assert_eq!(entries(Vec::new(), NOON), Vec::<Value>::new());
    }

    #[test]
    fn ends_past_the_cap_join_the_last_kept_entry_and_lose_no_unread() {
        let extra = 5;
        let mut stored: Vec<_> = (1..=MAX_ENDS + extra)
            .map(|minute| (at(NOON + Duration::minutes(minute as i64)), 1))
            .collect();
        stored.push((None, 7));
        stored.reverse();

        let answer = entries(stored, NOON);

        assert_eq!(answer.len(), MAX_ENDS + 1);
        let last_end = at(NOON + Duration::minutes(MAX_ENDS as i64));
        assert_eq!(
            answer[MAX_ENDS - 1],
            json!({"until": last_end, "unread": 1 + extra})
        );
        assert_eq!(answer[MAX_ENDS], json!({"until": null, "unread": 7}));
    }
}
