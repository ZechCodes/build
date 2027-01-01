//! Catalog discovery for the configured Pi RPC harness.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::Duration;

use crate::harness::dynamic_catalog::{Discovery, DiscoveryError, DynamicHarness, DynamicOffer};
use crate::harness::installed::Readings;

use super::{Error, PiBinary, Program};

pub(in crate::harness) fn start(
    readings: &Arc<Readings>,
    binary: Program,
    home: PathBuf,
    bridge: PathBuf,
) {
    readings.publish_dynamic_offer(status(Discovery::Loading));
    let owner = Arc::downgrade(readings);
    let started = std::thread::Builder::new()
        .name("pi-rpc-catalog".into())
        .spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(_) => {
                    publish(
                        &owner,
                        status(Discovery::Error {
                            code: DiscoveryError::Failed,
                        }),
                    );
                    return;
                }
            };
            crate::timing::driving_runtime(|| {
                runtime.block_on(refresh(owner, binary, home, bridge))
            });
        });
    if started.is_err() {
        readings.publish_dynamic_offer(status(Discovery::Error {
            code: DiscoveryError::Failed,
        }));
    }
}

async fn refresh(owner: Weak<Readings>, binary: Program, home: PathBuf, bridge: PathBuf) {
    while owner.strong_count() != 0 {
        let offer = match discover(&binary, &home, &bridge).await {
            Ok(offer) => offer,
            Err(error) => status(Discovery::Error {
                code: error_code(error),
            }),
        };
        publish(&owner, offer);
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
}

async fn discover(binary: &Program, home: &Path, bridge: &Path) -> Result<DynamicOffer, Error> {
    let native = PiBinary::probe_program(binary).await?;
    Ok(native.discover(bridge, home).await?.offer().clone())
}

fn publish(owner: &Weak<Readings>, offer: DynamicOffer) {
    if let Some(readings) = owner.upgrade() {
        readings.publish_dynamic_offer(offer);
    }
}

fn status(discovery: Discovery) -> DynamicOffer {
    DynamicOffer {
        id: DynamicHarness::PiRpc,
        label: String::new(),
        discovery,
        complete: Some(false),
        dropped_models: 0,
        providers: Vec::new(),
    }
}

fn error_code(error: Error) -> DiscoveryError {
    match error {
        Error::Unavailable => DiscoveryError::Unavailable,
        Error::Unsupported => DiscoveryError::UnsupportedVersion,
        Error::TimedOut => DiscoveryError::TimedOut,
        Error::TooLarge => DiscoveryError::CatalogTooLarge,
        _ => DiscoveryError::Failed,
    }
}
