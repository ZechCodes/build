//! Prospective configuration is invisible while repository/volume probes run.
use crate::app::projects::{ProjectConfiguration, ProjectRegistry};
use crate::app::runtime::lifecycle::{AppReservation, LifecycleClaim};
use crate::app::snapshot_projection::{ProjectSnapshotRefresh, RenderedProjectSnapshotRefresh};
use crate::app::{AppState, DeferredWork, VerbReply};
use crate::isolation::Isolation;
use crate::lifecycle::{PendingRow, PendingState, Performed, WorktreeChange, WorktreeMutation};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

type Finish = Box<dyn FnOnce(&mut AppState, Result<Value, String>) -> Result<Value, String> + Send>;
type Validate =
    Box<dyn FnOnce(&AppState, &RenderedProjectSnapshotRefresh) -> Result<(), String> + Send>;
pub(super) struct ConfigurationChecks<'a> {
    validate: Validate,
    cloned_paths: Vec<PathBuf>,
    predecessor: Option<&'a LifecycleClaim>,
}

impl<'a> ConfigurationChecks<'a> {
    pub(super) fn checked(
        predecessor: Option<&'a LifecycleClaim>,
        validate: impl FnOnce(&AppState) -> Result<(), String> + Send + 'static,
    ) -> Self {
        Self {
            validate: Box::new(move |app, _| validate(app)),
            cloned_paths: vec![],
            predecessor,
        }
    }
}
struct ConfigurationProbe {
    refresh: ProjectSnapshotRefresh,
    environment: String,
    isolation: Option<Isolation>,
    repositories: Vec<PathBuf>,
    roots: Vec<PathBuf>,
    cloned_paths: Vec<PathBuf>,
    clock: crate::app::read_view::ReadViewSlot,
    origin_clock: Option<Arc<AtomicU64>>,
    #[cfg(test)]
    gate: Option<crate::app::OffLockGate>,
}
struct ConfigurationObserved {
    refresh: RenderedProjectSnapshotRefresh,
    changed_roots: Vec<PathBuf>,
    origin_revision: Option<u64>,
}
impl WorktreeMutation for ConfigurationProbe {
    type Output = ConfigurationObserved;
    fn perform(mut self) -> Result<Performed<Self::Output>, String> {
        #[cfg(test)]
        if let Some(gate) = &self.gate {
            gate.arrive();
        }
        let _held = if self.cloned_paths.is_empty() {
            vec![]
        } else {
            crate::source_sync::SyncLock::acquire_many(
                &self.refresh.source_claim_paths(),
                crate::source_sync::SERVICE_FETCH_DEADLINE,
            )?
        };
        self.refresh
            .select_environment_edit(&self.environment, &self.repositories);
        let refresh = self.refresh.observe(&self.clock);
        refresh.validate_source_claim_observations()?;
        if let Some(isolation) = self.isolation {
            refresh.validate_environment_isolation(&self.environment, isolation)?;
        }
        let changed_roots = crate::app::snapshot_projection::affected_repository_roots(
            self.roots,
            &self.repositories,
        );
        Ok(Performed {
            change: WorktreeChange::nothing(),
            output: ConfigurationObserved {
                refresh,
                changed_roots,
                origin_revision: self.origin_clock.map(|clock| clock.load(Ordering::Acquire)),
            },
        })
    }
}
struct ConfigurationSettlement {
    environment: String,
    previous: Value,
    live_projects: Vec<String>,
    prospective: ProjectConfiguration,
    finish: Finish,
    validate: Option<Validate>,
}
impl ConfigurationSettlement {
    fn settle(
        mut self,
        app: &mut AppState,
        result: Result<ConfigurationObserved, String>,
    ) -> Result<Value, String> {
        // Git facts survive a rejected configuration change. Publish compatible
        // evidence before staging, and retain it if validation or persistence fails.
        let result = result.and_then(|observed| {
            app.install_project_snapshot_refresh(observed.refresh.clone());
            self.commit(app, observed)
        });
        (self.finish)(app, result)
    }
    fn commit(
        &mut self,
        app: &mut AppState,
        observed: ConfigurationObserved,
    ) -> Result<Value, String> {
        // These paths were related off-lock. No Git discovery runs in settlement.
        app.invalidate_observed_repository_roots(&observed.changed_roots);
        if app.config_value(&app.projects_dir, app.default_harness, app.isolation) != self.previous
            || app.environment_project_ids(&self.environment) != self.live_projects
        {
            return Err("stale unversioned mutation: environment configuration changed while checking it; retry the edit".into());
        }
        if observed
            .origin_revision
            .is_some_and(|revision| revision != app.projects.source_origin_revision())
        {
            return Err("stale unversioned mutation: repository remotes changed while checking clone claims; retry the edit".into());
        }
        for project in &self.live_projects {
            crate::app::projects::assert_source_project_scope(project);
        }
        self.validate
            .take()
            .expect("configuration validation runs once")(app, &observed.refresh)?;
        self.prospective.swap(&mut app.projects, &self.environment);
        let mut observations = app.capture_configuration_observations();
        app.install_project_snapshot_refresh(observed.refresh);
        self.prospective.restore_runtime_into(&mut app.projects);
        let row = app
            .environment_json(&self.environment)
            .expect("staged environment remains registered");
        let config = app.config_value(&app.projects_dir, app.default_harness, app.isolation);
        let projection = app.prepare_all_snapshot_projection();
        self.prospective.swap(&mut app.projects, &self.environment);
        app.swap_configuration_observations(&mut observations);
        if config != self.previous {
            app.persist_config(&config)?;
        }
        self.prospective.swap(&mut app.projects, &self.environment);
        self.prospective
            .publish_source_topology_changes(&mut app.projects);
        app.swap_configuration_observations(&mut observations);
        if let Some(projection) = projection {
            app.publish_prepared_snapshot_projection(projection);
        }
        app.note_board_lists_changed(crate::changes::BoardLists::PROJECTS);
        Ok(row)
    }
}
impl AppState {
    pub(in crate::app) fn commit_environment_configuration(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
    ) -> Result<VerbReply, String> {
        self.commit_environment_configuration_with(id, change, None, vec![], |_, result| result)
    }
    pub(in crate::app) fn commit_environment_configuration_with(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
        isolation: Option<Isolation>,
        repositories: Vec<PathBuf>,
        finish: impl FnOnce(&mut AppState, Result<Value, String>) -> Result<Value, String>
            + Send
            + 'static,
    ) -> Result<VerbReply, String> {
        self.commit_environment_configuration_checked(
            id,
            change,
            isolation,
            repositories,
            finish,
            |_| Ok(()),
        )
    }
    pub(in crate::app) fn commit_environment_configuration_checked(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
        isolation: Option<Isolation>,
        repositories: Vec<PathBuf>,
        finish: impl FnOnce(&mut AppState, Result<Value, String>) -> Result<Value, String>
            + Send
            + 'static,
        validate: impl FnOnce(&AppState) -> Result<(), String> + Send + 'static,
    ) -> Result<VerbReply, String> {
        self.defer_environment_configuration(
            id,
            change,
            isolation,
            repositories,
            finish,
            ConfigurationChecks::checked(None, validate),
        )
    }

    pub(super) fn commit_environment_source_add(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
        cloned_paths: Vec<PathBuf>,
        finish: impl FnOnce(&mut AppState, Result<Value, String>) -> Result<Value, String>
            + Send
            + 'static,
        validate: impl FnOnce(&AppState, &RenderedProjectSnapshotRefresh) -> Result<(), String>
            + Send
            + 'static,
    ) -> Result<VerbReply, String> {
        self.defer_environment_configuration(
            id,
            change,
            None,
            vec![],
            finish,
            ConfigurationChecks {
                validate: Box::new(validate),
                cloned_paths,
                predecessor: None,
            },
        )
    }

    pub(super) fn defer_environment_configuration(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
        isolation: Option<Isolation>,
        repositories: Vec<PathBuf>,
        finish: impl FnOnce(&mut AppState, Result<Value, String>) -> Result<Value, String>
            + Send
            + 'static,
        checks: ConfigurationChecks<'_>,
    ) -> Result<VerbReply, String> {
        let prepared = self.prepare_environment_configuration(id, change);
        let (previous, prospective, mut refresh, row) = match prepared {
            Ok(prepared) => prepared,
            Err(error) => return finish(self, Err(error)).map(VerbReply::from),
        };
        let reservation = match self.reserve_row_for_stage(row, checks.predecessor) {
            Ok(row) => AppReservation::row_only(row),
            Err(error) => return finish(self, Err(error)).map(VerbReply::from),
        };
        if !checks.cloned_paths.is_empty() {
            refresh = refresh.include_source_claims(self.projects.registered_sources());
        }
        let filesystem_paths = checks.cloned_paths.is_empty().then(Vec::new);
        let origin_clock =
            (!checks.cloned_paths.is_empty()).then(|| self.projects.source_origin_clock());
        let roots = self.capture_repository_roots();
        let probe = ConfigurationProbe {
            refresh,
            environment: id.to_owned(),
            isolation,
            repositories,
            roots,
            cloned_paths: checks.cloned_paths,
            clock: self.read_view.clone(),
            origin_clock,
            #[cfg(test)]
            gate: self.off_lock_environment_probe_gate.clone(),
        };
        let settlement = ConfigurationSettlement {
            environment: id.to_owned(),
            previous,
            live_projects: self.environment_project_ids(id),
            prospective,
            finish: Box::new(finish),
            validate: Some(checks.validate),
        };
        let mut job = self.lifecycle_job(reservation, probe, move |app: &mut AppState, result| {
            settlement.settle(app, result)
        });
        if let Some(paths) = filesystem_paths {
            job.set_filesystem_paths(paths);
        }
        Ok(VerbReply::deferred(DeferredWork::Lifecycle(Box::new(job))))
    }
    fn prepare_environment_configuration(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
    ) -> Result<
        (
            Value,
            ProjectConfiguration,
            ProjectSnapshotRefresh,
            PendingRow,
        ),
        String,
    > {
        self.mark_device_lifecycle_dirty()?;
        let environment = self
            .projects
            .environment(id)
            .ok_or_else(|| format!("unknown environment: {id}"))?;
        let home = environment
            .sources
            .first()
            .ok_or("environment has no home source")?
            .path
            .clone();
        let row = PendingRow::on_directory(
            crate::worktree::external_worktree_id(&home),
            environment.name.clone(),
            PendingState::Updating,
        );
        let previous = self.config_value(&self.projects_dir, self.default_harness, self.isolation);
        let mut prospective = ProjectConfiguration::capture_environment(&self.projects, id);
        let staged = self
            .projects
            .without_source_topology_publication(|projects| {
                change(projects)?;
                projects.refresh_environment_projects(id);
                Ok(())
            });
        if let Err(error) = staged {
            prospective.swap(&mut self.projects, id);
            return Err(error);
        }
        let refresh = self.capture_project_snapshot_refresh();
        prospective.swap(&mut self.projects, id);
        Ok((previous, prospective, refresh, row))
    }
}
