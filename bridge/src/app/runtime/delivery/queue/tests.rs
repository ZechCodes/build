use super::*;
use crate::app::TurnText;
use crate::operation::{DeliveryIntent, OperationPayload, OperationReceipt, OperationStatus};

fn turn(owner: &str, agent: &str, says: bool, survives_refusal: bool) -> PendingAgentTurn {
    PendingAgentTurn {
        operation_id: None,
        root: std::path::PathBuf::from("/tmp/stage8-queue"),
        owner: owner.into(),
        agent_id: agent.into(),
        conversation_id: format!("conversation-{agent}"),
        model_choice: crate::models::ModelChoice::default(),
        choice_revision: 0,
        interrupt: false,
        say: says.then(|| TurnText {
            attachments: Default::default(),
            kind: None,
            cold: "cold".into(),
            warm: "warm".into(),
        }),
        phase: "test",
        wants_catch_up: false,
        survives_refusal,
    }
}

#[test]
fn refusal_keeps_earlier_and_surviving_turns_in_order() {
    let mut queue = DeliveryQueue::default();
    queue.enqueue(turn("earlier", "a", true, false));
    let checkpoint = queue.checkpoint();
    queue.enqueue(turn("discard", "b", true, false));
    queue.enqueue(turn("durable", "c", true, true));
    queue.refuse_since(checkpoint);
    assert_eq!(
        queue
            .queued()
            .map(|turn| turn.owner.as_str())
            .collect::<Vec<_>>(),
        ["earlier", "durable"]
    );
}

#[test]
fn refusal_still_removes_its_turn_after_an_unrelated_removal() {
    let mut queue = DeliveryQueue::default();
    queue.enqueue(turn("first", "a", true, false));
    queue.enqueue(turn("removed", "b", true, false));
    let checkpoint = queue.checkpoint();
    queue.retain_queued(|turn| turn.owner != "removed");
    queue.enqueue(turn("failed", "c", true, false));
    queue.refuse_since(checkpoint);
    assert_eq!(queue.queued_len(), 1);
    assert_eq!(queue.queued().next().unwrap().owner, "first");
}

#[test]
fn tickets_count_each_owner_and_only_agents_that_are_told() {
    let mut queue = DeliveryQueue::default();
    let speaking = turn("owner", "speaking", true, false);
    let silent = turn("owner", "silent", false, false);
    let speaking_key = speaking.tab_key();
    let silent_key = silent.tab_key();
    let speaking_ticket = queue.start(&speaking);
    let silent_ticket = queue.start(&silent);
    assert!(queue.holds_owner("owner"));
    assert!(queue.holds_agent(&speaking_key));
    assert!(!queue.holds_agent(&silent_key));
    queue.settle(speaking_ticket);
    assert!(queue.holds_owner("owner"));
    assert!(!queue.holds_agent(&speaking_key));
    queue.settle(silent_ticket);
    assert!(!queue.holds_owner("owner"));
}

#[test]
fn stall_activity_counts_only_deliveries_that_can_wake_the_exact_agent() {
    let mut queue = DeliveryQueue::default();
    let wakes = turn("owner", "timed", true, false);
    let waits = turn("owner", "passive", true, false);
    let starts = turn("owner", "silent", false, false);
    let timed = wakes.tab_key();
    let passive = waits.tab_key();
    let silent = starts.tab_key();

    queue.enqueue_after_settle_window(wakes);
    queue.enqueue_with_next_delivery(waits);
    queue.enqueue(turn("owner", "silent", false, false));
    assert!(queue.has_pending_wake(&timed));
    assert!(!queue.has_pending_wake(&passive));
    assert!(queue.has_pending_wake(&silent));

    let ready = queue.take_ready(|_| false);
    let ticket = queue.start(&ready[0]);
    assert!(queue.has_pending_wake(&silent));
    queue.settle(ticket);
    assert!(!queue.has_pending_wake(&silent));
}

#[test]
fn stall_activity_excludes_stalled_reports_but_keeps_real_work_for_the_same_agent() {
    let mut queue = DeliveryQueue::default();
    let mut nudge = turn("owner", "agent", true, false);
    nudge.phase = "stalled_tasks";
    nudge.wants_catch_up = true;
    let mut real = turn("owner", "agent", true, false);
    real.wants_catch_up = true;
    let key = nudge.tab_key();
    queue.enqueue(nudge);
    assert!(!queue.has_pending_wake(&key));
    queue.enqueue_after_settle_window(real);
    assert!(queue.has_pending_wake(&key));

    let mut ready = queue.take_ready(|_| false);
    assert_eq!(
        ready.len(),
        2,
        "the maintenance wake cannot swallow a real one"
    );
    let ticket = queue.start(&ready.remove(0));
    assert!(!queue.has_pending_wake(&key));
    let real = queue.start(&ready.remove(0));
    assert!(queue.has_pending_wake(&key));
    queue.settle(real);
    assert!(!queue.has_pending_wake(&key));
    queue.settle(ticket);
}

#[test]
fn held_and_ready_turns_each_keep_their_order() {
    let mut queue = DeliveryQueue::default();
    queue.enqueue(turn("held-1", "a", true, false));
    queue.enqueue(turn("ready-1", "b", true, false));
    queue.enqueue(turn("held-2", "c", true, false));
    queue.enqueue(turn("ready-2", "d", true, false));
    let ready = queue.take_ready(|turn| turn.owner.starts_with("held"));
    assert_eq!(
        ready
            .iter()
            .map(|turn| turn.owner.as_str())
            .collect::<Vec<_>>(),
        ["ready-1", "ready-2"]
    );
    assert_eq!(
        queue
            .queued()
            .map(|turn| turn.owner.as_str())
            .collect::<Vec<_>>(),
        ["held-1", "held-2"]
    );
}

fn delivery_receipt(operation_id: &str) -> OperationReceipt {
    OperationReceipt {
        operation_id: operation_id.into(),
        method: crate::operation::THREAD_POST_METHOD.into(),
        entity_id: "owner".into(),
        agent_id: "agent".into(),
        conversation_id: "conversation-agent".into(),
        choice_revision: 0,
        posted_sequence: 1,
        message_start_sequence: 1,
        status: OperationStatus::Queued,
        execution_error: None,
        request_hash: "hash".into(),
        delivery: Some(DeliveryIntent {
            root: "/tmp/stage8-queue".into(),
            owner_id: "owner".into(),
            agent_id: "agent".into(),
            model_choice: crate::models::ModelChoice::default(),
            choice_revision: 0,
            interrupt: false,
            payload: Some(OperationPayload {
                start_sequence: 1,
                end_sequence: 1,
                messages: Vec::new(),
                prior_context: String::new(),
                tells_sender_context: false,
                secret_environment: None,
            }),
        }),
        requested_by: None,
    }
}

#[test]
fn attaching_an_operation_rebuilds_one_scoped_cold_protocol() {
    let mut queue = DeliveryQueue::default();
    let mut pending = turn("owner", "agent", true, false);
    let warm = format!(
        "do planned work\n\n{}\n\n{}",
        crate::templates::BLOCKER_NOTE,
        crate::templates::USER_ASK_NOTE
    );
    pending.say = Some(TurnText {
        attachments: Default::default(),
        kind: None,
        cold: crate::orchestrator::conversation_prompt(&warm),
        warm,
    });
    queue.enqueue(pending);

    queue
        .attach_plan_operation(&delivery_receipt("operation-7"))
        .unwrap();

    let said = queue.queued_last().unwrap().said();
    assert_eq!(said.cold.matches("Build conversation protocol:").count(), 1);
    assert_eq!(
        said.cold.matches(crate::templates::USER_ASK_NOTE).count(),
        1
    );
    assert_eq!(said.cold.matches("**When you are blocked**").count(), 1);
    assert!(said.cold.contains("do planned work"), "{}", said.cold);
    assert!(
        said.cold.contains("reviewer operation `operation-7`"),
        "{}",
        said.cold
    );
    assert!(!said.cold.contains("process every unread Task message"));
    assert_eq!(said.warm.matches("Build conversation protocol:").count(), 0);
}

#[test]
fn recovered_operation_keeps_cold_start_protocol_and_a_warm_exact_packet() {
    let receipt = delivery_receipt("operation-recovered");
    let turn = PendingAgentTurn::for_delivery_operation(&receipt).unwrap();
    let said = turn.said();
    assert!(said.cold.contains("`set_topic`"), "{}", said.cold);
    assert!(
        said.cold
            .contains("reviewer operation `operation-recovered`"),
        "{}",
        said.cold
    );
    assert!(!said.cold.contains("process every unread Task message"));
    assert!(!said.warm.contains("Build conversation protocol:"));
    assert!(said.warm.contains("Process only reviewer operation"));
}

#[test]
fn an_in_flight_agent_holds_its_followup_while_another_agent_proceeds() {
    let mut queue = DeliveryQueue::default();
    let delivering = turn("owner-a", "agent-a", true, false);
    let ticket = queue.start(&delivering);
    queue.enqueue(turn("owner-a", "agent-a", true, false));
    queue.enqueue(turn("owner-b", "agent-b", true, false));

    let ready = queue.take_ready(|_| false);
    assert_eq!(
        ready
            .iter()
            .map(|turn| turn.agent_id.as_str())
            .collect::<Vec<_>>(),
        ["agent-b"]
    );
    assert_eq!(queue.queued().next().unwrap().agent_id, "agent-a");

    queue.settle(ticket);
    let released = queue.take_ready(|_| false);
    assert_eq!(released.len(), 1);
    assert_eq!(released[0].agent_id, "agent-a");
    assert!(queue.queued_is_empty());
}

// Runtime integration retains these existing tests because a callback-free core
// cannot itself prove SettlingHandle behavior:
// - a_delivery_that_panics_gives_its_in_flight_marks_back
// - requeue-before-settle on Store claim error and DeliveryOutcome::Deferred

/// A turn that reads the agent's unread thread when it is sent, the way a
/// task notice's does.
fn catch_up(owner: &str, agent: &str) -> PendingAgentTurn {
    PendingAgentTurn {
        wants_catch_up: true,
        ..turn(owner, agent, true, false)
    }
}

fn operation_turn(owner: &str, agent: &str) -> PendingAgentTurn {
    PendingAgentTurn {
        operation_id: Some(format!("op-{agent}")),
        ..turn(owner, agent, true, true)
    }
}

fn agents(turns: &[PendingAgentTurn]) -> Vec<&str> {
    turns.iter().map(|turn| turn.agent_id.as_str()).collect()
}

#[test]
fn notices_inside_the_settle_window_ride_one_turn() {
    let mut queue = DeliveryQueue::default();
    for _ in 0..3 {
        queue.enqueue_after_settle_window(catch_up("tracker", "agent-a"));
    }
    assert!(
        queue.take_ready(|_| false).is_empty(),
        "an idle tracker's notice waits the window out"
    );

    queue.lapse_settle_windows();
    let ready = queue.take_ready(|_| false);
    assert_eq!(agents(&ready), ["agent-a"], "three notices, one turn");
    assert!(queue.take_ready(|_| false).is_empty());
}

#[test]
fn a_notice_after_its_turn_went_starts_a_new_one() {
    let mut queue = DeliveryQueue::default();
    queue.enqueue_after_settle_window(catch_up("tracker", "agent-a"));
    queue.lapse_settle_windows();
    assert_eq!(queue.take_ready(|_| false).len(), 1);

    queue.enqueue_after_settle_window(catch_up("tracker", "agent-a"));
    assert!(queue.take_ready(|_| false).is_empty(), "a new window opens");
    queue.lapse_settle_windows();
    assert_eq!(queue.take_ready(|_| false).len(), 1);
}

#[test]
fn a_settling_turn_does_not_hold_up_another_agent() {
    let mut queue = DeliveryQueue::default();
    queue.enqueue_after_settle_window(catch_up("tracker", "agent-a"));
    queue.enqueue(catch_up("other", "agent-b"));
    assert_eq!(agents(&queue.take_ready(|_| false)), ["agent-b"]);
}

#[test]
fn an_operation_turn_goes_now_and_takes_the_settling_notice_with_it() {
    let mut queue = DeliveryQueue::default();
    queue.enqueue_after_settle_window(catch_up("tracker", "agent-a"));
    queue.enqueue(operation_turn("tracker", "agent-a"));

    let ready = queue.take_ready(|_| false);
    assert_eq!(ready.len(), 2, "neither waits the window");
    assert_eq!(ready[0].operation_id.as_deref(), Some("op-agent-a"));
    assert!(ready[1].operation_id.is_none());
    assert!(queue.take_ready(|_| false).is_empty());
}

#[test]
fn a_turn_that_reads_the_thread_carries_the_settling_notice() {
    let mut queue = DeliveryQueue::default();
    queue.enqueue_after_settle_window(catch_up("tracker", "agent-a"));
    let mut dispatch = catch_up("tracker", "agent-a");
    dispatch.phase = "dispatch";
    queue.enqueue(dispatch);

    let ready = queue.take_ready(|_| false);
    assert_eq!(
        ready.len(),
        1,
        "the dispatch reads the notice off the thread"
    );
    assert_eq!(ready[0].phase, "dispatch");
    assert!(queue.take_ready(|_| false).is_empty());
}

#[test]
fn a_notice_joins_a_catch_up_turn_already_queued() {
    let mut queue = DeliveryQueue::default();
    queue.enqueue(catch_up("tracker", "agent-a"));
    queue.enqueue_after_settle_window(catch_up("tracker", "agent-a"));
    assert_eq!(queue.take_ready(|_| false).len(), 1, "one turn reads both");
}

#[test]
fn a_rider_never_wakes_its_agent_alone() {
    let mut queue = DeliveryQueue::default();
    queue.enqueue_with_next_delivery(catch_up("worker", "agent-a"));
    queue.lapse_settle_windows();
    assert!(queue.take_ready(|_| false).is_empty());
    assert!(
        !queue.holds_agent(&catch_up("worker", "agent-a").tab_key()),
        "a rider is not a turn on its way"
    );
    assert!(!queue.holds_owner("worker"));

    queue.enqueue(catch_up("worker", "agent-a"));
    assert_eq!(
        queue.take_ready(|_| false).len(),
        1,
        "the next delivery reads the rider off the thread"
    );
    assert!(queue.take_ready(|_| false).is_empty());
}

#[test]
fn a_notice_for_an_agent_with_a_rider_wakes_it_once_after_the_window() {
    let mut queue = DeliveryQueue::default();
    queue.enqueue_with_next_delivery(catch_up("worker", "agent-a"));
    queue.enqueue_after_settle_window(catch_up("worker", "agent-a"));
    assert!(queue.take_ready(|_| false).is_empty());
    queue.lapse_settle_windows();
    assert_eq!(queue.take_ready(|_| false).len(), 1);
    assert!(queue.take_ready(|_| false).is_empty());
}

#[test]
fn an_in_flight_agent_keeps_its_settled_notice_until_it_is_free() {
    let mut queue = DeliveryQueue::default();
    let delivering = catch_up("tracker", "agent-a");
    let ticket = queue.start(&delivering);
    queue.enqueue_after_settle_window(catch_up("tracker", "agent-a"));
    queue.lapse_settle_windows();
    assert!(queue.take_ready(|_| false).is_empty());
    assert_eq!(queue.settle_wake_due(), None, "no wake for a lapsed window");

    queue.settle(ticket);
    assert_eq!(queue.take_ready(|_| false).len(), 1);
}

#[test]
fn a_settle_window_asks_for_one_wake_at_its_end() {
    assert_eq!(NOTICE_SETTLE_WINDOW, Duration::from_secs(30));
    let mut queue = DeliveryQueue::default();
    assert_eq!(queue.settle_wake_due(), None);
    let before = std::time::Instant::now();
    queue.enqueue_after_settle_window(catch_up("tracker", "agent-a"));
    let wake = queue.settle_wake_due().expect("the window's end is a wake");
    assert!(wake >= before + NOTICE_SETTLE_WINDOW);
    assert_eq!(queue.settle_wake_due(), None, "already asked for");

    queue.settle_wake_fired(wake);
    assert_eq!(queue.settle_wake_due(), Some(wake), "asked for again");
}

#[test]
fn a_refused_request_drops_the_notice_it_deferred() {
    let mut queue = DeliveryQueue::default();
    let checkpoint = queue.checkpoint();
    queue.enqueue_after_settle_window(catch_up("tracker", "agent-a"));
    queue.refuse_since(checkpoint);
    queue.lapse_settle_windows();
    assert!(queue.take_ready(|_| false).is_empty());
}

#[test]
fn removing_an_agent_removes_its_settling_turn() {
    let mut queue = DeliveryQueue::default();
    queue.enqueue_after_settle_window(catch_up("tracker", "agent-a"));
    queue.retain_queued(|turn| turn.agent_id != "agent-a");
    queue.lapse_settle_windows();
    assert!(queue.take_ready(|_| false).is_empty());
}

#[test]
fn refusal_preserves_another_operations_turns_in_the_same_or_another_record() {
    for owner in ["same", "sibling"] {
        let mut queue = DeliveryQueue::default();
        let failed = queue.checkpoint();
        queue.enqueue(turn("same", "failed", true, false));
        queue.enqueue_after_settle_window(catch_up("same", "failed-notice"));
        {
            let _accepted = queue.checkpoint();
            queue.enqueue(turn(owner, "accepted", true, false));
            queue.enqueue_after_settle_window(catch_up(owner, "accepted-notice"));
        }
        queue.enqueue(turn("same", "failed-later", true, false));
        queue.refuse_since(failed);

        queue.lapse_settle_windows();
        let ready = queue.take_ready(|_| false);
        assert_eq!(agents(&ready), ["accepted", "accepted-notice"]);
    }
}

#[test]
fn refusal_preserves_a_notice_that_would_have_joined_a_failed_catch_up() {
    for immediate in [true, false] {
        let mut queue = DeliveryQueue::default();
        let failed = queue.checkpoint();
        if immediate {
            queue.enqueue(catch_up("same", "agent"));
        } else {
            queue.enqueue_with_next_delivery(catch_up("same", "agent"));
        }
        {
            let _accepted = queue.checkpoint();
            queue.enqueue_after_settle_window(catch_up("same", "agent"));
        }
        queue.refuse_since(failed);

        assert!(queue.take_ready(|_| false).is_empty());
        queue.lapse_settle_windows();
        assert_eq!(agents(&queue.take_ready(|_| false)), ["agent"]);
    }
}

#[test]
fn refusal_does_not_promote_an_earlier_passive_reminder_to_a_timed_wake() {
    let mut queue = DeliveryQueue::default();
    queue.enqueue_with_next_delivery(catch_up("same", "agent"));
    let failed = queue.checkpoint();
    queue.enqueue_after_settle_window(catch_up("same", "agent"));
    queue.refuse_since(failed);

    queue.lapse_settle_windows();
    assert!(queue.take_ready(|_| false).is_empty());
    queue.enqueue(operation_turn("same", "agent"));
    assert_eq!(agents(&queue.take_ready(|_| false)), ["agent", "agent"]);
}

#[test]
fn refusal_leaves_ticketed_work_and_its_retry_alone() {
    let mut queue = DeliveryQueue::default();
    let failed = queue.checkpoint();
    queue.enqueue(turn("owner", "agent", true, false));
    let delivered = queue.take_ready(|_| false).pop().unwrap();
    let ticket = queue.start(&delivered);
    let key = delivered.tab_key();
    queue.requeue(delivered, Default::default());
    queue.refuse_since(failed);

    assert!(queue.agent_in_flight(&key));
    assert!(queue.take_ready(|_| false).is_empty());
    queue.settle(ticket);
    assert_eq!(agents(&queue.take_ready(|_| false)), ["agent"]);
    assert!(queue.is_idle());
}

#[test]
fn a_plan_receipt_attaches_only_to_its_operations_turn() {
    let mut queue = DeliveryQueue::default();
    let _first = queue.checkpoint();
    queue.enqueue(turn("owner", "agent", true, false));
    {
        let _second = queue.checkpoint();
        queue.enqueue(turn("owner", "agent", true, false));
    }
    queue
        .attach_plan_operation(&delivery_receipt("first"))
        .unwrap();
    let ready = queue.take_ready(|_| false);
    assert_eq!(ready[0].operation_id.as_deref(), Some("first"));
    assert!(ready[1].operation_id.is_none());
}

#[test]
fn a_reserved_drain_tickets_only_covered_turns_and_preserves_sibling_wakes() {
    use crate::agent::{derived_agent_id, AgentRoster};
    use crate::app::scopes::{ScopeKey, ScopeLevel, ScopeSet};
    use crate::app::{AppMutex, AppState};
    use crate::orchestrator::ActiveRun;
    use crate::run::RunId;

    let root = tempfile::tempdir().unwrap();
    let mut app = AppState::new(
        root.path().to_owned(),
        root.path().join("worktrees"),
        "main",
        true,
        "unused.sock",
    );
    for owner in ["mine", "sibling", "waiting"] {
        let mut run = ActiveRun::workspace_conversation(
            RunId::new(owner),
            owner.into(),
            root.path().into(),
            Default::default(),
        );
        run.agents = AgentRoster::with_first(owner, Default::default(), "");
        app.runs.insert(owner.into(), run);
        app.projects.bind_entity(owner.into(), "proj-1".into());
        let agent = derived_agent_id(owner);
        let mut pending = turn(owner, &agent, false, false);
        pending.conversation_id = agent;
        pending.root = AppState::canonical_root(root.path());
        if owner == "waiting" {
            app.delivery_queue.enqueue_after_settle_window(pending);
        } else {
            app.delivery_queue.enqueue(pending);
        }
    }
    app.delivery_queue.lapse_settle_windows();
    app.initialize_snapshot_projection();
    app.initialize_read_context();
    let mine = app
        .resolve_scope_owner(
            Some(&ScopeKey::Run("mine".into())),
            Some(&derived_agent_id("mine")),
        )
        .unwrap();
    let set = ScopeSet::builder()
        .exclusive(&mine, ScopeLevel::Record)
        .exclusive(&mine, ScopeLevel::Conversation)
        .exclusive(&mine, ScopeLevel::Agent)
        .build();
    let clock = Arc::clone(&app.frame_clock);
    let state = AppMutex::new(app);
    let grant = state.scopes().reserve("drain", set, None).unwrap();
    let timer = clock.frame("agent.deliver");
    let mut app = timer.lock_reserved(&state, grant);
    let mut turns = app.take_pending_turns();
    let (mine, ticket) = turns.next_turn().unwrap();
    assert_eq!(mine.owner, "mine");
    assert!(turns.is_empty());
    assert!(app.delivery_queue.agent_in_flight(&mine.tab_key()));
    ticket.settle(&mut app);
    drop(app);

    let mut app = timer.lock(&state);
    let mut turns = app.take_pending_turns();
    for owner in ["sibling", "waiting"] {
        let (turn, ticket) = turns.next_turn().unwrap();
        assert_eq!(turn.owner, owner);
        ticket.settle(&mut app);
    }
    assert!(turns.is_empty());
    assert!(app.delivery_queue.is_idle());
}

#[test]
fn discovery_skips_riders_without_carriers_and_agents_already_in_flight() {
    let mut queue = DeliveryQueue::default();
    let busy = catch_up("owner", "busy");
    let ticket = queue.start(&busy);
    queue.enqueue(busy);
    queue.enqueue_with_next_delivery(catch_up("owner", "alone"));
    queue.enqueue_with_next_delivery(catch_up("owner", "paired"));
    queue.enqueue(operation_turn("owner", "paired"));
    queue.enqueue_after_settle_window(catch_up("owner", "timer"));
    let candidates: Vec<_> = queue
        .drain_candidates()
        .map(|turn| turn.agent_id.as_str())
        .collect();
    assert_eq!(candidates, ["paired", "paired", "timer"]);
    queue.settle(ticket);
}

#[test]
fn a_successful_timed_wake_carries_an_earlier_operations_reminder() {
    let mut queue = DeliveryQueue::default();
    {
        let _first = queue.checkpoint();
        queue.enqueue_with_next_delivery(catch_up("same", "agent"));
    }
    {
        let _second = queue.checkpoint();
        queue.enqueue_after_settle_window(catch_up("same", "agent"));
    }
    queue.lapse_settle_windows();
    assert_eq!(agents(&queue.take_ready(|_| false)), ["agent"]);
    assert!(queue.is_idle());
}

#[test]
fn retiring_a_record_removes_only_its_unticketed_turns() {
    use crate::app::{scopes::ScopeKey, AppState};
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::new_unrooted(dir.path(), "main", true, "unused");
    let queue = &mut app.delivery_queue;
    let ticket = queue.start(&turn("gone", "busy", true, true));
    for owner in ["gone", "survivor"] {
        queue.enqueue(turn(owner, owner, true, false));
        queue.enqueue_after_settle_window(catch_up(owner, &format!("settling-{owner}")));
    }
    app.retire_record(ScopeKey::Run("gone".into()));
    let queue = &mut app.delivery_queue;
    queue.lapse_settle_windows();
    let turns = queue.take_ready(|_| false);
    assert_eq!(turns.len(), 2);
    assert!(turns.iter().all(|turn| turn.owner == "survivor"));
    assert!(!queue.is_idle());
    queue.settle(ticket);
    assert!(queue.is_idle());
}

#[test]
fn explicit_start_keeps_the_budget_already_resumed_by_a_user_post() {
    use crate::app::runtime::sessions::SessionEndReason;

    let mut queue = DeliveryQueue::default();
    let mut history = StartupRetries::default();
    for _ in 0..3 {
        history.note(SessionEndReason::Unknown);
    }
    queue.requeue(operation_turn("owner", "agent"), history);
    assert!(queue.take_ready_for_delivery(|_| false).is_empty());

    queue.resume_paused_startup("owner", "agent", "conversation-agent");
    let mut retry = queue.take_ready_for_delivery(|_| false).pop().unwrap();
    assert!(retry.startup_retries.preserves_order());
    retry.startup_retries.note(SessionEndReason::Unknown);
    queue.requeue(retry.turn, retry.startup_retries);

    // The paired start arrives just after an attempt failed.
    queue.resume_paused_startup("owner", "agent", "conversation-agent");
    let mut retry = queue.take_ready_for_delivery(|_| false).pop().unwrap();
    retry.startup_retries.note(SessionEndReason::Unknown);
    assert!(!retry.startup_retries.is_paused());
    retry.startup_retries.note(SessionEndReason::Unknown);
    assert!(retry.startup_retries.is_paused());
}
