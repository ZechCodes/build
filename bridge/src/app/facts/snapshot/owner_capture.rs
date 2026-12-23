//! Reuse immutable owner facts when the publication's structural shape agrees
//! with the accepted global projection.
use super::*;

impl AppState {
    /// The caller has checked the complete entity/checkout layout and includes
    /// aliases plus every owner with changed live session or clock inputs in `owners`.
    /// Registry and lifecycle changes use the full capture instead.
    pub(in crate::app) fn push_facts_incremental_snapshot(
        &self,
        previous: &Arc<PushFacts>,
        lists: SharedJson,
        owners: &BTreeSet<String>,
    ) -> PushFacts {
        self.capture_owner_facts(previous, lists, Some(owners), &|id| {
            self.entity_state_shared_item(id)
        })()
    }

    pub(in crate::app) fn capture_periodic_facts(
        &self,
        previous: &Arc<PushFacts>,
        owners: Option<&BTreeSet<String>>,
    ) -> impl FnOnce() -> PushFacts + Send + 'static {
        // The worker supplies both the named run leaves and the external
        // checkout rows from the captured board. Only legacy digests remain.
        self.capture_owner_facts(previous, SharedJson::default(), owners, &|id| {
            if self
                .runs
                .get(id)
                .is_some_and(|active| active.run.state != crate::run::RunState::Archived)
            {
                None
            } else {
                self.legacy_task_digest(id).map(SharedJson::value)
            }
        })
    }

    pub(super) fn capture_owner_facts(
        &self,
        previous: &Arc<PushFacts>,
        lists: SharedJson,
        changed: Option<&BTreeSet<String>>,
        state: &dyn Fn(&str) -> Option<SharedJson>,
    ) -> impl FnOnce() -> PushFacts + Send + 'static {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.push_facts");
        let mut snapshot = PushFacts {
            lists,
            ..PushFacts::default()
        };
        let thread_changes = self.capture_owner_rows(&mut snapshot, previous, changed, state);
        let layout_reusable = changed.is_some();
        let checkouts =
            self.capture_push_checkouts(&mut snapshot, previous, layout_reusable, state);
        let aliases = self.capture_terminal_aliases(previous);
        let tabs = crate::app::runtime::terminals::capture_shell_tab_rows(
            self.session_registry.shell_tabs(),
        );
        let registry = self.capture_entity_registry(previous, layout_reusable);
        let previous = Arc::clone(previous);
        move || {
            let subject_changes = snapshot.assemble_push_checkouts(&previous, checkouts, &tabs);
            // A checkout with an explicit source wins over a root-only alias.
            for (entity, scope) in aliases {
                snapshot
                    .terminals
                    .entry(entity)
                    .or_insert_with(|| Arc::new(json!({"tabs": tabs(&scope)})));
            }
            snapshot.assemble_push_entities(&previous, registry, thread_changes, subject_changes);
            snapshot
        }
    }

    fn capture_owner_rows(
        &self,
        snapshot: &mut PushFacts,
        previous: &PushFacts,
        changed: Option<&BTreeSet<String>>,
        state: &dyn Fn(&str) -> Option<SharedJson>,
    ) -> BTreeSet<String> {
        let all;
        let owners = if let Some(changed) = changed {
            snapshot.retain_canonical_owner_rows(previous);
            changed
        } else {
            all = self.plans.keys().chain(self.runs.keys()).cloned().collect();
            &all
        };
        {
            #[cfg(test)]
            let _phase = crate::timing::phase_samples::phase("publication.push_facts.owners");
            for owner in owners {
                snapshot.states.remove(owner);
                snapshot.threads.remove(owner);
                if self.plans.contains_key(owner) || self.runs.contains_key(owner) {
                    self.capture_owner_row(snapshot, previous, owner, state);
                }
            }
        }
        let Some(changed) = changed else {
            return BTreeSet::new();
        };
        self.refresh_push_thread_sessions(snapshot);
        #[cfg(test)]
        self.verify_reused_push_threads(snapshot, previous, changed);
        changed
            .iter()
            .filter(|owner| {
                !same_threads(previous.threads.get(*owner), snapshot.threads.get(*owner))
            })
            .cloned()
            .collect()
    }

    fn capture_owner_row(
        &self,
        snapshot: &mut PushFacts,
        previous: &PushFacts,
        owner: &str,
        state: &dyn Fn(&str) -> Option<SharedJson>,
    ) {
        {
            #[cfg(test)]
            let _source = self.runs.contains_key(owner).then(|| {
                crate::app::snapshot_projection::work_counts::named_branch::source(
                    owner,
                    crate::app::snapshot_projection::work_counts::named_branch::Source::RunState,
                )
            });
            if let Some(state) = state(owner) {
                snapshot.states.insert(owner.to_owned(), state);
            }
        }
        snapshot
            .threads
            .insert(owner.to_owned(), self.push_thread_tails(owner, previous));
    }

    fn refresh_push_thread_sessions(&self, snapshot: &mut PushFacts) {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.push_facts.sessions");
        // A message can advance the shared project summary for otherwise
        // unchanged conversations. Refresh this small tip metadata while
        // retaining their tail bodies, receipt patches and history floors.
        for (owner, threads) in &mut snapshot.threads {
            for thread in threads {
                thread.tip.project_session = thread
                    .tip
                    .project_id
                    .as_deref()
                    .map(|id| self.session_summary(id));
                thread.tip.workspace_session = thread
                    .tip
                    .workspace_id
                    .as_ref()
                    .map(|_| self.session_summary(owner));
            }
        }
    }

    #[cfg(test)]
    fn verify_reused_push_threads(
        &self,
        snapshot: &PushFacts,
        previous: &PushFacts,
        changed: &BTreeSet<String>,
    ) {
        use crate::app::snapshot_projection::incremental::verify;
        if verify::enabled() {
            verify::without_counts(|| {
                for (owner, threads) in &snapshot.threads {
                    if !changed.contains(owner) {
                        let fresh = self.push_thread_tails(owner, previous);
                        assert_eq!(threads.len(), fresh.len(), "push roster for {owner}");
                        for (old, new) in threads.iter().zip(fresh) {
                            // An external receipt can already be present in the live
                            // thread. Recapture may change where it is tracked while
                            // producing the same tip and cursor response.
                            let cursor = [(old.tip.agent_id.clone(), old.floor.min(new.floor))];
                            assert_eq!(
                                old.render(&cursor),
                                new.render(&cursor),
                                "push tail for {owner}"
                            );
                        }
                    }
                }
            });
        }
    }
}

impl PushFacts {
    fn retain_canonical_owner_rows(&mut self, previous: &Self) {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.push_facts.clone");
        self.states = previous.states.clone();
        self.threads = previous.threads.clone();
        // External checkout state can reflect a changed agent on the same root.
        // A checked layout preserves the previously published run and plan IDs.
        for owner in &previous.checkout_state_ids {
            #[cfg(test)]
            tail_tests::record_checkout_state_visit();
            self.states.remove(owner);
        }
    }

    pub(in crate::app) fn patch_working_times(
        &mut self,
        owners: &BTreeSet<String>,
        patch: &mut crate::app::read_view::shared_json::WorkingTimePatch,
    ) {
        for owner in owners {
            if let Some(state) = self.states.get_mut(owner) {
                if let Some(updated) = patch.apply(state) {
                    *state = updated;
                }
            }
        }
    }

    pub(in crate::app) fn set_board_state(&mut self, owner: String, row: SharedJson) {
        if !self.threads.contains_key(&owner) {
            self.checkout_state_ids.insert(owner.clone());
        }
        self.states.insert(owner, row);
    }
}
