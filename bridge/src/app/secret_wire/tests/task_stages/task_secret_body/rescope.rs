use super::*;
use crate::execution::session::{
    ClientSessions, DeliveryError, EncodedEvent, Opening, ReplySink, VerifiedCaller,
};
use crate::secrets::{EditAdmission, EditRequest};

const ENVIRONMENT: &str = "synthetic-move-environment";

#[test]
fn task_secret_body_rescope_first_preserves_terminal_chip_until_explicit_removal() {
    let mut f = sealed_fixture();
    let task = file(&mut f, 1);
    let clear = edit(&task, "removed chip", &[]);
    let id = task["secrets"][0]["secret_id"].as_str().unwrap();
    let moved = move_task_grant(&f, id, grant_revision(&f, id)).unwrap();
    let successor = moved["successor"]["secret_id"].as_str().unwrap();
    assert_eq!(refs(&f, &task), [id]);
    let tombstone = task_rows(&f, id);
    assert_eq!(tombstone.0, "revoked");
    assert_eq!(tombstone.2, 0);
    assert!(!tombstone.3.contains(successor));
    assert_task_scope(&f, &task, id, successor);
    assert_stale_clear(&mut f, &clear);

    let accepted = update(&mut f, &clear).unwrap();
    assert_eq!(accepted["task"]["body"], "removed chip");
    assert_eq!(accepted["task"]["secrets"], json!([]));
    assert!(refs(&f, &task).is_empty());
    let afterwards = task_rows(&f, id);
    assert_eq!(
        (afterwards.0, afterwards.1, afterwards.2),
        (tombstone.0, tombstone.1, 0)
    );
    assert!(
        f.app
            .secret_service()
            .unwrap()
            .read_selected_for_test(successor)
            .unwrap()
            .as_bytes()
            == STAGE_VALUE
    );
}

fn assert_task_scope(f: &Fixture, task: &Value, old: &str, successor: &str) {
    let store = f.app.store.as_ref().unwrap().writer();
    let query = serde_json::from_value(json!({
        "scope":{"project_id":task["project_id"],"task_attachments":true},
        "secret_ids":[old,successor],
    }))
    .unwrap();
    let page = store
        .secret_metadata_page("synthetic-device", "device_user", &query)
        .unwrap();
    let rows = serde_json::to_value(page).unwrap();
    assert_eq!(rows["secrets"].as_array().unwrap().len(), 1);
    assert_eq!(rows["secrets"][0]["secret_id"], old);
    assert_eq!(rows["secrets"][0]["status"], "revoked");
    assert!(!rows.to_string().contains(successor));
}

#[test]
fn task_secret_body_removal_first_refuses_rescope() {
    let mut f = sealed_fixture();
    let task = file(&mut f, 1);
    let id = task["secrets"][0]["secret_id"].as_str().unwrap();
    let expected = grant_revision(&f, id);
    update(&mut f, &edit(&task, "removed chip", &[])).unwrap();
    assert!(matches!(
        move_task_grant(&f, id, expected),
        Err(SecretError::Unavailable)
    ));
    assert_eq!(task_rows(&f, id).2, 1);
    let successors: i64 = database(&f)
        .query_row(
            "SELECT count(*) FROM secret_records WHERE predecessor_id=?1",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(successors, 0);
}

fn assert_stale_clear(f: &mut Fixture, clear: &Value) {
    let mut stale = clear.clone();
    stale["expected_body_hash"] = json!(format!("{:x}", Sha256::digest(b"stale body")));
    assert_eq!(update(f, &stale).unwrap_err().code(), "stale_body");
    stale = clear.clone();
    stale["expected_secret_ids"] = json!([]);
    assert_eq!(update(f, &stale).unwrap_err().code(), "stale_secret_refs");
}

fn task_rows(f: &Fixture, id: &str) -> (String, i64, i64, String) {
    database(f)
        .query_row(
            "SELECT revocation_reason,revision,
                (SELECT count(*) FROM secret_audit WHERE secret_id=r.id AND outcome='revoked'),
                COALESCE((SELECT descriptor FROM secret_task_bindings WHERE secret_id=r.id),'')
         FROM secret_records r WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap()
}

struct UnusedReply;

impl ReplySink for UnusedReply {
    fn try_send(&self, _: EncodedEvent) -> Result<(), DeliveryError> {
        unreachable!("direct edit returns the reply")
    }
}

fn grant_revision(f: &Fixture, id: &str) -> i64 {
    database(f)
        .query_row(
            "SELECT revision FROM secret_records WHERE id=?1",
            [id],
            |row| row.get(0),
        )
        .unwrap()
}

fn move_task_grant(f: &Fixture, id: &str, revision: i64) -> crate::secrets::Result<Value> {
    let project = f.params["grant"]["project_id"].as_str().unwrap();
    let database = database(f);
    database
        .execute("INSERT INTO secret_environments VALUES (?1)", [ENVIRONMENT])
        .unwrap();
    database
        .execute(
            "INSERT INTO secret_project_membership VALUES (?1,?2,0)
         ON CONFLICT(project_id) DO UPDATE SET environment_id=excluded.environment_id",
            (project, ENVIRONMENT),
        )
        .unwrap();
    let sessions = ClientSessions::new("task-rescope");
    let session = sessions
        .open(VerifiedCaller::verified_relay(
            "synthetic-device",
            Opening::new(),
        ))
        .unwrap();
    let request = sessions
        .request(&session, Arc::new(UnusedReply), None)
        .unwrap();
    let service = f.app.secret_service().unwrap();
    let admission = EditAdmission::new(Arc::new(
        SealedUploadOpener::new(&BASE64.encode(TRANSPORT_KEY)).unwrap(),
    ));
    let body = json!({
        "mode":"apply","source":{"scope":"task_attachments","project_id":project},
        "secret_id":id,"expected_revision":revision,"operation_id":uuid::Uuid::new_v4().to_string(),
        "device_id":"synthetic-device","actor":"device_user","value_mode":"keep","expiry":{"mode":"keep"},
        "destination":{"mode":"set","grant":{"scope":"environment","environment_id":ENVIRONMENT}},
    });
    service
        .admit_edit(
            &CallContext::from_request(&request),
            EditRequest::decode(&body).unwrap(),
            &admission,
        )
        .map(|reply| serde_json::to_value(reply).unwrap())
}
