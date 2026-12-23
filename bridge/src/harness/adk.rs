//! Claude Code's headless stream-JSON provider.

use crate::agent_message::{BuildTool, Framing, MessageKind, ToolLoading};
use crate::harness::claude::{ClaudeHarness, ARTIFACTS_ON};
use crate::harness::{
    installed, AgentSession, AgentStatus, Harness, HarnessContext, HarnessError, LiveModelChange,
    LiveModelChoice, OpenedSession, SessionLocator, SessionOpenRequest, SessionOutput,
    DAEMON_IDENTITY_VARS, INHERITED_AGENT_MARKERS,
};
use crate::models::{AgentProvider, ModelChoice, ModelOption};
use crate::orchestrator::SpawnOptions;
use crate::pty::HarnessSpec;

/// A no-op hook makes Claude expose the beginning of compaction on its
/// stream-json protocol. `compact_boundary` is the matching completion event.
const COMPACTION_HOOK_SETTINGS: &str =
    r#"{"hooks":{"PreCompact":[{"hooks":[{"type":"command","command":"true"}]}]}}"#;
use std::path::{Path, PathBuf};
use std::sync::Arc;

mod activity;
#[cfg(test)]
pub(crate) mod fake;
mod process_output;
mod protocol;
mod reader;
mod session;
#[cfg(test)]
mod tests;
mod translation;

#[cfg(test)]
pub(crate) use activity::reports_minted_by;
#[cfg(test)]
pub(crate) use protocol::ACTIVITY_TEXT_LIMIT;
pub(crate) use protocol::TOOL_SUMMARY_LIMIT;
pub use session::AdkSession;
#[cfg(test)]
pub(crate) use translation::tool_result_text;
pub(crate) use translation::{
    bounded_activity_text, one_line, task_status_failed, task_status_is_terminal,
};

pub struct AdkHarness;

impl Harness for AdkHarness {
    fn provider(&self) -> AgentProvider {
        AgentProvider::ClaudeAdk
    }

    /// The default provider of this CLI, so it owns the plain name the human
    /// knows. The terminal provider beside it is "Claude Code TUI" — the
    /// difference a human can see, never the word the code uses for it.
    fn label(&self) -> &'static str {
        "Claude Code"
    }

    fn binary(&self) -> &'static str {
        "claude"
    }

    fn auth(&self) -> &'static dyn crate::harness::inventory::AuthAdapter {
        &crate::harness::inventory::CLAUDE_AUTH
    }

    fn reports_running_version(&self) -> bool {
        true
    }

    fn models(&self) -> Vec<ModelOption> {
        ClaudeHarness.models()
    }

    fn cli_name(&self) -> &'static str {
        ClaudeHarness.cli_name()
    }

    fn cli_probe(&self) -> &'static dyn installed::CliProbe {
        ClaudeHarness.cli_probe()
    }

    fn offer(&self, reading: Option<&installed::CliReading>) -> installed::ModelOffer {
        ClaudeHarness.offer(reading)
    }

    fn effort_levels(&self) -> &'static [&'static str] {
        ClaudeHarness.effort_levels()
    }

    fn model_args(&self, choice: &ModelChoice) -> Vec<String> {
        ClaudeHarness.model_args(choice)
    }

    fn choose_live_model(&self, change: LiveModelChange<'_>) -> Result<LiveModelChoice, String> {
        let model = change.offered_model(self)?;
        let effort = match change.requested_effort {
            None if model.efforts.is_empty() => None,
            requested => requested.or(change.launch_effort),
        };
        let choice = change.choice(self, &model, effort)?;
        if change.requested_effort.is_some() && change.requested_effort != change.launch_effort {
            return Err(format!(
                "set_agent_model: Claude ADK keeps its launch effort ({}). Omit effort or specify that effort.",
                change.launch_effort.unwrap_or("harness default")
            ));
        }
        change.require_native(self, &choice)?;
        // A background task alone doesn't prevent the next prompt from
        // carrying set_model. The session knows whether a parent turn is open.
        let deferred =
            change.status == AgentStatus::Starting || change.session.waits_for_turn_choice(&choice);
        Ok(LiveModelChoice { choice, deferred })
    }

    fn requires_unadorned_command(&self, prompt: &str) -> bool {
        ClaudeHarness.requires_unadorned_command(prompt)
    }

    fn framing(&self, kind: MessageKind) -> Framing {
        ClaudeHarness.framing(kind)
    }

    fn wrap_attachment(&self, text: &str) -> String {
        ClaudeHarness.wrap_attachment(text)
    }

    fn build_tool_name(&self, tool: BuildTool) -> String {
        ClaudeHarness.build_tool_name(tool)
    }

    fn tool_loading(&self) -> ToolLoading {
        ClaudeHarness.tool_loading()
    }

    fn compacts_on_command(&self) -> bool {
        ClaudeHarness.compacts_on_command()
    }

    fn compacts_before_opening(&self) -> bool {
        ClaudeHarness.compacts_before_opening()
    }

    fn prepare_compaction_policy(
        &self,
        requested: crate::compaction::ResolvedCompactionPolicy,
        choice: ModelChoice,
        version: Option<String>,
        launch_identity: super::compaction::CompactionLaunchIdentity,
    ) -> Result<super::compaction::AppliedCompactionPolicy, HarnessError> {
        super::claude_compaction::prepare(self, requested, choice, version, launch_identity)
    }

    /// The interactive argv with the TUI swapped for the protocol, and nothing
    /// else moved.
    ///
    /// The MCP half is identical on purpose — the same per-agent
    /// `--mcp-config` (added to the user's own servers, not in place of
    /// them), the same `BRIDGE_MCP_SOCKET` / `BRIDGE_MCP_TOKEN` — because
    /// `post_thread_message` and `search_conversation`
    /// arrive over the same unix socket whichever provider is running. No
    /// settle window and no submit delay: those are how a prompt is typed into
    /// a line editor, and this harness is handed a turn as a value.
    fn spec(
        &self,
        choice: &ModelChoice,
        options: &SpawnOptions,
        context: &HarnessContext,
    ) -> Result<HarnessSpec, HarnessError> {
        let mut spec = HarnessSpec::new("claude")
            .unset_all(INHERITED_AGENT_MARKERS)
            .unset_all(DAEMON_IDENTITY_VARS)
            .arg("-p")
            .arg("--input-format")
            .arg("stream-json")
            .arg("--output-format")
            .arg("stream-json")
            // Without it the child emits only the final result of each turn,
            // and the conversation would learn what the agent did after it had
            // finished doing it.
            .arg("--verbose")
            .arg("--settings")
            .arg(COMPACTION_HOOK_SETTINGS)
            .for_agent(&options.owner_id)
            .arg("--mcp-config")
            .arg(options.mcp_config())
            .arg("--dangerously-skip-permissions");
        // The two are alternatives and never both: `--resume` names the exact
        // conversation this agent was having, `--continue` guesses the newest
        // one in the checkout, and passing both would ask for two different
        // conversations. The name wins where there is one; the guess is what
        // answers for a session that died before it could say its own.
        match options.resume_session_id.as_deref() {
            Some(named) => spec = spec.arg("--resume").arg(named),
            None if options.continue_session => spec = spec.arg("--continue"),
            None => {}
        }
        for arg in self.model_args(choice) {
            spec = spec.arg(arg);
        }
        let spec = spec
            .env(
                "BRIDGE_MCP_SOCKET",
                context.mcp_socket.to_string_lossy().into_owned(),
            )
            .env("BRIDGE_CHANNEL", context.channel.as_str())
            .env("BRIDGE_MCP_TOKEN", &options.mcp_session_token)
            .env(ARTIFACTS_ON.0, ARTIFACTS_ON.1);
        let spec =
            super::claude_compaction::apply(spec, choice, options.compaction_policy.as_ref())?;
        Ok(crate::harness::declare_mcp_surface(spec, options))
    }

    fn open_session(&self, request: SessionOpenRequest) -> Result<OpenedSession, HarnessError> {
        let root = request.spawn_root.unwrap_or(request.root);
        let (session, activity) = AdkSession::spawn(&request.spec, Some(root), &request.choice)?;
        let surfaces = session.surfaces_changed();
        Ok(OpenedSession {
            session: Arc::new(session),
            output: SessionOutput::reporting(activity, surfaces),
        })
    }

    /// No terminal, and this is the first provider to say so. A session that
    /// reports its own reasoning and tool calls is not opaque, so there is
    /// nothing for a human to escape to — the rail offers no TUI button and the
    /// terminal verbs refuse.
    fn has_terminal(&self) -> bool {
        false
    }

    /// The trust registry is the CLI's, not the TUI's: a headless session in an
    /// untrusted directory is refused the same way, and the refusal is worse
    /// here because there is no screen to show it on.
    fn prepare_workspace(&self, cwd: &Path) {
        ClaudeHarness.prepare_workspace(cwd)
    }

    /// Headless sessions write the same `~/.claude/projects/**/*.jsonl`
    /// transcripts the TUI does, so the resume question has the same answer —
    /// and a worktree the human left a conversation in is picked up whichever
    /// provider ran there.
    fn has_transcript(&self, home: &Path, cwd: &Path) -> bool {
        ClaudeHarness.has_transcript(home, cwd)
    }

    /// The same transcripts, so the same answer — and this is the dividend: an
    /// id captured under the TUI provider verifies here and resumes here, and
    /// one captured here resumes there. Both write that tree and both spend
    /// `--resume`, so a provider swap between the two claude providers keeps the
    /// exact conversation.
    fn holds_conversation(&self, home: &Path, cwd: &Path, id: &str) -> bool {
        ClaudeHarness.holds_conversation(home, cwd, id)
    }

    fn conversation_artifacts(
        &self,
        home: &Path,
        state_root: &Path,
        agent_id: &str,
        cwd: Option<&Path>,
        id: Option<&str>,
    ) -> Result<Vec<super::ConversationArtifact>, HarnessError> {
        ClaudeHarness.conversation_artifacts(home, state_root, agent_id, cwd, id)
    }

    fn conversation_artifact_roots(&self, home: &Path, state_root: &Path) -> Vec<PathBuf> {
        ClaudeHarness.conversation_artifact_roots(home, state_root)
    }

    fn native_history_namespace(&self) -> &'static str {
        ClaudeHarness.native_history_namespace()
    }

    fn native_history_cwd(&self, cwd: &Path) -> PathBuf {
        ClaudeHarness.native_history_cwd(cwd)
    }

    /// The same CLI, standing in the same directory.
    fn claude_files_where_it_stands(&self) -> &'static [&'static str] {
        ClaudeHarness.claude_files_where_it_stands()
    }

    /// This protocol session reads its own id off the child's `init` line, so a
    /// transcript locator beside it would be a second answer free to disagree.
    fn session_locator(&self, home: &Path, cwd: &Path) -> Option<Box<dyn SessionLocator>> {
        let _ = (home, cwd);
        None
    }
}
