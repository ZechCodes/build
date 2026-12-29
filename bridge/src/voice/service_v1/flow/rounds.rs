use std::{collections::BTreeMap, time::Duration};

use tokio::time::Instant;

use crate::voice::{
    pending_calls::Withdrawn,
    plain_json::plain_json,
    tools::{ToolResult, ARGUMENT_BYTES, EDGEIN_RESULT_TIMEOUT_SECS, MAX_OPEN_CALLS},
    Failure,
};

const MAX_IDS: usize = 1024;
const RESULT_LIFETIME: Duration = Duration::from_secs(EDGEIN_RESULT_TIMEOUT_SECS - 5);
const BETWEEN_RESULTS: usize = 32;
const RESULT_ROOM: usize = ARGUMENT_BYTES + BETWEEN_RESULTS;
const UNCERTAIN: &str = r#"{"status":"unknown"}"#;

#[derive(Default)]
pub(super) struct Rounds {
    calls: BTreeMap<String, Call>,
    rounds: BTreeMap<u64, Round>,
    active: u64,
    open: usize,
}

struct Call {
    turn: u64,
    state: State,
    shown: bool,
}

#[derive(Clone, Copy)]
enum State {
    Pending(Instant),
    Retired,
    Settled,
}

#[derive(Default)]
struct Round {
    count: usize,
    waiting: usize,
    room_used: usize,
    ended: bool,
    retired: bool,
    buffered: Vec<ToolResult>,
}

impl Rounds {
    pub(super) fn begin(&mut self, turn: u64) {
        self.active = turn;
    }

    pub(super) fn continued(&self) -> bool {
        self.rounds
            .get(&self.active)
            .is_some_and(|round| round.ended && round.waiting == 0 && !round.retired)
    }

    pub(super) fn done(&mut self, turn: u64, cancelled: bool) -> Vec<ToolResult> {
        if let Some(round) = self.rounds.get_mut(&turn) {
            round.ended = true;
            round.retired |= cancelled;
            return round.flush();
        }
        Vec::new()
    }

    pub(super) fn retire_round(&mut self, turn: u64) {
        if let Some(round) = self.rounds.get_mut(&turn) {
            round.retired = true;
        }
    }

    pub(super) fn overflow(&mut self, turn: u64) -> Result<bool, Failure> {
        let round = self.rounds.get_mut(&turn).ok_or(Failure::Protocol)?;
        if turn != self.active || round.retired {
            return Ok(false);
        }
        round.retired = true;
        Ok(true)
    }

    pub(super) fn open(&mut self, turn: u64, id: &str) -> Result<(), Failure> {
        let round = self.rounds.entry(turn).or_default();
        if self.calls.len() >= MAX_IDS
            || self.calls.contains_key(id)
            || round.count >= MAX_OPEN_CALLS
            || self.open >= MAX_OPEN_CALLS
        {
            return Err(Failure::Protocol);
        }
        round.count += 1;
        round.waiting += 1;
        self.open += 1;
        self.calls.insert(
            id.to_owned(),
            Call {
                turn,
                state: State::Pending(Instant::now() + RESULT_LIFETIME),
                shown: false,
            },
        );
        Ok(())
    }

    pub(super) fn show(&mut self, id: &str) -> bool {
        let call = self
            .calls
            .get_mut(id)
            .expect("the proposed call was registered");
        if !matches!(call.state, State::Pending(_)) {
            return false;
        }
        call.shown = true;
        true
    }

    pub(super) fn turn(&self, id: &str) -> Result<u64, Failure> {
        self.calls
            .get(id)
            .map(|call| call.turn)
            .ok_or(Failure::Protocol)
    }

    pub(super) fn next_deadline(&self) -> Option<Instant> {
        self.calls
            .values()
            .filter_map(|call| match call.state {
                State::Pending(deadline) => Some(deadline),
                _ => None,
            })
            .min()
    }

    pub(super) fn expire(&mut self, now: Instant) -> Withdrawn {
        self.retire(|call, _| matches!(call.state, State::Pending(deadline) if deadline <= now))
    }

    pub(super) fn withdraw(&mut self, turn: u64, ids: &[String]) -> Result<Withdrawn, Failure> {
        for id in ids {
            if self.turn(id)? != turn {
                return Err(Failure::Protocol);
            }
        }
        Ok(self.retire(|call, id| call.turn == turn && ids.iter().any(|named| named == id)))
    }

    pub(super) fn retire_where(&mut self, select: impl Fn(u64) -> bool) -> Withdrawn {
        for (turn, round) in &mut self.rounds {
            if select(*turn) {
                round.retired = true;
            }
        }
        self.retire(|call, _| select(call.turn))
    }

    fn retire(&mut self, select: impl Fn(&Call, &str) -> bool) -> Withdrawn {
        let mut retired = Withdrawn::default();
        for (id, call) in &mut self.calls {
            if matches!(call.state, State::Pending(_)) && select(call, id) {
                call.state = State::Retired;
                self.open -= 1;
                if call.shown {
                    retired.shown.push(id.clone());
                } else {
                    retired.unseen.push(id.clone());
                }
            }
        }
        retired
    }

    pub(super) fn settle(&mut self, result: ToolResult) -> Result<Option<ToolResult>, Failure> {
        let call = self
            .calls
            .get_mut(&result.call_id)
            .ok_or(Failure::Protocol)?;
        match std::mem::replace(&mut call.state, State::Settled) {
            State::Pending(_) => self.open -= 1,
            State::Retired => {}
            State::Settled => return Ok(None),
        }
        let round = self
            .rounds
            .get_mut(&call.turn)
            .expect("a registered call has a round");
        if !round.ended && plain_json(&result.output).len() > round.room() {
            // An answer can fit once the service ends generation and the full
            // call count is known. Small results still cross before done.
            round.buffered.push(result);
            return Ok(None);
        }
        Ok(Some(round.release(result)))
    }
}

impl Round {
    fn room(&self) -> usize {
        let remaining = self.waiting - 1;
        let future = if self.ended {
            0
        } else {
            MAX_OPEN_CALLS - self.count
        };
        // An invalid proposal settles immediately, so leave room for its
        // corrective error until each potential call has been validated.
        let reserved = remaining * (BETWEEN_RESULTS + UNCERTAIN.len())
            + future * (BETWEEN_RESULTS + ToolResult::INVALID_ARGUMENTS_OUTPUT.len());
        RESULT_ROOM.saturating_sub(self.room_used + reserved + BETWEEN_RESULTS)
    }

    fn release(&mut self, mut result: ToolResult) -> ToolResult {
        if plain_json(&result.output).len() > self.room() {
            // An oversized outcome can describe a write that already ran.
            result.output = UNCERTAIN.to_owned();
        }
        self.room_used += plain_json(&result.output).len() + BETWEEN_RESULTS;
        self.waiting -= 1;
        result
    }

    fn flush(&mut self) -> Vec<ToolResult> {
        std::mem::take(&mut self.buffered)
            .into_iter()
            .map(|result| self.release(result))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_individual_result_fits_when_its_round_ends() {
        let mut rounds = Rounds::default();
        rounds.begin(1);
        rounds.open(1, "test").unwrap();
        let mut result = ToolResult::interrupted("test".into());
        result.output = format!("\"{}\"", "a".repeat(ARGUMENT_BYTES - 2));
        assert!(rounds.settle(result).unwrap().is_none());
        assert_eq!(rounds.done(1, false)[0].output.len(), ARGUMENT_BYTES);
        assert!(rounds.continued());
    }

    #[test]
    fn invalid_arguments_have_room_after_a_large_result() {
        let mut rounds = Rounds::default();
        rounds.begin(1);
        rounds.open(1, "large").unwrap();
        let mut large = ToolResult::interrupted("large".into());
        let bytes = ARGUMENT_BYTES - (MAX_OPEN_CALLS - 1) * (BETWEEN_RESULTS + UNCERTAIN.len());
        large.output = format!("\"{}\"", "a".repeat(bytes - 2));
        assert!(rounds.settle(large).unwrap().is_none());

        rounds.open(1, "invalid").unwrap();
        let invalid = ToolResult::invalid_arguments("invalid".into());
        let outcome = rounds.settle(invalid).unwrap().unwrap();
        assert_eq!(outcome.output, ToolResult::INVALID_ARGUMENTS_OUTPUT);
        let prior = rounds.done(1, false).pop().unwrap();
        assert_eq!(prior.output.len(), bytes);
        assert!(prior.output.len() + BETWEEN_RESULTS + outcome.output.len() <= ARGUMENT_BYTES);
        assert!(rounds.continued());
    }
}
