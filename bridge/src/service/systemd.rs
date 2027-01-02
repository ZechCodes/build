//! Linux: a systemd `--user` unit under `~/.config/systemd/user`.
//!
//! `enable --now` starts it and wires it to `default.target` so it comes back on
//! the next login. After activation the installer enables lingering by default
//! so the user manager also runs at boot and after logout. The daemon never
//! changes this account-wide setting, and uninstall leaves it alone.

use std::path::{Path, PathBuf};

use crate::config::Channel;

use super::{InstallNote, ServiceConfig, ServiceContext, ServiceManager, ShellCommand};

/// The unit's name — how the operator addresses it with `systemctl --user`.
pub const UNIT_NAME: &str = "build-bridge.service";

use crate::priority::slice_property_arguments;

/// Said on stderr when a slice property does not take.
const AGENTS_SLICE_NOT_SET: &str = "agents will run at systemd's default priority.";

/// One MiB in bytes.
const MIB: u64 = 1024 * 1024;

#[derive(Default)]
pub struct Systemd {
    channel: Channel,
}

impl Systemd {
    pub fn for_channel(channel: Channel) -> Self {
        Self { channel }
    }

    fn unit_name(&self) -> &'static str {
        match self.channel {
            Channel::Prod => UNIT_NAME,
            Channel::Dev => "build-bridge-dev.service",
        }
    }
}

/// systemd's own quoting for a unit value: a double-quoted string in which `\`
/// and `"` are backslash-escaped and `%` is doubled. Quoting unconditionally
/// keeps a value with spaces (a PATH entry, a device name, an install directory)
/// one word; doubling `%` stops systemd expanding a specifier (`%h`, `%i`, …) in
/// an `Environment=` value or an `ExecStart=` word, which would otherwise make
/// the unit carry something other than what was written.
fn systemd_quote(value: &str) -> String {
    format!(
        "\"{}\"",
        value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('%', "%%")
    )
}

#[async_trait::async_trait(?Send)]
impl ServiceManager for Systemd {
    fn name(&self) -> &'static str {
        "systemd user unit"
    }

    fn unit_path(&self, home: &Path) -> PathBuf {
        home.join(".config/systemd/user").join(self.unit_name())
    }

    /// Restart on failure rather than `always`: a bridge that exits 0 was told
    /// to stop. Logs append to the same two files the LaunchAgent writes, so
    /// "where are the logs" has one answer on both platforms.
    ///
    /// The `ExecStart=` program is quoted because it is wherever the installer
    /// put the binary — a directory with a space or a `%` in it must still run
    /// the command that was written, exactly as the launchd renderer escapes an
    /// arbitrary path into its plist. The `append:` log paths are left bare:
    /// systemd.exec(5) does not document a quoted form for them.
    ///
    /// `CPUWeight=500` puts the bridge ahead of the user's apps (systemd's
    /// default, 100) and far ahead of its agents' slice (20): it relays the
    /// user's live phone session. `ExecStart=` must not change shape —
    /// `update::provenance` matches that line byte for byte.
    ///
    /// `TimeoutStopSec=` is stated rather than left to the manager's default,
    /// which a distribution may have cut to a few seconds: the SIGTERM path
    /// writes the resume roster before it exits, and the SIGKILL that follows
    /// the timeout would cut that write short (`crate::resume`).
    fn render_unit(&self, config: &ServiceConfig) -> String {
        let binary = systemd_quote(&config.binary_path.to_string_lossy());
        let stdout_log = config.log_dir.join("bridge.log");
        let stderr_log = config.log_dir.join("bridge.err.log");
        let environment = config
            .env
            .iter()
            .map(|(key, value)| {
                format!("Environment={}\n", systemd_quote(&format!("{key}={value}")))
            })
            .collect::<String>();
        // On dev, removing a TOML override restores discovery even if the
        // user manager still has an old value. Production honors drop-ins.
        let unset_harnesses = ["BRIDGE_OPENCODE_BIN", "BRIDGE_PI_BIN"]
            .into_iter()
            .filter(|name| {
                self.channel == Channel::Dev && !config.env.iter().any(|(key, _)| key == *name)
            })
            .map(|name| format!("UnsetEnvironment={name}\n"))
            .collect::<String>();
        format!(
            "[Unit]\n\
             Description=Build bridge (device daemon)\n\
             After=network-online.target\n\
             \n\
             [Service]\n\
             ExecStart={binary} serve\n\
             Restart=on-failure\n\
             RestartSec=5\n\
             TimeoutStopSec={stop_timeout}\n\
             CPUWeight=500\n\
             {environment}{unset_harnesses}\
             StandardOutput=append:{stdout}\n\
             StandardError=append:{stderr}\n\
             \n\
             [Install]\n\
             WantedBy=default.target\n",
            stdout = stdout_log.display(),
            stderr = stderr_log.display(),
            stop_timeout = crate::resume::STOP_TIMEOUT_SECS,
        )
    }

    /// The reload has to land before the enable, or systemd enables the unit it
    /// read last time. The agents' slices are weighted before the bridge
    /// starts, so the first agent it spawns already runs behind the user's
    /// apps; the ceiling is sized from this machine's RAM.
    fn activate(&self, _ctx: &ServiceContext, _unit_path: &Path) -> Vec<ShellCommand> {
        activation_commands(self.unit_name(), crate::priority::physical_memory_bytes())
    }

    /// Both tolerated: uninstalling a unit that was never enabled still has to
    /// remove the file. The agents' slices keep their settings: a reinstalled
    /// bridge's agents run under them again.
    fn deactivate(&self, _ctx: &ServiceContext, _unit_path: &Path) -> Vec<ShellCommand> {
        vec![
            ShellCommand::tolerated(
                "systemctl",
                &["--user", "disable", "--now", self.unit_name()],
            ),
            ShellCommand::tolerated("systemctl", &["--user", "daemon-reload"]),
        ]
    }

    async fn after_install(&self, ctx: &ServiceContext, skip_linger: bool) -> Option<InstallNote> {
        Some(linger_note(&ctx.uid, skip_linger).await)
    }

    fn after_uninstall_note(&self) -> Option<&'static str> {
        Some("Left lingering unchanged because other user services may rely on it.")
    }
}

// One deadline covers both reads, the change and any account lookup.
// A timeout can leave the final state unknown, even after an initial "no".
async fn linger_note(uid: &str, skip: bool) -> InstallNote {
    let limit = std::time::Duration::from_secs(5);
    match tokio::time::timeout(limit, check_linger(uid, skip)).await {
        Ok(Some(note)) => note,
        _ => InstallNote::Warning(
            "Warning: couldn't check whether the bridge will keep running after logout.\n    Check with: loginctl show-user \"$USER\" -p Linger".into(),
        ),
    }
}

async fn check_linger(uid: &str, skip: bool) -> Option<InstallNote> {
    const TURN_OFF: &str = "    To turn it off, run: loginctl disable-linger";
    let show = ["--no-ask-password", "show-user", uid, "-p", "Linger"];
    match read_command("loginctl", &show).await?.trim() {
        "Linger=yes" => {
            let unchanged = if skip { " --skip-linger left it alone." } else { "" };
            return Some(InstallNote::Info(format!(
                "Keep running after logout: already on.{unchanged}\n{TURN_OFF}"
            )));
        }
        "Linger=no" if skip => return Some(InstallNote::Info(
            "Keep running after logout: skipped, as you asked.\n    The bridge will stop when you log out. To change that, run:\n    loginctl enable-linger".into(),
        )),
        "Linger=no" => {}
        _ => return None,
    }

    // Even a failed request can race another change. Report only the readback.
    let _ = read_command("loginctl", &["--no-ask-password", "enable-linger"]).await;
    match read_command("loginctl", &show).await?.trim() {
        "Linger=yes" => Some(InstallNote::Info(format!(
            "Keep running after logout: turned on.\n{TURN_OFF}"
        ))),
        "Linger=no" => Some(denied_note().await),
        _ => None,
    }
}

async fn denied_note() -> InstallNote {
    // The command is advice only. Never run sudo, trust $USER, or interpolate
    // shell metacharacters from a directory service into a pasteable command.
    let name = read_command("id", &["-un"]).await.unwrap_or_default();
    let username = name.trim();
    let username = if !username.is_empty()
        && !username.starts_with('-')
        && username.len() <= 48
        && username
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-@".contains(&b))
    {
        username
    } else {
        r#""$(id -un)""#
    };
    InstallNote::Warning(format!(
        "Warning: couldn't keep the bridge running after logout.\n    The bridge will stop when you log out. To fix that, run:\n    sudo loginctl enable-linger {username}"
    ))
}

async fn read_command(program: &str, args: &[&str]) -> Option<String> {
    let output = tokio::process::Command::from(crate::core_dump::command(program))
        .args(args)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    output.status.success().then_some(())?;
    String::from_utf8(output.stdout).ok()
}

/// `activate`, given the machine's `MemTotal` in KiB (`None` when unknown).
/// The slice properties are best effort: an older systemd, or a machine
/// without user slices, still gets a working bridge, told why its agents are
/// not deprioritised.
fn activation_commands(unit_name: &str, mem_total_bytes: Option<u64>) -> Vec<ShellCommand> {
    vec![
        ShellCommand::required("systemctl", &["--user", "daemon-reload"]),
        agents_slice_priority(mem_total_bytes),
        ShellCommand::required("systemctl", &["--user", "enable", "--now", unit_name]),
        ShellCommand::required("systemctl", &["--user", "is-active", "--quiet", unit_name]),
    ]
}

/// The agents' slice, persistently: the weight that ranks every agent behind
/// the bridge and the user's apps, and a `MemoryHigh` of 75 % of RAM. No
/// `MemoryMax`: nothing is killed; above the ceiling the kernel reclaims the
/// agents' memory, page cache first. The numbers and the arguments are
/// `crate::priority`'s, which the daemon also applies for one boot at every
/// start; this is the copy that survives a reboot. A ceiling that rounds to
/// 0 MiB is left off rather than throttle every agent to a halt.
fn agents_slice_priority(mem_total_bytes: Option<u64>) -> ShellCommand {
    let args = slice_property_arguments(mem_total_bytes.filter(|bytes| *bytes >= MIB), false);
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    ShellCommand::best_effort("systemctl", &args, AGENTS_SLICE_NOT_SET)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service::fixtures::{context, sample_config};

    /// The Linux home every fixture in this module is built around.
    const HOME: &str = "/home/dev";

    #[test]
    fn dev_unit_only_inherits_pi_from_the_explicit_install_environment() {
        let mut config = sample_config(HOME);
        let dev = Systemd::for_channel(Channel::Dev);
        assert!(dev
            .render_unit(&config)
            .contains("UnsetEnvironment=BRIDGE_PI_BIN\n"));
        config
            .env
            .push(("BRIDGE_PI_BIN".into(), "/opt/native pi".into()));
        let configured = dev.render_unit(&config);
        assert!(configured.contains("Environment=\"BRIDGE_PI_BIN=/opt/native pi\"\n"));
        assert!(!configured.contains("UnsetEnvironment=BRIDGE_PI_BIN"));
        config.env.clear();
        assert!(!Systemd::default()
            .render_unit(&config)
            .contains("BRIDGE_PI_BIN"));
    }

    #[test]
    fn dev_unit_removes_stale_opencode_overrides() {
        let mut config = sample_config(HOME);
        let dev = Systemd::for_channel(Channel::Dev);
        assert!(dev
            .render_unit(&config)
            .contains("UnsetEnvironment=BRIDGE_OPENCODE_BIN\n"));
        config
            .env
            .push(("BRIDGE_OPENCODE_BIN".into(), "auto".into()));
        let configured = dev.render_unit(&config);
        assert!(configured.contains("Environment=\"BRIDGE_OPENCODE_BIN=auto\"\n"));
        assert!(!configured.contains("UnsetEnvironment=BRIDGE_OPENCODE_BIN"));
    }

    #[test]
    fn production_unit_keeps_auto_discovery_and_explicit_overrides() {
        let mut config = sample_config(HOME);
        let manager = Systemd::for_channel(Channel::Prod);
        let automatic = manager.render_unit(&config);
        for name in ["BRIDGE_PI_BIN", "BRIDGE_OPENCODE_BIN"] {
            assert!(!automatic.contains(name));
        }
        config.env.extend([
            ("BRIDGE_PI_BIN".into(), "off".into()),
            ("BRIDGE_OPENCODE_BIN".into(), "/opt/native opencode".into()),
        ]);
        let unit = manager.render_unit(&config);
        assert!(unit.contains("Environment=\"BRIDGE_PI_BIN=off\"\n"));
        assert!(unit.contains("Environment=\"BRIDGE_OPENCODE_BIN=/opt/native opencode\"\n"));
        assert!(!unit.contains("UnsetEnvironment=BRIDGE_"));
    }

    #[test]
    fn unit_path_is_the_users_systemd_dir() {
        assert_eq!(
            Systemd::default().unit_path(Path::new("/home/dev")),
            PathBuf::from("/home/dev/.config/systemd/user/build-bridge.service")
        );
    }

    #[test]
    fn unit_runs_serve_restarts_on_failure_and_logs_under_the_state_dir() {
        let unit = Systemd::default().render_unit(&sample_config(HOME));
        assert!(unit.contains("ExecStart=\"/home/dev/.local/bin/build-bridge\" serve\n"));
        assert!(unit.contains("Restart=on-failure\n"));
        assert!(unit.contains("RestartSec=5\nTimeoutStopSec=30\nCPUWeight=500\n"));
        assert!(unit.contains("StandardOutput=append:/home/dev/.build/log/bridge.log\n"));
        assert!(unit.contains("StandardError=append:/home/dev/.build/log/bridge.err.log\n"));
        assert!(unit.contains("WantedBy=default.target\n"));
    }

    /// The whole unit, byte for byte: `ExecStart=` is what `update::provenance`
    /// matches to recognise an installed bridge, and `CPUWeight=500` is the
    /// bridge's share against the user's apps (100) and the agents' slice (20)
    /// — see deploy/OPS.md, "Priority".
    #[test]
    fn unit_text_is_pinned() {
        let unit = Systemd::default().render_unit(&ServiceConfig {
            env: vec![],
            ..sample_config(HOME)
        });
        assert_eq!(
            unit,
            "[Unit]\n\
             Description=Build bridge (device daemon)\n\
             After=network-online.target\n\
             \n\
             [Service]\n\
             ExecStart=\"/home/dev/.local/bin/build-bridge\" serve\n\
             Restart=on-failure\n\
             RestartSec=5\n\
             TimeoutStopSec=30\n\
             CPUWeight=500\n\
             StandardOutput=append:/home/dev/.build/log/bridge.log\n\
             StandardError=append:/home/dev/.build/log/bridge.err.log\n\
             \n\
             [Install]\n\
             WantedBy=default.target\n"
        );
    }

    #[test]
    fn unit_carries_each_env_pair_as_its_own_environment_line() {
        let unit = Systemd::default().render_unit(&sample_config(HOME));
        assert!(unit.contains("Environment=\"BRIDGE_RELAY_URL=wss://relay.getbuild.ing\"\n"));
        assert!(unit.contains("Environment=\"BRIDGE_API_URL=https://getbuild.ing\"\n"));
    }

    /// systemd starts user services with a bare PATH too, so the pinned PATH
    /// has to arrive as an `Environment=` line like every other pair — the
    /// reason `with_install_path` is shared rather than a launchd detail.
    #[test]
    fn the_unit_carries_the_pinned_path() {
        let env = crate::service::with_install_path(vec![], || Some("/home/dev/.local/bin".into()));

        let unit = Systemd::default().render_unit(&ServiceConfig {
            env,
            ..sample_config(HOME)
        });

        assert!(
            unit.contains("Environment=\"PATH=/home/dev/.local/bin\"\n"),
            "the daemon inherits the installing shell's PATH: {unit}"
        );
    }

    #[test]
    fn unit_quotes_values_with_spaces_quotes_and_backslashes() {
        let unit = Systemd::default().render_unit(&ServiceConfig {
            env: vec![("BRIDGE_DEVICE_NAME".into(), r#"Ada's "Mac" \ desk"#.into())],
            ..sample_config(HOME)
        });
        assert!(
            unit.contains(r#"Environment="BRIDGE_DEVICE_NAME=Ada's \"Mac\" \\ desk""#),
            "the value stays one assignment: {unit}"
        );
    }

    #[test]
    fn exec_start_quotes_the_binary_path() {
        let unit = Systemd::default().render_unit(&ServiceConfig {
            binary_path: PathBuf::from("/home/dev/my tools/100% build/build-bridge"),
            ..sample_config(HOME)
        });
        assert!(
            unit.contains("ExecStart=\"/home/dev/my tools/100%% build/build-bridge\" serve\n"),
            "the installed path stays one argument, specifiers unexpanded: {unit}"
        );
    }

    #[test]
    fn unit_escapes_percent_so_systemd_expands_no_specifier() {
        let unit = Systemd::default().render_unit(&ServiceConfig {
            env: vec![("BRIDGE_DEVICE_NAME".into(), "100% mine %H".into())],
            ..sample_config(HOME)
        });
        assert!(
            unit.contains(r#"Environment="BRIDGE_DEVICE_NAME=100%% mine %%H""#),
            "the value reaches the daemon verbatim: {unit}"
        );
    }

    /// A 128 GiB machine.
    const MEM_128_GIB: u64 = 128 * 1024 * 1024 * 1024;

    #[test]
    fn activation_reloads_weights_the_agents_slice_then_enables_now() {
        assert_eq!(
            activation_commands(UNIT_NAME, Some(MEM_128_GIB)),
            vec![
                ShellCommand::required("systemctl", &["--user", "daemon-reload"]),
                ShellCommand::best_effort(
                    "systemctl",
                    &[
                        "--user",
                        "set-property",
                        "app-build_agents.slice",
                        "CPUWeight=20",
                        "MemoryHigh=98304M",
                    ],
                    AGENTS_SLICE_NOT_SET,
                ),
                ShellCommand::required(
                    "systemctl",
                    &["--user", "enable", "--now", "build-bridge.service"]
                ),
                ShellCommand::required(
                    "systemctl",
                    &["--user", "is-active", "--quiet", "build-bridge.service"]
                ),
            ]
        );
    }

    /// The installer sizes the slice from the machine it runs on.
    #[test]
    fn activate_sizes_the_agents_slice_from_this_machines_memory() {
        let ctx = context(HOME, "1000");
        let unit = Systemd::default().unit_path(&ctx.home);

        assert_eq!(
            Systemd::default().activate(&ctx, &unit),
            activation_commands(UNIT_NAME, crate::priority::physical_memory_bytes())
        );
    }

    /// A failed set-property (an older systemd, a machine without the slice) is
    /// reported and survived: the bridge itself is still a working install.
    #[test]
    fn the_agents_slice_is_best_effort_and_says_so_when_it_fails() {
        let command = agents_slice_priority(Some(MEM_128_GIB));
        assert!(command.tolerate_failure);
        assert!(command.failure_note.is_some());
    }

    /// A slice's name is its path, dash by dash: the agents' slice has to be
    /// a direct child of `app.slice`, the level the bridge's unit and the
    /// user's apps are ranked at, or its weight ranks it against nothing.
    #[test]
    fn the_agents_slice_is_a_direct_child_of_app_slice() {
        let slice = crate::priority::AGENTS_SLICE;
        let name = slice.strip_suffix(".slice").expect("a slice");
        assert_eq!(
            name.matches('-').count(),
            1,
            "{slice} nests deeper than app.slice"
        );
        assert!(name.starts_with("app-"), "{slice} is not under app.slice");
    }

    /// Without a readable MemTotal the slice still gets its CPU weight; no
    /// memory ceiling is guessed.
    #[test]
    fn an_unknown_memory_size_weights_the_slice_without_a_memory_ceiling() {
        assert_eq!(
            agents_slice_priority(None).args,
            vec![
                "--user",
                "set-property",
                "app-build_agents.slice",
                "CPUWeight=20"
            ]
        );
    }

    /// A MemoryHigh that rounds to 0 would throttle every agent to a halt, so a
    /// machine too small to have a whole MiB of headroom gets no ceiling at all.
    #[test]
    fn a_memory_ceiling_below_one_mib_is_not_set() {
        assert!(!agents_slice_priority(Some(1_000))
            .args
            .iter()
            .any(|arg| arg.starts_with("MemoryHigh=")));
    }

    /// Uninstall leaves `app-build_agents.slice` weighted: nothing here resets
    /// it, and a reinstalled bridge's agents run under it again.
    #[test]
    fn deactivation_disables_now_then_reloads_and_tolerates_failure() {
        let ctx = context(HOME, "1000");
        let unit = Systemd::default().unit_path(&ctx.home);

        assert_eq!(
            Systemd::default().deactivate(&ctx, &unit),
            vec![
                ShellCommand::tolerated(
                    "systemctl",
                    &["--user", "disable", "--now", "build-bridge.service"]
                ),
                ShellCommand::tolerated("systemctl", &["--user", "daemon-reload"]),
            ]
        );
    }
}
