//! Device-wide discovery for the isolated app, independent of agent sessions.

use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::Duration;

use crate::harness::dynamic_catalog::{Discovery, DiscoveryError, DynamicHarness, DynamicOffer};
use crate::harness::installed::Readings;

use super::{Error, OpenCode};

const REFRESH: Duration = Duration::from_secs(2);
const RETRY: Duration = Duration::from_secs(5);

pub(crate) fn start(readings: &Arc<Readings>, home: PathBuf, bridge_exe: PathBuf) {
    let Some(binary) = std::env::var_os("BUILD_TEST_OPENCODE").map(PathBuf::from) else {
        return;
    };
    readings.publish_dynamic_offer(status(Discovery::Loading));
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
                Err(_) => publish_error(&owner, Error::Startup),
            }
        });
    if started.is_err() {
        publish_error(&Arc::downgrade(readings), Error::Startup);
    }
}

async fn run(owner: Weak<Readings>, binary: PathBuf, home: PathBuf, bridge_exe: PathBuf) {
    while owner.strong_count() != 0 {
        match OpenCode::start(&binary, &home, &bridge_exe).await {
            Ok(server) => observe(&owner, server).await,
            Err(error) => publish_error(&owner, error),
        }
        tokio::time::sleep(RETRY).await;
    }
}

async fn observe(owner: &Weak<Readings>, server: OpenCode) {
    // Keep the same native registry while providers load asynchronously. A
    // server per read would repeatedly discard their activation progress.
    while owner.strong_count() != 0 {
        if let Err(error) = server.check_running() {
            publish_error(owner, error);
            break;
        }
        match server.discover_catalog().await {
            Ok(catalog) => {
                if let Some(readings) = owner.upgrade() {
                    readings.publish_dynamic_offer(catalog.initial_offer().clone());
                }
            }
            Err(error) => publish_error(owner, error),
        }
        tokio::time::sleep(REFRESH).await;
    }
    let _ = server.shutdown().await;
}

fn publish_error(owner: &Weak<Readings>, error: Error) {
    if let Some(readings) = owner.upgrade() {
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
