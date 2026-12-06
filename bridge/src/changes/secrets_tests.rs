use super::*;

fn subscription(scope: Scope) -> SubscriptionSpec {
    SubscriptionSpec {
        id: "secrets".into(),
        scope,
        kinds: [Kind::SecretsChanged].into_iter().collect(),
        mode: Mode::Realtime,
        priority: Priority::Background,
    }
}

#[test]
fn project_secret_events_route_without_originating_conversation_facts() {
    let bus = ChangeBus::new(Duration::ZERO);
    let (project, mut project_rx, key) = SessionSender::observable("project");
    let (other, mut other_rx, _) = SessionSender::observable("other");
    bus.subscribe(&project, subscription(Scope::Entity("project-a".into())));
    bus.subscribe(
        &other,
        subscription(Scope::Entity("conversation-gone".into())),
    );
    bus.note_secret_change(json!({"type":"secrets.changed","scope":"project","project_id":"project-a","revision":3,"secret_ids":["sec_synthetic"]}));
    assert_eq!(bus.flush(), 1);
    assert!(other_rx.try_recv().is_err());
    let frame = SessionSender::decrypt_push(&key, &project_rx.try_recv().unwrap());
    assert_eq!(frame["project_id"], "project-a");
    assert_eq!(frame["revision"], 3);
    assert_eq!(frame["secret_ids"], json!(["sec_synthetic"]));
    assert!(frame.get("name").is_none());
}

#[test]
fn reordered_events_coalesce_ids_and_never_regress_revision() {
    let bus = ChangeBus::new(Duration::ZERO);
    let (sender, mut rx, key) = SessionSender::observable("reader");
    bus.subscribe(&sender, subscription(Scope::All));
    for (revision, id) in [(9, "sec_new"), (2, "sec_old"), (9, "sec_new")] {
        bus.note_secret_change(json!({"type":"secrets.changed","scope":"project","project_id":"project-a","revision":revision,"secret_ids":[id]}));
    }
    assert_eq!(bus.flush(), 1);
    let frame = SessionSender::decrypt_push(&key, &rx.try_recv().unwrap());
    assert_eq!(frame["revision"], 9);
    assert_eq!(frame["secret_ids"], json!(["sec_new", "sec_old"]));
    assert!(rx.try_recv().is_err());
}

#[test]
fn subscription_replacement_requeues_union_and_kind_removal_fences_inflight_events() {
    let bus = ChangeBus::new(Duration::ZERO);
    let (sender, mut rx, key) = SessionSender::observable("requeue");
    let mut spec = subscription(Scope::All);
    bus.subscribe(&sender, spec.clone());
    bus.note_secret_change(json!({"type":"secrets.changed","scope":"project","project_id":"project-a","revision":1,"secret_ids":["sec_old"]}));
    let due = bus.take_due();
    spec.kinds.insert(Kind::State);
    bus.subscribe(&sender, spec.clone());
    bus.note_secret_change(json!({"type":"secrets.changed","scope":"project","project_id":"project-a","revision":2,"secret_ids":["sec_new"]}));
    assert_eq!(bus.deliver(due, Vec::new()), 0);
    assert_eq!(bus.flush(), 1);
    let frame = SessionSender::decrypt_push(&key, &rx.try_recv().unwrap());
    assert_eq!(frame["secret_ids"], json!(["sec_new", "sec_old"]));
    assert_eq!(frame["revision"], 2);
    bus.note_secret_change(json!({"type":"secrets.changed","scope":"project","project_id":"project-a","revision":3,"secret_ids":["sec_last"]}));
    let due = bus.take_due();
    spec.kinds = [Kind::State].into_iter().collect();
    bus.subscribe(&sender, spec);
    assert_eq!(bus.deliver(due, Vec::new()), 0);
    assert_eq!(bus.flush(), 0);
    assert!(rx.try_recv().is_err());
}

#[test]
fn secret_ids_are_bounded_and_scope_invalidation_survives_other_kind_overflow() {
    let bus = ChangeBus::new(Duration::ZERO);
    let (sender, mut rx, key) = SessionSender::observable("bounded");
    let mut spec = subscription(Scope::All);
    spec.kinds.insert(Kind::State);
    bus.subscribe(&sender, spec);
    for index in 0..101 {
        bus.note_secret_change(json!({"type":"secrets.changed","scope":"project","project_id":"project-a","revision":index+1,"secret_ids":[format!("sec_{index}")]}));
    }
    for index in 0..=PENDING_KEY_CAP {
        bus.note_kind(&format!("entity-{index}"), Kind::State);
    }
    bus.flush();
    let mut found = false;
    while let Ok(message) = rx.try_recv() {
        let frame = SessionSender::decrypt_push(&key, &message);
        if frame["type"] == SECRETS_CHANGED_EVENT {
            found = true;
            assert_eq!(frame["secret_ids"], json!([]));
            assert_eq!(frame["truncated"], true);
        }
    }
    assert!(found);
}

#[test]
fn scope_overflow_becomes_explicit_device_refresh_without_losing_new_changes() {
    let bus = ChangeBus::new(Duration::ZERO);
    let (sender, mut rx, key) = SessionSender::observable("scope-overflow");
    bus.subscribe(&sender, subscription(Scope::All));
    for index in 0..=crate::secrets::MAX_RETAINED_BLOBS {
        bus.note_secret_change(json!({"type":"secrets.changed","scope":"project","project_id":format!("project-{index}"),"revision":index+1,"secret_ids":["sec_synthetic"]}));
    }
    assert_eq!(bus.flush(), 1);
    let frame = SessionSender::decrypt_push(&key, &rx.try_recv().unwrap());
    assert_eq!(frame["scope"], "device");
    assert_eq!(frame["truncated"], true);
    assert_eq!(frame["secret_ids"], json!([]));
    assert_eq!(frame["revision"], 1001);
    assert!(rx.try_recv().is_err());
}

#[test]
fn secret_event_and_kind_follow_the_metadata_capability_gate() {
    for name in [SECRETS_CHANGED_EVENT, Kind::SecretsChanged.as_str()] {
        assert!(!event_is_advertised(name, &[]));
        assert!(!event_is_advertised(name, &["secrets.attachments"]));
        assert!(event_is_advertised(name, &["secrets.metadataEvents"]));
    }
    assert!(event_is_advertised(COMPACTION_CHANGED_EVENT, &[]));
}

#[test]
fn environment_secret_events_route_only_to_environment_and_all_subscriptions() {
    let bus = ChangeBus::new(Duration::ZERO);
    let (sender, mut rx, key) = SessionSender::observable("environment");
    let (other, mut other_rx, _) = SessionSender::observable("other");
    bus.subscribe(&sender, subscription(Scope::Environment("env-a".into())));
    bus.subscribe(&other, subscription(Scope::Environment("env-b".into())));
    bus.note_secret_change(json!({"type":"secrets.changed","scope":"environment","environment_id":"env-a","revision":2,"secret_ids":["sec_synthetic"]}));
    assert_eq!(bus.flush(), 1);
    assert!(other_rx.try_recv().is_err());
    let frame = SessionSender::decrypt_push(&key, &rx.try_recv().unwrap());
    assert_eq!(frame["environment_id"], "env-a");
    assert_eq!(frame["scope"], "environment");
    assert!(frame.get("name").is_none());
}

#[test]
fn environment_secret_invalidations_reach_member_projects_in_legacy_shape() {
    let bus = ChangeBus::new(Duration::ZERO);
    bus.set_secret_project_environments([
        (String::from("p-a"), String::from("env-a")),
        (String::from("p-b"), String::from("env-a")),
        (String::from("outside"), String::from("env-b")),
    ]);
    let (a, mut a_rx, a_key) = SessionSender::observable("a");
    let (b, mut b_rx, b_key) = SessionSender::observable("b");
    let (all, mut all_rx, all_key) = SessionSender::observable("all");
    let (outside, mut outside_rx, _) = SessionSender::observable("outside");
    let (env, mut env_rx, env_key) = SessionSender::observable("env");
    bus.subscribe(&a, subscription(Scope::Entity("p-a".into())));
    bus.subscribe(&b, subscription(Scope::Entity("p-b".into())));
    bus.subscribe(&all, subscription(Scope::All));
    bus.subscribe(&outside, subscription(Scope::Entity("outside".into())));
    bus.subscribe(&env, subscription(Scope::Environment("env-a".into())));
    for revision in 1..=4 {
        bus.note_secret_change(json!({"type":"secrets.changed","scope":"environment","environment_id":"env-a","revision":revision,"secret_ids":["sec_synthetic"]}));
        bus.flush();
        for (rx, key, project) in [(&mut a_rx, &a_key, "p-a"), (&mut b_rx, &b_key, "p-b")] {
            let event = SessionSender::decrypt_push(key, &rx.try_recv().unwrap());
            assert_eq!(event["scope"], "project");
            assert_eq!(event["project_id"], project);
            assert_eq!(event["revision"], revision);
            assert!(event.get("environment_id").is_none());
        }
        for _ in 0..2 {
            let event = SessionSender::decrypt_push(&all_key, &all_rx.try_recv().unwrap());
            assert_eq!(event["scope"], "project");
        }
        assert!(all_rx.try_recv().is_err());
        assert!(outside_rx.try_recv().is_err());
        assert_eq!(
            SessionSender::decrypt_push(&env_key, &env_rx.try_recv().unwrap())["scope"],
            "environment"
        );
    }
}

#[test]
fn environment_secret_interleaving_invalidates_leaving_and_joining_projects() {
    for joins in [false, true] {
        let bus = ChangeBus::new(Duration::ZERO);
        let old = if joins {
            vec![]
        } else {
            vec![("p-a".into(), "env-a".into())]
        };
        bus.set_secret_project_environments(old);
        let (project, mut rx, key) = SessionSender::observable("member");
        let (all, mut all_rx, all_key) = SessionSender::observable("all");
        bus.subscribe(&project, subscription(Scope::Entity("p-a".into())));
        bus.subscribe(&all, subscription(Scope::All));
        // The durable grant has committed; its after-commit observer is delayed.
        let committed = json!({"type":"secrets.changed","scope":"environment","environment_id":"env-a","revision":9,"secret_ids":["sec_synthetic"]});
        let new = if joins {
            vec![("p-a".into(), "env-a".into())]
        } else {
            vec![]
        };
        bus.set_secret_project_environments(new);
        bus.note_secret_change(committed);
        bus.flush();
        let hint = SessionSender::decrypt_push(
            &key,
            &rx.try_recv().expect("changed member needs refresh"),
        );
        assert_eq!(hint["scope"], "project");
        assert_eq!(hint["project_id"], "p-a");
        assert_eq!(hint["truncated"], true);
        let hint =
            SessionSender::decrypt_push(&all_key, &all_rx.try_recv().expect("All needs refresh"));
        assert_ne!(hint["scope"], "environment");
        // Joining after the grant fan-out also needs a compensating refresh.
        bus.set_secret_project_environments(Vec::new());
        bus.flush();
        while rx.try_recv().is_ok() {}
        while all_rx.try_recv().is_ok() {}
        bus.note_secret_change(json!({"type":"secrets.changed","scope":"environment","environment_id":"env-a","revision":10,"secret_ids":["sec_synthetic"]}));
        bus.flush();
        bus.set_secret_project_environments([("p-a".into(), "env-a".into())]);
        bus.flush();
        let hint =
            SessionSender::decrypt_push(&key, &rx.try_recv().expect("late join needs refresh"));
        assert_eq!(hint["scope"], "project");
        assert_eq!(hint["truncated"], true);
    }
}

#[test]
fn environment_secret_without_members_still_invalidates_all_in_legacy_shape() {
    let bus = ChangeBus::new(Duration::ZERO);
    let (all, mut rx, key) = SessionSender::observable("all");
    bus.subscribe(&all, subscription(Scope::All));
    bus.note_secret_change(json!({"type":"secrets.changed","scope":"environment","environment_id":"env-empty","revision":17,"secret_ids":["sec_synthetic"]}));
    assert_eq!(bus.flush(), 1);
    let hint = SessionSender::decrypt_push(&key, &rx.try_recv().unwrap());
    assert_eq!(hint["scope"], "device");
    assert_eq!(hint["truncated"], true);
    assert_eq!(hint["revision"], 17);
    assert!(hint.get("environment_id").is_none());
}

fn captured_case(
    bus: &ChangeBus,
    subscriber: &str,
    scope: Scope,
    kind: Kind,
) -> (
    tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
    String,
) {
    let (sender, rx, key) = SessionSender::observable(subscriber);
    let mut spec = subscription(scope);
    spec.kinds = [kind].into_iter().collect();
    bus.subscribe(&sender, spec);
    (rx, key)
}

#[test]
fn captured_secret_moves_route_only_authorized_ids_and_legacy_refreshes() {
    use crate::store::secrets::change::{SecretAudience, SecretChange};

    let bus = ChangeBus::new(Duration::ZERO);
    bus.set_secret_project_environments([("member".into(), "env-destination".into())]);
    let cases = [
        (
            "former-owner",
            Scope::Entity("former-owner".into()),
            Kind::SecretsChanged,
        ),
        (
            "new-owner",
            Scope::Entity("new-owner".into()),
            Kind::SecretsChanged,
        ),
        (
            "former-project",
            Scope::Entity("former-project".into()),
            Kind::SecretsChanged,
        ),
        (
            "new-project",
            Scope::Entity("new-project".into()),
            Kind::SecretsChanged,
        ),
        (
            "source-project",
            Scope::Entity("source-project".into()),
            Kind::SecretsChanged,
        ),
        (
            "destination",
            Scope::Environment("env-destination".into()),
            Kind::SecretsChanged,
        ),
        (
            "member",
            Scope::Entity("member".into()),
            Kind::SecretsChanged,
        ),
        (
            "unrelated",
            Scope::Environment("source-project".into()),
            Kind::SecretsChanged,
        ),
        ("legacy", Scope::All, Kind::SecretsChanged),
        ("state-only", Scope::All, Kind::State),
    ];
    let mut received = cases.map(|(id, scope, kind)| captured_case(&bus, id, scope, kind));
    let agent =
        |project: &str, owner: &str, conversation: &str, generation: &str| SecretAudience::Agent {
            project_id: Some(project.into()),
            owner_id: owner.into(),
            conversation_id: conversation.into(),
            generation: generation.into(),
        };
    let change = |audience, id: &str| SecretChange {
        audience,
        secret_id: id.into(),
        revision: 3,
    };
    bus.enqueue_secret_changes(&[
        change(
            agent(
                "former-project",
                "former-owner",
                "old-chat",
                "old-generation",
            ),
            "sec_retired_agent",
        ),
        change(
            agent("new-project", "new-owner", "new-chat", "new-generation"),
            "sec_new_agent",
        ),
        change(
            SecretAudience::Project {
                project_id: "source-project".into(),
                override_environment: None,
            },
            "sec_retired_project",
        ),
        change(
            SecretAudience::Environment {
                environment_id: "env-destination".into(),
            },
            "sec_new_environment",
        ),
    ]);
    assert!(
        !bus.has_pending(),
        "capturing cannot enter the subscriptions queue"
    );
    bus.flush();
    let [former, new, former_project, new_project, source, environment, member, unrelated, legacy, state_only] =
        received.each_mut().map(|(rx, key)| {
            let mut hints = Vec::new();
            while let Ok(envelope) = rx.try_recv() {
                let mut hint = SessionSender::decrypt_push(key, &envelope);
                hint.as_object_mut().unwrap().remove("bridge_epoch");
                hints.push(hint);
            }
            hints
        });
    let hint = |scope: &str, fields: Value| {
        let mut hint = json!({"type":SECRETS_CHANGED_EVENT,"scope":scope,"revision":3});
        hint.as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        hint
    };
    assert_eq!(
        former,
        [hint(
            "agent",
            json!({"entity_id":"former-owner",
        "conversation_id":"old-chat","generation":"old-generation","thread_id":"old-generation",
        "secret_ids":["sec_retired_agent"]})
        )]
    );
    assert_eq!(
        new,
        [hint(
            "agent",
            json!({"entity_id":"new-owner",
        "conversation_id":"new-chat","generation":"new-generation","thread_id":"new-generation",
        "secret_ids":["sec_new_agent"]})
        )]
    );
    for (events, project) in [
        (former_project, "former-project"),
        (new_project, "new-project"),
        (member, "member"),
    ] {
        assert_eq!(
            events,
            [hint(
                "project",
                json!({"project_id":project,"secret_ids":[],"truncated":true})
            )]
        );
    }
    assert_eq!(
        source,
        [hint(
            "project",
            json!({"project_id":"source-project","secret_ids":["sec_retired_project"]})
        )]
    );
    assert_eq!(
        environment,
        [hint(
            "environment",
            json!({"environment_id":"env-destination","secret_ids":["sec_new_environment"]})
        )]
    );
    assert_eq!(legacy.len(), 6);
    assert!(legacy
        .iter()
        .all(|event| matches!(event["scope"].as_str(), Some("agent" | "project"))));
    assert!(unrelated.is_empty());
    assert!(state_only.is_empty());
}

#[test]
fn captured_secret_queue_coalesces_repeats_before_overflow() {
    use crate::store::secrets::change::{SecretAudience, SecretChange};
    let bus = ChangeBus::new(Duration::ZERO);
    let (mut rx, key) = captured_case(&bus, "bounded", Scope::All, Kind::SecretsChanged);
    let change = |id, revision| SecretChange {
        audience: SecretAudience::Project {
            project_id: "project".into(),
            override_environment: None,
        },
        secret_id: id,
        revision,
    };
    let cap = crate::secrets::MAX_RETAINED_BLOBS as i64;
    for revision in 1..=cap + 1 {
        bus.enqueue_secret_changes(&[change("sec_repeat".into(), revision)]);
    }
    assert_eq!(bus.flush(), 1);
    let frame = SessionSender::decrypt_push(&key, &rx.try_recv().unwrap());
    assert_eq!(frame["secret_ids"], json!(["sec_repeat"]));
    assert_eq!(frame["revision"], cap + 1);

    for revision in 1..=cap + 2 {
        bus.enqueue_secret_changes(&[change(format!("sec_{revision}"), revision)]);
    }
    assert_eq!(bus.flush(), 1);
    let frame = SessionSender::decrypt_push(&key, &rx.try_recv().unwrap());
    assert_eq!(frame["scope"], "device");
    assert_eq!(frame["revision"], cap + 2);
    assert_eq!(frame["secret_ids"], json!([]));
    assert_eq!(frame["truncated"], true);
}

fn environment_overflow_bus() -> Arc<ChangeBus> {
    let bus = ChangeBus::new(Duration::ZERO);
    bus.set_secret_project_environments(
        (0..=crate::secrets::MAX_RETAINED_BLOBS)
            .map(|index| (format!("member-{index}"), "environment".into())),
    );
    bus
}

fn enqueue_environment_overflow(bus: &ChangeBus) {
    use crate::store::secrets::change::{SecretAudience, SecretChange};
    bus.enqueue_secret_changes(&[SecretChange {
        audience: SecretAudience::Environment {
            environment_id: "environment".into(),
        },
        secret_id: "sec_synthetic".into(),
        revision: 5,
    }]);
}

#[test]
fn captured_environment_overflow_refreshes_scoped_members() {
    let bus = environment_overflow_bus();
    let source = |project: &str| {
        Scope::ProjectSource(ProjectSourceScope::new(
            project.into(),
            "fixture-source".into(),
            "/fixture".into(),
        ))
    };
    let matching = [
        ("member", Scope::Entity("member-0".into())),
        ("environment", Scope::Environment("environment".into())),
        ("member-source", source("member-1")),
        ("legacy", Scope::All),
    ]
    .map(|(id, scope)| captured_case(&bus, id, scope, Kind::SecretsChanged));
    let (mut non_member, _) = captured_case(
        &bus,
        "non-member",
        Scope::Entity("outside-project".into()),
        Kind::SecretsChanged,
    );
    let (mut other_environment, _) = captured_case(
        &bus,
        "other-environment",
        Scope::Environment("other-environment".into()),
        Kind::SecretsChanged,
    );
    let (mut non_member_source, _) = captured_case(
        &bus,
        "non-member-source",
        source("outside-project"),
        Kind::SecretsChanged,
    );
    enqueue_environment_overflow(&bus);
    let sent = bus.flush();
    assert_eq!(
        (
            non_member.try_recv().is_ok(),
            other_environment.try_recv().is_ok()
        ),
        (false, false),
        "overflow must leave non-member project and environment subscriptions silent"
    );
    assert!(non_member_source.try_recv().is_err());
    assert_eq!(sent, matching.len());
    for (mut receiver, key) in matching {
        let hint = SessionSender::decrypt_push(&key, &receiver.try_recv().unwrap());
        assert_eq!(hint["scope"], "device");
        assert_eq!(hint["secret_ids"], json!([]));
        assert_eq!(hint["truncated"], true);
        assert!(receiver.try_recv().is_err());
    }
}

#[test]
fn captured_environment_overflow_stays_fenced_after_rescope() {
    for in_flight in [false, true] {
        let bus = environment_overflow_bus();
        let (sender, mut receiver, _) = SessionSender::observable("rescope");
        bus.subscribe(&sender, subscription(Scope::Entity("member-0".into())));
        enqueue_environment_overflow(&bus);
        bus.publish_pending_secret_updates();
        let due = in_flight.then(|| bus.take_due());

        bus.subscribe(
            &sender,
            subscription(Scope::Entity("outside-project".into())),
        );
        if let Some(due) = due {
            assert_eq!(bus.deliver(due, Vec::new()), 0);
        }
        assert_eq!(bus.flush(), 0, "rescope with in-flight frame {in_flight}");
        assert!(receiver.try_recv().is_err());
    }
}
