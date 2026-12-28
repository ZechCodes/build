use super::*;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use tempfile::tempdir;

fn voice(name: &str, endpoint: Endpoint) -> VoiceConfig {
    VoiceConfig {
        model: name.into(),
        endpoint,
    }
}

#[test]
fn a_missing_state_root_is_quiet_while_the_registry_is_empty() {
    let home = tempdir().unwrap();
    let root = home.path().join("missing");
    let mut store = Bindings::load(&root).unwrap();
    assert!(store
        .reconcile(&BTreeMap::new(), |_| false)
        .unwrap()
        .is_empty());
    assert!(!root.exists());
}

#[test]
fn a_restored_state_root_does_not_restore_bindings_retired_while_it_was_missing() {
    let home = tempdir().unwrap();
    let root = home.path().join("state");
    fs::create_dir(&root).unwrap();
    let entries = BTreeMap::from([("desk".into(), voice("Desk", Endpoint::Port(18741)))]);
    let mut store = Bindings::load(&root).unwrap();
    let first = store.reconcile(&entries, |_| false).unwrap();

    let archived = home.path().join("archived");
    fs::rename(&root, &archived).unwrap();
    assert!(store
        .reconcile(&BTreeMap::new(), |_| false)
        .unwrap()
        .is_empty());
    fs::rename(archived, &root).unwrap();
    assert_ne!(
        store.reconcile(&entries, |_| false).unwrap()["desk"],
        first["desk"]
    );
}

#[test]
fn uses_independent_canonical_bindings_across_restarts_and_renames() {
    let root = tempdir().unwrap();
    let mut entries = BTreeMap::from([
        ("desk".into(), voice("Desk", Endpoint::Port(18741))),
        ("lab".into(), voice("Desk", Endpoint::Port(18741))),
        ("legacy".into(), voice("Old", Endpoint::Port(18742))),
    ]);
    let mut store = Bindings::load(root.path()).unwrap();
    let bindings = store.reconcile(&entries, |_| false).unwrap();
    assert_eq!(bindings.len(), 3);
    assert_ne!(bindings["desk"], bindings["lab"]);
    assert_ne!(bindings["desk"], bindings["legacy"]);
    for binding in bindings.values() {
        assert_eq!(binding.get_variant(), Variant::RFC4122);
        assert_eq!(binding.get_version(), Some(Version::Random));
    }
    assert_eq!(
        fs::metadata(root.path().join(FILE_NAME)).unwrap().mode() & 0o7777,
        0o600
    );
    entries.get_mut("desk").unwrap().model = "New Name".into();
    let mut store = Bindings::load(root.path()).unwrap();
    assert_eq!(store.reconcile(&entries, |_| false).unwrap(), bindings);
}

#[test]
fn endpoint_changes_and_observed_removals_rotate_independently() {
    let root = tempdir().unwrap();
    let mut entries = BTreeMap::from([
        ("desk".into(), voice("Desk", Endpoint::Port(18741))),
        ("lab".into(), voice("Lab", Endpoint::Port(18742))),
    ]);
    let mut store = Bindings::load(root.path()).unwrap();
    let initial = store.reconcile(&entries, |_| false).unwrap();
    entries.get_mut("desk").unwrap().endpoint = Endpoint::Port(18743);
    let moved = store.reconcile(&entries, |_| false).unwrap();
    assert_ne!(moved["desk"], initial["desk"]);
    assert_eq!(moved["lab"], initial["lab"]);

    let desk = entries.remove("desk").unwrap();
    assert!(!store
        .reconcile(&entries, |_| false)
        .unwrap()
        .contains_key("desk"));
    drop(store);
    entries.insert("desk".into(), desk);
    let mut store = Bindings::load(root.path()).unwrap();
    let restored = store.reconcile(&entries, |_| false).unwrap();
    assert_ne!(restored["desk"], moved["desk"]);
    assert_eq!(restored["lab"], initial["lab"]);
}

#[test]
fn an_observed_removal_during_a_write_failure_cannot_restore_its_old_binding() {
    let root = tempdir().unwrap();
    let mut entries = BTreeMap::from([("desk".into(), voice("Desk", Endpoint::Port(18741)))]);
    let mut store = Bindings::load(root.path()).unwrap();
    let first = store.reconcile(&entries, |_| false).unwrap();
    let path = root.path().join(FILE_NAME);
    fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
    assert!(store.reconcile(&entries, |_| false).is_err());
    let desk = entries.remove("desk").unwrap();
    assert!(store.reconcile(&entries, |_| false).is_err());
    entries.insert("desk".into(), desk);
    assert!(store.reconcile(&entries, |_| false).is_err());
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    let restored = store.reconcile(&entries, |_| false).unwrap();
    assert_ne!(restored["desk"], first["desk"]);
    assert_eq!(
        Bindings::load(root.path())
            .unwrap()
            .reconcile(&entries, |_| false)
            .unwrap(),
        restored
    );
}

#[test]
fn rejects_non_private_and_invalid_store() {
    let root = tempdir().unwrap();
    let entries = BTreeMap::from([("desk".into(), voice("Desk", Endpoint::Port(18741)))]);
    Bindings::load(root.path())
        .unwrap()
        .reconcile(&entries, |_| false)
        .unwrap();
    let path = root.path().join(FILE_NAME);
    let bytes = fs::read(&path).unwrap();
    fs::write(&path, "broken").unwrap();
    assert!(Bindings::load(root.path()).is_err());
    fs::write(&path, &bytes).unwrap();
    let other = root.path().join("other");
    fs::hard_link(&path, &other).unwrap();
    assert!(Bindings::load(root.path()).is_err());
    fs::remove_file(&path).unwrap();
    symlink(&other, &path).unwrap();
    assert!(Bindings::load(root.path()).is_err());
    assert_eq!(fs::read(other).unwrap(), bytes);
}

#[test]
fn equivalent_socket_spellings_keep_the_same_binding() {
    let root = tempdir().unwrap();
    let mut entries = BTreeMap::from([(
        "desk".into(),
        voice(
            "Desk",
            Endpoint::Socket("/run/user/1000/desk/service.sock".into()),
        ),
    )]);
    let first = Bindings::load(root.path())
        .unwrap()
        .reconcile(&entries, |_| false)
        .unwrap();
    entries.get_mut("desk").unwrap().endpoint =
        Endpoint::Socket("/run//user/1000/./desk/service.sock".into());
    assert_eq!(
        Bindings::load(root.path())
            .unwrap()
            .reconcile(&entries, |_| false)
            .unwrap(),
        first
    );
}
