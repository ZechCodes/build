use super::{
    counter, field_turn, Event, Fault, ProviderError, BLOCK_SAMPLES, MAX_COUNTER, STANDARD,
};
use base64::Engine;
use serde_json::Value;

/// The offset counts PCM that crossed the socket. A gap or closed gate never advances it.
#[derive(Default)]
pub(super) struct Input {
    open: Option<bool>,
    delivered: u64,
    fence: u64,
    speech: Option<u64>,
    previous_end: u64,
}

impl Input {
    pub(super) fn gate(&mut self, open: bool) -> Result<(), ProviderError> {
        if self.open == Some(open) {
            return Err(ProviderError::Protocol);
        }
        self.open = Some(open);
        if open {
            self.fence();
        }
        Ok(())
    }

    pub(super) fn append(&mut self) -> Result<u64, ProviderError> {
        self.require_open()?;
        let start = self.delivered;
        self.delivered = advance(start, BLOCK_SAMPLES as u64).map_err(Fault::provider_error)?;
        Ok(start)
    }

    pub(super) fn gap(&mut self) -> Result<u64, ProviderError> {
        self.require_open()?;
        self.fence();
        Ok(self.delivered)
    }

    fn require_open(&self) -> Result<(), ProviderError> {
        (self.open == Some(true))
            .then_some(())
            .ok_or(ProviderError::Protocol)
    }

    fn fence(&mut self) {
        self.fence = self.delivered;
        self.speech = None;
    }

    pub(super) fn speech_started(&mut self, start: u64) -> Result<Option<Event>, Fault> {
        if start < self.fence {
            return Ok(None);
        }
        if start >= self.delivered || start < self.previous_end || self.speech.is_some() {
            return Err(Fault::Protocol);
        }
        self.speech = Some(start);
        Ok(None)
    }

    pub(super) fn speech_stopped(&mut self, end: u64) -> Result<Option<Event>, Fault> {
        if end != 0 && end <= self.fence {
            return Ok(None);
        }
        let start = self.speech.take().ok_or(Fault::Protocol)?;
        if end <= start || end > self.delivered {
            return Err(Fault::Protocol);
        }
        self.previous_end = end;
        Ok(None)
    }
}

/// Most conversations have one dense range. A cap on sparse ranges bounds
/// memory even if a service intentionally skips IDs for every response.
const MAX_TURN_RANGES: usize = 8192;
const MAX_DELTA_SAMPLES: usize = 1920;

#[derive(Default)]
pub(super) struct Turns {
    seen: Vec<(u64, u64)>,
    current: Option<Turn>,
    held: bool,
    had_unheld_input: bool,
}

struct Turn {
    id: u64,
    emitted: u64,
    sealed_audio: bool,
    done: bool,
    retired: bool,
    truncated: bool,
}

impl Turns {
    pub(super) fn require_open(&mut self, turn: u64) -> Result<(), Fault> {
        self.active(turn).map(|_| ())
    }

    pub(super) fn seal_if_current(&mut self, turn: u64) {
        if let Some(current) = self.current.as_mut().filter(|current| current.id == turn) {
            current.done = true;
        }
    }

    pub(super) fn created(&mut self, turn: u64) -> Result<Option<Event>, Fault> {
        if self
            .current
            .as_ref()
            .map_or(turn != 1, |current| !current.done || current.id >= turn)
            || (self.held && !self.had_unheld_input)
        {
            return Err(Fault::Protocol);
        }
        self.record(turn)?;
        self.current = Some(Turn {
            id: turn,
            emitted: 0,
            sealed_audio: false,
            done: false,
            retired: self.held,
            truncated: false,
        });
        Ok(Some(Event::Created { turn }))
    }

    fn record(&mut self, turn: u64) -> Result<(), Fault> {
        if let Some((_, last)) = self.seen.last_mut().filter(|(_, last)| *last + 1 == turn) {
            *last = turn;
        } else if self.seen.len() < MAX_TURN_RANGES {
            self.seen.push((turn, turn));
        } else {
            return Err(Fault::Protocol);
        }
        Ok(())
    }

    fn known(&self, turn: u64) -> bool {
        let below = self.seen.partition_point(|(_, end)| *end < turn);
        self.seen
            .get(below)
            .is_some_and(|(start, _)| *start <= turn)
    }

    pub(super) fn delta(&mut self, event: &Value) -> Result<Option<Event>, Fault> {
        let turn = field_turn(event)?;
        let start = counter(event, "start")?;
        let pcm = decode_audio(event)?;
        let response = self.active(turn)?;
        if response.sealed_audio || response.emitted != start {
            return Err(Fault::Protocol);
        }
        let samples = pcm.len() / 2;
        response.sealed_audio = ![BLOCK_SAMPLES, MAX_DELTA_SAMPLES].contains(&samples);
        response.emitted = advance(start, samples as u64)?;
        Ok((!response.retired).then_some(Event::Audio { turn, start, pcm }))
    }

    pub(super) fn done(&mut self, event: &Value) -> Result<Option<Event>, Fault> {
        let turn = field_turn(event)?;
        let cancelled = match event["status"].as_str() {
            Some("completed") => false,
            Some("cancelled") => true,
            _ => return Err(Fault::Protocol),
        };
        self.active(turn)?.done = true;
        Ok(Some(Event::Finished { turn, cancelled }))
    }

    pub(super) fn stop(&self, turn: u64) -> Result<Option<Event>, Fault> {
        self.known(turn)
            .then_some(Some(Event::Interrupt { turn }))
            .ok_or(Fault::Protocol)
    }

    pub(super) fn delivered_input(&mut self) {
        if !self.held {
            self.had_unheld_input = true;
        }
    }

    pub(super) fn hold(&mut self, held: bool) -> Result<(), ProviderError> {
        if held == self.held {
            return Err(ProviderError::Protocol);
        }
        self.held = held;
        if held {
            self.retire_current();
        } else {
            self.had_unheld_input = false;
        }
        Ok(())
    }

    pub(super) fn cancel(&mut self, turn: u64) -> Result<(), ProviderError> {
        if !self.known(turn) {
            return Err(ProviderError::Protocol);
        }
        if self
            .current
            .as_ref()
            .is_some_and(|current| current.id == turn)
        {
            self.retire_current();
        }
        Ok(())
    }

    pub(super) fn truncate(&mut self, turn: u64, samples: u64) -> Result<(), ProviderError> {
        if !self.known(turn) || samples > MAX_COUNTER {
            return Err(ProviderError::Protocol);
        }
        // The flow owns receipts and deduplication for older, potentially
        // still-playing turns, independently of the currently generated turn.
        if let Some(current) = self.current.as_mut().filter(|current| current.id == turn) {
            if current.truncated || samples > current.emitted {
                return Err(ProviderError::Protocol);
            }
            current.truncated = true;
            current.retired = true;
        }
        Ok(())
    }

    fn retire_current(&mut self) {
        if let Some(current) = &mut self.current {
            current.retired = true;
        }
    }

    fn active(&mut self, turn: u64) -> Result<&mut Turn, Fault> {
        self.current
            .as_mut()
            .filter(|current| current.id == turn && !current.done)
            .ok_or(Fault::Protocol)
    }
}

fn advance(start: u64, samples: u64) -> Result<u64, Fault> {
    let end = start + samples;
    (end <= MAX_COUNTER).then_some(end).ok_or(Fault::Protocol)
}

fn decode_audio(event: &Value) -> Result<Vec<u8>, Fault> {
    let encoded = event["delta"].as_str().ok_or(Fault::Protocol)?;
    if encoded.len() > (MAX_DELTA_SAMPLES * 2).div_ceil(3) * 4 {
        return Err(Fault::Protocol);
    }
    let pcm = STANDARD.decode(encoded).map_err(|_| Fault::Protocol)?;
    if pcm.is_empty() || pcm.len() > MAX_DELTA_SAMPLES * 2 || !pcm.len().is_multiple_of(2) {
        return Err(Fault::Protocol);
    }
    Ok(pcm)
}
