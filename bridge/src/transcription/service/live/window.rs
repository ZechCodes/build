//! Moonshine previews the unfinished phrase. A pause commits that phrase
//! once, so subsequent recognition can only replace the words after it.

use super::LiveWords;
use crate::transcription::{TranscribeError, Transcriber, WavAudio, MAX_TEXT_BYTES, SAMPLE_RATE};

const SECOND: usize = SAMPLE_RATE as usize;
const PREVIEW: usize = 3 * SECOND / 4;
const LIMIT: usize = 8 * SECOND;
const SLICE: usize = SECOND / 50;
const PAUSE: usize = SECOND / 2;
const QUIET: u64 = 150;

#[derive(Default)]
pub(super) struct Window {
    samples: Vec<i16>,
    previewed: usize,
    words: LiveWords,
}

impl Window {
    pub(super) fn extend(&mut self, samples: Vec<i16>) {
        self.samples.extend(samples);
    }

    pub(super) async fn hear(
        &mut self,
        engine: &dyn Transcriber,
        finish: bool,
    ) -> Result<LiveWords, TranscribeError> {
        while let Some(end) = boundary(&self.samples) {
            self.commit(engine, end).await?;
        }
        if finish {
            self.commit(engine, self.samples.len()).await?;
            if self.words.settled.is_empty() {
                return Err(TranscribeError::NoSpeech);
            }
            self.words.done = true;
        } else if self.samples.len() >= self.previewed + PREVIEW {
            self.preview(engine).await?;
        }
        Ok(self.words.clone())
    }

    async fn preview(&mut self, engine: &dyn Transcriber) -> Result<(), TranscribeError> {
        let new = &self.samples[self.previewed..];
        self.previewed = self.samples.len();
        if !new.chunks(SLICE).any(|slice| level(slice) > QUIET) {
            return Ok(());
        }
        match recognize(engine, &self.samples).await {
            Ok(text) => {
                self.check_size(&text)?;
                self.words.partial = text;
            }
            // The phrase may end in the middle of a syllable. Try again with
            // more audio. These errors on a committed phrase still fail it.
            Err(TranscribeError::SpeechMissed | TranscribeError::LostTrack) => {}
            Err(error) => return Err(error),
        }
        Ok(())
    }

    async fn commit(
        &mut self,
        engine: &dyn Transcriber,
        end: usize,
    ) -> Result<(), TranscribeError> {
        let text = recognize(engine, &self.samples[..end]).await?;
        if text.is_empty() && !self.words.partial.is_empty() {
            return Err(TranscribeError::SpeechMissed);
        }
        self.check_size(&text)?;
        if !text.is_empty() && !self.words.settled.is_empty() {
            self.words.settled.push(' ');
        }
        self.words.settled.push_str(&text);
        self.words.settled_samples += end;
        self.words.partial.clear();
        self.samples.drain(..end);
        self.previewed = 0;
        Ok(())
    }

    fn check_size(&self, text: &str) -> Result<(), TranscribeError> {
        let space = usize::from(!text.is_empty() && !self.words.settled.is_empty());
        if self.words.settled.len() + space + text.len() > MAX_TEXT_BYTES {
            return Err(TranscribeError::AnswerTooLarge);
        }
        Ok(())
    }
}

async fn recognize(engine: &dyn Transcriber, samples: &[i16]) -> Result<String, TranscribeError> {
    if samples.iter().all(|sample| *sample == 0) {
        return Ok(String::new());
    }
    engine.transcribe(&WavAudio::from_samples(samples)).await
}

fn level(samples: &[i16]) -> u64 {
    samples
        .iter()
        .map(|sample| u64::from(sample.unsigned_abs()))
        .sum::<u64>()
        / samples.len() as u64
}

/// Leave half of the pause on either side to protect the first and last
/// sounds. With continuous speech choose the quietest 200 ms near the cap.
/// Every sample belongs to exactly one committed phrase.
fn boundary(samples: &[i16]) -> Option<usize> {
    let heard = &samples[..samples.len().min(LIMIT)];
    let mut speech_end = None;
    for (index, slice) in heard.chunks_exact(SLICE).enumerate() {
        let end = (index + 1) * SLICE;
        if level(slice) > QUIET {
            speech_end = Some(end);
        } else if speech_end.is_some_and(|at| end - at >= PAUSE) {
            return Some(end - PAUSE / 2);
        }
    }
    if heard.len() < LIMIT {
        return None;
    }
    let span = SECOND / 5;
    (LIMIT - 2 * SECOND..LIMIT - span + 1)
        .step_by(SLICE)
        .rev()
        .min_by_key(|start| level(&heard[*start..*start + span]))
        .map(|start| start + span / 2)
}
