use super::*;
use crate::tracker::Assignee;

const HOUR: i64 = 3_600_000;

fn task(id: &str, parent: Option<&str>) -> TaskStallFact {
    TaskStallFact {
        row_version: crate::tracker::TaskRowVersion(0),
        id: id.into(),
        number: 1,
        title: id.into(),
        status: "in_progress".into(),
        parent_id: parent.map(str::to_string),
        assignee: None,
        blocked: false,
        stalled: None,
        last_activity_ms: 0,
        touched: true,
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

/// #476: marked, but not reported, and not hiding a parent someone picked up.
#[test]
fn stalled_tasks_not_touched_since_an_upgrade_are_marked_but_not_reported() {
    let mut facts = [
        task("epic", None),
        task("old child", Some("epic")),
        task("old", None),
    ];
    facts[1].touched = false;
    facts[2].touched = false;
    let decision = evaluate(&facts, &HashMap::new(), 2 * HOUR);
    assert_eq!(decision.changes.len(), 3);
    assert_eq!(
        decision
            .deepest
            .iter()
            .map(|(task, _)| task.id.as_str())
            .collect::<Vec<_>>(),
        ["epic"]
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

#[test]
fn stalled_coordinator_tasks_ignore_unrelated_coordinator_activity() {
    let mut facts = [task("role-assigned", None), task("id-assigned", None)];
    facts[0].assignee = Some(Assignee::ProjectAgent);
    facts[1].assignee = Some(Assignee::Agent {
        agent_id: "coordinator".into(),
    });
    for fact in &mut facts {
        fact.stalled = Some("1970-01-01T02:00:00Z".into());
    }
    for (active, working) in [(true, true), (true, false), (false, false)] {
        let agents = HashMap::from([(
            "coordinator".into(),
            StallAgentActivity {
                name: None,
                state: "working",
                active,
                working,
                last_activity_ms: Some(4 * HOUR),
            },
        )]);
        let decision = decide(
            &facts,
            &agents,
            Some("coordinator"),
            &TaskStallThresholds::default(),
            5 * HOUR,
        );
        assert!(decision.changes.is_empty());
        assert_eq!(decision.deepest.len(), 2);
        assert!(decision.deepest.iter().all(|(_, idle)| *idle == 18_000));
    }
}

#[test]
fn stalled_coordinator_tasks_keep_task_actions_and_descendant_agent_activity() {
    let mut facts = [
        task("ancestor", None),
        task("builder-held", Some("ancestor")),
        task("commented", None),
    ];
    facts[0].assignee = Some(Assignee::ProjectAgent);
    facts[0].stalled = Some("1970-01-01T02:00:00Z".into());
    facts[1].assignee = Some(Assignee::Agent {
        agent_id: "builder".into(),
    });
    facts[2].assignee = Some(Assignee::ProjectAgent);
    facts[2].stalled = Some("1970-01-01T02:00:00Z".into());
    facts[2].last_activity_ms = 4 * HOUR;
    let agents = HashMap::from([(
        "builder".into(),
        StallAgentActivity {
            name: None,
            state: "working",
            active: true,
            working: true,
            last_activity_ms: Some(4 * HOUR),
        },
    )]);
    let decision = decide(
        &facts,
        &agents,
        Some("coordinator"),
        &TaskStallThresholds::default(),
        5 * HOUR,
    );
    assert!(decision.deepest.is_empty());
    assert_eq!(decision.changes.len(), 2);
    assert!(decision
        .changes
        .iter()
        .all(|change| change.idle_secs.is_none()));
}

#[test]
fn stalled_tasks_skip_a_parent_waiting_only_on_user_held_children() {
    let mut facts = [
        task("parent", None),
        task("first", Some("parent")),
        task("second", Some("parent")),
    ];
    facts[1].assignee = Some(Assignee::User);
    facts[2].assignee = Some(Assignee::User);
    facts[2].status = "backlog".into();
    let agents = HashMap::new();
    let decision = evaluate(&facts, &agents, 3 * HOUR);
    assert!(decision.changes.is_empty());
    assert!(decision.deepest.is_empty());

    facts[0].stalled = Some("1970-01-01T02:00:00Z".into());
    let decision = evaluate(&facts, &agents, 3 * HOUR);
    assert_eq!(decision.changes.len(), 1);
    assert_eq!(decision.changes[0].task_id, "parent");
    assert!(decision.changes[0].idle_secs.is_none());
    assert!(decision.deepest.is_empty());

    facts[1].assignee = Some(Assignee::Agent {
        agent_id: "builder".into(),
    });
    let decision = evaluate(&facts, &agents, 3 * HOUR);
    assert_eq!(decision.changes.len(), 1);
    assert_eq!(decision.changes[0].task_id, "first");
    assert_eq!(decision.changes[0].idle_secs, Some(10_800));
    assert_eq!(decision.deepest[0].0.id, "first");
}

#[test]
fn stalled_tasks_propagate_user_only_waiting_through_open_descendants() {
    let mut facts = vec![
        task("epic", None),
        task("builder-held", Some("epic")),
        task("user-held", Some("builder-held")),
    ];
    facts[1].assignee = Some(Assignee::Agent {
        agent_id: "builder".into(),
    });
    facts[2].assignee = Some(Assignee::User);
    let agents = HashMap::new();
    let decision = evaluate(&facts, &agents, 3 * HOUR);
    assert!(decision.changes.is_empty());
    assert!(decision.deepest.is_empty());

    for fact in &mut facts[..2] {
        fact.stalled = Some("1970-01-01T02:00:00Z".into());
    }
    let decision = evaluate(&facts, &agents, 3 * HOUR);
    assert_eq!(decision.changes.len(), 2);
    assert!(decision
        .changes
        .iter()
        .all(|change| change.idle_secs.is_none()));
    assert!(decision.deepest.is_empty());

    facts.push(task("other work", Some("builder-held")));
    let decision = evaluate(&facts, &agents, 3 * HOUR);
    assert_eq!(decision.changes.len(), 1);
    assert_eq!(decision.changes[0].task_id, "other work");
    assert_eq!(decision.changes[0].idle_secs, Some(10_800));
    assert_eq!(decision.deepest.len(), 1);
    assert_eq!(decision.deepest[0].0.id, "other work");
}
