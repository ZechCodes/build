//! Metadata invalidations are independent of conversation fact publication.
use super::*;
use crate::secrets::GrantScope;
mod captured;
pub(super) use captured::CapturedChanges;
use captured::{project_refresh, refresh};

#[derive(Default)]
pub(crate) struct SecretPublication {
    pub routes: Option<Vec<(String, String)>>,
    pub projects: BTreeSet<String>,
    pub environments: BTreeSet<String>,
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
        if let Some(batch) = self
            .secret_publication_source
            .get()
            .and_then(|source| source())
        {
            // Source has released the app guard. Only this half touches subscribers.
            self.publish_membership_changes(batch);
        }
        self.publish_captured_secret_changes();
    }

    fn publish_membership_changes(&self, batch: SecretPublication) {
        if let Some(routes) = batch.routes {
            self.replace_secret_routes(routes);
        }
        if batch.all {
            self.note_secret_change(refresh("device", 1));
            return;
        }
        for project in batch.projects {
            self.note_secret_refresh(&project);
        }
        for environment in batch.environments {
            self.note_environment_refresh(&environment, 1);
        }
    }

    fn note_secret_refresh(&self, project: &str) {
        self.note_secret_change(project_refresh(project, 1));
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
        *previous = Arc::new(environments);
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
    pub fn note_secret_records(&self, project_id: &str, records: &[crate::secrets::SecretRecord]) {
        for record in records {
            let hint = payload(record);
            if matches!(record.context.grant, GrantScope::Agent { .. }) {
                // Project inventory also covers agent grants.
                self.note_secret_events(
                    &[hint, project_refresh(project_id, record.revision)],
                    None,
                );
            } else {
                self.note_secret_change(hint);
            }
        }
    }

    pub(crate) fn note_task_secret_change(&self, project: &str, id: &str, revision: i64) {
        self.note_secret_change(json!({
            "type":SECRETS_CHANGED_EVENT, "scope":"project", "project_id":project,
            "revision":revision, "secret_ids":[id],
        }));
    }

    pub(crate) fn note_secret_change(&self, payload: Value) {
        let events = self.secret_payloads(payload);
        // Environment-shaped hints are withheld from legacy All subscribers.
        // With no member project hint, give All an existing device refresh.
        let all_fallback = (events.len() == 1 && events[0]["scope"] == "environment")
            .then(|| events[0]["revision"].as_i64().unwrap_or(1));
        self.note_secret_events(&events, all_fallback);
    }

    fn note_secret_events(&self, events: &[Value], all_fallback: Option<i64>) {
        let now = Instant::now();
        let mut subscriptions = self.subscriptions.lock().unwrap();
        for sub in subscriptions.iter_mut() {
            if let Some(revision) = all_fallback.filter(|_| matches!(sub.spec.scope, Scope::All)) {
                sub.note_secret_change(refresh("device", revision), now);
            }
            for event in events {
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

fn covered(scope: &Scope, payload: &Value) -> bool {
    match payload["scope"].as_str() {
        Some("environment") => {
            matches!(scope, Scope::Environment(id) if payload["environment_id"].as_str() == Some(id))
        }
        Some("device") => true,
        Some("project" | "agent") => {
            let entity = payload["project_id"]
                .as_str()
                .or_else(|| payload["entity_id"].as_str());
            !matches!(scope, Scope::Environment(_))
                && entity.is_some_and(|entity| scope.covers(entity))
        }
        _ => false,
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct SecretHints {
    events: Vec<Value>,
    // The wire device refresh also serves as the legacy hint for one scoped
    // subscription. Keep its scope through queued and in-flight replacements.
    scoped_refresh: Option<Box<(Scope, i64)>>,
}

impl SecretHints {
    pub(super) fn is_empty(&self) -> bool {
        self.events.is_empty() && self.scoped_refresh.is_none()
    }

    pub(super) fn retain_scope(&mut self, scope: &Scope) {
        self.events.retain(|hint| covered(scope, hint));
        if self.refresh_for(scope).is_none() {
            self.scoped_refresh = None;
        }
    }

    pub(super) fn payloads(&self) -> Vec<Value> {
        match self.scoped_refresh.as_deref() {
            Some((_, revision)) => {
                vec![refresh("device", newest_revision(&self.events, *revision))]
            }
            None => self.events.clone(),
        }
    }

    fn refresh_for(&self, scope: &Scope) -> Option<i64> {
        self.scoped_refresh
            .as_deref()
            .filter(|(selected, _)| selected == scope)
            .map(|(_, revision)| *revision)
    }
}

impl Subscription {
    pub(super) fn note_secret_change(&mut self, payload: Value, now: Instant) {
        if !self.spec.kinds.contains(Kind::SecretsChanged) || !covered(&self.spec.scope, &payload) {
            return;
        }
        merge(&mut self.secret_hints(now).events, payload);
    }

    pub(super) fn note_scoped_secret_refresh(&mut self, revision: i64, now: Instant) {
        if !self.spec.kinds.contains(Kind::SecretsChanged) {
            return;
        }
        let scope = self.spec.scope.clone();
        let (_, current) = self
            .secret_hints(now)
            .scoped_refresh
            .get_or_insert_with(|| Box::new((scope, revision)))
            .as_mut();
        *current = (*current).max(revision);
    }

    pub(super) fn requeue_secret_hints(&mut self, hints: &SecretHints, now: Instant) {
        for payload in &hints.events {
            self.note_secret_change(payload.clone(), now);
        }
        if let Some(revision) = hints.refresh_for(&self.spec.scope) {
            self.note_scoped_secret_refresh(revision, now);
        }
    }

    fn secret_hints(&mut self, now: Instant) -> &mut SecretHints {
        if self.pending.is_empty() {
            self.first_pending_at = Some(now);
        }
        let item = self
            .pending
            .entry(SECRETS_CHANGED_EVENT.into())
            .or_default();
        item.kinds.insert(Kind::SecretsChanged);
        &mut item.secrets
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
    *events = vec![refresh("device", newest_revision(events, revision))];
}

fn newest_revision(events: &[Value], revision: i64) -> i64 {
    events
        .iter()
        .filter_map(|event| event["revision"].as_i64())
        .fold(revision, i64::max)
}
