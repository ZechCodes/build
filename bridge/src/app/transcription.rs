//! The application's hold on the transcription service, which works outside
//! the app lock.

use std::path::Path;
use std::sync::Arc;

use crate::app::AppState;
use crate::transcription::TranscriptionService;

impl AppState {
    /// Keep transcription settings and passing recordings under Build's own
    /// state folder.
    #[must_use]
    pub fn with_transcription(mut self, state_root: &Path) -> Self {
        self.transcription = Some(TranscriptionService::open(state_root));
        self
    }

    pub(crate) fn transcription_service(&self) -> Option<Arc<TranscriptionService>> {
        self.transcription.clone()
    }
}
