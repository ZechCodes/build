//! Speech the model heard and decided not to answer, and what it takes to have
//! it answered after all.

/// The model's server answers function results by itself, and drops one later
/// `response.create` for each reply that called functions. The bridge otherwise
/// sends none, so the drops add up. They are counted here and used up when an
/// answer is asked for.
#[derive(Default)]
pub(super) struct PassedOver {
    latest: u64,
    answer: Answer,
    /// The server reported speech since the model last settled what it heard.
    spoken: bool,
    /// The model was asked for a reply that it has not begun.
    requested: bool,
    /// No reply has taken in what was heard since the microphone last opened.
    unanswered: bool,
    /// The next reply is due to something from before the microphone last opened.
    owes_earlier: bool,
    /// A finished reply called functions whose results it has not answered.
    awaits_results: bool,
    dropped_requests: usize,
    /// An announcement has been spoken since the speech on offer.
    precedes_update: bool,
}

#[derive(Default, PartialEq, Eq)]
enum Answer {
    #[default]
    Unavailable,
    Offered,
    Asked,
}

/// The model passed over what it heard. Its own report is the same for speech
/// and for noise, so `spoken` says whether its server also reported speech.
#[derive(Clone, Copy)]
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(super) struct Ignored {
    pub(super) id: u64,
    pub(super) spoken: bool,
}

impl PassedOver {
    /// The server reported speech, from before the microphone last opened or
    /// `since`. True if this ends an offer to answer earlier speech.
    pub(super) fn speech_started(&mut self, since: bool) -> bool {
        self.spoken |= since;
        self.owes_earlier = !self.spoken;
        std::mem::take(&mut self.answer) == Answer::Offered
    }

    /// The microphone opened. What was said before can't be offered from here
    /// on, but an answer asked for earlier is still due.
    pub(super) fn input_opened(&mut self) {
        self.unanswered = true;
        self.owes_earlier |= std::mem::take(&mut self.spoken) || self.requested;
        if self.answer == Answer::Offered {
            self.withdraw();
        }
    }

    /// Without reported speech this is mostly noise. It counts only while it may
    /// be all there is of what the user said, so not once that was answered, and
    /// not while there is an offer, because answering takes in everything heard
    /// since the last reply.
    pub(super) fn ignored(&mut self) -> Option<Ignored> {
        let spoken = std::mem::take(&mut self.spoken);
        self.owes_earlier &= self.requested;
        if !spoken && !(self.unanswered && self.answer == Answer::Unavailable) {
            return None;
        }
        self.latest += 1;
        self.answer = Answer::Offered;
        self.precedes_update = false;
        Some(Ignored {
            id: self.latest,
            spoken,
        })
    }

    /// A reply to function results leaves what was heard meanwhile unanswered.
    /// Any other reply takes it in, but one that was already due when the
    /// microphone opened came too early to hear what is said from then on. An
    /// announcement answers nothing, so an answer can still be given after it.
    pub(super) fn turn_began(&mut self, announces: bool) {
        if !std::mem::take(&mut self.awaits_results) {
            self.spoken = false;
            self.requested = false;
            self.unanswered = std::mem::take(&mut self.owes_earlier);
            if announces {
                self.precedes_update = true;
            } else {
                self.withdraw();
            }
        }
    }

    pub(super) fn functions_called(&mut self) {
        self.awaits_results = true;
        self.dropped_requests += 1;
    }

    pub(super) fn functions_cancelled(&mut self) {
        self.awaits_results = false;
        self.dropped_requests = self.dropped_requests.saturating_sub(1);
    }

    /// Text sent to the model takes in what was heard before it, and the server
    /// forgets the requests it meant to drop.
    pub(super) fn announced(&mut self) {
        self.dropped_requests = 0;
        self.requested = true;
        self.withdraw();
    }

    pub(super) fn withdraw(&mut self) {
        self.answer = Answer::Unavailable;
    }

    pub(super) fn ask(&mut self, id: u64) {
        if id == self.latest && self.answer == Answer::Offered {
            self.answer = Answer::Asked;
        }
    }

    pub(super) fn is_asked(&self) -> bool {
        self.answer == Answer::Asked
    }

    /// Whether the user has heard an announcement since they were passed over.
    pub(super) fn precedes_update(&self) -> bool {
        self.precedes_update
    }

    /// The next reply comes because the model was asked for one.
    pub(super) fn is_requested(&self) -> bool {
        self.requested
    }

    pub(super) fn awaits_results(&self) -> bool {
        self.awaits_results
    }

    /// How many requests get exactly one answer.
    pub(super) fn answered(&mut self) -> usize {
        self.withdraw();
        self.requested = true;
        self.unanswered = false;
        std::mem::take(&mut self.dropped_requests) + 1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn heard_after(events: impl FnOnce(&mut PassedOver)) -> Option<Ignored> {
        let mut passed_over = PassedOver::default();
        passed_over.input_opened();
        events(&mut passed_over);
        passed_over.ignored()
    }

    #[test]
    fn a_reply_that_was_due_before_the_microphone_opened_has_not_heard_it() {
        let ignored = Some(Ignored {
            id: 1,
            spoken: false,
        });
        let due: [fn(&mut PassedOver); 3] = [
            |state| assert!(!state.speech_started(true)),
            |state| assert_eq!(state.answered(), 1),
            PassedOver::announced,
        ];
        for due in due {
            let opened_first = heard_after(|state| {
                due(state);
                state.input_opened();
                state.turn_began(false);
            });
            let began_first = heard_after(|state| {
                due(state);
                state.turn_began(false);
                state.input_opened();
            });
            let answered_since = heard_after(|state| {
                due(state);
                state.input_opened();
                state.turn_began(false);
                state.turn_began(false);
            });
            assert_eq!((opened_first, began_first), (ignored, ignored));
            assert_eq!(answered_since, None);
        }
    }

    #[test]
    fn a_reply_has_heard_what_was_said_since_the_microphone_opened() {
        let short_word = heard_after(|state| state.turn_began(false));
        let sentence = heard_after(|state| {
            state.speech_started(true);
            state.input_opened();
            state.speech_started(true);
            state.turn_began(false);
        });
        assert_eq!((short_word, sentence), (None, None));
    }

    #[test]
    fn a_late_report_of_earlier_speech_does_not_make_it_speech_since() {
        let ignored = |spoken| Some(Ignored { id: 1, spoken });
        let reported_late = heard_after(|state| {
            state.speech_started(false);
        });
        let reported_again = heard_after(|state| {
            state.speech_started(true);
            state.speech_started(false);
        });
        let its_reply_came = heard_after(|state| {
            state.speech_started(false);
            state.turn_began(false);
        });
        assert_eq!(
            (reported_late, reported_again, its_reply_came),
            (ignored(false), ignored(true), ignored(false))
        );
    }
}
