use super::*;

#[tokio::test]
async fn secret_edit_atomic_apply_and_reload_recovery_settle_one_rotation() {
    let f = Fixture::new().await;
    f.enable_atomic_writer();
    let (status, _) = f.via_http(f.apply()).await;
    assert_eq!(status, StatusCode::OK);
    let (revision, physical): (i64, Option<String>) = f
        .store
        .writer_for_test()
        .query_row(
            "SELECT revision,active_blob_id FROM secret_records WHERE id=?1",
            [SECRET_ID],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        revision,
        f.revision + 1,
        "acceptance must commit the revision"
    );
    assert!(
        physical.is_some(),
        "acceptance must select immutable material"
    );
    let reload = f.via_rtc(&f.receipt()).await;
    assert_eq!(reload["result"]["status"], "accepted", "{reload}");
    assert_eq!(reload["result"]["revision"], revision);
    let replay = f.via_rtc(&f.apply()).await;
    assert_eq!(replay["result"], reload["result"]);
    let mut changed = f.apply();
    changed["sealed_payload"] = json!("different-synthetic-envelope");
    assert_eq!(f.via_rtc(&changed).await["error_code"], "conflict");
    assert_eq!(f.witness.opened.load(Ordering::SeqCst), 1);
    let counts: (i64, i64) = f
        .store
        .writer_for_test()
        .query_row(
            "SELECT (SELECT COUNT(*) FROM secret_edit_receipts WHERE status='accepted'),
                    (SELECT COUNT(*) FROM secret_audit WHERE outcome='edited')",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(counts, (1, 1));
}

fn direct_edit(service: &SecretService, request: &Value) -> crate::secrets::Result<Value> {
    use crate::execution::session::ClientSessions;
    let sessions = ClientSessions::new("edit-reload");
    let session = sessions
        .open(VerifiedCaller::verified_relay(DEVICE, Opening::new()))
        .unwrap();
    let (sink, _received) = reply_sink();
    let request_context = sessions.request(&session, sink, None).unwrap();
    let caller = crate::execution::CallContext::from_request(&request_context);
    let admission = EditAdmission {
        opener: Arc::new(Witness::default()),
        writer: None,
    };
    let decoded = crate::secrets::EditRequest::decode(request).unwrap();
    service
        .admit_edit(&caller, decoded, &admission)
        .map(|reply| serde_json::to_value(reply).unwrap())
}

impl Fixture {
    fn into_root(self) -> tempfile::TempDir {
        self._root
    }

    pub(super) fn enable_atomic_writer(&self) {
        self.app
            .lock()
            .unwrap()
            .register_test_secret_edit(EditAdmission {
                opener: self.witness.clone(),
                writer: None,
            });
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn secret_edit_atomic_recovery_wins_after_timeout_and_survives_restart_and_eviction() {
    let f = Arc::new(Fixture::new().await);
    f.enable_atomic_writer();
    let (mut original, release) = withhold_apply(&f).await;
    assert!(
        tokio::time::timeout(Duration::from_millis(25), &mut original)
            .await
            .is_err()
    );
    assert_eq!(selection(&f.store, SECRET_ID), (f.revision, None, None));

    // The recovery request uses the HTTP opening and carries only the UUID
    // and source tuple saved by the timed-out client.
    let (_, recovered) = f.via_http(f.receipt()).await;
    assert_eq!(
        recovered["result"],
        json!({"status":"abandoned","revision":f.revision+1})
    );
    release.release();
    assert_eq!(original.await.unwrap()["error"], "edit_abandoned");
    assert_eq!(f.via_rtc(&f.receipt()).await["result"], recovered["result"]);
    assert_eq!(selection(&f.store, SECRET_ID), (f.revision + 1, None, None));
    assert_eq!(counts(&f.store), (1, 0));
    assert_eq!(f.service.read(SECRET_ID).unwrap().as_bytes(), SYNTHETIC);

    let receipt = f.receipt();
    let apply = f.apply();
    let path = f._root.path().to_owned();
    let f = Arc::try_unwrap(f)
        .ok()
        .expect("original request released its fixture");
    let _root = f.into_root();
    let store = Store::new(path.join("store")).unwrap();
    let service = SecretService::open(&path, DEVICE, store.writer()).unwrap();
    let abandoned = direct_edit(&service, &receipt);
    assert_eq!(abandoned.unwrap(), recovered["result"]);

    // Age out the fence through normal maintenance, then try its original UUID
    // and revision again against the reopened writer.
    store
        .writer_for_test()
        .execute("UPDATE secret_edit_receipts SET settled_at=0", [])
        .unwrap();
    service.sweep().unwrap();
    assert_eq!(counts(&store), (0, 0));
    assert!(matches!(
        direct_edit(&service, &apply),
        Err(crate::secrets::SecretError::Conflict)
    ));
    let recovered_after_eviction = direct_edit(&service, &receipt);
    assert_eq!(
        recovered_after_eviction.unwrap()["status"],
        "outcome_unavailable"
    );
    assert_eq!(
        selection(&store, SECRET_ID),
        (
            receipt["expected_revision"].as_i64().unwrap() + 1,
            None,
            None
        )
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn secret_edit_atomic_archive_allows_both_receipt_outcomes() {
    for accepted_first in [false, true] {
        let f = Arc::new(Fixture::new().await);
        f.enable_atomic_writer();
        let withheld = if accepted_first {
            let (sink, unread_reply) = reply_sink();
            let request = f.execution.sessions().request(&f.rtc, sink, None).unwrap();
            let invocation = Invocation::decode_test_edit(&f.apply()).unwrap();
            let mut call = f.execution.submit(request, invocation).await.unwrap();
            call.reply().await.unwrap();
            drop(unread_reply);
            None
        } else {
            Some(withhold_apply(&f).await)
        };
        let prior = selection(&f.store, SECRET_ID);
        f.archive();
        assert_eq!(
            f.via_http(f.apply()).await.1["error_code"],
            "project_archived"
        );
        let (_, first) = f.via_http(f.receipt()).await;
        if let Some((late, release)) = withheld {
            release.release();
            assert_eq!(late.await.unwrap()["error_code"], "project_archived");
        }
        let expected = if accepted_first {
            "accepted"
        } else {
            "abandoned"
        };
        assert_eq!(first["result"]["status"], expected, "{first}");
        assert_eq!(f.via_rtc(&f.receipt()).await["result"], first["result"]);
        assert_eq!(
            selection(&f.store, SECRET_ID),
            (f.revision + 1, prior.1, prior.2)
        );
        assert_eq!(
            f.service.read(SECRET_ID).unwrap().as_bytes(),
            if accepted_first {
                REPLACEMENT
            } else {
                SYNTHETIC
            }
        );
        assert_eq!(counts(&f.store), (1, i64::from(accepted_first)));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn secret_edit_atomic_competing_editors_commit_only_one_revision() {
    let f = Arc::new(Fixture::new().await);
    f.enable_atomic_writer();
    let (first, release) = withhold_apply(&f).await;
    let mut other = f.apply();
    other["operation_id"] = json!(uuid::Uuid::new_v4().to_string());
    let (_, second) = f.via_http(other).await;
    release.release();
    assert_eq!(second["result"]["status"], "accepted", "{second}");
    assert_eq!(first.await.unwrap()["error_code"], "conflict");
    assert_eq!(selection(&f.store, SECRET_ID).0, f.revision + 1);
    assert_eq!(counts(&f.store), (1, 1));
}

#[tokio::test]
async fn secret_edit_atomic_failed_receipt_insert_rolls_back_abandonment_for_retry() {
    let f = Fixture::new().await;
    f.enable_atomic_writer();
    for action in ["RAISE(IGNORE)", "RAISE(ABORT,'injected receipt refusal')"] {
        f.store
            .writer_for_test()
            .execute_batch(&format!(
                "CREATE TRIGGER fail_edit_receipt BEFORE INSERT ON secret_edit_receipts
             BEGIN SELECT {action}; END;",
            ))
            .unwrap();
        assert_eq!(f.via_rtc(&f.receipt()).await["error_code"], "unavailable");
        assert_eq!(selection(&f.store, SECRET_ID), (f.revision, None, None));
        assert_eq!(counts(&f.store), (0, 0));
        f.store
            .writer_for_test()
            .execute_batch("DROP TRIGGER fail_edit_receipt")
            .unwrap();
    }
    assert_eq!(
        f.via_rtc(&f.receipt()).await["result"]["status"],
        "abandoned"
    );
    assert_eq!(f.via_rtc(&f.apply()).await["error"], "edit_abandoned");
    assert_eq!(counts(&f.store), (1, 0));
}

async fn withhold_apply(
    f: &Arc<Fixture>,
) -> (
    tokio::task::JoinHandle<Value>,
    crate::test_support::off_lock::OffLockGateHandle,
) {
    let (gate, release) = crate::test_support::off_lock::OffLockGate::new();
    *f.witness.during_open.lock().unwrap() = Some(Box::new(move || gate.arrive()));
    let f = f.clone();
    let original = tokio::spawn(async move { f.via_rtc(&f.apply()).await });
    let release = tokio::task::spawn_blocking(move || {
        release.wait_for_arrival();
        release
    })
    .await
    .unwrap();
    (original, release)
}

fn selection(store: &Store, id: &str) -> (i64, Option<String>, Option<i64>) {
    store
        .writer_for_test()
        .query_row(
            "SELECT revision,active_blob_id,expires_at FROM secret_records WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap()
}

fn counts(store: &Store) -> (i64, i64) {
    store
        .writer_for_test()
        .query_row(
            "SELECT (SELECT COUNT(*) FROM secret_edit_receipts),
                (SELECT COUNT(*) FROM secret_audit WHERE outcome='edited')",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap()
}

#[tokio::test]
async fn secret_edit_atomic_audit_and_sql_failure_publish_no_rotation_hint() {
    use crate::changes::{ChangeBus, Kind, Scope, SubscriptionSpec};

    let f = Fixture::new().await;
    f.enable_atomic_writer();
    let bus = ChangeBus::new(Duration::from_millis(1));
    let publish = bus.clone();
    f.store
        .writer()
        .set_secret_change_observer(Arc::new(move |facts| {
            publish.enqueue_secret_changes(facts);
        }));
    let (sender, mut delivered, key) = crate::carrier::SessionSender::observable(PROJECT);
    bus.subscribe(
        &sender,
        SubscriptionSpec {
            id: "edit-test".into(),
            scope: Scope::Entity(PROJECT.into()),
            kinds: [Kind::SecretsChanged].into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
    for (event, table, action) in [
        (
            "UPDATE OF active_blob_id",
            "secret_records",
            "RAISE(ABORT,'injected pointer refusal')",
        ),
        ("INSERT", "secret_audit", "RAISE(IGNORE)"),
    ] {
        f.store
            .writer_for_test()
            .execute_batch(&format!(
                "CREATE TRIGGER refuse_edit BEFORE {event} ON {table} BEGIN SELECT {action}; END;"
            ))
            .unwrap();
        assert_eq!(f.via_rtc(&f.apply()).await["error_code"], "unavailable");
        assert_eq!(selection(&f.store, SECRET_ID), (f.revision, None, None));
        assert_eq!(counts(&f.store), (0, 0));
        assert_eq!(bus.flush(), 0);
        f.store
            .writer_for_test()
            .execute_batch("DROP TRIGGER refuse_edit")
            .unwrap();
    }
    assert_eq!(f.via_rtc(&f.apply()).await["result"]["status"], "accepted");
    assert_eq!(bus.flush(), 1);
    let hint = crate::carrier::SessionSender::decrypt_push(&key, &delivered.try_recv().unwrap());
    assert_eq!(hint["secret_ids"], json!([SECRET_ID]));
    assert_eq!(hint["revision"], f.revision + 1);
    assert_eq!(counts(&f.store), (1, 1));
}

#[tokio::test]
async fn secret_edit_atomic_recovery_budget_preserves_existing_receipts() {
    let f = Fixture::new().await;
    f.enable_atomic_writer();
    assert_eq!(f.via_rtc(&f.apply()).await["result"]["status"], "accepted");
    let mut lookup = f.receipt();
    for _ in 0..32 {
        lookup["operation_id"] = json!(uuid::Uuid::new_v4().to_string());
        assert_eq!(
            f.via_rtc(&lookup).await["result"]["status"],
            "outcome_unavailable"
        );
    }
    lookup["operation_id"] = json!(uuid::Uuid::new_v4().to_string());
    assert_eq!(f.via_http(lookup).await.1["error_code"], "busy");
    assert_eq!(
        f.via_rtc(&f.receipt()).await["result"]["status"],
        "accepted"
    );
    assert_eq!(counts(&f.store), (33, 1));
}

#[tokio::test]
async fn secret_edit_atomic_rotates_value_and_expiry_for_project_environment_and_agent() {
    let f = Fixture::new().await;
    f.enable_atomic_writer();
    let agent = seed_current_agent(&f.store);
    let stage = StageContext {
        owner_id: agent.owner_id.clone(),
        conversation_id: agent.conversation_id().into(),
        generation: agent.thread.id.clone(),
        draft_id: None,
    };
    let scopes = [
        (
            GrantScope::Project {
                project_id: PROJECT.into(),
            },
            f.receipt()["source"].clone(),
        ),
        (
            GrantScope::Environment {
                environment_id: "synthetic-environment".into(),
            },
            json!({"scope":"environment","environment_id":"synthetic-environment"}),
        ),
        (
            GrantScope::Agent {
                agent_id: agent.id.clone(),
                conversation_id: agent.conversation_id().into(),
                generation: agent.thread.id.clone(),
            },
            json!({"scope":"agent","project_id":PROJECT,"owner_id":agent.owner_id,
                   "agent_id":agent.id,"conversation_id":agent.conversation_id(),"generation":agent.thread.id}),
        ),
    ];
    for (grant, selector) in scopes {
        let id = format!("sec_{}", uuid::Uuid::new_v4());
        f.service
            .stage(
                SecretContext {
                    id: id.clone(),
                    device_id: DEVICE.into(),
                    creator: "device_user".into(),
                    name: "SYNTHETIC_ROTATION".into(),
                    ttl_seconds: Some(600),
                    grant: grant.clone(),
                    stage: stage.clone(),
                },
                SecretValue::new(SYNTHETIC.to_vec()).unwrap(),
                uuid::Uuid::new_v4().to_string(),
                "ab".repeat(32),
            )
            .unwrap();
        let original = f
            .service
            .attach(std::slice::from_ref(&id), &uuid::Uuid::new_v4().to_string())
            .unwrap()
            .pop()
            .unwrap();
        let revision = original.revision;
        let mut apply = f.apply();
        apply["secret_id"] = json!(id);
        apply["source"] = selector;
        apply["expected_revision"] = json!(revision);
        apply["operation_id"] = json!(uuid::Uuid::new_v4().to_string());
        let expires_at = original.attached_at.unwrap() + 180;
        apply["expiry"] = json!({"mode":"set", "expires_at":expires_at});

        let reply = f.via_rtc(&apply).await;
        assert_eq!(
            reply["result"],
            json!({"status":"accepted","revision":revision+1,"expires_at":expires_at}),
            "{reply}"
        );
        let (after, first_physical, expiry) = selection(&f.store, &id);
        assert_eq!((after, expiry), (revision + 1, Some(expires_at)));
        assert!(first_physical.is_some());
        assert_eq!(f.service.read(&id).unwrap().as_bytes(), REPLACEMENT);

        apply["expected_revision"] = json!(after);
        apply["operation_id"] = json!(uuid::Uuid::new_v4().to_string());
        apply["expiry"] = json!({"mode":"none"});
        apply["value_mode"] = json!("keep");
        apply.as_object_mut().unwrap().remove("sealed_payload");
        let reply = f.via_rtc(&apply).await;
        assert_eq!(
            reply["result"],
            json!({"status":"accepted","revision":after+1,"expires_at":null}),
            "{reply}"
        );
        let (_, second_physical, expiry) = selection(&f.store, &id);
        assert_ne!(first_physical, second_physical);
        assert_eq!(expiry, None);
        assert_eq!(f.service.read(&id).unwrap().as_bytes(), REPLACEMENT);
        let stored = f.store.writer().secret_record(&id).unwrap().unwrap();
        assert_eq!(stored.context.grant, grant);
        assert_eq!(stored.attached_at, original.attached_at);
        assert_eq!(stored.message_operation_id, original.message_operation_id);
        let original_ttl: i64 = f
            .store
            .writer_for_test()
            .query_row(
                "SELECT original_ttl_seconds FROM secret_records WHERE id=?1",
                [&id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(original_ttl, 600);
    }
}

pub(super) fn seed_current_agent(store: &Store) -> crate::agent::Agent {
    seed_agent(store, "fixture-agent", "fixture-owner")
}

pub(super) fn seed_agent(store: &Store, id: &str, owner: &str) -> crate::agent::Agent {
    let agent = crate::agent::Agent::new(
        id,
        owner,
        crate::models::ModelChoice::default(),
        0,
        "2026-01-01T00:00:00Z",
    );
    let conn = store.writer_for_test();
    conn.execute(
        "INSERT INTO device_owner_projects(owner_id,project_path)
         SELECT ?1,path FROM device_project_ids WHERE project_id=?2",
        rusqlite::params![agent.owner_id, PROJECT],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO agents(id,owner_id,ordinal,record) VALUES (?1,?2,0,?3)",
        rusqlite::params![
            agent.id,
            agent.owner_id,
            serde_json::to_string(&agent).unwrap()
        ],
    )
    .unwrap();
    agent
}

#[tokio::test]
async fn secret_edit_atomic_user_rotates_agent_task_grant_at_agent_cap_and_retries_unlink() {
    use crate::store::secrets::{TaskSecretCreator, TaskSecretOwner};

    let f = Fixture::new().await;
    f.enable_atomic_writer();
    let task = f
        .store
        .create_tracker_task(
            crate::tracker::Task::drafted(
                "/fixture/fixture-project",
                "Synthetic edit attachment",
                crate::tracker::Actor::User,
                "2026-12-03T00:00:00Z",
            ),
            &[],
        )
        .unwrap()
        .id;
    let creator = TaskSecretCreator::Agent {
        id: "original-attacher".into(),
        generation: "original-generation".into(),
        incarnation: "original-incarnation".into(),
    };
    let id = f.service.seed_task_grant_with_ttl_for_test(
        &f.store,
        PROJECT,
        Some(TaskSecretOwner {
            project_id: PROJECT,
            task_id: &task,
            comment_id: None,
        }),
        creator.clone(),
        Some(600),
    );
    let mut apply = f.apply();
    apply["secret_id"] = json!(id);
    apply["source"] = json!({"scope":"task_attachments","project_id":PROJECT});
    let (revision, _, expiry) = selection(&f.store, &id);
    let new_expiry = expiry.unwrap() - 180;
    apply["expected_revision"] = json!(revision);
    apply["expiry"] = json!({"mode":"set","expires_at":new_expiry});
    let old = f._root.path().join("secrets").join(&id);
    seed_agent_cap_and_unlink_failure(&f.store, old.clone());

    let reply = f.via_rtc(&apply).await;
    assert_eq!(reply["result"]["status"], "accepted", "{reply}");
    assert_eq!(reply["result"]["expires_at"], new_expiry);
    assert_eq!(
        f.service.read_selected_for_test(&id).unwrap().as_bytes(),
        REPLACEMENT
    );
    let (_, physical, _) = selection(&f.store, &id);
    assert_eq!(payer(&f.store, &id).as_deref(), Some("agent"));
    assert_eq!(
        payer(&f.store, physical.as_deref().unwrap()).as_deref(),
        Some("device_user")
    );
    let stored = f.store.writer().task_secret_record(&id).unwrap().unwrap();
    assert_eq!(stored.creator.key(), creator.key());
    assert_eq!(stored.record.revision, revision + 1);
    let audit = f.store.writer_for_test().query_row(
        "SELECT creator,task_id,actor_id FROM secret_audit WHERE secret_id=?1 AND outcome='edited'",
        [&id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
    ).unwrap();
    assert_eq!(audit, (creator.key(), task, "device_user".into()));
    let reservation = f.store.writer().reserve_secret_blob(
        &format!("sec_{}", uuid::Uuid::new_v4()),
        DEVICE,
        crate::store::secrets::Payer::Agent,
        1,
    );
    assert!(matches!(
        reservation,
        Err(crate::secrets::SecretError::Limit)
    ));

    // Retain the real old allocation through one failed sweep, then confirm
    // absence and release it once the obstructing entry is removed.
    f.store.writer_for_test().execute(
        "DELETE FROM secret_blob_allocations WHERE physical_id LIKE 'sec_10000000-0000-4000-8000-%'",
        [],
    ).unwrap();
    assert_eq!(f.service.sweep().unwrap().failed, 1);
    assert_eq!(payer(&f.store, &id).as_deref(), Some("agent"));
    std::fs::remove_dir(old).unwrap();
    assert_eq!(f.service.sweep().unwrap().deleted, 1);
    assert_eq!(payer(&f.store, &id), None);
    assert_eq!(f.service.sweep().unwrap().deleted, 0);
}

fn seed_agent_cap_and_unlink_failure(store: &Store, old: std::path::PathBuf) {
    let db = store.writer_for_test();
    db.execute(
        "WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<799)
         INSERT INTO secret_blob_allocations(physical_id,device_id,payer,material_version)
         SELECT printf('sec_10000000-0000-4000-8000-%012d',n),?1,'agent',1 FROM ids",
        [DEVICE],
    )
    .unwrap();
    db.create_scalar_function(
        "inject_old_unlink_failure",
        0,
        rusqlite::functions::FunctionFlags::SQLITE_UTF8,
        move |_| {
            std::fs::remove_file(&old)
                .and_then(|()| std::fs::create_dir(&old))
                .map_err(|error| rusqlite::Error::UserFunctionError(Box::new(error)))?;
            Ok(true)
        },
    )
    .unwrap();
    db.execute_batch(
        "CREATE TEMP TRIGGER fail_old_unlink AFTER UPDATE OF active_blob_id ON secret_records
         BEGIN SELECT inject_old_unlink_failure(); END;",
    )
    .unwrap();
}

fn payer(store: &Store, physical: &str) -> Option<String> {
    use rusqlite::OptionalExtension;
    store
        .writer_for_test()
        .query_row(
            "SELECT payer FROM secret_blob_allocations WHERE physical_id=?1",
            [physical],
            |row| row.get(0),
        )
        .optional()
        .unwrap()
}
