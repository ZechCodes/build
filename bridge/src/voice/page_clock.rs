//! How old the sound from a page is when it gets here. The clocks of the page
//! and the bridge show different times and drift apart, so only the time that
//! passes on each of them is ever compared.

use std::collections::VecDeque;

/// Of the usual round trip, no more than this is taken as normal. A line that is
/// always backed up would otherwise pass for one that is only far away.
const LONGEST_USUAL_TRIP_MS: i64 = 700;
/// Sound that is this much older than the usual round trip comes late.
const LATE_BY_MS: i64 = 400;
/// The clocks drift apart too little in this time to matter.
const ANSWERS_COUNT_FOR_MS: i64 = 60_000;
const MOST_QUESTIONS: usize = 8;

/// Milliseconds on a clock of the bridge that is never set, and that goes on
/// while the computer sleeps. `Instant` stops then.
pub(super) fn now_ms() -> i64 {
    use rustix::time::{clock_gettime, ClockId};
    #[cfg(target_os = "linux")]
    const CLOCK: ClockId = ClockId::Boottime;
    // This one stops during sleep on Linux only.
    #[cfg(not(target_os = "linux"))]
    const CLOCK: ClockId = ClockId::Monotonic;
    let time = clock_gettime(CLOCK);
    let now = time.tv_sec * 1000 + time.tv_nsec / 1_000_000;
    #[cfg(test)]
    let now = tests::own_ms().unwrap_or(now) + tests::SLEPT_MS.get();
    now
}

struct Answer {
    came: i64,
    /// How far the bridge's clock is ahead of the page's, at least: the page
    /// can't have answered before it was asked.
    ahead: i64,
    trip: i64,
}

/// The bridge asks the page for its time every now and then.
pub(super) struct PageClock {
    next_id: u64,
    asked: VecDeque<(u64, i64)>,
    answers: VecDeque<Answer>,
}

impl PageClock {
    /// The page gives its time once unasked, as soon as the bridge is `ready`.
    pub(super) fn new(ready: i64, at: u64, now: i64) -> Self {
        let mut clock = Self {
            next_id: 1,
            asked: VecDeque::from([(0, ready)]),
            answers: VecDeque::new(),
        };
        clock.answered(0, at, now);
        clock
    }

    /// The id to ask for the page's time with. `now` is read before that is sent.
    pub(super) fn ask(&mut self, now: i64) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        if self.asked.len() == MOST_QUESTIONS {
            self.asked.pop_front();
        }
        self.asked.push_back((id, now));
        id
    }

    /// An answer that nobody waits for any more changes nothing.
    pub(super) fn answered(&mut self, id: u64, at: u64, now: i64) {
        let Some(place) = self.asked.iter().position(|(asked, _)| *asked == id) else {
            return;
        };
        let (_, asked) = self.asked.remove(place).expect("just found");
        self.answers.push_back(Answer {
            came: now,
            ahead: asked.saturating_sub(page_ms(at)),
            trip: now.saturating_sub(asked),
        });
        while self.answers.len() > 1 && self.answers[0].came < now - ANSWERS_COUNT_FOR_MS {
            self.answers.pop_front();
        }
    }

    /// Whether what the page recorded `at` this time comes too late to be heard.
    pub(super) fn is_late(&self, at: u64, now: i64) -> bool {
        self.timing(at, now).is_none_or(|(age, limit)| age >= limit)
    }

    pub(super) fn timing(&self, at: u64, now: i64) -> Option<(i64, i64)> {
        let ahead = self.answers.iter().map(|answer| answer.ahead).max()?;
        let trip = self.answers.iter().map(|answer| answer.trip).min()?;
        let oldest = now.saturating_sub(page_ms(at)).saturating_sub(ahead);
        Some((oldest, trip.min(LONGEST_USUAL_TRIP_MS) + LATE_BY_MS))
    }
}

fn page_ms(at: u64) -> i64 {
    i64::try_from(at).unwrap_or(i64::MAX)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::cell::Cell;
    use tokio::time::Instant;

    thread_local! {
        /// How long the bridge's computer has slept, for the sessions of this thread.
        pub(in crate::voice) static SLEPT_MS: Cell<i64> = const { Cell::new(0) };
        /// When a test of this thread began that has its own time.
        pub(in crate::voice) static OWN_TIME: Cell<Option<Instant>> = const { Cell::new(None) };
    }

    pub(super) fn own_ms() -> Option<i64> {
        let passed = OWN_TIME.get()?.elapsed().as_millis();
        Some(1_000_000 + i64::try_from(passed).unwrap())
    }

    /// A page whose clock is this far behind the bridge's, and its line there
    /// and back.
    struct Line {
        clock: PageClock,
        behind: i64,
        now: i64,
    }

    impl Line {
        fn new(behind: i64, [down, up]: [i64; 2]) -> Self {
            let now = 1_000_000;
            let clock = PageClock::new(now, page(now + down, behind), now + down + up);
            Self {
                clock,
                behind,
                now: now + down + up,
            }
        }

        /// The bridge asks now, and goes on when the answer has come.
        fn asks(&mut self, [down, up]: [i64; 2]) {
            let id = self.clock.ask(self.now);
            let at = page(self.now + down, self.behind);
            self.now += down + up;
            self.clock.answered(id, at, self.now);
        }

        /// Whether sound recorded this long ago is heard now.
        fn hears(&self, age: i64) -> bool {
            !self
                .clock
                .is_late(page(self.now - age, self.behind), self.now)
        }

        /// The age from which nothing is heard.
        fn limit(&self) -> i64 {
            (0..20_000).find(|age| !self.hears(*age)).expect("a limit")
        }
    }

    fn page(bridge: i64, behind: i64) -> u64 {
        u64::try_from(bridge - behind).unwrap()
    }

    #[test]
    fn the_clock_goes_on_while_the_computer_sleeps() {
        #[cfg(target_os = "linux")]
        {
            let uptime = std::fs::read_to_string("/proc/uptime").unwrap();
            let seconds: f64 = uptime.split(' ').next().unwrap().parse().unwrap();
            assert!((now_ms() as f64 / 1000.0 - seconds).abs() < 1.0);
        }
        let before = now_ms();
        std::thread::sleep(std::time::Duration::from_millis(20));
        assert!(now_ms() - before >= 19);
    }

    #[test]
    fn the_age_of_sound_does_not_depend_on_what_the_clocks_show() {
        for behind in [-1_000_000_000, 0, 900_000] {
            let line = Line::new(behind, [40, 40]);
            assert!(line.hears(0) && line.hears(400));
            assert!(!line.hears(480) && !line.hears(3000));
        }
    }

    #[test]
    fn nothing_old_is_heard_on_a_line_that_starts_behind() {
        for (down, up) in [(40, 1500), (1500, 40), (2500, 2500), (0, 5000), (5000, 0)] {
            let mut line = Line::new(0, [down, up]);
            assert!(line.limit() <= 1100, "{down} {up}: {}", line.limit());
            line.asks([down, up]);
            assert!(line.limit() <= 1100, "{down} {up}: {}", line.limit());
            // It is heard as usual once the line is clear.
            line.asks([40, 40]);
            assert!(line.hears(100) && !line.hears(480));
        }
    }

    #[test]
    fn a_line_that_is_only_far_away_is_heard() {
        let line = Line::new(0, [350, 350]);
        assert!(line.hears(350) && line.hears(700) && !line.hears(1100));
    }

    #[test]
    fn answers_that_are_held_up_change_nothing() {
        let mut line = Line::new(0, [40, 40]);
        let limit = line.limit();
        let first = line.clock.ask(line.now);
        let second = line.clock.ask(line.now + 2000);
        let answered = [page(line.now + 40, 0), page(line.now + 2040, 0)];
        line.now += 4000;
        line.clock.answered(first, answered[0], line.now);
        line.clock.answered(second, answered[1], line.now);
        assert_eq!(line.limit(), limit);
    }

    #[test]
    fn an_answer_counts_once_and_only_when_it_was_asked_for() {
        let mut line = Line::new(0, [40, 40]);
        let limit = line.limit();
        for id in [0, 1, 7, u64::MAX] {
            line.clock.answered(id, 0, line.now);
        }
        assert_eq!(line.limit(), limit);
        for _ in 0..1000 {
            line.clock.ask(line.now);
        }
        assert_eq!(line.clock.asked.len(), MOST_QUESTIONS);
    }

    #[test]
    fn clocks_that_drift_apart_leave_out_nothing() {
        for drift in [-1, 1] {
            let mut line = Line::new(500_000, [40, 40]);
            for second in 0..3600 {
                // 0.05 %, ten times what is usual.
                line.behind += drift * i64::from(second % 2 == 0);
                line.now += 1000;
                if second % 2 == 0 {
                    line.asks([40, 40]);
                }
                assert!(line.hears(200), "{drift}: after {second} s");
                assert!(!line.hears(600), "{drift}: after {second} s");
            }
            assert!(line.clock.answers.len() <= 31);
        }
    }

    #[test]
    fn sound_from_before_the_bridge_slept_is_not_heard() {
        let mut line = Line::new(0, [40, 40]);
        line.now += 60_000;
        assert!(!line.hears(60_000));
        assert!(line.hears(40));
    }

    /// The page's clock may stop when its computer sleeps. Its sound then looks
    /// older than it is, until the next answer.
    #[test]
    fn a_page_that_slept_is_heard_after_its_next_answer() {
        let mut line = Line::new(0, [40, 40]);
        (line.now, line.behind) = (line.now + 60_000, 60_000);
        assert!(!line.hears(40));
        line.asks([40, 40]);
        assert!(line.hears(40) && !line.hears(480));
    }

    #[test]
    fn times_that_make_no_sense_only_silence_the_page() {
        for at in [0, 1, 1 << 53, u64::MAX] {
            let clock = PageClock::new(1000, at, 1080);
            for sound in [0, 1, 1 << 53, u64::MAX] {
                clock.is_late(sound, i64::MAX);
                clock.is_late(sound, 1080);
            }
        }
    }
}
