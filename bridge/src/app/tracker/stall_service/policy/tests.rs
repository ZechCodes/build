use super::*;
use crate::tracker::Assignee;

const HOUR: i64 = 3_600_000;

fn task(id: &str, parent: Option<&str>) -> TaskStallFact {
    TaskStallFact {
        id: id.into(),
        number: 1,
        title: id.into(),
        status: "in_progress".into(),
        parent_id: parent.map(str::to_string),
        assignee: None,
        blocked: false,
        stalled: None,
        last_activity_ms: 0,
    }
}

fn evaluate<'a>(
    tasks: &'a [TaskStallFact],
    agents: &HashMap<String, StallAgentActivity>,
    now: i64,
) -> Decision<'a> {
    decide(tasks, agents, None, &TaskStallThresholds::default(), now)
}

#[test]
fn stalled_tasks_mark_the_epic_but_report_only_the_deepest_candidates() {
    let facts = [
        task("epic", None),
        task("stalled child", Some("epic")),
        task("other stalled child", Some("epic")),
        task("unrelated", None),
    ];
    let decision = evaluate(&facts, &HashMap::new(), 2 * HOUR + 67_000);
    assert_eq!(decision.changes.len(), 4);
    assert!(decision
        .changes
        .iter()
        .all(|change| change.idle_secs == Some(7267)));
    assert_eq!(
        decision
            .deepest
            .iter()
            .map(|(task, _)| task.id.as_str())
            .collect::<Vec<_>>(),
        ["other stalled child", "stalled child", "unrelated"]
    );
}

#[test]
fn stalled_tasks_reduce_descendant_activity_even_outside_active_columns() {
    let mut facts = [task("ancestor", None), task("child", Some("ancestor"))];
    facts[0].stalled = Some("previous mark".into());
    facts[1].status = "backlog".into();
    facts[1].assignee = Some(Assignee::Agent {
        agent_id: "builder".into(),
    });
    let mut agents = HashMap::from([(
        "builder".into(),
        StallAgentActivity {
            name: None,
            state: "queued",
            active: true,
            working: false,
            last_activity_ms: None,
        },
    )]);
    let active = evaluate(&facts, &agents, 4 * HOUR);
    assert!(active.deepest.is_empty());
    assert!(active.changes.is_empty(), "a pending wake has yet to start");
    agents.get_mut("builder").unwrap().working = true;
    let active = evaluate(&facts, &agents, 4 * HOUR);
    assert_eq!(active.changes[0].task_id, "ancestor");
    assert_eq!(active.changes[0].idle_secs, None);
    let builder = agents.get_mut("builder").unwrap();
    builder.active = false;
    builder.working = false;
    builder.last_activity_ms = Some(3 * HOUR);
    assert!(evaluate(&facts, &agents, 4 * HOUR).deepest.is_empty());
    assert_eq!(evaluate(&facts, &agents, 5 * HOUR).deepest[0].1, 7200);
}

#[test]
fn stalled_tasks_respect_review_threshold_user_and_waiting_on() {
    let mut facts = [
        task("review", None),
        task("user", None),
        task("blocked", None),
        task("recent", None),
    ];
    facts[0].status = "in_review".into();
    facts[1].assignee = Some(Assignee::User);
    facts[2].blocked = true;
    facts[3].last_activity_ms = 24 * HOUR - 1;
    assert!(evaluate(&facts, &HashMap::new(), 24 * HOUR - 1)
        .deepest
        .is_empty());
    let decision = evaluate(&facts, &HashMap::new(), 24 * HOUR);
    assert_eq!(decision.deepest.len(), 1);
    assert_eq!(decision.deepest[0].0.id, "review");
}
