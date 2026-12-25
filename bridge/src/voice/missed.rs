//! Sound of the user's that never reached the model. What is left of a request
//! can mean the opposite, so it may look things up but change nothing.

/// Speech that begins this much after lost sound is a request of its own.
const CLEARLY_AFTER_MS: u64 = 1000;
/// A whole request can be lost in this time. Nothing else would tell the user.
const LONG_MS: u64 = 500;

/// Every `at` is a position in the sound that did reach the model.
#[derive(Default)]
pub(super) struct Missed {
    loss: Option<Loss>,
    /// Where the speech began that the model has not replied to.
    began: Option<u64>,
    /// The model chose not to reply to that speech.
    ignored: bool,
    /// The model has replied since sound was last lost.
    replied: bool,
}

struct Loss {
    at: u64,
    length_ms: u64,
    /// The model works on a request that may lack this sound.
    matters: bool,
    told: bool,
}

impl Missed {
    pub(super) fn lost(&mut self, at: u64, length_ms: u64) {
        if length_ms == 0 {
            return;
        }
        let new = self.loss.is_none() || self.replied;
        self.replied = false;
        if new {
            self.loss = Some(Loss {
                at,
                length_ms,
                matters: false,
                told: false,
            });
        } else if let Some(loss) = &mut self.loss {
            loss.at = at;
            loss.length_ms += length_ms;
        }
    }

    /// The server reports 0 when it does not know where the speech began.
    pub(super) fn speech_started(&mut self, at: u64) {
        let earlier = if std::mem::take(&mut self.ignored) {
            None
        } else {
            self.began
        };
        self.began = Some(earlier.map_or(at, |began| began.min(at)));
    }

    pub(super) fn ignored(&mut self) {
        self.ignored = true;
    }

    /// The model replies to what it `heard`, or only because it was asked to.
    pub(super) fn reply_began(&mut self, heard: bool) {
        let began = self.began.take();
        self.ignored = false;
        self.replied = true;
        let Some(loss) = &mut self.loss else {
            return;
        };
        if heard && began.is_some_and(|began| began >= loss.at + CLEARLY_AFTER_MS) {
            self.loss = None;
        } else {
            loss.matters |= heard;
        }
    }

    /// Whether a call the model made may come from half a request.
    pub(super) fn mark_call(&mut self) -> bool {
        let Some(loss) = &mut self.loss else {
            return false;
        };
        loss.matters = true;
        true
    }

    /// Whether to tell the user now. True once for each loss.
    pub(super) fn must_tell(&mut self) -> bool {
        let Some(loss) = &mut self.loss else {
            return false;
        };
        let now = !loss.told && (loss.matters || loss.length_ms >= LONG_MS);
        loss.told |= now;
        now
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The user spoke from here on, and the model replied.
    fn answers_speech_from(missed: &mut Missed, at: u64) -> bool {
        missed.speech_started(at);
        missed.reply_began(true);
        missed.mark_call()
    }

    #[test]
    fn a_request_that_lost_its_start_middle_or_end_is_half_heard() {
        // Speech from 10 s to 13 s.
        for lost_at in [9_100, 10_000, 11_500, 13_000, 13_800] {
            let mut missed = Missed::default();
            missed.lost(lost_at, 80);
            assert!(answers_speech_from(&mut missed, 10_000), "{lost_at}");
            assert!(missed.mark_call(), "its next call too");
        }
    }

    #[test]
    fn the_next_whole_request_is_not() {
        let mut missed = Missed::default();
        missed.lost(11_500, 80);
        assert!(answers_speech_from(&mut missed, 10_000));
        assert!(!answers_speech_from(&mut missed, 15_000));
    }

    #[test]
    fn sound_lost_in_a_silence_does_not_matter() {
        let mut missed = Missed::default();
        missed.lost(9_000, 480);
        assert!(!missed.must_tell());
        assert!(!answers_speech_from(&mut missed, 10_000));
        assert!(!missed.must_tell());
    }

    #[test]
    fn it_matters_when_nobody_knows_where_the_speech_began() {
        let mut missed = Missed::default();
        missed.lost(1_000, 80);
        missed.reply_began(true);
        assert!(missed.mark_call());
        assert!(answers_speech_from(&mut missed, 0));
        assert!(!answers_speech_from(&mut missed, 9_000));
    }

    #[test]
    fn a_reply_that_was_asked_for_does_not_make_the_request_whole() {
        let mut missed = Missed::default();
        missed.speech_started(10_000);
        missed.lost(11_000, 80);
        missed.ignored();
        missed.speech_started(14_000);
        missed.ignored();
        missed.reply_began(false);
        assert!(missed.mark_call());
        assert!(!answers_speech_from(&mut missed, 20_000));
    }

    #[test]
    fn speech_in_two_parts_counts_from_the_first_unless_that_was_ignored() {
        for (ignored, half_heard) in [(false, true), (true, false)] {
            let mut missed = Missed::default();
            missed.speech_started(10_000);
            missed.lost(11_000, 80);
            if ignored {
                missed.ignored();
            }
            assert_eq!(answers_speech_from(&mut missed, 13_000), half_heard);
        }
    }

    #[test]
    fn a_loss_while_the_model_works_marks_the_calls_after_it() {
        let mut missed = Missed::default();
        assert!(!answers_speech_from(&mut missed, 10_000));
        missed.lost(14_000, 80);
        assert!(missed.mark_call());
    }

    #[test]
    fn the_user_is_told_once_for_each_loss_that_may_matter() {
        let mut missed = Missed::default();
        assert!(!missed.must_tell());
        // Long enough for a whole request, with nothing heard of it.
        missed.lost(5_000, 300);
        assert!(!missed.must_tell());
        missed.lost(5_000, 200);
        assert!(missed.must_tell());
        assert!(answers_speech_from(&mut missed, 5_100));
        assert!(!missed.must_tell(), "it was told already");
        // Said again, and lost again.
        missed.lost(9_000, 80);
        assert!(!missed.must_tell());
        assert!(answers_speech_from(&mut missed, 8_500));
        assert!(missed.must_tell());
        assert!(!missed.must_tell());
    }
}
