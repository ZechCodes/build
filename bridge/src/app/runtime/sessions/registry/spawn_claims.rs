//! Spawn admission is owned by an agent identity or a shell checkout.
//! The claim token keeps the launch address live through publication and
//! signals only the waiters for that launch when it is dropped.
use super::TabKey;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::Duration;

#[derive(Default)]
pub(super) struct SpawnClaims {
    agents: HashMap<String, Weak<SpawnEntry>>,
    shells: HashMap<TabKey, Weak<SpawnEntry>>,
}

pub(super) struct SpawnEntry {
    pub(super) key: TabKey,
    pub(super) shell: Option<ShellCheckoutHold>,
    pub(super) completion: Arc<SpawnCompletion>,
}

pub(super) struct ShellCheckoutHold {
    pub(super) project_id: String,
    pub(super) workspace_id: Option<String>,
    pub(super) raw_root: PathBuf,
}

pub(in crate::app) struct SpawnClaimToken(Option<Arc<SpawnEntry>>);

#[derive(Default)]
pub(in crate::app) struct SpawnCompletion {
    settled: Mutex<bool>,
    changed: Condvar,
}

impl SpawnCompletion {
    pub(in crate::app) fn wait(&self, timeout: Duration) -> bool {
        let settled = self.settled.lock().unwrap();
        let (settled, _) = self
            .changed
            .wait_timeout_while(settled, timeout, |done| !*done)
            .unwrap();
        *settled
    }

    fn finish(&self) {
        *self
            .settled
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
        self.changed.notify_all();
    }
}

impl Drop for SpawnClaimToken {
    fn drop(&mut self) {
        if let Some(entry) = self.0.take() {
            let completion = Arc::clone(&entry.completion);
            drop(entry);
            completion.finish();
        }
    }
}

impl SpawnClaims {
    pub(super) fn take(
        &mut self,
        key: TabKey,
        shell: Option<ShellCheckoutHold>,
    ) -> SpawnClaimToken {
        let claim = Arc::new(SpawnEntry {
            key,
            shell,
            completion: Arc::default(),
        });
        if let Some(agent) = agent_id(&claim.key) {
            crate::app::runtime::agents::scoped::spawn::assert_agent(agent);
            self.agents.retain(|_, entry| entry.strong_count() != 0);
            assert!(
                self.find(&claim.key).is_none(),
                "agent spawn is already claimed"
            );
            self.agents.insert(agent.to_owned(), Arc::downgrade(&claim));
        } else {
            self.shells.retain(|_, entry| entry.strong_count() != 0);
            assert!(
                self.find(&claim.key).is_none(),
                "shell spawn is already claimed"
            );
            self.shells
                .insert(claim.key.clone(), Arc::downgrade(&claim));
        }
        SpawnClaimToken(Some(claim))
    }

    pub(super) fn find(&self, key: &TabKey) -> Option<Arc<SpawnEntry>> {
        match agent_id(key) {
            Some(id) => self.agents.get(id),
            None => self.shells.get(key),
        }?
        .upgrade()
    }

    pub(super) fn agents(&self) -> impl Iterator<Item = Arc<SpawnEntry>> + '_ {
        self.agents.values().filter_map(Weak::upgrade)
    }

    pub(super) fn shells(&self) -> impl Iterator<Item = Arc<SpawnEntry>> + '_ {
        self.shells.values().filter_map(Weak::upgrade)
    }

    pub(super) fn remove<'a>(&mut self, token: &'a SpawnClaimToken) -> Option<&'a SpawnEntry> {
        let claim = token.0.as_ref()?;
        if !self
            .find(&claim.key)
            .is_some_and(|live| Arc::ptr_eq(&live, claim))
        {
            return None;
        }
        if let Some(id) = agent_id(&claim.key) {
            crate::app::runtime::agents::scoped::spawn::assert_agent(id);
            self.agents.remove(id);
        } else {
            self.shells.remove(&claim.key);
        }
        Some(claim)
    }
}

fn agent_id(key: &TabKey) -> Option<&str> {
    key.tab_id.strip_prefix("agent:")
}
