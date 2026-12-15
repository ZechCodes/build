//! Share ownership resolution across every chunk prepared for one publication.
use super::{AppState, Arc, BTreeSet, Mutex, ProjectionOwnership, Value};

use std::thread::{self, ThreadId};

#[derive(Default)]
pub(super) struct RenderScopes(Mutex<std::collections::HashMap<ThreadId, RenderScope>>);

struct RenderScope {
    context: Arc<ProjectionOwnership>,
    depth: usize,
}

// Preparation is synchronous. The guard cannot migrate to a different worker
// or cross a Send future's suspension point.
#[must_use]
pub(in crate::app) struct ProjectionOwnershipGuard<'a> {
    scopes: &'a RenderScopes,
    local: std::marker::PhantomData<std::rc::Rc<()>>,
}

impl Drop for ProjectionOwnershipGuard<'_> {
    fn drop(&mut self) {
        let id = thread::current().id();
        let mut scopes = self.scopes.0.lock().unwrap();
        let scope = scopes.get_mut(&id).expect("active projection");
        scope.depth -= 1;
        if scope.depth == 0 {
            let retired = scopes.remove(&id);
            drop(scopes);
            drop(retired);
        }
    }
}

impl super::SnapshotObservations {
    fn active_ownership(&self) -> Option<Arc<ProjectionOwnership>> {
        self.ownership
            .0
            .lock()
            .unwrap()
            .get(&thread::current().id())
            .map(|scope| Arc::clone(&scope.context))
    }
}

impl AppState {
    /// Nested helpers share the synchronous producer's render memos, never
    /// another producer's candidate. Construct indexes outside the registry.
    pub(in crate::app) fn begin_snapshot_ownership(&self) -> ProjectionOwnershipGuard<'_> {
        let scopes = &self.snapshot_observations.ownership;
        let id = thread::current().id();
        let mut registry = scopes.0.lock().unwrap();
        if let Some(active) = registry.get_mut(&id) {
            active.depth += 1;
        } else {
            drop(registry);
            let context = Arc::new(self.capture_snapshot_ownership());
            scopes
                .0
                .lock()
                .unwrap()
                .insert(id, RenderScope { context, depth: 1 });
        }
        ProjectionOwnershipGuard {
            scopes,
            local: std::marker::PhantomData,
        }
    }

    pub(in crate::app) fn snapshot_ownership_context(&self) -> Option<Arc<ProjectionOwnership>> {
        self.snapshot_observations.active_ownership()
    }

    /// Pure structure is retained only by the delta's accepted global cache.
    pub(in crate::app) fn snapshot_projection_structure(
        &self,
    ) -> Option<Arc<crate::app::workspaces::ProjectionStructure>> {
        self.snapshot_projection_initialized()
            .then(|| self.snapshot_ownership_context())
            .flatten()
            .map(|context| context.structure())
    }

    pub(in crate::app) fn snapshot_ownership_paths(
        &self,
    ) -> &std::collections::BTreeMap<std::path::PathBuf, std::path::PathBuf> {
        &self.snapshot_observations.paths
    }

    /// A canonical conversation can appear on another owner's roster. Include
    /// aliases of both the committed and candidate bindings when that owner
    /// changes, without rebuilding unrelated owners' agent chunks.
    pub(super) fn snapshot_affected_owner_ids(&self, owner: &str) -> BTreeSet<String> {
        let mut conversations = BTreeSet::new();
        if let Ok(roster) = self.entity_agents(owner) {
            for agent in roster.iter() {
                conversations.insert(agent.id.clone());
                conversations.insert(agent.conversation_id().to_string());
            }
        }
        let previous = self.read_view.load();
        let previous_row = previous.get("agent.list", owner);
        let previous_agents = previous_row
            .as_deref()
            .and_then(|row| row["agents"].as_array());
        for agent in previous_agents.into_iter().flatten() {
            for field in ["id", "conversation_id"] {
                if let Some(id) = agent[field].as_str() {
                    conversations.insert(id.to_string());
                }
            }
        }
        let mut affected = self
            .snapshot_owner_ids()
            .into_iter()
            .filter(|candidate| {
                self.entity_agents(candidate).is_ok_and(|roster| {
                    roster
                        .iter()
                        .any(|agent| conversations.contains(agent.conversation_id()))
                })
            })
            .collect::<BTreeSet<_>>();
        #[cfg(test)]
        if !super::native_reads::task_projection_enabled() {
            affected.insert(owner.to_string());
            return affected;
        }
        if let Some(plan) = self
            .runs
            .get(owner)
            .and_then(|run| run.run.plan_id.as_ref())
        {
            affected.insert(plan.0.clone());
        }
        if let Some(plan) = previous
            .get("task.implementation", owner)
            .as_deref()
            .and_then(Value::as_str)
        {
            affected.insert(plan.to_owned());
        }
        affected.insert(owner.to_string());
        affected
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_projection_cannot_borrow_another_producers_render_memos() {
        let root = tempfile::tempdir().unwrap();
        let app = AppState::new_unrooted(
            root.path().join("worktrees"),
            "main",
            true,
            "/tmp/projection-scopes.sock",
        );
        let _outer = app.begin_snapshot_ownership();
        let observations = &app.snapshot_observations;
        assert!(observations.active_ownership().is_some());
        std::thread::scope(|scope| {
            scope
                .spawn(move || {
                    assert!(observations.active_ownership().is_none());
                })
                .join()
                .unwrap();
        });
        assert!(observations.active_ownership().is_some());
    }

    #[test]
    fn nested_projection_reuses_ownership_until_the_outer_preparation_finishes() {
        let root = tempfile::tempdir().unwrap();
        let context = crate::harness::HarnessContext::resolved(
            root.path().join("mcp.sock"),
            root.path().to_path_buf(),
        )
        .unwrap();
        let app = AppState::new_unrooted_configured(root.path().join("wt"), "main", true, context);
        assert!(app.snapshot_ownership_context().is_none());
        {
            let _outer = app.begin_snapshot_ownership();
            let captured = app.snapshot_ownership_context().unwrap();
            {
                let _inner = app.begin_snapshot_ownership();
                assert!(Arc::ptr_eq(
                    &captured,
                    &app.snapshot_ownership_context().unwrap()
                ));
            }
            assert!(Arc::ptr_eq(
                &captured,
                &app.snapshot_ownership_context().unwrap()
            ));
        }
        assert!(app.snapshot_ownership_context().is_none());
    }
}
