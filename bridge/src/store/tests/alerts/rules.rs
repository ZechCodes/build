//! Every case the contract lists in `rules.json`, through the real store and the
//! verbs a client calls.

use super::*;
use crate::alert::{AlertHandover, AlertRoute, AlertRouting, AlertSurfacing, AlertVenue};
use crate::app::AppState;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

fn cases(section: &str) -> Vec<Value> {
    let rules: Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/api/alerts/rules.json"
    ))
    .unwrap();
    rules[section].as_array().unwrap().clone()
}

fn read<T: DeserializeOwned>(value: &Value) -> T {
    serde_json::from_value(value.clone()).unwrap()
}

fn call(world: &World, method: &str, params: Value) -> Value {
    AppState::call_on_store_for_test(world.store.clone(), method, params)
}

/// The world's one alert, open or withdrawn, as a client lists it.
fn listed(world: &World) -> Value {
    let states = json!({ "states": ["open", "withdrawn"] });
    let mut listed = call(world, "alerts.list", states);
    let alerts = listed["alerts"].as_array_mut().unwrap();
    assert_eq!(alerts.len(), 1, "{alerts:?}");
    alerts.remove(0)
}

/// The agent whose thread it is raised in, when nothing says it is a task.
fn thread_of(routing: &AlertRouting) -> Option<&str> {
    let on_task = !routing.above_owner.is_empty()
        || routing
            .raiser_thread
            .as_ref()
            .is_some_and(|thread| *thread != routing.raised_in);
    (!on_task).then(|| routing.raised_by.agent_id().unwrap_or("agent-2"))
}

/// Agents and tasks standing in the relation a case describes, and the alert
/// it raises there.
fn raised(routing: &AlertRouting) -> (World, Alert) {
    let mut world = World::new();
    let AlertVenue {
        level,
        level_set_by,
        owner,
    } = routing.raised_in.clone();
    let owners: Vec<&String> = owner.iter().chain(&routing.above_owner).collect();
    for (index, id) in owners.iter().enumerate() {
        let above = owners.get(index + 1).map(|id| id.as_str());
        world.agent(id, above, AttentionLevel::Messages);
    }
    if let (Some(id), Some(thread)) = (routing.raised_by.agent_id(), &routing.raiser_thread) {
        if let Some(above) = thread.owner.as_ref().filter(|id| !owners.contains(id)) {
            world.agent(above, None, AttentionLevel::Messages);
        }
        world.agent(id, thread.owner.as_deref(), thread.level);
    }
    let raised_by = routing.raised_by.clone();
    let new = match thread_of(routing) {
        Some(agent_id) => {
            world.agent(agent_id, owner.as_deref(), level);
            in_thread(agent_id, raised_by, ask())
        }
        None => {
            let filer = owner.as_deref().map_or(Actor::User, by);
            on_task(&world.task(filer, level, level_set_by), raised_by, ask())
        }
    };
    let alert = world.raise(new);
    (world, alert)
}

fn assert_routed(case: &Value) {
    let routing: AlertRouting = read(&case["alert"]);
    let expected: AlertRoute = read(&case["route"]);
    let (world, alert) = raised(&routing);
    let name = &case["case"];
    assert_eq!(alert.holder, expected.holder, "{name}");
    assert_eq!(listed(&world), json!(alert), "{name}");
    let push = world.store.alert_push(&alert.id).unwrap();
    assert_eq!(push, expected.push.then_some(AlertPush::Raised), "{name}");
    let in_a_thread = match thread_of(&routing) {
        Some(agent_id) => Some(agent_id),
        None if expected.in_raiser_thread => routing.raised_by.agent_id(),
        None => None,
    };
    assert_eq!(alert.place.agent_id.as_deref(), in_a_thread, "{name}");
    assert_eq!(alert.place.task_ids.is_empty(), in_a_thread.is_some());
    let handed: Vec<String> = match &expected.holder {
        AlertHolder::User => Vec::new(),
        AlertHolder::Agent { agent_id } => vec![agent_id.clone()],
    };
    assert_eq!(world.told(AlertNoticeKind::Handed), handed, "{name}");
}

#[test]
fn an_alert_goes_to_the_holder_each_routing_case_names() {
    for case in cases("routing") {
        assert_routed(&case);
    }
}

#[test]
fn each_step_of_a_chain_hands_the_alert_one_step_up() {
    for chain in cases("chains") {
        chain["steps"]
            .as_array()
            .unwrap()
            .iter()
            .for_each(assert_routed);
    }
}

#[test]
fn while_rerouting_is_off_the_user_holds_what_a_level_keeps_from_them_silently() {
    for case in cases("routing") {
        let routing: AlertRouting = read(&case["alert"]);
        let expected: AlertRoute = read(&case["route"]);
        let (world, alert) = raised(&routing);
        let AlertHolder::Agent { .. } = &alert.holder else {
            continue;
        };
        world.store.stop_rerouting_alerts();
        let again = NewAlert {
            id: "al-2".into(),
            source: alert.source.clone(),
            thread_id: alert
                .place
                .agent_id
                .as_ref()
                .map(|agent_id| format!("thread:{agent_id}")),
            ..in_thread("agent-2", routing.raised_by.clone(), ask())
        };
        let alert = world.raise(again);
        assert_eq!(alert.holder, AlertHolder::User, "{}", case["case"]);
        let push = world.store.alert_push(&alert.id).unwrap();
        assert_eq!(push, expected.push.then_some(AlertPush::Raised));
    }
}

#[test]
fn removing_an_agent_ends_the_alerts_in_its_thread_only_when_the_user_did_it() {
    for case in cases("removal") {
        let mut world = World::new();
        for id in ["agent-1", "agent-2", "agent-3"] {
            world.agent(id, None, AttentionLevel::Messages);
        }
        let new = match read(&case["source"]) {
            AlertSource::Agent { agent_id, .. } => in_thread(&agent_id, by(&agent_id), ask()),
            AlertSource::Task { .. } => {
                let task = world.task(Actor::User, AttentionLevel::Messages, LevelSetBy::User);
                on_task(&task, by("agent-2"), ask())
            }
        };
        world.raise(new);
        let removed: String = read(&case["removed"]);
        if read::<Actor>(&case["removed_by"]) == Actor::User {
            world.user_removes(&removed);
        } else {
            world.remove(&removed);
        }

        let alert = world.alert("al-1");
        let name = &case["case"];
        assert_eq!(listed(&world), json!(alert), "{name}");
        if read(&case["withdrawn"]) {
            assert_eq!(alert.state, AlertState::Withdrawn, "{name}");
            let resolution = alert.resolution.unwrap();
            assert_eq!(resolution.by, Actor::User);
            assert_eq!(resolution.reason, Some(WithdrawReason::AgentRemoved));
        } else {
            assert_eq!(alert.state, AlertState::Open, "{name}");
        }
    }
}

/// What takes the alert from its holder, in the words of each `held` case.
fn take(world: &mut World, alert: &Alert, case: &str, changed_by: &Actor) {
    let press = |method: &str, mut params: Value| {
        params["alert_id"] = json!(alert.id);
        params["operation_id"] = json!("op-1");
        assert_eq!(call(world, method, params)["applied"], true, "{case}");
    };
    let ending = match case {
        "the user answers it" => {
            return press("alerts.answer", json!({ "option_ids": ["option-1"] }));
        }
        "the user clears it" => return press("alerts.clear", json!({})),
        "the holder answers or clears it itself" => cleared(),
        "the user unmutes the agent or task, so it returns to the user" => {
            return world.set_level("agent-2", AttentionLevel::Messages);
        }
        "the user removes the agent whose thread it is in" => {
            return world.user_removes("agent-2");
        }
        _ => withdrawn(),
    };
    let (_, applied) = world.end(alert, "op-1", changed_by, ending).unwrap();
    assert!(applied, "{case}");
}

#[test]
fn a_holder_is_told_when_somebody_else_takes_the_alert() {
    for case in cases("held") {
        let name: String = read(&case["case"]);
        let changed_by: Actor = read(&case["changed_by"]);
        let holder: AlertHolder = read(&case["holder"]);
        let mut world = World::new();
        world.agent("agent-1", None, AttentionLevel::Messages);
        let level = match holder {
            AlertHolder::User => AttentionLevel::Messages,
            AlertHolder::Agent { .. } => AttentionLevel::Muted,
        };
        world.agent("agent-2", Some("agent-1"), level);
        let raised_by = match changed_by {
            Actor::Build => Actor::Build,
            _ => by("agent-2"),
        };
        let alert = world.raise(in_thread("agent-2", raised_by, ask()));
        assert_eq!(alert.holder, holder, "{name}");
        world.deliver();

        take(&mut world, &alert, &name, &changed_by);

        let told: Option<String> = read(&case["told"]);
        let expected: Vec<String> = told.into_iter().collect();
        assert_eq!(world.told(AlertNoticeKind::Taken), expected, "{name}");
    }
}

/// `passed` asked and passed it up in turn, and `surfacer` holds it now.
fn about_to_surface(surfacer: &str, surfacing: &AlertSurfacing) -> (World, Alert) {
    let mut world = World::new();
    let above = &surfacing.above;
    for (index, id) in above.iter().enumerate() {
        let owner = above.get(index + 1).map(String::as_str);
        world.agent(id, owner, AttentionLevel::Messages);
    }
    let owner = above.first().map(String::as_str);
    world.agent(surfacer, owner, surfacing.level);
    let chain: Vec<&str> = surfacing.passed.iter().map(String::as_str).collect();
    for (index, id) in chain.iter().enumerate().rev() {
        let owner = chain.get(index + 1).copied().unwrap_or(surfacer);
        world.agent(id, Some(owner), AttentionLevel::Muted);
    }
    let mut alert = world.ask(chain[0]);
    for id in &chain[1..] {
        alert = world.surface(&alert, id).unwrap().0;
    }
    world.deliver();
    (world, alert)
}

#[test]
fn an_alert_passed_up_goes_where_each_surfacing_case_says() {
    for case in cases("surfacing") {
        let name = &case["case"];
        let surfacer: String = read(&case["surfacer"]);
        let surfacing: AlertSurfacing = read(&case["surfacing"]);
        let next: AlertHandover = read(&case["next"]);
        let (world, held) = about_to_surface(&surfacer, &surfacing);
        assert_eq!(held.holder, agent_holder(&surfacer), "{name}");

        let (alert, applied) = world.surface(&held, &surfacer).unwrap();

        assert!(applied, "{name}");
        assert_eq!(alert.holder, next.holder, "{name}");
        assert_eq!(listed(&world), json!(alert), "{name}");
        let push = world.store.alert_push(&alert.id).unwrap();
        assert_eq!(push, next.push.then_some(AlertPush::Raised), "{name}");
        let handed: Vec<String> = match &next.holder {
            AlertHolder::User => Vec::new(),
            AlertHolder::Agent { agent_id } => vec![agent_id.clone()],
        };
        assert_eq!(world.told(AlertNoticeKind::Handed), handed, "{name}");
        assert!(world.told(AlertNoticeKind::Taken).is_empty(), "{name}");
    }
}

#[test]
fn an_alert_passed_up_survives_each_later_change_as_the_contract_says() {
    for case in cases("surfaced_later") {
        let name = &case["case"];
        let by_user = case["held_by"] == "user";
        let mut world = World::new();
        world.agent("agent-1", Some("project-1"), AttentionLevel::Messages);
        let level = if by_user {
            AttentionLevel::Messages
        } else {
            AttentionLevel::Muted
        };
        world.agent("agent-2", Some("agent-1"), level);
        world.agent("agent-3", Some("agent-2"), AttentionLevel::Muted);
        let alert = world.ask("agent-3");
        world.surface(&alert, "agent-2").unwrap();

        match case["change"].as_str().unwrap() {
            "unmute the source" => world.set_level("agent-3", AttentionLevel::Messages),
            "unmute the surfacer" => world.set_level("agent-2", AttentionLevel::Messages),
            "mute the surfacer" => world.set_level("agent-2", AttentionLevel::Muted),
            "remove the surfacer" => world.remove("agent-2"),
            "remove the holder" => world.remove("agent-1"),
            other => panic!("unknown change: {other}"),
        }

        let after = world.alert(&alert.id);
        assert_eq!(after.holder, read(&case["holder"]), "{name}");
        assert_eq!(after.surfaced.len(), 1, "{name}");
        let push = match world.store.alert_push(&alert.id).unwrap() {
            Some(AlertPush::Raised) => json!("raised"),
            Some(AlertPush::Returned) => json!("returned"),
            None => json!(null),
        };
        assert_eq!(push, case["push"], "{name}");
    }
}

#[test]
fn stored_alert_snoozes_follow_the_shared_clock_cases() {
    use crate::snooze::Snooze;
    use time::format_description::well_known::Rfc3339;
    use time::{Duration, OffsetDateTime};

    for case in cases("snoozes") {
        let kind: AlertKind = read(&case["kind"]);
        let now = OffsetDateTime::parse(case["now"].as_str().unwrap(), &Rfc3339).unwrap();
        let until = case["until"].as_str();
        let requested_at = until
            .map(|until| OffsetDateTime::parse(until, &Rfc3339).unwrap() - Duration::hours(1))
            .unwrap_or(now);
        let snooze = Snooze::requested(until, requested_at).unwrap();
        let mut world = World::new();
        world.agent("agent-2", None, AttentionLevel::Messages);
        let draft = match kind {
            AlertKind::Ask => ask(),
            AlertKind::Update => update(),
        };
        let alert = world.raise(in_thread("agent-2", by("agent-2"), draft));
        assert_eq!(alert.state, AlertState::Open);
        assert_eq!(alert.holder, AlertHolder::User);
        world
            .store
            .set_alert_snooze(&alert.id, Some(snooze.clone()))
            .unwrap();

        let world = world.reopened();
        let stored = world.alert(&alert.id);
        assert_eq!(stored.state, AlertState::Open, "{}", case["case"]);
        assert_eq!(stored.snooze.as_ref(), Some(&snooze), "{}", case["case"]);
        assert_eq!(
            !stored.snooze.unwrap().is_active(now),
            case["attention"].as_bool().unwrap(),
            "{}",
            case["case"]
        );
    }
}

#[test]
fn a_detached_alert_loses_an_indefinite_snooze() {
    let mut world = World::new();
    world.agent("agent-2", None, AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    let forever = crate::snooze::Snooze { until: None };
    world
        .store
        .set_alert_snooze(&alert.id, Some(forever.clone()))
        .unwrap();
    world.remove("agent-2");
    let detached = world.alert(&alert.id);
    assert!(detached.detached.is_some());
    assert!(detached.snooze.is_none());
    assert!(world
        .store
        .set_alert_snooze(&alert.id, Some(forever))
        .is_err());
}
