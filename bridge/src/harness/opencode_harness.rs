//! The Build carrier for the private OpenCode server.

use std::path::{Path, PathBuf};

use crate::agent_message::{BuildTool, Framing, MessageKind, ToolLoading};
use crate::models::{AgentProvider, ModelChoice, ModelOption};
use crate::pty::HarnessSpec;

use super::{
    Harness, HarnessContext, HarnessError, LiveModelChange, LiveModelChoice, OpenedSession,
    SessionOpenRequest, SpawnOptions,
};

pub(super) struct OpenCodeHarness;

#[derive(Clone)]
pub(crate) struct Launch {
    pub binary: PathBuf,
    pub context: HarnessContext,
    pub options: SpawnOptions,
}

pub(crate) fn internal_route() -> bool {
    cfg!(all(target_os = "linux", feature = "testing"))
        && std::env::var_os("BUILD_TEST_ENABLE_OPENCODE").is_some_and(|value| value == "1")
        && std::env::var_os("BUILD_TEST_OPENCODE").is_some()
}

impl Harness for OpenCodeHarness {
    fn provider(&self) -> AgentProvider {
        AgentProvider::OpenCode
    }

    fn label(&self) -> &'static str {
        "OpenCode"
    }

    fn binary(&self) -> &'static str {
        "opencode"
    }

    fn auth(&self) -> &'static dyn super::inventory::AuthAdapter {
        &super::inventory::OPENCODE_AUTH
    }

    fn reports_running_version(&self) -> bool {
        cfg!(target_os = "linux")
    }

    fn models(&self) -> Vec<ModelOption> {
        Vec::new()
    }

    fn effort_levels(&self) -> &'static [&'static str] {
        &[]
    }

    fn model_args(&self, _choice: &ModelChoice) -> Vec<String> {
        Vec::new()
    }

    fn choose_live_model(&self, change: LiveModelChange<'_>) -> Result<LiveModelChoice, String> {
        let choice = ModelChoice {
            provider: self.provider(),
            model: Some(change.model.into()),
            effort: change
                .requested_effort
                .or(change.saved_effort)
                .map(str::to_owned),
        };
        choice.validate()?;
        change.require_native(self, &choice)?;
        // The session verifies the catalog and reads back the native choice
        // before writing the first queued turn carrying this revision.
        Ok(LiveModelChoice {
            choice,
            deferred: true,
        })
    }

    fn framing(&self, kind: MessageKind) -> Framing {
        match kind {
            MessageKind::Compaction | MessageKind::ProviderCommand => Framing::Bare,
            _ => Framing::WithAttachments,
        }
    }

    fn wrap_attachment(&self, text: &str) -> String {
        crate::agent_message::build_instructions(&format!(
            "{text}\nTo call a tool under tools.build, use OpenCode’s execute tool with JavaScript."
        ))
    }

    fn build_tool_name(&self, tool: BuildTool) -> String {
        format!("tools.build.{}", tool.name())
    }

    fn tool_loading(&self) -> ToolLoading {
        ToolLoading::Loaded
    }

    fn requires_unadorned_command(&self, prompt: &str) -> bool {
        prompt.split_whitespace().next() == Some(super::COMPACT_COMMAND)
    }

    fn starts_compaction(&self, prompt: &str) -> bool {
        self.requires_unadorned_command(prompt)
    }

    fn compacts_on_command(&self) -> bool {
        true
    }

    fn compaction_command(&self, _focus: Option<&str>) -> String {
        super::COMPACT_COMMAND.into()
    }

    fn spec(
        &self,
        choice: &ModelChoice,
        options: &SpawnOptions,
        context: &HarnessContext,
    ) -> Result<HarnessSpec, HarnessError> {
        if !cfg!(target_os = "linux") {
            return Err(platform());
        }
        if !internal_route() {
            return Err(HarnessError::Unsupported(
                "OpenCode is available through the internal test route.".into(),
            ));
        }
        choice.validate().map_err(HarnessError::Setup)?;
        let binary = std::env::var_os("BUILD_TEST_OPENCODE")
            .map(PathBuf::from)
            .ok_or_else(|| {
                HarnessError::Setup("Set an absolute path to a native OpenCode executable.".into())
            })?;
        let mut spec = HarnessSpec::new(self.binary());
        spec.opencode = Some(Box::new(Launch {
            binary,
            context: context.clone(),
            options: options.clone(),
        }));
        Ok(spec)
    }

    fn open_session(&self, request: SessionOpenRequest) -> Result<OpenedSession, HarnessError> {
        #[cfg(target_os = "linux")]
        {
            super::opencode::open_session(request)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = request;
            Err(platform())
        }
    }

    fn routes_captures(&self) -> bool {
        false
    }

    fn has_terminal(&self) -> bool {
        false
    }

    fn has_transcript(&self, _home: &Path, _cwd: &Path) -> bool {
        // OpenCode pickup is by verified ID only. Never guess from the
        // latest session a user or another agent opened in the checkout.
        false
    }
}

fn platform() -> HarnessError {
    HarnessError::Unsupported("The private OpenCode harness requires Linux.".into())
}
