//! Certificate requests can outlast the signed approval that started them. The
//! bridge finishes one on its own and reports progress in the next listing.
//! Jobs die on restart, and with the Opening that approved them.
use super::{current, snapshot, tailscale, target, Connections, Offer, Profile, Target};
use crate::execution::session::Opening;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;

pub(super) const PENDING: &str = "tailscale_pending";
// Answer well before the app stops polling for this approval.
const REPLY_WITHIN: Duration = Duration::from_secs(12);

type Outcome = Result<Value, &'static str>;

// One request per state directory. `Some` keeps a failure nobody waited for.
static REQUESTS: LazyLock<Mutex<HashMap<PathBuf, Option<&'static str>>>> =
    LazyLock::new(Mutex::default);

struct Running(PathBuf);

impl Running {
    fn begin(root: &Path) -> Option<Self> {
        let mut requests = REQUESTS.lock().unwrap();
        if requests.get(root) == Some(&None) {
            return None;
        }
        requests.insert(root.to_owned(), None);
        Some(Self(root.to_owned()))
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        REQUESTS.lock().unwrap().remove(&self.0);
    }
}

/// Read this before loading settings. A finished request has already saved.
pub(super) fn progress(root: &Path) -> Option<&'static str> {
    let mut requests = REQUESTS.lock().unwrap();
    match *requests.get(root)? {
        None => Some(PENDING),
        Some(_) => requests.remove(root).flatten(),
    }
}

pub(super) struct Approved {
    pub root: PathBuf,
    pub opening: Opening,
    pub state: Connections,
    pub offer: Offer,
    pub target: Target,
}

impl Approved {
    pub(super) fn check(
        root: PathBuf,
        opening: Opening,
        revision: u64,
        offer: Offer,
        renew_id: Option<&str>,
    ) -> Option<Self> {
        let state = current(&root, revision).ok()?;
        let target = target(&root, &state, &offer)?;
        (target.renew_id(&state) == renew_id).then_some(Self {
            root,
            opening,
            state,
            offer,
            target,
        })
    }

    async fn obtain(self, binary: PathBuf) -> Outcome {
        if tailscale::discover_with(&binary).await? != self.offer {
            return Err("tailscale_changed");
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (tls_cert, tls_key) = tokio::select! {
            biased;
            () = self.opening.closed() => return Err("changed"),
            pair = tailscale::issue(&self.root, &self.offer, &id, &binary) => pair?,
        };
        tokio::task::spawn_blocking(move || self.save(id, tls_cert, tls_key))
            .await
            .map_err(|_| "changed")?
    }

    // A new profile still needs a separate approved add or edit. Renewal
    // only changes the credentials of the explicitly selected route.
    fn save(self, id: String, tls_cert: PathBuf, tls_key: PathBuf) -> Outcome {
        let Self {
            root,
            opening,
            mut state,
            offer,
            target,
        } = self;
        let directory = tailscale::directory(&root, &offer, &id);
        target.install(
            &mut state,
            Profile {
                id,
                label: "Tailscale".into(),
                bind: offer.bind,
                tls_cert,
                tls_key,
                ca: None,
            },
        );
        if !opening.is_open() || state.commit(&root).is_err() {
            // A durability error after rename can leave a committed profile.
            if Connections::load(&root).is_ok_and(|s| {
                !s.profiles
                    .iter()
                    .any(|p| p.tls_cert.starts_with(&directory))
            }) {
                let _ = std::fs::remove_dir_all(directory);
            }
            return Err("changed");
        }
        state.revision += 1;
        Ok(snapshot(&root, &state))
    }
}

pub(super) async fn request(approved: Approved) -> Value {
    match tailscale::program() {
        Ok(binary) => request_with(approved, binary.to_owned(), REPLY_WITHIN).await,
        Err(reason) => json!({"reason":reason}),
    }
}

async fn request_with(approved: Approved, binary: PathBuf, wait: Duration) -> Value {
    let root = approved.root.clone();
    let Some(running) = Running::begin(&root) else {
        return json!({"reason":PENDING});
    };
    let (done, outcome) = oneshot::channel();
    tokio::spawn(async move {
        let outcome = approved.obtain(binary).await;
        // A listing sent straight after the reply must not say pending.
        drop(running);
        if let Err(Err(reason)) = done.send(outcome) {
            REQUESTS.lock().unwrap().entry(root).or_insert(Some(reason));
        }
    });
    match tokio::time::timeout(wait, outcome).await {
        Ok(Ok(Ok(result))) => result,
        Ok(Ok(Err(reason))) => json!({"reason":reason}),
        Ok(Err(_)) => json!({"reason":"tailscale_failed"}),
        Err(_) => json!({"reason":PENDING}),
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::manual;
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn cli(root: &Path, cert: &str) -> PathBuf {
        let status = json!({"BackendState":"Running", "CertDomains":["desk.tail1234.ts.net"],
            "Self":{"DNSName":"desk.tail1234.ts.net.", "TailscaleIPs":["100.81.80.46"]}});
        let path = root.join("fixture");
        let script = format!("#!/bin/sh\n[ \"$1\" = cert ] || {{ echo '{status}'; exit; }}\necho run >> \"$(dirname \"$0\")/runs\"\n{cert}\n");
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    fn issued(root: &Path) -> usize {
        std::fs::read_dir(root)
            .unwrap()
            .filter(|entry| {
                let name = entry.as_ref().unwrap().file_name();
                name.to_string_lossy().starts_with("tailscale-")
            })
            .count()
    }

    async fn eventually(check: impl Fn() -> bool) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !check() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn a_slow_request_reports_progress_and_never_starts_twice() {
        let tmp = crate::test_support::private_tempdir();
        let root = tmp.path();
        let (state, offer) = manual(root);
        let opening = Opening::testing();
        let binary = cli(
            root,
            "while [ ! -f \"$(dirname \"$0\")/go\" ]; do sleep 0.05; done; echo denied >&2; exit 1",
        );
        let send = || {
            let id = state.direct[0].id.as_str();
            let approved = Approved::check(
                root.into(),
                opening.clone(),
                state.revision,
                offer.clone(),
                Some(id),
            );
            request_with(
                approved.unwrap(),
                binary.clone(),
                Duration::from_millis(300),
            )
        };
        assert_eq!(send().await, json!({"reason":PENDING}));
        assert_eq!(send().await, json!({"reason":PENDING}));
        assert_eq!(progress(root), Some(PENDING));
        eventually(|| root.join("runs").exists()).await;
        std::fs::write(root.join("go"), []).unwrap();
        eventually(|| REQUESTS.lock().unwrap().get(root) != Some(&None)).await;
        eventually(|| REQUESTS.lock().unwrap().contains_key(root)).await;
        // The failure nobody waited for is reported once.
        assert_eq!(progress(root), Some("tailscale_permission"));
        assert_eq!(progress(root), None);
        assert_eq!(std::fs::read_to_string(root.join("runs")).unwrap(), "run\n");
        assert_eq!(issued(root), 0);
        assert!(Connections::load(root).unwrap() == state);
        // A failure within the window goes to the caller and isn't repeated.
        assert_eq!(send().await, json!({"reason":"tailscale_permission"}));
        assert_eq!(progress(root), None);
    }

    #[tokio::test]
    async fn closing_the_approving_session_stops_the_request_and_removes_its_files() {
        let tmp = crate::test_support::private_tempdir();
        let root = tmp.path();
        let (state, offer) = manual(root);
        let opening = Opening::testing();
        let binary = cli(root, "exec sleep 60");
        let approved = Approved::check(
            root.into(),
            opening.clone(),
            state.revision,
            offer,
            Some(&state.direct[0].id),
        );
        let reply = request_with(approved.unwrap(), binary, Duration::from_millis(300)).await;
        assert_eq!(reply, json!({"reason":PENDING}));
        eventually(|| issued(root) == 1).await;
        opening.invalidate();
        eventually(|| issued(root) == 0).await;
        eventually(|| progress(root) != Some(PENDING)).await;
        assert!(Connections::load(root).unwrap() == state);
    }
}
