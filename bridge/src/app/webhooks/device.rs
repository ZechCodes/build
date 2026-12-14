//! This device's hook controls, built once at daemon start. Only a paired
//! device with a task store has any; the recipient keyring and the pinned
//! scripts live in an owner-only directory under the state root.
use std::path::Path;
use std::sync::Arc;

use crate::app::AppState;
use crate::http::hosted::webhook_device::WebhookDeviceClient;
use crate::identity::StoredIdentity;
use crate::webhook_controls::{HookControls, HookControlsConfig};
use crate::webhook_crypto::RecipientKeyStore;
use crate::webhook_handler::ScriptStore;

impl AppState {
    /// Wire hook controls for `stored`, the paired identity `issuer`
    /// approved. Without one, or when the private files can't be opened,
    /// the device simply has no hooks to manage.
    pub fn with_device_webhooks(
        self,
        stored: Option<&StoredIdentity>,
        issuer: &str,
        state_root: &Path,
    ) -> Self {
        let (Some(identity), Some(store)) = (stored, self.store.clone()) else {
            return self;
        };
        let Ok(api) = WebhookDeviceClient::new(identity, issuer) else {
            return self;
        };
        let private = state_root.join("webhooks");
        let Some(keys) = RecipientKeyStore::in_dir(&private, &identity.device_id) else {
            return self;
        };
        let scripts = match crate::private_dir::create_all(&private)
            .and_then(|()| ScriptStore::open(&private.join("scripts")))
        {
            Ok(scripts) => scripts,
            Err(_) => {
                eprintln!("webhooks: private state directory unavailable");
                return self;
            }
        };
        let controls = HookControls::new(HookControlsConfig {
            store,
            api,
            keys,
            scripts,
            identity_private_key_b64: identity.identity_private_key_b64.clone(),
            issuer: issuer.to_owned(),
        });
        self.with_webhook_settings(Arc::new(controls))
    }
}
