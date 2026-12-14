//! Task observation loads for periodic snapshot maintenance.
use super::*;
use crate::store::{ReadPool, StoreError, TrackerTaskObservation};

#[derive(Default)]
pub(super) struct ProjectTaskRows {
    generation: u64,
    counts: (u64, u64),
    watched: Vec<Arc<Value>>,
}

struct ProjectTaskScope {
    id: String,
    key: String,
    generation: u64,
}

#[must_use = "load task observations off-lock, then install them before publication"]
pub(in crate::app) struct ProjectTaskRefresh {
    pool: Option<ReadPool>,
    projects: Vec<ProjectTaskScope>,
}

pub(in crate::app) struct LoadedProjectTaskRefresh(Vec<LoadedProjectTasks>);

struct LoadedProjectTasks {
    scope: ProjectTaskScope,
    counts: (u64, u64),
    watched: Vec<TrackerTaskObservation>,
}

impl ProjectTaskRefresh {
    pub(in crate::app) fn load(self) -> LoadedProjectTaskRefresh {
        // If request readers have borrowed the whole pool, keep the accepted
        // rows and try again on the next tick.
        let Some(mut connection) = self.pool.and_then(|pool| pool.try_acquire()) else {
            return LoadedProjectTaskRefresh(Vec::new());
        };
        let mut loaded = Vec::new();
        for scope in self.projects {
            let result = connection
                .read(|transaction| {
                    let counts = transaction.tracker_project_counts(&scope.key)?;
                    let watched = transaction.watched_tracker_task_observations(&scope.key)?;
                    Ok::<_, StoreError>((counts, watched))
                })
                .and_then(std::convert::identity);
            match result {
                Ok((counts, watched)) => loaded.push(LoadedProjectTasks {
                    scope,
                    counts,
                    watched,
                }),
                Err(error) => eprintln!(
                    "project task observation refresh {}: {error}. Retaining committed rows",
                    scope.id
                ),
            }
        }
        LoadedProjectTaskRefresh(loaded)
    }
}

impl AppState {
    pub(in crate::app) fn capture_project_task_refresh(&self) -> ProjectTaskRefresh {
        let rows = self.snapshot_observations.project_tasks.lock().unwrap();
        ProjectTaskRefresh {
            pool: self.store.as_ref().map(crate::store::Store::read_pool),
            projects: self
                .projects
                .iter()
                .map(|project| ProjectTaskScope {
                    id: project.id.clone(),
                    key: project.project_key.clone(),
                    generation: rows.get(&project.id).map_or(0, |row| row.generation),
                })
                .collect(),
        }
    }

    pub(in crate::app) fn install_project_task_refresh(&self, refresh: LoadedProjectTaskRefresh) {
        let mut rows = self.snapshot_observations.project_tasks.lock().unwrap();
        rows.retain(|id, _| self.projects.get(id).is_some());
        for LoadedProjectTasks {
            scope,
            counts,
            watched,
        } in refresh.0
        {
            if self
                .projects
                .get(&scope.id)
                .is_none_or(|project| project.project_key != scope.key)
            {
                continue;
            }
            let current = rows.entry(scope.id.clone()).or_default();
            if current.generation != scope.generation {
                continue;
            }
            *current = ProjectTaskRows {
                generation: self.read_view.next_version(),
                counts,
                watched: watched
                    .iter()
                    .filter_map(|observation| {
                        self.watched_task_observation_row(&scope.id, observation)
                    })
                    .map(Arc::new)
                    .collect(),
            };
        }
    }

    pub(in crate::app) fn refresh_snapshot_task_observations(&self) -> Result<(), String> {
        self.snapshot_observations
            .project_tasks
            .lock()
            .unwrap()
            .retain(|id, _| self.projects.get(id).is_some());
        for project in self.projects.iter() {
            self.refresh_project_task_counts(&project.id)?;
            self.refresh_project_snapshot_task_observations(&project.id)?;
        }
        Ok(())
    }

    pub(in crate::app) fn refresh_project_task_counts(&self, project: &str) -> Result<(), String> {
        let counts = match &self.store {
            Some(store) => store
                .tracker_project_counts(&self.tracker_project_path(project)?)
                .map_err(|error| error.to_string()),
            None => Ok((0, 0)),
        };
        let mut rows = self.snapshot_observations.project_tasks.lock().unwrap();
        let current = rows.entry(project.to_owned()).or_default();
        // A committed task write fences old maintenance even if its own
        // observation query fails and the previous counts must stay visible.
        current.generation = self.read_view.next_version();
        current.counts = counts?;
        Ok(())
    }

    pub(in crate::app) fn project_task_counts(&self, project: &str) -> (u64, u64) {
        self.snapshot_observations
            .project_tasks
            .lock()
            .unwrap()
            .get(project)
            .map_or((0, 0), |row| row.counts)
    }

    pub(in crate::app) fn refresh_project_snapshot_task_observations(
        &self,
        project: &str,
    ) -> Result<(), String> {
        let watched = self.watched_task_rows_for_project(project);
        let mut rows = self.snapshot_observations.project_tasks.lock().unwrap();
        let current = rows.entry(project.to_owned()).or_default();
        current.generation = self.read_view.next_version();
        current.watched = watched?.into_iter().map(Arc::new).collect();
        Ok(())
    }

    pub(in crate::app) fn install_snapshot_watched_task(
        &self,
        project: &str,
        task: &str,
        row: Option<Value>,
    ) {
        let mut projects = self.snapshot_observations.project_tasks.lock().unwrap();
        let current = projects.entry(project.to_owned()).or_default();
        current.generation = self.read_view.next_version();
        let rows = &mut current.watched;
        match row {
            Some(row) => match rows.iter_mut().find(|row| row["task_id"] == task) {
                Some(current) => *current = Arc::new(row),
                None => rows.push(Arc::new(row)),
            },
            None => rows.retain(|row| row["task_id"] != task),
        }
    }

    pub(in crate::app) fn install_snapshot_task_delivery(
        &self,
        project: &str,
        task: &str,
        assignment: Value,
    ) -> bool {
        let mut projects = self.snapshot_observations.project_tasks.lock().unwrap();
        let current = projects.entry(project.to_owned()).or_default();
        // The delivery service committed a change even if the task has no inbox row.
        current.generation = self.read_view.next_version();
        let Some(row) = current
            .watched
            .iter_mut()
            .find(|row| row["task_id"] == task)
        else {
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
        let mut projects = self.snapshot_observations.project_tasks.lock().unwrap();
        let Some(current) = projects.get_mut(project) else {
            return false;
        };
        let mut changed = false;
        for row in &mut current.watched {
            if row["parent"]["id"] == parent.id && row["parent"]["title"] != parent.title {
                Arc::make_mut(row)["parent"]["title"] = json!(parent.title);
                changed = true;
            }
        }
        if changed {
            current.generation = self.read_view.next_version();
        }
        changed
    }

    pub(in crate::app) fn snapshot_watched_task_rows(&self) -> Vec<Value> {
        self.snapshot_watched_task_shared_rows()
            .into_iter()
            .map(|row| row.as_ref().clone())
            .collect()
    }

    pub(in crate::app) fn snapshot_watched_task_shared_rows(&self) -> Vec<Arc<Value>> {
        self.snapshot_observations
            .project_tasks
            .lock()
            .unwrap()
            .iter()
            .filter(|(id, _)| self.projects.get(id).is_some())
            .flat_map(|(_, rows)| &rows.watched)
            .cloned()
            .collect()
    }
}
