//! Turning one recording into text, by whichever transcriber this machine's
//! owner chose.
//!
//! [`Transcriber`] is the plug-in point: a WAV recording in, text or a
//! [`TranscribeError`] out. An implementation owns nothing between calls and
//! is told to stop by having its future dropped, so whatever it started
//! (a request, a process group, a temporary file) must end with that drop.
//!
//! Nothing here logs audio, text or the server key.

mod audio;
pub mod builtin;
mod command;
mod config;
mod error;
mod process;
mod scratch;
mod server;
mod service;
mod text;

pub use audio::{AudioError, WavAudio, MAX_AUDIO_BYTES, SAMPLE_RATE};
pub use config::{
    CommandSettings, Mode, ServerSettings, ServerUpdate, ServerView, Settings, SettingsError,
    SettingsStore, SettingsUpdate, SettingsView, TranscriberKind,
};
pub use error::{Exit, TranscribeError};
pub(crate) use service::LiveWords;
pub use service::{JobState, Request, TranscriptionService};

use async_trait::async_trait;

/// Most bytes of text one transcription may answer.
pub const MAX_TEXT_BYTES: usize = 64 * 1024;

/// One way to transcribe a recording.
#[async_trait]
pub trait Transcriber: Send + Sync {
    /// The words in `audio`. Empty when the transcriber heard none: whether
    /// that is a failure is the caller's decision. Dropping the future cancels
    /// the work, and the caller drops it when the time limit passes.
    async fn transcribe(&self, audio: &WavAudio) -> Result<String, TranscribeError>;
}
