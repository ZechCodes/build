//! Shared config's own short serialization service (Bridge Concurrency Plan
//! §3). It is a leaf: nothing here takes the app mutex or a scope, so a writer
//! holding either may wait on it, and a settings write can run its file IO
//! while holding neither.
//!
//! - The *settings turn* orders `settings.set` operations end to end. It is
//!   taken before any scope reservation and never while one is held.
//! - The *slot* orders every config file write. A settings write holds it
//!   through its file write and membership reconcile, off the app mutex.
//! - A settings write that reached the disk but is not yet installed in
//!   memory is *committed*. Any other writer that composes config from memory
//!   in that window gets those keys from here, so it never writes them back.
use crate::app::secret_storage::MembershipWrite;
use serde_json::{Map, Value};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};

/// The top-level config keys `settings.set` owns, and nothing else does.
/// Project and workspace compaction thresholds live under other keys.
const SETTINGS_KEYS: &[&str] = &[
    "projects_dir",
    "default_harness",
    "isolation",
    "agent_modes",
    "project_agent",
    "role_models",
    "watch_agent_filed_tasks",
    "compact_above_tokens",
    "compaction_thresholds",
    "workspace_idle_secs",
    "workspace_prune",
    "workspace_auto_suspend",
    "workspace_idle_digest_at",
];

#[derive(Clone, Default)]
pub(crate) struct ConfigWrites(Arc<Service>);

#[derive(Default)]
struct Service {
    settings: Mutex<()>,
    slot: Mutex<Slot>,
    idle: Condvar,
    #[cfg(test)]
    after_release: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

#[derive(Default)]
struct Slot {
    writing: bool,
    committed: Option<Map<String, Value>>,
}

/// One config file write in progress. Dropping it frees the slot.
pub(in crate::app) struct ConfigSlot(ConfigWrites);

impl ConfigWrites {
    /// Wait for earlier `settings.set` operations to install. Take this
    /// before reserving any scope.
    pub(in crate::app) fn settings_turn(&self) -> MutexGuard<'_, ()> {
        self.0
            .settings
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Wait for the file write in progress, if any, then hold the slot.
    pub(in crate::app) fn claim(&self) -> ConfigSlot {
        let mut slot = self.slot();
        while slot.writing {
            slot = self
                .0
                .idle
                .wait(slot)
                .unwrap_or_else(PoisonError::into_inner);
        }
        slot.writing = true;
        ConfigSlot(self.clone())
    }

    /// Carry committed-but-uninstalled settings into a config composed from
    /// memory, so a writer between the two never reverts them on disk.
    pub(in crate::app) fn with_committed_settings(&self, config: &mut Value) {
        if let Some(committed) = &self.slot().committed {
            for (key, value) in committed {
                config[key] = value.clone();
            }
        }
    }

    /// A settings write reached the disk and is not yet installed. Settings
    /// composed from memory now would be stale.
    pub(in crate::app) fn settings_pending(&self) -> bool {
        self.slot().committed.is_some()
    }

    /// Memory now holds what the disk does.
    pub(in crate::app) fn settings_installed(&self) {
        self.slot().committed = None;
    }

    fn slot(&self) -> MutexGuard<'_, Slot> {
        self.0.slot.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl ConfigSlot {
    /// The settings in `config` are on disk; close the membership revision,
    /// then free the slot. Taking the revision here fixes that order: a
    /// writer waiting in [`ConfigWrites::claim`] begins its own revision as
    /// soon as it wakes, and would be refused while this one is still open.
    pub(in crate::app) fn commit_settings(self, config: &Value, revision: MembershipWrite) {
        revision.finish();
        let committed = SETTINGS_KEYS
            .iter()
            .filter_map(|key| Some(((*key).to_owned(), config.get(*key)?.clone())))
            .collect();
        self.0.slot().committed = Some(committed);
    }
}

impl Drop for ConfigSlot {
    fn drop(&mut self) {
        self.0.slot().writing = false;
        self.0 .0.idle.notify_all();
        #[cfg(test)]
        self.0.run_after_release();
    }
}

#[cfg(test)]
impl ConfigWrites {
    /// Run `hook` on the releasing thread once the next slot is freed.
    fn after_next_release(&self, hook: impl FnOnce() + Send + 'static) {
        *self.0.after_release.lock().unwrap() = Some(Box::new(hook));
    }

    fn run_after_release(&self) {
        let hook = self.0.after_release.lock().unwrap().take();
        if let Some(hook) = hook {
            hook();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::secret_storage::MembershipRevision;
    use serde_json::json;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn a_second_claim_waits_for_the_first_to_finish() {
        let writes = ConfigWrites::default();
        let first = writes.claim();
        let (claimed, claims) = std::sync::mpsc::channel();
        let waiting = writes.clone();
        let second = std::thread::spawn(move || {
            let _slot = waiting.claim();
            claimed.send(()).unwrap();
        });
        assert!(claims.recv_timeout(Duration::from_millis(200)).is_err());
        drop(first);
        claims.recv_timeout(Duration::from_secs(10)).unwrap();
        second.join().unwrap();
    }

    #[test]
    fn committed_settings_replace_only_settings_keys_until_installed() {
        let writes = ConfigWrites::default();
        let revision = MembershipRevision::default();
        writes.claim().commit_settings(
            &json!({
                "watch_agent_filed_tasks": true,
                "projects": ["from the settings write"],
            }),
            revision.begin().unwrap(),
        );
        let mut composed = json!({"watch_agent_filed_tasks": false, "projects": []});
        writes.with_committed_settings(&mut composed);
        assert_eq!(
            composed,
            json!({"watch_agent_filed_tasks": true, "projects": []})
        );
        writes.settings_installed();
        let mut later = json!({"watch_agent_filed_tasks": false});
        writes.with_committed_settings(&mut later);
        assert_eq!(later, json!({"watch_agent_filed_tasks": false}));
    }

    #[test]
    fn a_writer_waiting_on_a_settings_commit_wakes_to_a_closed_revision() {
        let writes = ConfigWrites::default();
        let revision = MembershipRevision::default();
        let settings = writes.claim();
        let settings_revision = revision.begin().unwrap();
        let (began, begins) = mpsc::channel();
        let waiting = (writes.clone(), revision.clone());
        let writer = std::thread::spawn(move || {
            let (writes, revision) = waiting;
            let _slot = writes.claim();
            began.send(revision.begin().map(drop)).unwrap();
        });
        // Hold the settings thread just past the release until the woken
        // writer has begun its own revision, so the window is never missed.
        let (observed, observations) = mpsc::channel();
        writes.after_next_release(move || {
            let began = begins
                .recv_timeout(Duration::from_secs(30))
                .expect("the waiting writer never woke");
            observed.send(began).unwrap();
        });
        settings.commit_settings(&json!({}), settings_revision);
        writer.join().unwrap();
        assert_eq!(observations.recv().unwrap(), Ok(()));
    }
}
