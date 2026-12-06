//! Queue committed audience facts without taking the subscriptions lock.
use super::*;
use crate::secrets::MAX_RETAINED_BLOBS;
use crate::store::secrets::change::{SecretAudience, SecretChange};

#[derive(Default)]
pub(in crate::changes) struct CapturedChanges {
    facts: BTreeMap<(SecretAudience, String), i64>,
    overflow_revision: Option<i64>,
}

impl CapturedChanges {
    fn insert(&mut self, change: &SecretChange) {
        if let Some(revision) = &mut self.overflow_revision {
            *revision = (*revision).max(change.revision);
            return;
        }
        self.facts
            .entry((change.audience.clone(), change.secret_id.clone()))
            .and_modify(|revision| *revision = (*revision).max(change.revision))
            .or_insert(change.revision);
        if self.facts.len() > MAX_RETAINED_BLOBS {
            self.overflow_revision = self.facts.values().copied().max();
            self.facts.clear();
        }
    }

    pub(in crate::changes) fn is_empty(&self) -> bool {
        self.facts.is_empty() && self.overflow_revision.is_none()
    }
}

#[derive(Default)]
struct AudienceHints {
    ids: Vec<String>,
    revision: i64,
}

impl AudienceHints {
    fn include(&mut self, id: String, revision: i64) {
        self.ids.push(id);
        self.revision = self.revision.max(revision);
    }

    fn payload(self, scope: &str) -> Value {
        if self.ids.len() > 100 {
            refresh(scope, self.revision)
        } else {
            json!({"type":SECRETS_CHANGED_EVENT,"scope":scope,"revision":self.revision,
                "secret_ids":self.ids})
        }
    }
}

impl ChangeBus {
    pub(crate) fn enqueue_secret_changes(&self, facts: &[SecretChange]) {
        if facts.is_empty() {
            return;
        }
        let mut pending = self.captured_secret_changes.lock().unwrap();
        for change in facts {
            pending.insert(change);
        }
        drop(pending);
        self.wake_secret_publications();
    }

    pub(super) fn publish_captured_secret_changes(&self) {
        let pending = std::mem::take(&mut *self.captured_secret_changes.lock().unwrap());
        if let Some(revision) = pending.overflow_revision {
            self.note_secret_change(refresh("device", revision));
        }
        let mut audiences = BTreeMap::<SecretAudience, AudienceHints>::new();
        for ((audience, id), revision) in pending.facts {
            audiences.entry(audience).or_default().include(id, revision);
        }
        for (audience, hints) in audiences {
            self.route_captured_secret_change(audience, hints);
        }
    }

    fn route_captured_secret_change(&self, audience: SecretAudience, hints: AudienceHints) {
        let revision = hints.revision;
        match audience {
            SecretAudience::Project {
                project_id,
                override_environment,
            } => {
                let mut hint = hints.payload("project");
                hint["project_id"] = json!(project_id);
                self.note_secret_change(hint);
                if let Some(environment) = override_environment {
                    self.note_environment_refresh(&environment, revision);
                }
            }
            SecretAudience::Agent {
                project_id,
                owner_id,
                conversation_id,
                generation,
            } => {
                let mut hint = hints.payload("agent");
                hint["entity_id"] = json!(owner_id);
                hint["conversation_id"] = json!(conversation_id);
                hint["thread_id"] = json!(generation);
                hint["generation"] = json!(generation);
                self.note_secret_change(hint);
                if let Some(project) = project_id {
                    self.note_secret_change(project_refresh(&project, revision));
                }
            }
            SecretAudience::Environment { environment_id } => {
                self.note_captured_environment(&environment_id, hints);
            }
        }
    }

    fn note_captured_environment(&self, environment: &str, hints: AudienceHints) {
        let revision = hints.revision;
        let routes = Arc::clone(&self.secret_environment_projects.lock().unwrap());
        let members = routes.get(environment);
        if let Some(members) = members.filter(|members| members.len() > MAX_RETAINED_BLOBS) {
            self.note_environment_overflow(environment, members, revision);
            return;
        }
        let mut exact = hints.payload("environment");
        exact["environment_id"] = json!(environment);
        let mut events = vec![exact];
        if let Some(members) = members {
            // Membership can change between commit and delivery. The project
            // shape only asks members to reread their current inheritance.
            events.extend(
                members
                    .iter()
                    .map(|project| project_refresh(project, revision)),
            );
        }
        let all_fallback = (events.len() == 1).then_some(revision);
        self.note_secret_events(&events, all_fallback);
    }

    fn note_environment_overflow(
        &self,
        environment: &str,
        members: &BTreeSet<String>,
        revision: i64,
    ) {
        let now = Instant::now();
        let mut subscriptions = self.subscriptions.lock().unwrap();
        for sub in subscriptions
            .iter_mut()
            .filter(|sub| covers_environment(&sub.spec.scope, environment, members))
        {
            sub.note_scoped_secret_refresh(revision, now);
        }
        drop(subscriptions);
        self.wake_secret_publications();
    }

    pub(super) fn note_environment_refresh(&self, environment: &str, revision: i64) {
        let mut hint = refresh("environment", revision);
        hint["environment_id"] = json!(environment);
        self.note_secret_events(&[hint], None);
    }
}

fn covers_environment(scope: &Scope, environment: &str, members: &BTreeSet<String>) -> bool {
    match scope {
        Scope::All => true,
        Scope::Environment(id) => id == environment,
        Scope::Entity(id) => members.contains(id),
        Scope::ProjectSource(source) => members.contains(&source.project_id),
        Scope::Board => false,
    }
}

pub(super) fn refresh(scope: &str, revision: i64) -> Value {
    json!({"type":SECRETS_CHANGED_EVENT,"scope":scope,"revision":revision,
        "secret_ids":[],"truncated":true})
}

pub(super) fn project_refresh(project: &str, revision: i64) -> Value {
    let mut hint = refresh("project", revision);
    hint["project_id"] = json!(project);
    hint
}
