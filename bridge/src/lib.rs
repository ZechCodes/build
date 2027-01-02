//! Build bridge — the device daemon.
//!
//! Everything is files + git + PTY. The bridge owns git worktrees, spawns agent
//! harnesses in full PTYs, serves a conversation-aware MCP server per entity,
//! watches git for legibility, and drives the **plan/run split**: two entities,
//! each with its own lifecycle, instead of one fused task.
//!
//! A [`plan`](crate::plan) is project-scoped; its canonical docs live in the
//! store. Its agent runs in the project's primary checkout, writing docs into a
//! scratch dir outside the repo, and once approved the plan can be implemented
//! later, never, or repeatedly:
//!
//! ```text
//! created → drafting → plan_review → approved
//!               │  ▲                     (blocked / failed / idle_unreported /
//!               │  └── notes (batch) ─┐   interrupted during drafting; abandoned)
//!               └──────── revision ───┘
//! ```
//!
//! A [`run`](crate::run) is worktree-scoped: one implementation attempt on a
//! `build/<slug>` branch, carrying an optional `plan_id` (a Quick task is a run
//! with none). Dispatching a run materializes the plan docs into the worktree:
//!
//! ```text
//! created → building → review → merged
//!              │  ▲       │      (blocked / failed / idle_unreported /
//!              │  └ changes┘      interrupted during building; abandoned /
//!              └─ stage_gate ─┐   archived when the worktree vanishes)
//!                (multi-stage)┘
//! ```
//!
//! Enforcement is by observation, not permission: the bridge makes what an agent
//! did legible (the git diff) and lets the human decide at the review gates.
//! State lives in one SQLite database under the bridge state dir; the canonical
//! plan docs an agent reads and writes stay beside it as files.

// The app mutex is a std lock guarding the whole daemon: everything a frame
// touches is behind it. Holding it across an await parks it on a task that may
// not be scheduled again for as long as the runtime likes — the shape of the
// 2026-08-13 wedge, where a poll held it through a multi-second worktree diff
// and the relay's read loop starved behind it. The git work now runs on threads
// that hold no lock; this keeps it that way.
#![deny(clippy::await_holding_lock, clippy::await_holding_invalid_type)]

pub mod agent;
pub mod agent_message;
pub mod agent_modes;
pub mod alert;
pub mod allocator;
pub mod api;
pub mod app;
mod application_events;
pub mod attention;
pub mod backoff;
pub mod body_page;
pub mod branch;
pub(crate) mod bridge_epoch;
pub mod capture;
pub mod carrier;
pub mod changes;
pub mod compaction;
pub mod config;
pub mod core_dump;
mod credential_redaction;
pub mod delivery;
pub mod device_authority;
pub mod device_metrics;
pub mod diff;
pub(crate) mod encoding;
pub mod execution;
#[cfg(not(target_os = "linux"))]
pub(crate) mod fd_path;
pub(crate) mod fs_scope;
#[cfg(test)]
pub mod git_fixture;
pub mod git_process;
pub mod gitgui;
pub mod github;
pub mod harness;
pub mod http;
pub mod identity;
pub mod isolation;
pub mod lifecycle;
pub mod liveness;
#[cfg(unix)]
pub mod logfile;
pub mod logline;
pub mod mcp;
pub mod models;
pub mod notify;
mod observation_changes;
pub mod operation;
pub mod orchestrator;
pub mod page_kit;
pub mod pairing;
pub mod plan;
pub mod presence;
pub mod priority;
mod private_dir;
#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod process_group;
pub(crate) mod process_identity;
pub mod project_details;
pub mod project_library;
pub mod project_roster;
pub(crate) mod provider_recovery;
pub mod pty;
pub mod reachability;
pub mod reaper;
pub mod reclaim;
pub mod relay;
pub mod relay_server;
pub mod remote_url;
pub mod renamed_ids;
pub mod resume;
pub mod retention;
pub mod reviews;
pub mod rift_install;
pub mod router;
pub mod rtc;
pub mod run;
pub mod runtime_launcher;
pub(crate) mod scoped_file;
pub(crate) mod scoped_upload;
pub mod screen;
pub mod secret_cli;
pub mod secrets;
pub mod service;
pub mod session_summary;
pub mod snooze;
pub mod source_sync;
pub(crate) mod staged_install;
pub mod staging_ledger;
pub mod store;
pub mod templates;
pub(crate) mod terminal_environment;
#[cfg(test)]
mod test_support;
pub mod thread;
pub mod timing;
pub mod tracker;
pub mod transcription;
pub mod transport;
pub mod transport_ledger;
pub mod transport_report;
pub mod update;
pub mod voice;
pub(crate) mod voice_message;
pub mod watch;
pub(crate) mod webhook_controls;
pub mod webhook_crypto;
pub mod webhook_handler;
pub mod webhook_inbox;
pub mod webhook_runner;
pub(crate) mod webhook_settings;
pub mod webhook_socket;
pub mod workspace;
pub mod worktree;
