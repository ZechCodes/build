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
    let again = Connections::initialize(root.path(), |_| panic!("must not reimport")).unwrap();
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
