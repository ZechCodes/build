use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};
use tokio::time::Instant;

use super::{
    tools::{ToolCall, ToolResult, EDGEIN_RESULT_TIMEOUT_SECS, MAX_OPEN_CALLS},
    wire::Protocol,
};

// EdgeIn starts its timer before emitting the call. Retire at the bridge
// first to leave time for the call and result to cross the provider socket.
const RESULT_LIFETIME: Duration = Duration::from_secs(EDGEIN_RESULT_TIMEOUT_SECS - 5);
const SEEN_CALLS: usize = 1024;

struct Pending {
    turn: u64,
    response_id: String,
    deadline: Instant,
}

/// Calls that nobody waits for any more.
#[derive(Default)]
pub(super) struct Withdrawn {
    /// The page has these, and has to drop them.
    pub(super) shown: Vec<String>,
    /// The page was never asked, so it can't say how these ended. Only a program
    /// that owns its calls has to hear of them.
    pub(super) unseen: Vec<String>,
}

/// The calls that wait for a result. The calls of a turn end with its words,
/// unless the program owns them: then they stay until it withdraws them, or
/// until the turn or the session is ended.
#[derive(Default)]
pub(super) struct PendingCalls {
    owned: bool,
    /// Calls of the turns up to this one are not passed on.
    closed_turn: u64,
    /// The page has not been asked yet: sound of the user's is still on its way.
    held_back: Vec<ToolCall>,
    pending: HashMap<String, Pending>,
    /// The program waits to hear how these calls ended.
    unsettled: HashSet<String>,
    seen: HashSet<String>,
}

impl PendingCalls {
    pub(super) fn new(owned: bool) -> Self {
        Self {
            owned,
            ..Self::default()
        }
    }

    pub(super) fn takes(&self, call: &ToolCall) -> bool {
        call.turn > self.closed_turn
    }

    pub(super) fn hold_back(&mut self, call: ToolCall) -> Result<(), Protocol> {
        if self.held_back.len() >= MAX_OPEN_CALLS {
            return Err(Protocol);
        }
        self.held_back.push(call);
        Ok(())
    }

    pub(super) fn held_back(&mut self) -> Vec<ToolCall> {
        std::mem::take(&mut self.held_back)
    }

    pub(super) fn open(&mut self, call: &ToolCall, now: Instant) -> Result<(), Protocol> {
        if self.pending.len() >= MAX_OPEN_CALLS
            || self.seen.len() >= SEEN_CALLS
            || !self.seen.insert(call.call_id.clone())
        {
            return Err(Protocol);
        }
        self.pending.insert(
            call.call_id.clone(),
            Pending {
                turn: call.turn,
                response_id: call.response_id.clone(),
                deadline: now + RESULT_LIFETIME,
            },
        );
        Ok(())
    }

    /// A call gets one result, also when it was withdrawn before that came.
    pub(super) fn accept_result(
        &mut self,
        result: &ToolResult,
        now: Instant,
    ) -> Result<(), Protocol> {
        let id = &result.call_id;
        let waits = self.pending.get(id).is_some_and(|call| now < call.deadline);
        if !waits && !self.unsettled.remove(id) {
            return Err(Protocol);
        }
        self.pending.remove(id);
        Ok(())
    }

    /// The turn that is waiting for a call's result.
    pub(super) fn turn_of(&self, call_id: &str) -> Option<u64> {
        self.pending.get(call_id).map(|call| call.turn)
    }

    pub(super) fn next_deadline(&self) -> Option<Instant> {
        self.pending.values().map(|call| call.deadline).min()
    }

    pub(super) fn retire_expired(&mut self, now: Instant) -> Vec<String> {
        self.retire(|_, call| now >= call.deadline)
    }

    /// Nothing more is said in the turns up to this one.
    pub(super) fn silence_through(&mut self, turn: u64) -> Withdrawn {
        if self.owned {
            return Withdrawn::default();
        }
        self.end_through(turn)
    }

    /// The turns up to this one are over, whoever owns their calls.
    pub(super) fn end_through(&mut self, turn: u64) -> Withdrawn {
        self.closed_turn = self.closed_turn.max(turn);
        self.withdraw(|_, of, _| of <= turn)
    }

    /// The page has dropped every call of its own accord and will say nothing of
    /// them.
    pub(super) fn drop_all(&mut self) -> Vec<String> {
        self.held_back.clear();
        self.unsettled.clear();
        self.retire(|_, _| true)
    }

    pub(super) fn retire_cancelled(
        &mut self,
        turn: u64,
        response_id: &str,
        call_ids: &[String],
    ) -> Withdrawn {
        self.withdraw(|id, of, response| {
            of == turn && response == response_id && call_ids.iter().any(|named| named == id)
        })
    }

    fn withdraw(&mut self, is_over: impl Fn(&str, u64, &str) -> bool) -> Withdrawn {
        let (over, held_back) = self
            .held_back()
            .into_iter()
            .partition(|call| is_over(&call.call_id, call.turn, &call.response_id));
        self.held_back = held_back;
        let shown = self.retire(|id, call| is_over(id, call.turn, &call.response_id));
        if !self.owned {
            return Withdrawn {
                shown,
                unseen: Vec::new(),
            };
        }
        self.unsettled.extend(shown.iter().cloned());
        let over: Vec<ToolCall> = over;
        Withdrawn {
            shown,
            unseen: over.into_iter().map(|call| call.call_id).collect(),
        }
    }

    fn retire(&mut self, should_retire: impl Fn(&str, &Pending) -> bool) -> Vec<String> {
        let mut ids = Vec::new();
        self.pending.retain(|id, call| {
            if !should_retire(id, call) {
                return true;
            }
            ids.push(id.clone());
            false
        });
        ids
    }
}
