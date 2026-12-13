use super::{project_agent::project_agent, tracker::tracked};
use crate::app::AppState;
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
                    .starts_with(crate::templates::CUSTODY_MESSAGE_PREFIX) =>
            {
                assert!(message.from_build);
                assert!(message.from_task.is_none() && message.from_agent.is_none());
                assert!(!message.is_reviewer_message());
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
    prerequisite.status = "backlog".into();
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
            notify_user: None,
            mention_user: Some(true),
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
                notify_user: None,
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

    let opinion = app
        .agent_action(
            &fixture.owner,
            &reviewer,
            BridgeAction::TrackerReviewCommentTask {
                task_id: id.into(),
                body: "Approved".into(),
                refs: Vec::new(),
                track: None,
                attachments: Vec::new(),
                notify_user: None,
                mention_user: None,
                anchor: None,
                reply_to: None,
                opinion: Some(crate::tracker::ReviewOpinion {
                    snapshot_id: review["review"]["snapshots"][0]["id"]
                        .as_str()
                        .unwrap()
                        .into(),
                    verdict: crate::tracker::ReviewVerdict::Approve,
                }),
            },
        )
        .unwrap();
    assert!(opinion["error"].is_null(), "{opinion}");
    let now = crate::agent::now_ms() as i64;
    app.scan_task_custody_at(now);
    let messages = notices(app, &lead_owner, &lead);
    assert_eq!(messages.len(), 1, "{messages:?}");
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
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn custody_starts_without_clients_and_wakes_on_committed_entry() {
    use super::runtime::frame_locks::{gated_tab, GatedHarness};
    use super::{TabKey, TabRole};
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let root = AppState::canonical_root(&app.runs[&owner].worktree.path);
    let choice = app
        .entity_agents(&owner)
        .unwrap()
        .by_id(&coordinator)
        .unwrap()
        .choice
        .clone();
    let key = TabKey::agent(&root, &coordinator);
    let mut tab = gated_tab(
        &root,
        TabRole::Agent {
            owner: owner.clone(),
            agent_id: coordinator.clone(),
            provider: choice.provider,
        },
        GatedHarness::new(),
    );
    tab.session_instance =
        app.record_agent_session_start(&owner, &coordinator, &root, &choice, "test");
    app.session_registry.test_insert_tab(key.clone(), tab);
    app.delivery_queue
        .set_notice_settle_window_for_test(Duration::ZERO);
    task(&app, &project, "Already active");
    let state = app.shared();
    let service = AppState::spawn_task_custody_service(state.clone())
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
    state: &std::sync::Arc<std::sync::Mutex<AppState>>,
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

    work.assignee = Some(crate::tracker::Assignee::Agent {
        agent_id: "retired-test-agent".into(),
    });
    store.save_tracker_task_activity(&work, &[], &[]).unwrap();
    app.scan_task_custody_at(now);
    let messages = notices(&app, &owner, &coordinator);
    assert_eq!(messages.len(), 1, "{messages:?}");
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
