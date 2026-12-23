use std::collections::VecDeque;

use tokio::time::{Duration, Instant};

use super::{wire::BLOCK_BYTES, Failure};

const BLOCK_PERIOD: Duration = Duration::from_millis(40);
// Real EdgeIn sends 80 ms chunks and can yield six together. This fixed
// queue belongs to the voice connection and does not grow with network delay.
const QUEUE_BLOCKS: usize = 12;

pub(super) struct Block {
    pub(super) turn: u64,
    pub(super) start: u64,
    pub(super) pcm: Vec<u8>,
}

pub(super) struct Output {
    pending: VecDeque<Block>,
    next: u64,
    pace: Instant,
    last_sent: Option<(u64, u64)>,
}

impl Output {
    pub(super) fn new() -> Self {
        Self {
            pending: VecDeque::with_capacity(QUEUE_BLOCKS),
            next: 0,
            pace: Instant::now(),
            last_sent: None,
        }
    }

    pub(super) fn enqueue(&mut self, turn: u64, start: u64, pcm: Vec<u8>) -> Result<(), Failure> {
        if self.pending.len() + pcm.len().div_ceil(BLOCK_BYTES) > QUEUE_BLOCKS {
            return Err(Failure::SlowPeer);
        }
        for (index, bytes) in pcm.chunks(BLOCK_BYTES).enumerate() {
            self.pending.push_back(Block {
                turn,
                start: start + (index * BLOCK_BYTES / 2) as u64,
                pcm: bytes.to_vec(),
            });
        }
        Ok(())
    }

    pub(super) fn next_at(&self) -> Option<Instant> {
        (!self.pending.is_empty()).then_some(self.pace)
    }

    pub(super) fn take(&mut self) -> Option<(u64, Block)> {
        Some((self.next, self.pending.pop_front()?))
    }

    pub(super) fn sent(&mut self, block: Block) {
        self.next += 1;
        self.pace = Instant::now() + BLOCK_PERIOD;
        self.last_sent = Some((block.turn, block.start + (block.pcm.len() / 2) as u64));
    }

    pub(super) fn sent_prefix(&self, turn: u64) -> u64 {
        self.last_sent
            .filter(|(sent, _)| *sent == turn)
            .map_or(0, |(_, end)| end)
    }

    pub(super) fn sent_turn(&self) -> u64 {
        self.last_sent.map_or(0, |(turn, _)| turn)
    }

    pub(super) fn latest_turn(&self) -> u64 {
        self.pending
            .back()
            .map_or(self.sent_turn(), |block| block.turn)
    }

    pub(super) fn discard_through(&mut self, turn: u64) {
        self.pending.retain(|block| block.turn > turn);
    }
}
