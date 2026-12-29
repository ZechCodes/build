//! Interleaving tests for scoped tracker operations.

mod assignment;
mod creation_probe;
mod edits;
mod linked;
mod notices;
mod off_lock_moves;
mod off_lock_source_edits;
mod placement;
mod publication;
mod service_probe;
mod unlink;

use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
use crate::store::Store;
use crate::tracker::{Task, TaskComment};
use serde_json::json;

pub(super) fn add_pending_ask(store: &Store, task: &Task) -> String {
    let comment: TaskComment = serde_json::from_value(json!({
        "id": crate::tracker::new_comment_id(),
        "task_id": task.id,
        "author": {"kind": "agent", "agent_id": "asking-agent"},
        "body": "Is the task ready?",
        "mentions_user": true,
        "created_at": crate::store::now_rfc3339()
    }))
    .unwrap();
    store
        .save_tracker_task_activity(task, std::slice::from_ref(&comment), &[])
        .unwrap();
    assert!(ask_pending(store, &comment.id));
    comment.id
}

pub(super) fn ask_pending(store: &Store, comment: &str) -> bool {
    store
        .load_tracker_comment(comment)
        .unwrap()
        .unwrap()
        .ask_pending
}

#[test]
#[should_panic(expected = "missing exclusive owner scope for Agent")]
fn task_authority_checks_the_agent_key_even_when_the_marker_is_absent() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, app, _) = super::tracker::tracked(home.path());
    let state = app.shared();
    let clock = state.lock().unwrap().frame_clock.clone();
    let wrong = OwnerChain {
        agent: Some("unrelated-agent".into()),
        ..OwnerChain::default()
    };
    let scope = ScopeSet::builder()
        .exclusive(&wrong, ScopeLevel::Agent)
        .build();
    let grant = state
        .scopes()
        .reserve("test.task_authority", scope, None)
        .unwrap();
    let timer = clock.frame("test.task_authority");
    let app = timer.lock_reserved(&state, grant);
    let _ = app.task_failure_operation("expected-agent");
}

#[test]
fn dismissing_an_ask_does_not_publish_its_dependency_peer() {
    use crate::tracker::Actor;

    const AT: &str = "2026-01-01T00:00:00Z";
    let home = tempfile::tempdir().unwrap();
    let (_repo, app, project) = super::tracker::tracked(home.path());
    let key = app.tracker_project_path(&project).unwrap();
    let store = app.tracker_store().unwrap();
    let mut draft = Task::drafted(&key, "Watched blocker", Actor::User, AT);
    draft.watched = true;
    let blocker = store.create_tracker_task(draft, &[]).unwrap();
    let task = store
        .create_tracker_task_waiting_on(
            Task::drafted(&key, "Task with ask", Actor::User, AT),
            &[],
            std::slice::from_ref(&blocker.id),
        )
        .unwrap();
    let comment = add_pending_ask(store, &task);

    let publication = store
        .dismiss_task_ask(
            &task.project_path,
            &task.id,
            &comment,
            &crate::store::now_rfc3339(),
        )
        .unwrap()
        .unwrap();

    assert_eq!(publication.current.task.id, task.id);
    assert!(publication.current.ask_resolution.is_some());
    assert!(publication.related.is_empty());
    assert!(!ask_pending(store, &comment));
}

#[test]
fn dismiss_ask_grants_the_published_task_scope_and_falls_back_on_cold_start() {
    use super::{tracker, AppState};
    use crate::app::scopes::{ScopeKey, ScopeMode};

    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let task = tracker::filed(&mut app, &project, "Task with a question");
    let id = task["id"].as_str().unwrap();
    let params = json!({
        "task_id": id.replacen("task-", "issue-", 1),
        "comment_id": crate::tracker::new_comment_id()
    });
    let clock = app.frame_clock.clone();
    let state = app.shared();
    let timer = clock.frame("tasks.dismiss_ask");

    let cold = crate::app::rpc::route_guard(&state, &timer, "tasks.dismiss_ask", &params).unwrap();
    assert!(cold
        .reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive));
    drop(cold);

    let _handler = AppState::handler(state.clone());
    let warm = crate::app::rpc::route_guard(&state, &timer, "tasks.dismiss_ask", &params).unwrap();
    let grant = warm.reservation();
    assert!(grant.covers(&ScopeKey::Task(id.into()), ScopeMode::Exclusive));
    assert!(!grant.covers(&ScopeKey::Device, ScopeMode::Exclusive));
    assert!(grant.covers(&ScopeKey::Project(project), ScopeMode::Shared));
    drop(warm);

    state.lock().unwrap().mark_device_lifecycle_dirty().unwrap();
    let dirty = crate::app::rpc::route_guard(&state, &timer, "tasks.dismiss_ask", &params).unwrap();
    assert!(dirty
        .reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive));
}

#[test]
fn ask_dismissals_serialize_one_task_and_allow_another_task_to_commit() {
    use super::{req, tracker, FrameHandler, SessionSender};
    use crate::test_support::off_lock::OffLockGate;
    use crate::timing::install_test_lock_witness;
    use std::sync::mpsc;
    use std::time::Duration;

    fn dismiss(handler: &FrameHandler, task: &str, comment: &str) -> serde_json::Value {
        handler.call(
            SessionSender::detached("dismiss-ask"),
            req(
                "tasks.dismiss_ask",
                json!({"task_id": task, "comment_id": comment}),
            ),
        )
    }

    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let store = app.tracker_store().unwrap().clone();
    let first = tracker::filed(&mut app, &project, "Two questions");
    let second = tracker::filed(&mut app, &project, "Independent question");
    let row = |task: serde_json::Value| {
        store
            .load_tracker_task(task["id"].as_str().unwrap())
            .unwrap()
            .unwrap()
    };
    let first = row(first);
    let second = row(second);
    let asked_first = add_pending_ask(&store, &first);
    // Adding the first comment advanced this task's row version.
    let same_row = store.load_tracker_task(&first.id).unwrap().unwrap();
    let asked_again = add_pending_ask(&store, &same_row);
    let asked_elsewhere = add_pending_ask(&store, &second);

    let handler = scoped_tracker_handler(&app.shared());
    let (gate, parked) = OffLockGate::new();
    let initial = std::thread::spawn({
        let (handler, task, ask) = (handler.clone(), first.id.clone(), asked_first.clone());
        move || {
            Store::pause_next_dismiss_ask_for_test(gate);
            dismiss(&handler, &task, &ask)
        }
    });
    parked.wait_for_arrival();

    let (same_signal, same_wait) = mpsc::channel();
    let matching = std::thread::spawn({
        let (handler, ask) = (handler.clone(), asked_again.clone());
        move || {
            install_test_lock_witness(same_signal);
            dismiss(&handler, &first.id, &ask)
        }
    });
    let matching_waited = same_wait.recv_timeout(Duration::from_secs(5)).is_ok();

    let (other_signal, other_wait) = mpsc::channel();
    let (reply, received) = mpsc::channel();
    let independent = std::thread::spawn({
        let ask = asked_elsewhere.clone();
        move || {
            install_test_lock_witness(other_signal);
            reply.send(dismiss(&handler, &second.id, &ask)).unwrap();
        }
    });
    let timeout = Duration::from_secs(5);
    let progress = received.recv_timeout(timeout);
    let other_waited = other_wait.recv_timeout(timeout);
    let matching_pending = ask_pending(&store, &asked_first) && ask_pending(&store, &asked_again);
    let independent_committed = !ask_pending(&store, &asked_elsewhere);

    parked.release();
    let first_reply = initial.join().unwrap();
    let same_reply = matching.join().unwrap();
    independent.join().unwrap();

    assert!(matching_waited && matching_pending);
    assert!(independent_committed, "{progress:?}");
    assert!(matches!(
        other_waited,
        Err(mpsc::RecvTimeoutError::Disconnected)
    ));
    assert_eq!(progress.unwrap()["ok"], true);
    assert_eq!(first_reply["ok"], true, "{first_reply}");
    assert_eq!(same_reply["ok"], true, "{same_reply}");
    assert!(!ask_pending(&store, &asked_first));
    assert!(!ask_pending(&store, &asked_again));
}

#[test]
fn board_move_with_a_dependency_commits_during_an_independent_ask_save() {
    move_while_ask_is_parked(false, false);
}

#[test]
fn board_move_waits_for_its_dependency_neighbors_ask_save() {
    move_while_ask_is_parked(true, false);
}

/// The #73 probe order with the real worker: its sweep comes after the parked
/// ask and before the move, so a Device request from it would queue between.
#[test]
fn board_move_commits_while_the_creation_worker_sweeps_behind_an_ask_save() {
    move_while_ask_is_parked(false, true);
}

#[test]
fn board_move_still_waits_for_its_neighbors_ask_save_with_the_creation_worker() {
    move_while_ask_is_parked(true, true);
}

/// Start the real worker and let its first sweep finish before anything parks.
/// The creation worker's wakeup, and a signal per sweep that queued or finished.
type CreationWorker = (
    std::sync::mpsc::SyncSender<()>,
    std::sync::mpsc::Receiver<()>,
);

fn start_creation_worker(state: &std::sync::Arc<crate::app::AppMutex>) -> CreationWorker {
    let (signal, swept) = std::sync::mpsc::channel();
    state.lock().unwrap().creation_sweep_witness = Some(signal);
    crate::app::creation::start(state).unwrap();
    swept
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("the first creation sweep finishes");
    // Taken now: once the ask parks, a legacy lock here would queue too.
    let wakeup = state.lock().unwrap().creation_wakeup.clone().unwrap();
    (wakeup, swept)
}

/// Wake the worker and wait until its sweep either finished or queued.
fn sweep_behind_parked_ask((wakeup, witness): &CreationWorker) {
    wakeup.try_send(()).unwrap();
    witness
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("the creation sweep finishes or queues");
}

fn move_while_ask_is_parked(hold_dependent: bool, creation_sweep: bool) {
    use super::{req, tracker, SessionSender};
    use crate::test_support::off_lock::OffLockGate;
    use crate::timing::install_test_lock_witness;
    use std::sync::mpsc;
    use std::time::Duration;

    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let answer = tracker::filed(&mut app, &project, "Board move");
    let moved = answer["id"].as_str().unwrap().to_owned();
    let dependent = app.handle(req(
        "tasks.create",
        json!({
            "project_id": project, "title":"Dependent task", "waiting_on": [moved]
        }),
    ));
    assert_eq!(dependent["ok"], true, "{dependent}");
    assert_eq!(dependent["result"]["task"]["dependencies"]["blocked"], true);
    let dependent_id = dependent["result"]["task"]["id"].as_str().unwrap();
    let ask_task = if hold_dependent {
        dependent_id.to_owned()
    } else {
        tracker::filed(&mut app, &project, "Independent ask")["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let store = app.tracker_store().unwrap().clone();
    let row = store.load_tracker_task(&ask_task).unwrap().unwrap();
    let ask = add_pending_ask(&store, &row);
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    let creation = creation_sweep.then(|| start_creation_worker(&state));

    let (gate, parked) = OffLockGate::new();
    let first = std::thread::spawn({
        let (handler, ask) = (handler.clone(), ask.clone());
        move || {
            Store::pause_next_dismiss_ask_for_test(gate);
            handler.call(
                SessionSender::detached("pause-board-ask"),
                req(
                    "tasks.dismiss_ask",
                    json!({"task_id":ask_task, "comment_id":ask}),
                ),
            )
        }
    });
    parked.wait_for_arrival();
    if let Some(worker) = &creation {
        sweep_behind_parked_ask(worker);
    }
    let (signal, waited) = mpsc::channel();
    let move_worker = std::thread::spawn({
        let moved = moved.clone();
        move || {
            let completion = if hold_dependent {
                install_test_lock_witness(signal);
                None
            } else {
                Some(signal)
            };
            let response = handler.call(
                SessionSender::detached("independent-board-move"),
                req("tasks.update", json!({"task_id":moved, "status":"done"})),
            );
            // An independent move may briefly wait for the app mutex. The
            // channel closes on completion, proving it passed the parked save.
            drop(completion);
            response
        }
    });
    let wait = waited.recv_timeout(Duration::from_secs(5));
    let saved_status = store.load_tracker_task(&moved).unwrap().unwrap().status;
    let blocked = store
        .waiting_on_summary(&row.project_path, dependent_id)
        .unwrap()
        .blocked;
    let still_pending = ask_pending(&store, &ask);
    parked.release();
    let moved_reply = move_worker.join().unwrap();
    let dismissal = first.join().unwrap();

    assert_board_move_before_ask_save(hold_dependent, wait, &saved_status, blocked, still_pending);
    assert_eq!(moved_reply["ok"], true, "{moved_reply}");
    assert_eq!(
        store.load_tracker_task(&moved).unwrap().unwrap().status,
        "done"
    );
    assert_eq!(dismissal["ok"], true, "{dismissal}");
    assert!(
        !store
            .waiting_on_summary(&row.project_path, dependent_id)
            .unwrap()
            .blocked
    );
    assert!(!ask_pending(&store, &ask));
}

fn assert_board_move_before_ask_save(
    hold_dependent: bool,
    wait: Result<(), std::sync::mpsc::RecvTimeoutError>,
    status: &str,
    blocked: bool,
    still_pending: bool,
) {
    assert!(still_pending);
    if hold_dependent {
        assert!(wait.is_ok(), "{wait:?}");
        assert_eq!(status, "backlog");
        assert!(blocked);
    } else {
        assert_eq!(wait, Err(std::sync::mpsc::RecvTimeoutError::Disconnected));
        assert_eq!(status, "done");
        assert!(!blocked);
    }
}

pub(super) fn scoped_tracker_handler(
    state: &std::sync::Arc<crate::app::AppMutex>,
) -> super::FrameHandler {
    let (clock, peers) = {
        let app = state.lock().unwrap();
        assert!(
            app.creation_wakeup.is_none(),
            "the interleaving requires the startup creation worker to stay dormant"
        );
        app.initialize_read_context();
        (app.frame_clock.clone(), app.peers_slot())
    };
    let state = state.clone();
    // Exercise the RPC dispatcher without starting the unrelated creation worker.
    super::FrameHandler::new(clock, move |sender, frame, timer| {
        crate::app::dispatch_frame(&state, &peers, sender, frame, timer)
    })
}

#[test]
fn task_ownership_snapshots_publish_creation_and_deletion() {
    use crate::app::scopes::ScopeKey;
    use crate::tracker::Actor;

    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = super::tracker::tracked(home.path());
    app.initialize_read_context();
    let before = app.read_context.load_full().unwrap();
    let key = app.tracker_project_path(&project).unwrap();
    let store = app.tracker_store().unwrap().clone();
    let mut draft = Task::drafted(
        &key,
        "Watched prerequisite",
        Actor::User,
        "2026-01-01T00:00:00Z",
    );
    draft.watched = true;
    let prerequisite = store.create_tracker_task(draft, &[]).unwrap();
    let created = app.handle(super::req(
        "tasks.create",
        json!({"project_id": project, "title": "Following task", "waiting_on": [prerequisite.id]}),
    ));
    assert_eq!(created["ok"], true, "{created}");
    let id = created["result"]["task"]["id"].as_str().unwrap();
    let visible = app.read_context.load_full().unwrap();

    let independent = store
        .create_tracker_task(
            Task::drafted(
                &key,
                "Independent task",
                Actor::User,
                "2026-01-01T00:00:00Z",
            ),
            &[],
        )
        .unwrap();
    app.note_tasks_changed(&project, &independent.id);
    let after_single = app.read_context.load_full().unwrap();
    let deleted = app.handle(super::req(
        "project.delete",
        json!({"project_id": project, "confirm": true, "tasks": "delete"}),
    ));
    assert_eq!(deleted["ok"], true, "{deleted}");
    let after_delete = app.read_context.load_full().unwrap();

    for id in [id, &prerequisite.id, &independent.id] {
        let task = ScopeKey::Task(id.to_string());
        assert!(before.resolve_scope_owner(Some(&task), None).is_err());
        let owner = after_single.resolve_scope_owner(Some(&task), None).unwrap();
        assert_eq!(owner.project.as_deref(), Some(project.as_str()));
        assert_eq!(owner.task.as_deref(), Some(id));
        assert!(after_delete.resolve_scope_owner(Some(&task), None).is_err());
    }
    assert!(visible
        .resolve_scope_owner(Some(&ScopeKey::Task(id.to_string())), None)
        .is_ok());
    assert!(visible
        .resolve_scope_owner(Some(&ScopeKey::Task(prerequisite.id)), None)
        .is_ok());
    assert!(visible
        .resolve_scope_owner(Some(&ScopeKey::Task(independent.id)), None)
        .is_err());
}
