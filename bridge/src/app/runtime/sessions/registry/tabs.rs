//! Shell churn must not rehash the agent registry. Native agent iteration
//! order breaks ties in legacy checkout views and is part of projection layout;
//! changing that order would invalidate the next unrelated owner publication.
//!
//! Every write also republishes the written entry into [`TabIndex`], in the
//! same app-mutex critical section, so terminal verbs can read a tab's
//! handles without joining the scope table's queue.
use super::{Tab, TabKey, TerminalCleanupCandidate};
use crate::app::device_metrics::WorkingTurns;
use crate::app::runtime::sessions::TabRole;
use crate::app::runtime::terminals::{TabAttachment, TabFacts};
use crate::harness::AgentSession;
use crate::screen::{ScreenHandle, TerminalHandle};
use crate::thread::SessionInstance;
use arc_swap::ArcSwap;
use std::collections::HashMap;
use std::ops::{Deref, DerefMut, Index};
use std::sync::{Arc, Weak};

#[derive(Default)]
pub(super) struct Tabs {
    agents: HashMap<TabKey, Tab>,
    shells: HashMap<TabKey, Tab>,
    index: TabIndex,
}

/// What a terminal verb needs from one registered tab, published so it can
/// be read without the app mutex. The screen is a shared handle; the session
/// is held weakly so the index never keeps a replaced or removed session
/// alive (the registry stays its only owner). Liveness is read from the
/// session itself, as [`Tab::session_is_live`] does.
pub(in crate::app) struct PublishedTab {
    pub(in crate::app) wire_id: String,
    pub(in crate::app) role: TabRole,
    pub(in crate::app) session: Weak<dyn AgentSession>,
    pub(in crate::app) session_instance: Option<SessionInstance>,
    pub(in crate::app) screen: Option<ScreenHandle>,
    pub(in crate::app) live: bool,
    delivered: bool,
}

impl PublishedTab {
    fn of(tab: &Tab) -> Self {
        Self {
            wire_id: tab.wire_id(),
            role: tab.role.clone(),
            session: Arc::downgrade(&tab.session),
            session_instance: tab.session_instance.clone(),
            screen: tab.screen.clone(),
            live: tab.live,
            delivered: tab.last_delivered_at.is_some(),
        }
    }

    fn live_instance(&self) -> Option<&str> {
        self.session_instance
            .as_ref()
            .filter(|_| self.live && self.role.agent().is_some())
            .map(|instance| instance.id.as_str())
    }

    /// The same two conjuncts as [`Tab::session_is_live`].
    pub(in crate::app) fn session_is_live(&self) -> bool {
        self.live
            && self.session.upgrade().is_some_and(|session| {
                !matches!(session.status(), crate::harness::AgentStatus::Ended { .. })
            })
    }

    /// The same capability as [`Tab::terminal_handle`].
    pub(in crate::app) fn terminal_handle(&self) -> Result<TerminalHandle, String> {
        // A session already dropped belongs to a tab the registry removed
        // after this publication was loaded.
        let session = self.session.upgrade().ok_or("unknown term_id")?;
        TerminalHandle::of(&session, &self.screen)
            .ok_or_else(|| crate::app::no_terminal_here(&self.wire_id))
    }

    /// The same surface as `SessionRegistry::attachment`.
    pub(in crate::app) fn attachment(&self) -> Result<TabAttachment, String> {
        Ok(TabAttachment {
            facts: TabFacts {
                term_id: self.wire_id.clone(),
                live: self.live,
                provider: match self.role {
                    TabRole::Agent { provider, .. } => Some(provider),
                    TabRole::Shell => None,
                },
            },
            terminal: self.terminal_handle()?,
        })
    }
}

/// One publication of every registered tab and waiting screen.
#[derive(Clone, Default)]
pub(in crate::app) struct TabSnapshot {
    tabs: imbl::HashMap<TabKey, Arc<PublishedTab>>,
    waiting: imbl::HashMap<TabKey, ScreenHandle>,
}

/// The result of resolving a wire id against one publication.
pub(in crate::app) enum WireLookup {
    Unknown,
    One(Arc<PublishedTab>),
    /// More than one tab answers to the id; the registry's own first match
    /// is iteration-order dependent, so the caller takes its locked path.
    Ambiguous,
}

impl TabSnapshot {
    pub(in crate::app) fn memory_counts(&self) -> [(&'static str, usize); 3] {
        [
            ("published_tabs", self.tabs.len()),
            (
                "published_live_screens",
                self.tabs
                    .values()
                    .filter(|tab| tab.screen.is_some())
                    .count(),
            ),
            ("published_waiting_screens", self.waiting.len()),
        ]
    }

    pub(in crate::app) fn by_wire_id(&self, wire_id: &str) -> WireLookup {
        let mut found = self.tabs.values().filter(|tab| tab.wire_id == wire_id);
        match (found.next(), found.next()) {
            (None, _) => WireLookup::Unknown,
            (Some(tab), None) => WireLookup::One(Arc::clone(tab)),
            (Some(_), Some(_)) => WireLookup::Ambiguous,
        }
    }

    /// Every live and waiting screen, as `SessionRegistry::screen_handles`.
    pub(in crate::app) fn screen_handles(&self) -> Vec<ScreenHandle> {
        self.tabs
            .values()
            .filter_map(|tab| tab.screen.clone())
            .chain(self.waiting.values().cloned())
            .collect()
    }

    /// As `SessionRegistry::terminal_cleanup_candidates`; each candidate is
    /// fenced again under the guard before anything is reaped.
    pub(in crate::app) fn cleanup_candidates(&self) -> Vec<TerminalCleanupCandidate> {
        self.tabs
            .iter()
            .filter_map(|(key, tab)| {
                Some(TerminalCleanupCandidate::Tab {
                    key: key.clone(),
                    role: tab.role.clone(),
                    session: tab.session.upgrade()?,
                    instance: tab.session_instance.clone(),
                })
            })
            .chain(self.waiting.iter().map(|(key, screen)| {
                TerminalCleanupCandidate::WaitingScreen {
                    key: key.clone(),
                    screen: screen.clone(),
                }
            }))
            .collect()
    }
}

/// The published tab index. Writers hold the app mutex, so a load-modify-
/// store needs no compare-and-swap: there is never a second writer.
#[derive(Clone)]
pub(in crate::app) struct TabIndex {
    root: Arc<ArcSwap<TabSnapshot>>,
    working: WorkingTurns,
}

impl Default for TabIndex {
    fn default() -> Self {
        Self {
            root: Arc::new(ArcSwap::from_pointee(TabSnapshot::default())),
            working: WorkingTurns::default(),
        }
    }
}

impl TabIndex {
    pub(in crate::app) fn load(&self) -> Arc<TabSnapshot> {
        self.root.load_full()
    }

    pub(in crate::app) fn working_turns(&self) -> &WorkingTurns {
        &self.working
    }

    /// Terminal paint is the legacy carrier's work estimate, after the
    /// current session has actually received a prompt.
    pub(in crate::app) fn terminal_work_started(
        &self,
        key: &TabKey,
        instance: &SessionInstance,
    ) -> bool {
        self.root.load().tabs.get(key).is_some_and(|tab| {
            tab.delivered && self.working.observe(key, &instance.id, true, false)
        })
    }

    fn update<R>(&self, change: impl FnOnce(&mut TabSnapshot) -> R) -> R {
        let mut next = TabSnapshot::clone(&self.root.load());
        let result = change(&mut next);
        self.root.store(Arc::new(next));
        result
    }

    fn put(&self, key: &TabKey, tab: &Tab) {
        let published = Arc::new(PublishedTab::of(tab));
        let previous =
            self.update(|snapshot| snapshot.tabs.insert(key.clone(), Arc::clone(&published)));
        let instance = published.live_instance();
        if previous.as_deref().and_then(PublishedTab::live_instance) != instance {
            self.working.register(key, instance);
        }
    }

    fn forget(&self, key: &TabKey) {
        self.update(|snapshot| {
            snapshot.tabs.remove(key);
        });
        if key.is_agent() {
            self.working.register(key, None);
        }
    }

    pub(super) fn publish_waiting(&self, waiting: &HashMap<TabKey, ScreenHandle>) {
        let waiting = waiting
            .iter()
            .map(|(key, screen)| (key.clone(), screen.clone()))
            .collect();
        self.update(|snapshot| snapshot.waiting = waiting);
    }
}

/// A registered tab borrowed for writing. Dropping it republishes the entry.
pub(in crate::app) struct TabMut<'a> {
    key: TabKey,
    tab: &'a mut Tab,
    index: &'a TabIndex,
}

impl Deref for TabMut<'_> {
    type Target = Tab;
    fn deref(&self) -> &Tab {
        self.tab
    }
}

impl DerefMut for TabMut<'_> {
    fn deref_mut(&mut self) -> &mut Tab {
        self.tab
    }
}

impl Drop for TabMut<'_> {
    fn drop(&mut self) {
        self.index.put(&self.key, self.tab);
    }
}

impl Tabs {
    pub(super) fn new() -> Self {
        Self::default()
    }

    fn map(&self, key: &TabKey) -> &HashMap<TabKey, Tab> {
        if key.is_agent() {
            &self.agents
        } else {
            &self.shells
        }
    }

    fn map_mut(&mut self, key: &TabKey) -> &mut HashMap<TabKey, Tab> {
        if key.is_agent() {
            &mut self.agents
        } else {
            &mut self.shells
        }
    }

    pub(super) fn index(&self) -> &TabIndex {
        &self.index
    }

    pub(super) fn insert(&mut self, key: TabKey, tab: Tab) -> Option<Tab> {
        self.index.put(&key, &tab);
        self.map_mut(&key).insert(key, tab)
    }

    pub(super) fn remove(&mut self, key: &TabKey) -> Option<Tab> {
        let removed = self.map_mut(key).remove(key)?;
        self.index.forget(key);
        Some(removed)
    }

    pub(super) fn get(&self, key: &TabKey) -> Option<&Tab> {
        self.map(key).get(key)
    }

    pub(super) fn get_mut(&mut self, key: &TabKey) -> Option<TabMut<'_>> {
        let map = if key.is_agent() {
            &mut self.agents
        } else {
            &mut self.shells
        };
        let tab = map.get_mut(key)?;
        Some(TabMut {
            key: key.clone(),
            tab,
            index: &self.index,
        })
    }

    pub(super) fn contains_key(&self, key: &TabKey) -> bool {
        self.map(key).contains_key(key)
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.agents.len() + self.shells.len()
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = (&TabKey, &Tab)> {
        self.agents.iter().chain(self.shells.iter())
    }

    pub(super) fn keys(&self) -> impl Iterator<Item = &TabKey> {
        self.agents.keys().chain(self.shells.keys())
    }

    pub(super) fn values(&self) -> impl Iterator<Item = &Tab> {
        self.agents.values().chain(self.shells.values())
    }
}

impl Index<&TabKey> for Tabs {
    type Output = Tab;

    fn index(&self, key: &TabKey) -> &Tab {
        self.get(key).expect("the registered tab exists")
    }
}
