//! The Build carrier for the private OpenCode server.

use std::path::{Path, PathBuf};

use crate::agent_message::{BuildTool, Framing, MessageKind, ToolLoading};
use crate::models::{AgentProvider, ModelChoice, ModelOption};
use crate::pty::HarnessSpec;

use super::dynamic_catalog::{short_id, DynamicHarness, DynamicModelId};
use super::{
    Harness, HarnessContext, HarnessError, LiveModelChange, LiveModelChoice, OpenedSession,
    SessionOpenRequest, SpawnOptions,
};

pub(crate) struct OpenCodeHarness {
    binary: Option<PathBuf>,
    picker_home: Option<PathBuf>,
    unavailable_reason: Option<String>,
}

impl OpenCodeHarness {
    pub(super) const DISABLED: Self = Self {
        binary: None,
        picker_home: None,
        unavailable_reason: None,
    };

    #[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
    pub(super) fn fixture(home: &Path) -> Self {
        Self {
            binary: Some(home.join("synthetic-opencode")),
            picker_home: Some(home.into()),
            ..Self::DISABLED
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(super) fn configured(context: &HarnessContext) -> Option<Self> {
        if internal_route() {
            let binary = std::env::var_os("BUILD_TEST_OPENCODE")?;
            return Some(Self {
                binary: Some(super::opencode::resolve_native(Path::new(&binary)).ok()?),
                picker_home: picker_home(context),
                ..Self::DISABLED
            });
        }
        if context.channel != crate::config::Channel::Dev {
            return None;
        }
        let setting = std::env::var_os("BRIDGE_OPENCODE_BIN")?;
        Some(Self::qualified(context, &setting).unwrap_or_else(|error| {
            eprintln!("OpenCode unavailable: {error}");
            Self {
                unavailable_reason: Some(error.to_string()),
                ..Self::DISABLED
            }
        }))
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn qualified(
        context: &HarnessContext,
        setting: &std::ffi::OsStr,
    ) -> Result<Self, super::opencode::Error> {
        use super::opencode::{inline_configured, qualify_native, Error};

        if inline_configured() {
            return Err(Error::InlineConfig);
        }
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|home| home.is_absolute())
            .ok_or(Error::HomeRequired)?;
        let binary = qualify_native(setting, &home, &context.state_root)?;
        Ok(Self {
            binary: Some(binary),
            picker_home: Some(home),
            ..Self::DISABLED
        })
    }

    pub(super) fn picker_enabled(&self) -> bool {
        self.picker_home.is_some()
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(super) fn discovery(&self) -> Option<(&Path, &Path)> {
        Some((self.binary.as_deref()?, self.picker_home.as_deref()?))
    }
}

#[derive(Clone)]
pub(crate) struct Launch {
    pub binary: PathBuf,
    pub context: HarnessContext,
    pub options: SpawnOptions,
}

pub(crate) fn internal_route() -> bool {
    cfg!(all(
        any(target_os = "linux", target_os = "macos"),
        feature = "testing"
    )) && std::env::var_os("BUILD_TEST_ENABLE_OPENCODE").is_some_and(|value| value == "1")
        && std::env::var_os("BUILD_TEST_OPENCODE").is_some()
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn picker_requested() -> bool {
    internal_route()
        && std::env::var_os("BUILD_TEST_ENABLE_OPENCODE_PICKER").is_some_and(|value| value == "1")
        && std::env::var_os("OPENCODE_DISABLE_MODELS_FETCH").is_some_and(|value| value == "1")
}

/// The picker is an isolated test surface. A normal dev or prod process
/// cannot acquire it from the session fixture's flags alone.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn picker_home(context: &HarnessContext) -> Option<PathBuf> {
    if !picker_requested() || context.channel != crate::config::Channel::Dev {
        return None;
    }
    let home = std::fs::canonicalize(std::env::var_os("HOME")?).ok()?;
    let test_home = std::fs::canonicalize(std::env::var_os("OPENCODE_TEST_HOME")?).ok()?;
    let state = std::fs::canonicalize(&context.state_root).ok()?;
    let temporary = [Path::new("/tmp"), Path::new("/var/tmp")];
    if home != test_home
        || !temporary
            .iter()
            .any(|root| home != *root && home.starts_with(root))
        || !state.starts_with(&home)
        || !picker_paths_within(&home)
    {
        return None;
    }
    Some(home)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn picker_paths_within(home: &Path) -> bool {
    [
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        "XDG_RUNTIME_DIR",
        "OPENCODE_CONFIG",
        "OPENCODE_CONFIG_DIR",
    ]
    .into_iter()
    .all(|key| {
        std::env::var_os(key).is_none_or(|path| {
            crate::config::canonicalize_state_path(Path::new(&path))
                .is_ok_and(|path| path.starts_with(home))
        })
    })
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
        cfg!(any(target_os = "linux", target_os = "macos"))
    }

    fn models(&self) -> Vec<ModelOption> {
        Vec::new()
    }

    fn dynamic_catalog_id(&self) -> Option<DynamicHarness> {
        Some(DynamicHarness::OpenCode)
    }

    fn validate_model_choice(&self, choice: &ModelChoice) -> Result<(), String> {
        let Some(model) = choice.model.as_deref() else {
            if choice.effort.is_some() {
                return Err("Choose an exact OpenCode provider/model ID for this variant.".into());
            }
            return Ok(());
        };
        if DynamicModelId::parse(model).is_none() {
            return Err("Choose an exact OpenCode provider/model ID.".into());
        }
        if choice
            .effort
            .as_deref()
            .is_some_and(|effort| !short_id(effort))
        {
            return Err("Invalid OpenCode model variant.".into());
        }
        Ok(())
    }

    fn admit_choice(&self, choice: &ModelChoice) -> Result<(), String> {
        if self.binary.is_none() {
            return Err(self.unavailable_reason.clone().unwrap_or_else(|| {
                "OpenCode is unavailable on this device. Check the dev bridge's native OpenCode configuration.".into()
            }));
        }
        if choice.model.is_none() && !self.picker_enabled() {
            return Err("Choose an exact OpenCode provider/model ID.".into());
        }
        Ok(())
    }

    fn admit_device_default(&self) -> Result<(), String> {
        if !self.picker_enabled() {
            return Err(self
                .unavailable_reason
                .clone()
                .unwrap_or_else(|| "OpenCode is unavailable as a device default.".into()));
        }
        Ok(())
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
        if !cfg!(any(target_os = "linux", target_os = "macos")) {
            return Err(platform());
        }
        choice.validate().map_err(HarnessError::Setup)?;
        self.admit_choice(choice).map_err(HarnessError::Setup)?;
        let binary = self.binary.clone().expect("available native executable");
        let mut spec = HarnessSpec::new(self.binary());
        spec.opencode = Some(Box::new(Launch {
            binary,
            context: context.clone(),
            options: options.clone(),
        }));
        Ok(spec)
    }

    fn open_session(&self, request: SessionOpenRequest) -> Result<OpenedSession, HarnessError> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            super::opencode::open_session(request)
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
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
