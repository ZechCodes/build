//! The webhook socket's auth proof (#1518): one fixed purpose and one
//! fixed audience, so the socket never names either itself.

use crate::http::discovery::{PairedDeviceProof, ProofError};
use crate::identity::StoredIdentity;

/// The JWS `typ` of a webhook socket proof.
pub(crate) const PROOF_TYPE: &str = "build-http-webhook-socket+jwt";

/// The audience a webhook socket proof names for `device_id` at `issuer`.
pub(crate) fn proof_audience(issuer: &str, device_id: &str) -> String {
    format!("{issuer}/api/devices/{device_id}/webhook-socket")
}

/// Signs the answer to a webhook socket challenge for a paired device.
pub(crate) struct WebhookSocketProof(PairedDeviceProof);

impl WebhookSocketProof {
    /// Refuses an identity that is not approved by `issuer`.
    pub(crate) fn new(identity: &StoredIdentity, issuer: &str) -> Result<Self, ProofError> {
        PairedDeviceProof::new(identity, issuer).map(Self)
    }

    pub(crate) fn device_id(&self) -> &str {
        self.0.device_id()
    }

    pub(crate) fn issuer(&self) -> &str {
        self.0.issuer()
    }

    /// The proof for one challenge `nonce`, issued at `now` (seconds).
    pub(crate) fn nonce_proof(&self, nonce: &str, now: u64) -> Result<String, ProofError> {
        self.0.sign(
            PROOF_TYPE,
            proof_audience(self.issuer(), self.device_id()),
            now,
            serde_json::json!({ "nonce": nonce }),
        )
    }
}

#[cfg(test)]
#[path = "webhook_socket_proof_tests.rs"]
mod tests;
