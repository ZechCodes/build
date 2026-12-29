//! Opening an agent's harness, off the app mutex.
//!
//! A spawn asks the disk three questions before it can build an argv — does the
//! provider still hold the conversation this agent was recorded on, and which
//! transcript will the child about to start be writing — and then writes
//! `.build/` into the checkout. These are filesystem walks over a tree the
//! daemon does not own, and every one
//! of them used to run with the app-wide state lock in hand.
//!
//! [`AgentSpawnPlan`] is that work, lifted out whole. The lock-held half of a
//! spawn reads the plan's inputs out of the registry and hands the plan over;
//! the plan then holds nothing — it cannot even name `AppState` — and answers
//! with the argv, the grid and the watcher its caller needs to open a child.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::{fs::File, os::fd::AsRawFd};

use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

use portable_pty::PtySize;

use crate::harness::installed::{refuse_unrunnable, Readings};
use crate::harness::SessionLocator;
use crate::models::{AgentProvider, ModelChoice};
use crate::orchestrator::{AgentLaunch, ResumeIdProbe, SessionLocatorFactory};
use crate::pty::HarnessSpec;

const CHECKOUT_CHANGED_DURING_START: &str = "checkout changed while the agent was starting";

#[derive(Clone)]
pub(crate) struct PinnedDirectory(Arc<File>);

impl PinnedDirectory {
    pub(crate) fn open(path: &Path) -> Result<Self, StartFailure> {
        Self::open_with_flags(path, libc::O_NOFOLLOW)
    }

    fn open_following(path: &Path) -> Result<Self, StartFailure> {
        Self::open_with_flags(path, 0)
    }

    fn open_with_flags(path: &Path, extra_flags: libc::c_int) -> Result<Self, StartFailure> {
        let opened = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_CLOEXEC | extra_flags)
            .open(path);
        match opened {
            Ok(file) => Ok(Self(Arc::new(file))),
            Err(_) if std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) => {
                Err(StartFailure::Refused(CHECKOUT_CHANGED_DURING_START.into()))
            }
            Err(_) => Err(StartFailure::Failed(format!(
                "io error: no checkout at {}",
                path.display()
            ))),
        }
    }

    fn still_named_by(&self, path: &Path) -> bool {
        Self::open(path).is_ok_and(|current| {
            let pinned = self.0.metadata();
            let current = current.0.metadata();
            matches!((pinned, current), (Ok(a), Ok(b)) if a.dev() == b.dev() && a.ino() == b.ino())
        })
    }

    /// A path that leads this process, or a child it starts, to the pinned
    /// directory. On Linux the kernel follows it to the open directory whatever
    /// its name is by then.
    #[cfg(target_os = "linux")]
    pub(crate) fn process_path(&self) -> Result<PathBuf, StartFailure> {
        Ok(PathBuf::from(format!(
            "/proc/self/fd/{}",
            self.0.as_raw_fd()
        )))
    }

    /// Elsewhere no path follows an open directory, so this is the name it has
    /// now, checked to still lead to it. A rename before the call is followed
    /// and one after it is not, so ask again right before each use.
    #[cfg(not(target_os = "linux"))]
    pub(crate) fn process_path(&self) -> Result<PathBuf, StartFailure> {
        let path = crate::fd_path::current_path(self.0.as_raw_fd()).map_err(|error| {
            StartFailure::Refused(format!(
                "could not find the checkout folder again, so the agent was not started: {error}"
            ))
        })?;
        if !self.still_named_by(&path) {
            return Err(StartFailure::Refused(CHECKOUT_CHANGED_DURING_START.into()));
        }
        Ok(path)
    }

    /// Run `swap` around taking the path, at the latest moment this system
    /// still leads a child to the pinned directory: after it on Linux, before
    /// it elsewhere.
    #[cfg(test)]
    pub(crate) fn process_path_across(&self, swap: impl FnOnce()) -> PathBuf {
        if cfg!(not(target_os = "linux")) {
            swap();
            return self.process_path().unwrap();
        }
        let path = self.process_path().unwrap();
        swap();
        path
    }
}

#[derive(Clone)]
pub(crate) struct LaunchDirectoryPins {
    root: PinnedDirectory,
    cwd: PinnedDirectory,
}

impl LaunchDirectoryPins {
    pub(crate) fn open(root: &Path, cwd: &Path) -> Result<Self, StartFailure> {
        Ok(Self {
            root: PinnedDirectory::open(root)?,
            cwd: PinnedDirectory::open(cwd)?,
        })
    }

    pub(crate) fn admit(
        root: &Path,
        cwd: &Path,
        expected_root: &Path,
    ) -> Result<Self, StartFailure> {
        let root_pin = PinnedDirectory::open_following(root)?;
        let admitted_root = std::fs::canonicalize(root_pin.process_path()?)
            .map_err(|error| StartFailure::Failed(error.to_string()))?;
        if admitted_root != expected_root {
            return Err(StartFailure::Refused(CHECKOUT_CHANGED_DURING_START.into()));
        }
        let cwd_pin = if cwd == root {
            root_pin.clone()
        } else {
            PinnedDirectory::open_following(cwd)?
        };
        Ok(Self {
            root: root_pin,
            cwd: cwd_pin,
        })
    }
}

/// What a spawn asks the provider's transcript tree, injectable so no test
/// reads the developer's own.
///
/// Built as a literal at every call site: three same-shaped `Arc` closures in a
/// positional constructor are three ways to build a spawn that probes the wrong
/// thing and still compiles.
#[derive(Clone)]
pub struct SessionProbes {
    pub resume_id: ResumeIdProbe,
    pub locator: SessionLocatorFactory,
}

impl SessionProbes {
    /// What this spawn picks back up, decided in order, and the order is the
    /// rule.
    ///
    /// 1. A recorded name the provider still holds is resumed EXACTLY — the
    ///    conversation Build was speaking to, with no cwd guess beside it.
    ///    Verified first, so a dead name costs zero restarts instead of one,
    ///    and the claude uuid an agent carried onto codex is refused here
    ///    rather than choking the resume.
    /// 2. Otherwise fresh, on every carrier. Missing exact lineage is never an
    ///    invitation to guess from the checkout's newest transcript; the cold
    ///    turn catches up from the canonical conversation history instead.
    ///    A brand-new agent record has no
    ///    conversation to pick up, and the checkout's old one belongs to
    ///    whoever had it — adoption included: Build cannot show a history it
    ///    never heard.
    ///
    /// The provider is asked where the child will stand, and nowhere else.
    /// Which directory a recorded name belongs to is not asked of the disk at
    /// all: the name only reaches here when the session that had it stood
    /// where this child will (`resumable_session_id`), so a project agent's
    /// conversation from before it moved into its project's base is never
    /// offered, whatever copies of it either directory holds.
    fn pickup(
        &self,
        cwd: &Path,
        provider: AgentProvider,
        recorded: Option<String>,
    ) -> SessionPickup {
        match recorded {
            Some(named) if (self.resume_id)(cwd, provider, &named) => SessionPickup {
                resume_session_id: Some(named),
                continue_session: false,
                recorded_name_is_gone: false,
            },
            Some(_gone) => SessionPickup {
                resume_session_id: None,
                continue_session: false,
                recorded_name_is_gone: true,
            },
            None => SessionPickup {
                resume_session_id: None,
                continue_session: false,
                recorded_name_is_gone: false,
            },
        }
    }

    /// The watcher that names the conversation the child is about to have.
    /// Built BEFORE the child exists, so the transcripts it snapshots as "not
    /// mine" cannot include the child's own.
    fn locator(&self, root: &Path, provider: AgentProvider) -> Option<Box<dyn SessionLocator>> {
        (self.locator)(root, provider)
    }
}

/// Which conversation a spawn opens on.
pub struct SessionPickup {
    resume_session_id: Option<String>,
    continue_session: bool,
    /// The recorded name the provider no longer holds. Forgetting it is an
    /// `AppState` write and has no business in a probe, so it travels to the
    /// apply phase as a fact.
    recorded_name_is_gone: bool,
}

/// One agent spawn's disk work, holding nothing.
///
/// Every field is owned: the agent launch is cloned out of the project, the
/// probes are `Arc`s, and the checkout directories are pinned handles. There
/// is no borrow of the registry here to keep the app mutex alive, which is the
/// whole point.
///
/// Built as a literal by the lock-held half of a spawn, which is the only place
/// that can read these out of the registry — and the only place that could
/// hand a harness its agent id as its MCP token, which a positional constructor
/// of same-shaped strings would take without complaint. There is no invariant
/// here for a constructor to enforce: this module cannot name `AppState`.
pub struct AgentSpawnPlan {
    pub(crate) launch: AgentLaunch,
    /// Where Build keeps the agent: its `.build/` scaffold, its tab and its
    /// session lineage.
    pub root: PathBuf,
    /// Where the child process stands. The root, for every agent but a
    /// project agent, which stands in its project's base.
    pub cwd: PathBuf,
    pub agent_id: String,
    pub model_choice: ModelChoice,
    pub recorded_resume_id: Option<String>,
    pub probes: SessionProbes,
    pub session_token: String,
    pub(crate) secret_launch: Option<crate::harness::SecretLaunchEnvironment>,
    /// The Build MCP surface the agent's persisted purpose grants
    /// ([`crate::mcp::McpSurface`]): what its launch declares, where that is
    /// narrower than its id names.
    pub mcp_surface: crate::mcp::McpSurface,
    /// What the installed CLIs said, which a spawn on a model the CLI cannot
    /// run is refused on.
    pub cli_readings: Arc<Readings>,
}

/// Why an agent did not start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StartFailure {
    /// Refused before the harness could accept a turn, in a sentence for the
    /// person who chose what it was to run on.
    Refused(String),
    /// A temporary admission hold. The caller retains the turn for later delivery.
    Deferred(String),
    /// Anything else, which may have got as far as starting a child.
    Failed(String),
}

impl From<String> for StartFailure {
    fn from(error: String) -> Self {
        StartFailure::Failed(error)
    }
}

impl From<crate::harness::HarnessError> for StartFailure {
    fn from(error: crate::harness::HarnessError) -> Self {
        match error {
            crate::harness::HarnessError::StartRefused(why) => Self::Refused(why.into()),
            error => Self::Failed(error.to_string()),
        }
    }
}

impl std::fmt::Display for StartFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StartFailure::Refused(why)
            | StartFailure::Deferred(why)
            | StartFailure::Failed(why) => f.write_str(why),
        }
    }
}

impl AgentSpawnPlan {
    /// Refuse a model the installed CLI cannot run, then ask the transcript
    /// tree what this session continues, write `.build/` into the checkout,
    /// and build the argv.
    ///
    /// The scaffold is unconditional and idempotent: a missing `--mcp-config`
    /// file kills the harness before it reads a byte of the prompt, and the
    /// config is written per AGENT, so two agents sharing a checkout report as
    /// themselves.
    pub fn probe_and_scaffold(self) -> Result<ReadyToSpawn, StartFailure> {
        let directory_pins = LaunchDirectoryPins::open(&self.root, &self.cwd)?;
        self.probe_and_scaffold_pinned(directory_pins)
    }

    pub(crate) fn probe_and_scaffold_pinned(
        self,
        directory_pins: LaunchDirectoryPins,
    ) -> Result<ReadyToSpawn, StartFailure> {
        refuse_unrunnable(&self.cli_readings, &self.model_choice).map_err(StartFailure::Refused)?;
        let provider = self.model_choice.provider;
        let LaunchDirectoryPins {
            root: root_pin,
            cwd: cwd_pin,
        } = directory_pins;
        let pickup = self
            .probes
            .pickup(&self.cwd, provider, self.recorded_resume_id);
        // A fresh transcript is filed under the cwd the child starts in.
        let locator = self.probes.locator(&self.cwd, provider);
        // Transcript discovery runs outside the app lock over a tree the
        // daemon does not own. Refuse before scaffolding if that tree moved or
        // was replaced while either provider probe was walking it.
        if !root_pin.still_named_by(&self.root) || !cwd_pin.still_named_by(&self.cwd) {
            return Err(StartFailure::Refused(CHECKOUT_CHANGED_DURING_START.into()));
        }
        #[cfg(test)]
        after_checkout_recheck::run();
        let resume_session_id = pickup.resume_session_id.clone();
        let pinned_root = root_pin.process_path()?;
        let pinned_cwd = cwd_pin.process_path()?;
        let prepared = self
            .launch
            .prepare(
                &self.agent_id,
                crate::orchestrator::LaunchDirs {
                    scaffold: &pinned_root,
                    cwd: &pinned_cwd,
                    logical_scaffold: &self.root,
                    logical_cwd: &self.cwd,
                },
                &self.model_choice,
                pickup.continue_session,
                pickup.resume_session_id,
                crate::orchestrator::McpGrant {
                    token: &self.session_token,
                    surface: Some(self.mcp_surface),
                },
            )
            .map_err(|refusal| refusal.to_string())?;
        let spec = crate::harness::secret_profile::prepare(
            crate::harness::secret_launch::apply(prepared.spec, self.secret_launch),
            &self.cwd,
        );
        // Asked again now the slow steps are done: on macOS the path is only a
        // name, and nothing but opening the child is left after this.
        let spawn_cwd = cwd_pin.process_path()?;
        Ok(ReadyToSpawn {
            compaction_policy: prepared.compaction_policy,
            spec,
            size: prepared.pty_size,
            locator,
            spawn_cwd,
            directory_pins: vec![root_pin, cwd_pin],
            resume_session_id,
            recorded_name_is_gone: pickup.recorded_name_is_gone,
        })
    }
}

/// What the disk answered: everything a child needs, and the one thing the
/// apply phase has to write down.
pub struct ReadyToSpawn {
    pub compaction_policy: Option<crate::harness::compaction::AppliedCompactionPolicy>,
    pub spec: HarnessSpec,
    pub size: PtySize,
    pub locator: Option<Box<dyn SessionLocator>>,
    pub(crate) spawn_cwd: PathBuf,
    pub(crate) directory_pins: Vec<PinnedDirectory>,
    pub resume_session_id: Option<String>,
    pub recorded_name_is_gone: bool,
}

#[cfg(test)]
pub(crate) mod after_checkout_recheck {
    use std::cell::RefCell;
    thread_local! {
        static NEXT: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
    }

    pub(crate) fn on_next(hook: impl FnOnce() + 'static) {
        NEXT.with(|next| assert!(next.replace(Some(Box::new(hook))).is_none()));
    }

    pub(super) fn run() {
        if let Some(hook) = NEXT.with(RefCell::take) {
            hook();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn an_unchanged_checkout_is_admitted_and_a_child_can_start_in_it() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path().canonicalize().unwrap().join("checkout");
        let cwd = root.join("inner");
        std::fs::create_dir_all(&cwd).unwrap();

        let pins = LaunchDirectoryPins::admit(&root, &cwd, &root).unwrap();

        for (pin, expected) in [(&pins.root, &root), (&pins.cwd, &cwd)] {
            let path = pin.process_path().unwrap();
            assert_eq!(&path.canonicalize().unwrap(), expected);
            let child = crate::core_dump::command("pwd")
                .arg("-P")
                .current_dir(path)
                .output()
                .unwrap();
            assert_eq!(
                String::from_utf8_lossy(&child.stdout).trim(),
                expected.to_string_lossy()
            );
        }
    }

    #[test]
    fn a_pinned_directory_is_followed_through_a_rename_never_to_its_replacement() {
        let parent = tempfile::tempdir().unwrap();
        let parent = parent.path().canonicalize().unwrap();
        let (admitted, parked) = (parent.join("admitted"), parent.join("parked"));
        std::fs::create_dir(&admitted).unwrap();
        let pin = PinnedDirectory::open(&admitted).unwrap();

        let path = pin.process_path_across(|| {
            std::fs::rename(&admitted, &parked).unwrap();
            std::fs::create_dir(&admitted).unwrap();
        });

        assert_eq!(path.canonicalize().unwrap(), parked);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_pinned_directory_with_no_name_left_refuses_the_start() {
        let parent = tempfile::tempdir().unwrap();
        let admitted = parent.path().join("admitted");
        std::fs::create_dir(&admitted).unwrap();
        let pin = PinnedDirectory::open(&admitted).unwrap();
        std::fs::remove_dir(&admitted).unwrap();
        assert!(matches!(pin.process_path(), Err(StartFailure::Refused(_))));

        std::fs::create_dir(&admitted).unwrap();
        assert!(matches!(pin.process_path(), Err(StartFailure::Refused(_))));
    }

    const POLICY_CLI: &str = r#"#!/usr/bin/env python3
import json, os, pathlib, sys, tomllib
if any(name.startswith(('BRIDGE_', 'BUILD_')) for name in os.environ):
    raise RuntimeError('policy probe inherited Build authority')
home = pathlib.Path(os.environ['CODEX_HOME'])
for line in sys.stdin:
    request = json.loads(line)
    if request.get('method') == 'initialize':
        result = {'userAgent': 'fixture/0.166.0'}
    elif request.get('method') == 'config/read':
        trust = sys.argv[sys.argv.index('--config') + 1]
        assert trust.startswith('projects=')
        assert tomllib.loads(trust)['projects'] == {request['params']['cwd']: {'trust_level': 'trusted'}}
        (home / 'probe-observed.json').write_text(json.dumps({'cwd': request['params']['cwd'], 'saw_auth': False}))
        result = {'config': tomllib.loads((home / 'config.toml').read_text())}
    else:
        continue
    print(json.dumps({'id': request['id'], 'result': result}), flush=True)
"#;

    #[test]
    fn secret_policy_preparation_runs_through_delivery_and_only_tui_writes_a_profile() {
        const CHILD: &str = "BUILD_SECRET_DELIVERY_GATE_CHILD";
        if std::env::var_os(CHILD).is_none() {
            run_policy_fixture_child(CHILD);
            return;
        }
        let home = PathBuf::from(std::env::var_os("CODEX_HOME").unwrap());
        std::fs::write(home.join("config.toml"), USER_POLICY).unwrap();
        for provider in AgentProvider::ALL {
            let (_root, repo, ready) = policy_delivery_fixture(provider);
            assert_policy_delivery(provider, &home, &repo, ready);
            assert_eq!(
                std::fs::read_to_string(home.join("config.toml")).unwrap(),
                USER_POLICY
            );
            let status = crate::git_process::run_git(&repo, &["status", "--porcelain"]).unwrap();
            assert!(status.is_empty(), "{status}");
        }
        let observed: serde_json::Value =
            serde_json::from_slice(&std::fs::read(home.join("probe-observed.json")).unwrap())
                .unwrap();
        assert_eq!(observed["saw_auth"], false);
    }

    const USER_POLICY: &str = "[shell_environment_policy]\ninherit = \"core\"\nignore_default_excludes = false\nexclude = [\"CORP_*\"]\ninclude_only = [\"PATH\", \"HOME\", \"LANG\"]\n[shell_environment_policy.set]\n\"MY.APP-FLAG\" = \"user-setting\"\n";

    fn run_policy_fixture_child(marker: &str) {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        let home = root.path().join("codex-home");
        std::fs::create_dir(&bin).unwrap();
        std::fs::create_dir(&home).unwrap();
        crate::isolation::test_fixture::write_executable(&bin.join("codex"), POLICY_CLI);
        let output = crate::core_dump::command(std::env::current_exe().unwrap())
            .args(["--exact", "delivery::tests::secret_policy_preparation_runs_through_delivery_and_only_tui_writes_a_profile", "--nocapture"])
            .env(marker, "1").env("CODEX_HOME", home)
            .env("PATH", format!("{}:{}", bin.display(), std::env::var("PATH").unwrap_or_default()))
            .env("BRIDGE_MCP_TOKEN", "parent-mcp-authority")
            .env("BRIDGE_SECRET_TOKEN", "parent-secret-authority")
            .env("BRIDGE_SECRET_FUTURE", "parent-future-authority")
            .output().unwrap();
        assert!(
            output.status.success(),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn policy_delivery_fixture(
        provider: AgentProvider,
    ) -> (tempfile::TempDir, PathBuf, ReadyToSpawn) {
        let (root, repo) = crate::git_fixture::init_repo();
        let bridge = root.path().join("installed/build-bridge");
        std::fs::create_dir(bridge.parent().unwrap()).unwrap();
        crate::runtime_launcher::install_sibling(&bridge).unwrap();
        let is_codex = matches!(
            provider,
            AgentProvider::Codex | AgentProvider::CodexAppServer
        );
        let mut spec = HarnessSpec::new(if is_codex { "codex" } else { "fixture-harness" });
        spec.secret_profile_registry_root =
            Some(crate::harness::secret_profile::registry_root(root.path()));
        if provider == AgentProvider::CodexAppServer {
            spec = spec.arg("app-server");
        }
        let orchestrator = crate::orchestrator::Orchestrator::new(
            repo.clone(),
            root.path().join("worktrees"),
            crate::orchestrator::Agent::Warm(Box::new(spec)),
            crate::templates::Templates::default(),
            bridge.clone(),
        );
        let ready = AgentSpawnPlan {
            launch: orchestrator.agent_launch(),
            root: repo.clone(),
            cwd: repo.clone(),
            agent_id: "agent-fixture".into(),
            model_choice: ModelChoice {
                provider,
                ..ModelChoice::default()
            },
            recorded_resume_id: None,
            probes: probes(|_| false),
            session_token: "mcp-authority".into(),
            secret_launch: Some(crate::harness::SecretLaunchEnvironment::new(
                "/fixture.sock".into(),
                "dev".into(),
                "agent-fixture".into(),
                "owner-fixture".into(),
                "own-secret-authority".into(),
                bridge.to_str().unwrap().into(),
            )),
            mcp_surface: crate::mcp::McpSurface::Coding,
            cli_readings: crate::harness::installed::readings().clone(),
        }
        .probe_and_scaffold()
        .unwrap();
        (root, repo, ready)
    }

    fn assert_policy_delivery(
        provider: AgentProvider,
        home: &Path,
        repo: &Path,
        ready: ReadyToSpawn,
    ) {
        assert!(!format!("{:?}", ready.spec).contains("own-secret-authority"));
        assert!(!ready
            .spec
            .args
            .iter()
            .any(|arg| arg.contains("own-secret-authority")));
        let selected = ready
            .spec
            .args
            .windows(2)
            .find(|args| args[0] == "--profile");
        if provider == AgentProvider::Codex {
            let path = home.join(format!("{}.config.toml", selected.unwrap()[1]));
            assert!(!path.starts_with(repo));
            let parsed: toml::Value =
                toml::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            assert_eq!(
                parsed["shell_environment_policy"]["inherit"].as_str(),
                Some("core")
            );
            assert_eq!(
                parsed["shell_environment_policy"]["set"]["MY.APP-FLAG"].as_str(),
                Some("user-setting")
            );
            drop(ready);
            assert!(!path.exists());
        } else {
            assert!(selected.is_none(), "{provider:?}");
            if provider == AgentProvider::CodexAppServer {
                let config =
                    crate::harness::secret_launch::codex_thread_config(&ready.spec, None).unwrap();
                assert_eq!(config["shell_environment_policy"]["inherit"], "core");
                assert_eq!(
                    config["shell_environment_policy"]["set"]["MY.APP-FLAG"],
                    "user-setting"
                );
            }
        }
    }

    fn probes(holds: impl Fn(&str) -> bool + Send + Sync + 'static) -> SessionProbes {
        SessionProbes {
            resume_id: Arc::new(move |_, _, id: &str| holds(id)),
            locator: Arc::new(|_, _| None),
        }
    }

    #[test]
    fn a_recorded_name_the_provider_still_holds_is_resumed_exactly() {
        let pickup = probes(|id| id == "sess-live").pickup(
            Path::new("/tmp"),
            AgentProvider::default(),
            Some("sess-live".into()),
        );
        assert_eq!(pickup.resume_session_id.as_deref(), Some("sess-live"));
        assert!(
            !pickup.continue_session,
            "an exact resume never also guesses at the newest transcript"
        );
        assert!(!pickup.recorded_name_is_gone);
    }

    #[test]
    fn a_recorded_name_the_provider_has_lost_starts_fresh_and_says_so() {
        let pickup = probes(|_| false).pickup(
            Path::new("/tmp"),
            AgentProvider::default(),
            Some("sess-gone".into()),
        );
        assert_eq!(pickup.resume_session_id, None);
        assert!(
            !pickup.continue_session,
            "a dead name is not an invitation to pick up somebody else's conversation"
        );
        assert!(
            pickup.recorded_name_is_gone,
            "the apply phase has to forget it"
        );
    }

    #[test]
    fn history_without_exact_lineage_starts_fresh_for_canonical_catch_up() {
        let pickup = probes(|_| true).pickup(Path::new("/tmp"), AgentProvider::default(), None);
        assert!(
            !pickup.continue_session,
            "shared history must never activate a cwd-most-recent resume"
        );
        assert!(!pickup.recorded_name_is_gone);
    }

    #[test]
    fn a_brand_new_agent_opens_fresh_however_much_the_checkout_holds() {
        let pickup = probes(|_| true).pickup(Path::new("/tmp"), AgentProvider::default(), None);
        assert!(
            !pickup.continue_session,
            "the checkout's old conversation belongs to whoever had it"
        );
    }

    /// A project agent moved into its project's base does not resume the
    /// conversation it had in Build's scratch directory: claude filed that
    /// under the scratch directory's name, and only what the provider holds
    /// where the child stands is picked up. The name is forgotten, and the
    /// child starts fresh for the canonical catch-up.
    #[test]
    fn a_name_filed_only_where_the_child_no_longer_stands_starts_it_fresh() {
        let filed_under_scratch = SessionProbes {
            resume_id: Arc::new(move |dir: &Path, _, id: &str| {
                dir == Path::new("/state/project-scratch/build-0123") && id == "sess-old"
            }),
            locator: Arc::new(|_, _| None),
        };

        let moved = filed_under_scratch.pickup(
            Path::new("/code/build"),
            AgentProvider::default(),
            Some("sess-old".into()),
        );
        assert_eq!(moved.resume_session_id, None);
        assert!(!moved.continue_session);
        assert!(moved.recorded_name_is_gone);

        let stayed = filed_under_scratch.pickup(
            Path::new("/state/project-scratch/build-0123"),
            AgentProvider::default(),
            Some("sess-old".into()),
        );
        assert_eq!(stayed.resume_session_id.as_deref(), Some("sess-old"));
    }
}
