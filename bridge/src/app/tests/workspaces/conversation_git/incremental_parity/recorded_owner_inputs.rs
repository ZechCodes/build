//! A changed active owner must reach global reads and pushes without its own mark.
use super::*;
use crate::app::snapshot_projection::work_counts::{elapsed_clock, owner_closure};
use crate::orchestrator::ActiveRun;
use crate::run::StageProgress;
use crate::thread::{MessageDeliveryStatus, MessageRole, ThreadItem};
use time::macros::datetime;

mod session;
use session::LiveSession;

const OWNER: &str = "run-00";
const TRIGGER: &str = "run-01";

#[derive(Clone, Copy, Debug)]
enum Publication {
    Owner,
    Periodic,
}

enum Field {
    Run(&'static str),
    Push(&'static str),
}

impl Field {
    fn read(&self, root: &ReadView) -> Value {
        match self {
            Self::Run(pointer) => root.get_owned("board.list", "").unwrap()["runs"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["run_id"] == OWNER)
                .unwrap()
                .pointer(pointer)
                .unwrap_or(&Value::Null)
                .clone(),
            Self::Push(pointer) => root
                .facts
                .state_for_test(OWNER)
                .unwrap()
                .materialize()
                .pointer(pointer)
                .unwrap_or(&Value::Null)
                .clone(),
        }
    }
}

type Edit = fn(&mut AppState, Option<&LiveSession>);

fn owner(app: &mut AppState) -> &mut ActiveRun {
    app.runs.get_mut(OWNER).unwrap()
}

fn branch_clock_resumes(app: &mut AppState) {
    let root = app.entity_agent_snapshot_root(OWNER).unwrap();
    let agent = app.runs[OWNER].agents.sole();
    app.delivery_queue.enqueue(crate::app::PendingAgentTurn {
        operation_id: None,
        root,
        owner: OWNER.into(),
        agent_id: agent.id.clone(),
        conversation_id: agent.conversation_id().into(),
        model_choice: agent.choice.clone(),
        choice_revision: agent.choice_revision,
        interrupt: false,
        say: None,
        phase: "resume",
        wants_catch_up: false,
        survives_refusal: false,
    });
}

fn cases() -> impl IntoIterator<Item = (&'static str, Field, Edit)> {
    use Field::{Push, Run};
    let cases: [(_, _, Edit); 23] = [
        ("attention", Run("/muted"), |app, _| {
            app.board.attention_mut().set_muted(OWNER, true);
        }),
        ("agent-record", Run("/agents/0/name"), |app, _| {
            owner(app).agents.sole_mut().name = Some("new name".into());
        }),
        ("owner-sessions", Push("/last_activity_ms"), |app, _| {
            let mut summary = app.session_summary(OWNER);
            summary.last_activity_ms = Some(summary.last_activity_ms.unwrap() + 1);
            app.session_summaries.insert(OWNER.into(), summary);
        }),
        ("goal", Run("/goal"), |app, _| {
            owner(app).run.goal = "new goal".into();
        }),
        ("summary", Run("/summary"), |app, _| {
            owner(app).last_summary = Some("new summary".into());
        }),
        ("error", Run("/last_error"), |app, _| {
            owner(app).last_error = Some("new error".into());
        }),
        ("model-choice", Run("/model"), |app, _| {
            owner(app).model_choice.model = Some("new-model".into());
        }),
        ("auto-advance", Run("/auto_advance"), |app, _| {
            let run = owner(app);
            run.auto_advance = !run.auto_advance;
        }),
        ("current-stage", Run("/current_stage_id"), |app, _| {
            owner(app).current_stage_id = Some("current-stage".into());
        }),
        ("clock", Run("/updated_at"), |app, _| {
            app.board
                .attention_mut()
                .record_updated(OWNER, LATER_CLOCK.into());
        }),
        (
            "agent-working-since",
            Run("/agents/0/working_time/since"),
            |app, _| {
                owner(app).agents.sole_mut().working_since = Some(LATER_CLOCK.into());
            },
        ),
        (
            "branch-working-since",
            Push("/working_time/since"),
            |app, _| {
                branch_clock_resumes(app);
            },
        ),
        ("list-session", Run("/agents/0/turn_open"), |_, _| {
            // The scripted turn closes between the accepted List and Detail samples.
        }),
        (
            "detail-session",
            Push("/agents/0/surfaces/subagents/0/label"),
            |_, live| {
                live.unwrap().set_label("new surface label");
            },
        ),
        (
            "compaction-override",
            Run("/agents/0/max_context_tokens"),
            |app, _| {
                owner(app).agents.sole_mut().set_compaction_override(Some(
                    crate::compaction::CompactionThreshold::Tokens(123_456),
                ));
            },
        ),
        ("opening-title", Run("/agents/0/title"), |app, _| {
            // Edit the fixture body in place so only the derived title changes.
            let thread = owner(app).agents.sole_thread_mut();
            let Some(ThreadItem::Message(opening)) = thread.items.first_mut() else {
                panic!("fixture has an opening message");
            };
            assert_eq!(opening.role, MessageRole::User);
            opening.body = "new opening title".into();
        }),
        (
            "accepted-history",
            Run("/agents/0/unread_count"),
            |app, _| {
                // This artificial removal stands in for a change to accepted
                // history while every other owner input stays fixed.
                let agent = &app.runs[OWNER].agents.sole().id;
                let delta = SnapshotDelta::new(app.read_view.next_version()).remove_history(agent);
                assert!(app.read_view.publish_delta(delta));
            },
        ),
        ("thread-sequence", Run("/thread/last_sequence"), |app, _| {
            owner(app)
                .agents
                .sole_thread_mut()
                .set_legacy_delivery_status(1, 1, MessageDeliveryStatus::Sent);
        }),
        ("run-stages", Run("/stages/0/id"), |app, _| {
            owner(app)
                .stages
                .push(StageProgress::dispatched("new stage"));
        }),
        (
            "choice-revision",
            Run("/agents/0/choice_revision"),
            |app, _| {
                owner(app).agents.sole_mut().choice_revision += 1;
            },
        ),
        ("watched", Run("/agents/0/watched"), |app, _| {
            owner(app).agents.sole_mut().watched = false;
        }),
        ("inbox_pin", Run("/agents/0/inbox_pinned_at"), |app, _| {
            owner(app).agents.sole_mut().inbox_pinned_at =
                Some("2027-01-01T00:00:00.123456789Z".into());
        }),
        ("snooze", Run("/agents/0/snooze"), |app, _| {
            owner(app).agents.sole_mut().snooze = Some(crate::snooze::Snooze { until: None });
        }),
    ];
    cases
}

fn publish(app: &AppState, path: Publication) {
    match path {
        Publication::Owner => app.publish_owner_snapshot_projection(TRIGGER),
        Publication::Periodic => {
            app.mark_snapshot_owner_pending(TRIGGER);
            let candidate = {
                let _ownership = app.begin_snapshot_ownership();
                app.capture_periodic_projection().unwrap()
            };
            app.publish_prepared_snapshot_projection(candidate.assemble());
        }
    }
}

fn seeded_fixture(name: &str) -> (tempfile::TempDir, AppState, Option<LiveSession>) {
    let (tmp, mut app) = fixture_with_run_seed(2, |app, id, mut run| {
        if id == OWNER {
            run.agents.sole_mut().working_since = Some(CLOCK.into());
            if name == "accepted-history" {
                let thread = run.agents.sole_thread_mut();
                for number in 1..=4 {
                    thread.post_agent(format!("unread reply {number}"), None, CLOCK);
                }
            }
        }
        app.finish_run_mutation(id, run)
    });
    if name == "accepted-history" {
        // The fixture has already published the whole thread. Seed the row
        // inputs with only the newest item resident and the full history held.
        let thread = owner(&mut app).agents.sole_thread_mut();
        let earlier = thread.total_item_count() - 1;
        let sequence = thread.last_sequence();
        let newest = thread.items.pop().unwrap();
        thread.adopt_stored_tail(vec![newest], earlier, sequence);
    }
    let live = matches!(name, "list-session" | "detail-session")
        .then(|| LiveSession::register(&mut app, OWNER));
    if name == "list-session" {
        live.as_ref().unwrap().close_turn_after_next_sample();
    }
    // Include the accepted histories in the baseline inputs before the edit.
    app.publish_snapshot_projection();
    (tmp, app, live)
}

fn assert_baseline(name: &str, field: &Field, before: &ReadView) {
    assert!(before
        .global
        .as_ref()
        .unwrap()
        .active_owners_for_test()
        .contains(OWNER));
    if name == "list-session" {
        assert_eq!(
            field.read(before),
            true,
            "the List sample saw the open turn"
        );
        assert_eq!(
            Field::Push("/agents/0/turn_open").read(before),
            false,
            "the Detail sample saw the closed turn"
        );
    }
    if name == "accepted-history" {
        assert_eq!(
            field.read(before),
            4,
            "the accepted history includes all replies"
        );
    }
}

fn assert_wire_change(
    name: &str,
    path: Publication,
    old: &Value,
    updated: &Value,
    expected: &Value,
) {
    if name == "accepted-history" {
        assert_eq!(*expected, 1, "the resident reply remains unread");
    }
    assert_ne!(
        expected, old,
        "{name} {path:?}: the full producer must expose the edit"
    );
    assert_eq!(
        updated, expected,
        "{name} {path:?}: reused field differs from full rebuild"
    );
}

fn check_case(path: Publication, name: &str, field: Field, edit: Edit) {
    let (_tmp, mut app, live) = seeded_fixture(name);
    let before = app.read_view.load();
    assert_baseline(name, &field, &before);

    edit(&mut app, live.as_ref());
    assert!(
        app.snapshot_observations.pending_owners.is_empty(),
        "{name}: edit must leave every owner unmarked"
    );
    let (_, counts) = owner_closure::measure(|| publish(&app, path));
    let updated = app.read_view.load();
    let old_field = field.read(&before);
    let updated_field = field.read(&updated);
    let requests = requests(&app);
    let incremental = image(&updated, &requests);

    app.publish_snapshot_projection();
    let full = app.read_view.load();
    assert_wire_change(name, path, &old_field, &updated_field, &field.read(&full));
    assert!(
        incremental == image(&full, &requests),
        "{name} {path:?}: reads or pushes differ from full rebuild"
    );
    if !matches!(name, "choice-revision" | "watched" | "snooze" | "inbox_pin") {
        assert_eq!(
            counts.outputs.len(),
            1,
            "{name} {path:?}: must exercise incremental reuse"
        );
        assert_eq!(
            counts.outputs[0].dirty,
            BTreeSet::from([OWNER.into(), TRIGGER.into()]),
            "{name} {path:?}: only the trigger and changed owner should rebuild"
        );
    }
}

#[test]
fn recorded_owner_inputs_invalidate_unmarked_owner_publication() {
    for (name, field, edit) in cases() {
        elapsed_clock::at(datetime!(2026-01-01 00:02:00 UTC), || {
            check_case(Publication::Owner, name, field, edit);
        });
    }
}

#[test]
fn recorded_owner_inputs_invalidate_unmarked_periodic_publication() {
    for (name, field, edit) in cases() {
        elapsed_clock::at(datetime!(2026-01-01 00:02:00 UTC), || {
            check_case(Publication::Periodic, name, field, edit);
        });
    }
}
