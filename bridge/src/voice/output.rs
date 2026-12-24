use std::collections::VecDeque;

use tokio::time::{Duration, Instant};

use super::{wire::BLOCK_BYTES, Failure};

const BLOCK_PERIOD: Duration = Duration::from_millis(40);
// EdgeIn can deliver several 80 ms deltas ahead of playback. This fixed
// queue leaves room for that lead-in and late sends.
const QUEUE_BLOCKS: usize = 24;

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
        let now = Instant::now();
        let new_turn = self.last_sent.is_some_and(|(turn, _)| turn != block.turn);
        // Keep small delays from accumulating within a reply. Anchor a new
        // turn or a missed slot to the completed send.
        self.pace = if new_turn || now.duration_since(self.pace) >= BLOCK_PERIOD {
            now + BLOCK_PERIOD
        } else {
            self.pace + BLOCK_PERIOD
        };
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::wire::BLOCK_SAMPLES;
    use tokio::time::advance;

    #[tokio::test(start_paused = true)]
    async fn a_30_second_reply_keeps_pace_after_a_400_ms_lead_in() {
        const BLOCKS: u32 = 750;
        const LEAD_BLOCKS: u32 = 10;
        const DELTA_BLOCKS: u32 = 2;

        let started = Instant::now();
        let late = Duration::from_micros(1_500);
        let deltas_every = BLOCK_PERIOD * DELTA_BLOCKS;
        let mut output = Output::new();
        let sample = |block: u32| (block % 251) as u8;
        let enqueue = |output: &mut Output, first| {
            let mut pcm = vec![sample(first); BLOCK_BYTES];
            pcm.extend_from_slice(&[sample(first + 1); BLOCK_BYTES]);
            output
                .enqueue(1, u64::from(first) * BLOCK_SAMPLES as u64, pcm)
                .expect("the bridge queue kept up with the reply");
        };
        for first in (0..LEAD_BLOCKS).step_by(DELTA_BLOCKS as usize) {
            enqueue(&mut output, first);
        }

        let mut arrived = LEAD_BLOCKS;
        let mut next_delta = started + deltas_every;
        for expected in 0..BLOCKS {
            // A late wakeup on every send, while provider arrivals keep their
            // own real-time clock after the initial lead-in.
            let wake = output.next_at().expect("a queued audio block") + late;
            advance(wake.duration_since(Instant::now())).await;
            while arrived < BLOCKS && next_delta <= Instant::now() {
                enqueue(&mut output, arrived);
                arrived += DELTA_BLOCKS;
                next_delta += deltas_every;
            }
            let (id, block) = output.take().unwrap();
            assert_eq!(id, u64::from(expected));
            assert_eq!(block.start, id * BLOCK_SAMPLES as u64);
            assert_eq!(block.pcm, [sample(expected); BLOCK_BYTES]);
            output.sent(block);
        }
        assert_eq!(arrived, BLOCKS);
        assert_eq!(output.next_at(), None);
        assert_eq!(Instant::now() - started, BLOCK_PERIOD * (BLOCKS - 1) + late);
    }

    #[tokio::test(start_paused = true)]
    async fn restarts_pacing_after_a_stall_without_a_catch_up_burst() {
        let mut output = Output::new();
        output.enqueue(1, 0, vec![0; BLOCK_BYTES * 3]).unwrap();
        let (_, block) = output.take().unwrap();
        output.sent(block);

        advance(Duration::from_millis(300)).await;
        let (id, block) = output.take().unwrap();
        assert_eq!(id, 1);
        output.sent(block);

        assert_eq!(output.next_at(), Some(Instant::now() + BLOCK_PERIOD));
    }

    #[tokio::test(start_paused = true)]
    async fn buffers_provider_audio_through_a_300_ms_send_stall() {
        let mut output = Output::new();
        output.enqueue(1, 0, vec![0; 12 * BLOCK_BYTES]).unwrap();
        let (_, in_flight) = output.take().unwrap();

        advance(Duration::from_millis(300)).await;
        output.sent(in_flight);
        // Four 80 ms deltas can arrive while the first block is blocked.
        for start in (12..20).step_by(2) {
            output
                .enqueue(1, start * BLOCK_SAMPLES as u64, vec![0; 2 * BLOCK_BYTES])
                .unwrap();
        }
        assert_eq!(output.next_at(), Some(Instant::now() + BLOCK_PERIOD));
    }

    #[test]
    fn output_queue_is_bounded_and_interruptions_clear_it() {
        let mut output = Output::new();
        output
            .enqueue(1, 0, vec![0; BLOCK_BYTES * QUEUE_BLOCKS])
            .unwrap();
        assert!(matches!(
            output.enqueue(
                1,
                BLOCK_SAMPLES as u64 * QUEUE_BLOCKS as u64,
                vec![0; BLOCK_BYTES]
            ),
            Err(Failure::SlowPeer)
        ));
        let (_, block) = output.take().unwrap();
        output.sent(block);
        output.discard_through(1);
        assert_eq!(output.next_at(), None);
        assert_eq!(output.sent_prefix(1), BLOCK_SAMPLES as u64);
    }
}
