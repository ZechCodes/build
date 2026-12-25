//! Whether reported speech was said since the microphone last opened. The
//! model's server can report speech long after it was said, but names the place
//! in the audio it was sent, so a late report is told apart by that.

/// The server hears audio in whole frames. This one is the model's own.
const FRAME_MS: u64 = 160;
/// Speech lasts at least two frames. It is judged two frames after its end at
/// the earliest, so it was still going on three frames before that.
const JUDGED_AFTER: u64 = 3;

pub(super) struct Heard {
    frame_ms: u64,
    /// The end of what the microphone gave before it last opened.
    opened_ms: u64,
    judged_frame: u64,
}

impl Heard {
    pub(super) fn new(frame_ms: Option<u64>) -> Self {
        Self {
            frame_ms: frame_ms.unwrap_or(FRAME_MS),
            opened_ms: 0,
            judged_frame: 0,
        }
    }

    pub(super) fn input_opened(&mut self, opened_ms: u64) {
        self.opened_ms = opened_ms;
    }

    pub(super) fn judged(&mut self, frame: u64) {
        self.judged_frame = frame;
    }

    /// Speech that stops a reply or a lookup can be over before it is reported.
    /// The server then gives no start, and has just judged it. Speech that went
    /// on while the microphone opened counts as from before.
    pub(super) fn is_since_opening(&self, start_ms: u64) -> bool {
        let known_ms = match start_ms {
            0 => self
                .judged_frame
                .saturating_sub(JUDGED_AFTER)
                .saturating_mul(self.frame_ms),
            start_ms => start_ms,
        };
        known_ms >= self.opened_ms
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opened_at(opened_ms: u64) -> Heard {
        let mut heard = Heard::new(None);
        heard.input_opened(opened_ms);
        heard
    }

    #[test]
    fn speech_counts_from_the_frame_it_began_in() {
        assert!(opened_at(0).is_since_opening(0));
        for (start_ms, since) in [(160, false), (960, false), (1120, true), (4800, true)] {
            assert_eq!(
                opened_at(1000).is_since_opening(start_ms),
                since,
                "{start_ms}"
            );
        }
    }

    #[test]
    fn speech_without_a_start_counts_from_when_it_was_judged() {
        let mut heard = opened_at(1000);
        assert!(!heard.is_since_opening(0));
        for (frame, since) in [(8, false), (9, false), (10, true)] {
            heard.judged(frame);
            assert_eq!(heard.is_since_opening(0), since, "{frame}");
        }
        let mut longer_frames = Heard::new(Some(200));
        longer_frames.input_opened(1000);
        longer_frames.judged(8);
        assert!(longer_frames.is_since_opening(0));
    }
}
