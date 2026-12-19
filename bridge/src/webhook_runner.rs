//! The webhook runner (#1520): the bridge service that takes stored calls
//! from the inbox, opens them, runs their pinned script and posts the result
//! to the target agent. It runs while no browser is connected.
//!
//! # One call's path
//!
//! 1. The socket (#1518) commits the sealed call and only then answers
//!    `stored`: the device has it. Nothing here touches the socket.
//! 2. [`WebhookRunner::run_one`] claims the oldest deliverable call. The
//!    claim passes the socket's current hook list ([`RevocationGate`]), the
//!    local registry (which resolves the run behind the hook) and the agent
//!    roster, so a revoked hook, a re-paired device or a closed run is
//!    refused before any script.
//! 3. The call is opened with the device's keyring; a call that cannot be
//!    opened is refused `decrypt_failed`, redacted, with no script.
//! 4. Just before the script, the registry and then the hook list are
//!    checked again, and the stop signal after both: the claim may have
//!    waited on the app lock, the keyring and the store's writer meanwhile.
//!    No list (between connections) hands the claim back uncharged; a hook
//!    no longer in force refuses the call.
//! 5. The pinned script runs off the app lock with the trusted receipt time
//!    (`received_at_ms`, stamped by the hosted side), against which the
//!    script compares a provider signature's freshness. Its failure settles
//!    under its own `script_*` code with no message. A run cut short by a
//!    crash or an expired lease may have acted already: the call runs again
//!    (scripts must be side-effect free), and after its last attempt it
//!    settles `script_interrupted`, which says exactly that and posts
//!    nothing.
//! 6. [`WebhookRunner::drain`] admits the script's answer under the app
//!    lock, one message at a time, after checking the hook and run again:
//!    the socket's hook list, then the local registry, then the hook list
//!    once more (the registry read can wait on the writer), then stop.
//!    The call is "delivered" only once that message is durable.
//!
//! The socket reports every settled outcome, by code only, to hosted
//! history and settings.
//!
//! A hook with no usable local registration refuses its calls
//! `hook_revoked` wherever it is read (claim, recheck, admission): a missing
//! row, and equally a row holding values this version cannot read. The row
//! is left as it is and nothing about it is logged, so one damaged hook
//! never holds up the others. Only a failure to read the store at all is an
//! outage, which leaves every call where it is, uncharged.
//!
//! # At most one message per delivery
//!
//! A queued message carries an operation id fixed when the script's answer
//! was stored. Before every post the drain asks the agents whether that id
//! already landed, so a post whose reply was lost, or a crash between post
//! and record, is reconciled, never posted again, and the script never
//! reruns for a post retry. Ten failed posts settle `delivery_failed`.
//! [`WebhookTargets::check`] and `already_enqueued` answer `Err` only when
//! the whole registry or receipt log is unreadable: the message stays
//! queued and uncharged and the drain stops, so it never posts on an
//! uncertain receipt and no later call overtakes it.
//!
//! # The service
//!
//! [`WebhookService`] runs on the daemon's main runtime, spawned only after
//! update probation and the startup secret-profile cleanup (a store that
//! may still be rolled back must not recover, acknowledge or run anything):
//!
//! - It first returns every call the last process left running
//!   (`recover_after_restart`), retrying with backoff (1 s doubling to
//!   30 s). Only then does it dial the socket and start claiming, so the
//!   gate stays unavailable until both recovery and a fresh welcome.
//! - It then works in bounded blocking ticks: expired leases return to
//!   pending, up to [`RUN_BATCH`] calls run, up to [`DRAIN_BATCH`] messages
//!   are admitted under one hold of the app lock, and hourly the retired
//!   keys and reported outcomes are pruned off the app lock. A tick that
//!   did nothing waits a second.
//! - The socket redials on its own and never resets a lease; recovery
//!   runs once per process.
//! - [`ServiceStop::stop`] sets the runner's stop signal before anything
//!   else and never waits on the app lock. Every step reads it before a
//!   claim, before a script and before each post, so a tick still waiting
//!   for the lock at shutdown claims, runs and posts nothing more; a post
//!   that already landed is reconciled by its operation id next time.
//!
//! # Script processes
//!
//! Scripts are direct children of the bridge and stay in the bridge unit's
//! own cgroup (they are never moved into an agent scope). Each leads its
//! own process group, which no descendant can leave (`webhook_handler`):
//!
//! - **Normal completion:** when the script exits, the rest of its group is
//!   killed, so a descendant still holding stdout open cannot keep the run
//!   waiting; the run ends once stdout closes and the leader is reaped.
//! - **Timeout:** at the deadline the whole group is killed and the call
//!   settles `script_timeout`. Its lease is the deadline plus a minute,
//!   so it settles under its own claim.
//! - **Bridge crash or stop:** the script dies with the bridge (parent-death
//!   `SIGKILL`), and the unit's `KillMode=control-group` ends anything left
//!   in its cgroup. The call is still `running` in the store; the next
//!   process's restart recovery returns it.
//!
//! # Keys and retention
//!
//! The runner shares one keyring instance (and lock) with registration.
//! A retired key is pruned once [`RETIRED_KEY_RETENTION_MS`] (seven days
//! and an hour) has passed since its retirement on the keyring's own clock
//! ([`key_clock_ms`], which the runner also uses), and only when no stored
//! call still needs it. Two separate guarantees keep a valid call openable:
//!
//! - **The writer.** The retained versions are read and the keys pruned
//!   under one hold of the store's writer (lock order: writer, then key
//!   store; nothing awaits, dials or re-enters the writer inside). A call
//!   committed before the scan keeps its key. A failed read prunes nothing.
//! - **The margin.** An accept still waiting for the writer commits after
//!   the prune. Such a call was sealed to the retired key no later than
//!   its retirement R, and the hosted side offers a call only while
//!   `expires_at > now`, seven days after receipt
//!   (`skriftapp/buildapp/webhook_queue_views.py`), so it is offered
//!   strictly before R + 7 days. The prune runs at R + 7 days + 1 hour at
//!   the earliest: the hour covers clock skew between the two sides and a
//!   frame in flight; at the boundary itself the call has already expired
//!   on the hosted side for an hour.
//!
//! Reported outcomes are pruned after [`REPORTED_OUTCOME_HORIZON_MS`].
//! Explicit key revocation and the hosted withdrawal it pairs with are not
//! wired yet (#1600; see `webhook_crypto::key_store`).
//!
//! [`RevocationGate`]: crate::webhook_socket::RevocationGate
//! [`WebhookTargets::check`]: crate::webhook_inbox::WebhookTargets::check
//! [`RETIRED_KEY_RETENTION_MS`]: crate::webhook_crypto::RETIRED_KEY_RETENTION_MS
//! [`key_clock_ms`]: crate::webhook_crypto::key_clock_ms

mod admission;
mod call;
mod keys;
mod runner;
mod service;
mod targets;

pub use admission::{drain_resolved, AgentRoster, ClaimTargets, SharedAgents};
pub use call::{prepare, Prepared};
pub use keys::{prune_retired_keys, PruneError};
pub use runner::{
    CallHandler, PinnedScripts, Ran, RunError, RunnerClock, RunnerParts, StopSignal, WebhookRunner,
    DRAIN_BATCH, REPORTED_OUTCOME_HORIZON_MS, RUN_BATCH,
};
pub use service::{ServiceSteps, ServiceStop, ServiceTiming, Shutdown, WebhookService};
pub use targets::{AllOf, LocalRegistry};

#[cfg(test)]
mod tests;
