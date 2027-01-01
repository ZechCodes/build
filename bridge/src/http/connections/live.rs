//! Reconcile local CLI changes without restarting the daemon or its RTC peers.
use std::path::Path;
use std::time::Duration;
use tokio::sync::watch;

use super::{Connections, Direct, OriginMode};
use crate::http::{
    hosted::Services,
    supervisor::{self, HttpSignals},
};

#[derive(Clone, PartialEq, Eq)]
pub struct Selection {
    pub mode: OriginMode,
    pub direct: Option<Direct>,
}

impl Selection {
    pub fn from_settings(settings: Result<Connections, String>) -> Self {
        match settings {
            // A hosted first startup may still be waiting to save revision 1.
            Ok(settings) => Self {
                mode: settings.mode,
                direct: settings.active().cloned(),
            },
            Err(error) => {
                eprintln!("HTTP is off: {error}");
                Self {
                    mode: OriginMode::Personal,
                    direct: None,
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

pub async fn run(
    services: Services,
    mut selection: Selection,
    mut shutdown: watch::Receiver<bool>,
) -> Result<(), String> {
    loop {
        let (ready, readiness) = watch::channel(false);
        let (stop, stopped) = watch::channel(false);
        let hosted = services
            .clone()
            .run(selection.mode, readiness, stopped.clone());
        tokio::pin!(hosted);
        loop {
            let (retire, retired) = watch::channel(false);
            let personal = serve_personal(&services, selection.clone(), ready.clone(), retired);
            tokio::pin!(personal);
            let next = tokio::select! {
                biased;
                () = supervisor::wait_for_shutdown(&mut shutdown) => None,
                result = &mut hosted => {
                    retire.send_replace(true);
                    personal.await;
                    return result;
                },
                next = changed(&services.state_root, &selection) => Some(next),
                () = &mut personal => return Err("personal supervisor stopped".into()),
            };
            retire.send_replace(true);
            personal.await;
            let Some(next) = next else {
                stop.send_replace(true);
                return hosted.await;
            };
            let switch = selection.mode != next.mode;
            selection = next;
            if switch {
                stop.send_replace(true);
                hosted.await?;
                break;
            }
        }
    }
}

async fn serve_personal(
    services: &Services,
    selection: Selection,
    ready: watch::Sender<bool>,
    mut shutdown: watch::Receiver<bool>,
) {
    if selection.mode == OriginMode::Personal {
        let result = match selection.direct {
            Some(route) => {
                let endpoint = supervisor::renewal::Endpoint {
                    identity: services.identity.clone(),
                    issuer: services.issuer.clone(),
                    web_origin: services.web_origin.clone(),
                    state_path: services.state_path.clone(),
                    state_root: services.state_root.clone(),
                    execution: services.execution.clone(),
                    #[cfg(test)]
                    test_issuer: None,
                };
                endpoint
                    .run(
                        route,
                        HttpSignals {
                            shutdown: shutdown.clone(),
                            ready: Some(ready),
                            voice: services.voice.clone(),
                        },
                    )
                    .await
            }
            None => {
                let disable =
                    supervisor::reconcile_disabled(&services.identity, services.state_path.clone());
                supervisor::prepare_or_shutdown(disable, &mut shutdown)
                    .await
                    .unwrap_or(Ok(()))
            }
        };
        if let Err(error) = result {
            eprintln!("HTTP is off: {error}");
        }
    }
    supervisor::wait_for_shutdown(&mut shutdown).await;
}
