//! Only the builder can create a set. It merges whole chains, so every
//! descendant conflicts with an exclusive claim on any of its ancestors.
use std::cmp::Ordering;
use std::collections::BTreeMap;

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub(crate) enum ScopeKey {
    Device,
    Project(String),
    ProjectConversation(String),
    Workspace(String),
    Task(String),
    Plan(String),
    Run(String),
    Conversation(String),
    Agent(String),
}

impl ScopeKey {
    // Plans, implementations and tracker tasks are independent namespaces
    // at the same level. The tag breaks ties between equal stable IDs.
    fn order(&self) -> (ScopeLevel, &str, u8) {
        match self {
            Self::Device => (ScopeLevel::Device, "", 0),
            Self::Project(id) => (ScopeLevel::Project, id, 0),
            Self::ProjectConversation(id) => (ScopeLevel::ProjectConversation, id, 0),
            Self::Workspace(id) => (ScopeLevel::Workspace, id, 0),
            Self::Plan(id) => (ScopeLevel::Record, id, 0),
            Self::Run(id) => (ScopeLevel::Record, id, 1),
            Self::Task(id) => (ScopeLevel::Record, id, 2),
            Self::Conversation(id) => (ScopeLevel::Conversation, id, 0),
            Self::Agent(id) => (ScopeLevel::Agent, id, 0),
        }
    }
}

impl Ord for ScopeKey {
    fn cmp(&self, other: &Self) -> Ordering {
        self.order().cmp(&other.order())
    }
}

impl PartialOrd for ScopeKey {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum ScopeMode {
    Shared,
    Exclusive,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum ScopeLevel {
    Device,
    Project,
    // The per-project owner slot before a project conversation has a run ID.
    ProjectConversation,
    Workspace,
    Task,
    Record,
    Conversation,
    Agent,
}

/// Workspace aliases are peers. A project conversation can have none.
#[derive(Clone, Default, Debug, PartialEq, Eq)]
pub(crate) struct OwnerChain {
    pub(crate) project: Option<String>,
    pub(crate) workspaces: Vec<String>,
    pub(crate) record: Option<ScopeKey>,
    pub(crate) task: Option<String>,
    pub(crate) conversation: Option<String>,
    pub(crate) agent: Option<String>,
}

impl OwnerChain {
    pub(crate) fn project(id: impl Into<String>) -> Self {
        Self {
            project: Some(id.into()),
            ..Self::default()
        }
    }

    fn keys(&self, level: ScopeLevel) -> impl Iterator<Item = ScopeKey> + '_ {
        let single = match level {
            ScopeLevel::Device => Some(ScopeKey::Device),
            ScopeLevel::Project => self.project.clone().map(ScopeKey::Project),
            ScopeLevel::ProjectConversation => {
                self.project.clone().map(ScopeKey::ProjectConversation)
            }
            ScopeLevel::Workspace => None,
            ScopeLevel::Task => self.task.clone().map(ScopeKey::Task),
            ScopeLevel::Record => self
                .record
                .clone()
                .filter(|key| matches!(key, ScopeKey::Plan(_) | ScopeKey::Run(_))),
            ScopeLevel::Conversation => self.conversation.clone().map(ScopeKey::Conversation),
            ScopeLevel::Agent => self.agent.clone().map(ScopeKey::Agent),
        };
        single.into_iter().chain(
            self.workspaces
                .iter()
                .filter(move |_| level == ScopeLevel::Workspace)
                .cloned()
                .map(ScopeKey::Workspace),
        )
    }
}

impl ScopeLevel {
    fn ancestors(self) -> &'static [Self] {
        use ScopeLevel::*;
        match self {
            Device => &[],
            Project => &[Device],
            ProjectConversation | Workspace => &[Device, Project],
            Task | Record => &[Device, Project, Workspace],
            Conversation => &[Device, Project, Workspace, Record, Task],
            Agent => &[Device, Project, Workspace, Record, Task, Conversation],
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ScopeSet(pub(super) Vec<(ScopeKey, ScopeMode)>);

pub(crate) struct ScopeSetBuilder(BTreeMap<ScopeKey, ScopeMode>);

impl ScopeSet {
    pub(crate) fn builder() -> ScopeSetBuilder {
        ScopeSetBuilder(BTreeMap::new())
    }

    pub(crate) fn legacy_exclusive() -> Self {
        Self::builder()
            .exclusive(&OwnerChain::default(), ScopeLevel::Device)
            .build()
    }

    pub(crate) fn includes(&self, other: &Self) -> bool {
        other.0.iter().all(|(key, mode)| self.covers(key, *mode))
    }

    pub(super) fn covers(&self, key: &ScopeKey, mode: ScopeMode) -> bool {
        self.0.first() == Some(&(ScopeKey::Device, ScopeMode::Exclusive))
            || self
                .0
                .binary_search_by(|(candidate, _)| candidate.cmp(key))
                .is_ok_and(|index| self.0[index].1 >= mode)
    }
}

impl ScopeSetBuilder {
    pub(crate) fn exclusive(self, chain: &OwnerChain, level: ScopeLevel) -> Self {
        self.add(chain, level, ScopeMode::Exclusive)
    }

    pub(crate) fn shared(self, chain: &OwnerChain, level: ScopeLevel) -> Self {
        self.add(chain, level, ScopeMode::Shared)
    }

    /// Every claim of `set`, keeping the stronger mode on a key both hold.
    pub(crate) fn include(mut self, set: &ScopeSet) -> Self {
        for (key, mode) in &set.0 {
            self.0
                .entry(key.clone())
                .and_modify(|old| *old = (*old).max(*mode))
                .or_insert(*mode);
        }
        self
    }

    fn add(mut self, chain: &OwnerChain, level: ScopeLevel, mode: ScopeMode) -> Self {
        for ancestor in level.ancestors() {
            for key in chain.keys(*ancestor) {
                self.0.entry(key).or_insert(ScopeMode::Shared);
            }
        }
        let mut targets = chain.keys(level).peekable();
        assert!(targets.peek().is_some(), "missing scope target {level:?}");
        for key in targets {
            self.0
                .entry(key)
                .and_modify(|old| *old = (*old).max(mode))
                .or_insert(mode);
        }
        self
    }

    pub(crate) fn build(self) -> ScopeSet {
        assert!(!self.0.is_empty(), "cannot reserve an empty scope");
        ScopeSet(self.0.into_iter().collect())
    }
}
