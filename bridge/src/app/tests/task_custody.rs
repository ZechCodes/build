use super::{project_agent::project_agent, tracker::tracked};
use crate::app::{AppMutex, AppState};
use crate::thread::ThreadItem;
use crate::tracker::{Actor, Task, TaskEvent, TaskEventKind};

const AT: &str = "2026-12-13T14:00:00Z";
const MINUTE: i64 = 60_000;

fn task(app: &AppState, project: &str, title: &str) -> Task {
    let key = app.tracker_project_path(project).unwrap();
    let mut draft = Task::drafted(&key, title, Actor::User, AT);
    draft.status = "in_progress".into();
    app.store
        .as_ref()
        .unwrap()
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap()
}

fn notices(app: &AppState, owner: &str, agent: &str) -> Vec<String> {
    app.agent_conversation(owner, Some(agent))
        .unwrap()
        .items
        .iter()
        .filter_map(|item| match item {
            ThreadItem::Message(message)
                if message
                    .body
                    .ends_with(crate::templates::CUSTODY_MESSAGE_FOOTER) =>
            {
                assert!(message.from_build);
                assert!(message.from_task.is_none() && message.from_agent.is_none());
                assert!(!message.is_reviewer_message());
                assert!(crate::app::runtime::stall_activity::is_stall_maintenance_message(message));
                Some(message.body.clone())
            }
            _ => None,
        })
        .collect()
}

#[test]
fn unassigned_custody_is_immediate_repeats_and_cancels() {
    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let mut work = task(&app, &project, "Land the work");
    let now = crate::session_summary::message_millis(AT).unwrap();

    app.scan_task_custody_at(now);
    let first = notices(&app, &owner, &coordinator);
    assert_eq!(first.len(), 1, "{first:?}");
    assert_eq!(
        first[0].lines().next(),
        Some("In progress task #1 has no assigned agent")
    );
    for text in ["#1 Land the work", "In progress", "unassigned", "0s"] {
        assert!(first[0].contains(text), "{first:?}");
    }
    app.scan_task_custody_at(now + 14 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);

    // Drop the Store handle so deduplication must come from SQLite.
    app.store = Some(crate::store::Store::new(temp.path().join("store")).unwrap());
    app.scan_task_custody_at(now + 15 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 2);
    app.scan_task_custody_at(now + 44 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 2);

    app.scan_task_custody_at(now + 45 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 3);
    app.scan_task_custody_at(now + 104 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 3);
    app.scan_task_custody_at(now + 105 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 4);

    work.status = "done".into();
    let moved = TaskEvent::new(
        &work.id,
        Actor::User,
        TaskEventKind::Moved,
        serde_json::json!({"from":"in_progress","to":"done"}),
        "2026-12-13T16:44:59Z",
    );
    app.store
        .as_ref()
        .unwrap()
        .save_tracker_task_waiting_on(&work, &[], &[moved], &[], &[], &Actor::User)
        .unwrap();
    app.scan_task_custody_at(now + 165 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 4);
}

#[test]
fn custody_waits_for_live_work_and_never_chases_user_held_tasks() {
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();

    let mut held = task(&app, &project, "Agent held");
    held.assignee = Some(Assignee::Agent {
        agent_id: coordinator.clone(),
    });
    store.save_tracker_task_activity(&held, &[], &[]).unwrap();
    let mut user = task(&app, &project, "User held");
    user.assignee = Some(Assignee::User);
    store.save_tracker_task_activity(&user, &[], &[]).unwrap();
    let provisioning = task(&app, &project, "Provisioning");
    let intent = store
        .accept_delivery_intent(
            &provisioning,
            &[],
            crate::store::DeliveryIntent {
                id: String::new(),
                task_id: provisioning.id.clone(),
                project_path: provisioning.project_path.clone(),
                generation: 0,
                actor: Actor::User,
                sender: None,
                note: None,
                target: serde_json::json!({"kind":"new_workspace"}),
                operation_id: String::new(),
                state: String::new(),
                reservation: serde_json::Value::Null,
                admitted: None,
                error: None,
            },
        )
        .unwrap();
    let claimed = store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap()
        .unwrap();
    assert_eq!(claimed.state, "provisioning");
    app.scan_task_custody_at(now + 4 * MINUTE);
    assert!(notices(&app, &owner, &coordinator).is_empty());
    let queue = app.delivery_queue.checkpoint();
    let addressed = app.current_service_agent(&owner, &coordinator).unwrap();
    app.delivery_queue.enqueue(super::PendingAgentTurn {
        operation_id: None,
        root: addressed.root,
        owner: owner.clone(),
        agent_id: coordinator.clone(),
        conversation_id: addressed.conversation_id,
        model_choice: addressed.model_choice,
        choice_revision: addressed.choice_revision,
        interrupt: false,
        say: None,
        phase: "test work",
        wants_catch_up: false,
        survives_refusal: false,
    });
    app.scan_task_custody_at(now + 5 * MINUTE);
    assert!(notices(&app, &owner, &coordinator).is_empty());
    app.delivery_queue.refuse_since(queue);

    app.scan_task_custody_at(now + 5 * MINUTE);
    let notice = notices(&app, &owner, &coordinator);
    assert_eq!(notice.len(), 1, "{notice:?}");
    assert_eq!(
        notice[0].lines().next(),
        Some("Agent assigned to #1 unexpectedly went idle")
    );
    assert!(notice[0].contains("#1 Agent held"), "{notice:?}");
    assert!(notice[0].contains("5m"), "{notice:?}");
    assert!(store.load_tracker_timeline(&held.id).unwrap().is_empty());

    // A recipient's next turn can also carry real activity. That activity
    // changes when the holder last worked but must not re-arm the backoff.
    app.runs
        .get_mut(&owner)
        .unwrap()
        .agents
        .by_id_mut(&coordinator)
        .unwrap()
        .last_turn_activity_ms = Some(now + 6 * MINUTE);
    app.scan_task_custody_at(now + 12 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);
    app.scan_task_custody_at(now + 20 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 2);
}

#[test]
fn unassigned_custody_still_nudges_while_an_assigned_holder_can_wait() {
    use crate::mcp::BridgeAction;
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let mut prerequisite = task(&app, &project, "Earlier prerequisite");
    prerequisite.status = "done".into();
    store
        .save_tracker_task_activity(&prerequisite, &[], &[])
        .unwrap();
    let unassigned = task(&app, &project, "No holder");
    let mut assigned = task(&app, &project, "Legitimately waiting");
    assigned.assignee = Some(Assignee::Agent {
        agent_id: coordinator.clone(),
    });
    store
        .save_tracker_task_activity(&assigned, &[], &[])
        .unwrap();
    for work in [&unassigned, &assigned] {
        store
            .edit_waiting_on(
                &work.project_path,
                &work.id,
                std::slice::from_ref(&prerequisite.id),
                &[],
                &Actor::User,
                AT,
            )
            .unwrap();
    }
    // Somebody holds the reopened prerequisite, so the assigned task's wait
    // is a recorded wait (#1571 covers the prerequisite nobody holds).
    let mut prerequisite = store.load_tracker_task(&prerequisite.id).unwrap().unwrap();
    prerequisite.status = "backlog".into();
    prerequisite.assignee = Some(Assignee::User);
    store
        .save_tracker_task_activity(&prerequisite, &[], &[])
        .unwrap();
    app.on_agent_mcp_action(
        &owner,
        &coordinator,
        BridgeAction::TrackerCommentTask {
            task_id: unassigned.id.clone(),
            body: "What should this do?".into(),
            refs: Vec::new(),
            track: None,
            attachments: Vec::new(),
            alert: Some(crate::alert::AlertDraft::ask()),
        },
    )
    .unwrap();
    let history = store.load_tracker_timeline(&unassigned.id).unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();
    app.scan_task_custody_at(now);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert!(messages[0].contains("#2 No holder"), "{messages:?}");
    app.scan_task_custody_at(now + 6 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);
    assert_eq!(
        store.load_tracker_timeline(&unassigned.id).unwrap(),
        history
    );
}

/// An open ask holds custody back only while it waits for the user. On a muted
/// task it is the owner's, so the owner is also told its holder went quiet.
#[test]
fn only_an_ask_that_waits_for_the_user_holds_custody_back() {
    use crate::alert::{AlertDraft, AttentionLevel, LevelSetBy};
    use crate::mcp::BridgeAction;
    use crate::tracker::Assignee;

    for (level, chased) in [(AttentionLevel::Alerts, 0), (AttentionLevel::Muted, 1)] {
        let temp = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(temp.path());
        let (owner, coordinator) = project_agent(&mut app, &project);
        let holder = super::tracker_tools::coding_agent(&mut app, &project, "holder");
        let mut held = task(&app, &project, "Pick a region");
        held.set_level(level, LevelSetBy::User);
        held.assignee = Some(Assignee::Agent {
            agent_id: holder.1.clone(),
        });
        let store = app.store.clone().unwrap();
        store.save_tracker_task_activity(&held, &[], &[]).unwrap();
        app.on_agent_mcp_action(
            &holder.0,
            &holder.1,
            BridgeAction::TrackerCommentTask {
                task_id: held.id.clone(),
                body: "Which region?".into(),
                refs: Vec::new(),
                track: Some(false),
                attachments: Vec::new(),
                alert: Some(AlertDraft::ask()),
            },
        )
        .unwrap();

        let asked = crate::store::now_rfc3339();
        let asked = crate::session_summary::message_millis(&asked).unwrap();
        app.scan_task_custody_at(asked + 6 * MINUTE);

        let told = notices(&app, &owner, &coordinator);
        assert_eq!(told.len(), chased, "{level:?}: {told:?}");
        assert!(told.iter().all(|told| told.contains("#1 Pick a region")));
    }
}

#[test]
fn custody_uses_the_workspace_lead_on_an_approved_child_review() {
    use super::project_workers::WorkerProject;
    use crate::mcp::BridgeAction;
    use crate::tracker::Assignee;
    use serde_json::json;

    let mut fixture = WorkerProject::new();
    let (_, lead_owner, lead) = fixture.workspace_agent("Workspace lead");
    let (workspace_id, author_owner, author) = fixture.workspace_agent("Author");
    let reviewer = fixture.worker("Reviewer");
    let app = &mut fixture.state;
    let work = task(app, &fixture.project_id, "Underlying work");
    let assignment = app
        .agent_action(
            &lead_owner,
            &lead,
            BridgeAction::TrackerAssignTask {
                task_id: work.id.clone(),
                assignee: json!({"kind":"agent","agent_id":author}),
                note: None,
                track: None,
            },
        )
        .unwrap();
    assert!(assignment["error"].is_null(), "{assignment}");

    let review = app.agent_action(&author_owner, &author, BridgeAction::TrackerOpenReview {
        params: serde_json::from_value(json!({
            "workspace_id":workspace_id, "request_id":"custody-test", "title":"Ready review",
            "description":"Review", "for_task_id":work.id,
            "reviewer":{"kind":"agent","agent_id":reviewer}
        })).unwrap(),
    }).unwrap();
    let id = review["task"]["id"].as_str().unwrap();
    let store = app.store.clone().unwrap();
    let card = store.load_tracker_task(id).unwrap().unwrap();
    assert_eq!(
        card.assignee,
        Some(Assignee::Agent {
            agent_id: reviewer.clone()
        })
    );
    let mut downstream = Task::drafted(&work.project_path, "Depends on merge", Actor::User, AT);
    downstream.status = "backlog".into();
    store
        .create_tracker_task_waiting_on(downstream, &[], std::slice::from_ref(&work.id))
        .unwrap();
    app.scan_task_custody_at(crate::agent::now_ms() as i64);
    assert!(notices(app, &lead_owner, &lead).is_empty());

    decide_custody_review(
        app,
        &fixture.owner,
        &reviewer,
        &review,
        crate::tracker::ReviewVerdict::Approve,
    );
    let now = crate::agent::now_ms() as i64;
    app.scan_task_custody_at(now);
    let messages = notices(app, &lead_owner, &lead);
    assert_eq!(messages.len(), 1, "{messages:?}");
    let headline = format!("Approved review #{} is waiting to be merged", card.number);
    assert_eq!(messages[0].lines().next(), Some(headline.as_str()));
    assert!(
        messages[0].contains("approved, yours to merge"),
        "{messages:?}"
    );
    assert!(messages[0].contains("Depends on merge"), "{messages:?}");
    assert!(notices(app, &author_owner, &author).is_empty());
    assert!(notices(app, &fixture.owner, &reviewer).is_empty());
    assert!(notices(app, &fixture.owner, &fixture.pin).is_empty());
    app.scan_task_custody_at(now + 15 * MINUTE);
    assert_eq!(notices(app, &lead_owner, &lead).len(), 2);

    assert_single_changes_requested_notice(app, &fixture.owner, &reviewer, &fixture.pin, &review);
    assert_eq!(notices(app, &lead_owner, &lead).len(), 2);
}

#[test]
fn custody_uses_the_work_task_for_a_review_without_an_agent_author() {
    use super::project_agent::workspace;
    use super::project_workers::WorkerProject;
    use crate::tracker::{Assignee, ReviewVerdict};
    use serde_json::json;

    let mut fixture = WorkerProject::new();
    let reviewer = fixture.worker("Reviewer");
    let holder = fixture.worker("Work holder");
    let app = &mut fixture.state;
    let workspace_id = workspace(app, &fixture.project_id, "User review workspace");
    let mut work = task(app, &fixture.project_id, "Underlying work");
    let opened = app.handle(super::req(
        "tasks.review.open",
        json!({
            "workspace_id": workspace_id, "request_id": "custody-no-author",
            "title": "User review", "description": "Review", "for_task_id": work.id,
            "reviewer": {"kind": "agent", "agent_id": reviewer}
        }),
    ));
    assert_eq!(opened["ok"], true, "{opened}");
    let review = &opened["result"];
    let review_id = review["task"]["id"].as_str().unwrap();
    let store = app.store.clone().unwrap();
    let card = store.load_tracker_task(review_id).unwrap().unwrap();
    assert_eq!(card.status, "in_review");
    assert_eq!(card.links.parent_task_id.as_deref(), Some(work.id.as_str()));
    assert_eq!(
        card.assignee,
        Some(Assignee::Agent {
            agent_id: reviewer.clone()
        })
    );
    assert!(store
        .load_review(review_id)
        .unwrap()
        .unwrap()
        .pull_request
        .unwrap()
        .author
        .is_none());
    decide_custody_review(
        app,
        &fixture.owner,
        &reviewer,
        review,
        ReviewVerdict::RequestChanges,
    );
    app.delivery_queue = Default::default();

    // Requested changes move the review to In progress. Keep the work card
    // in a different column so the first headline also tests the column source.
    work.status = "in_review".into();
    store.save_tracker_task_activity(&work, &[], &[]).unwrap();
    let now = crate::agent::now_ms() as i64 + 6 * MINUTE;
    app.scan_task_custody_at(now);
    work = store.load_tracker_task(&work.id).unwrap().unwrap();
    work.assignee = Some(Assignee::Agent { agent_id: holder });
    store.save_tracker_task_activity(&work, &[], &[]).unwrap();
    app.scan_task_custody_at(now);

    // The underlying work may have its own notice. Check those about the review.
    let messages = notices(app, &fixture.owner, &fixture.pin);
    let review_headlines: Vec<_> = messages
        .iter()
        .filter(|body| body.contains("Work task #1 Underlying work."))
        .filter_map(|body| body.lines().next())
        .collect();
    assert_eq!(
        review_headlines,
        [
            "In review task #1 has no assigned agent",
            "Agent assigned to #1 unexpectedly went idle",
        ]
    );
}

fn decide_custody_review(
    app: &mut AppState,
    owner: &str,
    reviewer: &str,
    review: &serde_json::Value,
    verdict: crate::tracker::ReviewVerdict,
) {
    let opinion = app
        .agent_action(
            owner,
            reviewer,
            crate::mcp::BridgeAction::TrackerReviewCommentTask {
                task_id: review["task"]["id"].as_str().unwrap().into(),
                body: "Review opinion".into(),
                refs: Vec::new(),
                track: None,
                attachments: Vec::new(),
                alert: None,
                anchor: None,
                reply_to: None,
                opinion: Some(crate::tracker::ReviewOpinion {
                    snapshot_id: review["review"]["snapshots"][0]["id"]
                        .as_str()
                        .unwrap()
                        .into(),
                    verdict,
                }),
            },
        )
        .unwrap();
    assert!(opinion["error"].is_null(), "{opinion}");
}

fn assert_single_changes_requested_notice(
    app: &mut AppState,
    owner: &str,
    reviewer: &str,
    coordinator: &str,
    review: &serde_json::Value,
) {
    decide_custody_review(
        app,
        owner,
        reviewer,
        review,
        crate::tracker::ReviewVerdict::RequestChanges,
    );
    assert_eq!(
        app.store
            .as_ref()
            .unwrap()
            .load_review(review["task"]["id"].as_str().unwrap())
            .unwrap()
            .unwrap()
            .pull_request
            .unwrap()
            .status,
        crate::reviews::records::PullRequestStatus::ChangesRequested
    );
    // The author has finished the turns from assignment and verdict delivery.
    // Both cards would otherwise look idle at the next sweep.
    app.delivery_queue = Default::default();
    app.scan_task_custody_at(crate::agent::now_ms() as i64 + 6 * MINUTE);
    let messages = notices(app, owner, coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    let headline = format!(
        "Author of review #{} unexpectedly went idle",
        review["task"]["number"]
    );
    assert_eq!(messages[0].lines().next(), Some(headline.as_str()));
    assert!(messages[0].contains("Ready review"), "{messages:?}");
    assert!(messages[0].contains("Underlying work"), "{messages:?}");
}

fn install_custody_harness(app: &mut AppState, owner: &str, coordinator: &str) -> super::TabKey {
    use super::runtime::frame_locks::{gated_tab, GatedHarness};
    use super::{TabKey, TabRole};
    use std::time::Duration;

    let root = AppState::canonical_root(&app.runs[owner].worktree.path);
    let choice = app
        .entity_agents(owner)
        .unwrap()
        .by_id(coordinator)
        .unwrap()
        .choice
        .clone();
    let key = TabKey::agent(&root, coordinator);
    let mut tab = gated_tab(
        &root,
        TabRole::Agent {
            owner: owner.into(),
            agent_id: coordinator.into(),
            provider: choice.provider,
        },
        GatedHarness::new(),
    );
    tab.session_instance =
        app.record_agent_session_start(owner, coordinator, &root, &choice, "test");
    app.session_registry.test_insert_tab(key.clone(), tab);
    app.delivery_queue
        .set_notice_settle_window_for_test(Duration::ZERO);
    key
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn custody_starts_without_clients_and_wakes_on_committed_entry() {
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let key = install_custody_harness(&mut app, &owner, &coordinator);
    task(&app, &project, "Already active");
    let state = app.shared();
    let (no_saved_work, startup) = tokio::sync::oneshot::channel();
    drop(no_saved_work);
    let service = AppState::spawn_task_custody_service(state.clone(), startup)
        .await
        .unwrap();
    wait_for_notice(&state, &owner, &coordinator, "Already active").await;
    {
        let app = state.lock().unwrap();
        task(&app, &project, "Just entered");
    }
    wait_for_notice(&state, &owner, &coordinator, "Just entered").await;
    drop(service);
    {
        let app = state.lock().unwrap();
        task(&app, &project, "After shutdown");
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    let app = state.lock().unwrap();
    assert_eq!(notices(&app, &owner, &coordinator).len(), 2);
    assert!(app
        .session_registry
        .test_tab(&key)
        .unwrap()
        .last_delivered_at
        .is_some());
}

async fn wait_for_notice(
    state: &std::sync::Arc<AppMutex>,
    owner: &str,
    coordinator: &str,
    title: &str,
) {
    use std::time::Duration;
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if notices(&state.lock().unwrap(), owner, coordinator)
                .iter()
                .any(|body| body.contains(title))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("no custody notice for {title}"));
}

#[test]
fn custody_rechecks_the_card_before_appending_a_notice() {
    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let mut work = task(&app, &project, "About to be assigned");
    let store = app.store.clone().unwrap();
    let mut page = store.custody_page(&work.project_path, "").unwrap();
    let observed = page.pop().unwrap();
    work.assignee = Some(crate::tracker::Assignee::User);
    store.save_tracker_task_activity(&work, &[], &[]).unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();
    let error = app.settle_custody_for_test(&observed, now).unwrap_err();
    assert!(error.contains("task custody changed"), "{error}");
    assert!(notices(&app, &owner, &coordinator).is_empty());

    let mut work = store.load_tracker_task(&work.id).unwrap().unwrap();
    work.assignee = Some(crate::tracker::Assignee::Agent {
        agent_id: "retired-test-agent".into(),
    });
    store.save_tracker_task_activity(&work, &[], &[]).unwrap();
    app.scan_task_custody_at(now);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert_eq!(
        messages[0].lines().next(),
        Some("Agent assigned to #1 is unavailable")
    );
    assert!(messages[0].contains("assigned agent unavailable"));
    assert!(messages[0].contains("@agent:retired-test-agent"));
}

#[test]
fn custody_leaves_archived_projects_quiet() {
    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    task(&app, &project, "Dormant");
    app.project_archive(&project).unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();
    app.scan_task_custody_at(now);
    assert!(notices(&app, &owner, &coordinator).is_empty());
    app.project_restore(&project).unwrap();
    app.scan_task_custody_at(now);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);
}

#[test]
fn custody_waits_for_required_children_then_nudges_the_idle_parent() {
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let mut parent = task(&app, &project, "Parent with required work");
    parent.assignee = Some(Assignee::Agent {
        agent_id: coordinator.clone(),
    });
    store.save_tracker_task_activity(&parent, &[], &[]).unwrap();

    let mut draft = Task::drafted(&parent.project_path, "Required child", Actor::User, AT);
    draft.status = "in_progress".into();
    draft.links.parent_task_id = Some(parent.id.clone());
    draft.assignee = Some(Assignee::User);
    let mut child = store
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();
    app.scan_task_custody_at(now + 10 * MINUTE);
    assert!(notices(&app, &owner, &coordinator).is_empty());

    child.status = "done".into();
    child.updated_at = "2026-12-13T14:10:00Z".into();
    let moved = TaskEvent::new(
        &child.id,
        Actor::User,
        TaskEventKind::Moved,
        serde_json::json!({"from":"in_progress","to":"done"}),
        &child.updated_at,
    );
    store
        .save_tracker_task_waiting_on(&child, &[], &[moved], &[], &[], &Actor::User)
        .unwrap();
    app.scan_task_custody_at(now + 16 * MINUTE);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert!(
        messages[0].contains("#1 Parent with required work"),
        "{messages:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn custody_waits_for_saved_restart_admission() {
    use crate::resume::{ResumeRoster, ResumingAgent};
    use crate::tracker::Assignee;
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let key = install_custody_harness(&mut app, &owner, &coordinator);
    let address = app
        .resolve_conversation_address(&owner, Some(&coordinator))
        .unwrap();
    let old = (time::OffsetDateTime::now_utc() - time::Duration::hours(1))
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap();
    let mut work = Task::drafted(
        &app.tracker_project_path(&project).unwrap(),
        "Interrupted work",
        Actor::User,
        &old,
    );
    work.status = "in_progress".into();
    work.assignee = Some(Assignee::Agent {
        agent_id: coordinator.clone(),
    });
    let store = app.store.clone().unwrap();
    store
        .create_tracker_task_waiting_on(work, &[], &[])
        .unwrap();
    let agent = app
        .runs
        .get_mut(&owner)
        .unwrap()
        .agents
        .by_id_mut(&coordinator)
        .unwrap();
    agent.working_since = Some(old.clone());
    agent.last_turn_activity_ms = crate::session_summary::message_millis(&old);
    ResumeRoster {
        recorded_at: old,
        version: "test".into(),
        agents: vec![ResumingAgent {
            entity_id: owner.clone(),
            agent_id: coordinator.clone(),
            conversation_id: address.conversation_id,
            thread_id: Some(
                app.agent_conversation(&owner, Some(&coordinator))
                    .unwrap()
                    .id
                    .clone(),
            ),
            resume_session_id: None,
            was_working: true,
            was_stall_maintenance: false,
        }],
    }
    .save(&temp.path().join("store"))
    .unwrap();

    let state = app.shared();
    let (saved_work, startup) = tokio::sync::oneshot::channel();
    let _service = AppState::spawn_task_custody_service(state.clone(), startup)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    {
        let mut app = state.lock().unwrap();
        assert!(notices(&app, &owner, &coordinator).is_empty());
        let roster = ResumeRoster::take(&temp.path().join("store")).unwrap();
        assert_eq!(
            app.resume_recorded_agents(&roster, "test").as_slice(),
            std::slice::from_ref(&coordinator)
        );
        assert!(app.delivery_queue.agent_is_resuming(&key));
        task(&app, &project, "Available after restart admission");
    }
    drop(saved_work);
    wait_for_notice(
        &state,
        &owner,
        &coordinator,
        "Available after restart admission",
    )
    .await;
    let app = state.lock().unwrap();
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert!(!messages[0].contains("Interrupted work"), "{messages:?}");
}

fn comment(
    task_id: &str,
    author: Actor,
    body: &str,
    created_at: &str,
) -> crate::tracker::TaskComment {
    crate::tracker::TaskComment {
        review_notice: None,
        id: crate::tracker::new_comment_id(),
        task_id: task_id.into(),
        author,
        body: body.into(),
        anchor: None,
        reply_to: None,
        reply_quote: None,
        opinion: None,
        mentions_user: false,
        ask_pending: false,
        raises: None,
        refs: Vec::new(),
        attachments: Vec::new(),
        created_at: created_at.into(),
        author_context: None,
    }
}

/// #1571: a store refuses a new wait on In-progress work, so a blocked
/// holder moves its task to Ready and records the prerequisite there, out
/// of custody's active columns. A prerequisite in Later with nobody on it
/// would then park both tasks silently; instead the prerequisite carries
/// the notice to a project agent until somebody holds it.
#[test]
fn a_prerequisite_nobody_holds_nudges_a_project_agent_while_held_work_waits() {
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let key = app.tracker_project_path(&project).unwrap();
    let mut draft = Task::drafted(&key, "Parked prerequisite", Actor::User, AT);
    draft.later = true;
    let mut prerequisite = store
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    assert_eq!(prerequisite.status, "backlog");
    let mut draft = Task::drafted(&key, "Blocked work", Actor::User, AT);
    draft.status = "ready".into();
    let mut blocked = store
        .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&prerequisite.id))
        .unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();

    // Nobody holds the downstream task either: nothing is waiting yet.
    app.scan_task_custody_at(now);
    assert!(notices(&app, &owner, &coordinator).is_empty());

    blocked.assignee = Some(Assignee::Agent {
        agent_id: "builder-test-agent".into(),
    });
    store
        .save_tracker_task_activity(&blocked, &[], &[])
        .unwrap();
    app.scan_task_custody_at(now);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert_eq!(
        messages[0].lines().next(),
        Some("Task #1 is blocking other work and has no assigned agent")
    );
    for text in [
        "#1 Parked prerequisite (Backlog) — a prerequisite nobody holds.",
        "Assignee: unassigned.",
        "Downstream tasks waiting: #2 Blocked work.",
        "Assign it, or remove the wait",
    ] {
        assert!(messages[0].contains(text), "{text}: {messages:?}");
    }
    app.scan_task_custody_at(now + 14 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);
    app.scan_task_custody_at(now + 15 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 2);

    prerequisite.assignee = Some(Assignee::User);
    store
        .save_tracker_task_activity(&prerequisite, &[], &[])
        .unwrap();
    app.scan_task_custody_at(now + 120 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 2);
}

/// #1571: the idle notice carries the holder's own account of the task, so
/// whoever receives it does not have to open the task to learn the blocker.
#[test]
fn the_idle_notice_quotes_the_holders_latest_comment() {
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let mut work = task(&app, &project, "Needs access");
    work.assignee = Some(Assignee::Agent {
        agent_id: coordinator.clone(),
    });
    let holder = Actor::Agent {
        agent_id: coordinator.clone(),
    };
    let comments = [
        comment(
            &work.id,
            holder.clone(),
            "Started on it.",
            "2026-12-13T13:58:00Z",
        ),
        comment(
            &work.id,
            holder,
            "Blocked: the dev relay refuses this workspace's token.",
            "2026-12-13T13:59:00Z",
        ),
        comment(&work.id, Actor::User, "Any news?", "2026-12-13T13:59:30Z"),
    ];
    store
        .save_tracker_task_activity(&work, &comments, &[])
        .unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();

    app.scan_task_custody_at(now + 6 * MINUTE);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert!(
        messages[0].contains(
            "Assignee's latest comment on the task: Blocked: the dev relay refuses this workspace's token."
        ),
        "{messages:?}"
    );
    assert!(!messages[0].contains("Started on it."), "{messages:?}");
    assert!(!messages[0].contains("Any news?"), "{messages:?}");
}

#[test]
fn an_unassigned_notice_quotes_no_comment() {
    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let work = task(&app, &project, "Nobody yet");
    let note = comment(
        &work.id,
        Actor::Agent {
            agent_id: coordinator.clone(),
        },
        "Filed for later.",
        AT,
    );
    app.store
        .as_ref()
        .unwrap()
        .save_tracker_task_activity(&work, &[note], &[])
        .unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();
    app.scan_task_custody_at(now);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert!(!messages[0].contains("latest comment"), "{messages:?}");
}

#[test]
fn review1573_project_agent_comment() {
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let mut work = task(&app, &project, "Needs access");
    work.assignee = Some(Assignee::ProjectAgent);
    let holder = Actor::Agent {
        agent_id: coordinator.clone(),
    };
    let comments = [
        comment(
            &work.id,
            holder.clone(),
            "Started on it.",
            "2026-12-13T13:58:00Z",
        ),
        comment(
            &work.id,
            holder,
            "Blocked: the dev relay refuses this workspace's token.",
            "2026-12-13T13:59:00Z",
        ),
        comment(&work.id, Actor::User, "Any news?", "2026-12-13T13:59:30Z"),
    ];
    store
        .save_tracker_task_activity(&work, &comments, &[])
        .unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();

    app.scan_task_custody_at(now + 6 * MINUTE);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert!(
        messages[0].contains(
            "Assignee's latest comment on the task: Blocked: the dev relay refuses this workspace's token."
        ),
        "{messages:?}"
    );
    assert!(!messages[0].contains("Started on it."), "{messages:?}");
    assert!(!messages[0].contains("Any news?"), "{messages:?}");
}

#[test]
fn review1573_approved_linked_child() {
    use super::project_workers::WorkerProject;
    use crate::mcp::BridgeAction;
    use crate::tracker::Assignee;
    use serde_json::json;

    let mut fixture = WorkerProject::new();
    let (_, lead_owner, lead) = fixture.workspace_agent("Workspace lead");
    let (workspace_id, author_owner, author) = fixture.workspace_agent("Author");
    let reviewer = fixture.worker("Reviewer");
    let app = &mut fixture.state;
    let work = task(app, &fixture.project_id, "Underlying work");
    let assignment = app
        .agent_action(
            &lead_owner,
            &lead,
            BridgeAction::TrackerAssignTask {
                task_id: work.id.clone(),
                assignee: json!({"kind":"agent","agent_id":author}),
                note: None,
                track: None,
            },
        )
        .unwrap();
    assert!(assignment["error"].is_null(), "{assignment}");

    let review = app.agent_action(&author_owner, &author, BridgeAction::TrackerOpenReview {
        params: serde_json::from_value(json!({
            "workspace_id":workspace_id, "request_id":"custody-test", "title":"Ready review",
            "description":"Review", "for_task_id":work.id,
            "reviewer":{"kind":"agent","agent_id":reviewer}
        })).unwrap(),
    }).unwrap();
    let id = review["task"]["id"].as_str().unwrap();
    let store = app.store.clone().unwrap();
    let card = store.load_tracker_task(id).unwrap().unwrap();
    assert_eq!(
        card.assignee,
        Some(Assignee::Agent {
            agent_id: reviewer.clone()
        })
    );
    let mut parent = store.load_tracker_task(&work.id).unwrap().unwrap();
    parent.status = "ready".into();
    parent.assignee = None;
    store.save_tracker_task_activity(&parent, &[], &[]).unwrap();
    let created = app.handle(super::req(
        "tasks.create",
        json!({
            "project_id":fixture.project_id,"title":"Depends on approval","status":"ready",
            "waiting_on":[{"task_id":parent.id, "condition":"review_approved"}]
        }),
    ));
    assert_eq!(created["ok"], true, "{created:?}");
    assert_eq!(
        created["result"]["task"]["dependencies"]["blocked"], true,
        "{created:?}"
    );
    let dep_id = created["result"]["task"]["id"].as_str().unwrap();
    let mut dep = store.load_tracker_task(dep_id).unwrap().unwrap();
    dep.assignee = Some(Assignee::Agent {
        agent_id: author.clone(),
    });
    store.save_tracker_task_activity(&dep, &[], &[]).unwrap();
    decide_custody_review(
        app,
        &fixture.owner,
        &reviewer,
        &review,
        crate::tracker::ReviewVerdict::Approve,
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    let read = app.handle(super::req("tasks.get", json!({"task_id":dep_id})));
    let deps = &read["result"]["task"]["dependencies"];
    assert_eq!(deps["blocked"], false, "{read:?}");
    assert_eq!(
        deps["waiting_on"][0]["approval_state"], "approved",
        "{read:?}"
    );
    let parent = store.load_tracker_task(&parent.id).unwrap().unwrap();
    assert_eq!(parent.status, "ready");
    assert_eq!(parent.assignee, None);
    app.scan_task_custody_at(crate::agent::now_ms() as i64);
    let messages = notices(app, &fixture.owner, &fixture.pin);
    assert!(
        !messages
            .iter()
            .any(|m| m.contains("a prerequisite nobody holds")),
        "{deps:?} {messages:?}"
    );
}

#[test]
fn review1573_direct_cold_delivery() {
    assert!(
        crate::orchestrator::conversation_prompt("do the work").contains("Blocked on other work")
    );
}

#[test]
fn review1573_rearm_for_new_wait() {
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let key = app.tracker_project_path(&project).unwrap();
    let mut draft = Task::drafted(&key, "Parked prerequisite", Actor::User, AT);
    draft.later = true;
    let prerequisite = store
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    assert_eq!(prerequisite.status, "backlog");
    let mut draft = Task::drafted(&key, "Blocked work", Actor::User, AT);
    draft.status = "ready".into();
    let mut blocked = store
        .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&prerequisite.id))
        .unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();

    // Nobody holds the downstream task either: nothing is waiting yet.
    app.scan_task_custody_at(now);
    assert!(notices(&app, &owner, &coordinator).is_empty());

    blocked.assignee = Some(Assignee::Agent {
        agent_id: "builder-test-agent".into(),
    });
    store
        .save_tracker_task_activity(&blocked, &[], &[])
        .unwrap();
    app.scan_task_custody_at(now);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    for text in [
        "#1 Parked prerequisite (Backlog) — a prerequisite nobody holds.",
        "Assignee: unassigned.",
        "Downstream tasks waiting: #2 Blocked work.",
        "Assign it, or remove the wait",
    ] {
        assert!(messages[0].contains(text), "{text}: {messages:?}");
    }

    store
        .edit_waiting_on(
            &key,
            &blocked.id,
            &[],
            std::slice::from_ref(&prerequisite.id),
            &Actor::User,
            "2026-12-13T14:01:00Z",
        )
        .unwrap();
    assert!(store.custody_page(&key, "").unwrap().is_empty());
    app.scan_task_custody_at(now + MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);
    let mut draft = Task::drafted(&key, "New downstream", Actor::User, "2026-12-13T14:02:00Z");
    draft.status = "ready".into();
    let mut new = store
        .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&prerequisite.id))
        .unwrap();
    new.assignee = Some(Assignee::Agent {
        agent_id: "builder-test-agent".into(),
    });
    store.save_tracker_task_activity(&new, &[], &[]).unwrap();
    let facts = store.custody_page(&key, "").unwrap();
    assert_eq!(facts.len(), 1);
    assert_eq!(facts[0].dependents, vec![(3, "New downstream".into())]);
    app.scan_task_custody_at(now + 2 * MINUTE);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 2, "{messages:?}");
    assert!(messages[1].contains("New downstream"), "{messages:?}");
}

fn deferred_new_workspace(app: &AppState, task: &Task) {
    app.store
        .as_ref()
        .unwrap()
        .accept_delivery_intent(
            task,
            &[],
            crate::store::DeliveryIntent {
                id: String::new(),
                task_id: task.id.clone(),
                project_path: task.project_path.clone(),
                generation: 0,
                actor: Actor::User,
                sender: None,
                note: None,
                target: serde_json::json!({"kind":"new_workspace"}),
                operation_id: String::new(),
                state: String::new(),
                reservation: serde_json::Value::Null,
                admitted: None,
                error: None,
            },
        )
        .unwrap();
}

/// #1571: a deferred `new_workspace` assignment has no assignee until it is
/// dispatched. A waiter with one is held; a prerequisite with one is taken.
#[test]
fn a_pending_held_assignment_counts_as_held_on_both_sides_of_a_wait() {
    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let key = app.tracker_project_path(&project).unwrap();
    let mut draft = Task::drafted(&key, "Parked prerequisite", Actor::User, AT);
    draft.later = true;
    let prerequisite = store
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    let mut draft = Task::drafted(&key, "Blocked work", Actor::User, AT);
    draft.status = "ready".into();
    let blocked = store
        .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&prerequisite.id))
        .unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();

    deferred_new_workspace(&app, &blocked);
    let blocked = store.load_tracker_task(&blocked.id).unwrap().unwrap();
    assert_eq!(blocked.assignee, None, "deferred until dispatch");
    app.scan_task_custody_at(now);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(
        messages.len(),
        1,
        "a pending held waiter is held: {messages:?}"
    );
    assert!(
        messages[0].contains("#1 Parked prerequisite"),
        "{messages:?}"
    );

    let prerequisite = store.load_tracker_task(&prerequisite.id).unwrap().unwrap();
    deferred_new_workspace(&app, &prerequisite);
    assert!(store
        .custody_page(&key, "")
        .unwrap()
        .iter()
        .all(|f| f.task.id != prerequisite.id));
    app.scan_task_custody_at(now + 120 * MINUTE);
    assert_eq!(
        notices(&app, &owner, &coordinator).len(),
        1,
        "a prerequisite being assigned is not parked"
    );
}

#[test]
fn review1573_rearm_for_same_wait() {
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let key = app.tracker_project_path(&project).unwrap();
    let mut draft = Task::drafted(&key, "Parked prerequisite", Actor::User, AT);
    draft.later = true;
    let prerequisite = store
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    assert_eq!(prerequisite.status, "backlog");
    let mut draft = Task::drafted(&key, "Blocked work", Actor::User, AT);
    draft.status = "ready".into();
    let mut blocked = store
        .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&prerequisite.id))
        .unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();

    // Nobody holds the downstream task either: nothing is waiting yet.
    app.scan_task_custody_at(now);
    assert!(notices(&app, &owner, &coordinator).is_empty());

    blocked.assignee = Some(Assignee::Agent {
        agent_id: "builder-test-agent".into(),
    });
    store
        .save_tracker_task_activity(&blocked, &[], &[])
        .unwrap();
    app.scan_task_custody_at(now);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    for text in [
        "#1 Parked prerequisite (Backlog) — a prerequisite nobody holds.",
        "Assignee: unassigned.",
        "Downstream tasks waiting: #2 Blocked work.",
        "Assign it, or remove the wait",
    ] {
        assert!(messages[0].contains(text), "{text}: {messages:?}");
    }

    store
        .edit_waiting_on(
            &key,
            &blocked.id,
            &[],
            std::slice::from_ref(&prerequisite.id),
            &Actor::User,
            "2026-12-13T14:01:00Z",
        )
        .unwrap();
    assert!(store.custody_page(&key, "").unwrap().is_empty());
    app.scan_task_custody_at(now + MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);

    store
        .edit_waiting_on(
            &key,
            &blocked.id,
            std::slice::from_ref(&prerequisite.id),
            &[],
            &Actor::User,
            "2026-12-13T14:02:00Z",
        )
        .unwrap();
    let facts = store.custody_page(&key, "").unwrap();
    assert_eq!(facts.len(), 1);
    assert_eq!(facts[0].dependents, vec![(2, "Blocked work".into())]);
    app.scan_task_custody_at(now + 2 * MINUTE);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 2, "{messages:?}");
    assert!(messages[1].contains("Blocked work"), "{messages:?}");
}

/// #1571: a waiter joining and leaving while another waits continuously is
/// the same episode; its backoff holds.
#[test]
fn parked_backoff_holds_while_another_waiter_stays() {
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let key = app.tracker_project_path(&project).unwrap();
    let mut draft = Task::drafted(&key, "Parked prerequisite", Actor::User, AT);
    draft.later = true;
    let prerequisite = store
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    let held = |title: &str| {
        let mut draft = Task::drafted(&key, title, Actor::User, AT);
        draft.status = "ready".into();
        let mut task = store
            .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&prerequisite.id))
            .unwrap();
        task.assignee = Some(Assignee::Agent {
            agent_id: "builder-test-agent".into(),
        });
        store.save_tracker_task_activity(&task, &[], &[]).unwrap();
        task
    };
    held("Staying");
    let now = crate::session_summary::message_millis(AT).unwrap();
    app.scan_task_custody_at(now);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);

    let passing = held("Passing");
    app.scan_task_custody_at(now + MINUTE);
    store
        .edit_waiting_on(
            &key,
            &passing.id,
            &[],
            std::slice::from_ref(&prerequisite.id),
            &Actor::User,
            "2026-12-13T14:02:00Z",
        )
        .unwrap();
    app.scan_task_custody_at(now + 2 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);
    app.scan_task_custody_at(now + 15 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 2);
}

#[test]
fn round3_gap_same() {
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let key = app.tracker_project_path(&project).unwrap();
    let mut draft = Task::drafted(&key, "Parked prerequisite", Actor::User, AT);
    draft.later = true;
    let prerequisite = store
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    assert_eq!(prerequisite.status, "backlog");
    let mut draft = Task::drafted(&key, "Blocked work", Actor::User, AT);
    draft.status = "ready".into();
    let mut blocked = store
        .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&prerequisite.id))
        .unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();

    // Nobody holds the downstream task either: nothing is waiting yet.
    app.scan_task_custody_at(now);
    assert!(notices(&app, &owner, &coordinator).is_empty());

    blocked.assignee = Some(Assignee::Agent {
        agent_id: "builder-test-agent".into(),
    });
    store
        .save_tracker_task_activity(&blocked, &[], &[])
        .unwrap();
    app.scan_task_custody_at(now);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    for text in [
        "#1 Parked prerequisite (Backlog) — a prerequisite nobody holds.",
        "Assignee: unassigned.",
        "Downstream tasks waiting: #2 Blocked work.",
        "Assign it, or remove the wait",
    ] {
        assert!(messages[0].contains(text), "{text}: {messages:?}");
    }

    store
        .edit_waiting_on(
            &key,
            &blocked.id,
            &[],
            std::slice::from_ref(&prerequisite.id),
            &Actor::User,
            "2026-12-13T14:01:00Z",
        )
        .unwrap();
    assert!(store.custody_page(&key, "").unwrap().is_empty());
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);

    store
        .edit_waiting_on(
            &key,
            &blocked.id,
            std::slice::from_ref(&prerequisite.id),
            &[],
            &Actor::User,
            "2026-12-13T14:02:00Z",
        )
        .unwrap();
    let facts = store.custody_page(&key, "").unwrap();
    assert_eq!(facts.len(), 1);
    assert_eq!(facts[0].dependents, vec![(2, "Blocked work".into())]);
    app.scan_task_custody_at(now + 2 * MINUTE);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 2, "{messages:?}");
    assert!(messages[1].contains("Blocked work"), "{messages:?}");
}

#[test]
fn round3_gap_new() {
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let key = app.tracker_project_path(&project).unwrap();
    let mut draft = Task::drafted(&key, "Parked prerequisite", Actor::User, AT);
    draft.later = true;
    let prerequisite = store
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    assert_eq!(prerequisite.status, "backlog");
    let mut draft = Task::drafted(&key, "Blocked work", Actor::User, AT);
    draft.status = "ready".into();
    let mut blocked = store
        .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&prerequisite.id))
        .unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();

    // Nobody holds the downstream task either: nothing is waiting yet.
    app.scan_task_custody_at(now);
    assert!(notices(&app, &owner, &coordinator).is_empty());

    blocked.assignee = Some(Assignee::Agent {
        agent_id: "builder-test-agent".into(),
    });
    store
        .save_tracker_task_activity(&blocked, &[], &[])
        .unwrap();
    app.scan_task_custody_at(now);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
    for text in [
        "#1 Parked prerequisite (Backlog) — a prerequisite nobody holds.",
        "Assignee: unassigned.",
        "Downstream tasks waiting: #2 Blocked work.",
        "Assign it, or remove the wait",
    ] {
        assert!(messages[0].contains(text), "{text}: {messages:?}");
    }

    store
        .edit_waiting_on(
            &key,
            &blocked.id,
            &[],
            std::slice::from_ref(&prerequisite.id),
            &Actor::User,
            "2026-12-13T14:01:00Z",
        )
        .unwrap();
    assert!(store.custody_page(&key, "").unwrap().is_empty());
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);
    let mut draft = Task::drafted(&key, "New downstream", Actor::User, "2026-12-13T14:02:00Z");
    draft.status = "ready".into();
    let mut new = store
        .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&prerequisite.id))
        .unwrap();
    new.assignee = Some(Assignee::Agent {
        agent_id: "builder-test-agent".into(),
    });
    store.save_tracker_task_activity(&new, &[], &[]).unwrap();
    let facts = store.custody_page(&key, "").unwrap();
    assert_eq!(facts.len(), 1);
    assert_eq!(facts[0].dependents, vec![(3, "New downstream".into())]);
    app.scan_task_custody_at(now + 2 * MINUTE);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 2, "{messages:?}");
    assert!(messages[1].contains("New downstream"), "{messages:?}");
}

#[test]
fn round3_lower_number_joins() {
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let key = app.tracker_project_path(&project).unwrap();
    let mut draft = Task::drafted(&key, "Parked prerequisite", Actor::User, AT);
    draft.later = true;
    let prerequisite = store
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    let held = |title: &str| {
        let mut draft = Task::drafted(&key, title, Actor::User, AT);
        draft.status = "ready".into();
        let mut task = store
            .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&prerequisite.id))
            .unwrap();
        task.assignee = Some(Assignee::Agent {
            agent_id: "builder-test-agent".into(),
        });
        store.save_tracker_task_activity(&task, &[], &[]).unwrap();
        store.load_tracker_task(&task.id).unwrap().unwrap()
    };
    let mut passing = held("Passing");
    let who = passing.assignee.take();
    store
        .save_tracker_task_activity(&passing, &[], &[])
        .unwrap();
    held("Staying");
    let now = crate::session_summary::message_millis(AT).unwrap();
    app.scan_task_custody_at(now);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);

    passing = store.load_tracker_task(&passing.id).unwrap().unwrap();
    passing.assignee = who;
    store
        .save_tracker_task_activity(&passing, &[], &[])
        .unwrap();
    app.scan_task_custody_at(now + MINUTE);
    store
        .edit_waiting_on(
            &key,
            &passing.id,
            &[],
            std::slice::from_ref(&prerequisite.id),
            &Actor::User,
            "2026-12-13T14:02:00Z",
        )
        .unwrap();
    app.scan_task_custody_at(now + 2 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);
    app.scan_task_custody_at(now + 15 * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 2);
}

#[test]
fn review4_pending_replacement_keeps_backoff() {
    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let store = app.store.clone().unwrap();
    let key = app.tracker_project_path(&project).unwrap();
    let mut draft = Task::drafted(&key, "Parked prerequisite", Actor::User, AT);
    draft.later = true;
    let prerequisite = store
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    let mut draft = Task::drafted(&key, "Blocked work", Actor::User, AT);
    draft.status = "ready".into();
    let blocked = store
        .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&prerequisite.id))
        .unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();

    deferred_new_workspace(&app, &blocked);
    let blocked = store.load_tracker_task(&blocked.id).unwrap().unwrap();
    assert_eq!(blocked.assignee, None, "deferred until dispatch");
    app.scan_task_custody_at(now);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(
        messages.len(),
        1,
        "a pending held waiter is held: {messages:?}"
    );
    assert!(
        messages[0].contains("#1 Parked prerequisite"),
        "{messages:?}"
    );

    // Replacing a held intent is one transaction. No committed gap in the wait.
    deferred_new_workspace(&app, &blocked);
    app.scan_task_custody_at(now + MINUTE);
    let after = notices(&app, &owner, &coordinator);
    assert_eq!(after.len(), 1, "{after:?}");
}

fn reconcile_all(store: &crate::store::Store) {
    while store.reconcile_waiting_on(100).unwrap().pending {}
}

#[test]
fn review4_review_approval_gap() {
    use super::project_workers::WorkerProject;
    use crate::mcp::BridgeAction;
    use crate::tracker::Assignee;
    use serde_json::json;

    let mut fixture = WorkerProject::new();
    let (_, lead_owner, lead) = fixture.workspace_agent("Workspace lead");
    let (workspace_id, author_owner, author) = fixture.workspace_agent("Author");
    let reviewer = fixture.worker("Reviewer");
    let app = &mut fixture.state;
    let work = task(app, &fixture.project_id, "Underlying work");
    let assignment = app
        .agent_action(
            &lead_owner,
            &lead,
            BridgeAction::TrackerAssignTask {
                task_id: work.id.clone(),
                assignee: json!({"kind":"agent","agent_id":author}),
                note: None,
                track: None,
            },
        )
        .unwrap();
    assert!(assignment["error"].is_null(), "{assignment}");

    let review = app.agent_action(&author_owner, &author, BridgeAction::TrackerOpenReview {
        params: serde_json::from_value(json!({
            "workspace_id":workspace_id, "request_id":"custody-test", "title":"Ready review",
            "description":"Review", "for_task_id":work.id,
            "reviewer":{"kind":"agent","agent_id":reviewer}
        })).unwrap(),
    }).unwrap();
    let id = review["task"]["id"].as_str().unwrap();
    let store = app.store.clone().unwrap();
    let card = store.load_tracker_task(id).unwrap().unwrap();
    assert_eq!(
        card.assignee,
        Some(Assignee::Agent {
            agent_id: reviewer.clone()
        })
    );
    let mut parent = store.load_tracker_task(&work.id).unwrap().unwrap();
    parent.status = "ready".into();
    parent.assignee = None;
    store.save_tracker_task_activity(&parent, &[], &[]).unwrap();
    let created = app.handle(super::req(
        "tasks.create",
        json!({
            "project_id":fixture.project_id,"title":"Depends on approval","status":"ready",
            "waiting_on":[{"task_id":parent.id, "condition":"review_approved"}]
        }),
    ));
    assert_eq!(created["ok"], true, "{created:?}");
    assert_eq!(
        created["result"]["task"]["dependencies"]["blocked"], true,
        "{created:?}"
    );
    let dep_id = created["result"]["task"]["id"].as_str().unwrap();
    let mut dep = store.load_tracker_task(dep_id).unwrap().unwrap();
    dep.assignee = Some(Assignee::Agent {
        agent_id: author.clone(),
    });
    store.save_tracker_task_activity(&dep, &[], &[]).unwrap();
    let now = crate::agent::now_ms() as i64;
    let count = |app: &AppState| {
        notices(app, &fixture.owner, &fixture.pin)
            .iter()
            .filter(|m| m.contains("a prerequisite nobody holds"))
            .count()
    };
    app.scan_task_custody_at(now);
    assert_eq!(count(app), 1);
    decide_custody_review(
        app,
        &fixture.owner,
        &reviewer,
        &review,
        crate::tracker::ReviewVerdict::Approve,
    );
    reconcile_all(&store);
    let read = app.handle(super::req("tasks.get", json!({"task_id":dep_id})));
    let deps = &read["result"]["task"]["dependencies"];
    assert_eq!(deps["blocked"], false, "{read:?}");
    assert_eq!(
        deps["waiting_on"][0]["approval_state"], "approved",
        "{read:?}"
    );
    let parent = store.load_tracker_task(&parent.id).unwrap().unwrap();
    assert_eq!(parent.status, "ready");
    assert_eq!(parent.assignee, None);
    // No sweep while approved. Changing the verdict starts a new wait.
    decide_custody_review(
        app,
        &fixture.owner,
        &reviewer,
        &review,
        crate::tracker::ReviewVerdict::RequestChanges,
    );
    reconcile_all(&store);
    let read = app.handle(super::req("tasks.get", json!({"task_id":dep_id})));
    assert_eq!(read["result"]["task"]["dependencies"]["blocked"], true);
    assert!(store
        .custody_page(&parent.project_path, "")
        .unwrap()
        .iter()
        .any(|f| f.task.id == parent.id));
    app.scan_task_custody_at(now + MINUTE);
    assert_eq!(
        count(app),
        2,
        "a new approval wait should notify immediately"
    );
    app.scan_task_custody_at(now + 15 * MINUTE);
    assert_eq!(count(app), 2);
}

#[test]
fn custody_waits_for_a_status_save_while_an_unrelated_task_commits() {
    use super::protocol::status::insert_agent_tab;
    use super::tracker_scoped::{add_pending_ask, ask_pending, scoped_tracker_handler};
    use super::{req, DictatedSession, SessionSender};
    use crate::app::runtime::pumps::status_publication_probe::StatusPublicationProbe;
    use crate::app::transactions::save_probe;
    use crate::harness::{AgentStatus, SessionStatusSnapshot};
    use crate::test_support::off_lock::OffLockGate;
    use crate::timing::install_test_lock_witness;
    use serde_json::json;
    use std::sync::mpsc;
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let work = task(&app, &project, "Task without a holder");
    let mut other = task(&app, &project, "Independent question");
    let store = app.tracker_store().unwrap().clone();
    // Followed, so its ask waits for the user and not for the project agent.
    other.set_watched(true);
    store.save_tracker_task_activity(&other, &[], &[]).unwrap();
    let other = store.load_tracker_task(&other.id).unwrap().unwrap();
    let ask = add_pending_ask(&store, &other);
    app.note_tasks_changed(&project, &work.id);
    app.note_tasks_changed(&project, &other.id);
    let custody = || {
        store
            .custody_page(&work.project_path, "")
            .unwrap()
            .into_iter()
            .find(|facts| facts.task.id == work.id)
            .unwrap()
    };
    let facts = custody();
    let root = app.runs[&owner].worktree.path.clone();
    let key = insert_agent_tab(
        &mut app,
        &root,
        &owner,
        &coordinator,
        DictatedSession::reporting(AgentStatus::Waiting),
    );
    let tab = app.session_registry.test_tab(&key).unwrap();
    let session = tab.session.clone();
    let instance = tab.session_instance.clone().unwrap();
    let clock = app.frame_clock.clone();
    let now = crate::session_summary::message_millis(AT).unwrap();
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    let mut pump = StatusPublicationProbe::new(&state, key, &session, instance);
    let timeout = Duration::from_secs(10);

    std::thread::scope(|workers| {
        let (gate, parked) = OffLockGate::new();
        let status = workers.spawn(move || {
            save_probe::on_next_save(move || gate.arrive());
            assert!(pump.observe(&SessionStatusSnapshot::new(AgentStatus::Working)));
        });
        parked.wait_for_arrival();

        let (signal, waited) = mpsc::channel();
        let notice = workers.spawn({
            let (state, store, facts) = (&state, &store, &facts);
            move || {
                install_test_lock_witness(signal);
                state.settle_custody_candidate_for_test(
                    store,
                    &clock.frame("tasks.custody"),
                    facts,
                    now,
                )
            }
        });
        let custody_waited = waited.recv_timeout(timeout).is_ok();

        let (done, progress) = mpsc::channel();
        let independent = workers.spawn({
            let (task_id, comment_id) = (other.id.clone(), ask.clone());
            move || {
                let reply = handler.call(
                    SessionSender::detached("custody-independent-ask"),
                    req(
                        "tasks.dismiss_ask",
                        json!({"task_id":task_id,"comment_id":comment_id}),
                    ),
                );
                done.send(reply).unwrap();
            }
        });
        let dismissal = progress.recv_timeout(timeout);
        let independent_committed = !ask_pending(&store, &ask);
        let custody_pending = custody().receipt.is_none();
        parked.release();
        status.join().unwrap();
        assert!(notice.join().unwrap().unwrap());
        independent.join().unwrap();

        assert!(custody_waited && custody_pending);
        assert!(independent_committed, "{dismissal:?}");
        assert_eq!(dismissal.unwrap()["ok"], true);
    });

    let app = state.lock().unwrap();
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);
    let live = app
        .entity_agents(&owner)
        .unwrap()
        .by_id(&coordinator)
        .unwrap();
    assert!(live.working_since.is_some());
    let runs = store.load_all_runs().unwrap();
    let committed = runs.iter().find(|run| run.id == owner).unwrap();
    let saved = committed
        .agents
        .iter()
        .find(|agent| agent.id == coordinator)
        .unwrap();
    assert_eq!(saved.working_since, live.working_since);
    assert!(saved
        .thread
        .items
        .iter()
        .any(|item| matches!(item, ThreadItem::Message(message)
        if message.body.ends_with(crate::templates::CUSTODY_MESSAGE_FOOTER))));
    assert_eq!(custody().receipt.unwrap().count, 1);
}

#[test]
fn cold_custody_reuses_a_coordinator_created_while_device_admission_waits() {
    use crate::test_support::off_lock::OffLockGate;
    use crate::timing::install_test_lock_witness;
    use std::sync::mpsc;
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, app, project) = tracked(temp.path());
    let work = task(&app, &project, "Cold custody");
    app.note_tasks_changed(&project, &work.id);
    let store = app.tracker_store().unwrap().clone();
    let facts = store
        .custody_page(&work.project_path, "")
        .unwrap()
        .pop()
        .unwrap();
    let clock = app.frame_clock.clone();
    let now = crate::session_summary::message_millis(AT).unwrap();
    let state = app.shared();
    let _handler = AppState::handler(state.clone());

    let (owner, agent) = std::thread::scope(|workers| {
        let (gate, parked) = OffLockGate::new();
        let (signal, waited) = mpsc::channel();
        let notice = workers.spawn({
            let (state, store, facts) = (&state, &store, &facts);
            move || {
                AppMutex::before_cold_custody_for_test(move || {
                    gate.arrive();
                    install_test_lock_witness(signal);
                });
                state.settle_custody_candidate_for_test(
                    store,
                    &clock.frame("tasks.custody"),
                    facts,
                    now,
                )
            }
        });
        parked.wait_for_arrival();
        let mut device = state.lock().unwrap();
        assert!(device.project_snapshot_conversation_run(&project).is_none());
        parked.release();
        waited.recv_timeout(Duration::from_secs(10)).unwrap();
        let coordinator = project_agent(&mut device, &project);
        drop(device);
        assert!(notice.join().unwrap().unwrap());
        coordinator
    });

    let app = state.lock().unwrap();
    assert_eq!(
        app.project_snapshot_conversation_run(&project).as_deref(),
        Some(owner.as_str())
    );
    assert_eq!(notices(&app, &owner, &agent).len(), 1);
    let runs = store.load_all_runs().unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].id, owner);
    let receipt = store
        .custody_page(&work.project_path, "")
        .unwrap()
        .pop()
        .unwrap()
        .receipt
        .unwrap();
    assert_eq!(receipt.count, 1);
    let episode: serde_json::Value = serde_json::from_str(&receipt.episode).unwrap();
    assert_eq!(episode[1], agent);
}

#[test]
fn cold_custody_does_not_provision_when_stopped_during_device_admission() {
    use crate::test_support::off_lock::OffLockGate;
    use crate::timing::install_test_lock_witness;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    };
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, app, project) = tracked(temp.path());
    let work = task(&app, &project, "Cold custody");
    app.note_tasks_changed(&project, &work.id);
    let store = app.tracker_store().unwrap().clone();
    let clock = app.frame_clock.clone();
    let now = crate::session_summary::message_millis(AT).unwrap();
    let state = app.shared();
    let _handler = AppState::handler(state.clone());
    let stop = AtomicBool::new(false);

    std::thread::scope(|workers| {
        let (gate, parked) = OffLockGate::new();
        let (signal, waited) = mpsc::channel();
        let sweep = workers.spawn({
            let (state, store, stop) = (&state, &store, &stop);
            move || {
                AppMutex::before_cold_custody_for_test(move || {
                    gate.arrive();
                    install_test_lock_witness(signal);
                });
                state.sweep_custody_for_test(store, &clock, now, stop);
            }
        });
        parked.wait_for_arrival();
        let device = state.lock().unwrap();
        assert!(device.project_snapshot_conversation_run(&project).is_none());
        assert!(store.load_all_runs().unwrap().is_empty());
        parked.release();
        waited.recv_timeout(Duration::from_secs(10)).unwrap();
        stop.store(true, Ordering::Release);
        drop(device);
        sweep.join().unwrap();
    });

    assert!(state
        .lock()
        .unwrap()
        .project_snapshot_conversation_run(&project)
        .is_none());
    assert!(store.load_all_runs().unwrap().is_empty());
}

#[test]
fn cold_custody_does_not_provision_after_the_observed_task_finishes() {
    use super::{req, SessionSender};
    use crate::test_support::off_lock::OffLockGate;
    use serde_json::json;
    use std::sync::{atomic::AtomicBool, mpsc};
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, app, project) = tracked(temp.path());
    let work = task(&app, &project, "Cold custody finishing");
    app.note_tasks_changed(&project, &work.id);
    let store = app.tracker_store().unwrap().clone();
    let clock = app.frame_clock.clone();
    let now = crate::session_summary::message_millis(AT).unwrap();
    let state = app.shared();
    let handler = AppState::handler(state.clone());

    let (finished, before_resume, runs_before_resume) = std::thread::scope(|workers| {
        let (gate, parked) = OffLockGate::new();
        let sweep = workers.spawn(|| {
            AppMutex::before_cold_custody_for_test(move || gate.arrive());
            state.sweep_custody_for_test(&store, &clock, now, &AtomicBool::new(false));
        });
        parked.wait_for_arrival();
        let (send, reply) = mpsc::channel();
        let mover = workers.spawn({
            let id = &work.id;
            move || {
                let result = handler.call(
                    SessionSender::detached("finish observed custody candidate"),
                    req("tasks.update", json!({"task_id": id, "status": "done"})),
                );
                send.send(result).unwrap();
            }
        });
        let finished = reply.recv_timeout(Duration::from_secs(5));
        let before_resume = store.load_tracker_task(&work.id).unwrap().unwrap();
        let runs_before_resume = store.load_all_runs().unwrap();
        parked.release();
        sweep.join().unwrap();
        mover.join().unwrap();
        (finished, before_resume, runs_before_resume)
    });

    let finished = finished.expect("the task move waited for cold custody");
    assert_eq!(finished["ok"], true, "{finished}");
    assert_eq!(before_resume.status, "done");
    assert!(runs_before_resume.is_empty());
    assert!(store.load_all_runs().unwrap().is_empty());
    assert!(state
        .lock()
        .unwrap()
        .project_snapshot_conversation_run(&project)
        .is_none());
}

#[test]
fn cold_custody_scratch_failure_does_not_block_another_task_in_the_project() {
    use super::tracker_scoped::{add_pending_ask, ask_pending, scoped_tracker_handler};
    use super::{req, SessionSender};
    use crate::app::projects::{pause_project_scratch_creation, scratch_dir_for_project};
    use crate::test_support::off_lock::OffLockGate;
    use serde_json::json;
    use std::sync::mpsc;
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, app, project) = tracked(temp.path());
    let scratch = scratch_dir_for_project(&app.state_root, app.projects.get(&project).unwrap());
    std::fs::create_dir_all(scratch.parent().unwrap()).unwrap();
    std::fs::write(&scratch, "not a directory").unwrap();
    let work = task(&app, &project, "Cold custody with obstructed scratch");
    let sibling = task(&app, &project, "Independent question");
    let store = app.tracker_store().unwrap().clone();
    let ask = add_pending_ask(&store, &sibling);
    app.note_tasks_changed(&project, &work.id);
    app.note_tasks_changed(&project, &sibling.id);
    let observed = || {
        store
            .custody_page(&work.project_path, "")
            .unwrap()
            .into_iter()
            .find(|facts| facts.task.id == work.id)
            .unwrap()
    };
    let facts = observed();
    let clock = app.frame_clock.clone();
    let now = crate::session_summary::message_millis(AT).unwrap();
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);

    std::thread::scope(|workers| {
        let (gate, parked) = OffLockGate::new();
        let provision = workers.spawn(|| {
            pause_project_scratch_creation(gate);
            state.settle_custody_candidate_for_test(
                &store,
                &clock.frame("tasks.custody"),
                &facts,
                now,
            )
        });
        parked.wait_for_arrival();

        let (done, progress) = mpsc::channel();
        let dismiss = workers.spawn({
            let (task_id, comment_id) = (sibling.id.clone(), ask.clone());
            move || {
                done.send(handler.call(
                    SessionSender::detached("custody-scratch-independent-ask"),
                    req(
                        "tasks.dismiss_ask",
                        json!({"task_id":task_id,"comment_id":comment_id}),
                    ),
                ))
                .unwrap();
            }
        });
        let reply = progress.recv_timeout(Duration::from_secs(5));
        let still_pending = ask_pending(&store, &ask);
        parked.release();
        let error = provision.join().unwrap().unwrap_err();
        dismiss.join().unwrap();

        assert!(error.contains("could not cut project scratch"), "{error}");
        assert!(
            !still_pending,
            "the independent task waited for cold custody: {reply:?}"
        );
        assert_eq!(reply.unwrap()["ok"], true);
    });
    assert!(observed().receipt.is_none());
    assert!(store.load_all_runs().unwrap().is_empty());

    std::fs::remove_file(scratch).unwrap();
    assert!(state
        .settle_custody_candidate_for_test(&store, &clock.frame("tasks.custody"), &facts, now)
        .unwrap());
    let app = state.lock().unwrap();
    let owner = app.project_snapshot_conversation_run(&project).unwrap();
    let coordinator = app.project_pin(&owner).unwrap();
    assert_eq!(notices(&app, &owner, coordinator).len(), 1);
    assert_eq!(observed().receipt.unwrap().count, 1);
    let runs = store.load_all_runs().unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].id, owner);
}

#[test]
fn cold_custody_does_not_save_a_recipient_if_the_task_changes_during_scratch_creation() {
    use super::tracker_scoped::scoped_tracker_handler;
    use crate::app::projects::pause_project_scratch_creation;
    use crate::test_support::off_lock::OffLockGate;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, app, project) = tracked(temp.path());
    let mut work = task(
        &app,
        &project,
        "Cold custody becomes terminal while preparing",
    );
    app.note_tasks_changed(&project, &work.id);
    let store = app.tracker_store().unwrap().clone();
    let facts = store
        .custody_page(&work.project_path, "")
        .unwrap()
        .pop()
        .unwrap();
    let clock = app.frame_clock.clone();
    let now = crate::session_summary::message_millis(AT).unwrap();
    let state = app.shared();
    let _handler = scoped_tracker_handler(&state);

    std::thread::scope(|workers| {
        let (gate, parked) = OffLockGate::new();
        let provision = workers.spawn(|| {
            pause_project_scratch_creation(gate);
            state.settle_custody_candidate_for_test(
                &store,
                &clock.frame("tasks.custody"),
                &facts,
                now,
            )
        });
        parked.wait_for_arrival();
        // Model a writer outside app admission. The persisted facts, not the
        // claim alone, decide whether the new recipient can be committed.
        work.status = "done".into();
        let written = store.save_tracker_task_activity(&work, &[], &[]);
        parked.release();
        written.unwrap();
        let result = provision.join().unwrap();
        assert!(matches!(result, Ok(false)), "{result:?}");
    });
    assert!(store.load_all_runs().unwrap().is_empty());
    assert!(state
        .lock()
        .unwrap()
        .project_snapshot_conversation_run(&project)
        .is_none());
}

#[test]
fn custody_save_failure_preserves_the_record_and_leaves_no_receipt() {
    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let task = task(&app, &project, "Retry custody");
    let store = app.tracker_store().unwrap().clone();
    let facts = store
        .custody_page(&task.project_path, "")
        .unwrap()
        .pop()
        .unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();

    store.fail_next_write();
    assert!(app.settle_custody_for_test(&facts, now).is_err());
    assert!(notices(&app, &owner, &coordinator).is_empty());
    assert!(store.custody_page(&task.project_path, "").unwrap()[0]
        .receipt
        .is_none());

    assert!(app.settle_custody_for_test(&facts, now).unwrap());
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);
    assert_eq!(
        store.custody_page(&task.project_path, "").unwrap()[0]
            .receipt
            .as_ref()
            .unwrap()
            .count,
        1
    );
}

fn receipt_insert_failure_rolls_back_new_custody_owner(dirty: bool) {
    let home = tempfile::tempdir().unwrap();
    let (_repo, app, project) = tracked(home.path());
    let work = task(&app, &project, "No partial owner");
    app.note_tasks_changed(&project, &work.id);
    let store = app.tracker_store().unwrap().clone();
    let facts = store
        .custody_page(&work.project_path, "")
        .unwrap()
        .pop()
        .unwrap();
    let clock = app.frame_clock.clone();
    let state = app.shared();
    let _handler = super::tracker_scoped::scoped_tracker_handler(&state);
    if dirty {
        state.lock().unwrap().mark_device_lifecycle_dirty().unwrap();
    }
    assert_eq!(state.lock().unwrap().device_lifecycle_dirty.get(), dirty);
    store.writer_for_test().execute_batch("CREATE TEMP TRIGGER refuse_receipt BEFORE INSERT ON task_custody_receipts BEGIN SELECT RAISE(ABORT,'test refused custody receipt'); END;").unwrap();
    let now = crate::session_summary::message_millis(AT).unwrap();
    let timer = clock.frame("tasks.custody");
    let err = state
        .settle_custody_candidate_for_test(&store, &timer, &facts, now)
        .unwrap_err();
    assert!(err.contains("test refused custody receipt"));
    assert!(store.custody_page(&work.project_path, "").unwrap()[0]
        .receipt
        .is_none());
    assert!(state.lock().unwrap().delivery_queue.is_idle());
    assert!(store.load_all_runs().unwrap().is_empty());

    store
        .writer_for_test()
        .execute_batch("DROP TRIGGER refuse_receipt")
        .unwrap();
    assert!(state
        .settle_custody_candidate_for_test(&store, &timer, &facts, now)
        .unwrap());
    assert_eq!(store.load_all_runs().unwrap().len(), 1);
    assert_eq!(
        store.custody_page(&work.project_path, "").unwrap()[0]
            .receipt
            .as_ref()
            .unwrap()
            .count,
        1
    );
    let app = state.lock().unwrap();
    let wakes = app.delivery_queue.drain_candidates().collect::<Vec<_>>();
    assert_eq!(wakes.len(), 1);
    assert_eq!(wakes[0].phase, "task_custody");
}

#[test]
fn cold_custody_receipt_failure_does_not_save_an_owner() {
    receipt_insert_failure_rolls_back_new_custody_owner(false)
}

#[test]
fn cold_custody_receipt_failure_under_device_admission_does_not_save_an_owner() {
    receipt_insert_failure_rolls_back_new_custody_owner(true)
}

#[test]
fn cold_custody_reaches_the_coordinator_for_a_shared_plan_conversation() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(home.path());
    let (plan, run) = super::planned_run_in_review(&mut app, "legacy");
    let agent = app.runs[&run].agents.primary().unwrap().id.clone();
    let pin = app.plans[&plan].agents.primary().unwrap().id.clone();
    app.edit_agent_record("test", &run, &agent, |a| {
        a.bind_conversation(&pin);
    });
    app.delivery_queue = Default::default();
    let mut work = task(&app, &project, "Quiet legacy run");
    let store = app.tracker_store().unwrap().clone();
    work.assignee = Some(crate::tracker::Assignee::Agent {
        agent_id: agent.clone(),
    });
    store.save_tracker_task_activity(&work, &[], &[]).unwrap();
    app.note_tasks_changed(&project, &work.id);
    app.settle_device_lifecycle();
    let facts = store
        .custody_page(&work.project_path, "")
        .unwrap()
        .pop()
        .unwrap();
    let clock = app.frame_clock.clone();
    let state = app.shared();
    let _handler = super::tracker_scoped::scoped_tracker_handler(&state);
    assert!(state
        .lock()
        .unwrap()
        .project_snapshot_conversation_run(&project)
        .is_none());
    let now = crate::agent::now_ms() as i64 + 15 * MINUTE;
    let sent = state
        .settle_custody_candidate_for_test(&store, &clock.frame("tasks.custody"), &facts, now)
        .unwrap();
    assert!(sent);
    assert_eq!(
        store.custody_page(&work.project_path, "").unwrap()[0]
            .receipt
            .as_ref()
            .unwrap()
            .count,
        1
    );
    let app = state.lock().unwrap();
    let owner = app.project_snapshot_conversation_run(&project).unwrap();
    let coordinator = app.project_pin(&owner).unwrap();
    assert_eq!(notices(&app, &owner, coordinator).len(), 1);
}

/// Reopens the store the way an older build's store is first opened: with no
/// saved custody baseline.
fn upgrade(app: &mut AppState, dir: &std::path::Path) {
    let removed = app
        .store
        .as_ref()
        .unwrap()
        .writer_for_test()
        .execute("DELETE FROM meta WHERE key='task_custody_baseline_ms'", [])
        .unwrap();
    assert!(removed <= 1);
    restart(app, dir);
}

fn restart(app: &mut AppState, dir: &std::path::Path) {
    app.store = Some(crate::store::Store::new(dir).unwrap());
}

fn touch(app: &AppState, task: &Task) {
    let store = app.store.as_ref().unwrap();
    let task = store.load_tracker_task(&task.id).unwrap().unwrap();
    let note = comment(
        &task.id,
        Actor::User,
        "Picking this up again",
        &crate::store::now_rfc3339(),
    );
    store
        .save_tracker_task_activity(&task, &[note], &[])
        .unwrap();
}

fn an_hour_from_now() -> i64 {
    crate::agent::now_ms() as i64 + 60 * MINUTE
}

/// #476: the first bridge with custody notices found every task that had been
/// still for weeks, and woke each project's coordinator for all of them.
#[test]
fn tasks_still_before_an_upgrade_send_nothing_and_create_no_coordinator() {
    use std::sync::atomic::AtomicBool;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let old: Vec<Task> = (0..150)
        .map(|n| task(&app, &project, &format!("Old work {n}")))
        .collect();
    upgrade(&mut app, &temp.path().join("store"));
    app.note_tasks_changed(&project, &old[0].id);
    app.reclaim_policy = super::workspace_reclaim::daily();
    let store = app.tracker_store().unwrap().clone();
    let clock = app.frame_clock.clone();
    let state = app.shared();
    let _handler = AppState::handler(state.clone());

    // The stalled task service marks them all, and its daily report says
    // nothing. Build's own marks do not count as someone picking a task up.
    let now = an_hour_from_now() + 24 * 60 * MINUTE;
    AppState::sweep_task_stalls_at(&state, now);
    let marked = store.load_tracker_task(&old[0].id).unwrap().unwrap();
    assert!(marked.stalled.is_some());
    state.sweep_custody_for_test(&store, &clock, now, &AtomicBool::new(false));

    assert!(store.load_all_runs().unwrap().is_empty());
    let app = state.lock().unwrap();
    assert!(app.project_snapshot_conversation_run(&project).is_none());
    assert_eq!(app.delivery_queue.drain_candidates().count(), 0);
}

#[test]
fn a_restart_keeps_old_tasks_quiet_until_something_happens_to_them() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("store");
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let old: Vec<Task> = (0..150)
        .map(|n| task(&app, &project, &format!("Old work {n}")))
        .collect();
    app.delivery_queue = Default::default();
    upgrade(&mut app, &dir);
    let now = an_hour_from_now();
    app.scan_task_custody_at(now);
    restart(&mut app, &dir);
    // Build notes a quiet workspace on its tasks by itself.
    for kind in [
        crate::tracker::TaskEventKind::WorkspaceIdle,
        crate::tracker::TaskEventKind::WorkspacePruned,
    ] {
        app.record_quiet_event(&old[3].id, &Actor::Build, kind, serde_json::json!({}))
            .unwrap();
    }
    app.scan_task_custody_at(now + 24 * 60 * MINUTE);
    assert!(notices(&app, &owner, &coordinator).is_empty());
    assert_eq!(app.delivery_queue.drain_candidates().count(), 0);

    // A comment on one of them, then a restart: that task is watched again,
    // and only that one.
    touch(&app, &old[70]);
    restart(&mut app, &dir);
    app.scan_task_custody_at(now + 25 * 60 * MINUTE);
    let sent = notices(&app, &owner, &coordinator);
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert!(sent[0].contains("Old work 70"), "{sent:?}");

    // It repeats on the usual interval.
    app.scan_task_custody_at(now + (25 * 60 + 14) * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 1);
    app.scan_task_custody_at(now + (25 * 60 + 15) * MINUTE);
    assert_eq!(notices(&app, &owner, &coordinator).len(), 2);

    // So is work that starts after the upgrade.
    let key = app.tracker_project_path(&project).unwrap();
    let mut draft = Task::drafted(&key, "New work", Actor::User, &crate::store::now_rfc3339());
    draft.status = "in_progress".into();
    app.store
        .as_ref()
        .unwrap()
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    app.scan_task_custody_at(now + (25 * 60 + 16) * MINUTE);
    let sent = notices(&app, &owner, &coordinator);
    assert_eq!(sent.len(), 3, "{sent:?}");
    assert!(sent[2].contains("New work"), "{sent:?}");
}

#[test]
fn an_old_prerequisite_is_quiet_until_new_work_waits_on_it() {
    use crate::tracker::Assignee;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let key = app.tracker_project_path(&project).unwrap();
    let mut draft = Task::drafted(&key, "Old prerequisite", Actor::User, AT);
    draft.later = true;
    let prerequisite = app
        .store
        .as_ref()
        .unwrap()
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    let waiter = |app: &AppState, title: &str, at: &str| {
        let mut draft = Task::drafted(&key, title, Actor::User, at);
        draft.status = "ready".into();
        draft.assignee = Some(Assignee::Agent {
            agent_id: "builder-test-agent".into(),
        });
        app.store
            .as_ref()
            .unwrap()
            .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&prerequisite.id))
            .unwrap();
    };
    waiter(&app, "Old waiter", AT);
    upgrade(&mut app, &temp.path().join("store"));
    // The pass that moves strays into Later runs at the next boot and writes
    // an event on each; nobody touched them.
    let mut placed = prerequisite.clone();
    let event = placed.triage_into_later(&crate::store::now_rfc3339());
    app.store
        .as_ref()
        .unwrap()
        .save_tracker_task_activity(&placed, &[], &[event])
        .unwrap();
    let now = an_hour_from_now();
    app.scan_task_custody_at(now);
    assert!(notices(&app, &owner, &coordinator).is_empty());

    waiter(&app, "New waiter", &crate::store::now_rfc3339());
    app.scan_task_custody_at(now);
    let sent = notices(&app, &owner, &coordinator);
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert!(sent[0].contains("Old prerequisite"), "{sent:?}");
}

/// The review task carries the notice for both cards, so work on either one
/// counts.
#[test]
fn an_old_approved_review_is_quiet_until_its_work_task_is_picked_up() {
    use super::project_workers::WorkerProject;
    use crate::mcp::BridgeAction;
    use serde_json::json;

    let mut fixture = WorkerProject::new();
    let (workspace_id, author_owner, author) = fixture.workspace_agent("Author");
    let reviewer = fixture.worker("Reviewer");
    let app = &mut fixture.state;
    let work = task(app, &fixture.project_id, "Reviewed work");
    let review = app
        .agent_action(
            &author_owner,
            &author,
            BridgeAction::TrackerOpenReview {
                params: serde_json::from_value(json!({
                    "workspace_id":workspace_id, "request_id":"baseline-test",
                    "title":"Ready review", "description":"Review", "for_task_id":work.id,
                    "reviewer":{"kind":"agent","agent_id":reviewer}
                }))
                .unwrap(),
            },
        )
        .unwrap();
    decide_custody_review(
        app,
        &fixture.owner,
        &reviewer,
        &review,
        crate::tracker::ReviewVerdict::Approve,
    );
    let dir = fixture._tmp.path().join("store");
    upgrade(app, &dir);
    let now = an_hour_from_now();
    app.scan_task_custody_at(now);
    let before = notices(app, &fixture.owner, &fixture.pin);
    assert!(before.is_empty(), "{before:?}");

    touch(app, &work);
    app.scan_task_custody_at(now);
    let sent = notices(app, &fixture.owner, &fixture.pin);
    assert_eq!(sent.len(), 2, "{sent:?}");
    for heading in [
        "In progress task #1 has no assigned agent",
        "Approved review #2 is waiting to be merged",
    ] {
        assert!(
            sent.iter().any(|body| body.starts_with(heading)),
            "{sent:?}"
        );
    }
}
