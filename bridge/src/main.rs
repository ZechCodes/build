//! `build-bridge` — the device daemon entry point.
//!
//! `build-bridge serve` connects to the relay and serves the orchestrator-backed
//! application RPC over the E2EE channel. Configuration is by environment:
//!
//! Defaults are production: a fresh install needs NO environment — it pairs
//! against getbuild.ing and keeps state under `~/.build`.
//! `BRIDGE_CHANNEL=dev` selects dev hosts, `~/.local/state/build-dev`, a separate
//! service identity, and disables self-update. Individual overrides still win.
//!
//! - `BRIDGE_RELAY_URL`   relay base URL (default `wss://relay.getbuild.ing`;
//!   TLS is rustls with bundled webpki roots)
//! - `BRIDGE_REPO`        optional default git repo to register as project one;
//!   unset means projects come from the UI (clone/add) + persisted config
//! - `BRIDGE_PROJECTS`    extra repos, comma-separated `path` or `path=branch`
//! - `BRIDGE_WORKTREES`   where task worktrees are created (default `~/.build/worktrees`)
//! - `BRIDGE_BASE_BRANCH` base branch (default `main`)
//! - `BRIDGE_PROJECTS_DIR` where cloned repos land (default `~/.build/projects`)
//! - `BRIDGE_CONFIG`      projects/settings persistence (default `~/.build/config.json`)
//! - `BRIDGE_TASKS_DIR`   state dir: `build.db` plus canonical plan docs (default `~/.build/tasks`)
//! - `BRIDGE_DEVICE_ID`   device id presented to the relay (default `bridge-dev`)
//! - `BRIDGE_QA_AGENT`    `1` to run the deterministic scripted agent (no LLM)
//! - `BRIDGE_IDLE_SECONDS` PTY-quiet threshold before a working task without a
//!   `done` is demoted to `idle_unreported` (default 300)
//! - `BRIDGE_IDENTITY_FILE` durable identity path (default `~/.build/identity.json`)
//! - `BRIDGE_API_URL`     the api (skriftapp) base URL for pairing and for the
//!   signed web-push notifies fired when a task needs the human, their
//!   content sealed so the api sees only ids and ciphertext
//!   (default `https://getbuild.ing`)
//! - `BRIDGE_WEB_URL`     the web app base URL printed in the approve link (default = api url)
//! - `BRIDGE_DEVICE_NAME` device name shown during pairing (default: hostname)
//! - `BRIDGE_PAIRING_CODE` dev/compose only: pair with this fixed code instead of
//!   a random one, so a scripted approver can complete the flow
//! - `BRIDGE_ICE_POLICY` `all` (default) or `direct-only`: `direct-only` strips
//!   the browser's TURN servers and refuses relay candidates, for a bridge on
//!   the same LAN or Tailnet as the browser
//! - `BRIDGE_ICE_RELAY_MIN_WAIT_MS` how long a TURN pair waits before it may be
//!   accepted, so a slower direct pair can win (default 1500; `0` for no wait)
//! - `BRIDGE_ICE_INTERFACES` comma-separated interfaces to gather host
//!   candidates on, e.g. `tailscale0,eth0` (unset: every non-loopback one)
//!
//! `build-bridge pair` runs the pairing flow on its own — register, print the
//! pairing code, wait for the human to approve it in the web app, persist — then
//! asks the api which account owns the device and prints it. It is what an
//! installer runs before it installs the service, and it ends on the same gate
//! `install-service` starts with, so the two cannot disagree. A device seeded
//! with keys in the environment has no account to name: `pair` says so and
//! stops.
//!
//! `build-bridge install-service` installs the platform's own "keep this
//! running" unit: on macOS a launchd LaunchAgent, on Linux a systemd `--user`
//! unit. Either way it keeps `serve` running across crashes and logins, and it
//! is gated on pairing: the api must confirm this device is approved and owned
//! by an account before anything is written. `uninstall-service` removes it.

#[cfg(all(target_os = "linux", target_env = "gnu", feature = "testing"))]
mod arena_probe;
mod daemon_secrets;
mod state_instance_lock;

use std::sync::Arc;
use std::time::Duration;

use build_bridge::app::{AppMutex, AppState};
use build_bridge::carrier::FrameIntake;
use build_bridge::config::{self, BridgeConfig};
use build_bridge::device_authority::DeviceAuthority;
use build_bridge::execution::ExecutionService;
use build_bridge::harness::{run_pi_rpc_command, HarnessContext};
use build_bridge::http::hosted::{self, LocalTransport};
use build_bridge::http::settings::{HttpSettings, OriginMode};
use build_bridge::liveness::DedicatedRuntime;
use build_bridge::notify::Notifier;
use build_bridge::presence::PresenceReporter;
use build_bridge::priority::ChildPlacement;
use build_bridge::reachability::Reachability;
use build_bridge::relay::{self, DeviceIdentity};
use build_bridge::resume::{promote_live_roster, LiveRoster, ResumeRoster};
use build_bridge::rtc::{IcePolicy, WebrtcPeerFactory};
use build_bridge::service::ServiceManager;
use build_bridge::transport_ledger::{FanOutLedger, StderrLedger, SummaryLedger};
use build_bridge::transport_report::TransportReporter;
use build_bridge::update::{UpdateConfig, UpdateService};
use build_bridge::voice::VoiceService;
use build_bridge::{identity, pairing, service, transport};

fn main() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    cap_glibc_arenas();
    build_bridge::core_dump::protect_credentials().unwrap_or_else(|error| exit_startup(error));
    match std::env::args().nth(1).as_deref() {
        Some(build_bridge::harness::opencode::supervisor::COMMAND) => {
            if build_bridge::harness::opencode::supervisor::run().is_err() {
                std::process::exit(1);
            }
        }
        Some(command) if command != "serve" => match run_pi_rpc_command(command) {
            Some(Ok(())) => (),
            Some(Err(_)) => std::process::exit(1),
            None => run_main_runtime(dispatch(command)),
        },
        _ => {
            let config = bridge_config();
            // Take ownership before recovery can relaunch a helper that
            // changes state. A lock error defers recovery until startup can
            // establish that no other bridge is serving that state.
            let (_state_locks, tasks_dir, channel_root) =
                state_instance_lock::acquire(&config).unwrap_or_else(|error| exit_startup(error));
            run_main_runtime(serve(config, tasks_dir, &channel_root));
        }
    }
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn cap_glibc_arenas() {
    // glibc has already processed these settings from the launch environment.
    let has_tunable = std::env::var_os("GLIBC_TUNABLES").is_some_and(|tunables| {
        tunables
            .as_encoded_bytes()
            .split(|&byte| byte == b':')
            .any(|entry| entry.starts_with(b"glibc.malloc.arena_max="))
    });
    if std::env::var_os("MALLOC_ARENA_MAX").is_some() || has_tunable {
        return;
    }

    // SAFETY: _SC_NPROCESSORS_ONLN is a valid sysconf name. It uses the
    // same online CPU count as glibc's allocator.
    let online_cpus = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) };
    let Some(limit) = glibc_arena_cap(online_cpus, std::mem::size_of::<libc::c_long>()) else {
        return;
    };
    // SAFETY: M_ARENA_MAX accepts an integer arena limit. This runs before
    // any bridge thread can allocate from a thread arena.
    unsafe { libc::mallopt(libc::M_ARENA_MAX, limit) };
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn glibc_arena_cap(online_cpus: libc::c_long, long_bytes: usize) -> Option<libc::c_int> {
    const MAX_ARENAS: u8 = 32;
    // glibc uses two arenas per online CPU with a 32-bit C long, and eight otherwise.
    let arenas_per_cpu = if long_bytes == 4 { 2 } else { 8 };
    (online_cpus > libc::c_long::from(MAX_ARENAS) / arenas_per_cpu)
        .then_some(libc::c_int::from(MAX_ARENAS))
}

#[cfg(all(test, target_os = "linux", target_env = "gnu"))]
#[test]
fn glibc_arena_cap_only_lowers_the_default() {
    for online_cpus in [1, 2, 3, 4, 0, -1] {
        assert_eq!(glibc_arena_cap(online_cpus, 8), None);
    }
    assert_eq!(glibc_arena_cap(5, 8), Some(32));
    assert_eq!(glibc_arena_cap(15, 4), None);
    assert_eq!(glibc_arena_cap(16, 4), None);
    assert_eq!(glibc_arena_cap(17, 4), Some(32));
}

fn run_main_runtime(work: impl std::future::Future<Output = ()>) {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("create main runtime");
    runtime.block_on(work);
    // Started blocking closures cannot be aborted. The roster and children
    // have already been handled; don't wait for those closures until SIGKILL.
    runtime.shutdown_timeout(std::time::Duration::from_secs(1));
}

async fn dispatch(command: &str) {
    #[cfg(all(target_os = "linux", target_env = "gnu", feature = "testing"))]
    if command == "__test-allocator-arenas" {
        arena_probe::print_malloc_info();
        return;
    }
    if command == "--vault-format" {
        println!(
            "build-bridge vault-format {}",
            build_bridge::secrets::vault::format_floor::SUPPORTED_FORMAT
        );
        return;
    }
    if command == "install-runtime-launcher" {
        let result = std::env::current_exe()
            .and_then(|binary| build_bridge::runtime_launcher::install_sibling(&binary));
        if result.is_err() {
            eprintln!("runtime launcher installation failed");
            std::process::exit(1);
        }
        return;
    }
    // Runtime retrieval must never resolve daemon configuration or open state.
    if command == "secrets" {
        let args: Result<Vec<_>, _> = std::env::args_os()
            .skip(2)
            .map(|arg| arg.into_string())
            .collect();
        let Ok(args) = args else {
            eprintln!("secret_invalid");
            std::process::exit(1);
        };
        std::process::exit(build_bridge::secret_cli::run(&args).await);
    }
    // Page templates, previews and the skill: files only, no bridge state.
    if command == "pages" {
        let args: Vec<_> = std::env::args().skip(2).collect();
        match build_bridge::page_kit::run(&args) {
            Ok(said) => print!("{said}"),
            Err(refused) => {
                eprintln!("{refused}");
                std::process::exit(2);
            }
        }
        return;
    }
    if command == build_bridge::harness::opencode::supervisor::MCP_COMMAND
        && build_bridge::harness::opencode::supervisor::bind_mcp_lifetime().is_err()
    {
        std::process::exit(1);
    }
    // Every dev command, including MCP, validates paths before accessing state.
    let dev_config = match config::Channel::resolve(std::env::var("BRIDGE_CHANNEL").ok().as_deref())
    {
        Ok(config::Channel::Dev) => Some(bridge_config()),
        Ok(config::Channel::Prod) => None,
        Err(error) => exit_startup(error),
    };
    match command {
        "mcp" => mcp_stdio(dev_config.as_ref()),
        build_bridge::harness::opencode::supervisor::MCP_COMMAND => mcp_stdio(dev_config.as_ref()),
        "provision" => provision(),
        "pair" => pair().await,
        "backup" => backup(),
        "install-service" => install_service().await,
        "uninstall-service" => uninstall_service(),
        "update-helper" => update_helper(),
        // One repository's Git state for the workspace reclaim service, read
        // in a process of its own so the service can kill it at its budget.
        "measure-git" => println!("{}", build_bridge::reclaim::git_reading_line()),
        "--version" | "-V" => {
            println!("build-bridge {}", env!("CARGO_PKG_VERSION"));
        }
        other => {
            eprintln!(
                "unknown command: {other}\nusage: build-bridge [serve|pair [--retire]|backup <path>|provision|install-service [--skip-linger]|uninstall-service|update-helper <job-path>|--version]"
            );
            std::process::exit(2);
        }
    }
}

/// Run independently of the daemon while its executable is replaced and
/// restarted. The job file is written by the update backend before spawning.
fn update_helper() {
    if bridge_config().channel == config::Channel::Dev {
        exit_startup("self-update is disabled for BRIDGE_CHANNEL=dev".into());
    }
    let Some(job_path) = std::env::args().nth(2) else {
        eprintln!("usage: build-bridge update-helper <job-path>");
        std::process::exit(2);
    };
    if let Err(error) = build_bridge::update::installer::run_helper(std::path::Path::new(&job_path))
    {
        eprintln!("update helper: {error}");
        std::process::exit(1);
    }
}

/// Copy the state database to a file, consistently, while the daemon runs.
///
/// The state dir holds a live database and its write-ahead log, which a
/// file-at-a-time backup tool cannot copy coherently — the JSON records it
/// replaced could each be copied on their own, and this cannot. This is the
/// supported way to take one.
fn backup() {
    let Some(destination) = std::env::args().nth(2) else {
        eprintln!("usage: build-bridge backup <path>");
        std::process::exit(2);
    };
    let tasks_dir = bridge_config().tasks_dir;
    match build_bridge::store::Store::backup_existing(
        &tasks_dir,
        std::path::Path::new(&destination),
    ) {
        Ok(()) => println!("wrote {destination}"),
        Err(error) => {
            eprintln!("backup failed: {error}");
            std::process::exit(1);
        }
    }
}

/// Generate a device identity bundle as JSON: a UUID device id, the Ed25519
/// identity key, and the X25519 transport key. The deploy scripts feed the
/// padded public key into the relay DB (its base64 decoder requires padding) and
/// the private keys into the bridge.
fn provision() {
    use base64::Engine;
    let pad = |unpadded: &str| {
        let bytes = base64::engine::general_purpose::STANDARD_NO_PAD
            .decode(unpadded)
            .expect("valid base64");
        base64::engine::general_purpose::STANDARD.encode(bytes)
    };
    let device_id = uuid::Uuid::new_v4().to_string();
    let identity = transport::generate_identity_keypair();
    let tp = transport::generate_transport_keypair();
    let bundle = serde_json::json!({
        "device_id": device_id,
        "ed25519_priv_b64": identity.private_key_b64,
        "ed25519_pub_b64_padded": pad(&identity.public_key_b64),
        "x25519_priv_b64": tp.private_key_b64,
        "x25519_pub_b64": tp.public_key_b64,
        "x25519_pub_b64_padded": pad(&tp.public_key_b64),
    });
    println!("{}", serde_json::to_string_pretty(&bundle).unwrap());
}

async fn serve(config: BridgeConfig, tasks_dir: std::path::PathBuf, channel_root: &std::fs::File) {
    // Capture this daemon's image before recovery, pairing or a queued update.
    // Each new process (including a candidate or rollback) starts afresh.
    let startup_digest = build_bridge::update::provenance::startup_digest(config.channel);
    build_bridge::core_dump::report_fork_timing();
    // Before anything opens TLS: pairing (https), the relay socket (wss) and
    // the peer transport (DTLS) all run on the one provider this installs.
    relay::install_crypto_provider();
    adopt_login_path();
    place_children();
    // On the PATH just adopted, so the first catalog a client asks for is
    // what this machine's CLIs run. In the background; nothing waits on it.
    build_bridge::harness::installed::warm();
    // A power loss can remove the helper's transient service while leaving a
    // candidate that fails before full app construction. Relaunch recovery as
    // early as possible so that candidate cannot strand its prior binary.
    if config.channel == config::Channel::Prod {
        if let Err(error) = build_bridge::update::installer::ensure_recovery(&config.home) {
            eprintln!("bridge update recovery: {error}");
        }
    }
    let runtime = match resolve_runtime_paths(config, tasks_dir) {
        Ok(runtime) => runtime,
        Err(error) => exit_startup(error),
    };
    // Sweeps from here on whether or not a client connects, restored from
    // what the last daemon saw (stale until seen again).
    build_bridge::harness::inventory::start(runtime.tasks_dir.join("harness-inventory.json"));
    // How the identity came to be paired is `pair`'s business to report; serve
    // only needs the keys.
    let loaded = match load_device_identity(&runtime.config, channel_root).await {
        Ok(loaded) => loaded,
        Err(error) => exit_startup(error),
    };
    let app = match construct_app(&runtime, &loaded.identity)
        .and_then(|app| configure_updates(app, &runtime, startup_digest))
    {
        Ok(app) => app,
        Err(error) => exit_startup(error),
    };
    let name = loaded
        .stored
        .as_ref()
        .map(|stored| stored.name.clone())
        .unwrap_or_else(identity::default_device_name);
    run_daemon(runtime, loaded, app.with_device_name(name)).await;
}

fn configure_updates(
    app: AppState,
    runtime: &RuntimePaths,
    startup_digest: Option<String>,
) -> Result<AppState, String> {
    if runtime.config.channel == config::Channel::Dev {
        return Ok(app.with_update_service(Arc::new(UpdateService::disabled(
            env!("CARGO_PKG_VERSION").to_string(),
            format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        ))));
    }
    let home = runtime.config.home.clone();
    let running_binary = std::env::current_exe()
        .map_err(|error| format!("cannot locate running bridge: {error}"))?;
    let managed_binary = build_bridge::update::provenance::managed_binary(&home, &running_binary);
    let platform_key = build_bridge::update::release::platform_key();
    let development_build = managed_binary.is_err() || platform_key.is_err();
    // A development build the service runs may be replaced by a release, but
    // only on an install request that confirms it.
    let replaceable_development_build = managed_binary.is_err()
        && platform_key.is_ok()
        && build_bridge::update::provenance::replaceable_development_binary(&home, &running_binary)
            .is_ok();
    if let Err(reason) = &managed_binary {
        let mode = if replaceable_development_build {
            "checks on request; a confirmed install replaces it with a release"
        } else {
            "read only"
        };
        eprintln!("bridge updates: {mode} ({reason})");
    }
    if let Err(reason) = &platform_key {
        eprintln!("bridge updates: read only ({reason})");
    }
    let platform = platform_key
        .map(str::to_string)
        .unwrap_or_else(|_| format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH));
    let config = UpdateConfig {
        status_path: runtime.tasks_dir.join("bridge-update-status.json"),
        result_path: build_bridge::update::installer::result_path(&home),
        running_version: env!("CARGO_PKG_VERSION").to_string(),
        platform,
        development_build,
        replaceable_development_build,
        // Only a development build walks its ancestors for a cargo tag.
        running_from_cargo_target: development_build
            && build_bridge::update::provenance::in_cargo_target_dir(
                &std::fs::canonicalize(&running_binary).unwrap_or_else(|_| running_binary.clone()),
            ),
        check_interval: Duration::from_secs(24 * 60 * 60),
    };
    let backend = build_bridge::update::release::ProductionBackend::new(
        home,
        runtime.update_task_store().to_path_buf(),
        managed_binary.unwrap_or(running_binary),
        startup_digest,
        replaceable_development_build,
    );
    let service = UpdateService::new(config, Arc::new(backend))
        .map_err(|error| format!("cannot load bridge update state: {error}"))?;
    Ok(app.with_update_service(Arc::new(service)))
}

/// Decide where this daemon's children run (`crate::priority`): in transient
/// scopes of their own where the user's systemd answers, niced everywhere. Said
/// once at start, because it is the fact that explains every later `top`.
fn place_children() {
    let (placement, reason) = ChildPlacement::resolve(|key| std::env::var(key).ok());
    let scoped = placement.is_scoped();
    placement.install();
    if !scoped {
        eprintln!(
            "children: no scope ({reason}); agents nice +{}, terminals nice +{}, all at their gate",
            build_bridge::priority::CHILD_NICE,
            build_bridge::priority::TERMINAL_NICE_WITHOUT_SCOPE
        );
        return;
    }
    match build_bridge::priority::apply_slice_properties_for_this_boot(|key| {
        std::env::var(key).ok()
    }) {
        Ok(applied) => eprintln!(
            "children: {reason}, nice {}; {applied} (this boot)",
            build_bridge::priority::CHILD_NICE
        ),
        Err(error) => eprintln!(
            "children: {reason}, nice {}; slice properties not applied: {error}",
            build_bridge::priority::CHILD_NICE
        ),
    }
}

fn adopt_login_path() {
    if std::env::var("BRIDGE_PATH_FROM_SHELL").as_deref() != Ok("0") {
        let shell = build_bridge::app::resolve_term_shell();
        match build_bridge::app::capture_login_path(&shell, Duration::from_secs(5)) {
            Some(path) => {
                std::env::set_var("PATH", &path);
                eprintln!("PATH adopted from login shell ({shell})");
            }
            None => eprintln!(
                "no usable PATH from login shell ({shell}); keeping inherited PATH {:?}",
                std::env::var("PATH").unwrap_or_default()
            ),
        }
    }
}

struct RuntimePaths {
    config: BridgeConfig,
    /// How this bridge's ICE agent reaches a browser (`BRIDGE_ICE_*`).
    /// Resolved at startup so a mistyped value stops the daemon here rather
    /// than at the first offer.
    ice_policy: IcePolicy,
    device_url: String,
    worktrees: String,
    tasks_dir: std::path::PathBuf,
    config_path: std::path::PathBuf,
    harness_context: HarnessContext,
    mcp_socket: String,
    qa_agent: bool,
}

impl RuntimePaths {
    /// Keep the configured path so the installer can detect a symlink at its leaf.
    fn update_task_store(&self) -> &std::path::Path {
        &self.config.tasks_dir
    }
}

fn resolve_runtime_paths(
    config: BridgeConfig,
    tasks_dir: std::path::PathBuf,
) -> Result<RuntimePaths, String> {
    // Placeholders and completed checkouts must hash the same canonical root.
    std::fs::create_dir_all(&config.worktrees).map_err(|error| {
        format!(
            "cannot create worktrees root {}: {error}",
            config.worktrees.display()
        )
    })?;
    let worktrees = std::fs::canonicalize(&config.worktrees)
        .map_err(|error| {
            format!(
                "cannot resolve worktrees root {}: {error}",
                config.worktrees.display()
            )
        })?
        .to_string_lossy()
        .into_owned();
    let device_url = format!("{}/ws/device", config.relay_url.trim_end_matches('/'));
    let qa_agent = matches!(
        std::env::var("BRIDGE_QA_AGENT").as_deref(),
        Ok("1") | Ok("true")
    );
    let state_root = config.task_state_root();
    let harness_context = HarnessContext::resolved_for_channel(
        config.mcp_socket.clone(),
        state_root.into(),
        config.channel,
    )
    .map_err(|error| format!("cannot resolve harness runtime: {error}"))?;
    let ice_policy = IcePolicy::resolve(|key| std::env::var(key).ok())?;
    Ok(RuntimePaths {
        ice_policy,
        device_url,
        worktrees,
        config_path: config.config_path.clone(),
        mcp_socket: config.mcp_socket.to_string_lossy().into_owned(),
        config,
        tasks_dir,
        harness_context,
        qa_agent,
    })
}

/// What `load_device_identity` had to do to produce the identity it returns.
/// It is the one place that reads the stored identity, so it is the one place
/// that knows; callers report it instead of loading the file again to guess.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PairingOutcome {
    /// The keys came from the environment (a provisioned/seeded device). Nothing
    /// was paired: that identity is treated as approved by construction.
    Provisioned,
    /// The stored identity was already approved, so `ensure_paired` returned it
    /// untouched.
    AlreadyApproved,
    /// A human approved this device during this run.
    JustApproved,
}

impl PairingOutcome {
    /// The outcome for a stored identity, read from the same `approved` flag
    /// `pairing::ensure_paired` decides on.
    fn for_stored(approved: bool) -> Self {
        if approved {
            Self::AlreadyApproved
        } else {
            Self::JustApproved
        }
    }

    /// The line `pair` ends on once the gate names the owning account.
    fn paired_to(self, owner: &str) -> String {
        match self {
            Self::AlreadyApproved => format!("already paired to account {owner}"),
            Self::Provisioned | Self::JustApproved => format!("paired to account {owner}"),
        }
    }
}

/// What `load_device_identity` produced: the keys the daemon runs on, and how
/// they came to be paired. `outcome` is decided from the single load the
/// function already performs, so `pair` can report it without re-reading the
/// identity file behind that function's back.
struct LoadedIdentity {
    identity: DeviceIdentity,
    transport: transport::KeyPairB64,
    stored: Option<identity::StoredIdentity>,
    outcome: PairingOutcome,
}

/// The device's identity and its transport keypair. A provisioned identity in
/// the environment (matches the relay DB seed) is a prod/seed override that is
/// treated as already approved and skips pairing. Otherwise the bridge
/// loads-or-generates a durable identity and pairs it to a user account:
/// register as pending, print the pairing code + fingerprint, wait for the
/// human to approve in the web app, then connect.
///
/// The transport keypair travels beside the identity, not inside it: its one
/// owner is the intake that opens session keys with it (`carrier.rs`).
async fn load_device_identity(
    config: &BridgeConfig,
    channel_root: &std::fs::File,
) -> Result<LoadedIdentity, String> {
    match provisioned_identity(config.channel) {
        Some(provisioned) => Ok(provisioned),
        None => load_stored_identity(config, Some(channel_root)).await,
    }
}

/// The file-backed identity, minted on first use, paired before it returns.
async fn load_stored_identity(
    config: &BridgeConfig,
    channel_root: Option<&std::fs::File>,
) -> Result<LoadedIdentity, String> {
    let identity_path = &config.identity_file;
    let identity_file = identity::IdentityFile::for_bridge(config, channel_root);
    let stored = identity_file
        .load_or_generate(&identity::default_device_name())
        .map_err(|error| {
            format!("could not load or create identity at {identity_path:?}: {error}")
        })?;
    let outcome = PairingOutcome::for_stored(stored.approved);
    let pairing_code_override = std::env::var("BRIDGE_PAIRING_CODE").ok();
    let client = reqwest::Client::new();
    let approved = pairing::ensure_paired(
        &client,
        &config.api_url,
        &config.web_url,
        identity_file,
        stored,
        pairing::ApprovalPolls::AFTER_SHOWING_A_CODE,
        pairing_code_override.as_deref(),
    )
    .await
    .map_err(|error| format!("pairing failed: {error}"))?;
    Ok(LoadedIdentity {
        identity: identity::to_device_identity(&approved),
        transport: approved.transport.clone(),
        stored: Some(approved),
        outcome,
    })
}

/// The identity seeded into the environment, if all three keys are there.
fn provisioned_identity(channel: config::Channel) -> Option<LoadedIdentity> {
    provisioned_identity_from(channel, |key| std::env::var(key).ok())
}

fn provisioned_identity_from(
    channel: config::Channel,
    lookup: impl Fn(&str) -> Option<String>,
) -> Option<LoadedIdentity> {
    if channel == config::Channel::Dev {
        return None;
    }
    let id_priv = lookup("BRIDGE_IDENTITY_PRIV")?;
    let tp_priv = lookup("BRIDGE_TRANSPORT_PRIV")?;
    let tp_pub = lookup("BRIDGE_TRANSPORT_PUB")?;
    Some(LoadedIdentity {
        identity: DeviceIdentity {
            device_id: lookup("BRIDGE_DEVICE_ID").unwrap_or_else(|| "bridge-dev".into()),
            identity_private_key_b64: id_priv,
        },
        transport: transport::KeyPairB64 {
            public_key_b64: tp_pub,
            private_key_b64: tp_priv,
        },
        stored: None,
        outcome: PairingOutcome::Provisioned,
    })
}

fn construct_app(runtime: &RuntimePaths, identity: &DeviceIdentity) -> Result<AppState, String> {
    let config = &runtime.config;
    let app = match &config.repo {
        Some(repo) => AppState::new_configured(
            repo,
            &runtime.worktrees,
            &config.base_branch,
            runtime.qa_agent,
            runtime.harness_context.clone(),
        ),
        None => AppState::new_unrooted_configured(
            &runtime.worktrees,
            &config.base_branch,
            runtime.qa_agent,
            runtime.harness_context.clone(),
        ),
    }
    .with_notifier(Notifier::new(
        &config.api_url,
        &identity.device_id,
        &identity.identity_private_key_b64,
    ));
    let app = register_environment_projects(app, config);
    let app = app
        .with_projects_dir_default(config.projects_dir.clone())
        .with_config(&runtime.config_path)
        .map_err(|error| format!("cannot load config: {error}"))?
        .with_device_metric_history();
    app.with_resolved_task_store(&runtime.tasks_dir, &config.tasks_dir)
        .map_err(|error| task_store_startup_error(&runtime.tasks_dir, &error))?
        .with_secret_vault(&config.state_root, &identity.device_id)
        .map_err(|error| format!("cannot open device secret vault: {error}"))
        .map(|app| {
            app.with_rift_installer(&config.home, &identity.device_id)
                .with_transcription(&config.state_root)
        })
}

fn register_environment_projects(mut app: AppState, config: &BridgeConfig) -> AppState {
    for (path, branch) in &config.environment_projects {
        let id = app.add_project(path.clone(), branch.clone());
        println!("  + project {id}: {} (base {branch})", path.display());
    }
    app
}

fn task_store_startup_error(tasks_dir: &std::path::Path, error: &str) -> String {
    format!(
        "cannot start because the task store did not open\n  {error}\n  state lives in {} \n  check that no second bridge is running and the directory is readable and writable",
        tasks_dir.display()
    )
}

type HttpService = (
    tokio::sync::watch::Sender<bool>,
    tokio::task::JoinHandle<Result<(), String>>,
);

async fn observe_http_service(
    service: &mut Option<HttpService>,
) -> Option<Result<Result<(), String>, tokio::task::JoinError>> {
    match service.as_mut() {
        Some((_, task)) => Some(task.await),
        None => std::future::pending().await,
    }
}

/// Start with the current registry, including when neither config exists.
fn voice_service(config: &BridgeConfig) -> Arc<VoiceService> {
    Arc::new(VoiceService::load(&config.state_root))
}

fn start_http_service(
    runtime: &RuntimePaths,
    stored: Option<&identity::StoredIdentity>,
    execution: Arc<ExecutionService>,
    liveness: &DedicatedRuntime,
    transport: LocalTransport,
    reachable: Reachability,
    voice: Option<Arc<VoiceService>>,
) -> Option<HttpService> {
    let mode = OriginMode::resolve(|name| std::env::var_os(name).is_some());
    let settings = personal_http_settings(mode);
    let Some(stored) = stored.cloned() else {
        if settings.is_some() {
            exit_startup(
                "HTTP requires the file-backed paired identity; provisioned relay-only keys are insufficient".into(),
            );
        }
        return None;
    };
    let state_path = runtime.tasks_dir.join("http-endpoint.json");
    let issuer = &runtime.config.api_url;
    transport.begin_rtc_policy_check();
    transport.restore_hosted_history(&state_path, mode, &stored, issuer);
    transport.log_initial_check();
    let services = hosted::Services {
        voice,
        identity: stored,
        issuer: issuer.clone(),
        web_origin: runtime.config.web_url.clone(),
        state_path,
        state_root: runtime.config.state_root.clone(),
        execution,
        transport,
        hosted_reachability: reachable.via_hosted(),
        executable: std::env::var_os("BRIDGE_CLOUDFLARED_EXECUTABLE").map(Into::into),
    };

    let (stop, stopped) = tokio::sync::watch::channel(false);
    let task = liveness.spawn(run_http_services(services, mode, settings, stopped));
    Some((stop, task))
}

fn personal_http_settings(mode: OriginMode) -> Option<HttpSettings> {
    if mode != OriginMode::Personal {
        if std::env::vars_os().any(|(name, _)| name.as_encoded_bytes().starts_with(b"BRIDGE_HTTP_"))
        {
            eprintln!("Ignoring personal HTTP settings because BRIDGE_HTTP_ORIGIN is unset. Hosted setup follows account policy.");
        }
        return None;
    }
    match HttpSettings::resolve(|name| std::env::var(name).ok()) {
        Ok(settings) => settings,
        Err(error) => {
            eprintln!("HTTP is off: invalid personal HTTP configuration: {error}");
            None
        }
    }
}

async fn run_http_services(
    services: hosted::Services,
    mode: OriginMode,
    settings: Option<HttpSettings>,
    stopped: tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    let (ready, readiness) = tokio::sync::watch::channel(false);
    let personal = async {
        if mode == OriginMode::Personal {
            let result = build_bridge::http::supervisor::run_with_ready(
                settings,
                services.identity.clone(),
                services.issuer.clone(),
                services.web_origin.clone(),
                services.state_path.clone(),
                services.execution.clone(),
                build_bridge::http::supervisor::HttpSignals {
                    shutdown: stopped.clone(),
                    ready: Some(ready),
                    voice: services.voice.clone(),
                },
            )
            .await;
            if let Err(error) = result {
                eprintln!("HTTP is off: personal HTTP supervisor failed: {error}");
            }
        }
    };
    let ((), result) = tokio::join!(
        personal,
        services.clone().run(mode, readiness, stopped.clone())
    );
    result
}

async fn await_daemon_stop(
    signals: &mut ShutdownSignals,
    relay_socket: &mut tokio::task::JoinHandle<()>,
    http_service: &mut Option<HttpService>,
    transport: &LocalTransport,
) {
    loop {
        tokio::select! {
            // A shutdown signal takes precedence over any ready service task.
            biased;
            () = signals.recv() => return,
            _ = &mut *relay_socket => return,
            http = observe_http_service(http_service) => {
                http_service.take();
                transport.finish_initial_rtc_policy_check();
                match http {
                    Some(Ok(Ok(()))) => eprintln!("HTTP supervisor stopped unexpectedly; daemon continues"),
                    Some(Ok(Err(error))) => eprintln!("HTTP is off: supervisor failed: {error}; daemon continues"),
                    Some(Err(error)) => eprintln!("HTTP is off: supervisor ended: {error}; daemon continues"),
                    None => unreachable!(),
                }
            }
        }
    }
}

async fn stop_http_service(service: Option<HttpService>) {
    let Some((stop, mut task)) = service else {
        return;
    };
    let _ = stop.send(true);
    match tokio::time::timeout(Duration::from_secs(7), &mut task).await {
        Ok(Ok(Ok(()))) => {}
        Ok(Ok(Err(error))) => eprintln!("HTTP shutdown: {error}"),
        Ok(Err(error)) => eprintln!("HTTP supervisor ended: {error}"),
        Err(_) => {
            task.abort();
            eprintln!("HTTP shutdown exceeded its bound");
        }
    }
}

/// A live roster the last run left and no clean shutdown replaced is the
/// roster this boot resumes from; it is renamed into place before the new
/// run's live roster can overwrite it.
fn start_live_roster(tasks_dir: &std::path::Path) -> LiveRoster {
    if promote_live_roster(tasks_dir) {
        eprintln!(
            "resume: the last run ended without a clean shutdown; resuming from its live roster"
        );
    }
    LiveRoster::start(tasks_dir, env!("CARGO_PKG_VERSION"))
}

async fn run_daemon(runtime: RuntimePaths, loaded: LoadedIdentity, app: AppState) {
    let LoadedIdentity {
        identity,
        transport: transport_keypair,
        stored,
        ..
    } = loaded;
    let app = daemon_secrets::with_upload_opener(app, &transport_keypair.private_key_b64);
    let (app, device_webhooks) = app.with_device_webhooks(
        stored.as_ref(),
        &runtime.config.api_url,
        &runtime.config.state_root,
    );
    let repo_display = runtime
        .config
        .repo
        .clone()
        .unwrap_or_else(|| "<none>".to_string());
    println!(
        "bridge serve → {}  (repo={} worktrees={} base={} qa_agent={} mcp_socket={})",
        runtime.device_url,
        repo_display,
        runtime.worktrees,
        runtime.config.base_branch,
        runtime.qa_agent,
        runtime.mcp_socket
    );
    let live_roster = start_live_roster(&runtime.tasks_dir);
    // What the bridge pushes to its clients — the change bus's flush, every
    // terminal's paint — is serialized and encrypted per client, and runs on a
    // runtime of its own, apart from the one that answers their requests
    // (task #131).
    let push = DedicatedRuntime::push().unwrap_or_else(|error| exit_startup(error));
    let storage_maintenance = app.spawn_storage_maintenance();
    let secret_sweeper = app.spawn_secret_sweeper();
    let app = app
        .with_live_roster(live_roster.clone())
        .with_push_runtime(push.handle())
        .shared();
    // Built now, over the shared app; spawned only after probation below.
    let webhook_service = device_webhooks.and_then(|device| device.service(app.clone()));
    let handler = AppState::try_handler(app.clone())
        .unwrap_or_else(|error| exit_startup(format!("recover durable writes: {error}")));
    // Start all shared SQL workers before either relay or peer transport can
    // accept requests. Both read lanes reuse this handler's executor.
    handler
        .start_read_workers()
        .unwrap_or_else(|error| exit_startup(format!("cannot start SQL read workers: {error}")));
    // Every session's transport events go two places: this daemon's stderr —
    // the record of truth on the device — and, best effort, the api, which
    // keeps one row per session for the admin's transport page. Both are
    // content-free: a session id, a word, a candidate type.
    let ledger = FanOutLedger::new(vec![
        Arc::new(StderrLedger),
        SummaryLedger::new(),
        TransportReporter::start(
            &runtime.config.api_url,
            &identity.device_id,
            &identity.identity_private_key_b64,
        ),
    ]);
    // The API derives presence from signed beats on the liveness runtime.
    // Relay and hosted HTTPS publish their own reachability for browser access
    // and for the agent resume path.
    let reachable = Reachability::unreachable();
    spawn_update_heartbeat(&runtime.config, app.clone());
    // The service manager's stderr file, rotated rather than left to grow.
    build_bridge::logfile::spawn_rotation();
    // The runtime the relay socket, the presence beat and every peer's
    // channels run on: threads that never take the app lock, so a handler
    // holding it for a minute slows answers and severs nothing (task #128).
    let liveness = match DedicatedRuntime::liveness() {
        Ok(liveness) => liveness,
        Err(error) => exit_startup(error),
    };
    let local_transport = LocalTransport::new();
    // Created before both the heartbeat that learns of it and the peers it
    // ends, so neither can miss what the other says.
    let authority = DeviceAuthority::default();
    let _presence_beats = {
        let _on_liveness = liveness.handle().enter();
        PresenceReporter::start_with_transport(
            &runtime.config.api_url,
            &identity,
            &reachable,
            build_bridge::presence::HEARTBEAT_INTERVAL,
            Some(local_transport.clone()),
            &authority,
        )
    };
    // One intake for the life of the daemon: a session is minted once and
    // reachable from every carrier, so it outlives the relay socket it arrived
    // on. The peer's channels deliver through this same intake, so a session
    // reached over either wire is the one session.
    let intake = FrameIntake::with_ledger(handler, transport_keypair, ledger);
    let execution = intake.execution();
    let voice = voice_service(&runtime.config);
    let voice_registry = voice.clone();
    let _voice_reload = liveness.handle().spawn(async move {
        let period = Duration::from_secs(5);
        let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            voice_registry.refresh().await;
        }
    });
    let mut http_service = start_http_service(
        &runtime,
        stored.as_ref(),
        execution.clone(),
        &liveness,
        local_transport.clone(),
        reachable.clone(),
        Some(voice.clone()),
    );
    let reaper_execution = execution.clone();
    let _execution_reaper = liveness.handle().spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
        loop {
            tick.tick().await;
            reaper_execution.reap_expired();
        }
    });
    // The peer transport a browser upgrades to. It is built last because it is
    // built from the intake, which runs the app's own handler.
    app.lock().unwrap().set_authorized_peer_factory(
        WebrtcPeerFactory::with_voice(intake.clone(), runtime.ice_policy.clone(), Some(voice)),
        liveness.handle(),
        authority,
    );

    // While a candidate binary is on probation, its task-store copy may be
    // restored. Keep it off the relay until the helper commits: no browser or
    // agent can create work in state that might be discarded. The local health
    // beat still proves the daemon initialized and its app lock is responsive.
    wait_for_update_probation(&runtime.config).await;
    sweep_startup_secret_profiles(build_bridge::harness::secret_profile_registry_root(
        &runtime.harness_context.state_root,
    ))
    .await;
    clean_startup_upload_staging(runtime.harness_context.state_root.clone());
    // The relay socket redials on the liveness runtime while RTC is allowed. The main thread waits for the signal that ends the
    // daemon; the socket task is aborted then, which is the socket generation
    // ending the way every other end does (`relay::RelayConnection`'s drop).
    // Dialled before the services below are started, so the socket does not
    // wait on their start-up (reclaim and source sync each await theirs): a
    // device the human just approved should be reachable as soon as it can be
    // (#321). They start in the moments after, alongside it.
    let mut relay_socket = liveness.spawn(relay_forever(
        runtime.device_url.clone(),
        identity.clone(),
        intake.clone(),
        reachable.clone(),
        local_transport.rtc_permission(),
    ));
    // The webhook runner (#1520): recovers the calls the last process left
    // running, then dials its socket and works, whether or not any browser
    // can reach this device. Not before probation: a store that may still
    // be rolled back must not recover, acknowledge or run anything.
    let webhook_stop = webhook_service.map(|(serve, stop)| {
        tokio::spawn(serve);
        stop
    });
    AppState::spawn_done_socket(app.clone(), runtime.mcp_socket.clone());
    AppState::spawn_secret_release_socket(app.clone(), runtime.mcp_socket.clone());
    let idle_threshold = std::env::var("BRIDGE_IDLE_SECONDS")
        .ok()
        .and_then(|raw| raw.parse::<u64>().ok())
        .unwrap_or(300);
    AppState::connect_rift_install(&app);
    AppState::spawn_idle_monitor(
        app.clone(),
        Duration::from_secs(idle_threshold),
        Duration::from_secs(5),
    );
    AppState::spawn_terminal_reaper(app.clone(), Duration::from_secs(30));
    AppState::spawn_device_metrics_sampler(&app);
    let memory_log = AppState::spawn_memory_log(&app, &intake, runtime.config.channel);
    AppState::spawn_upload_reaper(app.clone(), Duration::from_secs(30));
    spawn_update_checks(&runtime.config, app.clone());
    // Measures every workspace and tells the project agent about quiet ones
    // (#135). It never removes a workspace; `workspace.reclaim` does. It drops
    // build output only when BRIDGE_WORKSPACE_PRUNE is on.
    let reclaim_stop = AppState::spawn_workspace_reclaim(
        app.clone(),
        build_bridge::reclaim::ReclaimPolicy::from_env(),
    )
    .await;
    // Keeps each source's base branch in step with its remote, fast-forward
    // only, for the sources that have it on (#267).
    let source_sync_stop =
        AppState::spawn_source_sync(app.clone(), build_bridge::app::SourceSyncPolicy::default())
            .await;

    // Publishes committed review branches even while no clients are connected.
    let review_sync = AppState::spawn_review_sync(app.clone()).await;
    let retention = AppState::spawn_retention(app.clone(), Duration::from_secs(3600)).await;
    let receiver_maintenance = AppState::spawn_receiver_maintenance(&app);

    // Walks a workspace's size on disk when the Workspaces tab asks (#273).
    AppState::spawn_workspace_sizes(app.clone());

    // Bring back whoever the last shutdown was holding. Wait for browser
    // reachability before resuming, because a resumed
    // agent starts talking immediately and the human has to be able to SEE it:
    // a bridge no browser can reach is one whose agents work in the dark.
    let (startup_resume, custody_ready) =
        spawn_resume_after_restart(app.clone(), runtime.tasks_dir.clone(), reachable.clone());
    let stall_service = AppState::spawn_task_stall_service(app.clone(), startup_resume).await;
    let custody = AppState::spawn_task_custody_service(app.clone(), custody_ready).await;
    let alerts = AppState::spawn_alert_service(app.clone()).await;

    let mut going_down = shutdown_signals();
    await_daemon_stop(
        &mut going_down,
        &mut relay_socket,
        &mut http_service,
        &local_transport,
    )
    .await;
    app.begin_shutdown();
    drop(memory_log);
    // First, and without the app lock: a webhook step still running claims,
    // runs and posts nothing more.
    webhook_stop
        .iter()
        .for_each(build_bridge::webhook_runner::ServiceStop::stop);
    stop_http_service(http_service.take()).await;
    // The one exit the daemon has, whichever way the loop ended: record who was
    // working before the harnesses go with the process. Rolling the binary
    // kills every session on the device at once, and nothing but this says so.
    // Cancellation is a held atomic handle: shutdown never waits on the app mutex.
    drop(review_sync);
    drop(stall_service);
    drop(custody);
    drop(alerts);
    drop(retention);
    drop(receiver_maintenance);
    daemon_secrets::stop_sweeper(secret_sweeper).await;
    reclaim_stop.store(true, std::sync::atomic::Ordering::Relaxed);
    source_sync_stop.store(true, std::sync::atomic::Ordering::Relaxed);
    // It writes from the live roster's newest lists and never waits on the app
    // mutex, so a handler holding that cannot keep it past `TimeoutStopSec`.
    build_bridge::app::shut_down_with_storage_maintenance(
        &live_roster,
        storage_maintenance,
        || {
            // Then the children: in scopes of their own they are no longer in
            // this unit's cgroup for systemd to end, so they are ended here (and
            // by the `BindsTo=` each scope carries, should this not run).
            if let Some(stopped) = build_bridge::priority::stop_children() {
                eprintln!("{stopped}");
            }
            // Then the transport: the socket task first, so the relay sees a
            // close rather than a silence, then the runtime it ran on — stopped,
            // not dropped, because this is a task of the main runtime
            // (`liveness.rs`).
            relay_socket.abort();
            liveness.stop();
            push.stop();
        },
    )
    .await;
}

/// Hold a relay socket open, and redial whenever it ends.
///
/// Reconnect on `relay::redial_backoff` (0.5 s → 30 s cap, each wait spread
/// half of itself either way by `relay::redial_wait`) so a relay outage
/// doesn't become a tight reconnect loop hammering the server. A connection that lasted
/// long enough to be "clean" resets the delay, so a brief blip still recovers
/// fast. The policy lives in `Backoff` so it is unit-tested, not inline-and-hoped.
async fn relay_forever(
    device_url: String,
    identity: DeviceIdentity,
    intake: Arc<FrameIntake>,
    reachable: Reachability,
    mut permission: tokio::sync::watch::Receiver<hosted::RtcPermission>,
) {
    let mut backoff = relay::redial_backoff();
    loop {
        let connection = async {
            let started = std::time::Instant::now();
            let outcome = relay::run(&device_url, &identity, intake.clone(), &reachable).await;
            (outcome, started.elapsed())
        };
        let Some((outcome, elapsed)) = hosted::allowed_rtc_dial(&mut permission, connection).await
        else {
            backoff.reset();
            continue;
        };
        backoff.note_session(elapsed);
        let wait = relay::redial_wait(&outcome, &mut backoff);
        relay::say_redial(&outcome, wait);
        tokio::time::sleep(wait).await;
    }
}

/// A receiver that fires once the operating system asks this daemon to stop.
///
/// SIGTERM is what `systemctl stop` sends and so what a roll sends; SIGINT is
/// what a terminal sends, and a developer's Ctrl-C should record a roster for
/// the same reason. A platform whose handlers cannot be installed gets a
/// receiver that never fires — the daemon behaves exactly as it did before any
/// of this, rather than refusing to start over a signal.
fn shutdown_signals() -> ShutdownSignals {
    use tokio::signal::unix::{signal, SignalKind};
    ShutdownSignals {
        term: signal(SignalKind::terminate()).ok(),
        interrupt: signal(SignalKind::interrupt()).ok(),
    }
}

struct ShutdownSignals {
    term: Option<tokio::signal::unix::Signal>,
    interrupt: Option<tokio::signal::unix::Signal>,
}

impl ShutdownSignals {
    /// Resolve on the first of either signal. Cancel-safe, because it is
    /// polled inside a `select!` that loses the race every time the relay wins
    /// one — `Signal::recv` is itself cancel-safe, and a pending signal is
    /// still pending on the next poll.
    async fn recv(&mut self) {
        match (&mut self.term, &mut self.interrupt) {
            (Some(term), Some(interrupt)) => {
                tokio::select! {
                    _ = term.recv() => {}
                    _ = interrupt.recv() => {}
                }
            }
            (Some(one), None) | (None, Some(one)) => {
                one.recv().await;
            }
            (None, None) => std::future::pending().await,
        }
    }
}

/// Resume once, as soon as a browser could see it happen.
///
/// The store is already open — `construct_app` would have refused to start
/// otherwise — so the only thing left to wait for is the relay, and the wait is
/// bounded: a device that cannot reach its relay tonight still has agents that
/// were cut off, and leaving them down until it can would be the outage this
/// exists to end. It polls rather than takes a callback because
/// `Reachability` is the one thing both the relay loop and the presence beats
/// already agree on.
fn spawn_resume_after_restart(
    app: std::sync::Arc<AppMutex>,
    tasks_dir: std::path::PathBuf,
    reachable: Reachability,
) -> (
    tokio::task::JoinHandle<()>,
    tokio::sync::oneshot::Receiver<()>,
) {
    const POLL: Duration = Duration::from_millis(250);
    const WAIT_FOR_RELAY: Duration = Duration::from_secs(60);
    let (custody_barrier, custody_ready) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        let roster = ResumeRoster::path(&tasks_dir);
        let saved_work = tokio::task::spawn_blocking(move || roster.try_exists().unwrap_or(true))
            .await
            .unwrap_or(true);
        // Without a roster there are no saved turns to protect. With one,
        // keep custody quiet until resume has admitted its saved work.
        let _custody_barrier = saved_work.then_some(custody_barrier);
        let deadline = std::time::Instant::now() + WAIT_FOR_RELAY;
        while !reachable.is_reachable() && std::time::Instant::now() < deadline {
            tokio::time::sleep(POLL).await;
        }
        if !reachable.is_reachable() {
            eprintln!(
                "resume: no relay socket after {}s; resuming anyway",
                WAIT_FOR_RELAY.as_secs()
            );
        }
        // Read on the blocking pool: no runtime worker waits on the app mutex.
        let reading = app.clone();
        let admission = tokio::task::spawn_blocking(move || {
            reading
                .lock()
                .unwrap()
                .update_service()
                .map(|service| service.admission())
        })
        .await
        .expect("reading the update service panicked");
        // An unfinished helper may keep the gate closed beyond the relay
        // wait. Hold admission across the roster read so an idle handoff
        // cannot begin between the wake and the resumed turns.
        let lease = match admission {
            Some(gate) => Some(gate.enter_when_open().await),
            None => None,
        };
        if let Err(joined) = tokio::task::spawn_blocking(move || {
            let _lease = lease;
            AppState::resume_after_restart(&app, &tasks_dir, env!("CARGO_PKG_VERSION"));
        })
        .await
        {
            eprintln!("resume: startup task failed: {joined}");
        }
    });
    (task, custody_ready)
}

/// Removes the upload staging that earlier processes of this bridge left
/// unsettled, by the markers in the state directory. A marker names a
/// directory on a project source, which can sit on a slow or dead mount, so
/// this runs outside runtime workers and nothing waits for it.
fn clean_startup_upload_staging(state_root: std::path::PathBuf) {
    tokio::task::spawn_blocking(move || {
        use std::io::Write;
        let report = match build_bridge::staging_ledger::clean_previous_uploads(&state_root) {
            Ok(cleanup) if cleanup == Default::default() => return,
            Ok(cleanup) => format!(
                "upload staging cleanup: removed {}, left {}, deferred {}",
                cleanup.removed, cleanup.left, cleanup.deferred
            ),
            Err(_) => "upload staging cleanup unavailable".to_string(),
        };
        let _ = writeln!(std::io::stderr().lock(), "{report}");
    });
}

/// Stage cleanup is startup I/O and runs outside runtime workers.
async fn sweep_startup_secret_profiles(registry_root: std::path::PathBuf) {
    use std::io::Write;
    // Cleanup enumerates only private records and checks exact filesystem
    // identities; user Codex directories are never pattern-scanned.
    let sweep = tokio::task::spawn_blocking(move || {
        build_bridge::harness::sweep_codex_secret_profiles(&registry_root)
    })
    .await;
    if !matches!(sweep, Ok(Ok(()))) {
        let _ = writeln!(
            std::io::stderr().lock(),
            "secret profile cleanup unavailable"
        );
    }
}

async fn wait_for_update_probation(config: &BridgeConfig) {
    if config.channel == config::Channel::Dev {
        return;
    }
    let home = &config.home;
    while build_bridge::update::installer::probation_active(home) {
        if let Err(error) = build_bridge::update::installer::ensure_recovery(home) {
            eprintln!("bridge update recovery: {error}");
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

fn spawn_update_checks(config: &BridgeConfig, app: Arc<AppMutex>) {
    if config.channel == config::Channel::Prod {
        AppState::spawn_update_checks(app, Duration::from_secs(5));
    }
}

fn spawn_update_heartbeat(config: &BridgeConfig, app: std::sync::Arc<AppMutex>) {
    if config.channel == config::Channel::Dev {
        return;
    }
    let home = config.home.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        loop {
            interval.tick().await;
            // The helper requires a fresh beat from a fully initialized
            // daemon whose app state remains responsive. The relay is held
            // closed until this probation ends, so it is not a health input.
            if app.try_lock().is_ok() {
                if let Err(error) =
                    build_bridge::update::installer::heartbeat(&home, env!("CARGO_PKG_VERSION"))
                {
                    eprintln!("bridge update heartbeat: {error}");
                }
            }
        }
    });
}

fn exit_startup(error: String) -> ! {
    eprintln!("bridge: {error}");
    std::process::exit(1)
}

/// Pair this device to an account and stop. Registers the identity, prints the
/// pairing code + fingerprint + approve link, and waits for a human to approve
/// it in the web app; an identity the api still approves skips all of that.
/// This is the pairing half of a first install, on its own, so an installer can
/// run it and then `install-service`.
///
/// An identity stored as approved that the api no longer approves (revoked in
/// Settings → Devices, or unknown to it) is retired first, so this run pairs a
/// new identity instead of dead-ending on a code that does not exist (#317).
/// Only the api that approved it is believed; `--retire` takes any api's word
/// (#320).
///
/// It ends on the same gate `install-service` runs — one status GET, even for an
/// identity that was already approved — so the account it names is the account
/// the api will name, and an installer that gets past `pair` cannot then be
/// refused by `install-service`. A device whose keys came from the environment
/// is the exception: it is approved by construction and owned by no account, so
/// there is nothing to pair and nothing to ask.
async fn pair() {
    // Pairing talks https before anything else does; the provider must be in
    // place first.
    relay::install_crypto_provider();
    let args: Vec<String> = std::env::args().skip(2).collect();
    let when = match pair_args(&args) {
        Ok(when) => when,
        Err(unknown) => {
            eprintln!("unknown argument to pair: {unknown}\nusage: build-bridge pair [--retire]");
            std::process::exit(2);
        }
    };
    let cfg = bridge_config();
    let outcome = pair_device(&cfg, provisioned_identity(cfg.channel), when).await;
    let said = pair_said(&outcome);
    match outcome {
        Ok(_) => println!("{said}"),
        Err(not_paired) => {
            eprintln!("{said}");
            std::process::exit(not_paired.status);
        }
    }
}

/// `pair`'s arguments: nothing, or `--retire`. Anything else is refused,
/// named, so a mistyped flag never runs the default path.
fn pair_args(args: &[String]) -> Result<pairing::RetireWhen, String> {
    match args {
        [] => Ok(pairing::RetireWhen::ApproverSays),
        [only] if only == "--retire" => Ok(pairing::RetireWhen::AnyApiSays),
        _ => Err(args.join(" ")),
    }
}

/// `pair`'s exit status when it kept an identity because the api that said
/// "not approved" is not known to have approved it (#320): the installer
/// reads it to offer `pair --retire` instead of `pair` again.
const PAIR_STATUS_APPROVED_ELSEWHERE: i32 = 3;

/// Why `pair` did not pair, and the exit status that says which way.
#[derive(Debug)]
struct NotPaired {
    reason: String,
    status: i32,
}

impl From<String> for NotPaired {
    fn from(reason: String) -> Self {
        Self { reason, status: 1 }
    }
}

impl From<service::InstallGateError> for NotPaired {
    fn from(gate: service::InstallGateError) -> Self {
        let status = match gate {
            service::InstallGateError::ApprovedElsewhere { .. } => PAIR_STATUS_APPROVED_ELSEWHERE,
            _ => 1,
        };
        Self {
            reason: gate.to_string(),
            status,
        }
    }
}

/// What `pair` prints last, either way it ended: under the installer's step,
/// broken between words to fit 80 columns.
fn pair_said(outcome: &Result<String, NotPaired>) -> String {
    let text = match outcome {
        Ok(line) => line.clone(),
        Err(not_paired) => format!("not paired: {}", not_paired.reason),
    };
    pairing::wrapped(&text, pairing::INDENT)
}

/// `pair`, in order, returning the line it ends on or why it refused: a
/// provisioned identity returns before anything is asked; a stored approval
/// the api dropped is retired before the identity is loaded, so the load
/// mints a new device.
async fn pair_device(
    cfg: &BridgeConfig,
    provisioned: Option<LoadedIdentity>,
    when: pairing::RetireWhen,
) -> Result<String, NotPaired> {
    if let Some(provisioned) = provisioned {
        return Ok(format!(
            "provisioned device {} — nothing to pair",
            provisioned.identity.device_id
        ));
    }
    cfg.repair_state_root(None);
    let retired = pairing::retire_lapsed_approval(
        &pairing::status_client(),
        &cfg.api_url,
        &cfg.identity_file,
        when,
    )
    .await
    .map_err(service::InstallGateError::from)?;
    if let Some(retired) = retired {
        eprintln!("{}", retired.notice(&cfg.home));
    }
    let loaded = load_stored_identity(cfg, None).await?;
    let owner = approved_owner(cfg, PairingStatusCheck::Once).await?;
    Ok(loaded.outcome.paired_to(&owner))
}

const INSTALL_HELP: &str = "Usage: build-bridge install-service [--skip-linger]
Install and start the paired bridge as a background service.
On Linux, keep the bridge running after logout and start it at boot.
  --skip-linger  Leave this setting alone. If it's off, the bridge will stop
                 when you log out.
                 With install.sh, use BUILD_BRIDGE_SKIP_LINGER=1.
To turn it on, run: loginctl enable-linger
To turn it off, run: loginctl disable-linger
If permission is denied, ask an administrator to run:
    sudo loginctl enable-linger <username>
Use the account name printed by id -un.";

/// Install the platform's service unit — a launchd LaunchAgent on macOS, a
/// systemd `--user` unit on Linux. Refuses unless this device is paired: the
/// api must report it approved and owned by an account. The gate runs BEFORE
/// anything is written.
async fn install_service() {
    let args: Vec<_> = std::env::args_os().skip(2).collect();
    let skip_linger = match args.as_slice() {
        [] => false,
        [arg] if arg == "--skip-linger" => true,
        [arg] if arg == "--help" || arg == "-h" => {
            println!("{INSTALL_HELP}");
            return;
        }
        _ => {
            eprintln!("Invalid install-service arguments.\n{INSTALL_HELP}");
            std::process::exit(2);
        }
    };
    let cfg = bridge_config();
    let owner = match approved_owner(&cfg, PairingStatusCheck::RetryTransient).await {
        Ok(owner) => owner,
        Err(reason) => {
            eprintln!("not installing: {reason}");
            std::process::exit(1);
        }
    };
    let manager = manager_or_exit(cfg.channel);

    let home = cfg.home.clone();
    let log_dir = cfg.log_dir.clone();
    cfg.create_state_root().expect("create state dir");
    std::fs::create_dir_all(&log_dir).expect("create log dir");
    let config = service::ServiceConfig {
        binary_path: std::env::current_exe().expect("current executable path"),
        log_dir: log_dir.clone(),
        env: daemon_environment(&cfg),
    };

    let ctx = service_context(home);
    let unit_path =
        service::install(&*manager, &ctx, &config, &mut run_shell).unwrap_or_else(|error| {
            eprintln!("install failed: {error}");
            std::process::exit(1);
        });

    // install.sh has already named the account and prints its own verdict.
    let scripted = service::from_installer();
    if !scripted {
        println!(
            "installed {} for account owner {owner}\n  unit: {}\n  logs: {}/bridge.log",
            manager.name(),
            unit_path.display(),
            log_dir.display()
        );
    }
    match manager.after_install(&ctx, skip_linger).await {
        Some(service::InstallNote::Warning(note)) if !scripted => eprintln!("{note}"),
        Some(service::InstallNote::Info(note) | service::InstallNote::Warning(note)) => {
            println!("{note}")
        }
        None => {}
    }
}

/// Remove the service unit: stop the daemon, then delete the file.
fn uninstall_service() {
    let cfg = bridge_config();
    let manager = manager_or_exit(cfg.channel);
    match service::uninstall(&*manager, &service_context(home_dir()), &mut run_shell) {
        Ok(service::Uninstalled::Removed(path)) => println!("removed {}", path.display()),
        Ok(service::Uninstalled::NothingInstalled(path)) => {
            println!("nothing installed at {}", path.display());
        }
        Err(error) => {
            eprintln!("could not remove the {}: {error}", manager.name());
            std::process::exit(1);
        }
    }
    if let Some(note) = manager.after_uninstall_note() {
        println!("{note}");
    }
    if let Some(note) = kept_identity_note(&cfg.identity_file) {
        println!("{note}");
    }
}

/// What uninstalling says about the device identity, which it keeps: the
/// account still lists this device, so deleting the keys would strand that
/// entry, and a later `pair` either finds it still approved or retires it and
/// pairs anew. `None` when there is no identity to speak of.
fn kept_identity_note(identity_file: &std::path::Path) -> Option<String> {
    identity_file.exists().then(|| {
        format!(
            "kept this device's identity at {} — `build-bridge pair` reuses it while your \
             account still lists this device, and pairs a new one if it was revoked; \
             revoke it in Settings → Devices to retire it",
            identity_file.display()
        )
    })
}

enum PairingStatusCheck {
    Once,
    RetryTransient,
}

/// The install gate: a local identity AND a live api confirmation that this
/// device is approved and owned by an account, never the local flag alone.
/// `Err` is the reason, in the operator's words and with no prefix — the caller
/// says what it is refusing to do, because `pair` and `install-service` refuse
/// different things on the same answer.
async fn approved_owner(cfg: &BridgeConfig, check: PairingStatusCheck) -> Result<String, String> {
    let identity_path = &cfg.identity_file;
    let stored = identity::load(identity_path)
        .map_err(|error| format!("could not load identity from {identity_path:?}: {error}"))?;
    let api_status = match &stored {
        None => Err("no identity".to_string()),
        Some(stored) => {
            let client = pairing::status_client();
            let status = match check {
                PairingStatusCheck::Once => {
                    pairing::fetch_status(&client, &cfg.api_url, &stored.device_id).await
                }
                PairingStatusCheck::RetryTransient => {
                    pairing::fetch_install_status(&client, &cfg.api_url, &stored.device_id).await
                }
            };
            status.map_err(|error| error.to_string())
        }
    };
    service::check_install_gate(stored.as_ref(), api_status.as_ref().map_err(String::as_str))
        .map_err(|gate| gate.to_string())
}

/// The one platform decision in the crate, and the one place it is refused.
fn manager_or_exit(channel: config::Channel) -> Box<dyn ServiceManager> {
    match service::manager_for_channel(std::env::consts::OS, channel) {
        Some(manager) => manager,
        None => {
            eprintln!("install-service supports macOS (launchd) and Linux (systemd --user)");
            std::process::exit(2);
        }
    }
}

/// What the daemon starts with: every BRIDGE_* var set right now, minus the
/// device's key material and the installing agent's session, plus the two URLs
/// and the identity file pinned to their resolved values so the daemon can't
/// drift from what the gate just verified, plus the installing shell's PATH. A
/// validated release-repository override follows the service so daily checks use
/// the same source.
fn daemon_environment(cfg: &BridgeConfig) -> Vec<(String, String)> {
    let inherited = std::env::vars().filter(|(key, value)| {
        if key.starts_with("BRIDGE_") {
            return true;
        }
        if matches!(key.as_str(), "BUILD_RELEASES_REPO" | "RELEASES_REPO") {
            if valid_release_repo(value) {
                return true;
            }
            eprintln!("ignoring invalid {key} for installed bridge service");
        }
        false
    });
    service_environment(inherited.collect(), cfg, || std::env::var("PATH").ok())
}

fn valid_release_repo(value: &str) -> bool {
    let Some((owner, repo)) = value.split_once('/') else {
        return false;
    };
    [owner, repo].into_iter().all(|part| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    })
}

/// The rule `daemon_environment` applies to the variables it collected, apart
/// from the process that supplies them. Sorted, so re-installing the same setup
/// writes the same unit.
fn service_environment(
    env: Vec<(String, String)>,
    cfg: &BridgeConfig,
    path: impl FnOnce() -> Option<String>,
) -> Vec<(String, String)> {
    let pinned = [
        ("BRIDGE_CHANNEL", cfg.channel.as_str().to_string()),
        ("BRIDGE_API_URL", cfg.api_url.clone()),
        ("BRIDGE_WEB_URL", cfg.web_url.clone()),
        ("BRIDGE_RELAY_URL", cfg.relay_url.clone()),
        (
            "BRIDGE_IDENTITY_FILE",
            cfg.identity_file.to_string_lossy().into_owned(),
        ),
        (
            "BRIDGE_TASKS_DIR",
            cfg.tasks_dir.to_string_lossy().into_owned(),
        ),
        (
            "BRIDGE_CONFIG",
            cfg.config_path.to_string_lossy().into_owned(),
        ),
        (
            "BRIDGE_PROJECTS_DIR",
            cfg.projects_dir.to_string_lossy().into_owned(),
        ),
        (
            "BRIDGE_WORKTREES",
            cfg.worktrees.to_string_lossy().into_owned(),
        ),
        (
            "BRIDGE_MCP_SOCKET",
            cfg.mcp_socket.to_string_lossy().into_owned(),
        ),
    ];
    let mut env = service::without_agent_session(service::without_device_keys(env));
    env.retain(|(key, _)| !pinned.iter().any(|(name, _)| key == name));
    env.extend(
        pinned
            .into_iter()
            .map(|(key, value)| (key.to_string(), value)),
    );
    let mut env = service::with_install_path(env, path);
    env.sort();
    env
}

fn service_context(home: std::path::PathBuf) -> service::ServiceContext {
    service::ServiceContext {
        home,
        uid: current_uid(),
    }
}

/// The installing user's numeric id — launchd addresses their gui domain by it.
fn current_uid() -> String {
    String::from_utf8(
        build_bridge::core_dump::command("id")
            .arg("-u")
            .output()
            .expect("id -u")
            .stdout,
    )
    .expect("uid utf8")
    .trim()
    .to_string()
}

/// The one place the bridge spawns a service-manager command. `Ok(false)` is
/// "it ran and said no"; `Err` is "it could not be run at all".
fn run_shell(command: &service::ShellCommand) -> std::io::Result<bool> {
    let mut child = build_bridge::core_dump::command(command.program);
    if command.program == "systemctl" {
        use std::process::Stdio;
        child
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
    }
    child
        .args(&command.args)
        .status()
        .map(|status| status.success())
}

fn home_dir() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var("HOME").expect("HOME is set"))
}

/// Resolve the runtime config from BRIDGE_* env against $HOME.
fn bridge_config() -> build_bridge::config::BridgeConfig {
    build_bridge::config::resolve(|key| std::env::var(key).ok(), &home_dir())
        .unwrap_or_else(|error| exit_startup(error))
}

/// `build-bridge mcp --task <id>` — the per-session MCP server the harness spawns
/// (via the worktree's `.build/mcp.json`). It serves scoped conversation tools over
/// stdio and forwards each report to the running daemon's control socket
/// (`BRIDGE_MCP_SOCKET`) as `{"task_id","report"}` lines. The `task_id` field is
/// the opaque owner id (a plan id or a run id) the `--task` flag was launched
/// with; the daemon routes it by owner lookup to `on_plan_done` / `on_run_done`.
/// The wire key stays `task_id` for cross-version compatibility. Without the
/// socket it just logs (for testing).
fn mcp_stdio(dev_config: Option<&BridgeConfig>) {
    use std::io::Write;

    let args: Vec<String> = std::env::args().collect();
    let owner_id = args
        .iter()
        .position(|a| a == "--task")
        .and_then(|i| args.get(i + 1))
        .cloned()
        .unwrap_or_else(|| "unknown".to_string());
    let socket = dev_config
        .map(|config| config.mcp_socket.to_string_lossy().into_owned())
        .or_else(|| std::env::var("BRIDGE_MCP_SOCKET").ok());
    let session_token = std::env::var("BRIDGE_MCP_TOKEN").ok();

    // The owner id decides the tool surface: a router session's id is prefixed,
    // and so is a project agent's. A project worker's launch narrows it to the
    // coding surface; nothing a launch declares can widen it.
    let declared = std::env::var(build_bridge::mcp::MCP_SURFACE_ENV).ok();
    let server = build_bridge::mcp::DoneServer::launched(&owner_id, declared.as_deref());
    let stdin = std::io::stdin().lock();
    let stdout = std::io::stdout().lock();
    let _ = server.run_stdio_with_daemon(
        stdin,
        stdout,
        |report| {
            let line = serde_json::json!({
                "task_id": owner_id,
                "session_token": session_token,
                "report": report
            })
            .to_string();
            match &socket {
                Some(path) => {
                    if let Ok(mut stream) = std::os::unix::net::UnixStream::connect(path) {
                        let _ = writeln!(stream, "{line}");
                    } else {
                        eprintln!("[mcp] could not reach daemon socket {path}");
                    }
                }
                None => eprintln!("[mcp] done: {line}"),
            }
        },
        socket.as_deref(),
        session_token.as_deref(),
    );
}

#[cfg(test)]
mod tests {
    use super::{
        kept_identity_note, observe_http_service, pair_args, pair_device, pair_said,
        run_main_runtime, service_environment, valid_release_repo, LoadedIdentity, NotPaired,
        PairingOutcome, PAIR_STATUS_APPROVED_ELSEWHERE,
    };
    use build_bridge::{config, identity, pairing, relay::DeviceIdentity, service, transport};
    use wiremock::matchers::{method, path, path_regex};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[test]
    fn release_repo_override_is_one_safe_owner_and_repo() {
        assert!(valid_release_repo("ZechCodes/build-releases"));
        assert!(!valid_release_repo("ZechCodes/build-releases/other"));
        assert!(!valid_release_repo("../build-releases"));
        assert!(!valid_release_repo("ZechCodes/repo\nExecStart=/other"));
    }

    #[test]
    fn updater_uses_the_configured_symlink_and_refuses_to_update_the_store() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("state/store");
        std::fs::create_dir_all(&target).unwrap();
        let configured = root.path().join("state/tasks");
        std::os::unix::fs::symlink(&target, &configured).unwrap();
        let config = build_bridge::config::resolve(
            |key| (key == "BRIDGE_TASKS_DIR").then(|| configured.to_string_lossy().into_owned()),
            &root.path().join("home"),
        )
        .unwrap();
        let resolved = config.resolve_tasks_dir().unwrap();
        let runtime = super::resolve_runtime_paths(config, resolved.clone()).unwrap();

        assert_eq!(runtime.tasks_dir, resolved);
        assert_eq!(runtime.update_task_store(), configured);
        let error = build_bridge::update::installer::create_job(
            &runtime.config.home,
            runtime.update_task_store(),
            &root.path().join("build-bridge"),
            "0.0.1",
            "e2bfe0a5-cb01-4823-b310-e85f60fd33cd",
            false,
        )
        .expect_err("the updater must refuse the linked store");
        assert_eq!(error, "symlinked task store cannot be updated safely");
    }

    /// A config as `install-service` resolves one, from no environment at all.
    fn config() -> build_bridge::config::BridgeConfig {
        build_bridge::config::resolve(|_| None, std::path::Path::new("/home/dev")).unwrap()
    }

    /// The unit file is a copy of this environment that outlives the installing
    /// shell, so a seeded shell's key material must not travel into it.
    #[test]
    fn the_installed_daemon_inherits_no_device_key_material() {
        let env = service_environment(
            vec![
                ("BRIDGE_DEVICE_ID".into(), "device-7".into()),
                ("BRIDGE_IDENTITY_PRIV".into(), "ed25519-private".into()),
                ("BRIDGE_TRANSPORT_PRIV".into(), "x25519-private".into()),
                ("BRIDGE_TRANSPORT_PUB".into(), "x25519-public".into()),
            ],
            &config(),
            || None,
        );

        assert_eq!(
            env.iter().map(|(key, _)| key.as_str()).collect::<Vec<_>>(),
            vec![
                "BRIDGE_API_URL",
                "BRIDGE_CHANNEL",
                "BRIDGE_CONFIG",
                "BRIDGE_DEVICE_ID",
                "BRIDGE_IDENTITY_FILE",
                "BRIDGE_MCP_SOCKET",
                "BRIDGE_PROJECTS_DIR",
                "BRIDGE_RELAY_URL",
                "BRIDGE_TASKS_DIR",
                "BRIDGE_WEB_URL",
                "BRIDGE_WORKTREES",
            ]
        );
    }

    /// An agent that runs the installer has its own capabilities in its shell.
    /// They belong to that one session: in the unit file they would outlive it
    /// and reach every later start of the daemon.
    #[test]
    fn the_installed_daemon_inherits_no_agent_capabilities() {
        let agent_shell = [
            "BRIDGE_MCP_FUTURE",
            "BRIDGE_MCP_SURFACE",
            "BRIDGE_MCP_TOKEN",
            "BRIDGE_SECRET_AGENT",
            "BRIDGE_SECRET_SOCKET",
            "BRIDGE_SECRET_TOKEN",
            "BRIDGE_SECRET_STAGE_TOKEN",
            "BRIDGE_SECRET_FUTURE",
            "BRIDGE_DEVICE_NAME",
        ]
        .map(|key| (key.to_string(), "from-the-agent-shell".to_string()));
        let env = service_environment(agent_shell.into(), &config(), || None);

        let copied: Vec<_> = env
            .iter()
            .filter(|(_, value)| value == "from-the-agent-shell")
            .map(|(key, _)| key.as_str())
            .collect();
        assert_eq!(copied, vec!["BRIDGE_DEVICE_NAME"]);
    }

    /// Earlier installers copied an agent's capabilities into the unit, so
    /// installing again has to clear them, whichever format the unit is in.
    #[test]
    fn reinstalling_clears_agent_capabilities_from_either_unit() {
        for os in ["linux", "macos"] {
            let home = tempfile::tempdir().expect("temp home");
            let ctx = service::ServiceContext {
                home: home.path().to_path_buf(),
                uid: "501".into(),
            };
            let manager = service::manager_for_channel(os, config::Channel::Prod).unwrap();
            let shell = ["BRIDGE_MCP_TOKEN", "BRIDGE_SECRET_TOKEN"]
                .map(|key| (key.to_string(), "agent-capability".to_string()));
            let install = |env| {
                let service = service::ServiceConfig {
                    binary_path: home.path().join("build-bridge"),
                    log_dir: home.path().join("log"),
                    env,
                };
                let unit = service::install(&*manager, &ctx, &service, &mut |_| Ok(true))
                    .expect("the unit installs");
                std::fs::read_to_string(unit).expect("the unit reads")
            };

            let affected = install(shell.to_vec());
            assert!(affected.contains("agent-capability"), "{os}: {affected}");

            let repaired = install(service_environment(shell.to_vec(), &config(), || None));
            for gone in ["agent-capability", "BRIDGE_MCP_TOKEN", "BRIDGE_SECRET_"] {
                assert!(!repaired.contains(gone), "{os}: {repaired}");
            }
            let socket = "/home/dev/.build/worktrees/build-bridge-mcp.sock";
            assert!(repaired.contains(socket), "{os}: {repaired}");
        }
    }

    /// The daemon is pinned to what the gate just verified, so it cannot drift
    /// to another api, relay or identity file after the install.
    #[test]
    fn the_installed_daemon_is_pinned_to_the_resolved_config() {
        let cfg = config();
        let env = service_environment(vec![], &cfg, || None);

        let values: std::collections::BTreeMap<_, _> = env.into_iter().collect();
        assert_eq!(values["BRIDGE_CHANNEL"], "prod");
        assert_eq!(values["BRIDGE_API_URL"], cfg.api_url);
        assert_eq!(values["BRIDGE_RELAY_URL"], cfg.relay_url);
        assert_eq!(
            values["BRIDGE_IDENTITY_FILE"],
            cfg.identity_file.to_string_lossy()
        );
        assert_eq!(values["BRIDGE_TASKS_DIR"], "/home/dev/.build/tasks");
        assert_eq!(values["BRIDGE_CONFIG"], "/home/dev/.build/config.json");
        assert_eq!(values["BRIDGE_PROJECTS_DIR"], "/home/dev/.build/projects");
        assert_eq!(
            values["BRIDGE_MCP_SOCKET"],
            "/home/dev/.build/worktrees/build-bridge-mcp.sock"
        );
    }

    /// Startup cleanup once walked every project tree for upload staging with
    /// the app lock held, and client frames waited 53 s behind it (#27). What
    /// runs between update probation and the relay dial is handed no app
    /// state, so it has no app lock to take. Upload staging is cleaned there
    /// from the state directory's markers alone (#42).
    #[test]
    fn startup_cleanup_before_the_relay_dial_is_handed_no_app_state() {
        let source = include_str!("main.rs");
        let daemon = &source[source.find("async fn run_daemon(").unwrap()..];
        let probation = daemon.find("wait_for_update_probation(").unwrap();
        let dial = daemon.find("liveness.spawn(relay_forever(").unwrap();
        let cleanup: Vec<&str> = daemon[probation..dial]
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect();
        let cleanup = cleanup.join("\n");
        assert!(
            !cleanup.contains("app"),
            "startup cleanup is handed the app:\n{cleanup}"
        );
        assert!(
            cleanup.contains("sweep_startup_secret_profiles("),
            "the startup cleanup is not between probation and the relay dial:\n{cleanup}"
        );
        assert!(
            cleanup.contains(
                "clean_startup_upload_staging(runtime.harness_context.state_root.clone());"
            ),
            "upload staging cleanup is not handed the state directory alone:\n{cleanup}"
        );
    }

    #[test]
    fn main_runtime_shutdown_is_bounded_with_a_stuck_blocking_task() {
        let (release, released) = std::sync::mpsc::channel::<()>();
        let (finished, done) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            run_main_runtime(async move {
                let (started, admitted) = tokio::sync::oneshot::channel();
                tokio::task::spawn_blocking(move || {
                    let _ = started.send(());
                    let _ = released.recv();
                });
                admitted.await.unwrap();
            });
            let _ = finished.send(());
        });
        let completed = done.recv_timeout(std::time::Duration::from_secs(4)).is_ok();
        // Unblock even on the red path so the test process can exit.
        drop(release);
        thread.join().unwrap();
        assert!(completed, "runtime teardown waited for stuck blocking work");
    }

    #[tokio::test(start_paused = true)]
    async fn http_failure_does_not_stop_the_daemon_or_its_other_services() {
        let transport = super::LocalTransport::new();
        let (stop, _) = tokio::sync::watch::channel(false);
        let task = tokio::spawn(async {
            Err::<(), _>(
                "HTTP endpoint registration failed: endpoint registration predecessor changed"
                    .to_string(),
            )
        });
        let mut service = Some((stop, task));
        let (relay_stop, relay_stopped) = tokio::sync::oneshot::channel();
        let mut relay = tokio::spawn(async {
            let _ = relay_stopped.await;
        });
        let mut signals = super::ShutdownSignals {
            term: None,
            interrupt: None,
        };

        assert!(
            tokio::time::timeout(
                std::time::Duration::from_millis(50),
                super::await_daemon_stop(&mut signals, &mut relay, &mut service, &transport),
            )
            .await
            .is_err(),
            "optional HTTP failure must leave the daemon running"
        );
        assert!(
            service.is_none(),
            "failed HTTP task must be observed and retired"
        );
        assert!(!relay.is_finished(), "relay remains live after HTTP fails");
        relay_stop.send(()).unwrap();
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            super::await_daemon_stop(&mut signals, &mut relay, &mut service, &transport),
        )
        .await
        .expect("relay termination still ends the daemon");
    }

    #[tokio::test(start_paused = true)]
    async fn http_supervisor_panic_releases_initial_rtc_gate() {
        let transport = super::LocalTransport::new();
        transport.begin_rtc_policy_check();
        let mut permission = transport.rtc_permission();
        let (stop, _) = tokio::sync::watch::channel(false);
        let task = tokio::spawn(async {
            panic!("HTTP supervisor died before the first claim");
        });
        let mut service = Some((stop, task));
        let mut relay = tokio::spawn(std::future::pending::<()>());
        let mut signals = super::ShutdownSignals {
            term: None,
            interrupt: None,
        };
        let deadline = std::time::Duration::from_secs(1);

        assert!(tokio::time::timeout(
            deadline,
            super::await_daemon_stop(&mut signals, &mut relay, &mut service, &transport),
        )
        .await
        .is_err());
        assert!(service.is_none());
        tokio::time::timeout(
            deadline,
            super::hosted::allowed_rtc_dial(&mut permission, std::future::ready(())),
        )
        .await
        .expect("relay may dial after the HTTP supervisor dies before any policy arrives");
        relay.abort();
    }

    #[tokio::test]
    async fn daemon_observes_http_supervisor_failure_without_a_shutdown_signal() {
        let (stop, _) = tokio::sync::watch::channel(false);
        let task = tokio::spawn(async { Err::<(), _>("listener failed".to_string()) });
        let mut service = Some((stop, task));
        let observed = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            observe_http_service(&mut service),
        )
        .await
        .expect("HTTP supervisor completion is observed promptly")
        .expect("configured HTTP service exists")
        .expect("HTTP task does not panic");
        assert_eq!(observed, Err("listener failed".to_string()));
    }

    /// `service::manager_for` is the crate's one platform branch: it turns
    /// `std::env::consts::OS` into a `ServiceManager`, and everything above it
    /// is platform-blind. A compile-time platform check in this file would be a
    /// second dispatch, and the next platform would become a two-place change.
    #[test]
    fn main_dispatches_on_the_platform_in_exactly_one_place() {
        let compile_time_platform_check = concat!("target", "_os");
        let source = include_str!("main.rs");
        assert!(
            !source.contains(compile_time_platform_check),
            "main.rs must leave the platform to service::manager_for"
        );
        assert!(
            source.contains("service::manager_for_channel(std::env::consts::OS, channel)"),
            "and it must ask service::manager_for, so the two stay one decision"
        );
    }

    /// `$HOME` is one fact with one fallback rule, so it is read in one place:
    /// every caller that wants the home directory asks `home_dir()`. A second
    /// read is a second rule, and the two that used to exist disagreed about a
    /// missing HOME — an empty string in `backup`, `.` in `resolve_runtime_paths`
    /// — each quietly putting the bridge's state somewhere nobody asked for.
    #[test]
    fn home_is_read_in_exactly_one_place() {
        // Split so this assertion is not itself an occurrence.
        let read_home = concat!("std::env::var(\"HOME", "\")");
        let source = include_str!("main.rs");
        assert_eq!(
            source.matches(read_home).count(),
            1,
            "resolve HOME through home_dir(), not a second copy of the expression"
        );
    }

    #[test]
    fn a_stored_identity_already_approved_needed_no_pairing() {
        assert_eq!(
            PairingOutcome::for_stored(true),
            PairingOutcome::AlreadyApproved
        );
    }

    #[test]
    fn a_stored_identity_awaiting_approval_was_paired_by_this_run() {
        assert_eq!(
            PairingOutcome::for_stored(false),
            PairingOutcome::JustApproved
        );
    }

    /// `pair` ends on one line naming the account, and says "already" only
    /// for a pairing it found rather than made; it never says "already
    /// paired" before a gate that may still refuse (#317).
    #[test]
    fn pair_ends_on_one_line_naming_the_account() {
        assert_eq!(
            PairingOutcome::AlreadyApproved.paired_to("user-1"),
            "already paired to account user-1"
        );
        assert_eq!(
            PairingOutcome::JustApproved.paired_to("user-1"),
            "paired to account user-1"
        );
    }

    /// Both ends of `pair` print through the same wrapping (#319).
    #[test]
    fn pair_says_its_last_line_within_80_columns_either_way() {
        let long = "x".repeat(10);
        let ok: Result<String, NotPaired> = Ok(format!(
            "provisioned device {} — nothing to pair, and a long tail of words to wrap {long}",
            "a".repeat(30)
        ));
        let err: Result<String, NotPaired> = Err(NotPaired::from(format!("could not confirm this device's pairing with the api ({}) — check the connection and try again", "b".repeat(30))));
        for outcome in [&ok, &err] {
            let said = pair_said(outcome);
            assert!(said.lines().count() > 1, "{said}");
            assert!(
                said.lines()
                    .all(|line| line.starts_with("    ") && line.chars().count() <= 80),
                "{said}"
            );
        }
        assert!(pair_said(&err).trim_start().starts_with("not paired:"));
    }

    /// Uninstalling the service keeps the identity, and says where and what
    /// pairing will do with it; with no identity there is nothing to say.
    #[test]
    fn uninstall_says_it_kept_the_identity_and_what_pairing_does_with_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("identity.json");
        assert_eq!(kept_identity_note(&path), None);
        std::fs::write(&path, "{}").unwrap();
        let note = kept_identity_note(&path).expect("an identity to speak of");
        assert!(note.contains(&path.display().to_string()), "{note}");
        assert!(note.contains("`build-bridge pair`"), "{note}");
        assert!(note.contains("revoked"), "{note}");
    }

    fn config_for(api_url: &str, home: &std::path::Path) -> config::BridgeConfig {
        let identity_file = home.join("identity.json");
        config::resolve(
            |key| match key {
                "BRIDGE_API_URL" => Some(api_url.to_string()),
                "BRIDGE_IDENTITY_FILE" => Some(identity_file.display().to_string()),
                _ => None,
            },
            home,
        )
        .unwrap()
    }

    fn stored_approved(path: &std::path::Path, by: &str) -> identity::StoredIdentity {
        let mut stored = identity::generate("my-box");
        stored.approved = true;
        stored.approved_by = Some(by.to_string());
        identity::save(path, &stored).unwrap();
        stored
    }

    /// The order `pair` depends on (#317): the revoked approval is retired
    /// before the identity is loaded, so the load mints a new device, which
    /// pairs and ends on the account line.
    #[tokio::test]
    async fn pair_retires_a_revoked_identity_before_loading_and_pairs_a_new_one() {
        let server = MockServer::start().await;
        let home = tempfile::tempdir().unwrap();
        let cfg = config_for(&server.uri(), home.path());
        let old = stored_approved(&cfg.identity_file, &server.uri());
        Mock::given(method("GET"))
            .and(path(format!("/api/devices/{}/status", old.device_id)))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({"approved": false, "owner_user_id": null, "state": "revoked"}),
            ))
            .with_priority(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/devices/register"))
            .respond_with(ResponseTemplate::new(201))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path_regex(r"^/api/devices/.+/status$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({"approved": true, "owner_user_id": "u1", "state": "approved"}),
            ))
            .with_priority(2)
            .mount(&server)
            .await;

        let line = pair_device(&cfg, None, pairing::RetireWhen::ApproverSays)
            .await
            .expect("pairs a new device");

        assert_eq!(line, "paired to account u1");
        let new = identity::load(&cfg.identity_file).unwrap().unwrap();
        assert_ne!(new.device_id, old.device_id);
        assert!(new.approved);
        let kept = home
            .path()
            .join(format!("identity.json.retired-{}", old.device_id));
        assert_eq!(identity::load(&kept).unwrap(), Some(old));
    }

    /// A provisioned device returns before anything is asked or retired.
    #[tokio::test]
    async fn pair_with_a_provisioned_identity_asks_nothing_and_touches_no_file() {
        let server = MockServer::start().await;
        let home = tempfile::tempdir().unwrap();
        let cfg = config_for(&server.uri(), home.path());
        let stored = stored_approved(&cfg.identity_file, &server.uri());
        let provisioned = LoadedIdentity {
            identity: DeviceIdentity {
                device_id: "bridge-dev".into(),
                identity_private_key_b64: stored.identity_private_key_b64.clone(),
            },
            transport: transport::generate_transport_keypair(),
            stored: None,
            outcome: PairingOutcome::Provisioned,
        };

        let line = pair_device(&cfg, Some(provisioned), pairing::RetireWhen::ApproverSays)
            .await
            .unwrap();

        assert_eq!(line, "provisioned device bridge-dev — nothing to pair");
        assert_eq!(server.received_requests().await.unwrap().len(), 0);
        assert_eq!(identity::load(&cfg.identity_file).unwrap(), Some(stored));
    }

    /// A machine paired with production, asked by another api (#320): `pair`
    /// keeps its identity, registers nothing, says which api it asked and
    /// which approved it within 80 columns, and exits with its own status.
    #[tokio::test]
    async fn pair_keeps_an_identity_another_api_calls_unknown_and_names_the_api_it_asked() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path_regex(r"^/api/devices/.+/status$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({"approved": false, "owner_user_id": null, "state": "unknown"}),
            ))
            .mount(&server)
            .await;
        let home = tempfile::tempdir().unwrap();
        let cfg = config_for(&server.uri(), home.path());
        let stored = stored_approved(&cfg.identity_file, config::DEFAULT_API_URL);

        let outcome = pair_device(&cfg, None, pairing::RetireWhen::ApproverSays).await;

        let said = pair_said(&outcome);
        let status = outcome.as_ref().err().map(|not_paired| not_paired.status);
        assert_eq!(status, Some(PAIR_STATUS_APPROVED_ELSEWHERE), "{said}");
        assert_eq!(
            words(&said),
            format!(
                "not paired: asked {}, but https://getbuild.ing approved this device; \
                 pair --retire sets it aside anyway",
                server.uri()
            )
        );
        assert!(
            said.lines()
                .all(|line| line.starts_with("    ") && line.chars().count() <= 80),
            "{said}"
        );
        assert_eq!(identity::load(&cfg.identity_file).unwrap(), Some(stored));
        assert_eq!(std::fs::read_dir(home.path()).unwrap().count(), 1);
        let requests = server.received_requests().await.unwrap();
        assert!(
            requests.iter().all(|r| r.method.as_str() == "GET"),
            "registered nothing"
        );
    }

    /// `pair --retire` takes the other api's word and pairs a new device there.
    #[tokio::test]
    async fn pair_retire_takes_another_apis_word() {
        let server = MockServer::start().await;
        let home = tempfile::tempdir().unwrap();
        let cfg = config_for(&server.uri(), home.path());
        let old = stored_approved(&cfg.identity_file, config::DEFAULT_API_URL);
        Mock::given(method("GET"))
            .and(path(format!("/api/devices/{}/status", old.device_id)))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({"approved": false, "owner_user_id": null, "state": "unknown"}),
            ))
            .with_priority(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/devices/register"))
            .respond_with(ResponseTemplate::new(201))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path_regex(r"^/api/devices/.+/status$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({"approved": true, "owner_user_id": "u1", "state": "approved"}),
            ))
            .with_priority(2)
            .mount(&server)
            .await;

        let line = pair_device(&cfg, None, pairing::RetireWhen::AnyApiSays)
            .await
            .expect("pairs a new device");

        assert_eq!(line, "paired to account u1");
        let new = identity::load(&cfg.identity_file).unwrap().unwrap();
        assert_ne!(new.device_id, old.device_id);
        assert_eq!(new.approved_by.as_deref(), Some(server.uri().as_str()));
    }

    /// `text` with its line breaks and indents read as single spaces.
    fn words(text: &str) -> String {
        text.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    /// An identity from before the approver was recorded, asked by an api
    /// that is not the default, is not said to be another api's: it is said
    /// not to record one (#320).
    #[tokio::test]
    async fn pair_says_an_identity_without_a_recorded_approver_does_not_record_one() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path_regex(r"^/api/devices/.+/status$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({"approved": false, "owner_user_id": null, "state": "revoked"}),
            ))
            .mount(&server)
            .await;
        let home = tempfile::tempdir().unwrap();
        let cfg = config_for(&server.uri(), home.path());
        let mut stored = stored_approved(&cfg.identity_file, "unused");
        stored.approved_by = None;
        identity::save(&cfg.identity_file, &stored).unwrap();

        let outcome = pair_device(&cfg, None, pairing::RetireWhen::ApproverSays).await;

        let said = pair_said(&outcome);
        assert_eq!(
            outcome.as_ref().err().map(|not_paired| not_paired.status),
            Some(PAIR_STATUS_APPROVED_ELSEWHERE)
        );
        assert_eq!(
            words(&said),
            format!(
                "not paired: asked {}, but this identity does not record which api approved \
                 it; pair --retire sets it aside anyway",
                server.uri()
            )
        );
        assert!(
            said.lines().all(|line| line.chars().count() <= 80),
            "{said}"
        );
        assert_eq!(identity::load(&cfg.identity_file).unwrap(), Some(stored));
    }

    /// A `pair` that another api answers approved for an identity without a
    /// recorded approver does not make that api its approver: its next
    /// "not approved" is refused like the first would have been (#320).
    #[tokio::test]
    async fn pair_lets_no_other_api_adopt_an_identity_without_a_recorded_approver() {
        let server = MockServer::start().await;
        // The first `pair` asks twice: before retiring and at the gate.
        Mock::given(method("GET"))
            .and(path_regex(r"^/api/devices/.+/status$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({"approved": true, "owner_user_id": "u1", "state": "approved"}),
            ))
            .up_to_n_times(2)
            .with_priority(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path_regex(r"^/api/devices/.+/status$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({"approved": false, "owner_user_id": null, "state": "revoked"}),
            ))
            .with_priority(2)
            .mount(&server)
            .await;
        let home = tempfile::tempdir().unwrap();
        let cfg = config_for(&server.uri(), home.path());
        let mut stored = stored_approved(&cfg.identity_file, "unused");
        stored.approved_by = None;
        identity::save(&cfg.identity_file, &stored).unwrap();

        let first = pair_device(&cfg, None, pairing::RetireWhen::ApproverSays).await;
        assert_eq!(first.ok().as_deref(), Some("already paired to account u1"));
        assert_eq!(
            identity::load(&cfg.identity_file).unwrap().as_ref(),
            Some(&stored)
        );

        let second = pair_device(&cfg, None, pairing::RetireWhen::ApproverSays).await;
        assert_eq!(
            second.err().map(|not_paired| not_paired.status),
            Some(PAIR_STATUS_APPROVED_ELSEWHERE)
        );
        assert_eq!(identity::load(&cfg.identity_file).unwrap(), Some(stored));
    }

    /// Any other way `pair` stops exits 1, not the status the installer reads
    /// as "approved elsewhere".
    #[tokio::test]
    async fn pair_that_cannot_reach_the_api_exits_one() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path_regex(r"^/api/devices/.+/status$"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&server)
            .await;
        let home = tempfile::tempdir().unwrap();
        let cfg = config_for(&server.uri(), home.path());
        stored_approved(&cfg.identity_file, &server.uri());

        let outcome = pair_device(&cfg, None, pairing::RetireWhen::ApproverSays).await;

        assert_eq!(outcome.err().map(|not_paired| not_paired.status), Some(1));
    }

    /// `pair` takes `--retire` and nothing else; a mistyped flag is named, not
    /// read as the default.
    #[test]
    fn pair_takes_retire_and_refuses_anything_else() {
        let args = |list: &[&str]| list.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
        assert_eq!(pair_args(&args(&[])), Ok(pairing::RetireWhen::ApproverSays));
        assert_eq!(
            pair_args(&args(&["--retire"])),
            Ok(pairing::RetireWhen::AnyApiSays)
        );
        assert_eq!(pair_args(&args(&["--retired"])), Err("--retired".into()));
        assert_eq!(
            pair_args(&args(&["--retire", "now"])),
            Err("--retire now".into())
        );
        assert_eq!(pair_args(&args(&["-r"])), Err("-r".into()));
    }
}

#[cfg(test)]
mod dev_mode_tests;

#[cfg(test)]
mod voice_service_tests;
