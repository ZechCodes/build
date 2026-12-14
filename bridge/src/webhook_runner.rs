//! The webhook runner (#1520): the bridge service that takes stored calls
//! from the inbox, opens them, runs their pinned script and posts the result
//! to the target agent. Module docs are completed with the service.

mod call;
mod keys;
mod targets;

pub use call::{prepare, Prepared};
pub use keys::{prune_retired_keys, PruneError};
pub use targets::{AllOf, LocalRegistry};

#[cfg(test)]
mod tests;
