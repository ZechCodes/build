//! Which of the microphone's sound is passed on to the model.

use std::time::Duration;

use tokio::time::Instant;

use super::{page_clock::PageClock, Failure, BLOCK_PERIOD, BLOCK_SAMPLES, LONGEST_STALL};

#[derive(Clone)]
pub(super) struct Rate {
    tokens: f64,
    capacity: f64,
    per_second: f64,
    last: Instant,
}

impl Rate {
    pub(super) fn new(per_second: f64, capacity: f64, now: Instant) -> Self {
        Self {
            tokens: capacity,
            capacity,
            per_second,
            last: now,
        }
    }

    pub(super) fn spend(&mut self, now: Instant) -> Result<(), Failure> {
        self.take(now).then_some(()).ok_or(Failure::SlowPeer)
    }

    fn take(&mut self, now: Instant) -> bool {
        self.tokens = (self.tokens + now.duration_since(self.last).as_secs_f64() * self.per_second)
            .min(self.capacity);
        self.last = now;
        if self.tokens < 1.0 {
            return false;
        }
        self.tokens -= 1.0;
        true
    }
}

/// The clock of a page that says when its sound was recorded.
struct Timed {
    clock: PageClock,
    /// When sound last came in time, or the microphone was opened.
    in_time: Instant,
}

pub(super) struct Uplink {
    next_sample: u64,
    arrival: Rate,
    forwarding: Rate,
    timed: Option<Timed>,
}

/// When the page says it recorded a block, and when that came.
#[derive(Clone, Copy)]
pub(super) struct Arrival {
    pub(super) at: Option<u64>,
    pub(super) now: Instant,
    pub(super) now_ms: i64,
}

impl Uplink {
    pub(super) fn new(now: Instant) -> Self {
        Self {
            next_sample: 0,
            // Allow a delayed 300 ms batch of 40 ms blocks with headroom for
            // scheduling jitter, and cap untrusted sustained arrivals.
            arrival: Rate::new(26.0, 12.0, now),
            // Cap accumulated provider credit at 120 ms. Both rates leave
            // headroom above 25 blocks/sec for device drift.
            forwarding: Rate::new(25.25, 3.0, now),
            timed: None,
        }
    }

    /// The page will say when it recorded each block. Late sound can be told by
    /// that, so what a stall held up may arrive at once, and voice goes on.
    pub(super) fn follow(&mut self, clock: PageClock, now: Instant) -> Result<(), Failure> {
        if self.timed.is_some() || self.next_sample != 0 {
            return Err(Failure::Protocol);
        }
        self.arrival = Rate::new(26.0, blocks_in(LONGEST_STALL), now);
        self.forwarding = Rate::new(25.25, 12.0, now);
        self.timed = Some(Timed {
            clock,
            in_time: now,
        });
        Ok(())
    }

    pub(super) fn has_clock(&self) -> bool {
        self.timed.is_some()
    }

    pub(super) fn page_clock(&mut self) -> Option<&mut PageClock> {
        self.timed.as_mut().map(|timed| &mut timed.clock)
    }

    /// A page gives a time with its sound and its microphone exactly if it has a clock.
    pub(super) fn check_time(&self, at: Option<u64>) -> Result<(), Failure> {
        (at.is_some() == self.timed.is_some())
            .then_some(())
            .ok_or(Failure::Protocol)
    }

    pub(super) fn opened(&mut self, now: Instant) {
        if let Some(timed) = &mut self.timed {
            timed.in_time = now;
        }
    }

    /// When the open microphone has brought only late sound, or none, for too long.
    pub(super) fn gives_up_at(&self) -> Option<Instant> {
        self.timed
            .as_ref()
            .map(|timed| timed.in_time + LONGEST_STALL)
    }

    /// Whether the model hears this block.
    pub(super) fn accept(&mut self, start: u64, arrival: Arrival) -> Result<bool, Failure> {
        self.check_time(arrival.at)?;
        // Only a page with a clock says that it left something out.
        if start < self.next_sample || (self.timed.is_none() && start != self.next_sample) {
            return Err(Failure::Protocol);
        }
        self.arrival.spend(arrival.now)?;
        // Keep validating positions across discarded blocks without queuing
        // the excess audio for the provider.
        self.next_sample = start
            .checked_add(BLOCK_SAMPLES as u64)
            .ok_or(Failure::Protocol)?;
        Ok(self.is_in_time(arrival) && self.forwarding.take(arrival.now))
    }

    fn is_in_time(&mut self, arrival: Arrival) -> bool {
        let (Some(timed), Some(at)) = (&mut self.timed, arrival.at) else {
            return true;
        };
        let in_time = !timed.clock.is_late(at, arrival.now_ms);
        if in_time {
            timed.in_time = arrival.now;
        }
        in_time
    }
}

fn blocks_in(time: Duration) -> f64 {
    time.as_secs_f64() / BLOCK_PERIOD.as_secs_f64()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    /// Real connections that were held up once, by name: how fast (kbit/s) or
    /// how far away, for how long (ms) and which run. Every block that arrived
    /// has the milliseconds since the one before and since it was recorded.
    const HELD_UP_CONNECTIONS: &str = include_str!("../../../fixtures/voice/stalls.json");
    /// The clock that this page and the bridge share.
    const START_MS: i64 = 1_000_000;

    struct Page {
        uplink: Uplink,
        start: Instant,
        now_ms: i64,
        next: u64,
    }

    impl Page {
        /// The page got the first message and answered it after this time each.
        fn new(trip: [i64; 2]) -> Self {
            let start = Instant::now();
            let mut uplink = Uplink::new(start);
            let answered = START_MS + trip[0];
            let now_ms = answered + trip[1];
            let clock = PageClock::new(START_MS, answered.unsigned_abs(), now_ms);
            uplink.follow(clock, start).unwrap();
            Self {
                uplink,
                start,
                now_ms,
                next: 0,
            }
        }

        fn now(&self) -> Instant {
            let passed = u64::try_from(self.now_ms - START_MS).unwrap();
            self.start + Duration::from_millis(passed)
        }

        /// Whether the model hears a block of this age that comes `gap` later.
        fn is_heard(&mut self, gap: i64, age: i64) -> bool {
            self.now_ms += gap;
            self.block(age).unwrap()
        }

        fn block(&mut self, age: i64) -> Result<bool, Failure> {
            let arrival = Arrival {
                at: Some((self.now_ms - age).unsigned_abs()),
                now: self.now(),
                now_ms: self.now_ms,
            };
            let start = self.next;
            self.next += BLOCK_SAMPLES as u64;
            self.uplink.accept(start, arrival)
        }

        /// The page answers with sound of this age, `down` after it was asked.
        fn answers(&mut self, down: i64, age: i64) {
            let now_ms = self.now_ms;
            let clock = self.uplink.page_clock().unwrap();
            let id = clock.ask(now_ms - age - down);
            clock.answered(id, (now_ms - age).unsigned_abs(), now_ms);
        }

        fn gave_up(&self) -> bool {
            self.uplink.gives_up_at().unwrap() <= self.now()
        }
    }

    /// The page answers every 2 s, held up as its sound is.
    #[test]
    fn nothing_old_is_heard_on_any_recorded_connection() {
        let connections: BTreeMap<String, Vec<(i64, i64)>> =
            serde_json::from_str(HELD_UP_CONNECTIONS).unwrap();
        for (name, blocks) in connections {
            let usual = blocks[..20].iter().map(|(_, age)| *age).max().unwrap();
            let mut page = Page::new([usual, usual]);
            let mut heard = Vec::new();
            for (nth, (gap, age)) in blocks.iter().enumerate() {
                if page.is_heard(*gap, *age) {
                    heard.push(*age);
                }
                if nth % 50 == 49 {
                    page.answers(usual, *age);
                }
            }
            let oldest = heard.iter().max().unwrap();
            assert!(*oldest < 2 * usual + 400, "{name}: heard after {oldest} ms");
            // What came in time is all heard.
            let in_time = blocks.iter().filter(|(_, age)| *age < 400).count();
            assert!(
                heard.len() >= in_time,
                "{name}: {} of {in_time}",
                heard.len()
            );
        }
    }

    #[test]
    fn sound_that_a_stall_held_up_is_dropped_and_the_next_is_heard() {
        for stall in [500, 1000, 2000, 3000, 4000] {
            let mut page = Page::new([20, 20]);
            assert!(page.is_heard(40, 20));
            page.now_ms += stall;
            for held_up in (0..stall / 40).rev() {
                let age = 20 + held_up * 40;
                assert_eq!(page.is_heard(0, age), age < 420, "{stall}: {age}");
            }
            assert!(page.is_heard(40, 20));
            assert!(!page.gave_up());
        }
    }

    /// Speech that a short hold-up delays is still whole.
    #[test]
    fn sound_that_is_held_up_for_less_than_400_ms_is_all_heard() {
        for stall in (200..=390).step_by(10) {
            let mut page = Page::new([20, 20]);
            for _ in 0..10 {
                assert!(page.is_heard(40, 20));
            }
            page.now_ms += stall;
            for held_up in (0..stall / 40).rev() {
                assert!(page.is_heard(0, 20 + held_up * 40), "{stall}");
            }
            for _ in 0..50 {
                assert!(page.is_heard(40, 20), "{stall}");
            }
        }
    }

    #[test]
    fn voice_ends_when_the_sound_stays_late_or_stays_away() {
        let mut page = Page::new([20, 20]);
        assert!(page.is_heard(40, 20));
        for _ in 0..199 {
            assert!(!page.is_heard(40, 3000));
            assert!(!page.gave_up());
        }
        assert!(!page.is_heard(40, 3000));
        assert!(page.gave_up());
        // The time it was closed is no silence.
        let now = page.now();
        page.uplink.opened(now);
        assert!(!page.gave_up());
        page.now_ms += 8000;
        assert!(page.gave_up());
    }

    #[test]
    fn a_page_with_a_clock_may_leave_sound_out_and_not_go_back() {
        let mut page = Page::new([20, 20]);
        assert!(page.is_heard(40, 20));
        page.next += 7 * BLOCK_SAMPLES as u64;
        assert!(page.is_heard(40, 20));
        page.next -= 1;
        assert!(matches!(page.block(20), Err(Failure::Protocol)));
    }

    #[test]
    fn a_page_gives_times_exactly_if_it_has_a_clock() {
        let now = Instant::now();
        let without = Arrival {
            at: None,
            now,
            now_ms: START_MS,
        };
        let with = Arrival {
            at: Some(1),
            ..without
        };
        let mut timed = Page::new([20, 20]).uplink;
        assert!(matches!(timed.accept(0, without), Err(Failure::Protocol)));
        let mut untimed = Uplink::new(now);
        assert!(matches!(untimed.accept(0, with), Err(Failure::Protocol)));
        assert!(untimed.accept(0, without).unwrap());
        let clock = PageClock::new(START_MS, 0, START_MS);
        assert!(matches!(untimed.follow(clock, now), Err(Failure::Protocol)));
        assert!(untimed.gives_up_at().is_none());
    }

    #[test]
    fn a_page_that_goes_on_sending_four_times_too_fast_is_cut_off() {
        let mut page = Page::new([20, 20]);
        let sent = (0..1000).position(|_| {
            page.now_ms += 10;
            matches!(page.block(20), Err(Failure::SlowPeer))
        });
        assert_eq!(sent, Some(269));
    }
}
