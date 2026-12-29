use std::{collections::VecDeque, time::Duration};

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
/// Keep receipts for multiple short turns queued in the app. Once a receipt
/// is evicted the bridge can still cut the old turn, with an unknown prefix.
const RECEIPT_TURNS: usize = 24;
/// How far ahead of playing speed a reply is sent, so that sound which arrives
/// unevenly leaves no gap. The page can hold more than twice this.
const HEAD_START_BLOCKS: u32 = 5;
/// What may still be unplayed when one more block is sent.
const LEAD: Duration = BLOCK_PERIOD.saturating_mul(HEAD_START_BLOCKS - 1);

pub(super) struct Block {
    pub(super) turn: u64,
    /// Its place in what the model said.
    pub(super) start: u64,
    pub(super) pcm: Vec<u8>,
}

pub(super) struct Output {
    pending: VecDeque<Block>,
    next: u64,
    /// When everything sent has been played, if each block is played on arrival.
    played_at: Instant,
    /// The latest turn sent, and how much of it.
    last_sent: Option<(u64, u64)>,
    /// Where sound of that turn was left out: its place in what was sent, and
    /// how much has been left out by then.
    gaps: VecDeque<(u64, u64)>,
    receipts: VecDeque<Receipt>,
}

struct Receipt {
    turn: u64,
    sent: u64,
    contiguous: u64,
}

impl Output {
    pub(super) fn new() -> Self {
        Self {
            pending: VecDeque::with_capacity(QUEUE_BLOCKS),
            next: 0,
            played_at: Instant::now(),
            last_sent: None,
            gaps: VecDeque::new(),
            receipts: VecDeque::with_capacity(RECEIPT_TURNS),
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
        (!self.pending.is_empty()).then(|| self.played_at - LEAD)
    }

    pub(super) fn take(&mut self) -> Option<(u64, Block)> {
        Some((self.next, self.pending.pop_front()?))
    }

    pub(super) fn sent(&mut self, block: Block) {
        self.next += 1;
        let now = Instant::now();
        let new_turn = self.last_sent.is_some_and(|(turn, _)| turn != block.turn);
        // Time in which nothing was left to play is not made up for.
        self.played_at = self.played_at.max(now) + BLOCK_PERIOD;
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
        let end = sent + (block.pcm.len() / 2) as u64;
        self.last_sent = Some((block.turn, end));
        self.record_receipt(block.turn, block.start, sent, end);
    }

    fn record_receipt(&mut self, turn: u64, start: u64, sent: u64, end: u64) {
        if self
            .receipts
            .back()
            .is_none_or(|receipt| receipt.turn != turn)
        {
            if self.receipts.len() == RECEIPT_TURNS {
                self.receipts.pop_front();
            }
            self.receipts.push_back(Receipt {
                turn,
                sent: 0,
                contiguous: 0,
            });
        }
        let entry = self.receipts.back_mut().expect("just recorded turn");
        if entry.contiguous == sent && start == sent {
            entry.contiguous = end;
        }
        entry.sent = end;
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

    /// V1 acknowledges only a contiguous rendered prefix. A later block that
    /// survived a queue trim cannot account for audio discarded before it.
    pub(super) fn contiguous_prefix(&self, turn: u64, rendered: u64) -> u64 {
        let bound = self.receipt(turn).map_or(0, |receipt| receipt.contiguous);
        rendered.min(bound)
    }

    pub(super) fn sent_for_turn(&self, turn: u64) -> Option<u64> {
        self.receipt(turn).map(|receipt| receipt.sent)
    }

    fn receipt(&self, turn: u64) -> Option<&Receipt> {
        self.receipts
            .iter()
            .rev()
            .find(|receipt| receipt.turn == turn)
    }

    pub(super) fn sent_turn(&self) -> u64 {
        self.last_sent.map_or(0, |(turn, _)| turn)
    }

    pub(super) fn latest_turn(&self) -> u64 {
        self.pending
            .back()
            .map_or(self.sent_turn(), |block| block.turn)
    }

    /// The page has thrown away what it had not played.
    pub(super) fn page_is_empty(&mut self) {
        self.played_at = Instant::now();
    }

    pub(super) fn discard_through(&mut self, turn: u64) {
        self.pending.retain(|block| block.turn > turn);
    }

    pub(super) fn discard_turn(&mut self, turn: u64) {
        self.pending.retain(|block| block.turn != turn);
    }

    pub(super) fn turns_after(&self, turn: u64) -> impl Iterator<Item = u64> + '_ {
        self.receipts
            .iter()
            .map(|receipt| receipt.turn)
            .chain(self.pending.iter().map(|block| block.turn))
            .filter(move |current| *current > turn)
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
            advance(wake.saturating_duration_since(Instant::now())).await;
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
        let at_playing_speed = BLOCKS - HEAD_START_BLOCKS;
        assert_eq!(
            Instant::now() - started,
            BLOCK_PERIOD * at_playing_speed + late
        );
    }

    /// Queue this many blocks of a turn, all of it that waits.
    fn queue(output: &mut Output, turn: u64, blocks: usize) {
        output.enqueue(turn, 0, &vec![turn as u8; blocks * BLOCK_BYTES]);
    }

    /// Send whatever is due at this moment, and count it.
    fn send_due(output: &mut Output) -> usize {
        let due = |output: &Output| output.next_at().is_some_and(|at| at <= Instant::now());
        let mut sent = 0;
        while due(output) {
            send_next(output);
            sent += 1;
        }
        sent
    }

    #[tokio::test(start_paused = true)]
    async fn a_reply_starts_with_its_first_200_ms_at_once_and_goes_on_at_playing_speed() {
        let mut output = Output::new();
        queue(&mut output, 1, 20);
        assert_eq!(send_due(&mut output), 5);
        for _ in 5..20 {
            assert_eq!(output.next_at(), Some(Instant::now() + BLOCK_PERIOD));
            advance(BLOCK_PERIOD).await;
            assert_eq!(send_due(&mut output), 1);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_pause_inside_a_reply_builds_up_no_more_than_200_ms() {
        for pause in [100, 200, 1_000, 60_000] {
            let mut output = Output::new();
            queue(&mut output, 1, 5);
            assert_eq!(send_due(&mut output), 5);
            advance(Duration::from_millis(pause)).await;
            let played = usize::try_from(pause / 40).unwrap().min(5);
            output.enqueue(1, 5 * BLOCK_SAMPLES as u64, &[1; 20 * BLOCK_BYTES]);
            assert_eq!(send_due(&mut output), played, "after {pause} ms");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_reply_that_follows_at_once_does_not_add_to_what_the_page_still_has_to_play() {
        let mut output = Output::new();
        queue(&mut output, 1, 5);
        assert_eq!(send_due(&mut output), 5);
        queue(&mut output, 2, 12);
        assert_eq!(send_due(&mut output), 0);
        advance(BLOCK_PERIOD * 3).await;
        assert_eq!(send_due(&mut output), 3);
        advance(Duration::from_secs(1)).await;
        assert_eq!(send_due(&mut output), 5);
    }

    #[tokio::test(start_paused = true)]
    async fn the_reply_after_an_interruption_gets_its_own_head_start() {
        let mut output = Output::new();
        queue(&mut output, 1, 12);
        assert_eq!(send_due(&mut output), 5);
        output.discard_through(1);
        output.page_is_empty();
        queue(&mut output, 2, 12);
        assert_eq!(send_due(&mut output), 5);
    }

    #[tokio::test(start_paused = true)]
    async fn after_a_stall_no_more_than_the_head_start_is_sent_at_once() {
        for stall in [300, 480, 2_000] {
            let mut output = Output::new();
            queue(&mut output, 1, 24);
            assert_eq!(send_due(&mut output), 5);
            let (_, in_flight) = output.take().unwrap();
            advance(Duration::from_millis(stall)).await;
            output.sent(in_flight);
            assert_eq!(1 + send_due(&mut output), 5, "after {stall} ms");
        }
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
        assert_eq!(1 + send_due(&mut output), 5);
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
    fn the_rendered_prefix_cannot_cross_the_first_dropped_block() {
        const BLOCK: u64 = BLOCK_SAMPLES as u64;
        let mut output = Output::new();
        (0..2).for_each(|place| say(&mut output, place));
        (0..2).for_each(|_| _ = send_next(&mut output));
        (2..28).for_each(|place| say(&mut output, place));
        assert_eq!(send_next(&mut output).0, 2 * BLOCK);
        assert_eq!(output.contiguous_prefix(1, 3 * BLOCK), 2 * BLOCK);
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
