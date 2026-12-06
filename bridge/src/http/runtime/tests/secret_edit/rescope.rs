use super::*;
use crate::changes::{ChangeBus, Kind, Scope, SubscriptionSpec};
use crate::secrets::upload::EditSelector;

const ENVIRONMENT: &str = "synthetic-environment";

#[tokio::test]
async fn secret_edit_rescope_retires_project_and_activates_one_environment_id() {
    let f = Fixture::new().await;
    f.enable_atomic_writer();
    let request = move_request(f.apply(), &environment(), false);

    let reply = f.via_rtc(&request).await;
    assert_eq!(reply["ok"], true, "project-to-environment move: {reply}");
    let (retired, active): (i64, i64) = f
        .store
        .writer_for_test()
        .query_row(
            "SELECT (SELECT count(*) FROM secret_records WHERE id=?1 AND revoked_at IS NOT NULL),
                (SELECT count(*) FROM secret_records WHERE id!=?1 AND revoked_at IS NULL
                 AND grant_scope='environment' AND stage_kind='settings_move')",
            [SECRET_ID],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!((retired, active), (1, 1));
}

#[tokio::test]
async fn secret_edit_rescope_all_directions_keep_and_replace() {
    let f = Fixture::new().await;
    f.enable_atomic_writer();
    let a = agent_selector(&super::atomic::seed_current_agent(&f.store));
    let b = agent_selector(&super::atomic::seed_agent(&f.store, "agent-b", "owner-b"));
    let project = EditSelector::Project {
        project_id: PROJECT.into(),
    };
    let env = environment();
    for (from, to) in [
        (&project, &env),
        (&env, &project),
        (&project, &a),
        (&a, &project),
        (&env, &a),
        (&a, &env),
        (&a, &b),
    ] {
        for replace in [false, true] {
            assert_move(&f, from, to, replace).await;
        }
    }
}

#[tokio::test]
async fn secret_edit_rescope_rolls_back_between_retirement_and_activation_then_routes_committed_ids(
) {
    let f = Fixture::new().await;
    f.enable_atomic_writer();
    let old_agent = super::atomic::seed_current_agent(&f.store);
    let from = agent_selector(&old_agent);
    let original = seed_timed_grant(&f, &from);
    let id = &original.context.id;
    let bus = ChangeBus::new(Duration::ZERO);
    bus.set_secret_project_environments([
        (PROJECT.into(), ENVIRONMENT.into()),
        ("other-project".into(), ENVIRONMENT.into()),
    ]);
    let routes = [
        Scope::Entity(old_agent.owner_id),
        Scope::Entity(PROJECT.into()),
        Scope::Environment(ENVIRONMENT.into()),
        Scope::Entity("other-project".into()),
        Scope::Environment("unrelated".into()),
    ];
    let [(mut agent, agent_key), (mut project, project_key), (mut env, env_key), (mut sibling, sibling_key), (mut unrelated, _)] =
        routes.map(|scope| subscribe(&bus, scope));
    let publish = bus.clone();
    let database = f._root.path().join("store/build.db");
    let observed = id.clone();
    f.store
        .writer()
        .set_secret_change_observer(Arc::new(move |facts| {
            let reader = rusqlite::Connection::open_with_flags(
                &database,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .unwrap();
            assert_eq!(
                move_state(&reader, &observed),
                (1, 1, 1, 2),
                "observer must see the commit"
            );
            publish.enqueue_secret_changes(facts);
        }));
    let request = grant_move(&f, &original, &from, &environment(), true);

    for sql in [
        "CREATE TRIGGER refuse_move BEFORE INSERT ON secret_records
         WHEN NEW.stage_kind='settings_move' AND EXISTS(
           SELECT 1 FROM secret_records WHERE id=NEW.predecessor_id AND revoked_at IS NOT NULL)
         BEGIN SELECT RAISE(IGNORE); END;",
        "CREATE TRIGGER refuse_move BEFORE INSERT ON secret_audit WHEN NEW.outcome='move_activated'
         BEGIN SELECT RAISE(ABORT,'synthetic activation audit failure'); END;",
    ] {
        f.store.writer_for_test().execute_batch(sql).unwrap();
        let reply = f.via_rtc(&request).await;
        assert_eq!(reply["error_code"], "unavailable", "{reply}");
        assert_eq!(move_state(&f.store.writer_for_test(), id), (0, 0, 0, 0));
        assert!(f.service.read(id).unwrap().as_bytes() == SYNTHETIC);
        assert_eq!(bus.flush(), 0);
        f.store
            .writer_for_test()
            .execute_batch("DROP TRIGGER refuse_move")
            .unwrap();
    }

    let reply = f.via_rtc(&request).await;
    let successor = assert_successor(&f, id, &reply, REPLACEMENT);
    bus.flush();
    let ids = |key: String, receiver: &mut tokio::sync::mpsc::UnboundedReceiver<_>| {
        let mut ids = Vec::new();
        while let Ok(envelope) = receiver.try_recv() {
            let hint = crate::carrier::SessionSender::decrypt_push(&key, &envelope);
            ids.extend(hint["secret_ids"].as_array().unwrap().iter().cloned());
        }
        ids
    };
    assert_eq!(ids(agent_key, &mut agent), [json!(id)]);
    assert_eq!(ids(env_key, &mut env), [json!(successor)]);
    for (key, receiver) in [(project_key, &mut project), (sibling_key, &mut sibling)] {
        let member =
            crate::carrier::SessionSender::decrypt_push(&key, &receiver.try_recv().unwrap());
        assert_eq!(member["truncated"], true);
        assert_eq!(member["secret_ids"], json!([]));
    }
    assert!(unrelated.try_recv().is_err());
    assert_eq!(f.via_rtc(&request).await["result"], reply["result"]);
    assert_eq!(bus.flush(), 0);
}

fn move_state(connection: &rusqlite::Connection, id: &str) -> (i64, i64, i64, i64) {
    connection.query_row(
        "SELECT (SELECT count(*) FROM secret_records WHERE id=?1 AND revoked_at IS NOT NULL),
                (SELECT count(*) FROM secret_records WHERE predecessor_id=?1 AND revoked_at IS NULL),
                (SELECT count(*) FROM secret_edit_receipts WHERE source_secret_id=?1),
                (SELECT count(*) FROM secret_audit WHERE outcome IN ('move_retired','move_activated'))",
        [id], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)),
    ).unwrap()
}

fn subscribe(
    bus: &ChangeBus,
    scope: Scope,
) -> (
    tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
    String,
) {
    let (sender, rx, key) = crate::carrier::SessionSender::observable(format!("{scope:?}"));
    bus.subscribe(
        &sender,
        SubscriptionSpec {
            id: "rescope".into(),
            scope,
            kinds: [Kind::SecretsChanged].into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
    (rx, key)
}

#[tokio::test]
async fn secret_edit_rescope_rechecks_stale_destination_after_conversation_reset() {
    let f = Fixture::new().await;
    f.enable_atomic_writer();
    let mut b = super::atomic::seed_current_agent(&f.store);
    let request = move_request(f.apply(), &agent_selector(&b), true);
    b.thread.id = "reset-generation".into();
    let store = f.store.clone();
    let old = apply_with_interleaving(&f, &request, move || {
        store
            .reset_conversation(
                b.conversation_id(),
                std::slice::from_ref(&b),
                &Default::default(),
                &Default::default(),
            )
            .unwrap();
    })
    .await;
    assert_eq!(old["error_code"], "unavailable", "{old}");
    assert_eq!(
        move_state(&f.store.writer_for_test(), SECRET_ID),
        (0, 0, 0, 0)
    );
    assert_eq!(f.via_rtc(&request).await["error_code"], "unavailable");
    assert_eq!(f.witness.opened.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn secret_edit_rescope_to_project_survives_former_agent_reset() {
    let f = Fixture::new().await;
    f.enable_atomic_writer();
    let mut a = super::atomic::seed_current_agent(&f.store);
    let from = agent_selector(&a);
    let to = EditSelector::Project {
        project_id: PROJECT.into(),
    };
    let original = seed_timed_grant(&f, &from);
    let reply = f
        .via_rtc(&grant_move(&f, &original, &from, &to, true))
        .await;
    let successor = assert_successor(&f, &original.context.id, &reply, REPLACEMENT);
    a.thread.id = "reset-generation".into();
    f.store
        .reset_conversation(
            a.conversation_id(),
            std::slice::from_ref(&a),
            &Default::default(),
            &Default::default(),
        )
        .unwrap();
    assert!(is_effective(&f, &a, successor));
}

#[tokio::test]
async fn secret_edit_rescope_and_task_deletion_follow_the_committed_order() {
    for deletion_first in [true, false] {
        let f = Fixture::new().await;
        f.enable_atomic_writer();
        let (id, apply) = task_move(&f);
        let delete = {
            let store = f.store.clone();
            move || {
                store
                    .delete_tracker_tasks_of_project("/fixture/fixture-project", |_| Ok(()))
                    .unwrap()
            }
        };
        if deletion_first {
            let reply = apply_with_interleaving(&f, &apply, delete).await;
            assert_eq!(reply["error_code"], "unavailable", "{reply}");
            let active: i64 = f
                .store
                .writer_for_test()
                .query_row(
                    "SELECT count(*) FROM secret_records WHERE predecessor_id=?1",
                    [&id],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(active, 0);
        } else {
            let reply = f.via_rtc(&apply).await;
            let successor = assert_successor(&f, &id, &reply, REPLACEMENT);
            delete();
            assert!(
                f.service
                    .read_selected_for_test(successor)
                    .unwrap()
                    .as_bytes()
                    == REPLACEMENT
            );
        }
        let retired = f.store.writer().task_secret_record(&id).unwrap().unwrap();
        assert_eq!(retired.record.revocation_reason.as_deref(), Some("revoked"));
    }
}

fn task_move(f: &Fixture) -> (String, Value) {
    use crate::store::secrets::{TaskSecretCreator, TaskSecretOwner};
    let task = f
        .store
        .create_tracker_task(
            crate::tracker::Task::drafted(
                "/fixture/fixture-project",
                "Synthetic rescope task",
                crate::tracker::Actor::User,
                "2026-12-03T00:00:00Z",
            ),
            &[],
        )
        .unwrap();
    let id = f.service.seed_task_grant_with_ttl_for_test(
        &f.store,
        PROJECT,
        Some(TaskSecretOwner {
            project_id: PROJECT,
            task_id: &task.id,
            comment_id: None,
        }),
        TaskSecretCreator::Agent {
            id: "synthetic-attacher".into(),
            generation: "synthetic-generation".into(),
            incarnation: "synthetic-incarnation".into(),
        },
        Some(600),
    );
    let original = f.store.writer().task_secret_record(&id).unwrap().unwrap();
    let from = EditSelector::TaskAttachments {
        project_id: PROJECT.into(),
    };
    (
        id,
        grant_move(f, &original.record, &from, &environment(), true),
    )
}

#[tokio::test]
async fn secret_edit_rescope_archive_and_membership_changes_win_during_opening() {
    for archive in [true, false] {
        let f = Fixture::new().await;
        f.enable_atomic_writer();
        let store = f.store.clone();
        let request = move_request(f.apply(), &environment(), true);
        let reply =
            apply_with_interleaving(&f, &request, move || edit_membership(&store, archive)).await;
        let code = if archive {
            "project_archived"
        } else {
            "unavailable"
        };
        assert_eq!(reply["error_code"], code, "{reply}");
        assert_eq!(
            move_state(&f.store.writer_for_test(), SECRET_ID),
            (0, 0, 0, 0)
        );
        assert!(f.service.read(SECRET_ID).unwrap().as_bytes() == SYNTHETIC);
    }
}

#[tokio::test]
async fn secret_edit_rescope_receipt_reauthorizes_the_destination_independently() {
    let f = Fixture::new().await;
    f.enable_atomic_writer();
    let request = move_request(f.apply(), &environment(), true);
    let reply = f.via_http(request.clone()).await.1;
    let successor = assert_successor(&f, SECRET_ID, &reply, REPLACEMENT);
    edit_membership(&f.store, false);
    assert_eq!(f.via_rtc(&f.receipt()).await["result"], reply["result"]);
    f.store
        .writer()
        .secrets_reconcile_config(&json!({
            "environments":[{"id":"different-environment"}],
            "projects":[{"id":PROJECT,"environment_id":"different-environment"}]
        }))
        .unwrap();
    for lookup in [f.receipt(), request] {
        let replay = f.via_rtc(&lookup).await;
        assert_eq!(replay["result"]["status"], "accepted", "{replay}");
        assert!(replay["result"].get("successor").is_none());
    }
    assert!(
        f.service
            .read_selected_for_test(successor)
            .unwrap()
            .as_bytes()
            == REPLACEMENT
    );
    assert_eq!(
        move_state(&f.store.writer_for_test(), SECRET_ID),
        (1, 1, 1, 2)
    );
}

#[tokio::test]
async fn secret_edit_rescope_recomputes_project_overrides_for_effective_inventory() {
    let f = Fixture::new().await;
    f.enable_atomic_writer();
    let a = super::atomic::seed_current_agent(&f.store);
    let b = agent_selector(&super::atomic::seed_agent(&f.store, "agent-b", "owner-b"));
    let project = EditSelector::Project {
        project_id: PROJECT.into(),
    };
    let env = environment();
    let inherited = seed_timed_grant(&f, &env);
    let local = seed_timed_grant(&f, &project);

    assert!(is_effective(&f, &a, &local.context.id));
    assert!(!is_effective(&f, &a, &inherited.context.id));
    let away = f
        .via_rtc(&grant_move(&f, &local, &project, &b, false))
        .await;
    let private = assert_successor(&f, &local.context.id, &away, SYNTHETIC);
    assert!(is_effective(&f, &a, &inherited.context.id));
    assert!(!is_effective(&f, &a, private));

    let back = f
        .via_rtc(&grant_move(&f, &inherited, &env, &project, true))
        .await;
    let fresh = assert_successor(&f, &inherited.context.id, &back, REPLACEMENT);
    let newer_inherited = seed_timed_grant(&f, &env);
    assert!(is_effective(&f, &a, fresh));
    assert!(!is_effective(&f, &a, &newer_inherited.context.id));
}

fn is_effective(f: &Fixture, a: &crate::agent::Agent, id: &str) -> bool {
    use crate::store::secrets::inventory::InventoryQuery;
    let page = f
        .service
        .inventory_page(
            &InventoryQuery::Agent {
                project_id: PROJECT.into(),
                owner_id: a.owner_id.clone(),
                agent_id: a.id.clone(),
                conversation_id: a.conversation_id().into(),
                generation: a.thread.id.clone(),
                include_environment: true,
                include_task_attachments: false,
                secret_ids: Some(vec![id.into()]),
                limit: 1,
                after: None,
            },
            None,
        )
        .unwrap();
    !page.secrets.is_empty()
}

fn edit_membership(store: &Store, archive: bool) {
    let environment = if archive {
        ENVIRONMENT
    } else {
        "different-environment"
    };
    store.writer().secrets_reconcile_config(&json!({
        "environments":[{"id":ENVIRONMENT},{"id":"different-environment"}],
        "projects":[
            {"id":PROJECT,"environment_id":environment,"archived_at":archive.then_some("2026-12-06")},
            {"id":"other-project","environment_id":ENVIRONMENT}
        ]
    })).unwrap();
}

async fn apply_with_interleaving(
    f: &Fixture,
    request: &Value,
    change: impl FnOnce() + Send + 'static,
) -> Value {
    *f.witness.during_open.lock().unwrap() = Some(Box::new(change));
    f.via_rtc(request).await
}

async fn assert_move(f: &Fixture, from: &EditSelector, to: &EditSelector, replace: bool) {
    let original = seed_timed_grant(f, from);
    let id = &original.context.id;
    let apply = grant_move(f, &original, from, to, replace);
    let reply = f.via_rtc(&apply).await;
    let expected = if replace { REPLACEMENT } else { SYNTHETIC };
    let successor = assert_successor(f, id, &reply, expected);
    let selected = f.store.writer().secret_version_context(successor).unwrap();
    assert_eq!(selected.grant, grant(to));
    assert_eq!(selected.expires_at, original.expires_at);
    assert_eq!(
        reply["result"]["successor"]["expires_at"],
        json!(original.expires_at)
    );
    let mut receipt = f.receipt();
    for field in ["secret_id", "source", "expected_revision", "operation_id"] {
        receipt[field] = apply[field].clone();
    }
    assert_eq!(f.via_rtc(&receipt).await["result"], reply["result"]);
    assert_eq!(f.via_rtc(&apply).await["result"], reply["result"]);
}

fn grant_move<S, D>(
    f: &Fixture,
    original: &crate::secrets::SecretRecord<S, D>,
    from: &EditSelector,
    to: &EditSelector,
    replace: bool,
) -> Value {
    let mut apply = move_request(f.apply(), to, replace);
    apply["source"] = json!(from);
    apply["secret_id"] = json!(original.context.id);
    apply["expected_revision"] = json!(original.revision);
    apply["operation_id"] = json!(uuid::Uuid::new_v4().to_string());
    apply
}

fn assert_successor<'a>(f: &Fixture, source: &str, reply: &'a Value, value: &[u8]) -> &'a str {
    assert_eq!(reply["result"]["status"], "accepted", "{reply}");
    let successor = reply["result"]["successor"]["secret_id"].as_str().unwrap();
    assert_ne!(successor, source);
    assert_eq!(reply["result"]["successor"]["revision"], 1);
    let conn = f.store.writer_for_test();
    let (reason, retired_at, current_revision, blob_present, retired_revision): (String, i64, i64, bool, i64) = conn
        .query_row(
            "SELECT revocation_reason,revoked_at,revision,blob_present,
                 (SELECT edit_revision FROM secret_audit WHERE secret_id=?1 AND outcome='move_retired')
             FROM secret_records WHERE id=?1",
            [source],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .unwrap();
    let new: (String, i64, i64) = conn
        .query_row(
            "SELECT predecessor_id,attached_at,revision FROM secret_records
         WHERE id=?1 AND stage_kind='settings_move' AND revoked_at IS NULL
           AND message_operation_id IS NULL AND upload_request_id IS NULL",
            [successor],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(reason, "revoked");
    assert_eq!(reply["result"]["revision"], retired_revision);
    // The old blob's post-commit cleanup can advance the tombstone revision.
    assert_eq!(
        current_revision,
        retired_revision + i64::from(!blob_present)
    );
    assert_eq!(new, (source.into(), retired_at, 1));
    drop(conn);
    assert!(
        f.service
            .read_selected_for_test(successor)
            .unwrap()
            .as_bytes()
            == value
    );
    successor
}

fn move_request(mut apply: Value, to: &EditSelector, replace: bool) -> Value {
    apply["destination"] = json!({"mode":"set","grant":to});
    if !replace {
        apply["value_mode"] = json!("keep");
        apply.as_object_mut().unwrap().remove("sealed_payload");
    }
    apply
}

fn environment() -> EditSelector {
    EditSelector::Environment {
        environment_id: ENVIRONMENT.into(),
    }
}

fn agent_selector(agent: &crate::agent::Agent) -> EditSelector {
    EditSelector::Agent {
        project_id: PROJECT.into(),
        owner_id: agent.owner_id.clone(),
        agent_id: agent.id.clone(),
        conversation_id: agent.conversation_id().into(),
        generation: agent.thread.id.clone(),
    }
}

fn grant(scope: &EditSelector) -> GrantScope {
    match scope {
        EditSelector::Project { project_id } => GrantScope::Project {
            project_id: project_id.clone(),
        },
        EditSelector::Environment { environment_id } => GrantScope::Environment {
            environment_id: environment_id.clone(),
        },
        EditSelector::Agent {
            agent_id,
            conversation_id,
            generation,
            ..
        } => GrantScope::Agent {
            agent_id: agent_id.clone(),
            conversation_id: conversation_id.clone(),
            generation: generation.clone(),
        },
        EditSelector::TaskAttachments { .. } => unreachable!("thread grant fixture"),
    }
}

fn seed_timed_grant(f: &Fixture, scope: &EditSelector) -> crate::secrets::SecretRecord {
    let id = format!("sec_{}", uuid::Uuid::new_v4());
    let stage = match scope {
        EditSelector::Agent {
            owner_id,
            conversation_id,
            generation,
            ..
        } => StageContext {
            owner_id: owner_id.clone(),
            conversation_id: conversation_id.clone(),
            generation: generation.clone(),
            draft_id: None,
        },
        _ => StageContext {
            owner_id: PROJECT.into(),
            conversation_id: "fixture-agent".into(),
            generation: "fixture-generation".into(),
            draft_id: None,
        },
    };
    f.service
        .stage(
            SecretContext {
                id: id.clone(),
                device_id: DEVICE.into(),
                creator: "device_user".into(),
                name: "SYNTHETIC_RESCOPE".into(),
                ttl_seconds: Some(600),
                grant: grant(scope),
                stage,
            },
            SecretValue::new(SYNTHETIC.to_vec()).unwrap(),
            uuid::Uuid::new_v4().to_string(),
            "ab".repeat(32),
        )
        .unwrap();
    f.service
        .attach(&[id], &uuid::Uuid::new_v4().to_string())
        .unwrap()
        .pop()
        .unwrap()
}
