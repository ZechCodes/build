use super::{Failure, BLOCK_PERIOD};
use std::time::Duration;
use tokio::time::Instant;

const PING_PERIOD: Duration = Duration::from_secs(2);

pub(super) struct Controls {
    gate: Option<bool>,
    next_silence: Instant,
    next_ping: Instant,
    pub(super) held: bool,
    hold_generation: u64,
    pub(super) retired_turn: u64,
    /// The last turn the app ended. The model may still have to confirm it.
    pub(super) ended_turn: u64,
}

impl Controls {
    pub(super) fn new() -> Self {
        let now = Instant::now();
        Self {
            gate: None,
            next_silence: now,
            next_ping: now + PING_PERIOD,
            held: false,
            hold_generation: 0,
            retired_turn: 0,
            ended_turn: 0,
        }
    }

    /// Where the microphone was before; None the first time.
    pub(super) fn set_input_gate(&mut self, open: bool) -> Option<bool> {
        let before = self.gate.replace(open);
        if before.is_none() {
            let now = Instant::now();
            self.next_ping = now + PING_PERIOD;
            self.next_silence = now + BLOCK_PERIOD;
        }
        before
    }

    pub(super) fn next_hold(&mut self, generation: u64) -> Result<(), Failure> {
        if self.hold_generation.checked_add(1) != Some(generation) {
            return Err(Failure::Protocol);
        }
        self.hold_generation = generation;
        Ok(())
    }

    pub(super) fn can_send_mic(&self) -> bool {
        self.gate != Some(false)
    }

    pub(super) fn input_sent(&mut self) {
        self.next_silence = Instant::now() + BLOCK_PERIOD;
    }

    pub(super) fn mic_is_open(&self) -> bool {
        self.gate == Some(true)
    }

    pub(super) fn silence_at(&self) -> Option<Instant> {
        (self.gate == Some(false)).then_some(self.next_silence)
    }

    pub(super) fn ping_at(&self) -> Option<Instant> {
        self.gate.map(|_| self.next_ping)
    }

    pub(super) fn ping_sent(&mut self) {
        self.next_ping = Instant::now() + PING_PERIOD;
    }
}
