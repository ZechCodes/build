//! The device's wall clock, which can be wrong or jump, beside one that cannot.

use std::time::{Duration, Instant};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

/// How long the wall clock must run evenly before anything is deleted by it.
const TRUSTED_AFTER: Duration = Duration::from_secs(3600);
/// Corrections smaller than this are ordinary time keeping.
const JUMP_SECONDS: i64 = 60;

#[derive(Clone, Copy, Debug)]
pub(in crate::device_metrics) struct Moment {
    pub steady: Instant,
    /// Unix seconds.
    pub wall: i64,
}

impl Moment {
    pub fn now() -> Self {
        Self {
            steady: Instant::now(),
            wall: OffsetDateTime::now_utc().unix_timestamp(),
        }
    }
}

/// Notices when the wall clock moves differently from elapsed time. Waking
/// from sleep looks like a jump too, which only postpones tidying up.
#[derive(Default)]
pub(super) struct ClockWatch {
    last: Option<Moment>,
    even_since: Option<Instant>,
}

impl ClockWatch {
    pub fn observe(&mut self, now: Moment) {
        if self.last.is_none_or(|last| jumped(last, now)) {
            self.even_since = Some(now.steady);
        }
        self.last = Some(now);
    }

    pub fn trusted(&self, now: Moment) -> bool {
        self.even_since
            .is_some_and(|since| now.steady.saturating_duration_since(since) >= TRUSTED_AFTER)
    }
}

fn jumped(last: Moment, now: Moment) -> bool {
    let elapsed = now.steady.saturating_duration_since(last.steady).as_secs() as i64;
    (now.wall - last.wall - elapsed).abs() > JUMP_SECONDS
}

pub(super) fn unix(rfc3339: &str) -> Option<i64> {
    let at = OffsetDateTime::parse(rfc3339, &Rfc3339).ok()?;
    Some(at.unix_timestamp())
}

pub(super) fn rfc3339(unix: i64) -> String {
    OffsetDateTime::from_unix_timestamp(unix)
        .unwrap_or(OffsetDateTime::UNIX_EPOCH)
        .format(&Rfc3339)
        .expect("a UTC time formats as RFC 3339")
}
