use super::*;
use serde_json::json;
use std::os::unix::fs::PermissionsExt;
use tempfile::tempdir;

const KEY: &str = "sk-transcription-secret";

fn update(value: serde_json::Value) -> SettingsUpdate {
    serde_json::from_value(value).unwrap()
}

fn with_server(
    store: &SettingsStore,
    url: &str,
    key: Option<&str>,
) -> Result<Settings, SettingsError> {
    let mut server = json!({"url": url, "model": "whisper-1"});
    if let Some(key) = key {
        server["key"] = json!(key);
    }
    store.update(update(json!({ "server": server })), false)
}

#[test]
fn starts_off_and_keeps_what_was_saved() {
    let root = tempdir().unwrap();
    let store = SettingsStore::open(root.path());
    assert_eq!(store.settings(), Settings::default());
    assert_eq!(store.settings().mode, Mode::Off);

    store
        .update(
            update(json!({
                "mode": "when_needed",
                "transcriber": "command",
                "command": {"program": "/usr/bin/whisper", "args": ["-f", "{audio}"]},
            })),
            false,
        )
        .unwrap();
    with_server(&store, "https://example.test/v1", Some(KEY)).unwrap();

    let reopened = SettingsStore::open(root.path()).settings();
    assert_eq!(reopened, store.settings());
    assert_eq!(reopened.mode, Mode::WhenNeeded);
    assert_eq!(reopened.server.key.unwrap().expose(), KEY);
}

#[test]
fn the_file_is_owner_only_and_an_unsafe_one_is_not_read() {
    let root = tempdir().unwrap();
    let store = SettingsStore::open(root.path());
    with_server(&store, "https://example.test", Some(KEY)).unwrap();
    let path = root.path().join(FILE_NAME);
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&path), 0o600);
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);

    fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
    let unsafe_file = SettingsStore::open(root.path());
    assert_eq!(unsafe_file.settings(), Settings::default());
    with_server(&unsafe_file, "https://example.test", None).unwrap();
    assert_eq!(mode(&path), 0o600);
}

#[test]
fn the_key_is_never_answered_or_printed() {
    let root = tempdir().unwrap();
    let store = SettingsStore::open(root.path());
    let settings = with_server(&store, "https://example.test", Some(KEY)).unwrap();
    let view = serde_json::to_string(&settings.view(false)).unwrap();
    assert!(view.contains(r#""key_set":true"#) && !view.contains(KEY));
    assert!(!format!("{settings:?}").contains(KEY));
    let change = update(json!({"server": {"url": "https://a.test", "model": "m", "key": KEY}}));
    assert!(!format!("{change:?}").contains(KEY));
}

#[test]
fn a_key_stays_with_its_server() {
    let root = tempdir().unwrap();
    let store = SettingsStore::open(root.path());
    let key_set = |settings: Settings| settings.view(false).server.key_set;
    assert!(key_set(
        with_server(&store, "https://a.test/v1", Some(KEY)).unwrap()
    ));
    assert!(key_set(
        with_server(&store, "https://a.test", None).unwrap()
    ));
    assert!(!key_set(
        with_server(&store, "https://b.test", None).unwrap()
    ));
    assert!(key_set(
        with_server(&store, "https://b.test", Some(KEY)).unwrap()
    ));
    assert!(!key_set(
        with_server(&store, "https://b.test", Some("")).unwrap()
    ));
}

#[test]
fn a_key_needs_https_unless_the_server_is_this_machine() {
    let root = tempdir().unwrap();
    let store = SettingsStore::open(root.path());
    for local in [
        "http://localhost:8080",
        "http://127.0.0.1:8080",
        "http://[::1]:8080",
    ] {
        assert!(with_server(&store, local, Some(KEY)).is_ok(), "{local}");
    }
    for remote in ["http://10.0.0.2:8080", "http://localhost.example.test"] {
        assert_eq!(
            with_server(&store, remote, Some(KEY)),
            Err(SettingsError::KeyNeedsHttps)
        );
        assert!(with_server(&store, remote, None).is_ok(), "{remote}");
    }
}

#[test]
fn refuses_what_cannot_work_and_leaves_the_settings_alone() {
    let root = tempdir().unwrap();
    let store = SettingsStore::open(root.path());
    for url in [
        "example.test",
        "file:///etc/passwd",
        "https://name:word@example.test",
        "https://example.test/?key=1",
        "https://example.test/#a",
        "https://exam\nple.test",
    ] {
        assert_eq!(
            with_server(&store, url, None),
            Err(SettingsError::ServerUrl),
            "{url}"
        );
    }
    assert_eq!(
        with_server(&store, "https://example.test", Some("a\r\nb")),
        Err(SettingsError::ServerKey)
    );
    let refused = |value| store.update(update(value), false).unwrap_err();
    assert_eq!(
        refused(json!({"server": {"url": "https://a.test", "model": "a\nb"}})),
        SettingsError::ServerModel
    );
    assert_eq!(
        refused(json!({"command": {"program": "whisper", "args": []}})),
        SettingsError::CommandProgram
    );
    assert_eq!(
        refused(json!({"command": {"program": "/bin/true", "args": vec![""; 65]}})),
        SettingsError::CommandArguments
    );
    assert_eq!(refused(json!({"mode": "always"})), SettingsError::NotReady);
    assert_eq!(store.settings(), Settings::default());
    assert!(!root.path().join(FILE_NAME).exists());
}

#[test]
fn the_built_in_engine_is_ready_once_it_is_installed() {
    let root = tempdir().unwrap();
    let store = SettingsStore::open(root.path());
    let choice = || update(json!({"mode": "always", "transcriber": "built_in"}));
    assert_eq!(store.update(choice(), false), Err(SettingsError::NotReady));
    let settings = store.update(choice(), true).unwrap();
    assert!(settings.view(true).ready);
    assert!(!settings.view(false).ready);
}

#[test]
fn posts_beside_the_version_the_address_names() {
    let endpoint = |url: &str| {
        ServerSettings {
            url: url.into(),
            ..ServerSettings::default()
        }
        .endpoint()
        .unwrap()
        .to_string()
    };
    for (url, expected) in [
        ("https://a.test", "https://a.test/v1/audio/transcriptions"),
        (
            "https://a.test/v1",
            "https://a.test/v1/audio/transcriptions",
        ),
        (
            "http://a.test:9/api/",
            "http://a.test:9/api/v1/audio/transcriptions",
        ),
    ] {
        assert_eq!(endpoint(url), expected);
    }
}
