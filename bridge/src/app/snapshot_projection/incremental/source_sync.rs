//! A sync-status tick patches the accepted list rows and their push payloads.
use super::*;
use crate::app::projects::ProjectSource;
use crate::changes::BoardLists;

impl AppState {
    /// A maintenance pass may have installed its observations while its list
    /// projection is still assembling. A status-only delta must not supersede
    /// that material projection while carrying the old repository values.
    pub(in crate::app) fn unpublished_source_repositories(&self) -> BTreeSet<PathBuf> {
        let view = self.read_view.load();
        let Some(cache) = &view.global else {
            return BTreeSet::new();
        };
        let mut changed = BTreeSet::new();
        let projects = self.snapshot_observations.projects.lock().unwrap();
        for row in &cache.projects {
            if let (Some(accepted), Some(live)) = (row.value.leaf(), projects.get(&row.id)) {
                collect_project_repository_drift(accepted, &live.value, &mut changed);
            }
        }
        self.collect_environment_repository_drift(cache, &projects, &mut changed);
        changed
    }

    fn collect_environment_repository_drift(
        &self,
        cache: &GlobalProjection,
        projects: &BTreeMap<String, ProjectObservation>,
        changed: &mut BTreeSet<PathBuf>,
    ) {
        let observations = self.snapshot_observations.environments.lock().unwrap();
        let Some(rows) = cache
            .board_fields
            .get("environments")
            .and_then(SharedJson::leaf)
            .and_then(Value::as_array)
        else {
            return;
        };
        let mut by_environment = BTreeMap::<&str, Vec<&ProjectObservation>>::new();
        for project in self.projects.iter() {
            if let Some(observed) = projects.get(&project.id) {
                by_environment
                    .entry(&project.environment_id)
                    .or_default()
                    .push(observed);
            }
        }
        for row in rows {
            let Some(environment) = row["environment_id"]
                .as_str()
                .and_then(|id| self.projects.environment(id))
            else {
                continue;
            };
            let project_observations = by_environment
                .get(environment.id.as_str())
                .map_or(&[][..], Vec::as_slice);
            let cached = observations.get(&environment.id);
            collect_environment_repository_drift(
                row,
                environment,
                project_observations,
                cached,
                self.isolation,
                changed,
            );
        }
    }

    pub(in crate::app) fn note_source_sync_status_changed(&self) {
        if self.defer_maintenance_notice(BoardLists::PROJECTS) {
            return;
        }
        if self.can_publish_snapshot_projection() {
            self.read_view.publish_current(|previous, version| {
                self.prepare_source_sync_statuses(previous, version)
            });
        }
        self.changes.note_board_lists(BoardLists::PROJECTS);
    }

    fn prepare_source_sync_statuses(
        &self,
        previous: &ReadView,
        version: u64,
    ) -> Option<SnapshotDelta> {
        let mut cache = previous.global.as_deref()?.clone();
        let projects_changed = self.patch_project_sync_statuses(&mut cache);
        let environments = self.patch_environment_sync_statuses(&cache);
        if !projects_changed && environments.is_none() {
            return None;
        }
        let mut delta = SnapshotDelta::new(version);
        if let Some(environments) = environments {
            let mut board = previous.get_shared("board.list", "")?.fields()?.clone();
            board.insert("environments".into(), environments.clone());
            delta = delta
                .put_shared("board.list", "", SharedJson::object(board))
                .put_shared(
                    "environment.list",
                    "",
                    SharedJson::object([("environments".into(), environments.clone())]),
                );
            cache
                .board_fields
                .insert("environments".into(), environments);
        }
        let projects = rows::array(&cache.projects);
        if projects_changed {
            if let Some(layout) = &mut cache.layout {
                Arc::make_mut(layout).refresh_source_sync_statuses(self);
            }
            delta = delta.put_shared(
                "project.list",
                "",
                SharedJson::object([("projects".into(), projects.clone())]),
            );
        }
        let facts = (*previous.facts)
            .clone()
            .with_source_sync_lists(projects, cache.board_fields["environments"].clone());
        Some(delta.set_global(Arc::new(cache)).set_facts(Arc::new(facts)))
    }

    fn patch_project_sync_statuses(&self, cache: &mut GlobalProjection) -> bool {
        let mut changed = false;
        for row in &mut cache.projects {
            let Some(project) = self.projects.get(&row.id) else {
                continue;
            };
            let value = row.value.leaf().expect("project row is a rendered leaf");
            if let Some(value) = patch_status_row(value, &project.sources) {
                *row = rows::Row::new("project_id", value);
                changed = true;
            }
        }
        changed
    }

    fn patch_environment_sync_statuses(&self, cache: &GlobalProjection) -> Option<SharedJson> {
        let mut changed = false;
        let mut environments = cache.board_fields["environments"].leaf()?.clone();
        for row in environments.as_array_mut()? {
            let Some(environment) = row["environment_id"]
                .as_str()
                .and_then(|id| self.projects.environment(id))
            else {
                continue;
            };
            if let Some(value) = patch_status_row(row, &environment.sources) {
                *row = value;
                changed = true;
            }
        }
        changed.then(|| SharedJson::value(environments))
    }
}

pub(super) fn patch_status_row(row: &Value, sources: &[ProjectSource]) -> Option<Value> {
    let mut updated = None;
    for (index, item) in row["sources"].as_array()?.iter().enumerate() {
        let Some(source) = sources.iter().find(|source| {
            item["id"] == source.id
                && item["path"] == source.path.display().to_string()
                && item["base_branch"] == source.base_branch
                && item["is_git"] == source.is_git
        }) else {
            continue;
        };
        let sync = json!(source.sync_status);
        if item["sync"] != sync {
            updated.get_or_insert_with(|| row.clone())["sources"][index]["sync"] = sync;
        }
    }
    updated
}

fn collect_project_repository_drift(
    accepted: &Value,
    live: &Value,
    changed: &mut BTreeSet<PathBuf>,
) {
    for source in live["sources"].as_array().into_iter().flatten() {
        if let Some(previous) = accepted["sources"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|row| {
                row["id"] == source["id"]
                    && row["path"] == source["path"]
                    && row["is_git"] == source["is_git"]
            })
        {
            if previous["remote"] != source["remote"] {
                changed.extend(source["path"].as_str().map(PathBuf::from));
            }
        }
    }
    if accepted["path"] == live["path"]
        && accepted["isolation_available"] != live["isolation_available"]
    {
        changed.extend(live["path"].as_str().map(PathBuf::from));
    }
}

fn collect_environment_repository_drift(
    accepted: &Value,
    environment: &crate::app::environments::Environment,
    projects: &[&ProjectObservation],
    cached: Option<&ProjectObservation>,
    isolation: crate::isolation::Isolation,
    changed: &mut BTreeSet<PathBuf>,
) {
    use super::super::environments::{environment_rift_available, environment_source_remote};
    use crate::isolation::Isolation;

    for source in &environment.sources {
        if let Some(previous) = accepted["sources"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|row| {
                row["id"] == source.id
                    && row["path"] == source.path.display().to_string()
                    && row["is_git"] == source.is_git
            })
        {
            if previous["remote"] != environment_source_remote(source, projects, cached) {
                changed.insert(source.path.clone());
            }
        }
    }
    let home = environment.sources.first();
    let requested = environment.isolation.unwrap_or(isolation);
    let effective =
        if requested == Isolation::Rift && !environment_rift_available(home, projects, cached) {
            Isolation::default()
        } else {
            requested
        };
    if accepted["isolation_effective"] != json!(effective) {
        changed.extend(home.map(|source| source.path.clone()));
    }
}
