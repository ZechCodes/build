//! Review observations can load outside the app lock and settle in any order.
use super::plan_docs::PlanDocObservation;
use super::*;
use crate::app::read_view::ReadViewSlot;
use crate::store::Store;

#[cfg(test)]
type ReviewReadHook = Box<dyn FnOnce() -> Result<(), String>>;

#[cfg(test)]
thread_local! {
    static NEXT_REVIEW_READ: std::cell::RefCell<Option<ReviewReadHook>> = const {
        std::cell::RefCell::new(None)
    };
}

pub(in crate::app) struct WorkspaceReviewObservation {
    version: u64,
    /// A task-link write can update this field without refreshing SQL status.
    /// Keep its generation separate so it cannot fence out a prepared status.
    parent_version: u64,
    pub(super) value: Arc<Value>,
}

impl WorkspaceReviewObservation {
    pub(in crate::app) fn generation(&self) -> u64 {
        self.version
    }

    pub(in crate::app) fn add_fields(observed: &Value, row: &mut Value) {
        for field in ["active_review", "legacy_review"] {
            if let Some(value) = observed.get(field) {
                row[field] = value.clone();
            }
        }
    }

    pub(in crate::app) fn parent_task_id(&self, review_task: &str) -> Option<&str> {
        let summary = self.value.get("active_review")?;
        if summary.get("task_id")?.as_str()? != review_task {
            return None;
        }
        summary.get("parent_task_id")?.as_str()
    }

    pub(in crate::app) fn names_task(&self, task: &str) -> bool {
        self.value["active_review"]["task_id"] == task
    }

    pub(in crate::app) fn matches(&self, summary: &crate::reviews::records::ReviewSummary) -> bool {
        let active = &self.value["active_review"];
        active["task_id"] == summary.task_id && active["version"].as_u64() == Some(summary.version)
    }

    fn set_parent(&mut self, parent: Option<&str>) {
        let active = Arc::make_mut(&mut self.value)["active_review"]
            .as_object_mut()
            .expect("accepted review summary");
        active.remove("parent_task_id");
        if let Some(parent) = parent {
            active.insert("parent_task_id".into(), json!(parent));
        }
    }

    fn preserve_newer_parent(&mut self, current: &Self) {
        if self.value["active_review"]["task_id"] == current.value["active_review"]["task_id"]
            && current.parent_version > self.parent_version
        {
            self.set_parent(current.value["active_review"]["parent_task_id"].as_str());
            self.parent_version = current.parent_version;
        }
    }

    /// Allocate the observation generation after the service's durable write,
    /// before querying SQL. Later producers fence this result at installation.
    pub(in crate::app) fn load(
        read_view: &ReadViewSlot,
        store: Option<&Store>,
        workspace: &str,
    ) -> Result<Self, String> {
        #[cfg(test)]
        if let Some(before) = NEXT_REVIEW_READ.with(std::cell::RefCell::take) {
            before()?;
        }
        let version = read_view.next_version();
        let mut value = json!({});
        if let Some(summary) = store
            .map(|store| store.load_workspace_review_summary(workspace))
            .transpose()
            .map_err(|error| error.to_string())?
            .flatten()
        {
            value["active_review"] = json!(summary);
        }
        if store
            .map(|store| store.workspace_has_legacy_review(workspace))
            .transpose()
            .map_err(|error| error.to_string())?
            .unwrap_or(false)
        {
            value["legacy_review"] = json!(true);
        }
        Ok(Self {
            version,
            parent_version: version,
            value: Arc::new(value),
        })
    }
}

impl AppState {
    /// The lifecycle job retains this until it publishes both sides of the
    /// committed change. Maintenance can keep publishing other observations.
    pub(in crate::app) fn hold_review_publication(
        &mut self,
        project: &str,
        workspace: &str,
    ) -> Arc<()> {
        let pending = &mut self.snapshot_observations.pending_review_publications;
        pending.retain(|_, job| job.strong_count() != 0);
        let key = (project.to_owned(), workspace.to_owned());
        if let Some(job) = pending.get(&key).and_then(std::sync::Weak::upgrade) {
            return job;
        }
        let job = Arc::new(());
        pending.insert(key, Arc::downgrade(&job));
        job
    }

    pub(in crate::app) fn workspace_review_publication_pending(&self, workspace: &str) -> bool {
        self.snapshot_observations
            .pending_review_publications
            .iter()
            .any(|((_, id), job)| id == workspace && job.strong_count() != 0)
    }

    pub(super) fn project_review_publication_pending(&self, project: &str) -> bool {
        self.snapshot_observations
            .pending_review_publications
            .iter()
            .any(|((id, _), job)| id == project && job.strong_count() != 0)
    }

    pub(in crate::app) fn workspace_review_observation(
        &self,
        id: &str,
    ) -> Option<&WorkspaceReviewObservation> {
        self.snapshot_observations.workspace_reviews.get(id)
    }

    pub(in crate::app) fn held_workspace_review_summary(
        &self,
        summary: &crate::reviews::records::ReviewSummary,
    ) -> Option<&Value> {
        if !self.workspace_review_publication_pending(&summary.workspace_id) {
            return None;
        }
        let accepted = self.workspace_review_observation(&summary.workspace_id)?;
        accepted
            .names_task(&summary.task_id)
            .then(|| &accepted.value["active_review"])
    }

    pub(in crate::app) fn install_workspace_review_observation(
        &mut self,
        id: &str,
        mut observed: WorkspaceReviewObservation,
    ) -> bool {
        if self.workspaces.get(id).is_none() {
            return false;
        }
        let observations = &mut self.snapshot_observations.workspace_reviews;
        if let Some(current) = observations.get(id) {
            if current.version >= observed.version {
                return false;
            }
            observed.preserve_newer_parent(current);
        }
        observations.insert(id.to_owned(), observed);
        true
    }

    #[cfg(test)]
    pub(in crate::app) fn refresh_workspace_review_observation(&mut self, id: &str) {
        match WorkspaceReviewObservation::load(&self.read_view, self.store.as_ref(), id) {
            Ok(observed) => {
                self.install_workspace_review_observation(id, observed);
            }
            Err(error) => eprintln!("workspace review observation {id}: {error}"),
        }
    }

    /// A task-link write already carries its canonical parent. Update only
    /// that field in the accepted workspace observation, without a SQL read.
    pub(in crate::app) fn install_workspace_review_parent(
        &mut self,
        summary: &crate::reviews::records::ReviewSummary,
    ) -> bool {
        let Some(current) = self
            .snapshot_observations
            .workspace_reviews
            .get_mut(&summary.workspace_id)
        else {
            return false;
        };
        if current.value["active_review"]["task_id"] != summary.task_id
            || current.value["active_review"]["parent_task_id"].as_str()
                == summary.parent_task_id.as_deref()
        {
            return false;
        }
        current.set_parent(summary.parent_task_id.as_deref());
        current.parent_version = self.read_view.next_version();
        true
    }

    pub(in crate::app) fn capture_workspace_review(&self, id: &str) -> Option<Arc<Value>> {
        self.snapshot_observations
            .workspace_reviews
            .get(id)
            .map(|observed| Arc::clone(&observed.value))
    }

    pub(in crate::app) fn snapshot_workspace_review(&self, id: &str, row: &mut Value) {
        if let Some(observed) = self.snapshot_observations.workspace_reviews.get(id) {
            WorkspaceReviewObservation::add_fields(&observed.value, row);
        }
    }
}

/// Maintenance captures workspace membership with its physical observations.
/// SQL runs in the existing unlocked phase, before the publication guard.
#[must_use = "load observations off-lock, then install them before publication"]
pub(in crate::app) struct WorkspaceReviewRefresh {
    reader: WorkspaceReviewReader,
    workspaces: Vec<String>,
    plan_docs: Vec<String>,
}

pub(in crate::app) struct RenderedWorkspaceReviewRefresh {
    observations: Vec<(String, WorkspaceReviewObservation)>,
    plan_docs: Vec<(String, PlanDocObservation)>,
}

impl WorkspaceReviewRefresh {
    pub(super) fn new(
        reader: WorkspaceReviewReader,
        workspaces: Vec<String>,
        plan_docs: Vec<String>,
    ) -> Self {
        Self {
            reader,
            workspaces,
            plan_docs,
        }
    }

    pub(in crate::app) fn load(self) -> RenderedWorkspaceReviewRefresh {
        let refresh = RenderedWorkspaceReviewRefresh {
            observations: self
                .workspaces
                .into_iter()
                .filter_map(|id| self.reader.load(&id).map(|observed| (id, observed)))
                .collect(),
            plan_docs: self
                .plan_docs
                .into_iter()
                .map(|owner| {
                    let observed = PlanDocObservation::load(
                        &self.reader.read_view,
                        self.reader.store.as_ref(),
                        &owner,
                    );
                    (owner, observed)
                })
                .collect(),
        };
        #[cfg(test)]
        super::work_counts::reviews_loaded();
        refresh
    }
}

impl AppState {
    pub(in crate::app) fn install_workspace_review_refresh(
        &mut self,
        refresh: RenderedWorkspaceReviewRefresh,
    ) {
        for (id, observed) in refresh.observations {
            if !self.workspace_review_publication_pending(&id) {
                self.install_workspace_review_observation(&id, observed);
            }
        }
        for (owner, observed) in refresh.plan_docs {
            self.install_plan_doc_observation(owner, observed);
        }
    }
}

/// Owned inputs captured at admission/startup; querying never needs AppState.
pub(in crate::app) struct WorkspaceReviewReader {
    read_view: ReadViewSlot,
    store: Option<Store>,
    #[cfg(test)]
    before: Option<crate::app::OffLockGate>,
    #[cfg(test)]
    loaded: Option<crate::app::OffLockGate>,
}

impl WorkspaceReviewReader {
    #[cfg(test)]
    pub(in crate::app) fn before_next_load_for_test(
        before: impl FnOnce() -> Result<(), String> + 'static,
    ) {
        assert!(NEXT_REVIEW_READ
            .with(|hook| hook.replace(Some(Box::new(before))))
            .is_none());
    }

    pub(in crate::app) fn load(&self, workspace: &str) -> Option<WorkspaceReviewObservation> {
        #[cfg(test)]
        if let Some(gate) = &self.before {
            gate.arrive();
        }
        let observed =
            WorkspaceReviewObservation::load(&self.read_view, self.store.as_ref(), workspace);
        #[cfg(test)]
        if let Some(gate) = &self.loaded {
            gate.arrive();
        }
        match observed {
            Ok(observed) => Some(observed),
            Err(error) => {
                eprintln!("workspace review observation {workspace}: {error}");
                None
            }
        }
    }
}

impl AppState {
    pub(in crate::app) fn workspace_review_reader(&self) -> WorkspaceReviewReader {
        WorkspaceReviewReader {
            read_view: self.read_view.clone(),
            store: self.store.clone(),
            #[cfg(test)]
            before: self.off_lock_review_observation_gate.clone(),
            #[cfg(test)]
            loaded: self.off_lock_review_observation_loaded.clone(),
        }
    }
}
