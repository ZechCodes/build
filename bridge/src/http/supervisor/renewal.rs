//! A serving generation owns exactly one leaf, its authority and its sockets.
//! Same-leaf chains can be replaced in place. A different leaf goes through
//! the endpoint predecessor/acknowledgement protocol after fencing the old one.
use super::*;
use crate::http::connections::Direct;
use crate::http::tls::{self, ValidatedTls};
use arc_swap::ArcSwap;
use notify::{RecursiveMode, Watcher};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use std::time::SystemTime;
use tokio::sync::Notify;

pub struct Endpoint {
    pub identity: StoredIdentity,
    pub issuer: String,
    pub web_origin: String,
    pub state_path: PathBuf,
    pub state_root: PathBuf,
    pub execution: Arc<ExecutionService>,
    #[cfg(test)]
    pub test_issuer: Option<String>,
}

enum Transition {
    Shutdown,
    Retry,
    Replace(Option<ValidatedTls>),
}

struct Current(ArcSwap<ValidatedTls>);

impl std::fmt::Debug for Current {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Direct HTTPS certificate")
    }
}

impl ResolvesServerCert for Current {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let current = self.0.load();
        if SystemTime::now() >= current.expires {
            return None;
        }
        current.identity.config.cert_resolver.resolve(hello)
    }
}

impl Current {
    fn server(self: &Arc<Self>) -> Arc<rustls::ServerConfig> {
        let mut config = (*self.0.load().identity.config).clone();
        config.cert_resolver = self.clone();
        Arc::new(config)
    }
}

struct Files {
    route: Direct,
    wake: Arc<Notify>,
    _watcher: Option<notify::RecommendedWatcher>,
    warned_leaf: std::sync::Mutex<Option<String>>,
}

impl Files {
    fn new(root: &Path, route: Direct) -> Self {
        let wake = Arc::new(Notify::new());
        let watcher = watch_files(root, &route, wake.clone())
            .inspect_err(|_| {
                eprintln!("HTTP certificate watch unavailable, checking periodically");
            })
            .ok();
        Self {
            route,
            wake,
            _watcher: watcher,
            warned_leaf: std::sync::Mutex::new(None),
        }
    }

    async fn read(&self) -> Option<ValidatedTls> {
        let route = self.route.clone();
        let result = tokio::task::spawn_blocking(move || tls::validate(&route))
            .await
            .unwrap_or_else(|_| Err("certificate worker failed".into()));
        match result {
            Ok(tls) => {
                if tls.unknown_issuer {
                    let mut previous = self.warned_leaf.lock().unwrap();
                    let fingerprint = &tls.identity.certificate_fingerprint;
                    if previous.as_ref() != Some(fingerprint) {
                        eprintln!("{}", self.route.issuer_warning());
                        *previous = Some(fingerprint.clone());
                    }
                }
                Some(tls)
            }
            Err(error) => {
                eprintln!("Direct HTTPS certificate check failed: {error}. Retrying.");
                None
            }
        }
    }

    async fn next(&self) -> ValidatedTls {
        let mut delay = if cfg!(test) { 1 } else { 60 };
        loop {
            tokio::select! {
                _ = self.wake.notified() => tokio::time::sleep(Duration::from_millis(100)).await,
                _ = tokio::time::sleep(Duration::from_secs(delay)) => (),
            }
            if let Some(candidate) = self.read().await {
                return candidate;
            }
            delay = 5;
        }
    }

    async fn replacement(&self, current: &Current) -> Option<ValidatedTls> {
        loop {
            let expires = current.0.load().expires;
            let candidate = tokio::select! {
                biased;
                () = expiry(expires) => return None,
                validated = self.next() => validated,
            };
            let previous = current.0.load();
            if candidate.identity.certificate_fingerprint
                != previous.identity.certificate_fingerprint
            {
                return Some(candidate);
            }
            if candidate.chain_digest != previous.chain_digest
                || candidate.expires != previous.expires
            {
                current.0.store(Arc::new(candidate));
            }
        }
    }
}

async fn expiry(deadline: SystemTime) {
    // Recompare wall time after suspend and clock adjustments.
    while let Ok(left) = deadline.duration_since(SystemTime::now()) {
        if left.is_zero() {
            break;
        }
        tokio::time::sleep(left.min(Duration::from_secs(1))).await;
    }
}

fn watch_files(
    root: &Path,
    route: &Direct,
    wake: Arc<Notify>,
) -> notify::Result<notify::RecommendedWatcher> {
    let paths = [
        Some(route.settings.tls_cert.clone()),
        Some(route.settings.tls_key.clone()),
        route.ca.clone(),
        Some(root.join("connections.reload")),
    ];
    let parents: std::collections::HashSet<_> = paths
        .iter()
        .flatten()
        .filter_map(|path| path.parent().map(Path::to_owned))
        .collect();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if event.map_or(true, |event| {
            !event.kind.is_access()
                && event
                    .paths
                    .iter()
                    .any(|p| paths.iter().flatten().any(|path| path == p))
        }) {
            wake.notify_one();
        }
    })?;
    for parent in parents {
        watcher.watch(&parent, RecursiveMode::NonRecursive)?;
    }
    Ok(watcher)
}

impl Endpoint {
    async fn prepare(&self, route: &Direct, current: &Current) -> Result<PreparedHttp, String> {
        let settings = &route.settings;
        let origin = CanonicalOrigin::parse(&settings.origin)
            .map_err(|error| format!("invalid HTTP origin: {error}"))?;
        let issuer = CanonicalOrigin::parse(&self.issuer)
            .map_err(|error| format!("invalid hosted issuer: {error}"))?;
        let allowed = settings
            .allowed_origins
            .as_deref()
            .unwrap_or_else(|| std::slice::from_ref(&self.web_origin));
        let policy = HttpPolicy::new(origin.as_str(), allowed)?;
        let desired = EndpointPolicy {
            device_id: self.identity.device_id.clone(),
            issuer: issuer.to_string(),
            origin: origin.to_string(),
            allowed_origins: policy.canonical_allowed_origins(),
            certificate_fingerprint: current.0.load().identity.certificate_fingerprint.clone(),
            assignment_generation: None,
            option_id: route.named.then(|| route.id.clone()),
            direct_termination: route.direct_termination,
        };
        let record = prepare_record(&self.state_path, Some(desired))
            .await?
            .ok_or("HTTP endpoint intent was not persisted")?;
        let signer = endpoint_signer(&self.identity, origin, &record)?;
        let verifier = HttpAuthVerifier::new(signer.clone())
            .map_err(|error| format!("cannot construct HTTP verifier: {error}"))?;
        let registrar = self.registrar(signer.clone())?;
        let listener = prepare_listener(settings.bind, |_| async {
            register_generation(&registrar, &record, true).await;
            acknowledge_record(&self.state_path, record).await?;
            if current.0.load().expires <= SystemTime::now() {
                return Err("HTTP certificate expired during registration".into());
            }
            Ok(())
        })
        .await?;
        let runtime = runtime::mount(self.execution.clone(), verifier).with_discovery(signer);
        Ok(PreparedHttp {
            listener,
            policy,
            runtime,
        })
    }

    pub async fn run(&self, route: Direct, mut signals: HttpSignals) -> Result<(), String> {
        let files = Files::new(&self.state_root, route);
        let Some(mut next) = prepare_or_shutdown(files.read(), &mut signals.shutdown).await else {
            return Ok(());
        };
        loop {
            let candidate = match next {
                Some(candidate) => candidate,
                None => tokio::select! {
                    biased;
                    () = wait_for_shutdown(&mut signals.shutdown) => return Ok(()),
                    candidate = files.next() => candidate,
                    () = self.withdraw_until_stopped() => unreachable!(),
                },
            };
            match self.generation(&files, candidate, &mut signals).await? {
                Transition::Shutdown => return Ok(()),
                Transition::Replace(tls) => {
                    if tls.is_none() {
                        eprintln!("Direct HTTPS certificate expired. Listener closed.");
                    }
                    next = tls;
                }
                Transition::Retry => {
                    let retry = async {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        files.read().await
                    };
                    let Some(reloaded) = prepare_or_shutdown(retry, &mut signals.shutdown).await
                    else {
                        return Ok(());
                    };
                    next = reloaded;
                }
            }
        }
    }

    async fn generation(
        &self,
        files: &Files,
        candidate: ValidatedTls,
        signals: &mut HttpSignals,
    ) -> Result<Transition, String> {
        let current = Arc::new(Current(ArcSwap::from_pointee(candidate)));
        // Keep one monitor alive across registration and serving, including
        // backoff and ACK persistence. Dropping preparation closes its socket.
        let replacement = files.replacement(&current);
        tokio::pin!(replacement);
        let prepared = tokio::select! {
            biased;
            () = wait_for_shutdown(&mut signals.shutdown) => return Ok(Transition::Shutdown),
            changed = &mut replacement => return Ok(Transition::Replace(changed)),
            result = self.prepare(&files.route, &current) => result,
        };
        let prepared = match prepared {
            Ok(prepared) => prepared,
            Err(error) => {
                eprintln!("Direct HTTPS unavailable: {error}. Retrying.");
                return Ok(Transition::Retry);
            }
        };

        // All named listeners share the service's planned-restart marker.
        let restart_path = if files.route.named {
            self.state_path.with_file_name("http-endpoint.json")
        } else {
            self.state_path.clone()
        };
        let invocation = restart_invocation(&restart_path);
        let (stop, stopped) = watch::channel(false);
        let serving = runtime::serve_mounted(
            prepared.listener,
            current.server(),
            prepared.policy,
            prepared.runtime.with_voice(signals.voice.clone()),
            stopped,
        );
        tokio::pin!(serving);
        signals.set_ready(true);
        let transition = tokio::select! {
            biased;
            () = wait_for_shutdown(&mut signals.shutdown) => Transition::Shutdown,
            change = &mut replacement => Transition::Replace(change),
            result = &mut serving => {
                signals.set_ready(false);
                self.withdraw_on_stop().await;
                return result.map(|_| Transition::Retry).map_err(|error| format!("HTTP listener failed: {error}"));
            }
        };
        signals.set_ready(false);
        stop.send_replace(true);
        // The runtime closes its verifier, sessions and accepted sockets
        // before a successor can register against the last acknowledged epoch.
        serving
            .await
            .map_err(|error| format!("HTTP listener failed: {error}"))?;
        if matches!(transition, Transition::Shutdown)
            && !invocation
                .is_some_and(|id| crate::http::endpoint_restart::planned(&restart_path, &id))
        {
            self.withdraw_on_stop().await;
        }
        Ok(transition)
    }

    async fn withdraw_until_stopped(&self) {
        loop {
            match self.withdraw().await {
                Ok(()) => return std::future::pending().await,
                Err(error) => eprintln!("HTTP endpoint deactivation remains pending: {error}"),
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    }

    async fn withdraw_on_stop(&self) {
        match tokio::time::timeout(Duration::from_secs(5), self.withdraw()).await {
            Ok(Ok(())) => (),
            Ok(Err(error)) => eprintln!("HTTP endpoint deactivation remains pending: {error}"),
            Err(_) => eprintln!("HTTP endpoint deactivation timed out"),
        }
    }

    async fn withdraw(&self) -> Result<(), String> {
        deactivate(&self.identity, &self.state_path, |signer| {
            self.registrar(signer)
        })
        .await
    }

    fn registrar(&self, signer: Arc<DeviceProofSigner>) -> Result<EndpointRegistrar, String> {
        #[cfg(test)]
        if let Some(base) = self.test_issuer.clone() {
            return Ok(EndpointRegistrar::with_test_endpoint(signer, base));
        }
        EndpointRegistrar::new(signer)
            .map_err(|error| format!("cannot construct endpoint registrar: {error}"))
    }
}
