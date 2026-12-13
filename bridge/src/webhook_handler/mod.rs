//! Webhook handler scripts (#1513): pin a script revision when a hook is
//! registered, then run that exact revision once per call.
//!
//! This module only pins and runs. Persistence, MCP and agent dispatch are the
//! integration's (#1516, #1519). Call [`ScriptStore::run`] from a blocking
//! thread: it blocks until the script and every descendant it left are gone.
//!
//! # The script contract
//!
//! * The pinned copy runs, never the project file: [`ScriptStore::pin`] copies
//!   the bytes into a private content-addressed store and answers their
//!   SHA-256 as a [`ScriptRevision`] (`sha256:<64 hex>`), which the hook
//!   persists. The file must start with `#!`.
//! * Stdin carries the exact body bytes. Nothing from the request is ever
//!   placed in shell syntax or arguments; it arrives in variables:
//!   `BUILD_WEBHOOK_DELIVERY_ID`, `BUILD_WEBHOOK_RECEIVED_AT` (RFC 3339 UTC,
//!   trusted ingress time), `BUILD_WEBHOOK_SCRIPT_REVISION`,
//!   `BUILD_WEBHOOK_BODY_BYTES` and one `BUILD_WEBHOOK_HEADER_<NAME>` per
//!   allowlisted signature header ([`SIGNATURE_HEADERS`]).
//! * Nothing else is inherited: the environment is rebuilt with a fixed
//!   `PATH`, `LANG=C.UTF-8`, and `HOME`, `TMPDIR` and the working directory
//!   all set to a fresh owner-only scratch directory removed after the run.
//! * Only a zero exit with non-empty UTF-8 stdout, free of control characters
//!   other than tab and newlines and within [`HandlerLimits`], becomes
//!   [`AgentInput`]. Everything else is a [`HandlerFailure`] whose code
//!   carries none of the script's output. Stderr is discarded unread.
//! * **Scripts must be side-effect free.** A bridge that crashes mid-run runs
//!   the call again, so one call may run more than once. Anything the script
//!   leaves running is killed when it exits.
//!
//! # Containment (Linux x86_64 and aarch64)
//!
//! The script leads its own process group and a seccomp filter denies
//! `setsid` and `setpgid`, so no descendant can leave the group; the whole
//! group is killed when the script exits, times out or overflows its output.
//! It also runs with `no_new_privs`, a parent-death `SIGKILL`, no inherited
//! descriptors beyond its three pipes, and CPU, file-size, descriptor and
//! core limits. Residual: a script can still ask another service (systemd,
//! D-Bus, `at`) to start work outside the group, and memory is unbounded
//! until the integration places runs in a cgroup.
//!
//! Elsewhere (macOS included) none of that can be enforced, so
//! [`runner_supported`] is false and pinning and running refuse before
//! anything is started.

mod confinement;
mod outcome;
mod pin;
mod request;
mod run;

pub use outcome::{AgentInput, ExitFailure, HandlerFailure};
pub use pin::{InvalidRevision, PinError, ScriptRevision, ScriptStore, MAX_SCRIPT_BYTES};
pub use request::{
    DeliveryId, RequestError, SignatureMetadata, WebhookRequest, MAX_BODY_BYTES,
    MAX_SIGNATURE_HEADERS, MAX_SIGNATURE_VALUE_BYTES, SIGNATURE_HEADERS,
};
pub use run::{HandlerLimits, DEFAULT_SEARCH_PATH, MAX_DEADLINE, MAX_OUTPUT_BYTES};

/// Whether this bridge can run handler scripts under the runner's limits.
/// Registration must be withheld where it is false.
pub fn runner_supported() -> bool {
    confinement::native().supported()
}

#[cfg(all(test, target_os = "linux"))]
mod tests;
