//! Runs the installed engine on one recording.

use super::release::{DECODER, ENCODER, PROGRAM, TOKENS};
use super::split::{after_clear_quiet, at_likely_starts, pieces, Ear};
use crate::transcription::process::{self, Program};
use crate::transcription::scratch::{Scratch, ScratchRoot};
use crate::transcription::{text, TranscribeError, Transcriber, WavAudio, SAMPLE_RATE};
use async_trait::async_trait;
use serde::de::IgnoredAny;
use serde::Deserialize;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

const THREADS: &str = "--num-threads=2";
/// Runs the engine behind everything else on the machine.
const NICE: &str = "/usr/bin/nice";
const NICENESS: &str = "10";
/// Each piece ends in half a second of silence. Without it the model can miss
/// the end of a piece cut mid-word, and repeat itself until it is stopped.
const TRAILING_SILENCE: usize = SAMPLE_RATE as usize / 2;
/// Speech makes 4 to 7 tokens a second, and a model repeating itself makes
/// the 15 at which the engine stops it.
const MOST_TOKENS_PER_SECOND: usize = 12;
/// Far more than two minutes and forty seconds of tokens.
const MAX_OUTPUT: usize = 1024 * 1024;

/// The transcriber made of the files in one folder.
pub(in crate::transcription) struct EngineTranscriber {
    folder: PathBuf,
    scratch: ScratchRoot,
}

/// What the engine prints for one piece.
#[derive(Deserialize)]
struct Heard {
    text: String,
    tokens: Vec<IgnoredAny>,
}

impl EngineTranscriber {
    pub(super) fn new(folder: PathBuf, scratch: ScratchRoot) -> Self {
        Self { folder, scratch }
    }

    /// The words of each piece, which the model hears in the parts `split` makes.
    async fn words(
        &self,
        pieces: &[&[i16]],
        ear: &Ear,
        split: fn(&[i16]) -> Vec<&[i16]>,
    ) -> Result<Vec<String>, TranscribeError> {
        let parts: Vec<Vec<&[i16]>> = pieces.iter().map(|piece| split(piece)).collect();
        let flat = parts.concat();
        let heard = self.listen(&flat).await?;
        if flat
            .iter()
            .zip(&heard)
            .any(|(part, heard)| repeats_itself(part, heard))
        {
            return Err(TranscribeError::LostTrack);
        }
        let mut remaining = heard.as_slice();
        let mut words = Vec::with_capacity(pieces.len());
        for piece in parts {
            let (answers, rest) = remaining.split_at(piece.len());
            words.push(piece_words(&piece, answers, ear)?);
            remaining = rest;
        }
        Ok(words)
    }

    /// One process for all the pieces, so the model loads once.
    async fn listen(&self, pieces: &[&[i16]]) -> Result<Vec<Heard>, TranscribeError> {
        let scratch = self.scratch.cut()?;
        let engine = self.folder.join(PROGRAM);
        let mut args = self.model();
        args.extend(recordings(pieces, &scratch)?);
        let nice = Path::new(NICE);
        let path = if nice.is_file() {
            let before = ["-n".into(), NICENESS.into(), engine.into_os_string()];
            args.splice(0..0, before);
            nice
        } else {
            &engine
        };
        let printed = process::run_engine(Program {
            path,
            args,
            env: process::environment(scratch.path()),
            directory: scratch.path(),
            max_output: MAX_OUTPUT,
        })
        .await
        .map_err(engine_error)?;
        let heard = serde_json::Deserializer::from_slice(&printed)
            .into_iter()
            .collect::<Result<Vec<Heard>, _>>()
            .map_err(|_| TranscribeError::AnswerInvalid)?;
        if heard.len() != pieces.len() {
            return Err(TranscribeError::AnswerInvalid);
        }
        Ok(heard)
    }

    fn model(&self) -> Vec<OsString> {
        let file = |option: &str, name: &str| {
            let mut argument = OsString::from(option);
            argument.push(self.folder.join(name));
            argument
        };
        vec![
            THREADS.into(),
            file("--moonshine-encoder=", ENCODER),
            file("--moonshine-merged-decoder=", DECODER),
            file("--tokens=", TOKENS),
        ]
    }
}

#[async_trait]
impl Transcriber for EngineTranscriber {
    async fn transcribe(&self, audio: &WavAudio) -> Result<String, TranscribeError> {
        let samples = audio.samples();
        let pieces = pieces(&samples);
        let ear = Ear::tuned_to(&samples);
        let mut said = self.words(&pieces, &ear, after_clear_quiet).await?;

        let nothing_heard = said.iter().all(String::is_empty);
        let missed = |piece: &[i16], said: &str| said.is_empty() && ear.hears_speech(piece);
        let again: Vec<usize> = (0..pieces.len())
            .filter(|at| nothing_heard || missed(pieces[*at], &said[*at]))
            .filter(|at| at_likely_starts(pieces[*at]).len() > 1)
            .collect();
        if !again.is_empty() {
            let retried: Vec<&[i16]> = again.iter().map(|at| pieces[*at]).collect();
            let words = self.words(&retried, &ear, at_likely_starts).await?;
            for (at, words) in again.into_iter().zip(words) {
                said[at] = words;
            }
        }

        // Text with a piece missing reads as if it were whole, so one missed
        // piece fails the recording.
        if pieces
            .iter()
            .zip(&said)
            .any(|(piece, said)| missed(piece, said))
        {
            return Err(TranscribeError::SpeechMissed);
        }
        text::words(joined(said.iter().map(String::as_str)).as_bytes())
    }
}

/// A wholly empty answer can still be retried and checked as a whole piece.
/// Once any part has words, joining would hide a gap in another part.
fn piece_words(parts: &[&[i16]], answers: &[Heard], ear: &Ear) -> Result<String, TranscribeError> {
    let texts = answers.iter().map(|answer| answer.text.trim());
    if texts.clone().all(str::is_empty) {
        return Ok(String::new());
    }
    if parts
        .iter()
        .zip(texts.clone())
        .any(|(part, text)| text.is_empty() && ear.hears_speech(part))
    {
        return Err(TranscribeError::SpeechMissed);
    }
    Ok(joined(texts))
}

/// The texts that hold words, in order.
fn joined<'a>(texts: impl Iterator<Item = &'a str>) -> String {
    let said: Vec<&str> = texts.map(str::trim).filter(|it| !it.is_empty()).collect();
    said.join(" ")
}

fn recordings(pieces: &[&[i16]], scratch: &Scratch) -> Result<Vec<OsString>, TranscribeError> {
    let write = |(at, piece): (usize, &&[i16])| {
        let padded = [*piece, &[0; TRAILING_SILENCE]].concat();
        let audio = WavAudio::from_samples(&padded);
        Ok(scratch.write(&format!("{at}.wav"), &audio)?.into())
    };
    pieces.iter().enumerate().map(write).collect()
}

fn repeats_itself(piece: &[i16], heard: &Heard) -> bool {
    let samples = piece.len() + TRAILING_SILENCE;
    heard.tokens.len() * SAMPLE_RATE as usize > MOST_TOKENS_PER_SECOND * samples
}

fn engine_error(error: TranscribeError) -> TranscribeError {
    match error {
        TranscribeError::CommandFailed(exit) => TranscribeError::EngineFailed(exit),
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::isolation::test_fixture::write_executable;
    use crate::transcription::Exit;

    const SECOND: usize = SAMPLE_RATE as usize;

    fn sound(seconds: usize) -> Vec<i16> {
        (0..seconds * SECOND)
            .map(|at| if at / 40 % 2 == 0 { 5000 } else { -5000 })
            .collect()
    }

    /// Transcribe `recording` with an engine that is the script `body`.
    async fn transcribed(body: &str, recording: &[i16]) -> Result<String, TranscribeError> {
        let state = tempfile::tempdir().unwrap();
        let folder = state.path().join("engine");
        std::fs::create_dir(&folder).unwrap();
        write_executable(&folder.join(PROGRAM), &format!("#!/bin/sh\n{body}\n"));
        let scratch = ScratchRoot::open(state.path());
        let answer = EngineTranscriber::new(folder, scratch)
            .transcribe(&WavAudio::from_samples(recording))
            .await;
        let left = std::fs::read_dir(state.path().join("transcription-scratch")).unwrap();
        assert_eq!(left.count(), 0, "the recording is deleted either way");
        answer
    }

    fn line(text: &str, tokens: usize) -> String {
        let tokens = vec!["\"a\""; tokens].join(",");
        format!("echo '{{\"lang\": \"\", \"text\": \"{text}\", \"tokens\":[{tokens}]}}'")
    }

    #[tokio::test]
    async fn the_pieces_of_a_long_recording_are_joined_in_order() {
        // Prints each file's name and size as its words.
        let body = "for it in \"$@\"; do case $it in *.wav) \
            echo \"{\\\"text\\\": \\\" $(basename $it .wav):$(wc -c < $it | tr -d ' ')\\\", \\\"tokens\\\": []}\";; \
            esac; done";
        let text = transcribed(body, &sound(45)).await.unwrap();
        let (names, sizes): (Vec<_>, Vec<_>) = text
            .split(' ')
            .map(|word| word.split_once(':').unwrap())
            .unzip();
        assert_eq!(names, ["0", "1", "2"]);
        let sizes = sizes.iter().map(|it| it.parse::<usize>().unwrap());
        let headers_and_silence = 3 * (44 + 2 * TRAILING_SILENCE);
        assert_eq!(sizes.sum::<usize>(), 2 * 45 * SECOND + headers_and_silence);
    }

    #[tokio::test]
    async fn the_engine_gets_its_model_and_a_low_priority() {
        // Perl, since macOS's `nice` prints no number and its `ps` is setuid.
        let body = "printf '{\"text\": \"%s %s\", \"tokens\": []}' \"$(perl -e 'print getpriority(0, 0)')\" \"$(echo $* | grep -o -- '--[a-z-]*' | tr '\\n' ' ')\"";
        let text = transcribed(body, &sound(1)).await.unwrap();
        let (nice, options) = text.split_once(' ').unwrap();
        assert!(nice.parse::<i32>().unwrap() >= 10, "{nice}");
        assert_eq!(
            options,
            "--num-threads --moonshine-encoder --moonshine-merged-decoder --tokens"
        );
    }

    #[tokio::test]
    async fn one_silent_answer_to_speech_fails_the_whole_recording() {
        let body = [line("First.", 3), line("", 0), line("Last.", 3)].join("\n");
        assert_eq!(
            transcribed(&body, &sound(45)).await,
            Err(TranscribeError::SpeechMissed)
        );
        // On its own too: speech was there, so "nothing" is wrong.
        assert_eq!(
            transcribed(&line("", 0), &sound(5)).await,
            Err(TranscribeError::SpeechMissed)
        );
    }

    #[tokio::test]
    async fn a_silent_answer_to_a_silent_piece_is_right() {
        let recording = [sound(15), vec![3; 20 * SECOND]].concat();
        let body = [line("Then I stopped talking.", 6), line("", 0)].join("\n");
        assert_eq!(
            transcribed(&body, &recording).await.unwrap(),
            "Then I stopped talking."
        );
        let silence = transcribed(&line("", 0), &[0; SECOND]).await;
        assert_eq!(silence.unwrap(), "");
    }

    /// An engine that hears "word" in a part only when the part opens with less
    /// than three quarters of a second of silence.
    const DEAF_AFTER_QUIET: &str = r#"
        export LC_ALL=C
        for it in "$@"; do case $it in *.wav)
            opening=$(head -c 25000 "$it" | tail -c 24000 | tr -d '\000' | wc -c)
            if [ "$opening" -gt 0 ]
            then echo '{"text": "word", "tokens": ["a"]}'
            else echo '{"text": "", "tokens": []}'; fi;;
        esac; done"#;

    #[tokio::test]
    async fn speech_after_a_quiet_opening_is_heard() {
        let quiet = |seconds: usize| vec![0; seconds * SECOND];
        let recording = [quiet(2), sound(3), quiet(3)].concat();
        assert_eq!(
            transcribed(DEAF_AFTER_QUIET, &recording).await.unwrap(),
            "word"
        );
        // A piece of a long recording can open with quiet too.
        let long = [sound(19), quiet(4), sound(10)].concat();
        assert_eq!(
            transcribed(DEAF_AFTER_QUIET, &long).await.unwrap(),
            "word word"
        );
    }

    /// An engine that answers `first`, and `then` when run again.
    fn on_second_thought(first: &str, then: &str) -> String {
        format!("if mkdir \"$(dirname \"$0\")/ran\" 2>/dev/null; then {first}; else {then}; fi")
    }

    /// A click, a pause and speech: no clearly quiet opening.
    fn clicked() -> Vec<i16> {
        [
            sound(1)[..SECOND / 10].to_vec(),
            vec![0; 2 * SECOND],
            sound(3),
        ]
        .concat()
    }

    #[tokio::test]
    async fn words_in_the_quiet_opening_cannot_hide_missed_speech() {
        let recording = [vec![0; 2 * SECOND], sound(3)].concat();
        let body = [line("Opening.", 2), line("   ", 0)].join("\n");
        assert_eq!(
            transcribed(&body, &recording).await,
            Err(TranscribeError::SpeechMissed)
        );
    }

    #[tokio::test]
    async fn words_on_retry_cannot_hide_an_empty_answer_to_earlier_speech() {
        // Spaced syllables do not trigger the sustained rise used for the cut.
        let syllable = [sound(1)[..SECOND / 10].to_vec(), vec![0; SECOND / 2]].concat();
        let recording = [syllable.repeat(6), sound(3)].concat();
        let parts = at_likely_starts(&recording);
        assert_eq!(parts.len(), 2);
        assert!(Ear::tuned_to(&recording).hears_speech(parts[0]));
        let retry = [line("", 0), line("Last.", 2)].join("; ");
        let body = on_second_thought(&line("", 0), &retry);
        assert_eq!(
            transcribed(&body, &recording).await,
            Err(TranscribeError::SpeechMissed)
        );
    }

    #[tokio::test]
    async fn speech_the_engine_missed_is_tried_again_from_its_likely_start() {
        let parts = [line("", 0), line("Second try.", 3)].join("; ");
        let body = on_second_thought(&line("", 0), &parts);
        assert_eq!(transcribed(&body, &clicked()).await.unwrap(), "Second try.");
        // Speech too faint to be sure of is tried again as well.
        let faint: Vec<i16> = clicked().iter().map(|it| it / 50).collect();
        assert_eq!(transcribed(&body, &faint).await.unwrap(), "Second try.");
    }

    #[tokio::test]
    async fn only_the_missed_piece_of_a_recording_is_tried_again() {
        let recording = [sound(19), vec![0; SECOND], clicked()].concat();
        let first = [line("Kept.", 2), line("", 0)].join("; ");
        let then = [line("", 0), line("Found.", 2)].join("; ");
        let text = transcribed(&on_second_thought(&first, &then), &recording).await;
        assert_eq!(text.unwrap(), "Kept. Found.");
    }

    #[tokio::test]
    async fn speech_missed_twice_fails_the_recording() {
        let body = on_second_thought(&line("", 0), &[line("", 0), line("", 0)].join("; "));
        assert_eq!(
            transcribed(&body, &clicked()).await,
            Err(TranscribeError::SpeechMissed)
        );
    }

    /// 15 tokens a second is where the engine cuts off a model that never
    /// reached the end of the speech.
    #[tokio::test]
    async fn a_piece_that_repeats_itself_fails_the_whole_recording() {
        for (seconds, tokens) in [(1, 21), (10, 156)] {
            assert_eq!(
                transcribed(&line("and and and", tokens), &sound(seconds)).await,
                Err(TranscribeError::LostTrack)
            );
        }
        assert!(transcribed(&line("Fast.", 70), &sound(10)).await.is_ok());
    }

    #[tokio::test]
    async fn answers_that_do_not_match_the_pieces_are_refused() {
        for body in [line("Only one.", 3), "echo words".into(), "true".into()] {
            assert_eq!(
                transcribed(&body, &sound(45)).await,
                Err(TranscribeError::AnswerInvalid)
            );
        }
        assert_eq!(
            transcribed("exit 3", &sound(1)).await,
            Err(TranscribeError::EngineFailed(Exit::Code(3)))
        );
    }
}
