use std::collections::VecDeque;

use tokio::time::Instant;

use super::{wire::BLOCK_BYTES, BLOCK_PERIOD};

// EdgeIn can deliver several 80 ms deltas ahead of playback. This fixed
// queue leaves room for that lead-in and late sends.
const QUEUE_BLOCKS: usize = 24;
/// What stays when more than that waits: about the lead that the model keeps, so
/// the rest of a reply is not late.
const KEPT_BLOCKS: usize = 12;
/// The page is never this many gaps behind what it was sent.
const GAPS: usize = 16;

pub(super) struct Block {
    pub(super) turn: u64,
    /// Its place in what the model said.
    pub(super) start: u64,
    pub(super) pcm: Vec<u8>,
}

pub(super) struct Output {
    pending: VecDeque<Block>,
    next: u64,
    pace: Instant,
    /// The latest turn sent, and how much of it.
    last_sent: Option<(u64, u64)>,
    /// Where sound of that turn was left out: its place in what was sent, and
    /// how much has been left out by then.
    gaps: VecDeque<(u64, u64)>,
}

impl Output {
    pub(super) fn new() -> Self {
        Self {
            pending: VecDeque::with_capacity(QUEUE_BLOCKS),
            next: 0,
            pace: Instant::now(),
            last_sent: None,
            gaps: VecDeque::new(),
        }
    }

    /// Queue sound to send. When too much waits, the oldest is left out.
    pub(super) fn enqueue(&mut self, turn: u64, start: u64, pcm: &[u8]) {
        for (index, bytes) in pcm.chunks(BLOCK_BYTES).enumerate() {
            self.pending.push_back(Block {
                turn,
                start: start + (index * BLOCK_BYTES / 2) as u64,
                pcm: bytes.to_vec(),
            });
        }
        if self.pending.len() > QUEUE_BLOCKS {
            self.pending.drain(..self.pending.len() - KEPT_BLOCKS);
        }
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
        if new_turn {
            self.gaps.clear();
        }
        let sent = self.sent_prefix(block.turn);
        let left_out = block.start - sent;
        if left_out > self.gaps.back().map_or(0, |(_, left_out)| *left_out) {
            if self.gaps.len() == GAPS {
                self.gaps.pop_front();
            }
            self.gaps.push_back((sent, left_out));
        }
        self.last_sent = Some((block.turn, sent + (block.pcm.len() / 2) as u64));
    }

    /// Where the model was in a turn after this much of what was sent. The page
    /// counts the sound without the gaps.
    pub(super) fn said(&self, turn: u64, sent: u64) -> u64 {
        let before = self.gaps.iter().rev().find(|(at, _)| *at < sent);
        match before {
            Some((_, left_out)) if turn == self.sent_turn() => sent + left_out,
            _ => sent,
        }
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
    use std::time::Duration;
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
            output.enqueue(1, u64::from(first) * BLOCK_SAMPLES as u64, &pcm);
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
            assert_eq!(block.start, output.sent_prefix(1), "nothing was left out");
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
        output.enqueue(1, 0, &[0; BLOCK_BYTES * 3]);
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
        output.enqueue(1, 0, &[0; 12 * BLOCK_BYTES]);
        let (_, in_flight) = output.take().unwrap();

        advance(Duration::from_millis(300)).await;
        output.sent(in_flight);
        // Four 80 ms deltas can arrive while the first block is blocked.
        for start in (12..20).step_by(2) {
            output.enqueue(1, start * BLOCK_SAMPLES as u64, &[0; 2 * BLOCK_BYTES]);
        }
        assert_eq!(output.pending.len(), 19, "nothing was left out");
        assert_eq!(output.next_at(), Some(Instant::now() + BLOCK_PERIOD));
    }

    fn send_next(output: &mut Output) -> (u64, u8) {
        let (_, block) = output.take().unwrap();
        let sent = output.sent_prefix(block.turn);
        let mark = block.pcm[0];
        output.sent(block);
        (sent, mark)
    }

    /// One block of the first turn, marked with its place in it.
    fn say(output: &mut Output, place: u8) {
        let start = u64::from(place) * BLOCK_SAMPLES as u64;
        output.enqueue(1, start, &[place; BLOCK_BYTES]);
    }

    #[tokio::test(start_paused = true)]
    async fn after_a_stall_the_oldest_sound_is_left_out_and_the_reply_is_not_late() {
        // The blocks said in 0.5, 1 and 2 seconds.
        for live in [12, 25, 50] {
            let mut output = Output::new();
            let lead = 12;
            (0..lead).for_each(|place| say(&mut output, place));
            assert_eq!(send_next(&mut output), (0, 0));
            for place in lead..lead + live {
                say(&mut output, place);
                assert!(output.pending.len() <= QUEUE_BLOCKS);
            }

            let mut last = 0;
            for place in lead + live..lead + live + 20 {
                say(&mut output, place);
                let (_, mark) = send_next(&mut output);
                assert!(mark > last, "{live} blocks: in order");
                last = mark;
            }
            let end = lead + live + 19;
            assert!(end - last <= 24, "{live} blocks: {} waiting", end - last);
        }
    }

    #[test]
    fn output_queue_is_bounded_and_interruptions_clear_it() {
        let mut output = Output::new();
        output.enqueue(1, 0, &[0; BLOCK_BYTES * QUEUE_BLOCKS]);
        assert_eq!(output.pending.len(), QUEUE_BLOCKS);
        output.enqueue(1, 24 * BLOCK_SAMPLES as u64, &[24; BLOCK_BYTES]);
        assert_eq!(output.pending.len(), KEPT_BLOCKS);
        assert_eq!(send_next(&mut output).0, 0);
        output.discard_through(1);
        assert_eq!(output.next_at(), None);
        assert_eq!(output.sent_prefix(1), BLOCK_SAMPLES as u64);
    }

    #[test]
    fn a_place_in_what_was_sent_is_a_place_in_what_the_model_said() {
        const BLOCK: u64 = BLOCK_SAMPLES as u64;
        let mut output = Output::new();
        (0..4).for_each(|place| say(&mut output, place));
        (0..2).for_each(|_| _ = send_next(&mut output));
        (4..27).for_each(|place| say(&mut output, place));
        // Blocks 2 to 14 were left out, and 15 follows block 1.
        assert_eq!(send_next(&mut output), (2 * BLOCK, 15));
        assert_eq!(output.said(1, 0), 0);
        assert_eq!(output.said(1, BLOCK), BLOCK);
        assert_eq!(output.said(1, 2 * BLOCK), 2 * BLOCK);
        assert_eq!(output.said(1, 2 * BLOCK + 1), 15 * BLOCK + 1);
        assert_eq!(output.said(1, output.sent_prefix(1)), 16 * BLOCK);

        output.discard_through(1);
        output.enqueue(2, 0, &[2; 2 * BLOCK_BYTES]);
        assert_eq!(send_next(&mut output), (0, 2));
        assert_eq!(output.said(2, BLOCK), BLOCK);
        assert_eq!(output.said(1, 0), 0);
    }

    #[test]
    fn a_reply_with_ever_more_gaps_keeps_a_bounded_number() {
        let mut output = Output::new();
        for gap in 0..100 {
            let start = gap * 30 * BLOCK_SAMPLES as u64;
            output.enqueue(1, start, &[0; 25 * BLOCK_BYTES]);
            (0..KEPT_BLOCKS).for_each(|_| _ = send_next(&mut output));
        }
        assert_eq!(output.gaps.len(), GAPS);
        let end = (99 * 30 + 25) * BLOCK_SAMPLES as u64;
        assert_eq!(output.said(1, output.sent_prefix(1)), end);
    }
}
