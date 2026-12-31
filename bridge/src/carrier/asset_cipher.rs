use super::{CarrierHandle, FrameIntake, SessionSender};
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
    /// Admit a separate asset channel only alongside the verified, greeted app
    /// carrier of this exact Opening. The channel does not register a carrier.
    pub(crate) fn asset_cipher(
        &self,
        app: &SessionSender,
        carrier: &CarrierHandle,
    ) -> Option<AssetCipher> {
        let sessions = self.registry.sessions.lock().unwrap();
        let open = sessions.get(app.session_id())?;
        let binding = open.carriers.get(&carrier.id)?;
        (app.read_is_live()
            && open.verified_device.is_some()
            && open.still_open.is(&app.opening())
            && open.still_open.has_greeted()
            && open.sender(app.session_id(), carrier, binding).read_scope() == app.read_scope())
        .then(|| AssetCipher(open.key.clone()))
    }
}
