//! Whether reported speech was said since the microphone last opened. The
//! model's server can report speech long after it was said, but names the place
//! in the audio it was sent, so a late report is told apart by that.

/// The server hears audio in whole frames. This one is the model's own.
const FRAME_MS: u64 = 160;
/// Speech lasts at least two frames. It is judged two frames after its end at
/// the earliest, so it was still going on three frames before that.
const JUDGED_AFTER: u64 = 3;
/// The server has heard less than it was sent when a reply begins: a frame may
/// be incomplete, and the audio that arrives while it works waits.
const HEARD_LATE: u64 = 3;

pub(super) struct Heard {
    frame_ms: u64,
    /// The end of what the microphone gave before it last opened.
    opened_ms: u64,
    judged_frame: u64,
    /// The end of the audio sent so far.
    sent_ms: u64,
    /// How much had been sent when the latest reply began.
    replied_ms: Option<u64>,
}

impl Heard {
    pub(super) fn new(frame_ms: Option<u64>) -> Self {
        Self {
            frame_ms: frame_ms.unwrap_or(FRAME_MS),
            opened_ms: 0,
            judged_frame: 0,
            sent_ms: 0,
            replied_ms: None,
        }
    }

    pub(super) fn input_opened(&mut self, opened_ms: u64) {
        self.opened_ms = opened_ms;
    }

    pub(super) fn judged(&mut self, frame: u64) {
        self.judged_frame = frame;
    }

    pub(super) fn sent(&mut self, sent_ms: u64) {
        self.sent_ms = sent_ms;
    }

    pub(super) fn reply_began(&mut self) {
        self.replied_ms = Some(self.sent_ms);
    }

    /// Speech that stops a reply or a lookup can be over before it is reported,
    /// and the server then gives no start. Speech that went on while the
    /// microphone opened counts as from before.
    pub(super) fn is_since_opening(&self, start_ms: u64) -> bool {
        match start_ms {
            0 => self.judged_since_opening() && self.replied_since_opening(),
            start_ms => start_ms >= self.opened_ms,
        }
    }

    fn judged_since_opening(&self) -> bool {
        let first_frame = self.judged_frame.saturating_sub(JUDGED_AFTER);
        first_frame.saturating_mul(self.frame_ms) >= self.opened_ms
    }

    /// The server can judge speech long after it was said, but forgets it when
    /// a reply begins. So nothing it reports is from before the latest one.
    fn replied_since_opening(&self) -> bool {
        let forgotten_ms = |sent_ms: u64| sent_ms.saturating_sub(HEARD_LATE * self.frame_ms);
        self.replied_ms
            .is_none_or(|sent_ms| forgotten_ms(sent_ms) >= self.opened_ms)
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

    #[test]
    fn speech_without_a_start_may_be_as_old_as_the_reply_it_was_over() {
        let since = |opened_ms, replied_ms| {
            let mut heard = opened_at(opened_ms);
            heard.sent(replied_ms);
            heard.reply_began();
            heard.sent(replied_ms + 60_000);
            heard.judged(400);
            heard.is_since_opening(0)
        };
        assert!(since(0, 0), "the microphone gave nothing before it opened");
        for (replied_ms, expected) in [(500, false), (1000, false), (1479, false), (1480, true)] {
            assert_eq!(since(1000, replied_ms), expected, "{replied_ms}");
        }
    }
}
