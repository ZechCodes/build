//! Membership and generation fences for the accepted entity map.
use super::*;

pub(super) struct RegistryCapture {
    ids: Arc<BTreeSet<String>>,
    reused: bool,
}

impl AppState {
    pub(super) fn capture_entity_registry(
        &self,
        previous: &PushFacts,
        compatible_layout: bool,
    ) -> RegistryCapture {
        // A checked layout contains the plan, run, project and workspace
        // identities. The terminal fast path can add facts before publication;
        // its unclassified entries are reconciled separately below.
        if compatible_layout {
            if let Some(ids) = &previous.registry_entities {
                return RegistryCapture {
                    ids: Arc::clone(ids),
                    reused: true,
                };
            }
        }
        let ids = self
            .plans
            .keys()
            .chain(self.runs.keys())
            .chain(self.projects.iter().map(|project| &project.id))
            .chain(self.workspaces.iter().map(|workspace| &workspace.id));
        #[cfg(test)]
        let ids = ids.inspect(|_| tail_tests::record_registry_visit());
        let ids = ids.cloned().collect();
        RegistryCapture {
            ids: Arc::new(ids),
            reused: false,
        }
    }
}

impl PushFacts {
    pub(super) fn assemble_push_entities(
        &mut self,
        previous: &PushFacts,
        registry: RegistryCapture,
        mut thread_changes: BTreeSet<String>,
        subject_changes: Option<BTreeSet<String>>,
    ) {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.push_facts.entity_maps");
        if let Some(mut changes) = subject_changes.filter(|_| registry.reused) {
            self.entities = previous.entities.clone();
            self.observation_generations = previous.observation_generations.clone();
            changes.append(&mut thread_changes);
            changes.extend(previous.unclassified_entities.iter().cloned());
            for entity in changes {
                #[cfg(test)]
                tail_tests::record_entity_visit();
                if registry.ids.contains(&entity) || self.subjects.contains_key(&entity) {
                    self.install_entity_generation(previous, entity);
                } else {
                    self.entities.remove(&entity);
                    self.observation_generations.remove(&entity);
                }
            }
        } else {
            let ids = registry
                .ids
                .iter()
                .chain(self.subjects.keys())
                .cloned()
                .collect::<BTreeSet<_>>();
            for entity in ids {
                #[cfg(test)]
                tail_tests::record_entity_visit();
                self.install_entity_generation(previous, entity);
            }
        }
        self.registry_entities = Some(registry.ids);
    }

    fn install_entity_generation(&mut self, previous: &PushFacts, entity: String) {
        let retained = previous.entities.get(&entity).filter(|_| {
            let same_subject = match (previous.subjects.get(&entity), self.subjects.get(&entity)) {
                (Some(left), Some(right)) => Arc::ptr_eq(left, right),
                (None, None) => true,
                _ => false,
            };
            same_subject && same_threads(previous.threads.get(&entity), self.threads.get(&entity))
        });
        let observation_generation = retained
            .and_then(|_| previous.observation_generations.get(&entity))
            .cloned()
            .unwrap_or_else(|| Arc::new(()));
        let generation = retained.cloned().unwrap_or_else(|| Arc::new(()));
        self.observation_generations
            .insert(entity.clone(), observation_generation);
        self.entities.insert(entity, generation);
    }

    pub(super) fn ensure_terminal_entity(&mut self, entity: &str) {
        if !self.entities.contains_key(entity) {
            self.unclassified_entities.insert(entity.to_owned());
            self.entities.insert(entity.to_owned(), Arc::new(()));
        }
    }
}
