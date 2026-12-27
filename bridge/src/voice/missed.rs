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
    /// The user spoke or the model replied since sound was last lost.
    moved_on: bool,
}

#[derive(Default)]
struct Loss {
    at: u64,
    length_ms: u64,
    /// The model has speech that may lack this sound.
    half_heard: bool,
    /// The model works on a request that may lack this sound.
    matters: bool,
    told: bool,
}

impl Loss {
    fn is_clearly_before(&self, speech: u64) -> bool {
        speech >= self.at + CLEARLY_AFTER_MS
    }
}

impl Missed {
    pub(super) fn lost(&mut self, at: u64, length_ms: u64) {
        if length_ms == 0 {
            return;
        }
        let moved_on = std::mem::take(&mut self.moved_on);
        // Until the user is told, it stays one loss with what was lost before.
        // Being told about that says nothing about sound lost a while later.
        self.loss
            .take_if(|loss| loss.told && (moved_on || loss.is_clearly_before(at)));
        let loss = self.loss.get_or_insert_default();
        loss.at = at;
        loss.length_ms += length_ms;
        loss.half_heard |= self.began.is_some();
    }

    /// The server reports 0 when it does not know where the speech began.
    pub(super) fn speech_started(&mut self, at: u64) {
        let earlier = if std::mem::take(&mut self.ignored) {
            None
        } else {
            self.began
        };
        self.began = Some(earlier.map_or(at, |began| began.min(at)));
        self.moved_on = true;
        if let Some(loss) = &mut self.loss {
            loss.half_heard |= !loss.is_clearly_before(at);
        }
    }

    pub(super) fn ignored(&mut self) {
        self.ignored = true;
    }

    /// The model replies to what it `heard`, or only because it was asked to.
    pub(super) fn reply_began(&mut self, heard: bool) {
        let began = self.began.take();
        self.ignored = false;
        self.moved_on = true;
        let Some(loss) = &mut self.loss else {
            return;
        };
        let whole = heard && began.is_some_and(|began| loss.is_clearly_before(began));
        // The model may still act on what it heard half of before, so the user
        // has to know first.
        if whole && (loss.told || !loss.half_heard) {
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
        assert!(missed.must_tell());
        assert!(!answers_speech_from(&mut missed, 15_000));
    }

    #[test]
    fn being_told_of_a_loss_does_not_cover_a_later_one() {
        let mut missed = Missed::default();
        missed.lost(1_000, 600);
        assert!(missed.must_tell(), "lost in a silence");
        missed.lost(6_000, 240);
        assert!(!missed.must_tell());
        assert!(answers_speech_from(&mut missed, 6_000));
        assert!(missed.must_tell(), "the start of a request");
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
        assert!(missed.must_tell());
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
        assert!(missed.must_tell());
        assert!(!answers_speech_from(&mut missed, 20_000));
    }

    #[test]
    fn speech_in_two_parts_counts_from_the_first() {
        let mut missed = Missed::default();
        missed.speech_started(10_000);
        missed.lost(11_000, 600);
        assert!(missed.must_tell());
        assert!(answers_speech_from(&mut missed, 13_000));
    }

    /// The model still has it, and could act on it at the next word.
    #[test]
    fn half_a_request_without_a_reply_counts_until_the_user_is_told() {
        let announces = |missed: &mut Missed| missed.reply_began(false);
        let hears_a_noise = |missed: &mut Missed| {
            missed.speech_started(14_000);
            missed.ignored();
        };
        let loses_more = |missed: &mut Missed| {
            missed.reply_began(false);
            missed.lost(14_000, 80);
        };
        let between: [fn(&mut Missed); 4] = [Missed::ignored, announces, hears_a_noise, loses_more];
        for (case, happens) in between.into_iter().enumerate() {
            let mut lost_its_start = Missed::default();
            lost_its_start.lost(10_000, 80);
            lost_its_start.speech_started(10_000);
            let mut lost_its_end = Missed::default();
            lost_its_end.speech_started(10_000);
            lost_its_end.lost(11_000, 80);
            for mut missed in [lost_its_start, lost_its_end] {
                happens(&mut missed);
                assert!(answers_speech_from(&mut missed, 20_000), "{case}");
                assert!(missed.must_tell(), "{case}");
                assert!(!answers_speech_from(&mut missed, 30_000), "{case}");
            }
        }
    }

    #[test]
    fn being_told_of_one_loss_does_not_cover_a_later_request() {
        let mut missed = Missed::default();
        missed.lost(5_000, 600);
        assert!(missed.must_tell());
        missed.speech_started(20_000);
        missed.lost(20_500, 80);
        missed.ignored();
        assert!(answers_speech_from(&mut missed, 30_000));
        assert!(missed.must_tell());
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
