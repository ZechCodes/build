//! Scoped, bounded metadata reads on either an independent snapshot or writer fallback.
use super::{
    eligibility::{self, OverrideScope, ReadTime},
    records,
};
use crate::api::v1::secrets::{
    AuditEvent, AuditPage, AuditParams, AuditPosition, ListParams, MetadataPage, SecretMetadata,
    SecretScope,
};
use crate::secrets::clock::{ClockReadSource, ClockState, SecretReadClock};
use crate::secrets::{Result, SecretError, StageContext};
use crate::store::{ReadTransaction, StoreWriter};
use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(super) mod task_metadata;
pub(super) use task_metadata::task_in_scope;

impl ReadTransaction<'_> {
    pub fn secret_metadata_page(
        &self,
        device: &str,
        creator: &str,
        params: &ListParams,
    ) -> Result<MetadataPage> {
        let clock = self
            .secret_clock
            .filter(|_| params.include_environment)
            .and_then(SecretReadClock::read_source);
        read_page(
            self.connection(),
            self.secret_retries,
            device,
            creator,
            params,
            clock.as_deref(),
        )
    }
    pub fn secret_metadata_audit(
        &self,
        device: &str,
        creator: &str,
        params: &AuditParams,
    ) -> Result<AuditPage> {
        remember_refusal(
            self.connection(),
            self.secret_retries,
            &params.scope,
            params.scope.environment_id.is_some(),
            audit(self.connection(), device, creator, params),
        )
    }
}
impl StoreWriter {
    pub fn secret_metadata_resolve(
        &self,
        record: &crate::secrets::SecretRecord,
    ) -> Result<crate::secrets::SecretRecord> {
        let mut record = record.clone();
        resolve_binding(&self.connection(), &mut record, None)?;
        Ok(record)
    }
    pub fn secret_metadata_page(
        &self,
        device: &str,
        creator: &str,
        params: &ListParams,
    ) -> Result<MetadataPage> {
        // Lock calibration before the writer, just as private release does.
        let clock = params
            .include_environment
            .then_some(self.secret_clock.as_ref());
        SecretReadClock::with(clock, |clock| {
            let connection = self.connection();
            let retries = Some(self.secret_read_retries.as_ref());
            if !params.include_environment {
                return read_page(&connection, retries, device, creator, params, None);
            }
            let transaction = connection.unchecked_transaction()?;
            let clock = clock.map(ClockState::read_source);
            let page = read_page(
                &transaction,
                retries,
                device,
                creator,
                params,
                clock.as_deref(),
            );
            transaction.commit()?;
            page
        })
    }
    pub fn secret_metadata_audit(
        &self,
        device: &str,
        creator: &str,
        params: &AuditParams,
    ) -> Result<AuditPage> {
        let connection = self.connection();
        remember_refusal(
            &connection,
            Some(&self.secret_read_retries),
            &params.scope,
            params.scope.environment_id.is_some(),
            audit(&connection, device, creator, params),
        )
    }
}

fn read_page(
    connection: &Connection,
    retries: Option<&super::SecretReadRetries>,
    device: &str,
    creator: &str,
    params: &ListParams,
    clock: Option<&ClockReadSource>,
) -> Result<MetadataPage> {
    remember_refusal(
        connection,
        retries,
        &params.scope,
        params.include_environment || params.scope.environment_id.is_some(),
        list(connection, device, creator, params, clock),
    )
}

pub(super) fn remember_refusal<T>(
    connection: &Connection,
    retries: Option<&super::SecretReadRetries>,
    scope: &SecretScope,
    membership_read: bool,
    result: Result<T>,
) -> Result<T> {
    // Writer calls hold their mutex; independent readers hold one SQL snapshot.
    // Preserve original validation/errors and record only actual fence refusals.
    if membership_read
        && matches!(&result, Err(SecretError::Unavailable))
        && !super::membership::clean(connection)?
    {
        if let Some(retries) = retries {
            retries.record(connection, scope)?;
        }
    }
    result
}

pub(super) fn authorize(connection: &Connection, scope: &SecretScope) -> Result<()> {
    scope.validate()?;
    if let Some(environment) = &scope.environment_id {
        if !super::membership::clean(connection)? {
            return Err(SecretError::Unavailable);
        }
        let exists: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM secret_environments WHERE environment_id=?1)",
            [environment],
            |r| r.get(0),
        )?;
        return if exists {
            Ok(())
        } else {
            Err(SecretError::Unavailable)
        };
    }
    authorize_project(connection, scope)
}

fn authorize_project(connection: &Connection, scope: &SecretScope) -> Result<()> {
    let exists: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM device_project_ids WHERE project_id=?1)",
        [&scope.project_id],
        |row| row.get(0),
    )?;
    if !exists {
        return Err(SecretError::Unavailable);
    }
    let Some(stage) = &scope.stage else {
        return Ok(());
    };
    let project: Option<String> = connection.query_row("SELECT p.project_id FROM device_owner_projects o JOIN device_project_ids p ON p.path=o.project_path WHERE o.owner_id=?1", [&stage.owner_id], |row| row.get(0)).optional()?;
    if project.as_deref() != Some(scope.project_id.as_str()) && stage.owner_id != scope.project_id {
        return Err(SecretError::Unavailable);
    }
    if stage.draft_id.is_some() {
        return Ok(());
    }
    let json: Option<String> = connection
        .query_row(
            "SELECT a.record FROM agents a JOIN device_owner_projects o ON o.owner_id=a.owner_id JOIN device_project_ids p ON p.path=o.project_path WHERE a.id=?1 AND p.project_id=?2",
            params![stage.conversation_id, scope.project_id],
            |row| row.get(0),
        )
        .optional()?;
    let agent: crate::agent::Agent = serde_json::from_str(&json.ok_or(SecretError::Unavailable)?)
        .map_err(|_| SecretError::Unavailable)?;
    if agent.conversation_id() != stage.conversation_id
        || agent.thread.id != stage.generation
        || agent.state == crate::agent::AgentLifecycle::Ended
    {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}

pub(super) fn now() -> i64 {
    crate::store::sync::now_ms() / 1000
}
fn stage_values(stage: Option<&StageContext>) -> (&str, &str, &str, Option<&str>) {
    stage.map_or(("", "", "", None), |stage| {
        (
            &stage.owner_id,
            &stage.conversation_id,
            &stage.generation,
            stage.draft_id.as_deref(),
        )
    })
}
fn filters(params: &ListParams) -> Result<(String, String)> {
    if !(1..=100).contains(&params.limit)
        || params.secret_ids.len() > 100
        || params.request_ids.len() > 100
    {
        return Err(SecretError::Invalid);
    }
    for id in &params.secret_ids {
        crate::secrets::validate_id(id)?;
    }
    for id in &params.request_ids {
        uuid::Uuid::parse_str(id).map_err(|_| SecretError::Invalid)?;
    }
    Ok((
        serde_json::to_string(&params.secret_ids).map_err(|_| SecretError::Invalid)?,
        serde_json::to_string(&params.request_ids).map_err(|_| SecretError::Invalid)?,
    ))
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor<T> {
    query: String,
    id: T,
}
fn query_hash(params: &ListParams) -> Result<String> {
    if params.include_environment {
        query_digest((&params.scope, &params.secret_ids, &params.request_ids, true))
    } else {
        // Preserve the original cursor basis for old-shaped requests.
        query_digest((&params.scope, &params.secret_ids, &params.request_ids))
    }
}

pub(super) fn query_digest(query: impl Serialize) -> Result<String> {
    let json = serde_json::to_vec(&query).map_err(|_| SecretError::Invalid)?;
    Ok(format!("{:x}", Sha256::digest(json)))
}

pub(super) fn decode_cursor<T: DeserializeOwned>(after: &str, query: &str) -> Result<T> {
    if after.len() > 1024 {
        return Err(SecretError::Invalid);
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(after)
        .map_err(|_| SecretError::Invalid)?;
    let cursor: Cursor<T> = serde_json::from_slice(&bytes).map_err(|_| SecretError::Invalid)?;
    if cursor.query != query {
        return Err(SecretError::Invalid);
    }
    Ok(cursor.id)
}

fn list_position(after: Option<&str>, query: &str) -> Result<String> {
    let Some(after) = after else {
        return Ok(String::new());
    };
    let id: String = decode_cursor(after, query)?;
    crate::secrets::validate_id(&id)?;
    Ok(id)
}

pub(super) fn encode_cursor<T: Serialize>(query: String, id: T) -> Result<String> {
    let bytes = serde_json::to_vec(&Cursor { query, id }).map_err(|_| SecretError::Invalid)?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}
pub(super) fn list(
    connection: &Connection,
    device: &str,
    creator: &str,
    asked: &ListParams,
    clock: Option<&ClockReadSource>,
) -> Result<MetadataPage> {
    let filters = filters(asked)?;
    if asked.scope.task_attachments {
        authorize(connection, &asked.scope)?;
        return task_metadata::list(connection, device, creator, asked, filters);
    }
    let (ids, requests) = filters;
    let hash = query_hash(asked)?;
    let after = list_position(asked.after.as_deref(), &hash)?;
    authorize(connection, &asked.scope)?;
    if asked.include_environment && !super::membership::clean(connection)? {
        return Err(SecretError::Unavailable);
    }
    let (owner, conversation, generation, draft) = stage_values(asked.scope.stage.as_ref());
    // Authorization pins the SQLite view before we copy its clock calibration.
    let clock = clock.map(ClockReadSource::snapshot);
    let time = ReadTime::inspect_snapshot(connection, clock.as_ref(), now())?;
    let server_now = time.server_now();
    let (inherited, overridden_names) = inherited_environment(connection, device, asked, &time)?;
    let sql = format!("SELECT {} FROM secret_records WHERE stage_kind='thread' AND device_id=?1 AND creator=?2 AND id>?3 AND (
        (grant_scope='project' AND grant_project_id=?4)
        OR (grant_scope='environment' AND (
            grant_environment_id=?12 OR (grant_environment_id=?14
                AND name NOT IN (SELECT value FROM json_each(?13)))))
        OR (grant_scope='agent' AND ?5!='' AND ((stage_owner_id=?5 AND stage_conversation_id=?6 AND stage_generation=?7 AND stage_draft_id IS ?8)
            OR EXISTS(SELECT 1 FROM secret_final_bindings b WHERE b.secret_id=secret_records.id AND b.project_id=?4 AND b.owner_id=?5 AND b.conversation_id=?6 AND b.generation=?7))))
        AND (json_array_length(?9)=0 OR id IN (SELECT value FROM json_each(?9))) AND (json_array_length(?10)=0 OR upload_request_id IN (SELECT value FROM json_each(?10))) ORDER BY id LIMIT ?11", records::COLUMNS);
    let mut statement = connection.prepare(&sql)?;
    let mut records = statement
        .query_map(
            params![
                device,
                creator,
                after,
                asked.scope.project_id,
                owner,
                conversation,
                generation,
                draft,
                ids,
                requests,
                asked.limit as i64 + 1,
                asked.scope.environment_id.as_deref().unwrap_or(""),
                overridden_names,
                inherited
            ],
            records::from_row,
        )?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for record in &mut records {
        records::validate_loaded(record)?;
        resolve_binding(connection, record, asked.scope.stage.as_ref())?;
    }
    let secrets = records
        .iter()
        .map(|record| SecretMetadata::from_record(record, server_now))
        .collect();
    metadata_page(secrets, server_now, asked.limit, hash)
}

fn inherited_environment(
    connection: &Connection,
    device: &str,
    asked: &ListParams,
    time: &ReadTime<'_>,
) -> Result<(Option<String>, String)> {
    let project = &asked.scope.project_id;
    let environment = if asked.include_environment {
        super::membership::current_environment(connection, project)?
    } else {
        None
    };
    let names = if environment.is_some() {
        let names = eligibility::overrides(
            connection,
            device,
            OverrideScope::Project(project),
            None,
            time,
        )?;
        serde_json::to_string(&names).map_err(|_| SecretError::Invalid)?
    } else {
        "[]".into()
    };
    Ok((environment, names))
}

fn metadata_page(
    mut secrets: Vec<SecretMetadata>,
    server_now: i64,
    limit: usize,
    hash: String,
) -> Result<MetadataPage> {
    let has_more = secrets.len() > limit;
    secrets.truncate(limit);
    let next = if has_more {
        secrets
            .last()
            .map(|record| encode_cursor(hash, record.secret_id.clone()))
            .transpose()?
    } else {
        None
    };
    Ok(MetadataPage {
        secrets,
        server_now,
        next,
    })
}

pub(super) fn resolve_binding(
    connection: &Connection,
    record: &mut crate::secrets::SecretRecord,
    stage: Option<&StageContext>,
) -> Result<()> {
    if stage.is_some_and(|stage| stage.draft_id.is_some()) {
        return Ok(());
    }
    let binding: Option<(String,String,String,String)> = connection.query_row(
        "SELECT owner_id,agent_id,conversation_id,generation FROM secret_final_bindings WHERE secret_id=?1",
        [&record.context.id], |row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?))).optional()?;
    if let Some((owner, agent, conversation, generation)) = binding {
        record.context.stage = StageContext {
            owner_id: owner,
            conversation_id: conversation.clone(),
            generation: generation.clone(),
            draft_id: None,
        };
        if matches!(
            record.context.grant,
            crate::secrets::GrantScope::Agent { .. }
        ) {
            record.context.grant = crate::secrets::GrantScope::Agent {
                agent_id: agent,
                conversation_id: conversation,
                generation,
            };
        }
    }
    Ok(())
}

fn audit(
    connection: &Connection,
    device: &str,
    creator: &str,
    asked: &AuditParams,
) -> Result<AuditPage> {
    if !(1..=100).contains(&asked.limit) {
        return Err(SecretError::Invalid);
    }
    asked.scope.require_grant_selector()?;
    if asked.scope.task_attachments {
        return task_metadata::audit(connection, device, asked);
    }
    let AuditPosition::Legacy(after) = asked.after else {
        return Err(SecretError::Invalid);
    };
    if after < 0 {
        return Err(SecretError::Invalid);
    }
    let query = ListParams {
        include_environment: false,
        scope: asked.scope.clone(),
        secret_ids: vec![asked.secret_id.clone()],
        request_ids: vec![],
        after: None,
        limit: 1,
    };
    if list(connection, device, creator, &query, None)?
        .secrets
        .is_empty()
    {
        return Err(SecretError::Unavailable);
    }
    let mut statement=connection.prepare("SELECT sequence,secret_id,creator,project_id,owner_id,agent_id,conversation_id,generation,session_incarnation,request_id,occurred_at,outcome,attempt_count,last_occurred_at,environment_id FROM secret_audit WHERE secret_id=?1 AND sequence>?2 ORDER BY sequence LIMIT ?3")?;
    let mut events = statement
        .query_map(
            params![asked.secret_id, after, asked.limit as i64 + 1],
            super::audit::audit_row,
        )?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let has_more = events.len() > asked.limit;
    events.truncate(asked.limit);
    let next = if has_more {
        events
            .last()
            .map(|event| AuditPosition::Legacy(event.sequence))
    } else {
        None
    };
    Ok(AuditPage {
        events: events.into_iter().map(AuditEvent::Legacy).collect(),
        server_now: now(),
        next,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::GrantScope;
    use crate::store::{secrets::tests::record, Store};

    fn params() -> ListParams {
        ListParams {
            include_environment: false,
            scope: SecretScope {
                task_attachments: false,
                task_stage: None,
                environment_id: None,
                project_id: "project-a".into(),
                stage: None,
            },
            secret_ids: vec![],
            request_ids: vec![],
            after: None,
            limit: 1,
        }
    }
    fn project(store: &Store, id: &str) {
        super::super::seed_current_project_for_test(store, id);

        store
            .writer_for_test()
            .execute(
                "INSERT INTO device_project_ids(path,project_id) VALUES (?1,?2)",
                params![format!("/synthetic/{id}"), id],
            )
            .unwrap();
    }

    #[test]
    fn metadata_read_finishes_while_writer_holds_secret_clock() {
        use crate::secrets::clock::SystemClock;
        use std::sync::{mpsc, Arc, Mutex};
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        project(&store, "project-a");
        let writer = store.writer();
        let highwater = now() + 3600;
        let clock = Arc::new(Mutex::new(ClockState::new(
            Arc::new(SystemClock::default()),
            highwater,
        )));
        writer.register_secret_clock(&clock);

        let mut connection = store.read_pool().try_acquire().unwrap();
        let asked = ListParams {
            include_environment: true,
            ..params()
        };
        let (send, receive) = mpsc::channel();
        let result = std::thread::scope(|scope| {
            let _clock = clock.lock().unwrap();
            writer.durable_transaction(|_| {
                scope.spawn(move || {
                    let page = connection
                        .read(|read| read.secret_metadata_page("device", "device_user", &asked))
                        .unwrap();
                    send.send(page).unwrap();
                });
                Ok(receive.recv_timeout(Duration::from_secs(2)))
            })
        });

        let page = result
            .unwrap()
            .expect("read should finish while the writer holds the secret clock")
            .unwrap();
        assert_eq!(page.server_now, highwater);
    }

    #[test]
    fn metadata_scopes_reject_noncanonical_drafts_empty_and_oversize_context() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        project(&store, "project-a");
        let mut asked = params();
        asked.scope.stage = Some(StageContext {
            owner_id: "project-a".into(),
            conversation_id: "provisional".into(),
            generation: "provisional".into(),
            draft_id: Some("not-a-uuid".into()),
        });
        assert!(matches!(
            store
                .writer()
                .secret_metadata_page("device", "device_user", &asked),
            Err(SecretError::Invalid)
        ));
        asked.scope.stage.as_mut().unwrap().draft_id = Some(uuid::Uuid::new_v4().to_string());
        asked.scope.stage.as_mut().unwrap().generation.clear();
        assert!(matches!(
            store
                .writer()
                .secret_metadata_page("device", "device_user", &asked),
            Err(SecretError::Invalid)
        ));
        asked.scope.stage = None;
        asked.scope.project_id = "p".repeat(129);
        assert!(matches!(
            store
                .writer()
                .secret_metadata_page("device", "device_user", &asked),
            Err(SecretError::Invalid)
        ));
    }

    #[test]
    fn timeout_lookup_by_request_and_scoped_paging_return_only_allowlisted_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        project(&store, "project-a");
        let mut first = record(
            "device_user",
            GrantScope::Project {
                project_id: "project-a".into(),
            },
        );
        first.context.id = "sec_00000000-0000-4000-8000-000000000001".into();
        let mut second = record("device_user", first.context.grant.clone());
        second.context.id = "sec_00000000-0000-4000-8000-000000000002".into();
        for value in [&first, &second] {
            store.writer().secrets_stage(value).unwrap();
        }
        let mut asked = params();
        let page = store
            .writer()
            .secret_metadata_page("synthetic-device", "device_user", &asked)
            .unwrap();
        assert_eq!(page.secrets.len(), 1);
        assert_eq!(page.secrets[0].secret_id, first.context.id);
        asked.after = page.next;
        let page = store
            .writer()
            .secret_metadata_page("synthetic-device", "device_user", &asked)
            .unwrap();
        assert_eq!(page.secrets[0].secret_id, second.context.id);
        assert!(page.next.is_none());
        asked.after = None;
        asked.request_ids = vec![first.upload_request_id.clone()];
        let page = store
            .writer()
            .secret_metadata_page("synthetic-device", "device_user", &asked)
            .unwrap();
        assert_eq!(page.secrets[0].secret_id, first.context.id);
        let wire = serde_json::to_value(&page).unwrap();
        for forbidden in ["upload_digest", "blob_present", "sealed_payload", "value"] {
            assert!(!wire.to_string().contains(forbidden));
        }
    }
    #[test]
    fn bound_provisional_metadata_projects_final_recipient_and_generation_is_rechecked() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        project(&store, "project-a");
        let mut agent = crate::agent::Agent::new(
            "synthetic-agent",
            "synthetic-owner",
            crate::models::ModelChoice::default(),
            1,
            "2026-11-05T00:00:00Z",
        );
        store.writer_for_test().execute("INSERT INTO device_owner_projects(owner_id,project_path) VALUES ('synthetic-owner','/synthetic/project-a')",[]).unwrap();
        store
            .writer_for_test()
            .execute(
                "INSERT INTO agents(id,owner_id,ordinal,record) VALUES (?1,?2,1,?3)",
                params![
                    agent.id,
                    agent.owner_id,
                    serde_json::to_string(&agent).unwrap()
                ],
            )
            .unwrap();
        let mut secret = record(
            "device_user",
            crate::secrets::GrantScope::Agent {
                agent_id: "draft-agent".into(),
                conversation_id: "draft-conversation".into(),
                generation: "draft-generation".into(),
            },
        );
        secret.context.stage.draft_id = Some(uuid::Uuid::new_v4().to_string());
        store.writer().secrets_stage(&secret).unwrap();
        store.writer_for_test().execute("INSERT INTO secret_final_bindings(secret_id,operation_id,project_id,owner_id,agent_id,conversation_id,generation) VALUES (?1,'synthetic-operation','project-a',?2,?3,?3,?4)",params![secret.context.id,agent.owner_id,agent.id,agent.thread.id]).unwrap();
        let mut asked = params();
        asked.scope.stage = Some(StageContext {
            owner_id: agent.owner_id.clone(),
            conversation_id: agent.id.clone(),
            generation: agent.thread.id.clone(),
            draft_id: None,
        });
        let page = store
            .writer()
            .secret_metadata_page("synthetic-device", "device_user", &asked)
            .unwrap();
        assert_eq!(page.secrets.len(), 1);
        let crate::api::v1::secrets::WireStageContext::Thread(stage) = &page.secrets[0].scope
        else {
            panic!("legacy selector returned a task stage");
        };
        assert_eq!(stage.generation, agent.thread.id);
        assert_eq!(stage.draft_id, None);
        let event = store.writer().secret_metadata_resolve(&secret).unwrap();
        assert_eq!(event.context.stage.generation, agent.thread.id);
        agent.thread.id = uuid::Uuid::new_v4().to_string();
        store
            .writer_for_test()
            .execute(
                "UPDATE agents SET record=?2 WHERE id=?1",
                params![agent.id, serde_json::to_string(&agent).unwrap()],
            )
            .unwrap();
        assert!(matches!(
            store
                .writer()
                .secret_metadata_page("synthetic-device", "device_user", &asked),
            Err(SecretError::Unavailable)
        ));
        let project_secret = record(
            "device_user",
            GrantScope::Project {
                project_id: "project-a".into(),
            },
        );
        store.writer().secrets_stage(&project_secret).unwrap();
        store
            .writer_for_test()
            .execute("DELETE FROM agents WHERE id=?1", [agent.id])
            .unwrap();
        let page = store
            .writer()
            .secret_metadata_page("synthetic-device", "device_user", &params())
            .unwrap();
        assert_eq!(page.secrets[0].secret_id, project_secret.context.id);
    }

    #[test]
    fn lifecycle_audit_is_atomic_metadata_only_and_retries_do_not_duplicate_facts() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        project(&store, "project-a");
        let secret = record(
            "device_user",
            GrantScope::Project {
                project_id: "project-a".into(),
            },
        );
        store.writer().secrets_stage(&secret).unwrap();
        for _ in 0..2 {
            store
                .writer()
                .secrets_attach(
                    std::slice::from_ref(&secret.context.id),
                    "synthetic-operation",
                    secret.created_at + 1,
                )
                .unwrap();
        }
        for _ in 0..2 {
            store
                .writer()
                .secrets_revoke(&secret.context.id, secret.created_at + 2)
                .unwrap();
        }
        let asked = AuditParams {
            scope: params().scope,
            secret_id: secret.context.id.clone(),
            after: Default::default(),
            limit: 100,
        };
        let audit = store
            .writer()
            .secret_metadata_audit("synthetic-device", "device_user", &asked)
            .unwrap();
        let events: Vec<_> = audit
            .events
            .iter()
            .map(|event| match event {
                AuditEvent::Legacy(event) => event,
                _ => panic!("unexpected audit shape for a legacy selector"),
            })
            .collect();
        assert_eq!(
            events
                .iter()
                .map(|event| event.outcome.as_str())
                .collect::<Vec<_>>(),
            vec!["created", "attached", "revoked"]
        );
        assert!(events
            .windows(2)
            .all(|pair| pair[0].sequence < pair[1].sequence));
        let wire = serde_json::to_string(&audit).unwrap();
        assert!(!wire.contains("TEST_ONLY_TOKEN"));
        assert!(!wire.contains("upload_digest"));
        assert!(store
            .writer()
            .secret_audit_page(&secret.context.id, 0, 100)
            .unwrap()
            .is_empty());
        assert!(store
            .writer()
            .secret_audit_summary(&secret.context.id)
            .unwrap()
            .is_none());
    }

    #[test]
    fn cursors_are_scoped_and_limits_and_other_creators_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        project(&store, "project-a");
        project(&store, "project-b");
        for _ in 0..2 {
            store
                .writer()
                .secrets_stage(&record(
                    "device_user",
                    GrantScope::Project {
                        project_id: "project-a".into(),
                    },
                ))
                .unwrap();
        }
        let mut asked = params();
        let page = store
            .writer()
            .secret_metadata_page("synthetic-device", "device_user", &asked)
            .unwrap();
        assert!(store
            .writer()
            .secret_metadata_page("synthetic-device", "other-user", &asked)
            .unwrap()
            .secrets
            .is_empty());
        asked.after = page.next;
        asked.scope.project_id = "project-b".into();
        assert!(matches!(
            store
                .writer()
                .secret_metadata_page("synthetic-device", "device_user", &asked),
            Err(SecretError::Invalid)
        ));
        asked = params();
        asked.limit = 101;
        assert!(matches!(
            store
                .writer()
                .secret_metadata_page("synthetic-device", "device_user", &asked),
            Err(SecretError::Invalid)
        ));
    }
}
