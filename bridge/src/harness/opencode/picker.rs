//! Device-wide discovery independent of agent sessions.

use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::Duration;

use crate::harness::dynamic_catalog::{Discovery, DiscoveryError, DynamicHarness, DynamicOffer};
use crate::harness::installed::Readings;

use super::{Error, OpenCode};

const REFRESH: Duration = Duration::from_secs(2);
const RETRY: Duration = Duration::from_secs(5);

pub(crate) fn start(readings: &Arc<Readings>, binary: PathBuf, home: PathBuf, bridge_exe: PathBuf) {
    let owner = Arc::downgrade(readings);
    let started = std::thread::Builder::new()
        .name("opencode-catalog".into())
        .spawn(move || {
            match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => crate::timing::driving_runtime(|| {
                    runtime.block_on(run(owner, binary, home, bridge_exe))
                }),
                Err(_) => eprintln!("OpenCode catalog: {}", Error::Startup),
            }
        });
    if started.is_err() {
        eprintln!("OpenCode catalog: {}", Error::Startup);
    }
}

async fn run(owner: Weak<Readings>, binary: PathBuf, home: PathBuf, bridge_exe: PathBuf) {
    let mut last_error = None;
    while owner.strong_count() != 0 {
        match OpenCode::start(&binary, &home, &bridge_exe).await {
            Ok(server) => {
                // Verify that this server has the API and configuration an
                // agent needs before making its device models selectable.
                match server.client.reject_mcp_override().await {
                    Ok(()) => observe(&owner, server, &mut last_error).await,
                    Err(error) => publish_error(&owner, error, &mut last_error),
                }
            }
            Err(error) => publish_error(&owner, error, &mut last_error),
        }
        tokio::time::sleep(RETRY).await;
    }
}

async fn observe(owner: &Weak<Readings>, server: OpenCode, last_error: &mut Option<Error>) {
    // Keep the same native registry while providers load asynchronously. A
    // server per read would repeatedly discard their activation progress.
    while owner.strong_count() != 0 {
        if let Err(error) = server.check_running() {
            publish_error(owner, error, last_error);
            break;
        }
        match server.discover_catalog().await {
            Ok(catalog) => {
                *last_error = None;
                if let Some(readings) = owner.upgrade() {
                    readings.publish_dynamic_offer(catalog.initial_offer().clone());
                }
            }
            Err(error) => publish_error(owner, error, last_error),
        }
        tokio::time::sleep(REFRESH).await;
    }
    let _ = server.shutdown().await;
}

fn publish_error(owner: &Weak<Readings>, error: Error, last_error: &mut Option<Error>) {
    if let Some(readings) = owner.upgrade() {
        if last_error.replace(error) != Some(error) {
            eprintln!("OpenCode catalog: {error}");
        }
        // Keep startup failures out of the picker. A size refusal is itself
        // a catalog observation and gives the user a specific recovery path.
        if error != Error::TooLarge
            && readings
                .dynamic_catalog_snapshot()
                .offer(DynamicHarness::OpenCode)
                .is_none()
        {
            return;
        }
        let code = match error {
            Error::Unavailable => DiscoveryError::Unavailable,
            Error::Unsupported => DiscoveryError::UnsupportedVersion,
            Error::TimedOut => DiscoveryError::TimedOut,
            Error::TooLarge => DiscoveryError::CatalogTooLarge,
            _ => DiscoveryError::Failed,
        };
        readings.publish_dynamic_offer(status(Discovery::Error { code }));
    }
}

fn status(discovery: Discovery) -> DynamicOffer {
    DynamicOffer {
        id: DynamicHarness::OpenCode,
        label: String::new(),
        discovery,
        complete: Some(false),
        dropped_models: 0,
        providers: Vec::new(),
    }
}
