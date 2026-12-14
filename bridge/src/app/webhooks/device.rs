//! This device's hooks, built once at daemon start. Only a paired device
//! with a task store has any; the recipient keyring and the pinned scripts
//! live in an owner-only directory under the state root.
//!
//! Wiring gives two things: the hook controls on the app (#1519), and the
//! [`DeviceWebhooks`] the daemon turns into the runner's service once the
//! app is shared. Both use one keyring instance, so registration, call
//! opening and key pruning take the same lock, and the same script root.
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::app::AppState;
use crate::http::hosted::webhook_device::WebhookDeviceClient;
use crate::identity::StoredIdentity;
use crate::store::Store;
use crate::webhook_controls::{HookControls, HookControlsConfig};
use crate::webhook_crypto::{key_clock_ms, RecipientKeyStore};
use crate::webhook_handler::{HandlerLimits, ScriptStore};
use crate::webhook_runner::{
    PinnedScripts, RunnerClock, RunnerParts, ServiceStop, ServiceTiming, WebhookRunner,
    WebhookService,
};
use crate::webhook_socket::{RevocationGate, WebhookSocket};

/// What the runner service is built from, for a device that has hooks.
pub struct DeviceWebhooks {
    store: Store,
    keys: RecipientKeyStore,
    scripts_root: PathBuf,
    identity: StoredIdentity,
    api_url: String,
}

impl AppState {
    /// Wire hook controls for `stored`, the paired identity `issuer`
    /// approved, and return what the runner is built from. Without one, or
    /// when the private files can't be opened, the device simply has no
    /// hooks: no controls and no runner.
    pub fn with_device_webhooks(
        self,
        stored: Option<&StoredIdentity>,
        issuer: &str,
        state_root: &Path,
    ) -> (Self, Option<DeviceWebhooks>) {
        let (Some(identity), Some(store)) = (stored, self.store.clone()) else {
            return (self, None);
        };
        let Ok(api) = WebhookDeviceClient::new(identity, issuer) else {
            return (self, None);
        };
        let private = state_root.join("webhooks");
        let Some(keys) = RecipientKeyStore::in_dir(&private, &identity.device_id) else {
            return (self, None);
        };
        let scripts_root = private.join("scripts");
        let scripts = match crate::private_dir::create_all(&private)
            .and_then(|()| ScriptStore::open(&scripts_root))
        {
            Ok(scripts) => scripts,
            Err(_) => {
                eprintln!("webhooks: private state directory unavailable");
                return (self, None);
            }
        };
        let device = DeviceWebhooks {
            store: store.clone(),
            keys: keys.clone(),
            scripts_root,
            identity: identity.clone(),
            api_url: issuer.to_owned(),
        };
        let controls = HookControls::new(HookControlsConfig {
            store,
            api,
            keys,
            scripts,
            identity_private_key_b64: identity.identity_private_key_b64.clone(),
            issuer: issuer.to_owned(),
        });
        (self.with_webhook_settings(Arc::new(controls)), Some(device))
    }
}

impl DeviceWebhooks {
    pub fn device_id(&self) -> &str {
        &self.identity.device_id
    }

    /// The keyring the runner opens calls with, for app tests that publish
    /// a recipient key without the hosted service.
    #[cfg(test)]
    pub(in crate::app) fn keys(&self) -> &RecipientKeyStore {
        &self.keys
    }

    /// The runner over the shared `app`, as a service to spawn once the
    /// store can no longer be rolled back, and the handle that stops it.
    /// `None` when the script root can no longer be opened.
    pub fn service(
        self,
        app: Arc<Mutex<AppState>>,
    ) -> Option<(impl Future<Output = ()> + Send + 'static, ServiceStop)> {
        self.tuned_service(app, ServiceTuning::default())
    }

    /// [`Self::service`] with `tuning` in place of the production defaults.
    pub(in crate::app) fn tuned_service(
        self,
        app: Arc<Mutex<AppState>>,
        tuning: ServiceTuning,
    ) -> Option<(impl Future<Output = ()> + Send + 'static, ServiceStop)> {
        let scripts = (tuning.scripts)(&self.scripts_root).ok()?;
        let gate = RevocationGate::new();
        let runner = WebhookRunner::new(RunnerParts {
            store: self.store.clone(),
            keys: self.keys,
            gate: gate.clone(),
            handler: Arc::new(PinnedScripts::new(scripts, tuning.limits)),
            agents: app,
            clock: tuning.clock,
        });
        let (service, stop) = WebhookService::new(Arc::new(runner), tuning.timing);
        let socket =
            WebhookSocket::new(self.store, &self.identity, &self.api_url, gate).map(tuning.socket);
        let serve = service.serve(move |shutdown| async move {
            match socket {
                Ok(socket) => socket.run(shutdown).await,
                Err(error) => crate::logline::say(format!("webhook socket: not started: {error}")),
            }
        });
        Some((serve, stop))
    }
}

/// What the daemon's service is built with. Tests shorten its waits and
/// limits, drive its clock and point its socket at a local server.
pub(in crate::app) struct ServiceTuning {
    pub timing: ServiceTiming,
    pub limits: HandlerLimits,
    pub clock: RunnerClock,
    pub socket: Box<dyn FnOnce(WebhookSocket) -> WebhookSocket + Send>,
    /// Opens the script root the runner runs from.
    pub scripts: fn(&Path) -> std::io::Result<ScriptStore>,
}

impl Default for ServiceTuning {
    fn default() -> Self {
        Self {
            timing: ServiceTiming::default(),
            limits: HandlerLimits::default(),
            clock: Arc::new(key_clock_ms),
            socket: Box::new(|socket| socket),
            scripts: ScriptStore::open,
        }
    }
}
