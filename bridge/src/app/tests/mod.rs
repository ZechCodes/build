use super::*;
use crate::git_fixture::{git_in, init_repo, init_repo_named};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::harness::stream_fixtures::{
    recorded_workflow_surfaces, SUBAGENT_SPAWNING_CALL_ID, WORKFLOW_TASK_ID,
};
use crate::harness::surfaces::{AgentSurfaces, SurfaceRevision};
use crate::harness::{AgentSession, HarnessError, Turn};
use crate::pty::{PtySession, AGENT_WORKING_WINDOW};
use crate::store::PersistedArchivedWorktree;
use crate::timing::{recording_clock, SLOW_FRAME};
use serde_json::Value;

mod adk_turn_failures;
mod provider_recovery;
mod review_publication;
mod scopes;
mod tracker_scoped;
mod turn_failures;
mod workspace_scoped;

/// The frame path as a test that is not measuring a frame calls it.
///
/// Every acquisition the delivery path makes belongs to the frame that
/// asked for it, so it takes that frame's timer. A test calling it directly
/// has no frame, so it gets one of its own and these shadow the real
/// functions for the rest of the module. A test that IS about the timing
/// calls `crate::app::` and passes the timer it means.
///
/// The activity pump makes no acquisition at all: it is handed its session's
/// revision channel with the rest of the session output. A test that put a
/// dictated tab in the registry has no session output, so its shadow reads
/// the channel back off the tab — under a bare lock, which no frame holds
/// here because no frame is running.
mod untimed {
    use super::*;

    pub(super) fn a_frame(state: &Arc<crate::app::AppMutex>) -> FrameTimer {
        Arc::clone(&state.lock().unwrap().frame_clock).frame("test")
    }

    /// Start a tab's pumps the way a verb does, for a test that put the
    /// tab in the registry by hand: the real function is handed what the
    /// tab holds, which a verb takes off the tab before it hands it over.
    pub(super) fn spawn_tab_pumps(
        state: &Arc<crate::app::AppMutex>,
        key: TabKey,
        output: SessionOutput,
    ) {
        let (pumps, frame_clock) = {
            let app = state.lock().unwrap();
            (
                app.session_registry.test_tab(&key).unwrap().pumps(output),
                Arc::clone(&app.frame_clock),
            )
        };
        super::super::spawn_tab_pumps(state, key, pumps, frame_clock)
    }

    pub(super) fn spawn_activity_pump(
        state: &Arc<crate::app::AppMutex>,
        key: TabKey,
        rx: Option<broadcast::Receiver<crate::harness::ActivityReport>>,
    ) {
        let captured = {
            let app = state.lock().unwrap();
            app.session_registry.test_tab(&key).map(|tab| {
                (
                    Arc::clone(&tab.session),
                    tab.session_instance.clone(),
                    tab.session.surfaces_changed(),
                    Arc::clone(&app.frame_clock),
                )
            })
        };
        let Some((session, instance, surfaces_changed, frame_clock)) = captured else {
            return;
        };
        super::super::spawn_activity_pump(
            state,
            key,
            session,
            instance,
            rx,
            surfaces_changed,
            frame_clock,
        )
    }

    pub(super) fn spawn_status_pump(
        state: &Arc<crate::app::AppMutex>,
        key: TabKey,
        session: Arc<dyn AgentSession>,
        instance: Option<SessionInstance>,
        changed: Option<tokio::sync::watch::Receiver<crate::harness::SessionStatusSnapshot>>,
    ) {
        let frame_clock = Arc::clone(&state.lock().unwrap().frame_clock);
        super::super::spawn_status_pump(state, key, session, instance, changed, frame_clock)
    }

    pub(super) fn ensure_agent_tab(
        state: &Arc<crate::app::AppMutex>,
        root: &std::path::Path,
        owner: &str,
        agent_id: &str,
        model_choice: &ModelChoice,
        phase: &str,
    ) -> Result<(String, Spawned), String> {
        let conversation_id = state
            .lock()
            .unwrap()
            .resolve_conversation_address(owner, Some(agent_id))?
            .conversation_id;
        super::super::ensure_agent_tab(
            state,
            &AppState::canonical_root(root),
            AgentSpawnRequest {
                owner,
                agent_id,
                conversation_id: &conversation_id,
                model_choice,
                force_fresh: false,
                phase,
            },
            &a_frame(state),
        )
        .map(|opened| {
            let (tab, spawned) = opened.expect("the owner still has a session");
            (tab.wire_id, spawned)
        })
        .map_err(|failure| failure.to_string())
    }

    pub(super) fn deliver(
        state: &Arc<crate::app::AppMutex>,
        root: &std::path::Path,
        owner: &str,
        agent_id: &str,
        model_choice: &ModelChoice,
        phase: &'static str,
        [cold, warm]: [&str; 2],
    ) -> Result<(String, Spawned), String> {
        let say = TurnText {
            attachments: Default::default(),
            kind: None,
            cold: cold.to_string(),
            warm: warm.to_string(),
        };
        let (conversation_id, choice_revision) = {
            let app = state.lock().unwrap();
            let address = app.resolve_conversation_address(owner, Some(agent_id))?;
            let choice_revision = app
                .entity_agents(owner)?
                .by_id(agent_id)
                .expect("the resolved address names this agent")
                .choice_revision;
            (address.conversation_id, choice_revision)
        };
        super::super::deliver(
            state,
            &PendingAgentTurn {
                operation_id: None,
                root: AppState::canonical_root(root),
                owner: owner.to_string(),
                agent_id: agent_id.to_string(),
                conversation_id,
                model_choice: model_choice.clone(),
                choice_revision,
                interrupt: false,
                phase,
                say: Some(say),
                wants_catch_up: false,
                survives_refusal: false,
            },
            &a_frame(state),
        )
        .and_then(|delivered| match delivered {
            DeliveryOutcome::Delivered(Some(delivered)) => Ok(delivered),
            DeliveryOutcome::Delivered(None) => panic!("the owner still has a session"),
            DeliveryOutcome::Deferred
            | DeliveryOutcome::WaitingForTurnEnd
            | DeliveryOutcome::RetryBeforeHandoff { .. } => {
                panic!("the test turn is immediately eligible")
            }
            DeliveryOutcome::Refused(why) | DeliveryOutcome::Unheard(why) => Err(why),
        })
    }

    /// Take the queue and deliver it here and now, the way a test with no
    /// runtime under it has to.
    pub(super) fn deliver_pending_agent_turns(state: &Arc<crate::app::AppMutex>) {
        let turns = state.lock().unwrap().take_pending_turns();
        DeliveryRunner::run(state, turns)
    }
}
use untimed::{
    a_frame, deliver, deliver_pending_agent_turns, ensure_agent_tab, spawn_activity_pump,
    spawn_status_pump, spawn_tab_pumps,
};

fn test_build_agent(mcp_socket: impl Into<PathBuf>, state_root: &Path) -> Agent {
    build_agent(
        false,
        HarnessContext::resolved(mcp_socket.into(), state_root.to_path_buf()).unwrap(),
        crate::harness::installed::Readings::inert(),
    )
}

fn test_bridge_exe() -> PathBuf {
    std::fs::canonicalize(std::env::current_exe().unwrap()).unwrap()
}

/// The grid a tab's terminal paints into. Every tab a test spawns has one:
/// only a hand-built terminal-free session does not, and no test that
/// speaks about a screen owns one of those.
fn screen_of(tab: &Tab) -> &ScreenHandle {
    tab.screen
        .as_ref()
        .expect("a tab spawned in a PTY has a screen")
}

pub(super) fn req(method: &str, params: Value) -> Frame {
    Frame {
        session_id: "s".into(),
        message_id: "m".into(),
        frame_type: "data".into(),
        sender: "client".into(),
        created_at: "t".into(),
        payload: json!({ "method": method, "id": "1", "params": params }),
    }
}

mod support;
use support::*;

mod environments_extra_identity;
mod environments_project_identity;
mod environments_recovery_identity;
mod environments_stage_identity;
mod environments_tracker_identity;
mod project_archive;

mod agent_creators;
mod agent_message_attachments;
mod agent_messages;
mod agent_names;
mod agent_roles;
mod alerts;
mod api_facade;
mod author_context;
mod board;
mod configuration;
mod conversations;
mod device_metrics;
mod filesystem;
mod git;
mod github;
mod harness_inventory;
mod harness_models;
mod icons;
mod inbox_message_facts;
mod inbox_pins;
mod inbox_snooze;
mod installed_models;
mod lifecycle_compat;
mod mcp_generation;
mod mcp_invalid_actions;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod mcp_opencode_creation;
mod mcp_task_reads;
mod merge_regressions;
mod observation_mixed;
mod observation_publication;
mod observation_workspace_lifecycle;
mod pr_review_tools;
mod project_agent;
mod project_agent_base;
mod project_conversation;
mod project_coordinator;
mod project_details;
mod project_library;
mod project_workers;
mod protocol;
mod push;
mod push_keys;
mod push_project_sources;
mod read_lane;
mod reconnect_storm;
mod renamed_ids;
mod resume;
mod returned_lifecycle_work;
mod returned_stages;
mod returned_work;
mod review_done;
mod reviews;
mod routing;
mod rtc;
mod runtime;
pub(in crate::app) mod session_control;
mod shell;
mod task_admission_overlay;
mod task_custody;
mod task_stall_service;
mod tracker;
mod tracker_activity;
mod tracker_agent_files;
mod tracker_closure_context;
mod tracker_comment_voice;
mod tracker_completion_fences;
mod tracker_deferred_delivery;
mod tracker_deferred_evidence;
mod tracker_delivery_filesystem;
mod tracker_delivery_queue;
mod tracker_dispatch;
mod tracker_filing;
mod tracker_finished;
mod tracker_given_to_the_user;
mod tracker_identity_removal;
mod tracker_inbox_wire;
mod tracker_list_pages;
mod tracker_list_reads;
mod tracker_observation_purity;
mod tracker_placement;
mod tracker_query_reads;
mod tracker_subtask_events;
mod tracker_subtask_lists;
mod tracker_subtask_watching;
mod tracker_summary_identity_availability;
mod tracker_summary_identity_bounds;
mod tracker_summary_reads;
mod tracker_tools;
mod tracker_tracking;
mod tracker_triage;
mod tracker_unread_kinds;
mod tracker_waiting_attention;
mod tracker_waiting_on;
mod tracker_watch_baselines;
mod tracker_watching;
mod transactions;
mod updates;
mod usage_limits;
mod user_session;
mod voice_message_recovery;
mod voice_messages;
mod web_push;
mod webhook_admission;
mod webhook_agent_tools;
mod webhook_delivery;
mod webhook_device_wiring;
mod webhook_end_to_end;
mod workflow;
mod workspace_reclaim;
mod workspace_reclaim_branches;
mod workspace_reclaim_final_budget;
mod workspace_reclaim_races;
mod workspace_sizes;
mod workspace_suspension;
mod workspaces;

mod conversation_watch_baselines;

mod waiting_on_rpc_mcp_contract;

mod tracker_query_selections;

mod tracker_query_behavior;

mod tracker_query_exact_text;

mod tracker_query_choice_roundtrip;

mod secret_lifecycle_e5;
mod secret_session_authority;

mod workspace_location;
mod workspace_names;

mod deletion_agents;
mod deletion_authority;
mod deletion_concurrency;
mod deletion_membership_recovery;
mod deletion_phases;
mod deletion_preview;
mod deletion_receipts;
mod deletion_recovery;
mod environment_deletion;
mod environment_secret_deletion;
