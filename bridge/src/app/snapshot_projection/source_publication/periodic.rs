//! Maintenance needs repository inputs only. Do not capture conversations,
//! task counts and session summaries twice just to publish source evidence.
use super::*;
use crate::isolation::IsolationAvailability;

pub(in crate::app::snapshot_projection) struct PeriodicSources {
    version: u64,
    projects: Vec<Probe>,
    environments: Vec<Probe>,
}

struct Probe {
    id: String,
    home: Option<PathBuf>,
    root: PathBuf,
    sources: Vec<ProjectSource>,
}

pub(in crate::app::snapshot_projection) struct LoadedSources {
    projects: Vec<(Probe, ProjectObservation)>,
    environments: Vec<(Probe, ProjectObservation)>,
}

impl PeriodicSources {
    pub(in crate::app::snapshot_projection) fn capture(app: &AppState) -> Self {
        Self {
            version: app.read_view.next_version(),
            projects: app
                .projects
                .iter()
                .map(|p| Probe {
                    id: p.id.clone(),
                    home: Some(p.home_path.clone()),
                    root: app.project_worktrees_root(&p.id),
                    sources: p.sources.clone(),
                })
                .collect(),
            environments: app
                .projects
                .environments()
                .map(|e| Probe {
                    id: e.id.clone(),
                    home: e.sources.first().map(|s| s.path.clone()),
                    root: app.worktrees_root.clone(),
                    sources: e.sources.clone(),
                })
                .collect(),
        }
    }

    pub(in crate::app::snapshot_projection) fn render(self) -> LoadedSources {
        let load = |probe: Probe| {
            let available = probe
                .home
                .as_ref()
                .map(|home| IsolationAvailability::of(home, &probe.root))
                .unwrap_or_else(|| IsolationAvailability::unavailable("environment has no source"));
            let sources = probe
                .sources
                .iter()
                .map(ProjectSource::wire)
                .collect::<Vec<_>>();
            let value = json!({
                "path": probe.home.as_ref().map(|path| path.display().to_string()),
                "remote": crate::app::projects::primary_remote(&sources),
                "sources": sources,
                "isolation_available": available,
            });
            (probe, ProjectObservation::new(self.version, value))
        };
        LoadedSources {
            environments: self.environments.into_iter().map(load).collect(),
            projects: self.projects.into_iter().map(load).collect(),
        }
    }
}

impl LoadedSources {
    pub(in crate::app::snapshot_projection) fn install(self, app: &AppState) {
        let mut environments = app.snapshot_observations.environments.lock().unwrap();
        for (probe, incoming) in self.environments {
            if let Some(env) = app.projects.environment(&probe.id) {
                let home = env.sources.first().map_or(Path::new(""), |s| &s.path);
                probe.install(
                    &mut environments,
                    incoming,
                    &env.sources,
                    home,
                    &app.worktrees_root,
                );
            }
        }
        environments.retain(|id, _| app.projects.environment(id).is_some());
        drop(environments);

        let mut projects = app.snapshot_observations.projects.lock().unwrap();
        for (probe, incoming) in self.projects {
            if let Some(p) = app.projects.get(&probe.id) {
                probe.install(
                    &mut projects,
                    incoming,
                    &p.sources,
                    &p.home_path,
                    &app.project_worktrees_root(&p.id),
                );
            }
        }
        projects.retain(|id, _| app.projects.get(id).is_some());
    }
}

impl Probe {
    fn install(
        self,
        observations: &mut BTreeMap<String, ProjectObservation>,
        incoming: ProjectObservation,
        sources: &[ProjectSource],
        home: &Path,
        root: &Path,
    ) {
        // On a stable registration the off-lock row already has the exact
        // canonical shape. Ties, including equal-value source syncs, belong
        // to the incumbent. Let the normal per-source merge resolve races.
        let newer = observations.get(&self.id).is_none_or(|old| {
            old.version < incoming.version
                && old.source_versions.values().all(|v| *v < incoming.version)
        });
        if newer
            && self.root == root
            && self
                .home
                .as_ref()
                .is_some_and(|path| path.as_os_str() == home.as_os_str())
            && self.sources == sources
        {
            observations.insert(self.id, incoming);
        } else {
            publish_source_observation(
                observations,
                &self.id,
                incoming,
                sources,
                home,
                self.root == root,
            );
        }
    }
}
