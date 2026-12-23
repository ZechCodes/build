//! Reuse pure rendering work only while one candidate owns its projection guard.
use crate::app::board::views::ExternalRows;
use crate::app::read_view::SharedJson;
use crate::app::runtime::sessions::AgentDigestFacts;
use crate::app::TabKey;
use crate::branch::WorkItemCandidate;
use crate::run::RunState;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

mod history;
mod indexes;
pub(super) use indexes::Indexes;

pub(in crate::app) type AgentDigestKey = (String, String, Option<PathBuf>, bool);
type SessionFacts = HashMap<(TabKey, bool), Option<Arc<AgentDigestFacts>>>;

#[derive(Default)]
pub(in crate::app) struct ProjectionRendering {
    histories: history::Histories,
    indexes: Arc<Indexes>,
    branches: Mutex<BTreeMap<String, (Value, WorkItemCandidate)>>,
    named_branches: Mutex<BTreeMap<String, (Value, SharedJson)>>,
    agents: Mutex<BTreeMap<AgentDigestKey, Value>>,
    sessions: Mutex<SessionFacts>,
    working_clocks: Mutex<BTreeMap<String, Option<String>>>,
    external_rows: Mutex<Option<Arc<ExternalRows>>>,
}

impl ProjectionRendering {
    pub(super) fn new(indexes: Arc<Indexes>) -> Self {
        Self {
            indexes,
            ..Self::default()
        }
    }

    pub(in crate::app) fn agent_owner(&self, agent: &str) -> Option<&String> {
        self.indexes.agent_owner(agent)
    }

    pub(in crate::app) fn preferred_run_state(
        &self,
        project: &str,
        root: &Path,
        workspace: Option<&str>,
    ) -> Option<RunState> {
        self.indexes.preferred_run_state(project, root, workspace)
    }

    pub(in crate::app) fn branch(&self, owner: &str, stat: &Value) -> Option<WorkItemCandidate> {
        self.branches
            .lock()
            .unwrap()
            .get(owner)
            .filter(|(captured_stat, _)| captured_stat == stat)
            .map(|(_, row)| row.clone())
    }

    pub(in crate::app) fn remember_branch(
        &self,
        owner: &str,
        stat: &Value,
        row: &WorkItemCandidate,
    ) {
        self.branches
            .lock()
            .unwrap()
            .insert(owner.to_owned(), (stat.clone(), row.clone()));
    }

    pub(in crate::app) fn named_branch(&self, owner: &str, stat: &Value) -> Option<SharedJson> {
        self.named_branches
            .lock()
            .unwrap()
            .get(owner)
            .filter(|(captured_stat, _)| captured_stat == stat)
            .map(|(_, row)| row.clone())
    }

    pub(in crate::app) fn remember_named_branch(
        &self,
        owner: &str,
        stat: &Value,
        row: &SharedJson,
    ) {
        self.named_branches
            .lock()
            .unwrap()
            .insert(owner.to_owned(), (stat.clone(), row.clone()));
    }

    pub(in crate::app) fn agent_digest(&self, key: &AgentDigestKey) -> Option<Value> {
        self.agents.lock().unwrap().get(key).cloned()
    }

    pub(in crate::app) fn remember_agent_digest(&self, key: AgentDigestKey, row: &Value) {
        self.agents.lock().unwrap().insert(key, row.clone());
    }

    pub(in crate::app) fn session_facts(
        &self,
        key: &TabKey,
        detail: bool,
        sample: impl FnOnce() -> Option<Arc<AgentDigestFacts>>,
    ) -> Option<Arc<AgentDigestFacts>> {
        self.sessions
            .lock()
            .unwrap()
            .entry((key.clone(), detail))
            .or_insert_with(sample)
            .clone()
    }

    pub(in crate::app) fn working_clock(
        &self,
        owner: &str,
        sample: impl FnOnce() -> Option<String>,
    ) -> Option<String> {
        self.working_clocks
            .lock()
            .unwrap()
            .entry(owner.to_owned())
            .or_insert_with(sample)
            .clone()
    }

    /// Distinguish an uncaptured scan from a captured missing id.
    pub(in crate::app) fn external_row(&self, id: &str) -> Option<Option<Value>> {
        self.external_shared_row(id)
            .map(|row| row.map(|row| row.materialize()))
    }

    pub(in crate::app) fn external_shared_row(&self, id: &str) -> Option<Option<SharedJson>> {
        self.external_rows
            .lock()
            .unwrap()
            .as_ref()
            .map(|rows| rows.row(id).cloned())
    }

    pub(in crate::app) fn external_rows(&self) -> Option<Arc<ExternalRows>> {
        self.external_rows.lock().unwrap().clone()
    }

    pub(in crate::app) fn remember_external_rows(&self, rows: Arc<ExternalRows>) {
        *self.external_rows.lock().unwrap() = Some(rows);
    }
}
