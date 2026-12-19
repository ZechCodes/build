//! Stage project configuration and its read view before the durable commit.
use super::project_registry::ProjectConfiguration;
use super::ProjectRegistry;
use crate::app::snapshot_projection::{ProjectSnapshotRefresh, RenderedProjectSnapshotRefresh};
use crate::app::AppState;
use serde_json::Value;

impl AppState {
    pub(in crate::app) fn commit_project_configuration(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
    ) -> Result<Value, String> {
        self.commit_project_configuration_using(id, false, change, None, |app, id| {
            Ok(app.project_json(app.projects.get(id).expect("staged project")))
        })
    }

    pub(in crate::app) fn capture_prospective_project_refresh(
        &mut self,
        id: &str,
        project_only: bool,
        change: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
    ) -> Result<ProjectSnapshotRefresh, String> {
        let mut configuration = ProjectConfiguration::capture(&self.projects, id, project_only);
        let result = self.projects.without_source_topology_publication(change);
        let result = result.map(|()| {
            let mut refresh = self.capture_project_snapshot_refresh();
            if project_only {
                refresh.rows.retain(|row| row.project_id == id);
                refresh.environments.clear();
            }
            refresh
        });
        configuration.swap(&mut self.projects, id);
        result
    }

    pub(in crate::app) fn commit_project_configuration_with_observation(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
        observed: Option<RenderedProjectSnapshotRefresh>,
    ) -> Result<Value, String> {
        self.commit_project_configuration_using(
            id,
            false,
            change,
            observed,
            AppState::project_json_observed,
        )
    }

    pub(super) fn commit_project_source_configuration(
        &mut self,
        id: &str,
        source_id: &str,
        change: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
        observed: Option<RenderedProjectSnapshotRefresh>,
    ) -> Result<Value, String> {
        let project_only = self.projects.owns_added_source(id, source_id);
        self.commit_project_configuration_using(
            id,
            project_only,
            change,
            observed,
            AppState::project_json_observed,
        )
    }

    fn commit_project_configuration_using(
        &mut self,
        id: &str,
        project_only: bool,
        change: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
        observed: Option<RenderedProjectSnapshotRefresh>,
        render: fn(&AppState, &str) -> Result<Value, String>,
    ) -> Result<Value, String> {
        self.mark_device_lifecycle_dirty()?;
        self.projects
            .get(id)
            .ok_or_else(|| format!("unknown project: {id}"))?;
        let mut configuration = ProjectConfiguration::capture(&self.projects, id, project_only);
        let previous = self.config_value(&self.projects_dir, self.default_harness, self.isolation);
        let mut observation = self.capture_configuration_observations();
        let changed = self
            .projects
            .without_source_topology_publication(change)
            .and_then(|()| {
                self.validate_secret_project(self.projects.get(id).expect("staged project"))
            });
        if let Err(error) = changed {
            configuration.swap(&mut self.projects, id);
            self.swap_configuration_observations(&mut observation);
            return Err(error);
        }
        if !project_only {
            self.projects
                .without_source_topology_publication(|projects| {
                    projects.reconcile_project_sources(id);
                });
        }
        if let Some(observed) = &observed {
            self.install_project_snapshot_refresh(observed.clone());
        }
        let row = match render(self, id) {
            Ok(row) => row,
            Err(error) => {
                configuration.swap(&mut self.projects, id);
                self.swap_configuration_observations(&mut observation);
                return Err(error);
            }
        };
        let config = self.config_value(&self.projects_dir, self.default_harness, self.isolation);
        let projection = self.prepare_all_snapshot_projection();
        configuration.swap(&mut self.projects, id);
        self.swap_configuration_observations(&mut observation);
        // Git remotes live in Git, so an edit only observing a new remote has
        // no configuration to commit and must not fail an unrelated config IO.
        if config != previous {
            if let Err(error) = self.persist_config(&config) {
                if let Some(observed) = observed {
                    self.install_project_snapshot_refresh(observed);
                }
                return Err(error);
            }
        }
        configuration.swap(&mut self.projects, id);
        configuration.publish_source_topology_changes(&mut self.projects);
        self.swap_configuration_observations(&mut observation);
        if let Some(projection) = projection {
            self.publish_prepared_snapshot_projection(projection);
        }
        Ok(row)
    }
}

#[cfg(test)]
#[test]
fn project_owned_source_refresh_captures_only_the_edited_project() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    std::fs::create_dir(&home).unwrap();
    let config_path = root.path().join("config.json");
    let config = serde_json::json!({
        "environments": [{
            "id": "env-1", "name": "shared", "next_source": 2,
            "sources": [{"id": "source-1", "name": "home", "mount": "home", "path": home}]
        }],
        "projects": [
            {"id": "proj-1", "environment_id": "env-1", "project_key": "project:first", "path": home, "name": "first"},
            {"id": "proj-2", "environment_id": "env-1", "project_key": "project:second", "path": home, "name": "second"}
        ]
    });
    std::fs::write(&config_path, config.to_string()).unwrap();
    let mut app = AppState::new_unrooted(root.path().join("worktrees"), "main", true, "unused")
        .with_config(config_path)
        .unwrap();

    let refresh = app
        .capture_prospective_project_refresh("proj-1", true, |_| Ok(()))
        .unwrap();
    let projects: Vec<_> = refresh
        .rows
        .iter()
        .map(|row| row.project_id.as_str())
        .collect();
    assert_eq!(projects, ["proj-1"]);
    assert!(refresh.environments.is_empty());

    let shared = app
        .capture_prospective_project_refresh("proj-1", false, |_| Ok(()))
        .unwrap();
    assert_eq!(shared.rows.len(), 2);
    assert_eq!(shared.environments.len(), 1);
}

#[cfg(test)]
#[test]
fn failed_project_configuration_preserves_live_source_topology_revision() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let away = root.path().join("away");
    std::fs::create_dir(&home).unwrap();
    std::fs::create_dir(&away).unwrap();
    let mut app = AppState::new_unrooted(root.path().join("worktrees"), "main", true, "unused");
    let id = app.add_project(home, "main".into());
    let mut sources = app.projects.get(&id).unwrap().sources.clone();
    let captured = app
        .projects
        .source_topology_revision(&id, "source-1")
        .unwrap();

    app.config_path = Some(root.path().join("config.json"));
    app.config_persist_failure = Some(crate::app::ConfigPersistStep::Write);
    sources[0].path = away;
    let rejected = app.commit_project_configuration(&id, |projects| {
        assert!(projects.set_sources(&id, sources.clone()));
        Ok(())
    });
    assert!(rejected.is_err());
    assert_eq!(
        app.projects.source_topology_revision(&id, "source-1"),
        Some(captured.clone())
    );
    assert!(captured.is_current());

    app.config_persist_failure = None;
    app.commit_project_configuration(&id, |projects| {
        assert!(projects.set_sources(&id, sources));
        Ok(())
    })
    .unwrap();
    assert!(!captured.is_current());
}
