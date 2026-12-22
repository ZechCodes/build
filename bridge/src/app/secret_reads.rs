//! Authenticated metadata reads use the shared bounded SQL executor.
use super::{AppState, DeferredWork, VerbReply};
use crate::api::v1::secrets::{
    AuditPage, AuditParams, AuditRequest, ListParams, ManagementAuditParams, ManagementRollout,
    MetadataPage, ScopedRequest,
};
use crate::api::v1::{answer, Answer};
use crate::api::{self, ApiError};
use crate::execution::{session::RequestContext, CallContext};
use crate::secrets::{SecretError, SecretService};
use crate::store::secrets::inventory::{InventoryPage, InventoryQuery};
use crate::store::{ReadConnection, ReadTransaction, StoreWriter};
use crate::transport::Frame;
use serde_json::Value;
use std::sync::Arc;

pub(in crate::app) struct SecretReadService {
    device: Option<String>,
    admission: Option<Arc<crate::update::AdmissionGate>>,
    management: ManagementRollout,
}

/// Prepared under application state, then invoked off-lock on the read lane or
/// its writer fallback. The request proves device-user authority on either carrier.
pub struct SecretInventoryReader {
    reads: SecretReadService,
    secrets: Option<SecretService>,
}

impl SecretInventoryReader {
    pub fn read(
        &self,
        request: &RequestContext,
        query: &InventoryQuery,
        connection: Option<&mut ReadConnection>,
    ) -> Result<InventoryPage, ApiError> {
        self.read_with_context(&CallContext::from_request(request), query, connection)
    }

    fn read_with_context(
        &self,
        context: &CallContext,
        query: &InventoryQuery,
        connection: Option<&mut ReadConnection>,
    ) -> Result<InventoryPage, ApiError> {
        self.reads.authorize_management(context)?;
        let _lease = self.reads.admit()?;
        let result = self
            .secrets
            .as_ref()
            .ok_or_else(|| ApiError::unavailable("secret_unavailable"))?
            .inventory_page(query, connection);
        self.reads.authorize_management(context)?;
        result.map_err(read_error)
    }

    pub(in crate::app) fn call(
        &self,
        context: &CallContext,
        frame: Frame,
        mut connection: Option<ReadConnection>,
    ) -> Value {
        let result = (|| {
            self.reads.management.require()?;
            let query = api::v1::parse_params(&frame.payload["params"])?;
            to_value(self.read_with_context(context, &query, connection.as_mut())?)
        })();
        api::reply(frame.payload["id"].clone(), result)
    }
}

impl AppState {
    pub fn secret_inventory_reader(&self) -> SecretInventoryReader {
        SecretInventoryReader {
            reads: self.secret_read_service(),
            secrets: self.secret_service(),
        }
    }
    pub(in crate::app) fn secret_read_service(&self) -> SecretReadService {
        SecretReadService {
            device: self
                .secret_service()
                .map(|service| service.device_id().to_owned()),
            admission: self.update_admission(),
            management: self.secret_management,
        }
    }
    pub(crate) fn secret_inventory(
        &mut self,
        context: &CallContext,
        query: InventoryQuery,
    ) -> Result<Answer<InventoryPage>, ApiError> {
        let reader = self.secret_inventory_reader();
        reader.reads.authorize_management(context)?;
        let context = context.clone();
        let work = DeferredWork::External(Box::new(move || {
            reader
                .read_with_context(&context, &query, None)
                .and_then(to_value)
                .map_err(|error| error.message().to_owned())
        }));
        answer(Ok(VerbReply::deferred(work)))
    }
    pub(crate) fn secret_list(
        &mut self,
        context: Option<&CallContext>,
        params: ListParams,
    ) -> Result<Answer<MetadataPage>, ApiError> {
        let context = context.ok_or_else(|| ApiError::unavailable("unauthorized"))?;
        let (device, creator) = self
            .secret_user_context(context)
            .map_err(ApiError::classify)?;
        let context = context.clone();
        self.authorize_secret_scope(&params.scope)?;
        let writer = self.secret_metadata_writer()?;
        let work = DeferredWork::External(Box::new(move || {
            if !context.execution_is_live() {
                return Err("unauthorized".into());
            }
            writer
                .secret_metadata_page(&device, &creator, &params)
                .map_err(read_error)
                .and_then(to_value)
                .map_err(|error| error.message().to_owned())
        }));
        answer(Ok(VerbReply::deferred(work)))
    }
    pub(crate) fn secret_audit(
        &mut self,
        context: Option<&CallContext>,
        params: AuditParams,
    ) -> Result<Answer<AuditPage>, ApiError> {
        let context = context.ok_or_else(|| ApiError::unavailable("unauthorized"))?;
        let (device, creator) = self
            .secret_user_context(context)
            .map_err(ApiError::classify)?;
        let context = context.clone();
        self.authorize_secret_scope(&params.scope)?;
        let writer = self.secret_metadata_writer()?;
        let work = DeferredWork::External(Box::new(move || {
            if !context.execution_is_live() {
                return Err("unauthorized".into());
            }
            writer
                .secret_metadata_audit(&device, &creator, &params)
                .map_err(read_error)
                .and_then(to_value)
                .map_err(|error| error.message().to_owned())
        }));
        answer(Ok(VerbReply::deferred(work)))
    }
    pub(crate) fn secret_management_audit(
        &mut self,
        context: &CallContext,
        params: ManagementAuditParams,
    ) -> Result<Answer<AuditPage>, ApiError> {
        let reads = self.secret_read_service();
        let device = reads.authorize_management(context)?.to_owned();
        let context = context.clone();
        let writer = self.secret_metadata_writer()?;
        let work = DeferredWork::External(Box::new(move || {
            let result = (|| {
                reads.authorize_management(&context)?;
                let _lease = reads.admit()?;
                let result = writer.secret_management_audit(&device, "device_user", &params);
                reads.authorize_management(&context)?;
                to_value(result.map_err(read_error)?)
            })();
            result.map_err(|error: ApiError| error.message().to_owned())
        }));
        answer(Ok(VerbReply::deferred(work)))
    }
    fn secret_metadata_writer(&self) -> Result<StoreWriter, ApiError> {
        self.store
            .as_ref()
            .map(|store| store.writer())
            .ok_or_else(|| ApiError::unavailable("secret_unavailable"))
    }
}

fn to_value<T: serde::Serialize>(value: T) -> Result<Value, ApiError> {
    serde_json::to_value(value).map_err(|_| ApiError::internal("secret metadata serialization"))
}
fn read_error(error: SecretError) -> ApiError {
    match error {
        SecretError::Invalid => ApiError::invalid_params("secret_invalid"),
        _ => ApiError::unavailable("secret_unavailable"),
    }
}

impl SecretReadService {
    pub(in crate::app) fn task_detail(
        &self,
        reads: &super::read_context::ReadService,
        sender: &CallContext,
        frame: Frame,
        connection: Option<ReadConnection>,
    ) -> Value {
        let id = frame.payload["id"].clone();
        if let Err(error) = self.authorize(sender) {
            return api::reply(id, Err(error));
        }
        let answer = reads.call(frame, connection);
        match self.authorize(sender) {
            Ok(_) => answer,
            Err(error) => api::reply(id, Err(error)),
        }
    }

    fn authorize(&self, sender: &CallContext) -> Result<&str, ApiError> {
        if !sender.read_is_live() {
            return Err(ApiError::unavailable("request authorization has ended"));
        }
        self.device
            .as_deref()
            .ok_or_else(|| ApiError::unavailable("secret_unavailable"))
    }

    fn authorize_management(&self, sender: &CallContext) -> Result<&str, ApiError> {
        let device = self.authorize(sender)?;
        authorize_management_device(sender, device)?;
        Ok(device)
    }

    fn admit(&self) -> Result<Option<crate::update::AdmissionLease>, ApiError> {
        self.admission
            .as_ref()
            .map(|gate| {
                gate.try_enter_read()
                    .ok_or_else(|| ApiError::busy("bridge update handoff in progress"))
            })
            .transpose()
    }

    pub(in crate::app) fn call(
        &self,
        sender: &CallContext,
        frame: Frame,
        mut connection: Option<ReadConnection>,
    ) -> Value {
        let id = frame.payload.get("id").cloned().unwrap_or(Value::Null);
        let result = self.read(sender, &frame.payload, connection.as_mut());
        api::reply(id, result)
    }
    fn read(
        &self,
        sender: &CallContext,
        payload: &Value,
        connection: Option<&mut ReadConnection>,
    ) -> Result<Value, ApiError> {
        let device = self.authorize(sender)?;
        let _lease = self.admit()?;
        let method = payload["method"].as_str().unwrap_or("");
        let params = api::v1::normalize_read_params(method, &payload["params"])?;
        let query = SecretQuery::parse(method, &params)?;
        if matches!(&query, SecretQuery::Audit(ScopedRequest::Management(_))) {
            self.management.require()?;
            authorize_management_device(sender, device)?;
        }
        let connection = connection.ok_or_else(|| ApiError::unavailable("secret_unavailable"))?;
        let result = connection
            .read(|read| query.run(read, device))
            .map_err(|_| ApiError::unavailable("secret_unavailable"))??;
        if !sender.read_is_live() {
            return Err(ApiError::unavailable("request authorization has ended"));
        }
        api::v1::check_read_result(method, result)
    }
}

fn authorize_management_device(sender: &CallContext, device: &str) -> Result<(), ApiError> {
    if sender.is_verified_device(device) {
        Ok(())
    } else {
        Err(ApiError::unavailable("secret_unavailable"))
    }
}

enum SecretQuery {
    List(ListParams),
    Audit(AuditRequest),
}

impl SecretQuery {
    fn parse(method: &str, params: &Value) -> Result<Self, ApiError> {
        match method {
            "secrets.list" => api::v1::parse_params(params).map(Self::List),
            "secrets.audit" => api::v1::parse_params(params).map(Self::Audit),
            _ => Err(ApiError::unknown_method(method)),
        }
    }

    fn run(self, read: &ReadTransaction<'_>, device: &str) -> Result<Value, ApiError> {
        let principal = "device_user";
        match self {
            Self::List(params) => to_value(
                read.secret_metadata_page(device, principal, &params)
                    .map_err(read_error)?,
            ),
            Self::Audit(ScopedRequest::Legacy(params)) => to_value(
                read.secret_metadata_audit(device, principal, &params)
                    .map_err(read_error)?,
            ),
            Self::Audit(ScopedRequest::Management(params)) => to_value(
                read.secret_management_audit(device, principal, &params)
                    .map_err(read_error)?,
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::execution::session::{
        ClientSessions, DeliveryError, EncodedEvent, HttpIdentity, Opening, ReplySink,
        VerifiedCaller,
    };
    use crate::secrets::GrantScope;
    use crate::store::Store;
    use serde_json::json;
    struct Sink;
    impl ReplySink for Sink {
        fn try_send(&self, _: EncodedEvent) -> Result<(), DeliveryError> {
            Ok(())
        }
    }

    #[test]
    fn management_authority_requires_a_live_verified_device() {
        let reads = SecretReadService {
            device: Some("fixture-device".into()),
            admission: None,
            management: ManagementRollout::default(),
        };
        let sessions = ClientSessions::new("fixture-epoch");
        let session = sessions
            .open(VerifiedCaller::verified_relay(
                "fixture-device",
                Opening::new(),
            ))
            .unwrap();
        let request = sessions.request(&session, Arc::new(Sink), None).unwrap();
        let caller = CallContext::from_request(&request);
        assert_eq!(
            reads.authorize_management(&caller).unwrap(),
            "fixture-device"
        );
        assert!(authorize_management_device(&caller, "fixture-other-device").is_err());

        let internal = CallContext::legacy("internal", Opening::new(), Arc::new(|_| true));
        assert!(reads.authorize_management(&internal).is_err());
        session.opening().invalidate();
        assert!(reads.authorize_management(&caller).is_err());
    }

    #[tokio::test]
    async fn inventory_requires_a_live_device_request_on_both_read_paths() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        crate::store::secrets::seed_current_project_for_test(&store, "fixture-project");
        let agent = crate::agent::Agent::new(
            "fixture-agent",
            "fixture-owner",
            crate::models::ModelChoice::default(),
            1,
            "2026-12-05T00:00:00Z",
        );
        store.writer_for_test().execute_batch(
            "INSERT INTO device_project_ids(path,project_id) VALUES ('fixture-path','fixture-project');
             INSERT INTO device_owner_projects(owner_id,project_path) VALUES ('fixture-owner','fixture-path')",
        ).unwrap();
        store
            .writer_for_test()
            .execute(
                "INSERT INTO agents(id,owner_id,ordinal,record) VALUES (?1,?2,1,?3)",
                rusqlite::params![
                    agent.id,
                    agent.owner_id,
                    serde_json::to_string(&agent).unwrap()
                ],
            )
            .unwrap();
        let reader = SecretInventoryReader {
            reads: SecretReadService {
                device: Some("fixture-device".into()),
                admission: None,
                management: ManagementRollout::default(),
            },
            secrets: Some(
                SecretService::open(dir.path(), "fixture-device", store.writer()).unwrap(),
            ),
        };
        let sessions = ClientSessions::new("fixture-epoch");
        let query = InventoryQuery::Agent {
            project_id: "fixture-project".into(),
            owner_id: agent.owner_id.clone(),
            agent_id: agent.id.clone(),
            conversation_id: agent.conversation_id().into(),
            generation: agent.thread.id.clone(),
            include_environment: true,
            include_task_attachments: true,
            secret_ids: None,
            limit: 1,
            after: None,
        };
        let session = sessions
            .open(VerifiedCaller::verified_relay(
                "fixture-device",
                Opening::new(),
            ))
            .unwrap();
        let request = sessions.request(&session, Arc::new(Sink), None).unwrap();
        let mut connection = store.read_pool().acquire().await;
        let remote = reader
            .read(&request, &query, Some(&mut connection))
            .unwrap();
        let fallback = reader.read(&request, &query, None).unwrap();
        assert_eq!(remote.basis, fallback.basis);

        let wrong = sessions
            .open(VerifiedCaller::verified_relay(
                "wrong-fixture-device",
                Opening::new(),
            ))
            .unwrap();
        let wrong = sessions.request(&wrong, Arc::new(Sink), None).unwrap();
        assert_eq!(
            reader.read(&wrong, &query, None).err().unwrap().code(),
            "unavailable"
        );

        let retire = session.opening().clone();
        connection.observe_transactions(move |_, _, _| retire.invalidate());
        assert_eq!(
            reader
                .read(&request, &query, Some(&mut connection))
                .err()
                .unwrap()
                .code(),
            "unavailable"
        );
        assert_eq!(
            reader.read(&request, &query, None).err().unwrap().code(),
            "unavailable"
        );
    }

    #[tokio::test]
    async fn http_and_webrtc_read_authority_match_and_retired_contexts_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        store.writer_for_test().execute("INSERT INTO device_project_ids(path,project_id) VALUES ('/synthetic/project','project-a')",[]).unwrap();
        crate::store::secrets::seed_current_project_for_test(&store, "project-a");
        for (path, owner) in [
            ("/synthetic/project", "synthetic-owner-a"),
            ("/synthetic/project", "synthetic-owner-b"),
        ] {
            store
                .writer_for_test()
                .execute(
                    "INSERT INTO device_owner_projects(owner_id,project_path) VALUES (?1,?2)",
                    rusqlite::params![owner, path],
                )
                .unwrap();
        }
        let agent_a = crate::agent::Agent::new(
            "synthetic-agent-a",
            "synthetic-owner-a",
            crate::models::ModelChoice::default(),
            1,
            "2026-11-06T00:00:00Z",
        );
        let agent_b = crate::agent::Agent::new(
            "synthetic-agent-b",
            "synthetic-owner-b",
            crate::models::ModelChoice::default(),
            2,
            "2026-11-06T00:00:00Z",
        );
        for agent in [&agent_a, &agent_b] {
            store
                .writer_for_test()
                .execute(
                    "INSERT INTO agents(id,owner_id,ordinal,record) VALUES (?1,?2,?3,?4)",
                    rusqlite::params![
                        agent.id,
                        agent.owner_id,
                        agent.ordinal,
                        serde_json::to_string(agent).unwrap()
                    ],
                )
                .unwrap();
        }
        let secret = crate::secrets::SecretRecord {
            context: crate::secrets::SecretContext {
                id: format!("sec_{}", uuid::Uuid::new_v4()),
                device_id: "synthetic-device".into(),
                creator: "device_user".into(),
                name: "SYNTHETIC_TOKEN".into(),
                ttl_seconds: None,
                grant: GrantScope::Project {
                    project_id: "project-a".into(),
                },
                stage: crate::secrets::StageContext {
                    owner_id: "synthetic-owner".into(),
                    conversation_id: "synthetic-conversation".into(),
                    generation: "synthetic-generation".into(),
                    draft_id: None,
                },
            },
            created_at: 1_800_000_000,
            attached_at: None,
            expires_at: None,
            revoked_at: None,
            revocation_reason: None,
            revision: 1,
            message_operation_id: None,
            upload_request_id: uuid::Uuid::new_v4().to_string(),
            upload_digest: "ab".repeat(32),
            blob_present: true,
        };
        store.writer().secrets_stage(&secret).unwrap();
        let mut agent_secret = secret.clone();
        agent_secret.context.id = format!("sec_{}", uuid::Uuid::new_v4());
        agent_secret.context.grant = GrantScope::Agent {
            agent_id: agent_a.id.clone(),
            conversation_id: agent_a.conversation_id().to_string(),
            generation: agent_a.thread.id.clone(),
        };
        agent_secret.context.stage = crate::secrets::StageContext {
            owner_id: agent_a.owner_id.clone(),
            conversation_id: agent_a.conversation_id().to_string(),
            generation: agent_a.thread.id.clone(),
            draft_id: None,
        };
        agent_secret.upload_request_id = uuid::Uuid::new_v4().to_string();
        store.writer().secrets_stage(&agent_secret).unwrap();
        let service = SecretReadService {
            device: Some("synthetic-device".into()),
            admission: None,
            management: ManagementRollout::default(),
        };
        let sessions = ClientSessions::new("synthetic-epoch");
        let http = VerifiedCaller::verified_http(
            HttpIdentity {
                issuer: "https://synthetic.example".into(),
                account_id: "synthetic-owner".into(),
                device_id: "synthetic-device".into(),
                family_id: "synthetic-family".into(),
                origin: "https://synthetic.example".into(),
                endpoint_epoch: "synthetic-endpoint".into(),
                authorization_epoch: 1,
            },
            tokio::time::Instant::now() + std::time::Duration::from_secs(60),
            Arc::new(|| true),
        );
        let webrtc = VerifiedCaller::verified_relay("synthetic-device", Opening::new());
        let mut accepted = Vec::new();
        let mut audits = Vec::new();
        let mut wrong_project_denials = Vec::new();
        let mut cross_conversation_denials = Vec::new();
        for caller in [http, webrtc] {
            let session = sessions.open(caller).unwrap();
            let request = sessions.request(&session, Arc::new(Sink), None).unwrap();
            let context = CallContext::from_request(&request);
            let payload = json!({"method":"secrets.list","params":{"scope":{"project_id":"project-a"},"secret_ids":[secret.context.id]}});
            let mut connection = store.read_pool().acquire().await;
            let result = service
                .read(&context, &payload, Some(&mut connection))
                .unwrap();
            accepted.push(result["secrets"].clone());
            let audit = json!({"method":"secrets.audit","params":{"scope":{"project_id":"project-a"},"secret_id":secret.context.id}});
            audits.push(
                service
                    .read(&context, &audit, Some(&mut connection))
                    .unwrap(),
            );
            let wrong_project = json!({"method":"secrets.list","params":{"scope":{"project_id":"wrong-project"},"secret_ids":[secret.context.id]}});
            wrong_project_denials.push(
                service
                    .read(&context, &wrong_project, Some(&mut connection))
                    .err()
                    .unwrap()
                    .code()
                    .to_string(),
            );
            let cross_conversation = json!({"method":"secrets.list","params":{"scope":{"project_id":"project-a","stage":{"owner_id":agent_b.owner_id,"conversation_id":agent_b.conversation_id(),"generation":agent_b.thread.id}},"secret_ids":[agent_secret.context.id]}});
            let cross = service
                .read(&context, &cross_conversation, Some(&mut connection))
                .unwrap();
            assert_eq!(cross["secrets"], json!([]));
            cross_conversation_denials.push(cross);
            sessions.close(&session);
            assert_eq!(
                service
                    .read(&context, &payload, Some(&mut connection))
                    .err()
                    .unwrap()
                    .code(),
                "unavailable"
            );
        }
        // Independent reads can sample different seconds; compare all other metadata exactly.
        for reply in audits.iter_mut().chain(&mut cross_conversation_denials) {
            assert!(reply
                .as_object_mut()
                .unwrap()
                .remove("server_now")
                .unwrap()
                .is_i64());
        }
        assert_eq!(accepted[0], accepted[1]);
        assert_eq!(accepted[0][0]["secret_id"], secret.context.id);
        assert_eq!(audits[0], audits[1]);
        assert_eq!(wrong_project_denials, ["unavailable", "unavailable"]);
        assert_eq!(cross_conversation_denials[0], cross_conversation_denials[1]);
    }
}
