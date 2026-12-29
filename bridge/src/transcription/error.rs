//! Why a transcription answered no text.

use super::AudioError;

/// How a command that ran to its end failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    Code(i32),
    Signal(i32),
}

impl std::fmt::Display for Exit {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Code(code) => write!(formatter, "exit code {code}"),
            Self::Signal(signal) => write!(formatter, "signal {signal}"),
        }
    }
}

/// Each variant has one stable code and a message for the person who recorded.
/// None carries anything the transcriber wrote, so all are safe to show and log.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum TranscribeError {
    #[error("No transcriber is set up on this machine.")]
    NotConfigured,
    #[error("Transcription is turned off on this machine.")]
    TurnedOff,
    #[error("The recording is too long to transcribe.")]
    AudioTooLong,
    #[error("The recording could not be read.")]
    AudioInvalid,
    #[error("Other recordings are being transcribed. Try again when one finishes.")]
    Busy,
    #[error("Transcription took too long and was stopped.")]
    TimedOut,
    #[error("This live transcription has ended.")]
    SessionEnded,
    #[error("No speech was heard in the recording.")]
    NoSpeech,
    #[error("The transcription server could not be reached.")]
    ServerUnreachable,
    #[error("The transcription server refused the key.")]
    ServerRefusedKey,
    #[error("The transcription server redirected the request, which Build does not follow.")]
    ServerRedirected,
    #[error("The transcription server answered with error {0}.")]
    ServerFailed(u16),
    #[error("The transcription command was not found, or is not a program this machine can run.")]
    CommandNotFound,
    #[error("Build could not apply the required process restrictions. The transcription command was not started.")]
    CommandContainmentFailed,
    #[error("The transcription command failed with {0}.")]
    CommandFailed(Exit),
    #[error("The built-in transcription engine failed with {0}. Remove it in Settings, then install it again.")]
    EngineFailed(Exit),
    #[error("Part of the recording could not be turned into text. Record it again.")]
    SpeechMissed,
    #[error("The transcriber lost its place in the recording. Record it again.")]
    LostTrack,
    #[error("The transcriber answered with too much text.")]
    AnswerTooLarge,
    #[error("The transcriber's answer was not text Build could read.")]
    AnswerInvalid,
    #[error("This machine could not run the transcription.")]
    Internal,
}

impl TranscribeError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotConfigured => "not_configured",
            Self::TurnedOff => "turned_off",
            Self::AudioTooLong => "audio_too_long",
            Self::AudioInvalid => "audio_invalid",
            Self::Busy => "busy",
            Self::TimedOut => "timed_out",
            Self::SessionEnded => "session_ended",
            Self::NoSpeech => "no_speech",
            Self::ServerUnreachable => "server_unreachable",
            Self::ServerRefusedKey => "server_refused_key",
            Self::ServerRedirected => "server_redirected",
            Self::ServerFailed(_) => "server_failed",
            Self::CommandNotFound => "command_not_found",
            Self::CommandContainmentFailed => "command_containment_failed",
            Self::CommandFailed(_) => "command_failed",
            Self::EngineFailed(_) => "engine_failed",
            Self::SpeechMissed => "speech_missed",
            Self::LostTrack => "lost_track",
            Self::AnswerTooLarge => "answer_too_large",
            Self::AnswerInvalid => "answer_invalid",
            Self::Internal => "internal",
        }
    }
}

impl From<AudioError> for TranscribeError {
    fn from(error: AudioError) -> Self {
        match error {
            AudioError::TooLong => Self::AudioTooLong,
            AudioError::Empty => Self::NoSpeech,
            AudioError::WrongFormat => Self::AudioInvalid,
        }
    }
}
