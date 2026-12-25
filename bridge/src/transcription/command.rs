//! A program on this machine that reads a WAV file and prints its words.

use super::process::{self, Program};
use super::scratch::ScratchRoot;
use super::{text, CommandSettings, TranscribeError, Transcriber, WavAudio, MAX_TEXT_BYTES};
use async_trait::async_trait;
use std::ffi::OsString;
use std::path::Path;

const AUDIO_NAME: &str = "recording.wav";
/// Stands for the recording's path in an argument.
const AUDIO_ARGUMENT: &str = "{audio}";

pub(super) struct CommandTranscriber {
    settings: CommandSettings,
    scratch: ScratchRoot,
}

impl CommandTranscriber {
    pub(super) fn new(settings: CommandSettings, scratch: ScratchRoot) -> Self {
        Self { settings, scratch }
    }
}

#[async_trait]
impl Transcriber for CommandTranscriber {
    async fn transcribe(&self, audio: &WavAudio) -> Result<String, TranscribeError> {
        let scratch = self.scratch.cut()?;
        let recording = scratch.write(AUDIO_NAME, audio)?;
        let printed = process::run(Program {
            path: Path::new(&self.settings.program),
            args: arguments(&self.settings.args, &recording)?,
            env: process::environment(scratch.path()),
            directory: scratch.path(),
            max_output: MAX_TEXT_BYTES,
        })
        .await?;
        text::words(&printed)
    }
}

fn arguments(args: &[String], recording: &Path) -> Result<Vec<OsString>, TranscribeError> {
    let recording = recording.to_str().ok_or(TranscribeError::Internal)?;
    let mut filled: Vec<OsString> = args
        .iter()
        .map(|argument| argument.replace(AUDIO_ARGUMENT, recording).into())
        .collect();
    if !args
        .iter()
        .any(|argument| argument.contains(AUDIO_ARGUMENT))
    {
        filled.push(recording.into());
    }
    Ok(filled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::isolation::test_fixture::write_executable;

    async fn transcribed(body: &str, args: &[&str]) -> Result<String, TranscribeError> {
        let state = tempfile::tempdir().unwrap();
        let program = state.path().join("transcriber");
        write_executable(&program, &format!("#!/bin/sh\n{body}\n"));
        let settings = CommandSettings {
            program: program.to_str().unwrap().into(),
            args: args.iter().map(ToString::to_string).collect(),
        };
        let root = ScratchRoot::open(state.path());
        let answer = CommandTranscriber::new(settings, root)
            .transcribe(&WavAudio::silence())
            .await;
        let left = std::fs::read_dir(state.path().join("transcription-scratch")).unwrap();
        assert_eq!(left.count(), 0, "the recording is deleted either way");
        answer
    }

    #[tokio::test]
    async fn the_recording_comes_last_unless_an_argument_places_it() {
        let last = transcribed("wc -c < \"$2\"", &["-x"]).await;
        assert_eq!(last.unwrap(), "32044");
        let placed = transcribed(
            "echo \"$#\"; wc -c < \"${1#--file=}\"",
            &["--file={audio}", "-x"],
        );
        let placed = placed.await.unwrap();
        let mut lines = placed.lines().map(str::trim);
        assert_eq!(lines.next(), Some("2"));
        assert_eq!(lines.next(), Some("32044"));
    }

    #[tokio::test]
    async fn a_failed_command_leaves_no_recording() {
        assert!(matches!(
            transcribed("exit 1", &[]).await,
            Err(TranscribeError::CommandFailed(_))
        ));
    }
}
