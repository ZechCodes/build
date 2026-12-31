use super::{AssetAuthorization, FrameIntake};
use crate::transport::{self, TransportError};

/// The session key stays inside the carrier even for a separate asset wire.
pub(crate) struct AssetCipher(String);

impl AssetCipher {
    pub(crate) fn seal(&self, bytes: &[u8]) -> Result<Vec<u8>, TransportError> {
        transport::seal_session_bytes(&self.0, bytes)
    }

    pub(crate) fn open(&self, bytes: &[u8]) -> Result<Vec<u8>, TransportError> {
        transport::open_session_bytes(&self.0, bytes)
    }

    #[cfg(test)]
    pub(crate) fn testing() -> Self {
        Self(transport::generate_session_key())
    }
}

impl FrameIntake {
    /// Capture the session cipher for an already authorized app Opening.
    pub(crate) fn asset_cipher(&self, authority: &AssetAuthorization) -> Option<AssetCipher> {
        let app = &authority.0;
        let sessions = self.registry.sessions.lock().unwrap();
        let open = sessions.get(app.session_id())?;
        (open.still_open.is(&app.opening()) && app.read_is_live())
            .then(|| AssetCipher(open.key.clone()))
    }
}
