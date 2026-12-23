//! A bounded coalescing producer for checkout observations. Readers enqueue
//! immutable scope requests; every filesystem/Git probe runs on this worker.

use super::snapshot::PushFacts;
use super::{read_git, run_stat_of, AppState, CheckoutSubject, ReadSubject};
use crate::app::read_view::{ReadViewSlot, SnapshotDelta};
use crate::app::AppMutex;
use crate::changes::{BoardLists, EntityFacts, Kind};
use crate::source_sync::GitSyncInputs;
use crate::timing::LoggedAppLock;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::Instant;

const PENDING_OBSERVATIONS: usize = 512;

#[derive(Clone, Default)]
pub(super) struct CheckoutObservation {
    pub(super) facts: EntityFacts,
    stat: Option<Value>,
    summary: Option<(String, Vec<PathBuf>, Value)>,
    pub(super) source_git: Option<SourceGitEvidence>,
}

impl CheckoutObservation {
    fn same_payload(&self, previous: &Self) -> bool {
        self.facts == previous.facts
            && self.stat == previous.stat
            && self.summary == previous.summary
    }
}

#[derive(Clone)]
pub(super) struct SourceGitEvidence {
    started: Instant,
    pub(super) inputs: Option<Arc<GitSyncInputs>>,
}

fn read_git_with_source_evidence(
    subject: &CheckoutSubject,
    diff: &ReadSubject,
    facts: &mut EntityFacts,
    read: impl FnOnce(&CheckoutSubject, &ReadSubject, &mut EntityFacts) -> bool,
) -> Option<SourceGitEvidence> {
    let sample = subject
        .source_sync_root
        .as_ref()
        .map(|_| (Instant::now(), GitSyncInputs::read(&subject.root).ok()));
    let status_read = read(subject, diff, facts);
    // A checkout can switch away and back during the status read. Even when
    // the samples agree, the returned branch and HEAD must match them.
    sample.map(|(started, before)| SourceGitEvidence {
        started,
        inputs: before
            .filter(|before| {
                status_read
                    && facts.status.as_ref().is_some_and(|status| {
                        before
                            .matches_checkout_head(status["branch"].as_str(), facts.head.as_deref())
                    })
                    && GitSyncInputs::read(&subject.root).is_ok_and(|after| &after == before)
            })
            .map(Arc::new),
    })
}

#[derive(Clone)]
pub(super) struct ObservationRequest {
    entity: String,
    subject: Arc<CheckoutSubject>,
    generation: Arc<()>,
    summary: Option<(String, Vec<PathBuf>)>,
    git: bool,
    files: bool,
}

impl ObservationRequest {
    pub(super) fn new(
        entity: &str,
        subject: &Arc<CheckoutSubject>,
        facts: &PushFacts,
        git: bool,
        files: bool,
    ) -> Self {
        Self {
            entity: entity.into(),
            subject: Arc::clone(subject),
            generation: facts.observation_generation(entity),
            summary: facts.summaries.get(entity).cloned(),
            git,
            files,
        }
    }

    fn merge(&mut self, newer: Self) {
        if Arc::ptr_eq(&self.subject, &newer.subject)
            && Arc::ptr_eq(&self.generation, &newer.generation)
        {
            self.git |= newer.git;
            self.files |= newer.files;
        } else {
            *self = newer;
        }
    }

    fn is_current(&self, facts: &PushFacts) -> bool {
        facts.same_subject(&self.entity, &self.subject)
            && facts.same_observation_generation(&self.entity, &self.generation)
    }

    fn probe(
        self,
        facts: &PushFacts,
        read: impl FnOnce(&CheckoutSubject, &ReadSubject, &mut EntityFacts) -> bool,
    ) -> Option<ProbeResult> {
        if !self.is_current(facts) {
            return None;
        }
        let mut observation = facts
            .observed
            .get(&self.entity)
            .map(|value| value.as_ref().clone())
            .unwrap_or_default();
        observation.facts.entity_id = self.entity.clone();
        if self.files {
            observation.facts.root_listing =
                super::super::fs::directory_listing(&self.subject.root, "").ok();
        }
        if let (true, Some(diff)) = (self.git, &self.subject.diff) {
            observation.source_git =
                read_git_with_source_evidence(&self.subject, diff, &mut observation.facts, read);
            observation.stat = run_stat_of(&self.subject);
            observation.summary = self.summary.as_ref().map(|(workspace, repositories)| {
                (
                    workspace.clone(),
                    repositories.clone(),
                    super::super::board::cache::workspace_work_summary(
                        repositories,
                        &crate::app::checkout_counts::Answers::counted(),
                    ),
                )
            });
        }
        Some(ProbeResult {
            request: self,
            observation,
        })
    }
}

struct ProbeResult {
    request: ObservationRequest,
    observation: CheckoutObservation,
}

impl ProbeResult {
    fn survives_source_sync(&self, app: &AppState) -> bool {
        let (true, Some(root), Some(evidence)) = (
            self.request.git,
            &self.request.subject.source_sync_root,
            &self.observation.source_git,
        ) else {
            return true;
        };
        app.source_sync_accepts_git_probe(root, evidence.started, evidence.inputs.as_deref())
    }
}

#[derive(Default)]
struct Pending {
    items: BTreeMap<String, ObservationRequest>,
    refresh_all: bool,
    running: bool,
}

pub(super) struct ObservationSink {
    view: ReadViewSlot,
    state: Weak<AppMutex>,
    pending: Mutex<Pending>,
}

impl ObservationSink {
    pub(super) fn new(view: ReadViewSlot, state: Weak<AppMutex>) -> Self {
        Self {
            view,
            state,
            pending: Mutex::default(),
        }
    }

    pub(super) fn submit(self: &Arc<Self>, requests: Vec<ObservationRequest>) {
        if requests.is_empty() {
            return;
        }
        let mut pending = self.pending.lock().unwrap();
        for request in requests {
            if pending.items.len() == PENDING_OBSERVATIONS
                && !pending.items.contains_key(&request.entity)
            {
                // Overflow requests one later full observation pass; it cannot
                // lose an invalidation or grow an unbounded queue of values.
                pending.refresh_all = true;
                pending.items.clear();
            }
            match pending.items.get_mut(&request.entity) {
                Some(held) => held.merge(request),
                None => {
                    pending.items.insert(request.entity.clone(), request);
                }
            }
        }
        if pending.running {
            return;
        }
        pending.running = true;
        drop(pending);
        let worker = Arc::clone(self);
        if std::thread::Builder::new()
            .name("bridge-facts".into())
            .spawn(move || worker.run())
            .is_err()
        {
            self.pending.lock().unwrap().running = false;
        }
    }

    fn take(&self) -> Option<(Vec<ObservationRequest>, bool)> {
        let mut pending = self.pending.lock().unwrap();
        if pending.items.is_empty() && !pending.refresh_all {
            pending.running = false;
            return None;
        }
        let all = std::mem::take(&mut pending.refresh_all);
        Some((
            std::mem::take(&mut pending.items).into_values().collect(),
            all,
        ))
    }

    fn run(&self) {
        while let Some((requests, refresh_all)) = self.take() {
            self.probe_and_apply(requests);
            if refresh_all {
                self.refresh_all();
            }
        }
    }

    fn probe_and_apply(&self, requests: Vec<ObservationRequest>) {
        let observations = requests
            .into_iter()
            .filter_map(|request| request.probe(&self.view.load().facts, read_git))
            .collect();
        self.apply(observations);
    }

    fn refresh_all(&self) {
        let snapshot = self.view.load();
        let mut requests = Vec::new();
        for (entity, subject) in &snapshot.facts.subjects {
            requests.push(ObservationRequest::new(
                entity,
                subject,
                &snapshot.facts,
                true,
                true,
            ));
            if requests.len() == PENDING_OBSERVATIONS {
                self.probe_and_apply(std::mem::take(&mut requests));
            }
        }
        self.probe_and_apply(requests);
    }

    fn apply(&self, observations: Vec<ProbeResult>) {
        if observations.is_empty() {
            return;
        }
        let Some(state) = self.state.upgrade() else {
            return;
        };
        let mut app = LoggedAppLock::lock(&state, "facts.observations.apply");
        let current = self.view.load();
        let changed = observations
            .into_iter()
            .filter(|result| {
                if !result.request.is_current(&current.facts) {
                    return false;
                }
                if !result.survives_source_sync(&app) {
                    app.changes.note_kind(&result.request.entity, Kind::Git);
                    return false;
                }
                current
                    .facts
                    .observed
                    .get(&result.request.entity)
                    .is_none_or(|previous| !result.observation.same_payload(previous))
            })
            .collect::<Vec<_>>();
        if changed.is_empty() {
            return;
        }
        let memberships = app.workspace_summary_memberships();
        app.sync_workspace_summaries(&memberships);
        let mut summaries = false;
        for result in &changed {
            summaries |= apply_cache_observation(&mut app, result, &current.facts, &memberships);
        }
        app.publish_snapshot_projection();
        self.publish_observations(&changed);
        for result in changed {
            let request = result.request;
            if request.git {
                app.changes.note_kind(&request.entity, Kind::Git);
            }
            if request.files {
                app.changes.note_kind(&request.entity, Kind::Files);
            }
        }
        if summaries {
            app.changes.note_board_lists(BoardLists::WORKSPACES);
        }
    }

    fn publish_observations(&self, changed: &[ProbeResult]) {
        self.view.publish_current(|current, version| {
            let mut facts = (*current.facts).clone();
            let mut published = false;
            for result in changed
                .iter()
                .filter(|result| result.request.is_current(&current.facts))
            {
                facts.observed.insert(
                    result.request.entity.clone(),
                    Arc::new(result.observation.clone()),
                );
                published = true;
            }
            published.then(|| SnapshotDelta::new(version).set_facts(Arc::new(facts)))
        });
    }
}

fn apply_cache_observation(
    app: &mut AppState,
    result: &ProbeResult,
    previous: &PushFacts,
    memberships: &[(String, Vec<PathBuf>)],
) -> bool {
    if let (true, Some(status)) = (result.request.git, &result.observation.facts.status) {
        app.record_git_snapshot_branches(status);
    }
    let old = previous.observed.get(&result.request.entity);
    if let Some(stat) = result
        .observation
        .stat
        .as_ref()
        .filter(|stat| old.and_then(|old| old.stat.as_ref()) != Some(*stat))
    {
        app.store_run_stat(
            result.request.entity.clone(),
            stat.clone(),
            std::time::Instant::now(),
        );
    }
    let Some((workspace_id, repositories, summary)) = result
        .observation
        .summary
        .as_ref()
        .filter(|summary| old.and_then(|old| old.summary.as_ref()) != Some(*summary))
    else {
        return false;
    };
    if !memberships
        .iter()
        .any(|(id, roots)| id == workspace_id && roots == repositories)
    {
        return false;
    }
    app.store_diff_entry(
        super::super::board::cache::DiffCacheEntry::WorkspaceSummary {
            workspace_id: workspace_id.clone(),
            repositories: repositories.clone(),
            summary: summary.clone(),
        },
    );
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::facts::snapshot_tests::test_app;
    use crate::carrier::{FrameHandler, SessionSender};
    use crate::git_fixture::{git_in, init_repo_named};
    use serde_json::json;

    fn call(handler: &FrameHandler, method: &str, params: Value) -> Value {
        let reply = handler.call(
            SessionSender::detached("facts-stale"),
            crate::transport::Frame {
                session_id: "facts-stale".into(),
                message_id: "facts-stale".into(),
                frame_type: "data".into(),
                sender: "client".into(),
                created_at: "now".into(),
                payload: json!({"id":"facts-stale", "method":method, "params":params}),
            },
        );
        assert_eq!(reply["ok"], true, "{reply:?}");
        reply["result"].clone()
    }

    fn paused_observation(
        state: &Arc<crate::app::AppMutex>,
        entity: &str,
    ) -> (ObservationSink, ProbeResult) {
        paused_observation_with(state, entity, read_git)
    }

    fn paused_observation_with(
        state: &Arc<crate::app::AppMutex>,
        entity: &str,
        read: impl FnOnce(&CheckoutSubject, &ReadSubject, &mut EntityFacts) -> bool,
    ) -> (ObservationSink, ProbeResult) {
        let view = state.lock().unwrap().read_view.clone();
        let snapshot = view.load();
        let subject = snapshot.facts.subjects.get(entity).unwrap();
        let request = ObservationRequest::new(entity, subject, &snapshot.facts, true, true);
        let result = request.probe(&snapshot.facts, read).unwrap();
        (ObservationSink::new(view, Arc::downgrade(state)), result)
    }

    fn sync_observation_fixture() -> (tempfile::TempDir, Arc<AppMutex>, PathBuf, String) {
        let dir = tempfile::tempdir().unwrap();
        let checkout = init_repo_named(dir.path(), "repo");
        git_in(
            dir.path(),
            &["clone", "-q", checkout.to_str().unwrap(), "upstream"],
        );
        let origin = dir.path().join("upstream");
        git_in(
            &checkout,
            &["remote", "add", "origin", origin.to_str().unwrap()],
        );
        git_in(&checkout, &["branch", "topic"]);
        let mut app = test_app(dir.path());
        let project = app.add_project(checkout.clone(), "main".into());
        let state = app.shared();
        AppState::sync_sources(&state, crate::app::SyncPass::Due, 1_000_000);
        (dir, state, checkout, project)
    }

    fn accepted_branch(sink: &ObservationSink, entity: &str) -> Option<String> {
        let view = sink.view.load();
        let status = view.facts.observed.get(entity)?.facts.status.as_ref()?;
        status["branch"].as_str().map(str::to_owned)
    }

    #[test]
    fn source_sync_observation_fences_accepted_facts_from_an_intervening_branch() {
        let (_dir, state, checkout, project) = sync_observation_fixture();
        git_in(&checkout, &["checkout", "-q", "topic"]);
        let (sink, topic) = paused_observation(&state, &project);
        sink.apply(vec![topic]);
        assert_eq!(accepted_branch(&sink, &project).as_deref(), Some("topic"));
        git_in(&checkout, &["checkout", "-q", "main"]);

        AppState::sync_sources(&state, crate::app::SyncPass::Due, 1_300_000);

        assert_eq!(accepted_branch(&sink, &project), None);
    }

    #[test]
    fn source_sync_observation_rejects_a_delayed_probe_from_an_intervening_branch() {
        let (_dir, state, checkout, project) = sync_observation_fixture();
        let (sink, main) = paused_observation(&state, &project);
        sink.apply(vec![main]);
        git_in(&checkout, &["checkout", "-q", "topic"]);
        let (_, topic) = paused_observation(&state, &project);
        git_in(&checkout, &["checkout", "-q", "main"]);

        AppState::sync_sources(&state, crate::app::SyncPass::Due, 1_300_000);
        sink.apply(vec![topic]);

        assert_eq!(accepted_branch(&sink, &project).as_deref(), Some("main"));
    }

    fn switch_branch_during_read(
        subject: &CheckoutSubject,
        diff: &ReadSubject,
        facts: &mut EntityFacts,
    ) -> bool {
        git_in(&subject.root, &["checkout", "-q", "topic"]);
        let status_read = read_git(subject, diff, facts);
        assert_eq!(facts.status.as_ref().unwrap()["branch"], "topic");
        git_in(&subject.root, &["checkout", "-q", "main"]);
        status_read
    }

    #[test]
    fn source_sync_observation_fences_a_branch_switch_inside_an_accepted_probe() {
        let (_dir, state, _, project) = sync_observation_fixture();
        let (sink, topic) = paused_observation_with(&state, &project, switch_branch_during_read);
        sink.apply(vec![topic]);
        assert_eq!(accepted_branch(&sink, &project).as_deref(), Some("topic"));

        AppState::sync_sources(&state, crate::app::SyncPass::Due, 1_300_000);

        assert_eq!(accepted_branch(&sink, &project), None);
    }

    #[test]
    fn source_sync_observation_rejects_a_branch_switch_inside_a_delayed_probe() {
        let (_dir, state, _, project) = sync_observation_fixture();
        let (sink, main) = paused_observation(&state, &project);
        sink.apply(vec![main]);
        let (_, topic) = paused_observation_with(&state, &project, switch_branch_during_read);

        AppState::sync_sources(&state, crate::app::SyncPass::Due, 1_300_000);
        sink.apply(vec![topic]);

        assert_eq!(accepted_branch(&sink, &project).as_deref(), Some("main"));
    }

    #[test]
    fn source_sync_observation_rejects_a_head_change_on_the_same_branch() {
        let (_dir, state, checkout, project) = sync_observation_fixture();
        let (sink, main) = paused_observation(&state, &project);
        let initial_head = main.observation.facts.head.clone().unwrap();
        sink.apply(vec![main]);
        let (_, changed) = paused_observation_with(&state, &project, |subject, diff, facts| {
            git_in(&checkout, &["commit", "--allow-empty", "-qm", "temporary"]);
            let status_read = read_git(subject, diff, facts);
            assert_eq!(facts.status.as_ref().unwrap()["branch"], "main");
            assert_ne!(facts.head.as_deref(), Some(initial_head.as_str()));
            git_in(&checkout, &["reset", "--soft", &initial_head]);
            status_read
        });

        AppState::sync_sources(&state, crate::app::SyncPass::Due, 1_300_000);
        sink.apply(vec![changed]);

        let view = sink.view.load();
        let accepted = &view.facts.observed.get(&project).unwrap().facts;
        assert_eq!(accepted.head.as_deref(), Some(initial_head.as_str()));
    }

    #[test]
    fn source_sync_observation_keeps_matching_checkout_facts_warm() {
        let (_dir, state, _, project) = sync_observation_fixture();
        let (sink, main) = paused_observation(&state, &project);
        sink.apply(vec![main]);
        let before = sink.view.load().facts.observation_generation(&project);

        AppState::sync_sources(&state, crate::app::SyncPass::Due, 1_300_000);

        let after = sink.view.load();
        assert!(after.facts.same_observation_generation(&project, &before));
        assert_eq!(accepted_branch(&sink, &project).as_deref(), Some("main"));
    }

    #[test]
    fn a_completed_same_branch_commit_rejects_an_older_probe() {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo_named(dir.path(), "repo");
        let mut app = test_app(dir.path());
        let project = app.add_project(repo.clone(), "main".into());
        let state = app.shared();
        let handler = AppState::handler(Arc::clone(&state));
        let (sink, old) = paused_observation(&state, &project);
        let old_log = old.observation.facts.log.clone();
        std::fs::write(repo.join("later.txt"), "changed").unwrap();
        git_in(&repo, &["add", "later.txt"]);
        call(
            &handler,
            "git.commit",
            json!({"project_id":project,"message":"later"}),
        );
        sink.apply(vec![old]);
        let current = sink.view.load();
        assert!(
            current
                .facts
                .observed
                .get(&project)
                .is_none_or(|observed| observed.facts.log != old_log),
            "a pre-commit probe replaced the committed checkout observation"
        );
    }

    #[test]
    fn a_completed_file_mutation_rejects_an_older_root_listing() {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo_named(dir.path(), "repo");
        let mut app = test_app(dir.path());
        let project = app.add_project(repo, "main".into());
        let state = app.shared();
        let handler = AppState::handler(Arc::clone(&state));
        let (sink, old) = paused_observation(&state, &project);
        let old_listing = old.observation.facts.root_listing.clone();
        call(
            &handler,
            "fs.createFile",
            json!({"project_id":project,"parent":"","name":"later.txt"}),
        );
        sink.apply(vec![old]);
        let current = sink.view.load();
        assert!(
            current
                .facts
                .observed
                .get(&project)
                .is_none_or(|observed| observed.facts.root_listing != old_listing),
            "a pre-write probe replaced the committed root listing"
        );
    }

    #[test]
    fn file_save_fences_a_delayed_probe_from_an_aliased_nested_source() {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo_named(dir.path(), "repo");
        let nested = repo.join("nested");
        std::fs::create_dir(&nested).unwrap();
        std::fs::write(nested.join("notes.txt"), "before").unwrap();
        let alias = dir.path().join("alias");
        std::os::unix::fs::symlink(&nested, &alias).unwrap();
        let mut app = test_app(dir.path());
        let project = app.add_project(repo, "main".into());
        let mut sources = app.projects.get(&project).unwrap().sources.clone();
        sources.push(crate::app::projects::ProjectSource::added(
            "source-2".into(),
            "Nested source".into(),
            "nested".into(),
            alias.clone(),
            false,
            "main".into(),
        ));
        assert!(app.projects.set_sources(&project, sources));
        let source = app
            .projects
            .get(&project)
            .unwrap()
            .sources
            .iter()
            .find(|source| source.id == "source-2")
            .expect("nested source is registered");
        let entity = crate::changes::project_source_entity_id(
            &project,
            &source.id,
            &source.path.display().to_string(),
        );
        let state = app.shared();
        let handler = AppState::handler(Arc::clone(&state));
        let (sink, delayed) = paused_observation(&state, &entity);

        call(
            &handler,
            "fs.write",
            json!({
                "project_id": project, "path": "nested/notes.txt",
                "content_b64": crate::encoding::b64encode(b"after"),
                "expected_revision": crate::scoped_file::revision_hex(b"before"),
            }),
        );

        assert!(!delayed.request.is_current(&sink.view.load().facts));
        sink.apply(vec![delayed]);
        assert!(!sink.view.load().facts.observed.contains_key(&entity));
    }

    #[test]
    fn mutating_a_workspace_dependency_rejects_an_older_summary_probe() {
        let dir = tempfile::tempdir().unwrap();
        let first = init_repo_named(dir.path(), "first");
        let second = init_repo_named(dir.path(), "second");
        let mut app = test_app(dir.path());
        let project = app.add_project(first, "main".into());
        let state = app.shared();
        let handler = AppState::handler(Arc::clone(&state));
        call(
            &handler,
            "project.add_source",
            json!({"project_id":project,"path":second,"name":"second"}),
        );
        let workspace = call(
            &handler,
            "workspace.create",
            json!({"project_id":project,"name":"work","isolation":"worktree"}),
        );
        let workspace_id = workspace["workspace_id"].as_str().unwrap();
        let owner = call(
            &handler,
            "workspace.ensure_conversation",
            json!({"workspace_id":workspace_id}),
        );
        let entity = owner["entity_id"].as_str().unwrap();
        let (sink, old) = paused_observation(&state, entity);
        assert_eq!(old.request.summary.as_ref().unwrap().1.len(), 2);
        let directory = workspace["directories"]
            .as_array()
            .unwrap()
            .iter()
            .find(|directory| directory["source_id"] == "source-2")
            .unwrap();
        let root = PathBuf::from(directory["path"].as_str().unwrap());
        assert_ne!(old.request.subject.root, root);
        std::fs::write(root.join("later.txt"), "changed").unwrap();
        git_in(&root, &["add", "later.txt"]);
        call(
            &handler,
            "git.commit",
            json!({"workspace_id":workspace_id,"source_id":"source-2","message":"later"}),
        );
        assert!(
            !old.request.is_current(&sink.view.load().facts),
            "a dependency mutation retained an older aggregate probe's token"
        );
        let old_summary = old.observation.summary.clone();
        sink.apply(vec![old]);
        assert!(
            sink.view
                .load()
                .facts
                .observed
                .get(entity)
                .is_none_or(|observed| observed.summary != old_summary),
            "a pre-commit probe reinstalled a summary containing an older dependency"
        );
    }
}
