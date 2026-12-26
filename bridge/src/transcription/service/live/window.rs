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
    // Once a phrase is in doubt, Stop must retry the recording. Keep all
    // later phrases tentative so a tail retry starts before the gap.
    retry: Option<TranscribeError>,
    // Byte length of earlier tentative phrases in words.partial. Only the
    // current phrase can change as more audio arrives.
    partial_prefix: usize,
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
        if finish {
            self.check_retry()?;
        }
        while let Some(end) = boundary(&self.samples) {
            self.commit(engine, end).await?;
        }
        if finish {
            self.commit(engine, self.samples.len()).await?;
            self.check_retry()?;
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
            Ok(text) if !text.is_empty() => self.replace_preview(&text)?,
            // Keep the last preview until the phrase has a final reading.
            Ok(_) | Err(TranscribeError::SpeechMissed | TranscribeError::LostTrack) => {}
            Err(error) => return Err(error),
        }
        Ok(())
    }

    async fn commit(
        &mut self,
        engine: &dyn Transcriber,
        end: usize,
    ) -> Result<(), TranscribeError> {
        let phrase = &self.samples[..end];
        let previewed = self.words.partial.len() > self.partial_prefix;
        match recognize(engine, phrase).await {
            // An empty answer is normal for a click. Only doubt it if it
            // would erase words already previewed for this phrase.
            Ok(text) if text.is_empty() && previewed => {
                self.retry.get_or_insert(TranscribeError::SpeechMissed);
            }
            Err(error @ (TranscribeError::SpeechMissed | TranscribeError::LostTrack)) => {
                self.retry.get_or_insert(error);
            }
            Err(error) => return Err(error),
            Ok(text) if self.retry.is_some() => self.replace_preview(&text)?,
            Ok(text) => {
                self.check_size(&text)?;
                append(&mut self.words.settled, &text);
                self.words.settled_samples += end;
                self.words.partial.clear();
            }
        }
        self.partial_prefix = self.words.partial.len();
        self.samples.drain(..end);
        self.previewed = 0;
        Ok(())
    }

    fn check_retry(&self) -> Result<(), TranscribeError> {
        self.retry.map_or(Ok(()), Err)
    }

    fn replace_preview(&mut self, text: &str) -> Result<(), TranscribeError> {
        self.words.partial.truncate(self.partial_prefix);
        append(&mut self.words.partial, text);
        self.check_size(&self.words.partial)
    }

    fn check_size(&self, text: &str) -> Result<(), TranscribeError> {
        let space = usize::from(!text.is_empty() && !self.words.settled.is_empty());
        if self.words.settled.len() + space + text.len() > MAX_TEXT_BYTES {
            return Err(TranscribeError::AnswerTooLarge);
        }
        Ok(())
    }
}

fn append(words: &mut String, text: &str) {
    if !words.is_empty() && !text.is_empty() {
        words.push(' ');
    }
    words.push_str(text);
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
    for (index, slice) in heard.as_chunks::<SLICE>().0.iter().enumerate() {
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
