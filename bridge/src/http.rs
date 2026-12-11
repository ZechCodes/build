//! Account-authorized HTTPS resources mounted on the shared execution service.

pub mod auth;
pub mod body;
pub mod discovery;
pub mod discovery_limits;
pub(crate) mod endpoint_restart;
pub mod endpoint_state;
pub mod hosted;
pub mod limits;
pub mod listener;
pub mod policy;
pub mod routes;
pub mod runtime;
pub mod settings;
mod source_budget;
pub mod sse;
pub mod sse_stream;
pub mod stream_slot;
pub mod supervisor;
pub mod tls;

/// IPv4 peers keep their address. IPv6 peers share the delegated /64 bucket.
pub(super) fn source_bucket(address: std::net::IpAddr) -> std::net::IpAddr {
    use std::net::IpAddr;
    match address.to_canonical() {
        IpAddr::V4(address) => IpAddr::V4(address),
        IpAddr::V6(address) => {
            let mut prefix = address.octets();
            prefix[8..].fill(0);
            IpAddr::V6(prefix.into())
        }
    }
}
