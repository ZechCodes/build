//! Reconcile local CLI changes without restarting the daemon or its RTC peers.
use crate::http::endpoint_state::EndpointRecord;
use futures_util::{stream, StreamExt};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::watch;

use super::{tailscale, Connections, Direct, OriginMode};
use crate::http::{
    hosted::Services,
    supervisor::{self, HttpSignals},
};

#[derive(Clone, PartialEq, Eq)]
pub struct Selection {
    pub mode: OriginMode,
    pub direct: Vec<Direct>,
}

impl Selection {
    pub fn from_settings(settings: Result<Connections, String>) -> Self {
        match settings {
            // A hosted first startup may still be waiting to save revision 1.
            Ok(settings) => Self {
                mode: settings.mode,
                direct: settings.direct.into_iter().filter(|d| d.enabled).collect(),
            },
            Err(error) => {
                eprintln!("HTTP is off: {error}");
                Self {
                    mode: OriginMode::Personal,
                    direct: Vec::new(),
                }
            }
        }
    }
}

pub(super) async fn changed(root: &Path, current: &Selection) -> Selection {
    let mut warned = false;
    loop {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let path = root.to_owned();
        let saved = tokio::task::spawn_blocking(move || Connections::load(&path))
            .await
            .unwrap_or_else(|_| Err("settings worker failed".into()));
        // An absent file is revision zero for first-time CLI edits, never
        // a request to switch a running service back to hosted mode.
        if !saved.as_ref().is_ok_and(|settings| settings.revision > 0) {
            if !warned {
                eprintln!("Could not read valid connections.json. Keeping the current HTTPS settings and retrying.");
                warned = true;
            }
            continue;
        }
        warned = false;
        let next = Selection::from_settings(saved);
        if &next != current {
            return next;
        }
    }
}

impl Selection {
    fn desired(&self, legacy: &Path) -> HashMap<PathBuf, Direct> {
        self.direct
            .iter()
            .map(|route| {
                let path = if route.named {
                    legacy.with_file_name(format!("http-option-{}.json", route.id))
                } else {
                    legacy.to_owned()
                };
                (path, route.clone())
            })
            .collect()
    }
}

struct Running {
    route: Direct,
    stop: watch::Sender<bool>,
    task: tokio::task::JoinHandle<Result<(), String>>,
    readiness: watch::Receiver<bool>,
}

type Workers = HashMap<PathBuf, Running>;

async fn reconcile(services: &Services, running: &mut Workers, desired: HashMap<PathBuf, Direct>) {
    // Stop every conflicting bind before starting replacements. An unchanged
    // sibling keeps its original task, monitor, verifier and open sockets.
    let mut stopping = Vec::new();
    for path in running.keys().cloned().collect::<Vec<_>>() {
        if desired.get(&path) != Some(&running[&path].route) {
            let worker = running.remove(&path).unwrap();
            worker.stop.send_replace(true);
            stopping.push(worker.task);
        }
    }
    for task in stopping {
        if !matches!(task.await, Ok(Ok(()))) {
            eprintln!("A Direct HTTPS supervisor stopped unexpectedly.");
        }
    }
    for (path, route) in desired {
        running.entry(path.clone()).or_insert_with(|| {
            let endpoint = supervisor::renewal::Endpoint {
                identity: services.identity.clone(),
                issuer: services.issuer.clone(),
                web_origin: services.web_origin.clone(),
                state_path: path,
                state_root: services.state_root.clone(),
                execution: services.execution.clone(),
                #[cfg(test)]
                test_issuer: None,
            };
            let (ready, readiness) = watch::channel(false);
            let (stop, shutdown) = watch::channel(false);
            let signals = HttpSignals {
                shutdown,
                ready: Some(ready),
                voice: services.voice.clone(),
            };
            let selected = route.clone();
            let task = tokio::spawn(async move {
                if !tailscale::managed(&endpoint.state_root, &selected) {
                    return endpoint.run(selected, signals).await;
                }
                // The same worker owns issuance and serving. Disabling or
                // replacing the route also cancels an in-flight renewal.
                let mut stopped = signals.shutdown.clone();
                let serving = endpoint.run(selected.clone(), signals);
                tokio::pin!(serving);
                tokio::select! {
                    biased;
                    result = &mut serving => return result,
                    () = supervisor::wait_for_shutdown(&mut stopped) => {},
                    () = tailscale::maintain(&endpoint.state_root, &selected) => unreachable!(),
                }
                serving.await
            });
            Running {
                route,
                stop,
                task,
                readiness,
            }
        });
    }
}

// Discover pending withdrawals even if a process exited between a durable
// removal and the watcher seeing it. Never sweep the hosted file in hosted mode.
fn retired(legacy: &Path, mode: OriginMode, active: &HashSet<PathBuf>) -> Vec<PathBuf> {
    let mut retired = Vec::new();
    if mode == OriginMode::Personal && !active.contains(legacy) {
        retired.push(legacy.to_owned());
    }
    let Some(entries) = legacy.parent().and_then(|p| std::fs::read_dir(p).ok()) else {
        return retired;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if active.contains(&path) {
            continue;
        }
        let name = entry.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|s| s.strip_prefix("http-option-"))
            .and_then(|s| s.strip_suffix(".json"))
            .filter(|id| super::canonical_id(id))
        else {
            continue;
        };
        if let Ok(Some(record)) = EndpointRecord::current(&path) {
            if record.policy.option_id.as_deref() == Some(id)
                && (record.enabled
                    || record.registered_epoch.as_ref() != Some(&record.endpoint_epoch))
            {
                retired.push(path);
            }
        }
    }
    retired
}

async fn withdraw_removed(services: &Services, mode: OriginMode, active: HashSet<PathBuf>) {
    let legacy = services.state_path.clone();
    let mut paths = tokio::task::spawn_blocking(move || retired(&legacy, mode, &active))
        .await
        .unwrap_or_default();
    // Bound parallel withdrawals and avoid starving a later one during an
    // outage. A settings change cancels this loop before re-enabling an ID.
    while !paths.is_empty() {
        paths = stream::iter(paths)
            .map(|path| async move {
                let disable = supervisor::reconcile_disabled(&services.identity, path.clone());
                match tokio::time::timeout(Duration::from_secs(10), disable).await {
                    Ok(Ok(())) => None,
                    _ => Some(path),
                }
            })
            .buffer_unordered(4)
            .filter_map(std::future::ready)
            .collect()
            .await;
        tokio::time::sleep(Duration::from_secs(10)).await;
    }
    std::future::pending().await
}

async fn report_ready(workers: &mut Workers, ready: &watch::Sender<bool>) {
    loop {
        let mut serving = false;
        let mut changes = futures_util::stream::FuturesUnordered::new();
        for worker in workers.values_mut() {
            if worker.readiness.has_changed().is_ok() {
                serving |= *worker.readiness.borrow_and_update();
                changes.push(worker.readiness.changed());
            }
        }
        ready.send_if_modified(|value| {
            let changed = *value != serving;
            *value = serving;
            changed
        });
        if changes.next().await.is_none() {
            return std::future::pending().await;
        }
    }
}

pub async fn run(
    services: Services,
    mut selection: Selection,
    mut shutdown: watch::Receiver<bool>,
) -> Result<(), String> {
    let mut workers = Workers::new();
    let result = 'outer: loop {
        let (ready, readiness) = watch::channel(false);
        let (stop, stopped) = watch::channel(false);
        let hosted = services.clone().run(selection.mode, readiness, stopped);
        tokio::pin!(hosted);
        loop {
            reconcile(
                &services,
                &mut workers,
                selection.desired(&services.state_path),
            )
            .await;
            let active = workers.keys().cloned().collect();
            let next = tokio::select! {
                biased;
                () = supervisor::wait_for_shutdown(&mut shutdown) => None,
                result = &mut hosted => break 'outer result,
                next = changed(&services.state_root, &selection) => Some(next),
                () = report_ready(&mut workers, &ready) => unreachable!(),
                () = withdraw_removed(&services, selection.mode, active) => unreachable!(),
            };
            let Some(next) = next else {
                stop.send_replace(true);
                let (result, ()) =
                    tokio::join!(hosted, reconcile(&services, &mut workers, HashMap::new()));
                break 'outer result;
            };
            let switch = selection.mode != next.mode;
            selection = next;
            if switch {
                stop.send_replace(true);
                if let Err(error) = hosted.await {
                    break 'outer Err(error);
                }
                break;
            }
        }
    };
    reconcile(&services, &mut workers, HashMap::new()).await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::endpoint_state::EndpointPolicy;

    #[test]
    fn restart_withdraws_only_unacknowledged_or_active_orphans() {
        let root = crate::test_support::private_tempdir();
        let legacy = root.path().join("http-endpoint.json");
        let policy = EndpointPolicy {
            device_id: "device".into(),
            issuer: "https://issuer.example".into(),
            origin: "https://bridge.example".into(),
            allowed_origins: vec!["https://issuer.example".into()],
            certificate_fingerprint: "leaf".into(),
            assignment_generation: None,
            option_id: None,
            direct_termination: true,
        };
        let persist = || {
            let id = uuid::Uuid::new_v4().to_string();
            let path = root.path().join(format!("http-option-{id}.json"));
            let mut named = policy.clone();
            named.option_id = Some(id);
            EndpointRecord::prepare(&path, Some(named))
                .unwrap()
                .unwrap()
                .acknowledge(&path)
                .unwrap();
            path
        };
        let active = HashSet::from([persist()]);
        let gone = persist();
        let pending = persist();
        let done = persist();
        EndpointRecord::prepare(&pending, None).unwrap().unwrap();
        EndpointRecord::prepare(&done, None)
            .unwrap()
            .unwrap()
            .acknowledge(&done)
            .unwrap();
        let actual: HashSet<_> = retired(&legacy, OriginMode::Hosted, &active)
            .into_iter()
            .collect();
        assert_eq!(actual, HashSet::from([gone, pending]));
    }

    #[tokio::test]
    async fn editing_one_bind_preserves_sibling_worker_and_legacy_state() {
        use crate::execution::{ExecutionService, FrameHandler};
        use crate::http::hosted::LocalTransport;
        use crate::reachability::Reachability;
        use crate::timing::FrameClock;
        let directory = crate::test_support::private_tempdir();
        let services = Services {
            identity: crate::identity::generate("fixture"),
            issuer: "https://issuer.example".into(),
            web_origin: "https://issuer.example".into(),
            state_path: directory.path().join("http-endpoint.json"),
            state_root: directory.path().to_owned(),
            execution: ExecutionService::new(FrameHandler::new(FrameClock::new(), |_, _, _| {
                serde_json::Value::Null
            })),
            voice: None,
            transport: LocalTransport::new(),
            hosted_reachability: Reachability::unreachable(),
            executable: None,
        };
        let legacy = Direct {
            id: uuid::Uuid::new_v4().to_string(),
            named: false,
            imported: false,
            enabled: true,
            direct_termination: false,
            ca: None,
            settings: super::super::HttpSettings {
                bind: "127.0.0.1:9443".parse().unwrap(),
                origin: "https://legacy.example".into(),
                tls_cert: directory.path().join("missing.pem"),
                tls_key: directory.path().join("missing.key"),
                allowed_origins: None,
            },
        };
        let mut named = legacy.clone();
        named.named = true;
        named.id = uuid::Uuid::new_v4().to_string();
        named.settings.origin = "https://home.example".into();
        named.settings.bind.set_port(8443);
        let mut selection = Selection {
            mode: OriginMode::Personal,
            direct: vec![legacy, named],
        };
        let mut workers = Workers::new();
        reconcile(
            &services,
            &mut workers,
            selection.desired(&services.state_path),
        )
        .await;
        assert_eq!(workers.len(), 2);
        let id = workers[&services.state_path].task.id();
        selection.direct[1].settings.bind.set_port(8444);
        reconcile(
            &services,
            &mut workers,
            selection.desired(&services.state_path),
        )
        .await;
        assert_eq!(workers[&services.state_path].task.id(), id);
        selection.direct.pop();
        reconcile(
            &services,
            &mut workers,
            selection.desired(&services.state_path),
        )
        .await;
        assert_eq!(workers.len(), 1);
        assert_eq!(workers[&services.state_path].task.id(), id);
        reconcile(&services, &mut workers, HashMap::new()).await;
    }
}
