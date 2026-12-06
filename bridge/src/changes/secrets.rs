//! Metadata invalidations are independent of conversation fact publication.
use super::*;

#[derive(Default)]
pub(crate) struct SecretPublication {
    pub routes: Option<Vec<(String, String)>>,
    pub projects: BTreeSet<String>,
    pub all: bool,
}
pub(crate) type SecretPublicationSource = Arc<dyn Fn() -> Option<SecretPublication> + Send + Sync>;

impl ChangeBus {
    pub(crate) fn set_secret_publication_source(&self, source: SecretPublicationSource) {
        let _ = self.secret_publication_source.set(source);
        self.wake_secret_publications();
    }
    pub(crate) fn wake_secret_publications(&self) {
        self.wake.notify_one();
    }

    pub(crate) fn publish_pending_secret_updates(&self) {
        let Some(batch) = self
            .secret_publication_source
            .get()
            .and_then(|source| source())
        else {
            return;
        };
        // Source has released the app guard. Only this half touches subscribers.
        if let Some(routes) = batch.routes {
            self.replace_secret_routes(routes);
        }
        for project in batch.projects {
            self.note_secret_refresh(&project);
        }
        if batch.all {
            self.note_secret_change(json!({"type":SECRETS_CHANGED_EVENT,"scope":"device",
                "revision":1,"secret_ids":[],"truncated":true}));
        }
    }
    fn note_secret_refresh(&self, project: &str) {
        self.note_secret_change(json!({"type":SECRETS_CHANGED_EVENT,
            "scope":"project","project_id":project,"revision":1,"secret_ids":[],"truncated":true}));
    }
    /// Routing hints only; SQL revalidates authority independently on each read.
    #[cfg(test)]
    pub(crate) fn set_secret_project_environments(
        &self,
        projects: impl IntoIterator<Item = (String, String)>,
    ) {
        for project in self.replace_secret_routes(projects) {
            self.note_secret_refresh(&project);
        }
    }
    fn replace_secret_routes(
        &self,
        projects: impl IntoIterator<Item = (String, String)>,
    ) -> BTreeSet<String> {
        let mut environments = BTreeMap::<String, BTreeSet<String>>::new();
        for (project, environment) in projects {
            environments.entry(environment).or_default().insert(project);
        }
        let mut previous = self.secret_environment_projects.lock().unwrap();
        let changed = changed_projects(&previous, &environments);
        *previous = environments;
        changed
    }

    fn secret_payloads(&self, payload: Value) -> Vec<Value> {
        let mut events = Vec::new();
        if payload["scope"] == "environment" {
            let environment = payload["environment_id"].as_str().unwrap_or("");
            if let Some(projects) = self
                .secret_environment_projects
                .lock()
                .unwrap()
                .get(environment)
            {
                for project in projects {
                    let mut hint = payload.clone();
                    hint.as_object_mut().unwrap().remove("environment_id");
                    hint["scope"] = json!("project");
                    hint["project_id"] = json!(project);
                    events.push(hint);
                }
            }
        }
        events.push(payload);
        events
    }
    pub fn note_secret_records(&self, records: &[crate::secrets::SecretRecord]) {
        for record in records {
            self.note_secret_change(payload(record));
        }
    }

    pub(crate) fn note_task_secret_change(&self, project: &str, id: &str, revision: i64) {
        self.note_secret_change(json!({
            "type":SECRETS_CHANGED_EVENT, "scope":"project", "project_id":project,
            "revision":revision, "secret_ids":[id],
        }));
    }

    pub(crate) fn note_management_secret_change(
        &self,
        row: &crate::store::secrets::inventory::InventoryRow,
    ) {
        use crate::store::secrets::inventory::InventorySource;
        let (id, revision) = (&row.secret_id, row.revision);
        match &row.source {
            InventorySource::Project { project_id } | InventorySource::Task { project_id } => {
                self.note_task_secret_change(project_id, id, revision)
            }
            InventorySource::Environment { environment_id } => self.note_secret_change(json!({
                "type":SECRETS_CHANGED_EVENT,"scope":"environment","environment_id":environment_id,
                "revision":revision,"secret_ids":[id],
            })),
            InventorySource::Agent { project_id } => {
                if let Some(recipient) = &row.recipient {
                    self.note_secret_change(json!({
                        "type":SECRETS_CHANGED_EVENT,"scope":"agent","entity_id":recipient.owner_id,
                        "conversation_id":recipient.conversation_id,"thread_id":recipient.generation,
                        "generation":recipient.generation,"revision":revision,"secret_ids":[id],
                    }));
                }
                self.note_secret_refresh(project_id);
            }
        }
    }

    pub(crate) fn note_secret_change(&self, payload: Value) {
        let events = self.secret_payloads(payload);
        // Environment-shaped hints are withheld from legacy All subscribers.
        // With no member project hint, give All an existing device refresh.
        let empty_environment = events.len() == 1 && events[0]["scope"] == "environment";
        let now = Instant::now();
        let mut subscriptions = self.subscriptions.lock().unwrap();
        for sub in subscriptions.iter_mut() {
            if empty_environment && matches!(sub.spec.scope, Scope::All) {
                sub.note_secret_change(
                    json!({"type":SECRETS_CHANGED_EVENT,"scope":"device",
                    "revision":events[0]["revision"],"secret_ids":[],"truncated":true}),
                    now,
                );
            }
            for event in &events {
                sub.note_secret_change(event.clone(), now);
            }
        }
        drop(subscriptions);
        self.wake.notify_one();
    }
}

fn changed_projects(
    old: &BTreeMap<String, BTreeSet<String>>,
    new: &BTreeMap<String, BTreeSet<String>>,
) -> BTreeSet<String> {
    let empty = BTreeSet::new();
    old.keys()
        .chain(new.keys())
        .flat_map(|environment| {
            old.get(environment)
                .unwrap_or(&empty)
                .symmetric_difference(new.get(environment).unwrap_or(&empty))
                .cloned()
        })
        .collect()
}

fn payload(record: &crate::secrets::SecretRecord) -> Value {
    use crate::secrets::GrantScope;
    let mut value = json!({"type":SECRETS_CHANGED_EVENT,"revision":record.revision,"secret_ids":[record.context.id]});
    match &record.context.grant {
        GrantScope::Environment { environment_id } => {
            value["scope"] = json!("environment");
            value["environment_id"] = json!(environment_id);
        }
        GrantScope::Project { project_id } => {
            value["scope"] = json!("project");
            value["project_id"] = json!(project_id);
        }
        GrantScope::Agent {
            conversation_id,
            generation,
            ..
        } => {
            value["scope"] = json!("agent");
            value["entity_id"] = json!(record.context.stage.owner_id);
            value["conversation_id"] = json!(conversation_id);
            value["thread_id"] = json!(generation);
            value["generation"] = json!(generation);
        }
    }
    value
}

pub(super) fn covered(scope: &Scope, payload: &Value) -> bool {
    if payload["scope"] == "environment" {
        // Existing All/project subscribers receive the legacy project hints.
        return matches!(scope,Scope::Environment(id) if payload["environment_id"].as_str()==Some(id.as_str()));
    }
    payload["scope"] == "device" || scope.covers(route(payload))
}

fn route(payload: &Value) -> &str {
    payload["environment_id"]
        .as_str()
        .or_else(|| payload["project_id"].as_str())
        .or_else(|| payload["entity_id"].as_str())
        .unwrap_or("")
}

impl Subscription {
    pub(super) fn note_secret_change(&mut self, payload: Value, now: Instant) {
        if !self.spec.kinds.contains(Kind::SecretsChanged) || !covered(&self.spec.scope, &payload) {
            return;
        }
        if self.pending.is_empty() {
            self.first_pending_at = Some(now);
        }
        let item = self
            .pending
            .entry(SECRETS_CHANGED_EVENT.into())
            .or_default();
        item.kinds.insert(Kind::SecretsChanged);
        merge(&mut item.secrets, payload);
    }
}

fn identity(payload: &Value) -> Value {
    let mut context = payload.clone();
    if let Some(object) = context.as_object_mut() {
        object.remove("revision");
        object.remove("secret_ids");
        object.remove("truncated");
    }
    context
}

fn merge(events: &mut Vec<Value>, payload: Value) {
    if payload["scope"] == "device"
        || events
            .first()
            .is_some_and(|event| event["scope"] == "device")
    {
        device_refresh(events, payload["revision"].as_i64().unwrap_or(1));
        return;
    }
    let Some(existing) = events
        .iter_mut()
        .find(|event| identity(event) == identity(&payload))
    else {
        if events.len() < crate::secrets::MAX_RETAINED_BLOBS {
            events.push(payload);
        } else {
            device_refresh(events, payload["revision"].as_i64().unwrap_or(1));
        }
        return;
    };
    existing["revision"] = json!(existing["revision"]
        .as_i64()
        .unwrap_or(0)
        .max(payload["revision"].as_i64().unwrap_or(0)));
    if existing["truncated"] == true || payload["truncated"] == true {
        existing["secret_ids"] = json!([]);
        existing["truncated"] = json!(true);
        return;
    }
    let ids: BTreeSet<String> = existing["secret_ids"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(payload["secret_ids"].as_array().into_iter().flatten())
        .filter_map(|id| id.as_str().map(str::to_owned))
        .collect();
    if ids.len() > 100 {
        existing["secret_ids"] = json!([]);
        existing["truncated"] = json!(true);
    } else {
        existing["secret_ids"] = json!(ids);
    }
}

fn device_refresh(events: &mut Vec<Value>, revision: i64) {
    let revision = events
        .iter()
        .filter_map(|event| event["revision"].as_i64())
        .fold(revision, i64::max);
    *events = vec![
        json!({"type":SECRETS_CHANGED_EVENT,"scope":"device","revision":revision,"secret_ids":[],"truncated":true}),
    ];
}
