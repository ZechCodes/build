use super::voice_service;
use build_bridge::config::{self, BridgeConfig};
use std::fs;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::Path;
use std::process::Command;

const ENABLED: &str =
    r#"{"enabled":true,"adapter":"edgeinstant","model":"EdgeIn-Omni-2B-INT8","port":18611}"#;
/// Set only for the child process whose log is read.
const LOGGED_HOME: &str = "BUILD_VOICE_TEST_HOME";

fn private_home() -> tempfile::TempDir {
    tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap()
}

fn bridge(channel: &str, home: &Path) -> BridgeConfig {
    config::resolve(
        |key| (key == "BRIDGE_CHANNEL").then(|| channel.into()),
        home,
    )
    .unwrap()
}

fn create_state_root(config: &BridgeConfig) {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&config.state_root)
        .unwrap();
}

fn write(config: &BridgeConfig, text: &str, mode: u32) {
    create_state_root(config);
    let path = config.state_root.join("voice.json");
    fs::write(&path, text).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
}

#[test]
fn every_channel_reads_its_own_voice_json_under_the_same_checks() {
    for channel in ["prod", "dev"] {
        let home = private_home();
        let config = bridge(channel, home.path());
        let model = || voice_service(&config).legacy_model();

        assert_eq!(model(), None, "{channel} without a file");
        write(&config, ENABLED, 0o600);
        assert_eq!(model().as_deref(), Some("EdgeIn-Omni-2B-INT8"), "{channel}");
        write(&config, ENABLED, 0o640);
        assert_eq!(model(), None, "{channel} with a file its group can read");
        write(&config, r#"{"enabled":false}"#, 0o600);
        assert_eq!(model(), None, "{channel} with voice turned off");
    }
}

/// What a production bridge in `home` logs about voice as it starts. The log
/// is the process's stderr, so a child process does the reading.
fn production_log(home: &Path) -> String {
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "voice_service_tests::a_production_bridge_without_voice_json_logs_nothing",
            "--nocapture",
        ])
        .env(LOGGED_HOME, home)
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    String::from_utf8(output.stderr).unwrap()
}

#[test]
fn a_production_bridge_without_voice_json_logs_nothing() {
    if let Some(home) = std::env::var_os(LOGGED_HOME) {
        assert!(voice_service(&bridge("prod", Path::new(&home)))
            .legacy_model()
            .is_none());
        return;
    }
    let home = private_home();
    assert_eq!(production_log(home.path()), "");

    write(&bridge("prod", home.path()), ENABLED, 0o640);
    assert_eq!(
        production_log(home.path()),
        "Voice is off: voice.json was refused. Check it against the voice guide.\n"
    );
}

#[test]
fn malformed_registrations_only_log_a_fixed_warning() {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    let home = private_home();
    let config = bridge("prod", home.path());
    create_state_root(&config);
    let directory = config.state_root.join("voice.d");
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&directory)
        .unwrap();
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(directory.join("private-setting-marker.json"))
        .unwrap()
        .write_all(br#"{"secret":"private-value-marker"}"#)
        .unwrap();
    assert_eq!(
        production_log(home.path()),
        "Voice service registration refused. Check the local voice configuration.\n"
    );
}

#[test]
fn a_damaged_binding_store_only_logs_its_fixed_warning() {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    let home = private_home();
    let config = bridge("prod", home.path());
    create_state_root(&config);
    let marker = b"private-broken-store-marker";
    for name in ["voice-bindings.json", "voice-bindings-v1.json"] {
        let store = config.state_root.join(name);
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&store)
            .unwrap()
            .write_all(marker)
            .unwrap();
        assert_eq!(
            production_log(home.path()),
            "Voice service binding store refused. Check the local voice binding files.\n",
            "{name}"
        );
        assert_eq!(fs::read(&store).unwrap(), marker);
        fs::remove_file(store).unwrap();
    }
}
