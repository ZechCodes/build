use super::*;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};

fn legacy(name: &str) -> Option<String> {
    Some(
        match name {
            "BRIDGE_HTTP_ENABLED" => "true",
            "BRIDGE_HTTP_BIND" => "127.0.0.1:9443",
            "BRIDGE_HTTP_ORIGIN" => "https://device.test",
            "BRIDGE_HTTP_TLS_CERT" => "fullchain.pem",
            "BRIDGE_HTTP_TLS_KEY" => "private.pem",
            "BRIDGE_HTTP_ALLOWED_ORIGINS" => "https://app.test",
            _ => return None,
        }
        .into(),
    )
}

#[test]
fn upgrade_imports_once_and_preserves_legacy_rollback() {
    let root = crate::test_support::private_tempdir();
    let current = Connections::initialize(root.path(), legacy).unwrap();
    let active = current.active().unwrap();
    assert_eq!(current.mode, OriginMode::Personal);
    assert_eq!(active.settings.origin, "https://device.test");
    assert_eq!(
        active.settings.allowed_origins.as_ref().unwrap(),
        &["https://app.test"]
    );
    assert!(active.settings.tls_key.is_absolute());
    assert_eq!(
        fs::metadata(root.path().join(FILE))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    let again = Connections::initialize(root.path(), |_| Some("invalid".into())).unwrap();
    assert_eq!(again.direct[0].id, active.id);
    let old = HttpSettings::resolve(legacy).unwrap().unwrap();
    assert_eq!(old.origin, active.settings.origin);
    assert_eq!(old.bind, active.settings.bind);
}

#[test]
fn disabled_complete_or_partial_never_opts_into_hosted_or_reimports() {
    for complete in [true, false] {
        let root = crate::test_support::private_tempdir();
        let current = Connections::initialize(root.path(), |key| match key {
            "BRIDGE_HTTP_ENABLED" => Some("false".into()),
            "BRIDGE_HTTP_ORIGIN" => legacy(key),
            _ if complete => legacy(key),
            _ => None,
        })
        .unwrap();
        assert_eq!(current.mode, OriginMode::Personal);
        assert_eq!(current.direct.len(), usize::from(complete));
        assert!(Connections::initialize(root.path(), legacy)
            .unwrap()
            .active()
            .is_none());
    }
}

#[test]
fn hosted_stays_hosted_even_if_stray_http_vars_are_set() {
    let root = crate::test_support::private_tempdir();
    let current = Connections::initialize(root.path(), |key| {
        (key != "BRIDGE_HTTP_ORIGIN").then(|| legacy(key)).flatten()
    })
    .unwrap();
    assert_eq!(current.mode, OriginMode::Hosted);
    assert!(Connections::initialize(root.path(), legacy)
        .unwrap()
        .active()
        .is_none());
}

#[test]
fn unsafe_or_unknown_settings_never_fall_back_to_environment() {
    let root = crate::test_support::private_tempdir();
    let path = root.path().join(FILE);
    let other = root.path().join("other");
    fs::write(&other, b"{}").unwrap();
    symlink(&other, &path).unwrap();
    assert!(Connections::initialize(root.path(), legacy).is_err());
    fs::remove_file(&path).unwrap();
    Connections::initialize(root.path(), legacy).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(Connections::initialize(root.path(), legacy).is_err());
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    let mut json: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    json["version"] = 2.into();
    fs::write(&path, json.to_string()).unwrap();
    assert!(Connections::initialize(root.path(), legacy).is_err());
}

#[test]
fn concurrent_edits_and_replays_cannot_replace_the_winner() {
    let root = crate::test_support::private_tempdir();
    let mut settings = Connections::initialize(root.path(), legacy).unwrap();
    let mut other = Connections::load(root.path()).unwrap();
    settings.direct[0].enabled = false;
    settings.commit(root.path()).unwrap();
    other.direct.clear();
    assert!(other.commit(root.path()).is_err());
    assert!(settings.commit(root.path()).is_err());
    let current = Connections::initialize(root.path(), legacy).unwrap();
    assert_eq!(current.revision, 2);
    assert_eq!(current.direct.len(), 1);
    assert!(current.active().is_none());
}

#[test]
fn invalid_edits_and_interrupted_writes_leave_the_original_usable() {
    let root = crate::test_support::private_tempdir();
    let mut settings = Connections::initialize(root.path(), legacy).unwrap();
    let path = root.path().join(FILE);
    let old = fs::read(&path).unwrap();
    settings.direct.push(settings.direct[0].clone());
    assert!(settings.commit(root.path()).is_err());
    settings.direct.pop();
    settings.direct[0].settings.bind.set_port(0);
    assert!(settings.commit(root.path()).is_err());
    fs::write(root.path().join(".connections-interrupted.tmp"), b"{").unwrap();
    assert_eq!(fs::read(&path).unwrap(), old);
    assert!(Connections::load(root.path()).unwrap().active().is_some());
}

#[test]
fn invalid_enabled_import_can_be_fixed_and_retried() {
    let root = crate::test_support::private_tempdir();
    assert!(Connections::initialize(root.path(), |key| match key {
        "BRIDGE_HTTP_BIND" => None,
        _ => legacy(key),
    })
    .is_err());
    assert!(Connections::initialize(root.path(), legacy)
        .unwrap()
        .active()
        .is_some());
}

#[test]
fn startup_warns_on_legacy_changes_or_removal_only_and_never_reimports() {
    let root = crate::test_support::private_tempdir();
    let mut initial = Connections::initialize(root.path(), legacy).unwrap();
    initial.direct[0].enabled = false;
    initial.commit(root.path()).unwrap();
    let mut warnings = Vec::new();
    for field in [
        "unchanged",
        "BRIDGE_HTTP_TLS_KEY",
        "BRIDGE_HTTP_ALLOWED_ORIGINS",
        "removed",
    ] {
        let current = Connections::initialize_reporting(
            root.path(),
            |key| match field {
                "removed" => None,
                _ if key == field => Some("/secret/path.pem".into()),
                _ => legacy(key),
            },
            |message| warnings.push(message.to_owned()),
        )
        .unwrap();
        assert!(current.active().is_none());
        assert_eq!(current.revision, 2);
        if field == "unchanged" {
            assert!(warnings.is_empty());
        }
    }
    assert_eq!(warnings.len(), 3);
    assert!(warnings
        .iter()
        .all(|w| w.contains("build-bridge connections") && !w.contains("pem")));
    let hosted = crate::test_support::private_tempdir();
    Connections::initialize(hosted.path(), |_| None).unwrap();
    let saved = Connections::initialize_reporting(hosted.path(), legacy, |message| {
        warnings.push(message.to_owned())
    })
    .unwrap();
    assert_eq!(saved.mode, OriginMode::Hosted);
    assert_eq!(warnings.len(), 4);
}

#[test]
fn installation_warns_only_for_saved_settings_and_supplied_http_variables() {
    let root = crate::test_support::private_tempdir();
    let env = vec![("BRIDGE_HTTP_TLS_KEY".into(), "/secret/path.pem".into())];
    assert!(Connections::install_warning(root.path(), &env).is_none());
    Connections::initialize(root.path(), |_| None).unwrap();
    assert!(Connections::install_warning(root.path(), &[]).is_none());
    let warning = Connections::install_warning(root.path(), &env).unwrap();
    assert!(warning.contains("build-bridge connections"));
    assert!(!warning.contains("pem"));
}

#[test]
fn only_an_unsaved_hosted_first_start_survives_a_write_failure() {
    let root = crate::test_support::private_tempdir();
    fs::set_permissions(root.path(), fs::Permissions::from_mode(0o770)).unwrap();
    let saved = Connections::initialize(root.path(), |_| None).unwrap();
    assert_eq!(saved.mode, OriginMode::Hosted);
    assert_eq!(saved.revision, 0);
    assert!(!root.path().join(FILE).exists());
    assert!(Connections::initialize(root.path(), legacy).is_err());
    fs::set_permissions(root.path(), fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(
        Connections::initialize(root.path(), |_| None)
            .unwrap()
            .revision,
        1
    );
    fs::write(root.path().join(FILE), b"{").unwrap();
    assert!(Connections::initialize(root.path(), |_| None).is_err());
}

#[tokio::test(start_paused = true)]
async fn running_hosted_keeps_its_tunnel_until_a_valid_change() {
    live_read_failure(OriginMode::Hosted).await;
}

#[tokio::test(start_paused = true)]
async fn running_direct_keeps_its_listener_until_a_valid_change() {
    live_read_failure(OriginMode::Personal).await;
}

async fn live_read_failure(mode: OriginMode) {
    use std::time::Duration;
    use tokio::time::timeout;

    let root = crate::test_support::private_tempdir();
    let path = root.path().join(FILE);
    let mut saved = Connections::initialize(root.path(), |key| {
        if mode == OriginMode::Hosted {
            None
        } else {
            legacy(key)
        }
    })
    .unwrap();
    let current = live::Selection::from_settings(Ok(saved.clone()));
    let original = fs::read(&path).unwrap();
    let change = live::changed(root.path(), &current);
    tokio::pin!(change);
    fs::write(&path, b"{").unwrap();
    let startup = live::Selection::from_settings(Connections::load(root.path()));
    assert_eq!(startup.mode, OriginMode::Personal);
    assert!(startup.direct.is_empty());
    assert!(timeout(Duration::from_secs(5), &mut change).await.is_err());
    fs::remove_file(&path).unwrap();
    assert!(timeout(Duration::from_secs(3), &mut change).await.is_err());
    fs::write(&path, original).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    assert!(timeout(Duration::from_secs(3), &mut change).await.is_err());
    saved.mode = OriginMode::Personal;
    saved.direct.clear();
    saved.commit(root.path()).unwrap();
    let next = timeout(Duration::from_secs(5), change).await.unwrap();
    assert_eq!(next.mode, OriginMode::Personal);
    assert!(next.direct.is_empty());
}

#[test]
fn unsaved_hosted_start_is_a_valid_initial_selection() {
    let root = crate::test_support::private_tempdir();
    fs::set_permissions(root.path(), fs::Permissions::from_mode(0o770)).unwrap();
    let startup = live::Selection::from_settings(Connections::initialize(root.path(), |_| None));
    assert_eq!(startup.mode, OriginMode::Hosted);
}
