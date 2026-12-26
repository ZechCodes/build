use crate::agent::Agent;
use crate::app::AppState;
use crate::project_roster::ProjectRole;
use crate::store::MutationRecord;
use std::path::Path;

impl AppState {
    pub(super) fn unused_creation_conversation<'a>(
        &self,
        project: &str,
        record: &'a MutationRecord,
    ) -> Option<&'a str> {
        let conversation = &record.execution["conversation"];
        let owner = conversation["run_id"].as_str()?;
        let run = self.runs.get(owner)?;
        let [pin] = run.agents.agents() else {
            return None;
        };
        let owns_pin = run.pinned_agent_id.as_deref() == Some(pin.id.as_str())
            && conversation["pinned_agent_id"] == pin.id
            && self.projects.project_id_of(owner) == Some(project)
            && self.is_project_conversation_owner(owner);
        let quiet = !self.delivery_queue.archive_holds_owner(owner)
            && !self
                .session_registry
                .pending_agent_within(&run.worktree.path)
            && empty_scratch(&run.worktree.path);
        (owns_pin && quiet && untouched_pin(pin, &record.operation_id)).then_some(owner)
    }

    pub(super) fn discard_creation_conversation(&mut self, owner: &str) -> Result<(), String> {
        let scratch = self.runs[owner].worktree.path.clone();
        self.store
            .as_ref()
            .ok_or("discard needs a durable store")?
            .delete_run(owner)
            .map_err(|error| error.to_string())?;
        self.runs.remove(owner);
        self.forget_session_owner(owner);
        self.forget_run(owner);
        // Only remove the empty directory; preserve files that appeared after inspection.
        let _ = std::fs::remove_dir(scratch);
        Ok(())
    }
}

fn empty_scratch(path: &Path) -> bool {
    match std::fs::read_dir(path) {
        Ok(mut entries) => entries.next().is_none(),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

fn untouched_pin(pin: &Agent, operation: &str) -> bool {
    let Some(original_choice) = &pin.creation_choice else {
        return false;
    };
    let mut original = Agent::new(
        &pin.id,
        &pin.owner_id,
        original_choice.clone(),
        1,
        &pin.created_at,
    );
    original.creation_id = Some(operation.to_owned());
    original.creation_choice = Some(original_choice.clone());
    original.project_role = Some(ProjectRole::Coordinator);
    pin.thread.is_empty()
        && pin.thread.last_sequence() == 0
        && pin.clone_without_thread() == original.clone_without_thread()
}
