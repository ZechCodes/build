//! Task observation loads for periodic snapshot maintenance.
use super::*;
use crate::app::projects::Project;
use crate::app::tracker::PreparedWatchedTask;
use crate::store::{ReadPool, StoreError, TrackerTaskObservation, WatchedCommentCache};

mod sources;
pub(super) use sources::TaskSources;
use sources::WatchedTasks;

pub(super) struct ProjectTaskRows {
    registration: ProjectRegistration,
    generation: u64,
    counts: (u64, u64),
    watched: WatchedTasks,
    comments: WatchedCommentCache,
}

impl ProjectTaskRows {
    fn new(project: &Project) -> Self {
        Self {
            registration: ProjectRegistration::capture(project),
            generation: 0,
            counts: (0, 0),
            watched: WatchedTasks::default(),
            comments: WatchedCommentCache::default(),
        }
    }

    fn for_project<'a>(rows: &'a mut BTreeMap<String, Self>, project: &Project) -> &'a mut Self {
        let current = rows
            .entry(project.id.clone())
            .or_insert_with(|| Self::new(project));
        if !current.registration.matches(project) {
            *current = Self::new(project);
        }
        current
    }
}

struct ProjectRegistration {
    generation: Option<u64>,
    key: String,
}

impl ProjectRegistration {
    fn capture(project: &Project) -> Self {
        Self {
            generation: Some(project.registration_generation),
            key: project.project_key.clone(),
        }
    }

    fn matches(&self, project: &Project) -> bool {
        self.generation == Some(project.registration_generation) && self.key == project.project_key
    }
}

struct ProjectTaskScope {
    id: String,
    prior: WatchedTasks,
    comments: WatchedCommentCache,
    registration: ProjectRegistration,
    generation: u64,
}

impl ProjectTaskScope {
    fn returning(entry: &Value) -> Option<Self> {
        let id = entry["id"].as_str()?.to_owned();
        let key = crate::app::projects::configured_project_key(entry)?;
        // A legacy path key follows a symlink to the returning home. A
        // sibling's opaque key never follows that path. Check the result
        // against the final registration before installing any rows.
        let key = if Some(key) == crate::app::projects::configured_primary_path(entry) {
            std::fs::canonicalize(key).ok()?.display().to_string()
        } else {
            key.to_owned()
        };
        Some(Self {
            id,
            prior: WatchedTasks::default(),
            comments: WatchedCommentCache::default(),
            registration: ProjectRegistration {
                generation: None,
                key,
            },
            generation: 0,
        })
    }
}

#[must_use = "load task observations off-lock, then install them before publication"]
pub(in crate::app) struct ProjectTaskRefresh {
    pool: Option<ReadPool>,
    projects: Vec<ProjectTaskScope>,
}

pub(super) struct ProjectTaskObservations(Vec<LoadedProjectTasks<TrackerTaskObservation>>);

pub(in crate::app) struct LoadedProjectTaskRefresh(Vec<LoadedProjectTasks<PreparedWatchedTask>>);

struct LoadedProjectTasks<T> {
    scope: ProjectTaskScope,
    counts: (u64, u64),
    watched: Vec<T>,
}

impl ProjectTaskRefresh {
    pub(super) fn with_returning(mut self, returned: &[Value]) -> Self {
        self.projects
            .extend(returned.iter().filter_map(ProjectTaskScope::returning));
        self
    }

    #[cfg(test)]
    pub(in crate::app) fn load(self) -> LoadedProjectTaskRefresh {
        self.read().prepare()
    }

    pub(super) fn read(self) -> ProjectTaskObservations {
        // If request readers have borrowed the whole pool, keep the accepted
        // rows and try again on the next tick.
        let Some(mut connection) = self.pool.and_then(|pool| pool.try_acquire()) else {
            return ProjectTaskObservations(Vec::new());
        };
        let mut loaded = Vec::new();
        for mut scope in self.projects {
            let result = connection
                .read(|transaction| {
                    let key = &scope.registration.key;
                    let counts = transaction.tracker_project_counts(key)?;
                    let (watched, comments) =
                        transaction.watched_tracker_task_refresh(key, &scope.comments)?;
                    Ok::<_, StoreError>((counts, watched, comments))
                })
                .and_then(std::convert::identity);
            match result {
                Ok((counts, watched, comments)) => {
                    scope.comments = comments;
                    loaded.push(LoadedProjectTasks {
                        scope,
                        counts,
                        watched,
                    });
                }
                Err(error) => eprintln!(
                    "project task observation refresh {}: {error}. Retaining committed rows",
                    scope.id
                ),
            }
        }
        ProjectTaskObservations(loaded)
    }
}

impl ProjectTaskObservations {
    pub(super) fn prepare(self) -> LoadedProjectTaskRefresh {
        LoadedProjectTaskRefresh(
            self.0
                .into_iter()
                .map(LoadedProjectTasks::prepare)
                .collect(),
        )
    }
}

impl LoadedProjectTasks<TrackerTaskObservation> {
    fn prepare(self) -> LoadedProjectTasks<PreparedWatchedTask> {
        let watched = self
            .watched
            .iter()
            .filter_map(|observation| {
                PreparedWatchedTask::render(
                    &self.scope.id,
                    observation,
                    self.scope.prior.get(observation.task.id.as_str()),
                )
            })
            .collect();
        LoadedProjectTasks {
            scope: self.scope,
            counts: self.counts,
            watched,
        }
    }
}

impl LoadedProjectTaskRefresh {
    /// Only bind parked rows to projects this exact workspace refresh
    /// restored. An independently registered project keeps its own rows.
    pub(super) fn bind_revivals(&mut self, app: &AppState, revived: &[String]) {
        for loaded in &mut self.0 {
            let scope = &mut loaded.scope;
            if scope.registration.generation.is_none() && revived.contains(&scope.id) {
                scope.registration.generation = app
                    .projects
                    .get(&scope.id)
                    .map(|project| project.registration_generation);
            }
        }
    }
}

impl AppState {
    pub(in crate::app) fn snapshot_task_observation_versions(&self) -> Vec<(String, u64)> {
        self.snapshot_observations
            .project_tasks
            .lock()
            .unwrap()
            .iter()
            .map(|(id, rows)| (id.clone(), rows.generation))
            .collect()
    }

    pub(in crate::app) fn capture_project_task_refresh(&self) -> ProjectTaskRefresh {
        let rows = self.snapshot_observations.project_tasks.lock().unwrap();
        ProjectTaskRefresh {
            pool: self.store.as_ref().map(crate::store::Store::read_pool),
            projects: self
                .projects
                .iter()
                .map(|project| {
                    let row = rows
                        .get(&project.id)
                        .filter(|row| row.registration.matches(project));
                    ProjectTaskScope {
                        id: project.id.clone(),
                        registration: ProjectRegistration::capture(project),
                        generation: row.map_or(0, |row| row.generation),
                        prior: row.map(|row| row.watched.clone()).unwrap_or_default(),
                        comments: row.map(|row| row.comments.clone()).unwrap_or_default(),
                    }
                })
                .collect(),
        }
    }

    pub(in crate::app) fn install_project_task_refresh(&self, refresh: LoadedProjectTaskRefresh) {
        let mut rows = self.snapshot_observations.project_tasks.lock().unwrap();
        rows.retain(|id, row| {
            self.projects
                .get(id)
                .is_some_and(|project| row.registration.matches(project))
        });
        for LoadedProjectTasks {
            scope,
            counts,
            watched,
        } in refresh.0
        {
            if self.project_review_publication_pending(&scope.id) {
                continue;
            }
            if self
                .projects
                .get(&scope.id)
                .is_none_or(|project| !scope.registration.matches(project))
            {
                continue;
            }
            if rows.get(&scope.id).map_or(0, |row| row.generation) != scope.generation {
                continue;
            }
            let watched = scope
                .prior
                .with_complete_rows(watched.into_iter().map(|row| row.install(self)).collect());
            rows.insert(
                scope.id,
                ProjectTaskRows {
                    registration: scope.registration,
                    generation: self.read_view.next_version(),
                    counts,
                    watched,
                    comments: scope.comments,
                },
            );
        }
    }

    pub(in crate::app) fn refresh_snapshot_task_observations(&self) -> Result<(), String> {
        self.snapshot_observations
            .project_tasks
            .lock()
            .unwrap()
            .retain(|id, row| {
                self.projects
                    .get(id)
                    .is_some_and(|project| row.registration.matches(project))
            });
        for project in self.projects.iter() {
            self.refresh_project_task_counts(&project.id)?;
            self.refresh_project_snapshot_task_observations(&project.id)?;
        }
        Ok(())
    }

    pub(in crate::app) fn refresh_project_task_counts(&self, project: &str) -> Result<(), String> {
        let project = self
            .projects
            .get(project)
            .ok_or_else(|| format!("unknown project_id: {project}"))?;
        let counts = match &self.store {
            Some(store) => store
                .tracker_project_counts(&project.project_key)
                .map_err(|error| error.to_string()),
            None => Ok((0, 0)),
        };
        let mut rows = self.snapshot_observations.project_tasks.lock().unwrap();
        let current = ProjectTaskRows::for_project(&mut rows, project);
        // A committed task write fences old maintenance even if its own
        // observation query fails and the previous counts must stay visible.
        current.generation = self.read_view.next_version();
        current.counts = counts?;
        Ok(())
    }

    pub(in crate::app) fn project_task_counts(&self, project: &str) -> (u64, u64) {
        self.projects
            .get(project)
            .map_or((0, 0), |project| self.project_task_counts_of(project))
    }

    pub(in crate::app) fn project_task_observation_generation(&self, project: &str) -> Option<u64> {
        let project = self.projects.get(project)?;
        self.snapshot_observations
            .project_tasks
            .lock()
            .unwrap()
            .get(&project.id)
            .filter(|row| row.registration.matches(project))
            .map(|row| row.generation)
    }

    pub(in crate::app) fn project_task_counts_of(&self, project: &Project) -> (u64, u64) {
        self.snapshot_observations
            .project_tasks
            .lock()
            .unwrap()
            .get(&project.id)
            .filter(|row| row.registration.matches(project))
            .map_or((0, 0), |row| row.counts)
    }

    pub(in crate::app) fn refresh_project_snapshot_task_observations(
        &self,
        project: &str,
    ) -> Result<(), String> {
        let project = self
            .projects
            .get(project)
            .ok_or_else(|| format!("unknown project_id: {project}"))?;
        let watched = self.watched_task_rows_for_project(&project.id);
        let mut rows = self.snapshot_observations.project_tasks.lock().unwrap();
        let current = ProjectTaskRows::for_project(&mut rows, project);
        current.generation = self.read_view.next_version();
        current.watched = current
            .watched
            .with_complete_rows(watched?.into_iter().map(Arc::new).collect());
        Ok(())
    }

    pub(in crate::app) fn install_snapshot_watched_task(
        &self,
        project: &str,
        task: &str,
        row: Option<Value>,
    ) {
        self.install_snapshot_watched_task_row(project, task, row.map(Arc::new));
    }

    pub(in crate::app) fn install_snapshot_watched_task_row(
        &self,
        project: &str,
        task: &str,
        row: Option<Arc<Value>>,
    ) {
        self.edit_project_watched_tasks(project, |watched| watched.edit(task, row));
    }

    /// A durable event fences older maintenance rows even if its own
    /// observation failed. Keep the accepted rows until the next refresh.
    pub(in crate::app) fn fence_snapshot_watched_tasks(&self, project: &str) {
        self.edit_project_watched_tasks(project, |_| {});
    }

    fn edit_project_watched_tasks(&self, project: &str, edit: impl FnOnce(&mut WatchedTasks)) {
        let Some(project) = self.projects.get(project) else {
            return;
        };
        let mut projects = self.snapshot_observations.project_tasks.lock().unwrap();
        let current = ProjectTaskRows::for_project(&mut projects, project);
        current.generation = self.read_view.next_version();
        edit(&mut current.watched);
    }

    pub(in crate::app) fn install_snapshot_task_delivery(
        &self,
        project: &str,
        task: &str,
        assignment: Value,
    ) -> bool {
        let Some(project) = self.projects.get(project) else {
            return false;
        };
        let mut projects = self.snapshot_observations.project_tasks.lock().unwrap();
        let current = ProjectTaskRows::for_project(&mut projects, project);
        // The delivery service committed a change even if the task has no inbox row.
        current.generation = self.read_view.next_version();
        let Some(row) = current.watched.get_mut(task) else {
            return false;
        };
        if row["deferred_assignment"] == assignment {
            return false;
        }
        Arc::make_mut(row)["deferred_assignment"] = assignment;
        true
    }

    pub(in crate::app) fn install_snapshot_task_parent_title(
        &self,
        project: &str,
        parent: &crate::tracker::Task,
    ) -> bool {
        let Some(project) = self.projects.get(project) else {
            return false;
        };
        let mut projects = self.snapshot_observations.project_tasks.lock().unwrap();
        let Some(current) = projects
            .get_mut(&project.id)
            .filter(|row| row.registration.matches(project))
        else {
            return false;
        };
        let changed = current
            .watched
            .sources
            .iter()
            .filter(|(_, row)| {
                row.0["parent"]["id"] == parent.id && row.0["parent"]["title"] != parent.title
            })
            .map(|(position, row)| {
                let mut row = Arc::clone(&row.0);
                Arc::make_mut(&mut row)["parent"]["title"] = json!(parent.title);
                (*position, row)
            })
            .collect::<Vec<_>>();
        if changed.is_empty() {
            return false;
        }
        current.generation = self.read_view.next_version();
        for (position, row) in changed {
            current.watched.replace(position, row);
        }
        true
    }

    pub(in crate::app) fn snapshot_watched_task_rows(&self) -> Vec<Value> {
        self.snapshot_watched_task_shared_rows()
            .into_iter()
            .map(|row| row.as_ref().clone())
            .collect()
    }

    pub(in crate::app) fn snapshot_watched_task_shared_rows(&self) -> Vec<Arc<Value>> {
        self.snapshot_watched_task_sources()
            .into_values()
            .flat_map(|rows| rows.into_iter().map(|(_, row)| row.0))
            .inspect(|_| {
                #[cfg(test)]
                super::work_counts::item_order::task_source();
            })
            .collect()
    }

    pub(super) fn snapshot_watched_task_sources(&self) -> TaskSources {
        self.snapshot_observations
            .project_tasks
            .lock()
            .unwrap()
            .iter()
            .filter(|(id, row)| {
                !row.watched.sources.is_empty()
                    && self
                        .projects
                        .get(id)
                        .is_some_and(|project| row.registration.matches(project))
            })
            .map(|(id, row)| (id.clone(), row.watched.sources.clone()))
            .collect()
    }
}
