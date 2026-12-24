//! Behavioral parity with canonical history, not persisted projection booleans.
//! Sources: tracker/summary.rs unread_since_mark/after/attention_bookkeeping;
//! app/tracker/inbox.rs watched_task_observation_row/task_is_done_until_next;
//! spa/src/core/trackerAttentionModel.js hasUnreadAsk/reasonsOf/unreadAsks.
use super::*;
use crate::store::TaskQueryFilter;
use crate::tracker::summary::{after, attention_bookkeeping, entry_id, unread_since_mark};
use crate::tracker::{Assignee, TaskEvent, TaskEventKind, TaskState, TimelineEntry};
use serde_json::json;

fn assert_attention(store: &Store, id: &str, expected: (bool, bool), why: &str) {
    let task = store.load_tracker_task(id).unwrap().unwrap();
    let timeline = store.load_tracker_timeline(id).unwrap();
    let blocked = store
        .waiting_on_summary(&task.project_path, id)
        .unwrap()
        .blocked;
    let (comments, asks) = counts_after_read(&task, &timeline);
    let pending = timeline
        .iter()
        .any(|entry| matches!(entry, TimelineEntry::Comment(comment) if comment.ask_pending));
    let unfinished = !task.is_finished();
    let author_turn = store
        .load_review_summary(id)
        .unwrap()
        .is_some_and(|review| {
            matches!(
                review.status,
                crate::reviews::model::PullRequestStatus::ChangesRequested
                    | crate::reviews::model::PullRequestStatus::Approved
            )
        });
    let user = task.assignee == Some(Assignee::User) && !blocked && !author_turn;
    let unread = unread_since_mark(&task, &timeline);
    let meaningful: Vec<_> = timeline
        .iter()
        .filter(|entry| !attention_bookkeeping(entry))
        .collect();
    let cleared = task.dismissed_through.is_some()
        && !meaningful
            .iter()
            .any(|entry| after(task.dismissed_through.as_deref(), entry_id(entry)));
    let inbox = task.watched && !meaningful.is_empty() && !cleared && unread > 0;
    let canonical = (
        unfinished && (pending || user || (task.watched && asks > 0)),
        unfinished && (task.status == "in_review" || user || (inbox && comments > 0)),
    );
    assert_eq!(canonical, expected, "canonical source: {why}");
    for (rule, want) in [("asked", canonical.0), ("legacy", canonical.1)] {
        let actual = store
            .task_query_matches(
                id,
                &TaskQueryFilter {
                    attention_rule: Some(rule.into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(actual, want, "{rule}: {why}");
    }
}
fn counts_after_read(task: &Task, timeline: &[TimelineEntry]) -> (usize, usize) {
    let mut comments = 0;
    let mut asks = 0;
    for entry in timeline
        .iter()
        .filter(|entry| after(task.read_through.as_deref(), entry_id(entry)))
    {
        let new_mention = after(task.ask_attention_after.as_deref(), entry_id(entry));
        match entry {
            TimelineEntry::Comment(comment) if matches!(comment.author, Actor::Agent { .. }) => {
                comments += 1;
                asks += usize::from(new_mention && !comment.mentions_user && comment.notifies_user);
            }
            TimelineEntry::Comment(comment)
                if matches!(comment.author, Actor::Build) && comment.review_notice.is_some() =>
            {
                asks += usize::from(new_mention && comment.mentions_user);
            }
            TimelineEntry::Event(event)
                if event.kind == TaskEventKind::Created
                    && matches!(event.actor, Actor::Agent { .. }) =>
            {
                asks += usize::from(new_mention && event.mentions_user)
            }
            _ => {}
        }
    }
    (comments, asks)
}
fn event(task: &Task, n: usize, kind: TaskEventKind, payload: serde_json::Value) -> TaskEvent {
    let mut event = TaskEvent::new(
        &task.id,
        Actor::Agent {
            agent_id: "agent-one".into(),
        },
        kind,
        payload,
        support::NOW,
    );
    event.id = format!("te-{n:026}");
    event
}
fn comment(task: &Task, n: usize, mentions: bool, notifies: bool) -> crate::tracker::TaskComment {
    let mut note = said(task, &format!("tc-{n:026}"), support::NOW);
    note.mentions_user = mentions;
    note.notifies_user = notifies;
    note
}

#[test]
fn attention_distinguishes_agent_traffic_requests_read_and_watch_floors() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut draft = Task::drafted("/attention", "attention", Actor::User, support::NOW);
    draft.watched = true;
    let mut task = store.create_tracker_task(draft, &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (false, false),
        "empty history has no inbox",
    );
    let mut own_note = comment(&task, 5, true, true);
    own_note.author = Actor::User;
    store
        .save_tracker_task_activity(&task, &[own_note], &[])
        .unwrap();
    assert_attention(
        &store,
        &task.id,
        (false, false),
        "user mentions are not requests from an agent",
    );
    store
        .save_tracker_task_activity(&task, &[comment(&task, 10, false, false)], &[])
        .unwrap();
    assert_attention(
        &store,
        &task.id,
        (false, true),
        "ordinary agent comment only legacy",
    );
    store
        .save_tracker_task_activity(&task, &[comment(&task, 20, true, false)], &[])
        .unwrap();
    assert_attention(&store, &task.id, (true, true), "explicit mention asks");
    task.watch_started_after = Some(format!("te-{:026}", 30));
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, false),
        "watch floor clears unread but does not advance read floor",
    );
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    task.read_through = Some(format!("tc-{:026}", 20));
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, false),
        "read floor leaves explicit asks pending",
    );
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    let mut reply = comment(&task, 35, false, false);
    reply.author = Actor::User;
    store
        .save_tracker_task_activity(&task, &[reply, comment(&task, 40, false, true)], &[])
        .unwrap();
    assert_attention(&store, &task.id, (true, true), "notification also asks");
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    task.watched = false;
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, false),
        "unwatching keeps an open ask",
    );
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    task.watched = true;
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, true),
        "watch restores existing request above both floors",
    );
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    task.read_through = Some(format!("tc-{:026}", 40));
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    let mut created = event(&task, 50, TaskEventKind::Created, json!({}));
    created.mentions_user = true;
    store
        .save_tracker_task_activity(&task, &[], &[created])
        .unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, false),
        "agent creation request needs no unread agent comment",
    );
}

#[test]
fn dismissal_ignores_bookkeeping_until_meaningful_workspace_activity() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut draft = Task::drafted("/attention", "dismissal", Actor::User, support::NOW);
    draft.watched = true;
    let mut task = store.create_tracker_task(draft, &[]).unwrap();
    store
        .save_tracker_task_activity(&task, &[comment(&task, 10, true, false)], &[])
        .unwrap();
    task.dismissed_through = Some(format!("tc-{:026}", 10));
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, false),
        "dismissal suppresses legacy only",
    );
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    for (n, kind, payload) in [
        (20, TaskEventKind::Blocked, json!({})),
        (21, TaskEventKind::Dispatched, json!({})),
        (
            22,
            TaskEventKind::Linked,
            json!({"waiting_on":"task-other"}),
        ),
        (23, TaskEventKind::Tracked, json!({"by":"assignment"})),
    ] {
        store
            .save_tracker_task_activity(&task, &[], &[event(&task, n, kind, payload)])
            .unwrap();
        assert_attention(
            &store,
            &task.id,
            (true, false),
            "bookkeeping cannot clear dismissal",
        );
    }
    store
        .save_tracker_task_activity(
            &task,
            &[],
            &[event(&task, 30, TaskEventKind::WorkspaceIdle, json!({}))],
        )
        .unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, true),
        "workspace bookkeeping remains meaningful to inbox despite session exclusion",
    );
    task.dismissed_through = Some(format!("te-{:026}", 30));
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, false),
        "new dismissal also clears workspace activity",
    );
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    store
        .save_tracker_task_activity(
            &task,
            &[],
            &[event(
                &task,
                31,
                TaskEventKind::Linked,
                json!({"workspace_id":"workspace-1"}),
            )],
        )
        .unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, true),
        "workspace links are meaningful unlike waiting-on links",
    );
}

#[test]
fn user_blocking_review_and_finished_reasons_match_source() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let blocker = store
        .create_tracker_task(
            Task::drafted("/attention", "blocker", Actor::User, support::NOW),
            &[],
        )
        .unwrap();
    let mut draft = Task::drafted("/attention", "user", Actor::User, support::NOW);
    draft.assignee = Some(Assignee::User);
    let mut task = store.create_tracker_task(draft, &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, true),
        "unwatched user assignment independently qualifies",
    );
    store
        .edit_waiting_on(
            "/attention",
            &task.id,
            std::slice::from_ref(&blocker.id),
            &[],
            &Actor::User,
            support::NOW,
        )
        .unwrap();
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    assert_attention(
        &store,
        &task.id,
        (false, false),
        "blocked user assignment has no user-ready reason",
    );
    store
        .edit_waiting_on(
            "/attention",
            &task.id,
            &[],
            std::slice::from_ref(&blocker.id),
            &Actor::User,
            support::NOW,
        )
        .unwrap();
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, true),
        "dependency removal restores user-ready reason",
    );
    task.assignee = None;
    task.status = "in_review".into();
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (false, true),
        "legacy review reason is independent of user assignment",
    );
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    task.status = "done".into();
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (false, false),
        "done excludes all reasons",
    );
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    task.status = "in_review".into();
    task.state = TaskState::Closed;
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (false, false),
        "closed excludes review and assignment reasons",
    );
}

#[test]
fn imported_unknown_event_notify_flag_does_not_create_a_canonical_ask() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut draft = Task::drafted("/attention", "legacy event", Actor::User, support::NOW);
    draft.watched = true;
    let task = store.create_tracker_task(draft, &[]).unwrap();
    let created = event(&task, 10, TaskEventKind::Created, json!({}));
    store
        .save_tracker_task_activity(&task, &[], std::slice::from_ref(&created))
        .unwrap();
    // Explicit legacy import fixture: TaskEvent has no notifies_user field.
    // Unknown JSON extensions are ignored by canonical typed timeline reads;
    // the repair producer must retain that same semantic behavior.
    store.connection().execute("UPDATE tracker_events SET record=json_set(record,'$.notifies_user',json('true')) WHERE id=?1",[&created.id]).unwrap();
    store
        .repair_task_summaries(std::slice::from_ref(&task.id))
        .unwrap();
    assert_attention(
        &store,
        &task.id,
        (false, false),
        "unknown legacy event extensions are not canonical asks",
    );
}

#[test]
fn old_event_ask_projection_rebuilds_all_derived_layers_without_editing_canonical_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let (task_id, event_id, canonical_task, canonical_event, basis) = {
        let store = Store::new_with_secret_config(dir.path(), &serde_json::json!({})).unwrap();
        let mut draft = Task::drafted("/attention", "pre-fix event", Actor::User, support::NOW);
        draft.watched = true;
        let task = store.create_tracker_task(draft, &[]).unwrap();
        let created = event(&task, 10, TaskEventKind::Created, json!({}));
        store
            .save_tracker_task_activity(&task, &[], std::slice::from_ref(&created))
            .unwrap();
        let basis = store.task_query_basis().unwrap();
        let conn = store.connection();
        // Explicit imported extension ignored by canonical TaskEvent decoding.
        // Only derived layers below emulate the previous faulty producer.
        conn.execute("UPDATE tracker_events SET record=json_set(record,'$.notifies_user',json('true')) WHERE id=?1",[&created.id]).unwrap();
        conn.execute(
            "UPDATE tracker_task_summary_facts SET mentions=1 WHERE task_id=?1 AND id=?2",
            rusqlite::params![task.id, created.id],
        )
        .unwrap();
        conn.execute(
            "UPDATE tracker_task_summary_context SET unread_mentions=1 WHERE task_id=?1",
            [&task.id],
        )
        .unwrap();
        conn.execute("UPDATE tracker_task_summaries SET record=json_set(record,'$.unread_mentions',1) WHERE task_id=?1",[&task.id]).unwrap();
        conn.execute(
            "UPDATE tracker_task_query_facts SET attention_asked=1 WHERE task_id=?1",
            [&task.id],
        )
        .unwrap();
        conn.execute(
            "UPDATE meta SET value='pre-fix-event-mentions' WHERE key='task_summary_v1_definition'",
            [],
        )
        .unwrap();
        conn.execute("UPDATE meta SET value='pre-fix-event-mentions:' || (SELECT schema_version FROM pragma_schema_version) WHERE key='task_summary_v1_ready'",[]).unwrap();
        let canonical_task: String = conn
            .query_row(
                "SELECT record FROM tracker_tasks WHERE id=?1",
                [&task.id],
                |r| r.get(0),
            )
            .unwrap();
        let canonical_event: String = conn
            .query_row(
                "SELECT record FROM tracker_events WHERE id=?1",
                [&created.id],
                |r| r.get(0),
            )
            .unwrap();
        (task.id, created.id, canonical_task, canonical_event, basis)
    };
    let store = Store::new_with_secret_config(dir.path(), &serde_json::json!({})).unwrap();
    assert_attention(
        &store,
        &task_id,
        (false, false),
        "old producer derived rows must converge after fingerprint invalidation",
    );
    assert_ne!(
        store.task_query_basis().unwrap(),
        basis,
        "rebuilt facts advance the persisted projection generation"
    );
    let conn = store.connection();
    let layers:(i64,i64,i64,bool)=conn.query_row("SELECT f.mentions,c.unread_mentions,json_extract(s.record,'$.unread_mentions'),q.attention_asked FROM tracker_task_summary_facts f JOIN tracker_task_summary_context c USING(task_id) JOIN tracker_task_summaries s USING(task_id) JOIN tracker_task_query_facts q USING(task_id) WHERE f.task_id=?1 AND f.id=?2",rusqlite::params![task_id,event_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap();
    assert_eq!(layers, (0, 0, 0, false));
    let after_task: String = conn
        .query_row(
            "SELECT record FROM tracker_tasks WHERE id=?1",
            [&task_id],
            |r| r.get(0),
        )
        .unwrap();
    let after_event: String = conn
        .query_row(
            "SELECT record FROM tracker_events WHERE id=?1",
            [&event_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(after_task, canonical_task);
    assert_eq!(after_event, canonical_event);
}

#[test]
fn service_mentions_count_for_user_attention_without_claiming_agent_traffic() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut task = Task::drafted("/attention", "service reminder", Actor::User, support::NOW);
    task.watched = true;
    let task = store.create_tracker_task(task, &[]).unwrap();
    let mut note = comment(&task, 42, true, false);
    note.author = Actor::Build;
    note.review_notice = Some(crate::tracker::ReviewNoticeKind::VerdictUndelivered);
    store
        .save_tracker_task_activity(&task, &[note], &[])
        .unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, false),
        "Build service explicitly mentions user",
    );
    assert_matches_history(&store, &task.id);
    drop(store);
    let store = Store::new(dir.path()).unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, false),
        "service mention survives projection reopen",
    );
}

#[test]
fn ordinary_build_mentions_do_not_acquire_review_service_attention() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut task = Task::drafted(
        "/attention",
        "ordinary service notice",
        Actor::User,
        support::NOW,
    );
    task.watched = true;
    let task = store.create_tracker_task(task, &[]).unwrap();
    let mut note = comment(&task, 42, true, false);
    note.author = Actor::Build;
    store
        .save_tracker_task_activity(&task, &[note], &[])
        .unwrap();
    assert_attention(
        &store,
        &task.id,
        (false, false),
        "ordinary Build mention has no review marker",
    );
    assert_matches_history(&store, &task.id);
}

#[test]
fn marked_review_service_mention_stays_in_history_without_reopening_attention() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut task = Task::drafted("/attention", "Rejected review", Actor::User, support::NOW);
    task.status = "done".into();
    task.watched = true;
    let mut task = store.create_tracker_task(task, &[]).unwrap();
    let mut note = comment(&task, 42, true, false);
    note.author = Actor::Build;
    note.review_notice = Some(crate::tracker::ReviewNoticeKind::VerdictUndelivered);
    store
        .save_tracker_task_activity(&task, &[note.clone()], &[])
        .unwrap();
    assert_attention(
        &store,
        &task.id,
        (false, false),
        "undelivered rejection remains historical on Done",
    );
    assert_matches_history(&store, &task.id);
    task.set_status("ready", support::NOW);
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (false, false),
        "reopening does not surface the old service message",
    );
}

#[test]
fn previous_projection_shape_rebuilds_marked_service_mentions_before_reads() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new_with_secret_config(dir.path(), &serde_json::json!({})).unwrap();
    let mut task = Task::drafted(
        "/attention",
        "Unread review notice",
        Actor::User,
        support::NOW,
    );
    task.status = "done".into();
    task.watched = true;
    let task = store.create_tracker_task(task, &[]).unwrap();
    let mut note = comment(&task, 42, true, false);
    note.author = Actor::Build;
    note.review_notice = Some(crate::tracker::ReviewNoticeKind::VerdictUndelivered);
    store
        .save_tracker_task_activity(&task, &[note], &[])
        .unwrap();
    store.connection().execute_batch("ALTER TABLE tracker_task_summary_facts DROP COLUMN service_mention; ALTER TABLE tracker_task_summary_context DROP COLUMN unread_service_mentions; UPDATE meta SET value='20' WHERE key='schema_version';").unwrap();
    drop(store);
    let store = Store::new_with_secret_config(dir.path(), &serde_json::json!({})).unwrap();
    assert_attention(
        &store,
        &task.id,
        (false, false),
        "legacy projection rebuilt with terminal attention suppressed",
    );
    assert_matches_history(&store, &task.id);
}

#[test]
fn undelivered_revision_notice_counts_as_explicit_service_attention() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut task = Task::drafted(
        "/attention",
        "revision could not be delivered",
        Actor::User,
        support::NOW,
    );
    task.watched = true;
    let task = store.create_tracker_task(task, &[]).unwrap();
    let mut note = comment(&task, 42, true, false);
    note.author = Actor::Build;
    note.review_notice = Some(crate::tracker::ReviewNoticeKind::RevisionUndelivered);
    store
        .save_tracker_task_activity(&task, &[note], &[])
        .unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, false),
        "marked failed revision asks the user",
    );
    assert_matches_history(&store, &task.id);
}

#[test]
fn an_agents_ask_survives_reading_and_a_later_user_comment_until_it_is_dismissed() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut draft = Task::drafted("/attention", "question", Actor::User, support::NOW);
    draft.watched = true;
    let mut task = store.create_tracker_task(draft, &[]).unwrap();
    let ask = comment(&task, 10, true, false);
    store
        .save_tracker_task_activity(&task, std::slice::from_ref(&ask), &[])
        .unwrap();

    task.read_through = Some(ask.id.clone());
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, false),
        "reading leaves the ask open",
    );
    let saved = store.load_tracker_comment(&ask.id).unwrap().unwrap();
    assert_eq!(json!(saved)["ask_pending"], true);

    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    let mut reply = comment(&task, 20, false, false);
    reply.author = Actor::User;
    store
        .save_tracker_task_activity(&task, &[reply], &[])
        .unwrap();
    assert_attention(
        &store,
        &task.id,
        (true, false),
        "a later user comment leaves it open: only an answer or a dismissal ends it",
    );
    store
        .dismiss_task_ask("/attention", &task.id, &ask.id, support::NOW)
        .unwrap()
        .expect("it was open");
    assert_attention(&store, &task.id, (false, false), "dismissed");
    let saved = store.load_tracker_comment(&ask.id).unwrap().unwrap();
    assert!(json!(saved).get("ask_pending").is_none());
}

#[test]
fn task_ask_migration_keeps_only_unread_unanswered_mentions() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let make = |title, watched, status: &str, state| {
        let mut draft = Task::drafted("/attention", title, Actor::User, support::NOW);
        draft.watched = watched;
        draft.status = status.into();
        draft.state = state;
        store.create_tracker_task(draft, &[]).unwrap()
    };
    let mut read = make("read", true, "in_progress", TaskState::Open);
    let pending = make("pending", true, "in_progress", TaskState::Open);
    let answered = make("answered", true, "in_progress", TaskState::Open);
    let done = make("done", true, "done", TaskState::Open);
    let unwatched = make("unwatched", false, "in_progress", TaskState::Open);
    let closed = make("closed", true, "in_progress", TaskState::Closed);
    let mut reply = comment(&answered, 40, false, false);
    reply.author = Actor::User;
    let asks = [
        (&read, comment(&read, 10, true, false)),
        (&pending, comment(&pending, 20, true, false)),
        (&answered, comment(&answered, 30, true, false)),
        (&done, comment(&done, 50, true, false)),
        (&unwatched, comment(&unwatched, 60, true, false)),
        (&closed, comment(&closed, 70, true, false)),
    ];
    for (task, ask) in &asks {
        if task.is_finished() {
            store.connection().execute(
                "INSERT INTO tracker_comments (id,task_id,created_at,record) VALUES (?1,?2,?3,?4)",
                rusqlite::params![ask.id, task.id, ask.created_at, json!(ask).to_string()],
            ).unwrap();
        } else {
            store
                .save_tracker_task_activity(task, std::slice::from_ref(ask), &[])
                .unwrap();
        }
    }
    let ask_ids = asks.map(|(_, ask)| ask.id);
    read.read_through = Some(ask_ids[0].clone());
    store.save_tracker_task_activity(&read, &[], &[]).unwrap();
    store
        .save_tracker_task_activity(&answered, &[reply], &[])
        .unwrap();
    // Recreate old history and force the projection rebuild an upgrade runs.
    store
        .connection()
        .execute_batch(
            "UPDATE tracker_comments SET record=json_remove(record,'$.ask_pending');
         DELETE FROM tracker_ask_resolutions;
         DELETE FROM meta WHERE key IN ('task_asks_backfill','alerts_backfill');
         DELETE FROM alerts; DELETE FROM alert_watches; DELETE FROM alert_notices;
         UPDATE meta SET value='pre-sticky-asks' WHERE key IN ('task_summary_v1_ready','task_summary_v1_definition');",
        )
        .unwrap();
    drop(store);

    let store = Store::new(dir.path()).unwrap();
    for (task, id, expected) in [
        (&read, &ask_ids[0], false),
        (&pending, &ask_ids[1], true),
        (&answered, &ask_ids[2], false),
        (&done, &ask_ids[3], false),
        (&unwatched, &ask_ids[4], false),
        (&closed, &ask_ids[5], false),
    ] {
        let saved = store.load_tracker_comment(id).unwrap().unwrap();
        assert_eq!(saved.ask_pending, expected, "{}", task.title);
        assert_eq!(
            store
                .task_query_matches(
                    &task.id,
                    &TaskQueryFilter {
                        attention_rule: Some("asked".into()),
                        ..Default::default()
                    }
                )
                .unwrap(),
            expected,
            "{}",
            task.title
        );
    }
    for (task, number) in [(&done, 80), (&unwatched, 90), (&closed, 100)] {
        let ask = comment(task, number, true, false);
        let saved = store.save_tracker_task_activity(task, std::slice::from_ref(&ask), &[]);
        if task.is_finished() {
            assert!(matches!(
                saved,
                Err(crate::store::StoreError::TaskTerminal(_))
            ));
            assert!(store.load_tracker_comment(&ask.id).unwrap().is_none());
        } else {
            saved.unwrap();
            assert!(
                store
                    .load_tracker_comment(&ask.id)
                    .unwrap()
                    .unwrap()
                    .ask_pending
            );
        }
    }
    store
        .dismiss_task_ask(
            &pending.project_path,
            &pending.id,
            &ask_ids[1],
            support::NOW,
        )
        .unwrap();
    drop(store);
    let reopened = Store::new(dir.path()).unwrap();
    assert!(
        !reopened
            .load_tracker_comment(&ask_ids[1])
            .unwrap()
            .unwrap()
            .ask_pending
    );
}
