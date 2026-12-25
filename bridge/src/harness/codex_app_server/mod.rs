use crate::agent_message::{BuildTool, Framing, MessageKind, ToolLoading};
use std::collections::HashMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use crate::harness::codex::{self, CodexHarness, CodexMcpConfig, EFFORT_LEVELS};
use crate::harness::{
    installed, AgentSession, AgentStatus, Harness, HarnessContext, HarnessError, LiveModelChange,
    LiveModelChoice, OpenedSession, SessionOpenRequest, SessionOutput, DAEMON_IDENTITY_VARS,
    INHERITED_AGENT_MARKERS,
};
use crate::models::{AgentProvider, ModelChoice, ModelOption};
use crate::orchestrator::SpawnOptions;
use crate::pty::HarnessSpec;

mod connection;
mod diagnostics;
mod errors;
// Shared provider-text rules keep ADK failure notices as safe as Codex notices.
pub(crate) use errors::sanitize_error as sanitize_provider_error;
mod limits;
mod observation;
mod policy;
mod process;
mod protocol;
mod protocol_failure;
mod session;
mod state;
mod subagents;
mod translator;

pub struct CodexAppServerHarness;

impl CodexAppServerHarness {
    fn probe_version(binary: &Path) -> Result<String, String> {
        type ProbeCell = Arc<OnceLock<Result<String, String>>>;
        static CACHE: OnceLock<Mutex<HashMap<PathBuf, ProbeCell>>> = OnceLock::new();

        let resolved = std::fs::canonicalize(binary).unwrap_or_else(|_| binary.to_path_buf());
        let cell = CACHE
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap()
            .entry(resolved.clone())
            .or_insert_with(|| Arc::new(OnceLock::new()))
            .clone();
        cell.get_or_init(|| run_version_probe(&resolved)).clone()
    }
}

/// Spawn `spec` the way a session spawns its app server, run `while_running`,
/// then shut it down (#320's environment tests).
#[cfg(test)]
pub(crate) fn with_spawned_process_for_test(
    spec: &HarnessSpec,
    root: &Path,
    while_running: impl FnOnce(),
) {
    let events: process::TerminalEventSink = std::sync::Arc::new(|_| {});
    let (process, pipes) = process::AppServerProcess::spawn(
        spec,
        root.to_path_buf(),
        limits::AppServerLimits::default().process(),
        events,
    )
    .expect("the app server spawns");
    while_running();
    drop(pipes);
    process.shutdown().expect("the app server shuts down");
}

#[cfg(test)]
pub(crate) fn version_probe_for_test(binary: &Path) -> Result<String, String> {
    run_version_probe(binary)
}

fn run_version_probe(binary: &Path) -> Result<String, String> {
    let mut command = crate::core_dump::command(binary);
    for (name, _) in
        std::env::vars_os().filter(|(name, _)| installed::probe::child::withheld_from_probes(name))
    {
        command.env_remove(name);
    }
    let output = command
        .arg("--version")
        .output()
        .map_err(|error| format!("cannot run {} --version: {error}", binary.display()))?;
    if !output.status.success() {
        return Err(format!(
            "{} --version exited with {}",
            binary.display(),
            output.status
        ));
    }
    String::from_utf8(output.stdout)
        .map(|text| text.trim().to_string())
        .map_err(|error| format!("Codex version output is not UTF-8: {error}"))
}

impl Harness for CodexAppServerHarness {
    fn provider(&self) -> AgentProvider {
        AgentProvider::CodexAppServer
    }

    fn label(&self) -> &'static str {
        "Codex"
    }

    fn binary(&self) -> &'static str {
        "codex"
    }

    fn auth(&self) -> &'static dyn crate::harness::inventory::AuthAdapter {
        &crate::harness::inventory::CODEX_AUTH
    }

    fn reports_running_version(&self) -> bool {
        true
    }

    /// `turn/start` and `turn/steer` both take `localAudio` items.
    fn delivers_recordings(&self) -> bool {
        true
    }

    fn models(&self) -> Vec<ModelOption> {
        codex::models()
    }

    fn cli_name(&self) -> &'static str {
        CodexHarness.cli_name()
    }

    fn cli_probe(&self) -> &'static dyn installed::CliProbe {
        CodexHarness.cli_probe()
    }

    fn offer(&self, reading: Option<&installed::CliReading>) -> installed::ModelOffer {
        CodexHarness.offer(reading)
    }

    fn effort_levels(&self) -> &'static [&'static str] {
        &EFFORT_LEVELS
    }

    fn model_args(&self, choice: &ModelChoice) -> Vec<String> {
        CodexHarness.model_args(choice)
    }

    fn choose_live_model(&self, change: LiveModelChange<'_>) -> Result<LiveModelChoice, String> {
        let model = change.offered_model(self)?;
        let effort = change.requested_effort.or(change.saved_effort);
        let choice = change.choice(self, &model, effort)?;
        change.require_native(self, &choice)?;
        // Codex attaches the choice to its next turn/start request.
        let deferred = change.status != AgentStatus::Waiting;
        Ok(LiveModelChoice { choice, deferred })
    }

    /// `/compact` too: the session hands it to Codex as `thread/compact/start`,
    /// so it arrives bare rather than wrapped as a reviewer turn.
    fn requires_unadorned_command(&self, prompt: &str) -> bool {
        CodexHarness.requires_unadorned_command(prompt) || self.starts_compaction(prompt)
    }

    fn framing(&self, kind: MessageKind) -> Framing {
        CodexHarness.framing(kind)
    }

    fn wrap_attachment(&self, text: &str) -> String {
        CodexHarness.wrap_attachment(text)
    }

    fn build_tool_name(&self, tool: BuildTool) -> String {
        CodexHarness.build_tool_name(tool)
    }

    fn tool_loading(&self) -> ToolLoading {
        CodexHarness.tool_loading()
    }

    fn starts_compaction(&self, prompt: &str) -> bool {
        CodexHarness.starts_compaction(prompt)
    }

    fn compacts_on_command(&self) -> bool {
        CodexHarness.compacts_on_command()
    }

    /// `thread/compact/start` takes no focus.
    fn compaction_command(&self, focus: Option<&str>) -> String {
        CodexHarness.compaction_command(focus)
    }

    fn prepare_compaction_policy(
        &self,
        requested: crate::compaction::ResolvedCompactionPolicy,
        choice: ModelChoice,
        version: Option<String>,
        launch_identity: super::compaction::CompactionLaunchIdentity,
    ) -> Result<super::compaction::AppliedCompactionPolicy, HarnessError> {
        super::codex_compaction::prepare(self, requested, choice, version, launch_identity)
    }

    fn spec(
        &self,
        choice: &ModelChoice,
        options: &SpawnOptions,
        context: &HarnessContext,
    ) -> Result<HarnessSpec, HarnessError> {
        let mut spec = HarnessSpec::new("codex")
            .unset_all(INHERITED_AGENT_MARKERS)
            .unset_all(DAEMON_IDENTITY_VARS)
            .arg("app-server")
            .arg("--stdio");
        spec.secret_profile_registry_root =
            Some(super::secret_profile::registry_root(&context.state_root));
        if let Some(effort) = &choice.effort {
            spec = spec.arg("--config").arg(format!(
                "model_reasoning_effort={}",
                serde_json::to_string(effort).expect("effort serializes")
            ));
        }
        for override_arg in CodexMcpConfig::new(options, context).overrides() {
            spec = spec.arg("--config").arg(override_arg);
        }
        // The same trust grant the terminal carrier passes: the worktree is
        // one Build minted moments ago, and codex's project trust is keyed by
        // path whichever front end opens it.
        spec = spec
            .arg("--config")
            .arg(codex::trust_override(&options.cwd));
        super::codex_compaction::apply(spec, choice, options.compaction_policy.as_ref())
    }

    fn open_session(&self, request: SessionOpenRequest) -> Result<OpenedSession, HarnessError> {
        let settings = session::SessionLaunchSettings {
            thread_config: super::codex_compaction::thread_config(
                &request.choice,
                request.compaction_policy.as_ref(),
            )?,
            recovery: request.recovery_context,
            launch_directory: session::LaunchDirectory {
                process_dir: request.spawn_root,
                pins: request.directory_pins,
            },
        };
        let (session, activity) = session::CodexAppServerSession::spawn_with_settings(
            &request.spec,
            request.root,
            request.choice,
            request.resume_session_id,
            limits::AppServerLimits::default(),
            settings,
        )?;
        let surfaces = session.surfaces_changed();
        Ok(OpenedSession {
            session: Arc::new(session),
            output: SessionOutput::reporting(activity, surfaces),
        })
    }

    fn has_terminal(&self) -> bool {
        false
    }

    /// The app-server writes the same dated rollouts under `~/.codex/sessions`
    /// the TUI does (its header says `originator: build_bridge`), so the two
    /// codex carriers answer the transcript questions off one tree — the
    /// same dividend the two claude carriers get from `~/.claude/projects`.
    fn has_transcript(&self, home: &Path, cwd: &Path) -> bool {
        CodexHarness.has_transcript(home, cwd)
    }

    /// A recorded thread id is spent only while its rollout is still on disk.
    /// Before this the trait default said "always", and a stale id cost a
    /// failed `thread/resume` and a dead session instead of the fresh start
    /// the claude carriers get from the same situation.
    fn holds_conversation(&self, home: &Path, cwd: &Path, id: &str) -> bool {
        CodexHarness.holds_conversation(home, cwd, id)
    }

    fn conversation_artifacts(
        &self,
        home: &Path,
        state_root: &Path,
        agent_id: &str,
        cwd: Option<&Path>,
        id: Option<&str>,
    ) -> Result<Vec<super::ConversationArtifact>, HarnessError> {
        CodexHarness.conversation_artifacts(home, state_root, agent_id, cwd, id)
    }

    fn conversation_artifact_roots(&self, home: &Path, state_root: &Path) -> Vec<PathBuf> {
        CodexHarness.conversation_artifact_roots(home, state_root)
    }

    fn native_history_namespace(&self) -> &'static str {
        CodexHarness.native_history_namespace()
    }

    fn native_history_cwd(&self, cwd: &Path) -> PathBuf {
        CodexHarness.native_history_cwd(cwd)
    }
}

#[cfg(test)]
mod config_tests;
#[cfg(test)]
mod fixtures;
#[cfg(test)]
mod tests;
