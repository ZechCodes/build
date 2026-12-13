//! Credentials the daemon holds in its environment never reach a script.
//!
//! The variables are planted in a child copy of this test binary, so this
//! process's environment (shared with every other test) is never changed.

use super::*;

const PROBE_MARKER: &str = "BUILD_WEBHOOK_CREDENTIAL_PROBE";

const PLANTED: [&str; 12] = [
    "BRIDGE_IDENTITY_FILE",
    "BRIDGE_DEVICE_ID",
    "BRIDGE_IDENTITY_PRIV",
    "BRIDGE_TRANSPORT_PRIV",
    "BRIDGE_TRANSPORT_PUB",
    "BRIDGE_SECRET_SOCKET",
    "BRIDGE_SECRET_TOKEN",
    "ANTHROPIC_API_KEY",
    "GITHUB_TOKEN",
    "SSH_AUTH_SOCK",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
];

fn planted_value(name: &str) -> String {
    format!("planted-{}", name.to_ascii_lowercase())
}

#[test]
fn credentials_in_the_daemon_environment_never_reach_a_script() {
    let mut probe = std::process::Command::new(std::env::current_exe().unwrap());
    probe
        .args([
            "--exact",
            "webhook_handler::tests::credentials::probe_with_planted_credentials",
            "--ignored",
            "--test-threads=1",
        ])
        .env(PROBE_MARKER, "1");
    for name in PLANTED {
        probe.env(name, planted_value(name));
    }
    let output = probe.output().unwrap();
    let report = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success(), "{report}");
    assert!(
        report.contains("1 passed"),
        "the probe did not run: {report}"
    );
}

#[test]
#[ignore = "run by credentials_in_the_daemon_environment_never_reach_a_script"]
fn probe_with_planted_credentials() {
    assert_eq!(std::env::var(PROBE_MARKER).as_deref(), Ok("1"));
    for name in PLANTED {
        assert_eq!(
            std::env::var(name).unwrap(),
            planted_value(name),
            "not planted"
        );
    }
    let fixture = Fixture::new();
    let environment = fixture.output_of("env").unwrap();
    for name in PLANTED {
        assert!(
            !environment.contains(&format!("{name}=")),
            "{name} reached the script"
        );
        assert!(
            !environment.contains(&planted_value(name)),
            "{name}'s value reached the script"
        );
    }
}
