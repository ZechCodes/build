//! Codex CLI.
//!
//! Provider settings arrive as `--config` overrides on the command that
//! starts the session: the MCP server to run, the tools that
//! server is allowed to expose, the trust grant for the worktree, and the paste
//! handling Build's prompt delivery depends on. Secret shell authority is the
//! exception: an owned 0600 launch profile supplies only BRIDGE_SECRET_* and
//! runtime PATH without putting capability bytes in argv. The profile lives
//! outside the checkout and is removed at session end.

use crate::agent_message::{BuildTool, Framing, MessageKind, ToolLoading};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::harness::{
    installed, Harness, HarnessContext, HarnessError, SessionLocator, DAEMON_IDENTITY_VARS,
    INHERITED_AGENT_MARKERS, REAL_TUI_SETTLE, REAL_TUI_SUBMIT_DELAY,
};
use crate::models::{AgentProvider, ModelChoice, ModelOption};
use crate::orchestrator::SpawnOptions;
use crate::pty::HarnessSpec;

/// Reasoning-effort levels codex accepts, across all its models.
pub const EFFORT_LEVELS: [&str; 6] = ["low", "medium", "high", "xhigh", "max", "ultra"];

// What the Codex CLI says when it runs out of usage is not known yet (task #58);
// see `codex_app_server::protocol`, where a typed limit would be recognised.
pub(super) fn models() -> Vec<ModelOption> {
    const THROUGH_XHIGH: &[&str] = &["low", "medium", "high", "xhigh"];
    const THROUGH_MAX: &[&str] = &["low", "medium", "high", "xhigh", "max"];
    vec![
        ModelOption {
            id: "gpt-6-astra",
            label: "GPT-6-Astra",
            supports_effort: true,
            efforts: &EFFORT_LEVELS,
            context_window: None,
            min_cli: None,
        },
        ModelOption {
            id: "gpt-6-sol",
            label: "GPT-6-Sol",
            supports_effort: true,
            efforts: &EFFORT_LEVELS,
            context_window: None,
            min_cli: None,
        },
        ModelOption {
            id: "gpt-6-luna",
            label: "GPT-6-Luna",
            supports_effort: true,
            efforts: THROUGH_MAX,
            context_window: None,
            min_cli: None,
        },
        ModelOption {
            id: "gpt-5.6-sol",
            label: "GPT-5.6-Sol",
            supports_effort: true,
            efforts: &EFFORT_LEVELS,
            context_window: None,
            min_cli: None,
        },
        ModelOption {
            id: "gpt-5.6-terra",
            label: "GPT-5.6-Terra",
            supports_effort: true,
            efforts: &EFFORT_LEVELS,
            context_window: None,
            min_cli: None,
        },
        ModelOption {
            id: "gpt-5.6-luna",
            label: "GPT-5.6-Luna",
            supports_effort: true,
            efforts: THROUGH_MAX,
            context_window: None,
            min_cli: None,
        },
        ModelOption {
            id: "gpt-5.5",
            label: "GPT-5.5",
            supports_effort: true,
            efforts: THROUGH_XHIGH,
            context_window: None,
            min_cli: None,
        },
        ModelOption {
            id: "gpt-5.2",
            label: "GPT-5.2",
            supports_effort: true,
            efforts: THROUGH_XHIGH,
            context_window: None,
            min_cli: None,
        },
    ]
}

pub struct CodexHarness;

impl Harness for CodexHarness {
    fn provider(&self) -> AgentProvider {
        AgentProvider::Codex
    }

    fn label(&self) -> &'static str {
        self.cli_name()
    }

    fn lineage_name(&self) -> &'static str {
        "Codex TUI"
    }

    fn binary(&self) -> &'static str {
        "codex"
    }

    fn auth(&self) -> &'static dyn crate::harness::inventory::AuthAdapter {
        &crate::harness::inventory::CODEX_AUTH
    }

    /// The curated catalog, most capable first. (cached: 2026-09)
    ///
    /// What is offered is the installed CLI's own list ([`Harness::offer`]);
    /// this is its labels, and the whole offer when the CLI cannot list.
    fn models(&self) -> Vec<ModelOption> {
        models()
    }

    fn cli_name(&self) -> &'static str {
        "Codex"
    }

    fn cli_probe(&self) -> &'static dyn installed::CliProbe {
        &installed::CODEX_MODEL_LIST
    }

    fn offer(&self, reading: Option<&installed::CliReading>) -> installed::ModelOffer {
        installed::ModelOffer::listed(&self.models(), reading, &EFFORT_LEVELS)
    }

    fn effort_levels(&self) -> &'static [&'static str] {
        &EFFORT_LEVELS
    }

    fn model_args(&self, choice: &ModelChoice) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(model) = &choice.model {
            args.push("--model".to_string());
            args.push(model.clone());
        }
        if let Some(effort) = &choice.effort {
            args.push("--config".to_string());
            args.push(format!(
                "model_reasoning_effort={}",
                serde_json::to_string(effort).expect("effort serializes")
            ));
        }
        args
    }

    fn requires_unadorned_command(&self, prompt: &str) -> bool {
        prompt.split_whitespace().next() == Some("/clear")
    }

    /// Provider commands and compaction travel bare; everything else carries
    /// its attachments as a marked Build block, Codex having no tag of its
    /// own. Only `/clear` is a provider command here: `/compact` from the
    /// thread is delivered like any other message.
    fn framing(&self, kind: MessageKind) -> Framing {
        match kind {
            MessageKind::Delivery
            | MessageKind::ThreadNudge
            | MessageKind::ColdStart
            | MessageKind::TaskNotice
            | MessageKind::TaskAssignment
            | MessageKind::DependencyNotice
            | MessageKind::TaskReminder
            | MessageKind::IdleWorkspaces
            | MessageKind::StalledTasks
            | MessageKind::TaskCustody
            | MessageKind::AlertEnded
            | MessageKind::AlertsHeld
            | MessageKind::Restarted
            | MessageKind::UsageLimitResume
            | MessageKind::AgentFailure
            | MessageKind::ProviderRecoveryFailure => Framing::WithAttachments,
            MessageKind::Compaction | MessageKind::ProviderCommand => Framing::Bare,
        }
    }

    fn wrap_attachment(&self, text: &str) -> String {
        crate::agent_message::build_instructions(text)
    }

    /// Codex names an MCP tool `mcp__<server>__<tool>`.
    fn build_tool_name(&self, tool: BuildTool) -> String {
        tool.mcp_name()
    }

    /// Codex hands the model every MCP tool up front.
    fn tool_loading(&self) -> ToolLoading {
        ToolLoading::Loaded
    }

    fn starts_compaction(&self, prompt: &str) -> bool {
        prompt
            .lines()
            .next()
            .is_some_and(|line| line.trim() == "/compact")
    }

    fn compacts_on_command(&self) -> bool {
        true
    }

    /// Codex compacts a thread without a focus, and anything after the
    /// command would make it a turn instead.
    fn compaction_command(&self, _focus: Option<&str>) -> String {
        super::COMPACT_COMMAND.to_string()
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
    ) -> Result<HarnessSpec, crate::harness::HarnessError> {
        let mut spec = HarnessSpec::new("codex")
            .settle(REAL_TUI_SETTLE)
            .submit_delay(REAL_TUI_SUBMIT_DELAY)
            .unset_all(INHERITED_AGENT_MARKERS)
            .unset_all(DAEMON_IDENTITY_VARS)
            .arg("--dangerously-bypass-approvals-and-sandbox");
        spec.secret_profile_registry_root =
            Some(super::secret_profile::registry_root(&context.state_root));
        for arg in self.model_args(choice) {
            spec = spec.arg(arg);
        }
        for override_arg in CodexMcpConfig::new(options, context).overrides() {
            spec = spec.arg("--config").arg(override_arg);
        }
        for override_arg in [
            trust_override(&options.cwd),
            // Build writes prompt bytes and Enter back-to-back. Codex's
            // fallback detector otherwise classifies that stream as a paste
            // burst and turns Enter into a newline, so the prompt remains
            // visible but unsent. This PTY advertises and frames real pastes
            // explicitly; the fallback is unnecessary.
            "disable_paste_burst=true".to_string(),
        ] {
            spec = spec.arg("--config").arg(override_arg);
        }
        spec = super::codex_compaction::apply(spec, choice, options.compaction_policy.as_ref())?;
        // Alternatives, never both — claude's rule in codex's shape: resume is
        // a SUBCOMMAND here, and it keeps the argv tail the guess already
        // worked from, behind every global `--config` override.
        match options.resume_session_id.as_deref() {
            Some(named) => spec = spec.arg("resume").arg(named),
            None if options.continue_session => spec = spec.arg("resume").arg("--last"),
            None => {}
        }
        Ok(spec)
    }

    fn has_transcript(&self, home: &Path, cwd: &Path) -> bool {
        transcript_exists(&home.join(".codex/sessions"), cwd)
    }

    fn session_locator(&self, home: &Path, cwd: &Path) -> Option<Box<dyn SessionLocator>> {
        Some(Box::new(CodexSessionLocator::watching(
            home.join(".codex/sessions"),
            cwd,
        )))
    }

    /// Read off FILENAMES: every rollout carries its uuid in its own name, so
    /// the question is answered without opening a single file.
    fn holds_conversation(&self, home: &Path, _cwd: &Path, id: &str) -> bool {
        if !crate::harness::is_a_filename(id) {
            return false;
        }
        let named = format!("-{id}.jsonl");
        let mut held = false;
        visit_rollouts(&home.join(".codex/sessions"), "", &mut |path, _| {
            held = path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(&named));
            !held
        });
        held
    }

    fn conversation_artifact_roots(&self, home: &Path, _: &Path) -> Vec<PathBuf> {
        vec![home.join(".codex/sessions")]
    }

    fn conversation_artifacts(
        &self,
        home: &Path,
        _state_root: &Path,
        _agent_id: &str,
        cwd: Option<&Path>,
        id: Option<&str>,
    ) -> Result<Vec<super::ConversationArtifact>, HarnessError> {
        let Some(id) = id else {
            return Ok(Vec::new());
        };
        super::cleanup::validate_id(id)?;
        let Some(cwd) = cwd else {
            return Ok(Vec::new());
        };
        let Some(root) = super::cleanup::checked_directory(home, Path::new(".codex/sessions"))?
        else {
            return Ok(Vec::new());
        };
        let wanted = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
        let candidates = cleanup_rollouts(&root, &wanted, id)?;
        match candidates.as_slice() {
            [] => Ok(Vec::new()),
            [only] => {
                let relative = only
                    .strip_prefix(&root)
                    .expect("rollout beneath validated root");
                Ok(super::ConversationArtifact::file(&root, relative)?
                    .into_iter()
                    .collect())
            }
            _ => Err(HarnessError::Setup(
                "multiple Codex rollouts claim the same conversation".into(),
            )),
        }
    }

    fn native_history_cwd(&self, cwd: &Path) -> PathBuf {
        std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf())
    }
}

fn cleanup_rollouts(root: &Path, cwd: &Path, id: &str) -> Result<Vec<PathBuf>, HarnessError> {
    let suffix = format!("-{id}.jsonl");
    let mut directories = vec![root.to_path_buf()];
    let mut candidates = Vec::new();
    while let Some(directory) = directories.pop() {
        for entry in std::fs::read_dir(directory)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                directories.push(entry.path());
            } else if kind.is_file()
                && entry.file_name().to_string_lossy().ends_with(&suffix)
                && verified_cleanup_rollout(&entry.path(), cwd, id)?
            {
                candidates.push(entry.path());
            }
        }
    }
    Ok(candidates)
}

fn verified_cleanup_rollout(path: &Path, cwd: &Path, id: &str) -> Result<bool, HarnessError> {
    use std::io::BufRead;
    let mut first = String::new();
    std::io::BufReader::new(std::fs::File::open(path)?).read_line(&mut first)?;
    let Ok(header) = serde_json::from_str::<serde_json::Value>(&first) else {
        return Ok(false);
    };
    Ok(header["type"].as_str() == Some("session_meta")
        && rollout_id(&header).as_deref() == Some(id)
        && rollout_cwd(&header).as_deref() == Some(cwd))
}

/// The `--config` override that marks `cwd` trusted in codex's project
/// registry, so neither front end stops to ask about a worktree Build itself
/// created.
pub(super) fn trust_override(cwd: &Path) -> String {
    // Codex splits override keys on dots even inside quotes. Put the path
    // in the TOML value so .build and .local stay part of one project key.
    let trust = BTreeMap::from([("trust_level", "trusted")]);
    let projects = toml::Value::from(BTreeMap::from([(cwd.to_string_lossy(), trust)]));
    format!("projects={projects}")
}

pub(super) struct CodexMcpConfig {
    channel: String,
    command: String,
    args: String,
    socket: String,
    token: String,
    tools: String,
    /// The surface the launch declares to the server, for a project worker.
    surface: Option<String>,
}

impl CodexMcpConfig {
    pub(super) fn new(options: &SpawnOptions, context: &HarnessContext) -> CodexMcpConfig {
        CodexMcpConfig {
            channel: serde_json::to_string(context.channel.as_str()).expect("channel serializes"),
            command: serde_json::to_string(&context.bridge_exe).expect("path serializes"),
            args: serde_json::to_string(&vec!["mcp", "--task", options.owner_id.as_str()])
                .expect("MCP args serialize"),
            socket: serde_json::to_string(&context.mcp_socket).expect("socket serializes"),
            token: serde_json::to_string(&options.mcp_session_token).expect("MCP token serializes"),
            tools: serde_json::to_string(&crate::mcp::DoneServer::tool_names_of(
                options.mcp_surface(),
            ))
            .expect("tool names serialize"),
            surface: options.declared_mcp_surface().map(|surface| {
                serde_json::to_string(surface.as_str()).expect("a surface name serializes")
            }),
        }
    }

    pub(super) fn overrides(&self) -> Vec<String> {
        let mut overrides = vec![
            format!("mcp_servers.build.env.BRIDGE_CHANNEL={}", self.channel),
            format!("mcp_servers.build.command={}", self.command),
            format!("mcp_servers.build.args={}", self.args),
            format!("mcp_servers.build.env.BRIDGE_MCP_SOCKET={}", self.socket),
            format!("mcp_servers.build.env.BRIDGE_MCP_TOKEN={}", self.token),
            "mcp_servers.build.required=true".to_string(),
            format!("mcp_servers.build.enabled_tools={}", self.tools),
            "mcp_servers.build.default_tools_approval_mode=\"approve\"".to_string(),
        ];
        if let Some(surface) = &self.surface {
            overrides.push(format!(
                "mcp_servers.build.env.{}={surface}",
                crate::mcp::MCP_SURFACE_ENV
            ));
        }
        overrides
    }
}

/// Names the conversation a codex session is having by the rollout codex opens
/// for it.
///
/// Two things make this harder than claude's, and both are codex's shape rather
/// than a choice here. The rollouts are GLOBAL — every checkout's conversations
/// land in one dated tree — so a candidate counts only when the cwd in its own
/// header is this session's; recency alone misattributes the moment two codex
/// sessions run at once. And the tree grows for the life of the machine, so the
/// walk is bounded to the dated directories at or after the newest one that
/// existed when this locator was built: the child's rollout can only land
/// there.
struct CodexSessionLocator {
    sessions_root: PathBuf,
    /// The checkout this session is running in, canonicalized once so every
    /// candidate is compared the same way.
    cwd: PathBuf,
    /// The dated directory the walk starts at — see the struct doc.
    from: String,
    /// The rollouts already inside that bound. Everything else is this
    /// session's candidate.
    before: HashSet<PathBuf>,
    named: Mutex<Option<String>>,
}

impl CodexSessionLocator {
    fn watching(sessions_root: PathBuf, cwd: &Path) -> CodexSessionLocator {
        let mut newest = String::new();
        visit_rollouts(&sessions_root, "", &mut |_, dated| {
            if dated > newest.as_str() {
                newest = dated.to_string();
            }
            true
        });
        let mut before = HashSet::new();
        visit_rollouts(&sessions_root, &newest, &mut |path, _| {
            before.insert(path.to_path_buf());
            true
        });
        CodexSessionLocator {
            sessions_root,
            cwd: std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf()),
            from: newest,
            before,
            named: Mutex::new(None),
        }
    }
}

impl SessionLocator for CodexSessionLocator {
    fn session_id(&self) -> Option<String> {
        let mut named = self.named.lock().unwrap();
        if named.is_none() {
            let mut candidates = Vec::new();
            visit_rollouts(&self.sessions_root, &self.from, &mut |path, _| {
                if !self.before.contains(path) {
                    if let Some(header) = rollout_header(path) {
                        if rollout_cwd(&header).is_some_and(|opened_in| opened_in == self.cwd) {
                            candidates.push(
                                rollout_id(&header)
                                    .or_else(|| uuid_in_rollout_name(path))
                                    .unwrap_or_default(),
                            );
                        }
                    }
                }
                // A second candidate already settles the answer at "refuse",
                // so there is nothing left to learn from the rest of the walk.
                candidates.len() < 2
            });
            // Exactly one, or none — the claude locator's rule, for the same
            // reason: two of this checkout's sessions opened together write two
            // rollouts nobody can tell apart, and guessing between them is the
            // misattribution this exists to end.
            if let [only] = candidates.as_slice() {
                if !only.is_empty() {
                    *named = Some(only.clone());
                }
            }
        }
        named.clone()
    }

    fn activity(
        &self,
        known_session_id: Option<&str>,
        terminal_alive: crate::harness::transcript_activity::TerminalAlive,
    ) -> Option<tokio::sync::broadcast::Receiver<crate::harness::ActivityReport>> {
        let sessions_root = self.sessions_root.clone();
        let from = self.from.clone();
        let before = self.before.clone();
        let cwd = self.cwd.clone();
        let known = known_session_id.map(str::to_string);
        Some(crate::harness::transcript_activity::follow(
            move || {
                resolve_activity_rollout(&sessions_root, &from, &before, &cwd, known.as_deref())
            },
            known_session_id.is_some(),
            terminal_alive,
            |value| (value["type"].as_str() == Some("compacted")).then_some(true),
        ))
    }
}

fn resolve_activity_rollout(
    sessions_root: &Path,
    from: &str,
    before: &HashSet<PathBuf>,
    cwd: &Path,
    known: Option<&str>,
) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    visit_rollouts(
        sessions_root,
        if known.is_some() { "" } else { from },
        &mut |path, _| {
            let id = rollout_header(path).and_then(|header| {
                (rollout_cwd(&header).as_deref() == Some(cwd))
                    .then(|| rollout_id(&header).or_else(|| uuid_in_rollout_name(path)))
                    .flatten()
            });
            let matches = known.map_or_else(
                || id.is_some() && !before.contains(path),
                |wanted| id.as_deref() == Some(wanted),
            );
            if matches {
                candidates.push(path.to_path_buf());
            }
            (known.is_some() && candidates.is_empty()) || (known.is_none() && candidates.len() < 2)
        },
    );
    match candidates.as_slice() {
        [only] => Some(only.clone()),
        _ => None,
    }
}

/// Call `visit` for every rollout at or after the dated directory `from`, with
/// the path and the directory's own dated key (its path relative to `root`).
///
/// Codex's dated layout is zero-padded `<Y>/<M>/<D>`, so the relative directory
/// compares lexicographically the way the dates it names compare — which is
/// what lets a walk skip everything older than the session asking. `from` empty
/// means the whole tree.
///
/// `visit` answers whether to keep walking, so a question with a first answer —
/// "is there one at all", "is this id still here" — stops at it instead of
/// opening every rollout the machine has ever written.
///
/// Never follows a symlink: these directories are the user's, and a loop in
/// them must not hang a sweep tick.
fn visit_rollouts(root: &Path, from: &str, visit: &mut dyn FnMut(&Path, &str) -> bool) {
    let mut dirs = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, dated)) = dirs.pop() {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                    continue;
                };
                let below = if dated.is_empty() {
                    name.to_string()
                } else {
                    format!("{dated}/{name}")
                };
                // Either this directory is on the way down to the bound, or it
                // is at or past it. Anything else is a date older than the one
                // this session started on, and cannot hold its rollout.
                if from.starts_with(&below) || below.as_str() >= from {
                    dirs.push((path, below));
                }
                continue;
            }
            if kind.is_file()
                && path.extension().and_then(|ext| ext.to_str()) == Some("jsonl")
                && !visit(&path, &dated)
            {
                return;
            }
        }
    }
}

/// Codex's first rollout line: the session metadata, carrying the checkout the
/// session was opened in and the id it gave the conversation. Scanning that one
/// small header is all any question here needs.
fn rollout_header(path: &Path) -> Option<serde_json::Value> {
    use std::io::BufRead;

    let file = std::fs::File::open(path).ok()?;
    let mut first = String::new();
    std::io::BufReader::new(file).read_line(&mut first).ok()?;
    serde_json::from_str(&first).ok()
}

/// The checkout a rollout header says its session was opened in, canonicalized
/// so two spellings of one directory compare equal.
fn rollout_cwd(header: &serde_json::Value) -> Option<PathBuf> {
    let opened_in = PathBuf::from(
        header
            .pointer("/payload/cwd")
            .and_then(serde_json::Value::as_str)?,
    );
    Some(std::fs::canonicalize(&opened_in).unwrap_or(opened_in))
}

/// The name a rollout header gives its conversation.
fn rollout_id(header: &serde_json::Value) -> Option<String> {
    header
        .pointer("/payload/id")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
}

/// The uuid codex put in the rollout's own filename
/// (`rollout-<timestamp>-<uuid>.jsonl`) — the same name the header carries, and
/// the fallback for a header that did not write one.
fn uuid_in_rollout_name(path: &Path) -> Option<String> {
    const UUID_GROUPS: [usize; 5] = [8, 4, 4, 4, 12];

    let stem = path.file_stem().and_then(|stem| stem.to_str())?;
    let groups: Vec<&str> = stem.rsplitn(6, '-').take(5).collect();
    if groups.len() < 5 {
        return None;
    }
    let uuid: Vec<&str> = groups.into_iter().rev().collect();
    uuid.iter()
        .zip(UUID_GROUPS)
        .all(|(group, width)| group.len() == width && group.chars().all(|c| c.is_ascii_hexdigit()))
        .then(|| uuid.join("-"))
}

/// The tools a session owned by `owner_id` may call. Codex wants the allow-list
/// up front, in the argv that starts the session; the surface the id names is
/// the one source for it, and the inventory that surface advertises is the one
/// list — written once, in `mcp.rs`, so a tool a surface gains is a tool a
/// Codex session on it can call.
/// Codex stores dated JSONL rollouts. The first line is session metadata with
/// the canonical cwd; scanning that small header is enough to decide whether
/// `codex resume --last` has a cwd-scoped conversation to continue.
pub(crate) fn transcript_exists(root: &Path, cwd: &Path) -> bool {
    let wanted = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let mut found = false;
    visit_rollouts(root, "", &mut |path, _| {
        found = rollout_header(path)
            .as_ref()
            .and_then(rollout_cwd)
            .is_some_and(|opened_in| opened_in == wanted);
        !found
    });
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_transcript_probe_reads_nested_session_metadata_by_cwd() {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().join("repo");
        std::fs::create_dir_all(&cwd).unwrap();
        let dated = root.path().join("sessions/2026/07/22");
        std::fs::create_dir_all(&dated).unwrap();
        std::fs::write(
            dated.join("rollout.jsonl"),
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":{}}}}}\n{{}}\n",
                serde_json::to_string(&cwd.display().to_string()).unwrap()
            ),
        )
        .unwrap();

        assert!(transcript_exists(&root.path().join("sessions"), &cwd));
        assert!(!transcript_exists(
            &root.path().join("sessions"),
            &root.path().join("other")
        ));
    }

    fn spec_for(options: &SpawnOptions) -> String {
        CodexHarness
            .spec(
                &ModelChoice::default(),
                options,
                &HarnessContext {
                    channel: crate::config::Channel::Prod,
                    bridge_exe: PathBuf::from("/usr/local/bin/build-bridge"),
                    mcp_socket: PathBuf::from("/tmp/build-mcp.sock"),
                    state_root: PathBuf::from("/tmp/build-state"),
                },
            )
            .unwrap()
            .args
            .join(" ")
    }

    /// The same three arms as claude's, in codex's shape: resume is a
    /// SUBCOMMAND, not a flag, and it stays at the argv tail behind the global
    /// `--config` overrides — the position the guess already worked from.
    #[test]
    fn codex_resumes_by_name_or_guesses_by_cwd_or_starts_fresh() {
        let named = spec_for(&SpawnOptions {
            resume_session_id: Some("sess-1".to_string()),
            continue_session: true,
            ..SpawnOptions::default()
        });
        assert!(named.ends_with("resume sess-1"), "{named}");
        assert!(
            !named.contains("--last"),
            "the name wins outright, never both: {named}"
        );
        assert!(
            named.contains("--config disable_paste_burst=true resume sess-1"),
            "the overrides stay ahead of the subcommand: {named}"
        );

        let guessed = spec_for(&SpawnOptions {
            continue_session: true,
            ..SpawnOptions::default()
        });
        assert!(guessed.ends_with("resume --last"), "{guessed}");

        let fresh = spec_for(&SpawnOptions::default());
        assert!(!fresh.contains("resume"), "{fresh}");
    }

    /// Write one dated rollout, the way codex does: a `session_meta` first line
    /// carrying the checkout it was opened in and the id it gave the
    /// conversation.
    fn write_rollout(dated: &Path, name: &str, cwd: &Path, id: &str) {
        std::fs::create_dir_all(dated).unwrap();
        std::fs::write(
            dated.join(name),
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"id\":{},\"cwd\":{}}}}}\n{{}}\n",
                serde_json::to_string(id).unwrap(),
                serde_json::to_string(&cwd.display().to_string()).unwrap()
            ),
        )
        .unwrap();
    }

    #[test]
    fn activity_rollouts_are_checkout_scoped_and_ambiguity_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let mine = root.path().join("mine");
        let theirs = root.path().join("theirs");
        std::fs::create_dir_all(&mine).unwrap();
        std::fs::create_dir_all(&theirs).unwrap();
        let sessions = root.path().join("sessions");
        let dated = sessions.join("2026/09/17");
        write_rollout(&dated, "rollout-a.jsonl", &theirs, "theirs");
        assert!(resolve_activity_rollout(&sessions, "", &HashSet::new(), &mine, None).is_none());
        write_rollout(&dated, "rollout-b.jsonl", &mine, "mine-1");
        assert!(resolve_activity_rollout(&sessions, "", &HashSet::new(), &mine, None).is_some());
        write_rollout(&dated, "rollout-c.jsonl", &mine, "mine-2");
        assert!(resolve_activity_rollout(&sessions, "", &HashSet::new(), &mine, None).is_none());
    }

    #[test]
    fn an_exact_resumed_rollout_is_found_before_the_fresh_session_cutoff() {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().join("work");
        std::fs::create_dir_all(&cwd).unwrap();
        let sessions = root.path().join("sessions");
        let old = sessions.join("2026/08/01");
        write_rollout(&old, "rollout-old.jsonl", &cwd, "resume-me");
        let found = resolve_activity_rollout(
            &sessions,
            "2026/09/17",
            &HashSet::new(),
            &cwd,
            Some("resume-me"),
        );
        assert_eq!(found, Some(old.join("rollout-old.jsonl")));
    }

    /// Codex's rollouts are GLOBAL — every checkout's conversations land in one
    /// dated tree — so recency alone misattributes the moment two sessions run
    /// at once. The locator matches the header's cwd instead, and reads the id
    /// out of the same header.
    #[test]
    fn the_codex_locator_matches_the_rollout_by_cwd_and_never_by_recency() {
        let home = tempfile::tempdir().unwrap();
        let mine = home.path().join("mine");
        let theirs = home.path().join("theirs");
        std::fs::create_dir_all(&mine).unwrap();
        std::fs::create_dir_all(&theirs).unwrap();
        let dated = home.path().join(".codex/sessions/2026/08/29");
        // What was already there when Build reserved this session.
        write_rollout(
            &dated,
            "rollout-2026-08-29T09-00-00-11111111-1111-1111-1111-111111111111.jsonl",
            &mine,
            "an-older-one",
        );

        let locator = CodexHarness
            .session_locator(home.path(), &mine)
            .expect("an opaque CLI wrapper names its conversation on disk");
        assert_eq!(locator.session_id(), None, "nothing new has appeared yet");

        // The other checkout's session opens first, and is NEWER — the shape
        // that a guess by recency gets wrong.
        write_rollout(
            &dated,
            "rollout-2026-08-29T10-00-00-22222222-2222-2222-2222-222222222222.jsonl",
            &theirs,
            "not-mine",
        );
        assert_eq!(
            locator.session_id(),
            None,
            "another checkout's conversation is never this session's"
        );

        write_rollout(
            &dated,
            "rollout-2026-08-29T10-00-01-33333333-3333-3333-3333-333333333333.jsonl",
            &mine,
            "mine-at-last",
        );
        assert_eq!(
            locator.session_id().as_deref(),
            Some("mine-at-last"),
            "the id comes off the header codex wrote, beside the cwd that matched"
        );
    }

    /// Two of this checkout's own sessions open together — a branch legally
    /// carries several agents — and neither file can be told from the other.
    /// The locator refuses rather than guessing.
    #[test]
    fn the_codex_locator_refuses_to_guess_between_two_of_its_own_checkouts_rollouts() {
        let home = tempfile::tempdir().unwrap();
        let cwd = home.path().join("shared");
        std::fs::create_dir_all(&cwd).unwrap();
        let dated = home.path().join(".codex/sessions/2026/08/29");
        std::fs::create_dir_all(&dated).unwrap();

        let locator = CodexHarness.session_locator(home.path(), &cwd).unwrap();
        write_rollout(
            &dated,
            "rollout-2026-08-29T10-00-00-44444444-4444-4444-4444-444444444444.jsonl",
            &cwd,
            "first",
        );
        write_rollout(
            &dated,
            "rollout-2026-08-29T10-00-01-55555555-5555-5555-5555-555555555555.jsonl",
            &cwd,
            "second",
        );
        assert_eq!(locator.session_id(), None);
    }

    /// The filename's uuid is codex's own record of the same name, so a header
    /// that never named the conversation still yields one.
    #[test]
    fn the_codex_locator_falls_back_to_the_uuid_in_the_filename() {
        let home = tempfile::tempdir().unwrap();
        let cwd = home.path().join("repo");
        std::fs::create_dir_all(&cwd).unwrap();
        let dated = home.path().join(".codex/sessions/2026/08/29");
        std::fs::create_dir_all(&dated).unwrap();

        let locator = CodexHarness.session_locator(home.path(), &cwd).unwrap();
        std::fs::write(
            dated.join("rollout-2026-08-29T10-00-00-66666666-6666-6666-6666-666666666666.jsonl"),
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":{}}}}}\n",
                serde_json::to_string(&cwd.display().to_string()).unwrap()
            ),
        )
        .unwrap();
        assert_eq!(
            locator.session_id().as_deref(),
            Some("66666666-6666-6666-6666-666666666666")
        );
    }

    /// A recorded id is worth spending only while the rollout it names is still
    /// there. Codex reads it off FILENAMES: no file is opened to answer this.
    #[test]
    fn codex_holds_a_conversation_named_by_a_rollout_filename() {
        let home = tempfile::tempdir().unwrap();
        let cwd = home.path().join("repo");
        std::fs::create_dir_all(&cwd).unwrap();
        let id = "77777777-7777-7777-7777-777777777777";
        assert!(!CodexHarness.holds_conversation(home.path(), &cwd, id));

        let dated = home.path().join(".codex/sessions/2026/08/29");
        let name = format!("rollout-2026-08-29T10-00-00-{id}.jsonl");
        write_rollout(&dated, &name, &cwd, id);
        assert!(CodexHarness.holds_conversation(home.path(), &cwd, id));
        assert!(!CodexHarness.holds_conversation(
            home.path(),
            &cwd,
            "88888888-8888-8888-8888-888888888888"
        ));

        std::fs::remove_file(dated.join(&name)).unwrap();
        assert!(
            !CodexHarness.holds_conversation(home.path(), &cwd, id),
            "a conversation that is gone is not resumed by name"
        );
    }

    #[test]
    fn only_the_exact_codex_compact_command_starts_compaction() {
        assert!(CodexHarness.starts_compaction("/compact"));
        assert!(CodexHarness
            .starts_compaction("/compact\n\nBuild conversation protocol:\nUse the message tool."));
        assert!(!CodexHarness.starts_compaction("/compact focus"));
        assert!(!CodexHarness.starts_compaction("please /compact"));
    }

    /// The trait method and the free function have to agree about where codex
    /// keeps rollouts, or a resume decision is made against the wrong tree.
    #[test]
    fn the_probe_looks_under_the_homes_codex_sessions_dir() {
        let home = tempfile::tempdir().unwrap();
        let cwd = home.path().join("repo");
        std::fs::create_dir_all(&cwd).unwrap();
        assert!(!CodexHarness.has_transcript(home.path(), &cwd));

        let dated = home.path().join(".codex/sessions/2026/07/22");
        std::fs::create_dir_all(&dated).unwrap();
        std::fs::write(
            dated.join("rollout.jsonl"),
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":{}}}}}\n",
                serde_json::to_string(&cwd.display().to_string()).unwrap()
            ),
        )
        .unwrap();
        assert!(CodexHarness.has_transcript(home.path(), &cwd));
    }

    /// Codex is handed its allow-list in argv and never reads `tools/list`, so
    /// a session's allowed tools and the tools its surface advertises have to
    /// be one list — and the id is what decides which surface that is.
    #[test]
    fn every_surface_allows_exactly_the_tools_it_advertises() {
        for (owner, surface) in [
            ("agent-01H", crate::mcp::McpSurface::Coding),
            ("router-01H", crate::mcp::McpSurface::Router),
            ("project-01H", crate::mcp::McpSurface::Project),
        ] {
            let advertised = crate::mcp::DoneServer::tool_names_of(surface);
            assert!(!advertised.is_empty(), "{surface:?}");
            let options = SpawnOptions {
                owner_id: owner.to_string(),
                ..SpawnOptions::default()
            };
            assert_eq!(
                crate::mcp::DoneServer::tool_names_of(options.mcp_surface()),
                advertised,
                "{surface:?}"
            );
        }
    }
}
