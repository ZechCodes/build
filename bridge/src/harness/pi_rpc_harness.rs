//! Build's headless Pi carrier for Linux and macOS bridges and isolated fixtures.

use std::path::{Path, PathBuf};

use crate::agent_message::{BuildTool, Framing, MessageKind, ToolLoading};
use crate::models::{AgentProvider, ModelChoice, ModelOption};
use crate::pty::HarnessSpec;

use super::dynamic_catalog::{DiscoveryError, DynamicHarness, DynamicModelId};
use super::{
    Harness, HarnessContext, HarnessError, LiveModelChange, LiveModelChoice, OpenedSession,
    SessionOpenRequest, SpawnOptions,
};

#[cfg(any(target_os = "linux", target_os = "macos"))]
use super::installation::Program;
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
type Program = PathBuf;

const SESSIONS: &str = "harness/pi-rpc/sessions";
const UNAVAILABLE: &str = "Pi RPC is unavailable on this device.";

pub(crate) struct PiRpcHarness {
    binary: Option<Program>,
    failure: Option<(DiscoveryError, String)>,
    offer_mcp_creation: bool,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    home: Option<PathBuf>,
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[derive(Clone)]
pub(crate) struct Launch {
    pub(super) binary: Program,
    pub context: HarnessContext,
    pub options: SpawnOptions,
}

impl PiRpcHarness {
    pub(super) const DISABLED: Self = Self {
        binary: None,
        failure: None,
        offer_mcp_creation: false,
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        home: None,
    };

    #[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
    pub(super) fn admission_fixture(home: &Path) -> Self {
        Self {
            binary: Some(Program::Native(home.join("unused-fixture-pi"))),
            failure: None,
            offer_mcp_creation: true,
            home: Some(home.into()),
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(super) fn configured(home: &Path, setting: Option<&std::ffi::OsStr>) -> Option<Self> {
        use super::pi_rpc::Error;
        let found = super::installation::select(home, DynamicHarness::PiRpc, setting);
        let qualified = match found {
            Ok(None) => return None,
            Ok(Some(program)) => super::pi_rpc::qualify(program),
            Err(_) => Err(Error::Unavailable),
        };
        Some(match qualified {
            Ok(binary) => Self {
                binary: Some(binary),
                offer_mcp_creation: true,
                home: Some(home.into()),
                ..Self::DISABLED
            },
            Err(error) => Self {
                failure: Some((
                    match error {
                        Error::Unsupported => DiscoveryError::UnsupportedVersion,
                        _ => DiscoveryError::Unavailable,
                    },
                    error.to_string(),
                )),
                ..Self::DISABLED
            },
        })
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(super) fn fixture_configured(context: &HarnessContext) -> Option<Self> {
        if !test_route_requested()
            || std::env::var_os("PI_OFFLINE").is_none_or(|value| value != "1")
            || context.channel != crate::config::Channel::Dev
        {
            return None;
        }
        let home = std::fs::canonicalize(std::env::var_os("HOME")?).ok()?;
        let state = crate::config::canonicalize_state_path(&context.state_root).ok()?;
        if !super::child_process::temporary_home(&home)
            || !context.state_root.starts_with(&home)
            || !state.starts_with(&home)
            || !pi_paths_within(&home)
        {
            return None;
        }
        let binary = PathBuf::from(std::env::var_os("BUILD_TEST_PI")?);
        let binary = super::pi_rpc::native_executable(&binary).ok()?;
        Some(Self {
            binary: Some(Program::Native(binary)),
            failure: None,
            offer_mcp_creation: false,
            home: Some(home),
        })
    }

    pub(super) fn mcp_creation_enabled(&self) -> bool {
        self.offer_mcp_creation
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(super) fn failure(&self) -> Option<DiscoveryError> {
        self.failure.as_ref().map(|(code, _)| *code)
    }

    fn unavailable_reason(&self) -> Option<String> {
        self.failure.as_ref().map(|(_, message)| message.clone())
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(super) fn discovery(&self) -> Option<(&Program, &Path)> {
        Some((self.binary.as_ref()?, self.home.as_deref()?))
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn test_route_requested() -> bool {
    cfg!(feature = "testing")
        && std::env::var_os("BUILD_TEST_ENABLE_PI_RPC").is_some_and(|value| value == "1")
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn pi_paths_within(home: &Path) -> bool {
    [
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        "XDG_RUNTIME_DIR",
        "PI_CODING_AGENT_DIR",
    ]
    .into_iter()
    .filter_map(std::env::var_os)
    .map(PathBuf::from)
    .chain([home.join(".pi/agent")])
    .all(|path| {
        path.is_absolute()
            && crate::config::canonicalize_state_path(&path)
                .is_ok_and(|path| path.starts_with(home))
    })
}

impl Harness for PiRpcHarness {
    fn provider(&self) -> AgentProvider {
        AgentProvider::PiRpc
    }

    fn label(&self) -> &'static str {
        "Pi"
    }

    fn lineage_name(&self) -> &'static str {
        self.provider().wire_id()
    }

    fn binary(&self) -> &'static str {
        "pi"
    }

    fn auth(&self) -> &'static dyn super::inventory::AuthAdapter {
        &super::inventory::PI_AUTH
    }

    fn models(&self) -> Vec<ModelOption> {
        Vec::new()
    }

    fn dynamic_catalog_id(&self) -> Option<DynamicHarness> {
        Some(DynamicHarness::PiRpc)
    }

    fn validate_model_choice(&self, choice: &ModelChoice) -> Result<(), String> {
        if let Some(model) = &choice.model {
            if DynamicModelId::parse(model).is_none() {
                return Err("Choose an exact Pi provider/model ID.".into());
            }
        } else if choice.effort.is_some() {
            return Err("Choose an exact Pi provider/model ID before setting thinking.".into());
        }
        if choice
            .effort
            .as_deref()
            .is_some_and(|level| !super::pi::EFFORT_LEVELS.contains(&level))
        {
            return Err("Choose a supported Pi thinking level.".into());
        }
        Ok(())
    }

    fn admit_choice(&self, _choice: &ModelChoice) -> Result<(), String> {
        self.admit_device_default()
    }

    fn admit_device_default(&self) -> Result<(), String> {
        self.binary.is_some().then_some(()).ok_or_else(|| {
            self.unavailable_reason()
                .unwrap_or_else(|| UNAVAILABLE.into())
        })
    }

    fn effort_levels(&self) -> &'static [&'static str] {
        &super::pi::EFFORT_LEVELS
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
        Ok(LiveModelChoice {
            choice,
            deferred: true,
        })
    }

    fn framing(&self, kind: MessageKind) -> Framing {
        super::pi::PiHarness.framing(kind)
    }

    fn wrap_attachment(&self, text: &str) -> String {
        crate::agent_message::build_instructions(text)
    }

    fn build_tool_name(&self, tool: BuildTool) -> String {
        format!("mcp__build__{}", tool.name())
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

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn spec(
        &self,
        choice: &ModelChoice,
        options: &SpawnOptions,
        context: &HarnessContext,
    ) -> Result<HarnessSpec, HarnessError> {
        choice.validate().map_err(HarnessError::Setup)?;
        let binary = self
            .binary
            .clone()
            .ok_or_else(|| HarnessError::Setup(UNAVAILABLE.into()))?;
        let mut spec = HarnessSpec::new(self.binary());
        spec.pi_rpc = Some(Box::new(Launch {
            binary,
            context: context.clone(),
            options: options.clone(),
        }));
        Ok(spec)
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    fn spec(
        &self,
        _choice: &ModelChoice,
        _options: &SpawnOptions,
        _context: &HarnessContext,
    ) -> Result<HarnessSpec, HarnessError> {
        Err(HarnessError::Unsupported(
            "Pi RPC requires Linux or macOS.".into(),
        ))
    }

    fn open_session(&self, request: SessionOpenRequest) -> Result<OpenedSession, HarnessError> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            super::pi_rpc::open_session(request)
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        {
            let _ = request;
            Err(HarnessError::Unsupported(
                "Pi RPC requires Linux or macOS.".into(),
            ))
        }
    }

    fn routes_captures(&self) -> bool {
        false
    }

    fn has_terminal(&self) -> bool {
        false
    }

    fn has_transcript(&self, _home: &Path, _cwd: &Path) -> bool {
        false
    }

    fn resumes_with_choice_change(&self) -> bool {
        true
    }

    fn conversation_artifact_roots(&self, _: &Path, state_root: &Path) -> Vec<PathBuf> {
        vec![state_root.join(SESSIONS)]
    }

    fn conversation_artifacts(
        &self,
        _home: &Path,
        state_root: &Path,
        agent_id: &str,
        _cwd: Option<&Path>,
        _id: Option<&str>,
    ) -> Result<Vec<super::ConversationArtifact>, HarnessError> {
        super::cleanup::validate_id(agent_id)?;
        let relative = Path::new(SESSIONS).join(agent_id);
        Ok(
            super::ConversationArtifact::directory(state_root, &relative)?
                .into_iter()
                .collect(),
        )
    }
}
