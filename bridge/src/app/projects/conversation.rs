//! A project as a conversation owner.
//!
//! A workspace mints an owner for its own root (`workspace.ensure_conversation`);
//! a project mints one the same way, with one difference: a project's owner is
//! rooted in a bridge-owned scratch directory, never in the project's checkout.
//! That root is where Build keeps what is its own — the owner's identity, the
//! agents' `.build/` scaffold and the files attached to the conversation — so
//! none of it is ever written into the user's code.
//!
//! The project agent itself stands in the project's base
//! ([`AppState::project_base`]): it reads the code it is orchestrating, and
//! its standing instructions forbid it to change anything there — every change
//! goes through a workspace.

use super::{safe_mount_name, Project};
use crate::agent::AgentOwner;
use crate::app::{has_agent_choice, model_choice_from, require_str, sha256_hex, AppState};
use crate::harness::dynamic_catalog::SelectionError::{DiscoveryUnavailable, IncompleteCatalog};
use crate::harness::installed::held_refusal;
use crate::models::{AgentProvider, ModelChoice};
use crate::orchestrator::ActiveRun;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

#[cfg(test)]
mod binding_publication_tests;

/// The directory project scratch space lives under, inside Build's own state
/// directory. Unlike the router's scratch next to it, this one outlives every
/// session that works in it: the conversation is durable, so its working root
/// has to be too.
pub(in crate::app) const PROJECT_SCRATCH_DIR_NAME: &str = "project-scratch";

/// Scratch for an opaque key when no registered native path is available.
pub(in crate::app) fn scratch_dir(state_root: &Path, project_key: &str) -> PathBuf {
    scratch_dir_for_identity(state_root, Path::new(project_key))
}

/// Path-derived keys retain the native bytes and basename used before keys
/// existed, including paths whose display string is lossy. Other keys use
/// their own bytes, so siblings sharing a home still have separate scratch.
pub(in crate::app) fn scratch_dir_for_project(state_root: &Path, project: &Project) -> PathBuf {
    let identity = if project.home_path.to_string_lossy().as_ref() == project.project_key.as_str() {
        project.home_path.as_path()
    } else {
        Path::new(&project.project_key)
    };
    scratch_dir_for_identity(state_root, identity)
}

fn scratch_dir_for_identity(state_root: &Path, identity: &Path) -> PathBuf {
    state_root
        .join(PROJECT_SCRATCH_DIR_NAME)
        .join(scratch_key(identity))
}

/// Ensure a project owner's scratch directory exists.
/// The directory is Build's own and the owner is not: retiring the owner
/// over it would retire its pinned coordinator with it, so every path that
/// finds the scratch missing — a boot, the vanished-run sweep — cuts it
/// instead, and one that cannot leaves the owner standing with the reason.
pub(in crate::app) fn recut_project_scratch(root: &Path) -> Result<(), String> {
    #[cfg(any(test, feature = "testing"))]
    crate::config::assert_test_state_path(root);

    if root.is_dir() {
        return Ok(());
    }
    #[cfg(test)]
    if let Some(gate) = BEFORE_SCRATCH_CREATE.with_borrow_mut(Option::take) {
        gate.arrive();
    }
    std::fs::create_dir_all(root).map_err(|error| {
        format!(
            "could not cut project scratch at {}: {error}",
            root.display()
        )
    })
}

#[cfg(test)]
thread_local! {
    static BEFORE_SCRATCH_CREATE: std::cell::RefCell<Option<crate::test_support::off_lock::OffLockGate>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(in crate::app) fn pause_project_scratch_creation(
    gate: crate::test_support::off_lock::OffLockGate,
) {
    BEFORE_SCRATCH_CREATE.with_borrow_mut(|slot| {
        assert!(slot.replace(gate).is_none());
    });
}

fn scratch_key(identity: &Path) -> String {
    // Preserve the native basename fallback as well as the digest.
    let name = identity
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("project");
    let digest = sha256_hex(identity.as_os_str().as_encoded_bytes());
    format!("{}-{}", safe_mount_name(name), &digest[..12])
}

/// Build the detached owner and its first coordinator. The caller prepares
/// the scratch and publishes the owner only after its durable save succeeds.
fn new_project_conversation(
    name: String,
    scratch: PathBuf,
    choice: ModelChoice,
    creation_id: Option<&str>,
) -> ActiveRun {
    let run_id = format!("run-{}", uuid::Uuid::new_v4());
    let mut active = ActiveRun::workspace_conversation(
        crate::run::RunId::new(&run_id),
        name,
        scratch,
        choice.clone(),
    );
    super::coordinator::pin_new_owner(&run_id, &mut active, choice);
    if let Some(id) = creation_id {
        let pin = active.agents.primary_mut().expect("new project has a pin");
        pin.creation_id = Some(id.to_owned());
        pin.creation_choice = Some(pin.choice.clone());
    }
    active
}

impl AppState {
    fn project_scratch_for_key(&self, key: &str) -> PathBuf {
        self.project_by_key(key).map_or_else(
            || scratch_dir(&self.state_root, key),
            |project| scratch_dir_for_project(&self.state_root, project),
        )
    }

    /// Recognize a recovered owner using its registered native identity when available.
    pub(in crate::app) fn is_project_scratch(&self, key: &str, root: &Path) -> bool {
        !key.is_empty()
            && crate::app::workspaces::same_path(root, &self.project_scratch_for_key(key))
    }

    /// Ensure this project has an entity for conversations and agents. Like
    /// `workspace.ensure_conversation` this performs no Git adoption and
    /// chooses no source checkout: the owner is minted over the project's own
    /// scratch directory, which is cut here if this is the first call.
    ///
    /// Idempotent, across a restart as well as within one boot: the owner is
    /// found again by the root it works in, and that root is derived from the
    /// project's stable key. Either way the owner answers with exactly
    /// one pinned coordinator ([`AppState::ensure_project_pin`]).
    pub(crate) fn project_ensure_conversation(&mut self, params: &Value) -> Result<Value, String> {
        self.ensure_project_conversation(params, None)
    }

    pub(in crate::app) fn ensure_project_conversation(
        &mut self,
        params: &Value,
        creation_id: Option<&str>,
    ) -> Result<Value, String> {
        let project_id = require_str(params, "project_id")?;
        if self.projects.get(&project_id).is_none() {
            self.revive_parked_projects();
        }
        let project = self
            .projects
            .get(&project_id)
            .ok_or_else(|| format!("unknown project_id: {project_id}"))?;
        let project_name = project.name.clone();
        let scratch = scratch_dir_for_project(&self.state_root, project);
        if let Some(run_id) = self.project_conversation_owner(&project_id, &scratch) {
            // An owner a boot restored while the project's folder was away
            // is bound to no project; the project it stands for is this one.
            if self.projects.project_id_of(&run_id) != Some(project_id.as_str()) {
                self.projects
                    .bind_entity(run_id.clone(), project_id.clone());
                // An existing pin may need no roster save. Publish the binding
                // here so the next dispatch cannot reserve the previous owner.
                self.publish_read_metadata_only();
            }
            self.ensure_project_pin(&run_id, None)?;
            return Ok(conversation(&project_id, &run_id));
        }

        // A second client may open the project between its publication and
        // its first pin. Whoever mints the owner spends the creation request.
        let (creation_id, params) = self
            .pending_project_agent(&project.project_key)
            .map_or((creation_id, params), |(id, choice)| (Some(id), choice));
        let model_choice = self.asked_project_agent_choice(params)?;
        recut_project_scratch(&scratch)?;
        let active = new_project_conversation(project_name, scratch, model_choice, creation_id);
        let run_id = active.run.id.0.clone();
        self.projects
            .bind_entity(run_id.clone(), project_id.clone());
        if let Err(error) = self.finish_run_mutation(run_id.clone(), active) {
            self.runs.remove(&run_id);
            self.forget_run(&run_id);
            return Err(error);
        }
        Ok(conversation(&project_id, &run_id))
    }

    /// What this device says a project agent starts on, as a selection to
    /// spend: the setting, with the default harness standing where it names no
    /// harness of its own.
    pub(in crate::app) fn project_agent_choice(&self) -> ModelChoice {
        self.runnable_default(
            self.project_agent
                .resolved(self.default_harness)
                .for_new_agent(),
        )
    }

    /// Reading the runnable catalog can inspect the installed CLI. Capture
    /// the settings under admission so a detached provision can do that off-lock.
    pub(in crate::app) fn project_conversation_job(
        &self,
        project: &Project,
    ) -> Result<impl FnOnce(PathBuf) -> ActiveRun + 'static, String> {
        let name = project.name.clone();
        let pending = self.pending_project_agent(&project.project_key);
        let creation_id = pending.map(|(id, _)| id.to_owned());
        let requested = pending
            .filter(|(_, params)| has_agent_choice(params))
            .map(|(_, params)| self.asked_project_agent_choice(params))
            .transpose()?;
        let default = self
            .project_agent
            .resolved(self.default_harness)
            .for_new_agent();
        if requested.is_none() {
            self.cli_readings.admit_choice(&default)?;
            default.validate()?;
        }
        let readings = self.cli_readings.clone();
        Ok(move |scratch| {
            let choice = requested.unwrap_or_else(|| {
                crate::app::model_catalog::runnable_default_from(&readings, default)
            });
            new_project_conversation(name, scratch, choice, creation_id.as_deref())
        })
    }

    /// The harness a project agent falls back to when the caller names none.
    fn project_agent_harness(&self) -> AgentProvider {
        self.project_agent
            .provider
            .unwrap_or(self.default_harness)
            .for_new_agent()
    }

    /// What `project.ensure_conversation` mints on: the device's answer, and
    /// the client's where it gives one.
    ///
    /// The flattened `provider`/`model`/`effort` are the API this verb has
    /// always had and they still win — a caller that names a harness gets it.
    /// Saying nothing is no longer "the default harness": it is this device's
    /// project-agent choice, which is where the question belongs now.
    fn asked_project_agent_choice(&self, params: &Value) -> Result<ModelChoice, String> {
        if !has_agent_choice(params) {
            let choice = self.project_agent_choice();
            self.cli_readings.admit_choice(&choice)?;
            choice.validate()?;
            return Ok(choice);
        }
        let choice = self.explicit_project_agent_choice(params)?;
        // A saved request may be recovering while discovery warms up. Keep
        // its exact ID unless the device can confirm that it cannot run it.
        let harness = self.cli_readings.session_harness(choice.provider);
        if let (Some(id), Some(model)) = (harness.dynamic_catalog_id(), choice.model.as_deref()) {
            let catalog = self.cli_readings.dynamic_catalog_snapshot();
            match catalog.validate_selection(id, model, choice.effort.as_deref()) {
                Ok(_) | Err(DiscoveryUnavailable | IncompleteCatalog) => {}
                Err(error) => return Err(error.to_string()),
            }
        }
        Ok(choice)
    }

    fn explicit_project_agent_choice(&self, params: &Value) -> Result<ModelChoice, String> {
        let choice = model_choice_from(params, self.project_agent_harness())?;
        if let Some(reason) = held_refusal(&self.cli_readings, &choice) {
            return Err(reason);
        }
        Ok(choice)
    }

    pub(in crate::app) fn validate_creation_project_agent(
        &self,
        params: &Value,
    ) -> Result<(), String> {
        // New requests must pass discovery before either resource is published.
        let choice = self.explicit_project_agent_choice(params)?;
        self.cli_readings.validate_catalog_choice(&choice)
    }

    /// The choice a NEW agent on `entity_id` is minted on.
    ///
    /// A project's conversation is the device's to configure — its agent talks
    /// about the project rather than working in a checkout — so a mint there
    /// reads the device's setting, and moving the setting moves what the next
    /// project agent opens on. Every other entity keeps the choice persisted on
    /// it: that one was made for the work in it.
    pub(in crate::app) fn mint_model_choice(&self, entity_id: &str) -> Result<ModelChoice, String> {
        if self.is_project_conversation_owner(entity_id) {
            return Ok(self.project_agent_choice());
        }
        self.entity_model_choice(entity_id)
            .map(ModelChoice::for_new_agent)
    }

    /// Which kind of agent an owner mints, read off the owner itself: a
    /// project's conversation owner mints project agents and everything else
    /// mints coding ones. Whoever asked for the agent never decides.
    pub(in crate::app) fn agent_owner<'a>(&self, owner_id: &'a str) -> AgentOwner<'a> {
        if self.is_project_conversation_owner(owner_id) {
            AgentOwner::project(owner_id)
        } else {
            AgentOwner::from(owner_id)
        }
    }

    /// Whether `run_id` is the conversation owner of a project: the run that
    /// stands in its project's scratch directory. Derived from the record
    /// rather than stored, so it still answers for an owner a restart
    /// restored — and for one a boot could bind to no project because the
    /// project's folder was away, by the project path its record names.
    pub(in crate::app) fn is_project_conversation_owner(&self, run_id: &str) -> bool {
        let Some(active) = self.runs.get(run_id) else {
            return false;
        };
        self.project_snapshot_scratch_path(run_id)
            .is_some_and(|scratch| {
                crate::app::workspaces::same_path(&active.worktree.path, &scratch)
            })
    }

    pub(in crate::app) fn is_project_snapshot_conversation_owner(&self, run_id: &str) -> bool {
        if let Some(context) = self.snapshot_ownership_context() {
            return context.is_project_owner(run_id);
        }
        let Some(active) = self.runs.get(run_id) else {
            return false;
        };
        self.project_snapshot_scratch_path(run_id)
            .is_some_and(|scratch| self.observed_same_path(&active.worktree.path, &scratch))
    }

    pub(in crate::app) fn project_snapshot_scratch_path(&self, owner: &str) -> Option<PathBuf> {
        if let Some(project) = self
            .projects
            .project_id_of(owner)
            .and_then(|id| self.projects.get(id))
        {
            return (!project.project_key.is_empty())
                .then(|| scratch_dir_for_project(&self.state_root, project));
        }
        let key = self.projects.project_key_for(owner);
        (!key.is_empty()).then(|| self.project_scratch_for_key(&key))
    }

    pub(in crate::app) fn project_snapshot_scratch_paths(&self) -> Vec<PathBuf> {
        self.projects
            .iter()
            .map(|project| scratch_dir_for_project(&self.state_root, project))
            .collect()
    }

    /// The live run that owns this project's scratch root. Read by path rather
    /// than by a stored id, so a boot that re-minted `proj-N` still finds the
    /// owner the last boot left, as does one that could bind it to no project
    /// at all — and only a live run wins, so a terminal one never keeps a
    /// project from starting over.
    pub(in crate::app) fn project_conversation_owner(
        &self,
        project_id: &str,
        scratch: &Path,
    ) -> Option<String> {
        self.project_conversation_owner_using(project_id, scratch, false)
    }

    fn project_conversation_owner_using(
        &self,
        project_id: &str,
        scratch: &Path,
        observed: bool,
    ) -> Option<String> {
        self.runs
            .iter()
            .find(|(run_id, active)| {
                #[cfg(test)]
                if observed {
                    crate::app::snapshot_projection::work_counts::project_capture::run_candidate();
                }
                !active.run.state.is_terminal()
                    && self
                        .projects
                        .project_id_of(run_id)
                        .is_none_or(|bound| bound == project_id)
                    && if observed {
                        self.observed_same_path(&active.worktree.path, scratch)
                    } else {
                        crate::app::workspaces::same_path(&active.worktree.path, scratch)
                    }
            })
            .map(|(run_id, _)| run_id.clone())
    }

    /// The project's base: the directory a project agent stands in.
    ///
    /// The project's home path, `home_path` — the primary source, the folder
    /// the project was added from and the one a primary terminal opens in.
    /// Not the folder it sits in: nothing says that folder holds only this
    /// project, and on a machine where it is itself an old checkout its
    /// instructions and stale copies of the code would be read as this
    /// project's. A project with several sources names the others in the
    /// agent's prompt. `None` while the folder is missing, and the agent then
    /// starts in its scratch root rather than failing to start at all.
    pub(in crate::app) fn project_base(&self, project_id: &str) -> Option<PathBuf> {
        let project = self.projects.get(project_id)?;
        project
            .home_path
            .is_dir()
            .then(|| project.home_path.clone())
    }

    /// Where an agent on `owner`'s conversation is started: the project's base
    /// for a project's own conversation, the owner's root for everything else.
    pub(in crate::app) fn agent_process_cwd(&self, owner: &str, root: &Path) -> PathBuf {
        if self.is_project_conversation_owner(owner) {
            let base = self
                .projects
                .project_id_of(owner)
                .and_then(|project_id| self.project_base(project_id));
            if let Some(base) = base {
                return base;
            }
        }
        root.to_path_buf()
    }

    /// The conversation owner this project has right now, or `None` for a
    /// project nobody has talked to yet — the lookup above, asked by project id
    /// alone. `project.list` carries the answer so a rail can show a project's
    /// agent without minting one to find out there is none.
    pub(in crate::app) fn project_snapshot_conversation_run(
        &self,
        project_id: &str,
    ) -> Option<String> {
        let project = self.projects.get(project_id)?;
        let scratch = scratch_dir_for_project(&self.state_root, project);
        self.project_conversation_owner_using(project_id, &scratch, true)
    }

    pub(in crate::app) fn project_conversation_run(&self, project_id: &str) -> Option<String> {
        let project = self.projects.get(project_id)?;
        let scratch = scratch_dir_for_project(&self.state_root, project);
        self.project_conversation_owner(project_id, &scratch)
    }
}

/// The shape `workspace.ensure_conversation` answers in, with the project named
/// where the workspace was.
fn conversation(project_id: &str, run_id: &str) -> Value {
    json!({
        "project_id": project_id,
        "entity_id": run_id,
        "run_id": run_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Scratch is Build's, per project, durable, and outside every checkout —
    /// the same path always lands in the same directory, whatever id the
    /// project happens to be wearing.
    #[test]
    fn scratch_is_one_directory_per_project_path_under_builds_own_state() {
        let root = Path::new("/home/dev/.build");
        let project = Path::new("/home/dev/code/build");
        let one = scratch_dir(root, project.to_str().unwrap());
        let namesake = scratch_dir(root, "/home/dev/forks/build");

        assert_eq!(
            one,
            scratch_dir(root, project.to_str().unwrap()),
            "keyed by the path alone"
        );
        assert_ne!(
            one, namesake,
            "two projects named alike are two directories"
        );
        assert!(one.starts_with(root.join(PROJECT_SCRATCH_DIR_NAME)));
        assert!(!one.starts_with(project), "never inside the checkout");
        assert!(
            one.file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with("build-"),
            "{}",
            one.display()
        );
    }
}
