//! Account-authorized REST and SSE on the shared execution service.
//!
//! The personal HTTPS supervisor and hosted tunnel ingress both mount
//! [`runtime`]. [`discovery`] signs proofs for the configured endpoint and
//! [`auth`] verifies device bearers with the approving issuer. Opening renewal
//! revalidates the presented bearer and preserves the live opening's identity.
//!
//! [`routes`] maps explicit resources to shared operations. [`sse_stream`]
//! drives one Application event binding per opening, with fresh state reads
//! on reconnect. [`limits`] keeps request/reply and stream reservations
//! independent. [`listener`] fences socket output and cuts stalled writes.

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
pub mod sse;
pub mod sse_stream;
pub mod stream_slot;
pub mod supervisor;
pub mod tls;
