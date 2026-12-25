//! Why the engine was not installed or removed.

/// Nothing is installed after any of these. None carries a URL or a path.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum InstallError {
    #[error("The download failed ({0}). Check this machine's connection, then try again.")]
    Download(String),
    #[error("The download has changed since this version of Build was made, so it was thrown away. Use your own transcription server or command instead.")]
    Changed,
    #[error("The transcription engine does not work on this machine ({0}), so it was removed. Use your own transcription server or command instead.")]
    Unusable(String),
    #[error("The transcription engine is already being installed or removed on this machine.")]
    Busy,
    #[error("Build now installs a different transcription engine. Review it again.")]
    ReleaseChanged,
    #[error("Build has no transcription engine for this machine.")]
    Unsupported,
    #[error("The transcription engine could not be saved on this machine ({0}).")]
    Storage(String),
    #[error("The install stopped unexpectedly. Try again.")]
    Interrupted,
}

impl InstallError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Download(_) => "download_failed",
            Self::Changed => "download_changed",
            Self::Unusable(_) => "engine_unusable",
            Self::Busy => "busy",
            Self::ReleaseChanged => "release_changed",
            Self::Unsupported => "unsupported",
            Self::Storage(_) => "not_saved",
            Self::Interrupted => "interrupted",
        }
    }
}

impl From<std::io::Error> for InstallError {
    fn from(error: std::io::Error) -> Self {
        Self::Storage(error.to_string())
    }
}
