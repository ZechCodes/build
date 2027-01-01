//! Short-lived owner actions. The app thread owns the challenge table.
//! Network and filesystem work never hold the app lock. Jobs die on restart.
use super::{
    connections::{owner, probe},
    discovery::{bounded_json, unix_now, PairedDeviceProof},
};
use crate::api::v1::connections::{SetupRequest, SetupResult};
use crate::execution::{session::Opening, CallContext};
use crate::identity::StoredIdentity;
use aws_lc_rs::rand::{SecureRandom, SystemRandom};
use base64::{engine::general_purpose::STANDARD_NO_PAD as B64, Engine};
use dryoc::classic::crypto_box::{crypto_box_easy, crypto_box_seal_open};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

#[cfg(test)]
mod tests;

type Result<T> = std::result::Result<T, ()>;
type Reply = oneshot::Receiver<Result<String>>;

#[derive(Default)]
struct Approvals(HashMap<String, (Opening, Instant, Option<Reply>)>);

impl Approvals {
    fn issue(&mut self, opening: &Opening) -> Result<String> {
        if self.0.len() >= 16 {
            return Err(());
        }
        let mut nonce = [0; 32];
        SystemRandom::new().fill(&mut nonce).map_err(|_| ())?;
        let nonce = B64.encode(nonce);
        self.0
            .insert(nonce.clone(), (opening.clone(), Instant::now(), None));
        Ok(nonce)
    }
    fn entry(&mut self, opening: &Opening, nonce: &str) -> Result<&mut Option<Reply>> {
        let (owner, created, reply) = self.0.get_mut(nonce).ok_or(())?;
        if !opening.is(owner) || !owner.is_open() || created.elapsed() >= Duration::from_secs(30) {
            return Err(());
        }
        Ok(reply)
    }
    fn spend(&mut self, opening: &Opening, nonce: &str) -> Result<oneshot::Sender<Result<String>>> {
        let pending = self.entry(opening, nonce)?;
        if pending.is_some() {
            return Err(());
        }
        let (tx, rx) = oneshot::channel();
        *pending = Some(rx);
        Ok(tx)
    }
}

pub(crate) struct Setup {
    authority: Arc<Authority>,
    approvals: Approvals,
    runtime: tokio::runtime::Handle,
}
struct Authority {
    root: PathBuf,
    web_origin: String,
    signer: PairedDeviceProof,
    public: [u8; 32],
    secret: Zeroizing<[u8; 32]>,
    client: reqwest::Client,
    permits: Arc<tokio::sync::Semaphore>,
}

impl crate::app::AppState {
    pub fn with_connection_setup(
        mut self,
        identity: Option<&StoredIdentity>,
        config: &crate::config::BridgeConfig,
    ) -> Self {
        self.connection_setup =
            identity
                .and_then(|id| Authority::new(id, config).ok())
                .map(|authority| Setup {
                    authority: Arc::new(authority),
                    approvals: Approvals::default(),
                    runtime: tokio::runtime::Handle::current(),
                });
        self
    }
}

impl Setup {
    pub(crate) fn handle(
        &mut self,
        caller: &CallContext,
        request: SetupRequest,
    ) -> Result<SetupResult> {
        if !caller.is_verified_device(self.authority.signer.device_id())
            || !caller.session_is_open()
        {
            return Err(());
        }
        let opening = caller.opening();
        let approvals = &mut self.approvals;
        approvals
            .0
            .retain(|_, (o, t, _)| o.is_open() && t.elapsed() < Duration::from_secs(30));
        match request {
            SetupRequest::Challenge {} => Ok(SetupResult::Challenge {
                nonce: approvals.issue(&opening)?,
            }),
            SetupRequest::Submit { nonce, sealed } => {
                if sealed.len() > 10000 {
                    return Err(());
                }
                let auth = self.authority.clone();
                let permit = auth.permits.clone().try_acquire_owned().map_err(|_| ())?;
                let tx = approvals.spend(&opening, &nonce)?;
                self.runtime.spawn(async move {
                    let _permit = permit;
                    let _ = tx.send(auth.execute(&opening, &nonce, &sealed).await);
                });
                Ok(SetupResult::Pending { pending: true })
            }
            SetupRequest::Poll { nonce } => {
                let result = approvals
                    .entry(&opening, &nonce)?
                    .as_mut()
                    .ok_or(())?
                    .try_recv();
                if matches!(result, Err(oneshot::error::TryRecvError::Empty)) {
                    return Ok(SetupResult::Pending { pending: true });
                }
                approvals.0.remove(&nonce);
                Ok(SetupResult::Complete {
                    sealed: result.map_err(|_| ())??,
                })
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    challenge_id: String,
    token: String,
    payload: String,
    signature: String,
}

#[derive(Deserialize)]
struct Signed(String, String, String, String, String, String, Value);

fn verified(raw: &[u8], sig: &str, device: &str, nonce: &str) -> Result<Signed> {
    if raw.len() > 4096 {
        return Err(());
    }
    let signed: Signed = serde_json::from_slice(raw).map_err(|_| ())?;
    if signed.0 != "build.connection-setup.v1" || signed.1 != device || signed.3 != nonce {
        return Err(());
    }
    crate::transport::verify_message_b64(&signed.4, raw, sig).map_err(|_| ())?;
    Ok(signed)
}

fn key(encoded: &str) -> Result<[u8; 32]> {
    B64.decode(encoded.trim_end_matches('='))
        .map_err(|_| ())?
        .try_into()
        .map_err(|_| ())
}

impl Authority {
    fn new(id: &StoredIdentity, config: &crate::config::BridgeConfig) -> Result<Self> {
        let signer = PairedDeviceProof::new(id, &config.api_url).map_err(|_| ())?;
        let client = reqwest::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|_| ())?;
        Ok(Self {
            root: config.state_root.clone(),
            web_origin: config.web_url.clone(),
            signer,
            client,
            public: key(&id.transport.public_key_b64)?,
            secret: Zeroizing::new(key(&id.transport.private_key_b64)?),
            permits: Arc::new(tokio::sync::Semaphore::new(4)),
        })
    }

    async fn execute(&self, opening: &Opening, nonce: &str, sealed: &str) -> Result<String> {
        let cipher = B64.decode(sealed).map_err(|_| ())?;
        let mut message = Zeroizing::new(vec![0; cipher.len().checked_sub(48).ok_or(())?]);
        crypto_box_seal_open(&mut message, &cipher, &self.public, &self.secret).map_err(|_| ())?;
        let envelope: Envelope = serde_json::from_slice(&message).map_err(|_| ())?;
        let raw = B64.decode(&envelope.payload).map_err(|_| ())?;
        let Signed(_, _, generation, _, _, reply, request) =
            verified(&raw, &envelope.signature, self.signer.device_id(), nonce)?;
        let reply = key(&reply)?;
        let digest = format!("{:x}", Sha256::digest(&raw));
        let url = format!(
            "{}/api/devices/{}/connection-setup/consume",
            self.signer.issuer(),
            self.signer.device_id()
        );
        let fields = json!({
            "digest": digest, "generation": generation,
            "challenge_id": envelope.challenge_id, "token": envelope.token,
        });
        let proof = self
            .signer
            .sign(
                "build-http-connection-setup+jwt",
                url.clone(),
                unix_now().map_err(|_| ())?,
                fields,
            )
            .map_err(|_| ())?;
        let response = self
            .client
            .post(url)
            .json(&json!({"proof":proof}))
            .send()
            .await
            .map_err(|_| ())?;
        if response.status() != reqwest::StatusCode::OK {
            return Err(());
        }
        if bounded_json::<Value>(response).await.map_err(|_| ())? != json!({"approved":true}) {
            return Err(());
        }
        let result = apply(
            self.root.clone(),
            opening.clone(),
            request,
            &self.web_origin,
        )
        .await?;
        let message =
            serde_json::to_vec(&json!({"digest":digest,"result":result})).map_err(|_| ())?;
        let mut iv = [0; 24];
        SystemRandom::new().fill(&mut iv).map_err(|_| ())?;
        let mut encoded = vec![0; 24 + 16 + message.len()];
        encoded[..24].copy_from_slice(&iv);
        crypto_box_easy(&mut encoded[24..], &message, &iv, &reply, &self.secret).map_err(|_| ())?;
        Ok(B64.encode(encoded))
    }
}

async fn apply(root: PathBuf, opening: Opening, request: Value, web_origin: &str) -> Result<Value> {
    if !opening.is_open() {
        return Err(());
    }
    let action = request.get("action").and_then(Value::as_str);
    if action == Some("list") {
        return owner::list(root, request).await;
    }
    if action == Some("tailscale") {
        return owner::provision(root, opening, request).await;
    }
    if action == Some("test") {
        let diagnostics = request.get("diagnostics") == Some(&Value::Bool(true));
        use super::tls::validation::ProfileError;
        let staged = tokio::task::spawn_blocking(move || {
            if diagnostics
                && crate::http::connections::Connections::load(&root)
                    .is_ok_and(|state| request["revision"].as_u64() != Some(state.revision))
            {
                return None;
            }
            Some(owner::stage(&root, request))
        })
        .await
        .map_err(|_| ())?;
        if !opening.is_open() {
            return Err(());
        }
        let Some(staged) = staged else {
            return Ok(json!({"reason":"changed"}));
        };
        let reason = match staged {
            Ok((route, listener)) if diagnostics => {
                return Ok(probe::diagnose(route, listener, opening, web_origin).await)
            }
            Ok((route, listener)) => return Ok(probe::check(route, listener).await),
            Err(ProfileError::Name) => "certificate_name",
            Err(ProfileError::Expired) => "certificate_expired",
            Err(ProfileError::Untrusted) => "certificate_untrusted",
            Err(ProfileError::Other(_)) if diagnostics => "profile",
            Err(ProfileError::Other(_)) => return Err(()),
        };
        return Ok(json!({"reason":reason}));
    }
    if matches!(action, Some("add" | "edit")) {
        probe::release(&opening, None).await;
    }
    tokio::task::spawn_blocking(move || {
        if !opening.is_open() {
            return Err(());
        }
        owner::apply(&root, request).map_err(|_| ())
    })
    .await
    .map_err(|_| ())?
}
