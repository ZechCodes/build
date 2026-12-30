//! Exercise the installer with only our fakes on PATH, including on failure.
#![cfg(target_os = "linux")]

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::Duration;

use build_bridge::identity;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn fake(home: &Path, command: &str, script: &str) {
    let file = home.join(command);
    std::fs::write(&file, format!("#!/bin/sh\n{script}\n")).unwrap();
    std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o700)).unwrap();
}

const SHOW: &str = "--no-ask-password show-user 1000 -p Linger";
const ENABLE: &str = "--no-ask-password enable-linger";

async fn run(case: &str, args: &[&str]) -> (String, String, String) {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let id = identity::generate("installer-fixture");
    identity::save(&home.join(".build/identity.json"), &id).unwrap();
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path(format!("/api/devices/{}/status", id.device_id)))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"approved": true, "owner_user_id": "owner"})),
        )
        .mount(&server)
        .await;
    fake(
        home,
        "id",
        r#"case "$1" in -un) echo builder ;; -u) echo 1000 ;; *) exit 2 ;; esac"#,
    );
    fake(
        home,
        "systemctl",
        r#"
        echo "raw service output"
        echo "raw service diagnostics" >&2
        case "$*" in
            "--user enable --now build-bridge.service")
                echo activate >> "$HOME/calls" ;;
            "--user is-active --quiet build-bridge.service")
                echo active >> "$HOME/calls"
                [ "$CASE" != inactive ] ;;
        esac
    "#,
    );
    if case != "missing" {
        fake(
            home,
            "loginctl",
            r#"
            echo "raw login diagnostics" >&2
            echo "$*" >> "$HOME/calls"
            case "$2" in
                show-user)
                    if [ "$CASE" = unreadable ] && [ -e "$HOME/enabled" ]; then
                        exit 1
                    elif [ "$CASE" = malformed ]; then
                        echo Linger=unknown
                    elif [ "$CASE" = already ] || [ -e "$HOME/enabled" ]; then
                        echo Linger=yes
                    else
                        echo Linger=no
                    fi ;;
                enable-linger)
                    case "$CASE" in
                        denied) exit 1 ;;
                        hang) exec /bin/sleep 60 ;;
                        unchanged) exit 0 ;;
                        *) : > "$HOME/enabled" ;;
                    esac ;;
                *) exit 2 ;;
            esac
        "#,
        );
    }
    let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_build-bridge"));
    command
        .env_clear()
        .env("HOME", home)
        .env("PATH", home)
        .env("BRIDGE_API_URL", server.uri())
        .env("USER", "wrong")
        .env("CASE", case)
        .args(args)
        .kill_on_drop(true);
    if case == "script" {
        command.env("BUILD_BRIDGE_INSTALLER", "1");
    }
    let output = tokio::time::timeout(Duration::from_secs(10), command.output())
        .await
        .expect("hung installer")
        .unwrap();
    let calls = std::fs::read_to_string(home.join("calls")).unwrap_or_default();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(
        output.status.success(),
        !matches!(case, "inactive" | "invalid"),
        "{stderr}"
    );
    assert!(
        !stdout.contains("raw ") && !stderr.contains("raw "),
        "{stdout}{stderr}"
    );
    (calls, stdout, stderr)
}

#[tokio::test]
async fn checks_then_enables_and_verifies_after_activation() {
    let (calls, stdout, _) = run("off", &["install-service"]).await;
    assert_eq!(
        calls,
        format!("activate\nactive\n{SHOW}\n{ENABLE}\n{SHOW}\n")
    );
    assert!(stdout.contains("turned on"), "{stdout}");
    let (calls, stdout, _) = run("already", &["install-service"]).await;
    assert_eq!(calls, format!("activate\nactive\n{SHOW}\n"));
    assert!(stdout.contains("already on"), "{stdout}");
    let (calls, _, _) = run("inactive", &["install-service"]).await;
    assert_eq!(calls, "activate\nactive\n");
}

#[tokio::test]
async fn failures_warn_and_leave_the_install_successful() {
    for case in ["denied", "unchanged"] {
        let (calls, stdout, stderr) = run(case, &["install-service"]).await;
        assert_eq!(
            calls,
            format!("activate\nactive\n{SHOW}\n{ENABLE}\n{SHOW}\n")
        );
        assert!(!stdout.contains("turned on"), "{case}: {stdout}");
        assert_eq!(stderr, "Warning: couldn't keep the bridge running after logout.\n    The bridge will stop when you log out. To fix that, run:\n    sudo loginctl enable-linger builder\n");
    }
}

#[tokio::test]
async fn unknown_state_never_claims_the_bridge_will_stop() {
    for case in ["missing", "malformed", "unreadable", "hang"] {
        let (calls, _, stderr) = run(case, &["install-service"]).await;
        if case == "malformed" {
            assert!(!calls.contains(ENABLE));
        }
        assert!(
            stderr.contains("couldn't check") && stderr.contains("loginctl show-user"),
            "{case}: {stderr}"
        );
        assert!(!stderr.contains("will stop"));
    }
}

#[tokio::test]
async fn skip_reports_existing_state_without_changing_it() {
    let args = &["install-service", "--skip-linger"];
    let (calls, stdout, _) = run("skip", args).await;
    assert_eq!(calls, format!("activate\nactive\n{SHOW}\n"));
    assert!(stdout.ends_with("Keep running after logout: skipped, as you asked.\n    The bridge will stop when you log out. To change that, run:\n    loginctl enable-linger\n"), "{stdout}");
    let (calls, stdout, _) = run("already", args).await;
    assert_eq!(calls, format!("activate\nactive\n{SHOW}\n"));
    assert!(stdout.contains("already on") && stdout.contains("--skip-linger left it alone"));
    let (_, _, stderr) = run("missing", args).await;
    assert!(stderr.contains("couldn't check") && !stderr.contains("will stop"));
}

#[tokio::test]
async fn uninstall_never_touches_lingering() {
    let (calls, stdout, _) = run("uninstall", &["uninstall-service"]).await;
    assert!(calls.is_empty());
    assert!(stdout.contains("lingering unchanged"), "{stdout}");
}

#[tokio::test]
async fn script_gets_one_step_without_a_second_install_summary() {
    let (_, stdout, stderr) = run("script", &["install-service"]).await;
    assert_eq!(
        stdout,
        "Keep running after logout: turned on.\n    To turn it off, run: loginctl disable-linger\n"
    );
    assert!(stderr.is_empty(), "{stderr}");
}

#[tokio::test]
async fn help_and_typos_do_not_install() {
    let (calls, stdout, _) = run("help", &["install-service", "--help"]).await;
    assert!(calls.is_empty());
    assert!(stdout.contains("--skip-linger") && stdout.contains("BUILD_BRIDGE_SKIP_LINGER=1"));
    assert!(
        stdout.contains("loginctl enable-linger") && stdout.contains("loginctl disable-linger")
    );
    let (calls, _, _) = run("invalid", &["install-service", "--skip-lingering"]).await;
    assert!(calls.is_empty());
}
