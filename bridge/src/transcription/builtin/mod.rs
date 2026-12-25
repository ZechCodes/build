//! Build's own transcriber: a small speech engine and model that the person
//! installs from Settings.
//!
//! Nothing of it is linked into the bridge. The files come from two fixed
//! addresses, are checked against digests in [`release`] before any is
//! unpacked or run, and live in one folder under the state root. The engine is
//! a separate low-priority process that runs for one recording and has no
//! port.

mod archive;
mod download;
mod engine;
mod error;
#[cfg(test)]
mod fixture;
mod install;
mod release;
mod service;
mod split;

pub use error::InstallError;
pub use release::Notice;
pub use service::{EngineFailure, EngineOffer, EngineService, EngineState, EngineStatus};
