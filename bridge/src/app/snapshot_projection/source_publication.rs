//! The sole insertion point for producer-owned source remote observations.
mod periodic;
use super::*;
use crate::app::projects::ProjectSource;
pub(super) use periodic::{LoadedSources, PeriodicSources};
use std::path::Path;

type SourceInput = (String, String, bool);

fn source_input(row: &Value) -> SourceInput {
    (
        row["id"].as_str().unwrap_or_default().into(),
        row["path"].as_str().unwrap_or_default().into(),
        row["is_git"].as_bool().unwrap_or(false),
    )
}

fn registered_input(source: &ProjectSource) -> SourceInput {
    (
        source.id.clone(),
        source.path.display().to_string(),
        source.is_git,
    )
}

impl ProjectObservation {
    pub(super) fn new(version: u64, value: Value) -> Self {
        #[cfg(test)]
        crate::app::snapshot_projection::work_counts::install::charge("source index");
        let source_versions = value["sources"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|row| (source_input(row), version))
            .collect();
        Self {
            version,
            value,
            source_versions,
        }
    }
    pub(super) fn source_version(&self, row: &Value) -> u64 {
        self.source_versions
            .get(&source_input(row))
            .copied()
            .unwrap_or(self.version)
    }

    /// Equal values still supersede older producer reads. Keep the installed
    /// rows in place while advancing compatible remote and availability fences.
    fn advance_equal_source_facts(
        &mut self,
        version: u64,
        incoming: &Value,
        target: &ObservationTarget<'_>,
        changed: &mut BTreeSet<PathBuf>,
    ) -> bool {
        let mut material = self.advance_equal_availability(version, incoming, target, changed);
        for source in target.sources {
            let key = registered_input(source);
            let Some(row) = source_row(incoming, &key) else {
                continue;
            };
            if self.advance_equal_remote(version, key, row) {
                changed.insert(source.path.clone());
                material = true;
            }
        }
        material
    }

    fn advance_equal_availability(
        &mut self,
        version: u64,
        incoming: &Value,
        target: &ObservationTarget<'_>,
        changed: &mut BTreeSet<PathBuf>,
    ) -> bool {
        if !target.availability_matches
            || version < self.version
            || incoming["path"] != target.home.display().to_string()
        {
            return false;
        }
        if incoming["path"] != self.value["path"]
            || incoming["isolation_available"] != self.value["isolation_available"]
        {
            changed.insert(target.home.to_path_buf());
            true
        } else {
            self.version = version;
            false
        }
    }

    fn advance_equal_remote(&mut self, version: u64, key: SourceInput, incoming: &Value) -> bool {
        let Some(previous) = source_row(&self.value, &key) else {
            return true;
        };
        if version < self.source_version(previous) {
            return false;
        }
        if incoming["remote"] != previous["remote"] {
            return true;
        }
        self.source_versions.insert(key, version);
        false
    }
}

fn source_row<'a>(value: &'a Value, key: &SourceInput) -> Option<&'a Value> {
    value["sources"]
        .as_array()?
        .iter()
        .find(|row| row["id"] == key.0 && row["path"] == key.1 && row["is_git"] == key.2)
}

struct ObservationTarget<'a> {
    id: &'a str,
    sources: &'a [ProjectSource],
    home: &'a Path,
    availability_matches: bool,
}

impl RenderedProjectSnapshotRefresh {
    pub(super) fn install_source_sync_observations(
        self,
        app: &AppState,
        changed: &mut BTreeSet<PathBuf>,
    ) {
        let mut projects = app.snapshot_observations.projects.lock().unwrap();
        for (row, value) in self.rows {
            if let Some(project) = app.projects.get(&row.project_id) {
                let target = ObservationTarget {
                    id: &project.id,
                    sources: &project.sources,
                    home: &project.home_path,
                    availability_matches: row.worktrees_root
                        == app.project_worktrees_root(&project.id),
                };
                install_source_sync_observation(
                    &mut projects,
                    target,
                    self.version,
                    value,
                    changed,
                );
            }
        }
        drop(projects);

        let mut environments = app.snapshot_observations.environments.lock().unwrap();
        for (row, value) in self.environments {
            if let Some(environment) = app.projects.environment(&row.id) {
                let target = ObservationTarget {
                    id: &environment.id,
                    sources: &environment.sources,
                    home: environment
                        .sources
                        .first()
                        .map_or(Path::new(""), |source| source.path.as_path()),
                    availability_matches: row.worktrees_root == app.worktrees_root,
                };
                install_source_sync_observation(
                    &mut environments,
                    target,
                    self.version,
                    value,
                    changed,
                );
            }
        }
    }
}

fn install_source_sync_observation(
    observations: &mut BTreeMap<String, ProjectObservation>,
    target: ObservationTarget<'_>,
    version: u64,
    incoming: Value,
    changed: &mut BTreeSet<PathBuf>,
) {
    let material = match observations.get_mut(target.id) {
        Some(previous) => previous.advance_equal_source_facts(version, &incoming, &target, changed),
        None => {
            changed.extend(
                target
                    .sources
                    .iter()
                    .filter(|source| source_row(&incoming, &registered_input(source)).is_some())
                    .map(|source| source.path.clone()),
            );
            true
        }
    };
    if material {
        publish_source_observation(
            observations,
            target.id,
            ProjectObservation::new(version, incoming),
            target.sources,
            target.home,
            target.availability_matches,
        );
    }
}

/// No discovery or IO is permitted here. An observation may describe prospective
/// configuration: accept only source inputs still present in the current owner,
/// and compare versions independently so a changed source cannot age its siblings.
pub(super) fn publish_source_observation(
    observations: &mut BTreeMap<String, ProjectObservation>,
    id: &str,
    incoming: ProjectObservation,
    sources: &[ProjectSource],
    home: &Path,
    availability_matches: bool,
) {
    let previous = observations.get(id);
    let mut versions = BTreeMap::new();
    let rows = sources
        .iter()
        .filter_map(|source| {
            let key = registered_input(source);
            let selected = [Some(&incoming), previous]
                .into_iter()
                .flatten()
                .filter_map(|observation| {
                    let row = observation.value["sources"]
                        .as_array()?
                        .iter()
                        .find(|row| source_input(row) == key)?;
                    Some((observation.source_version(row), row))
                })
                .max_by_key(|(version, _)| *version)?;
            versions.insert(key, selected.0);
            Some(selected.1.clone())
        })
        .collect::<Vec<_>>();
    let available = [availability_matches.then_some(&incoming), previous]
        .into_iter()
        .flatten()
        .filter(|observation| observation.value["path"] == home.display().to_string())
        .max_by_key(|observation| observation.version);
    let isolation_available = available
        .map(|o| o.value["isolation_available"].clone())
        .unwrap_or_else(|| {
            json!(crate::isolation::IsolationAvailability::unavailable(
                "repository observation pending"
            ))
        });
    let value = json!({
        "path": home.display().to_string(),
        "remote": crate::app::projects::primary_remote(&rows),
        "sources": rows,
        "isolation_available": isolation_available,
    });
    let version = available.map(|o| o.version).unwrap_or_default();
    observations.insert(
        id.to_owned(),
        ProjectObservation {
            version,
            value,
            source_versions: versions,
        },
    );
}
