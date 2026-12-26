//! Admission happens before audio is queued. Bursts cover transport jitter,
//! never accumulated credit from a long silence.

use super::*;
use crate::transcription::SAMPLE_RATE;

const MAX_BYTES: usize = SAMPLE_RATE as usize * 2;
const MAX_SAMPLES: usize = SAMPLE_RATE as usize * 150;
const CHUNK_INTERVAL: Duration = Duration::from_millis(125);
const POLL_INTERVAL: Duration = Duration::from_micros(62_500);
pub(super) const QUEUE: usize = 8;

pub(super) struct Chunk {
    pub samples: Vec<i16>,
    pub finish: bool,
    pub received: Instant,
}

pub(super) struct Input {
    queue: mpsc::Sender<Chunk>,
    sequence: u32,
    samples: usize,
    chunk_clock: Instant,
    audio_clock: Instant,
    poll_clock: Instant,
    finished: bool,
}

impl Input {
    pub(super) fn new(queue: mpsc::Sender<Chunk>) -> Self {
        let now = Instant::now();
        Self {
            queue,
            sequence: 0,
            samples: 0,
            chunk_clock: now,
            audio_clock: now,
            poll_clock: now,
            finished: false,
        }
    }

    pub(super) fn poll(&mut self) -> Result<(), TranscribeError> {
        reserve(&mut self.poll_clock, Instant::now(), POLL_INTERVAL, 1)
    }

    pub(super) fn append(
        &mut self,
        sequence: u32,
        encoded: &str,
        finish: bool,
    ) -> Result<(), TranscribeError> {
        if self.finished || sequence != self.sequence {
            return Err(TranscribeError::AudioInvalid);
        }
        let received = Instant::now();
        reserve(&mut self.chunk_clock, received, CHUNK_INTERVAL, 1)?;
        let samples = decode(encoded, finish)?;
        self.samples += samples.len();
        if self.samples > MAX_SAMPLES {
            return Err(TranscribeError::AudioTooLong);
        }
        let duration = Duration::from_secs_f64(samples.len() as f64 / f64::from(SAMPLE_RATE));
        reserve(&mut self.audio_clock, received, duration, 2)?;
        self.queue
            .try_send(Chunk {
                samples,
                finish,
                received,
            })
            .map_err(|_| TranscribeError::Busy)?;
        self.sequence += 1;
        self.finished = finish;
        Ok(())
    }
}

fn reserve(
    clock: &mut Instant,
    now: Instant,
    cost: Duration,
    burst_seconds: u64,
) -> Result<(), TranscribeError> {
    *clock = (*clock).max(now) + cost;
    if *clock > now + Duration::from_secs(burst_seconds) {
        return Err(TranscribeError::Busy);
    }
    Ok(())
}

fn decode(encoded: &str, finish: bool) -> Result<Vec<i16>, TranscribeError> {
    if encoded.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err(TranscribeError::AudioTooLong);
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| TranscribeError::AudioInvalid)?;
    let (pairs, remainder) = bytes.as_chunks::<2>();
    if bytes.len() > MAX_BYTES || !remainder.is_empty() || (!finish && bytes.is_empty()) {
        return Err(TranscribeError::AudioInvalid);
    }
    Ok(pairs.iter().copied().map(i16::from_le_bytes).collect())
}
