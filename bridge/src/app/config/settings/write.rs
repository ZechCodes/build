//! One `settings.set` in three steps, so the file write between them can run
//! with the app mutex released: [`AppState::begin_settings_write`] validates
//! and claims the config slot, [`SettingsWrite::write`] commits the file and
//! the secret membership it implies, and [`AppState::finish_settings_write`]
//! installs what was committed.
use super::{SettingsPatch, SettingsValues};
use crate::app::config::files::ConfigFileWrite;
use crate::app::config::writes::ConfigSlot;
use crate::app::secret_storage::MembershipWrite;
use crate::app::AppState;
use crate::store::Store;
use serde_json::{json, Value};
use std::path::PathBuf;

pub(in crate::app) enum SettingsStep {
    /// Nothing to write; the current settings answer the request.
    Unchanged(Value),
    Write(Box<SettingsWrite>),
}

pub(in crate::app) struct SettingsWrite {
    values: SettingsValues,
    staged: Staged,
    config: Value,
    file: ConfigFileCommit,
}

pub(in crate::app) struct WrittenSettings {
    values: SettingsValues,
    staged: Staged,
    outcome: Outcome,
}

/// What the response and the follow-up work need, read before the write.
struct Staged {
    availability: Value,
    compaction_changed: bool,
    reclaim_changed: bool,
}

enum Outcome {
    Committed,
    /// The file holds the new settings; membership is left for a retry.
    Unreconciled(String),
    /// Nothing was written. Membership stays fenced if the cancel failed.
    Refused {
        error: String,
        cancelled: bool,
    },
}

/// Everything the file commit needs, captured under the claim so no
/// application state is read while it runs.
struct ConfigFileCommit {
    slot: ConfigSlot,
    revision: MembershipWrite,
    writer: ConfigFileWrite,
    path: Option<PathBuf>,
    store: Option<Store>,
}

impl AppState {
    pub(in crate::app) fn begin_settings_write(
        &self,
        params: &Value,
    ) -> Result<SettingsStep, String> {
        if self.deletion_config_write {
            return Err("configuration write in progress; retry after project deletion".into());
        }
        // Only a write that bypassed the settings turn can see another
        // settings write between its file commit and its install.
        if self.device_signals.config_writes().settings_pending() {
            return Err("configuration write in progress; retry".into());
        }
        let availability = self.account_availability();
        let patch = SettingsPatch::parse(params, &availability)?;
        let values = SettingsValues::accepted(self, &patch)?;
        let compaction_changed = values.compaction_changed(self);
        if params.as_object().is_some_and(|params| params.len() == 1)
            && patch.compaction_thresholds.is_some()
            && !compaction_changed
        {
            return Ok(SettingsStep::Unchanged(
                self.settings_get_observed(json!(availability)),
            ));
        }
        let staged = Staged {
            availability: json!(availability),
            compaction_changed,
            reclaim_changed: values.reclaim_changed(self),
        };
        let config = values.config(self);
        Ok(SettingsStep::Write(Box::new(SettingsWrite {
            file: ConfigFileCommit::claim(self)?,
            values,
            staged,
            config,
        })))
    }

    /// Install committed settings. Infallible past a refused file write: the
    /// disk already holds them.
    pub(in crate::app) fn finish_settings_write(
        &mut self,
        written: WrittenSettings,
    ) -> Result<Value, String> {
        let WrittenSettings {
            values,
            staged,
            outcome,
        } = written;
        let unreconciled = match outcome {
            Outcome::Refused { error, cancelled } => {
                self.secret_membership_dirty.set(!cancelled);
                self.changes.wake_secret_publications();
                return Err(error);
            }
            Outcome::Committed => None,
            Outcome::Unreconciled(error) => Some(error),
        };
        values.install(self);
        self.device_signals.config_writes().settings_installed();
        self.publish_read_cold_harness_settings();
        if let Some(projection) = self.prepare_all_snapshot_projection() {
            self.publish_prepared_snapshot_projection(projection);
        }
        if staged.reclaim_changed {
            self.nudge_workspace_reclaim();
        }
        if staged.compaction_changed {
            self.note_compaction_changed("device", None);
        }
        self.secret_membership_dirty.set(unreconciled.is_some());
        let config = self.config_value(&self.projects_dir, self.default_harness, self.isolation);
        self.publish_secret_project_routes(&config);
        self.settle_device_lifecycle();
        match unreconciled {
            Some(error) => Err(error),
            None => Ok(self.settings_get_observed(staged.availability)),
        }
    }
}

impl SettingsWrite {
    /// Reads no application state; run it with the app mutex released.
    pub(in crate::app) fn write(self: Box<Self>) -> WrittenSettings {
        let Self {
            values,
            staged,
            config,
            file,
        } = *self;
        WrittenSettings {
            values,
            staged,
            outcome: file.commit(&config),
        }
    }
}

impl ConfigFileCommit {
    /// Settings never change which projects exist, so unlike other config
    /// writers this leaves the device lifecycle clean.
    fn claim(app: &AppState) -> Result<Self, String> {
        let slot = app.device_signals.config_writes().claim();
        let revision = app.secret_membership_revision.begin()?;
        app.mark_secret_membership_dirty()?;
        Ok(Self {
            slot,
            revision,
            writer: app.config_file_writer(),
            path: app.config_path.clone(),
            store: app.store.clone(),
        })
    }

    fn commit(self, config: &Value) -> Outcome {
        let Self {
            slot,
            revision,
            writer,
            path,
            store,
        } = self;
        if let Some(Err(error)) = path.map(|path| writer.write(&path, config)) {
            // A reported file-write error never replaces current config.
            let cancelled =
                store.is_none_or(|store| store.writer().secrets_cancel_membership_write().is_ok());
            revision.finish();
            return Outcome::Refused { error, cancelled };
        }
        let reconciled = store.map_or(Ok(()), |store| {
            store.writer().secrets_reconcile_config(config)
        });
        // Close the revision before freeing the slot: a writer waiting on the
        // slot begins its own revision as soon as it wakes.
        revision.finish();
        slot.commit_settings(config);
        match reconciled {
            Ok(()) => Outcome::Committed,
            Err(error) => Outcome::Unreconciled(error.to_string()),
        }
    }
}
