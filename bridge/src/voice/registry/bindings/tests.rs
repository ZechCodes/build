use super::*;
use crate::test_support::private_tempdir;
use std::cell::Cell;
use std::fs;
use std::os::unix::fs::{symlink, DirBuilderExt, PermissionsExt};

thread_local! {
    static REFUSE_PUBLICATION: Cell<Option<&'static str>> = const { Cell::new(None) };
}

pub(super) fn publication_refused(file_name: &str) -> bool {
    matches!(REFUSE_PUBLICATION.get(), Some(refused) if refused == file_name || refused == "both")
}

fn without_publication<T>(file_name: &'static str, run: impl FnOnce() -> T) -> T {
    REFUSE_PUBLICATION.set(Some(file_name));
    let result = run();
    REFUSE_PUBLICATION.set(None);
    result
}

fn voice(name: &str, endpoint: Endpoint) -> VoiceConfig {
    VoiceConfig {
        model: name.into(),
        endpoint,
        adapter: Adapter::Edgeinstant,
    }
}

#[test]
fn a_missing_state_root_is_quiet_while_the_registry_is_empty() {
    let home = private_tempdir();
    let root = home.path().join("missing");
    let mut store = Store::load(&root, Adapter::Edgeinstant).unwrap();
    assert!(store
        .reconcile(&BTreeMap::new(), |_| false, &BTreeSet::new(), true)
        .unwrap()
        .is_empty());
    assert!(!root.exists());
}

#[test]
fn a_restored_state_root_does_not_restore_bindings_retired_while_it_was_missing() {
    let home = private_tempdir();
    let root = home.path().join("state");
    fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
    let entries = BTreeMap::from([("desk".into(), voice("Desk", Endpoint::Port(18741)))]);
    let mut store = Store::load(&root, Adapter::Edgeinstant).unwrap();
    let first = store
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .unwrap();

    let archived = home.path().join("archived");
    fs::rename(&root, &archived).unwrap();
    assert!(store
        .reconcile(&BTreeMap::new(), |_| false, &BTreeSet::new(), true)
        .unwrap()
        .is_empty());
    fs::rename(archived, &root).unwrap();
    assert_ne!(
        store
            .reconcile(&entries, |_| false, &BTreeSet::new(), true)
            .unwrap()["desk"],
        first["desk"]
    );
}

#[test]
fn uses_independent_canonical_bindings_across_restarts_and_renames() {
    let root = private_tempdir();
    let mut entries = BTreeMap::from([
        ("desk".into(), voice("Desk", Endpoint::Port(18741))),
        ("lab".into(), voice("Desk", Endpoint::Port(18741))),
        ("legacy".into(), voice("Old", Endpoint::Port(18742))),
    ]);
    let mut store = Store::load(root.path(), Adapter::Edgeinstant).unwrap();
    let bindings = store
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .unwrap();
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
    let mut store = Store::load(root.path(), Adapter::Edgeinstant).unwrap();
    assert_eq!(
        store
            .reconcile(&entries, |_| false, &BTreeSet::new(), true)
            .unwrap(),
        bindings
    );
}

#[test]
fn endpoint_changes_and_observed_removals_rotate_independently() {
    let root = private_tempdir();
    let mut entries = BTreeMap::from([
        ("desk".into(), voice("Desk", Endpoint::Port(18741))),
        ("lab".into(), voice("Lab", Endpoint::Port(18742))),
    ]);
    let mut store = Store::load(root.path(), Adapter::Edgeinstant).unwrap();
    let initial = store
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .unwrap();
    entries.get_mut("desk").unwrap().endpoint = Endpoint::Port(18743);
    let moved = store
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .unwrap();
    assert_ne!(moved["desk"], initial["desk"]);
    assert_eq!(moved["lab"], initial["lab"]);

    let desk = entries.remove("desk").unwrap();
    assert!(!store
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .unwrap()
        .contains_key("desk"));
    drop(store);
    entries.insert("desk".into(), desk);
    let mut store = Store::load(root.path(), Adapter::Edgeinstant).unwrap();
    let restored = store
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .unwrap();
    assert_ne!(restored["desk"], moved["desk"]);
    assert_eq!(restored["lab"], initial["lab"]);
}

#[test]
fn an_observed_removal_during_a_write_failure_cannot_restore_its_old_binding() {
    let root = private_tempdir();
    let mut entries = BTreeMap::from([("desk".into(), voice("Desk", Endpoint::Port(18741)))]);
    let mut store = Store::load(root.path(), Adapter::Edgeinstant).unwrap();
    let first = store
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .unwrap();
    let path = root.path().join(FILE_NAME);
    fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
    assert!(store
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .is_err());
    let desk = entries.remove("desk").unwrap();
    assert!(store
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .is_err());
    entries.insert("desk".into(), desk);
    assert!(store
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .is_err());
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    let restored = store
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .unwrap();
    assert_ne!(restored["desk"], first["desk"]);
    assert_eq!(
        Store::load(root.path(), Adapter::Edgeinstant)
            .unwrap()
            .reconcile(&entries, |_| false, &BTreeSet::new(), true)
            .unwrap(),
        restored
    );
}

#[test]
fn rejects_non_private_and_invalid_store() {
    let root = private_tempdir();
    let entries = BTreeMap::from([("desk".into(), voice("Desk", Endpoint::Port(18741)))]);
    Store::load(root.path(), Adapter::Edgeinstant)
        .unwrap()
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .unwrap();
    let path = root.path().join(FILE_NAME);
    let bytes = fs::read(&path).unwrap();
    fs::set_permissions(root.path(), fs::Permissions::from_mode(0o770)).unwrap();
    assert!(Store::load(root.path(), Adapter::Edgeinstant).is_err());
    fs::set_permissions(root.path(), fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(&path, "broken").unwrap();
    assert!(Store::load(root.path(), Adapter::Edgeinstant).is_err());
    fs::write(&path, &bytes).unwrap();
    let other = root.path().join("other");
    fs::hard_link(&path, &other).unwrap();
    assert!(Store::load(root.path(), Adapter::Edgeinstant).is_err());
    fs::remove_file(&path).unwrap();
    symlink(&other, &path).unwrap();
    assert!(Store::load(root.path(), Adapter::Edgeinstant).is_err());
    assert_eq!(fs::read(other).unwrap(), bytes);
}

#[test]
fn equivalent_socket_spellings_keep_the_same_binding() {
    let root = private_tempdir();
    let mut entries = BTreeMap::from([(
        "desk".into(),
        voice(
            "Desk",
            Endpoint::Socket("/run/user/1000/desk/service.sock".into()),
        ),
    )]);
    let first = Store::load(root.path(), Adapter::Edgeinstant)
        .unwrap()
        .reconcile(&entries, |_| false, &BTreeSet::new(), true)
        .unwrap();
    entries.get_mut("desk").unwrap().endpoint =
        Endpoint::Socket("/run//user/1000/./desk/service.sock".into());
    assert_eq!(
        Store::load(root.path(), Adapter::Edgeinstant)
            .unwrap()
            .reconcile(&entries, |_| false, &BTreeSet::new(), true)
            .unwrap(),
        first
    );
}

#[test]
fn a_switch_observed_by_a_downgraded_bridge_retires_the_old_v1_binding() {
    for (current, blocked_retirement) in [
        (Adapter::Build, false),
        (Adapter::Build, true),
        (Adapter::Edgeinstant, false),
    ] {
        let root = private_tempdir();
        let path = root.path();
        let mut config = voice("Desk", Endpoint::Port(18741));
        config.adapter = Adapter::Build;
        let mut entries = BTreeMap::from([("desk".into(), config)]);
        let (v1, fault) = Bindings::default().reconcile(path, &entries, |_| false);
        assert!(!fault);

        // The previous bridge only knows its own document. It can observe an
        // EdgeInstant registration for this ID without touching the v1 file.
        entries.get_mut("desk").unwrap().adapter = Adapter::Edgeinstant;
        let downgraded = Store::load(path, Adapter::Edgeinstant)
            .unwrap()
            .reconcile(&entries, |_| false, &BTreeSet::new(), true)
            .unwrap();
        let directory = open_root(path).unwrap().unwrap();
        let old = read_document(&directory, Adapter::Edgeinstant).unwrap();
        write_document(&directory, FILE_NAME, &old.entries, false).unwrap();
        let edge_document = fs::read(path.join(FILE_NAME)).unwrap();
        entries.get_mut("desk").unwrap().adapter = current;

        if blocked_retirement {
            let v1_document = path.join(V1_FILE_NAME);
            fs::set_permissions(&v1_document, fs::Permissions::from_mode(0o640)).unwrap();
            let (during, fault) = Bindings::default().reconcile(path, &entries, |_| false);
            assert!(fault);
            assert!(!during.contains_key("desk"));
            let pending = Store::load(path, Adapter::Edgeinstant).unwrap();
            assert!(pending.associations.contains_key("desk"));
            fs::set_permissions(v1_document, fs::Permissions::from_mode(0o600)).unwrap();
        }

        let (upgraded, fault) = Bindings::default().reconcile(path, &entries, |_| false);
        assert!(!fault);
        assert_ne!(upgraded["desk"], v1["desk"]);
        if current == Adapter::Edgeinstant {
            assert_eq!(upgraded["desk"], downgraded["desk"]);
            assert_eq!(fs::read(path.join(FILE_NAME)).unwrap(), edge_document);
        } else {
            assert_ne!(upgraded["desk"], downgraded["desk"]);
            let edge = Store::load(path, Adapter::Edgeinstant).unwrap();
            assert!(!edge.associations.contains_key("desk"));
        }
    }
}

#[test]
fn unreadable_v1_evidence_does_not_reuse_an_edgeinstant_grant_after_restart() {
    let root = private_tempdir();
    let path = root.path();
    let mut entries = BTreeMap::from([("desk".into(), voice("Desk", Endpoint::Port(18741)))]);
    let (original, refused) = Bindings::default().reconcile(path, &entries, |_| false);
    assert!(!refused);
    fs::write(path.join(V1_FILE_NAME), "invalid").unwrap();

    entries.get_mut("desk").unwrap().adapter = Adapter::Build;
    let (during, refused) = Bindings::default().reconcile(path, &entries, |_| false);
    assert!(refused);
    assert!(!during.contains_key("desk"));
    let evidence = Store::load(path, Adapter::Edgeinstant).unwrap();
    assert_ne!(evidence.associations["desk"].binding, original["desk"]);

    entries.get_mut("desk").unwrap().adapter = Adapter::Edgeinstant;
    let (returned, refused) = Bindings::default().reconcile(path, &entries, |_| false);
    assert!(refused);
    assert_ne!(returned["desk"], original["desk"]);
}

#[test]
fn a_downgraded_bridge_can_erase_the_edgeinstant_transition_from_its_document() {
    for (keep_edge, remove_document) in [(false, false), (false, true), (true, false)] {
        let root = private_tempdir();
        let path = root.path();
        let mut config = voice("Desk", Endpoint::Port(18741));
        config.adapter = Adapter::Build;
        let mut entries = BTreeMap::from([("desk".into(), config)]);
        if keep_edge {
            entries.insert("lab".into(), voice("Lab", Endpoint::Port(18742)));
        }
        let (original, refused) = Bindings::default().reconcile(path, &entries, |_| false);
        assert!(!refused);
        assert!(edge_history(path).unwrap());
        assert_eq!(
            Bindings::default().reconcile(path, &entries, |_| false).0,
            original
        );
        let edge = Store::load(path, Adapter::Edgeinstant).unwrap();
        assert_eq!(edge.associations.len(), usize::from(keep_edge));
        let mut during = edge.associations.clone();
        let desk = voice("Desk", Endpoint::Port(18741));
        during.insert("desk".into(), Association::for_config(&desk, None));
        let directory = open_root(path).unwrap().unwrap();
        write_document(&directory, FILE_NAME, &during, false).unwrap();
        write_document(&directory, FILE_NAME, &edge.associations, false).unwrap();
        if remove_document {
            fs::remove_file(path.join(FILE_NAME)).unwrap();
        }
        assert!(!edge_history(path).unwrap());
        let (upgraded, refused) = Bindings::default().reconcile(path, &entries, |_| false);
        assert!(!refused);
        assert_ne!(upgraded["desk"], original["desk"]);
        assert_eq!(upgraded.get("lab"), original.get("lab"));
        assert_eq!(
            Bindings::default().reconcile(path, &entries, |_| false).0,
            upgraded
        );
    }
}

#[test]
fn retirement_failure_cannot_mark_unverified_edgeinstant_history() {
    let root = private_tempdir();
    let path = root.path();
    let mut config = voice("Desk", Endpoint::Port(18741));
    config.adapter = Adapter::Build;
    let entries = BTreeMap::from([
        ("desk".into(), config),
        ("lab".into(), voice("Lab", Endpoint::Port(18742))),
    ]);
    let (original, refused) = Bindings::default().reconcile(path, &entries, |_| false);
    assert!(!refused);
    let edge = Store::load(path, Adapter::Edgeinstant).unwrap();
    let directory = open_root(path).unwrap().unwrap();
    write_document(&directory, FILE_NAME, &edge.associations, false).unwrap();
    let edge_document = fs::read(path.join(FILE_NAME)).unwrap();
    let (unavailable, refused) = without_publication(V1_FILE_NAME, || {
        Bindings::default().reconcile(path, &entries, |_| false)
    });
    assert!(refused);
    assert_eq!(unavailable.get("lab"), original.get("lab"));
    assert!(!unavailable.contains_key("desk"));
    assert_eq!(fs::read(path.join(FILE_NAME)).unwrap(), edge_document);
    assert!(!edge_history(path).unwrap());
    let old = read_document(&directory, Adapter::Build).unwrap();
    assert_eq!(old.entries["desk"].binding, original["desk"]);

    let (upgraded, refused) = Bindings::default().reconcile(path, &entries, |_| false);
    assert!(!refused);
    assert_ne!(upgraded["desk"], original["desk"]);
    assert_eq!(upgraded.get("lab"), original.get("lab"));
    assert!(edge_history(path).unwrap());
}

#[test]
fn failed_v1_retirement_on_an_adapter_switch_cannot_revive_a_binding_across_restart() {
    check_failed_v1_retirement(Some(voice("Desk", Endpoint::Port(18741))));
}

#[test]
fn failed_v1_retirement_on_an_endpoint_switch_cannot_revive_a_binding_across_restart() {
    check_failed_v1_retirement(Some(build_voice("Desk", 18742)));
}

#[test]
fn failed_v1_retirement_on_removal_cannot_revive_a_binding_across_restart() {
    check_failed_v1_retirement(None);
}

fn check_failed_v1_retirement(replacement: Option<VoiceConfig>) {
    let root = private_tempdir();
    let path = root.path();
    let mut entries = BTreeMap::from([
        ("desk".into(), build_voice("Desk", 18741)),
        ("lab".into(), voice("Lab", Endpoint::Port(18743))),
        ("other".into(), build_voice("Other", 18744)),
    ]);
    let mut bindings = Bindings::default();
    let (original, refused) = bindings.reconcile(path, &entries, |_| false);
    assert!(!refused);
    assert!(edge_history(path).unwrap());

    let previous = entries.remove("desk").unwrap();
    if let Some(replacement) = replacement {
        entries.insert("desk".into(), replacement);
    }
    let (retiring, refused) = without_publication(V1_FILE_NAME, || {
        bindings.reconcile(path, &entries, |_| false)
    });
    assert!(refused);
    assert_eq!(retiring.get("lab"), original.get("lab"));
    assert_eq!(retiring.get("other"), original.get("other"));
    assert!(!retiring.contains_key("desk"));
    let disarmed = !edge_history(path).unwrap();
    let dir = open_root(path).unwrap().unwrap();
    let persisted = read_document(&dir, Adapter::Build).unwrap();
    assert_eq!(persisted.entries["desk"].binding, original["desk"]);

    entries.insert("desk".into(), previous);
    let (restarted, refused) = Bindings::default().reconcile(path, &entries, |_| false);
    assert!(!refused);
    assert_ne!(restarted["desk"], original["desk"]);
    assert!(disarmed);
    assert_eq!(restarted.get("lab"), original.get("lab"));
    assert!(edge_history(path).unwrap());
}

#[test]
fn failed_disarm_still_publishes_a_v1_retirement_without_a_replacement() {
    let root = private_tempdir();
    let path = root.path();
    let mut entries = BTreeMap::from([
        ("desk".into(), build_voice("Desk", 18741)),
        ("lab".into(), voice("Lab", Endpoint::Port(18743))),
    ]);
    let mut bindings = Bindings::default();
    let (original, refused) = bindings.reconcile(path, &entries, |_| false);
    assert!(!refused);
    let marked_edge = fs::read(path.join(FILE_NAME)).unwrap();

    entries.get_mut("desk").unwrap().endpoint = Endpoint::Port(18742);
    let (during, refused) =
        without_publication(FILE_NAME, || bindings.reconcile(path, &entries, |_| false));
    assert!(!during.contains_key("desk"));
    assert!(refused);
    assert_eq!(during.get("lab"), original.get("lab"));
    assert_eq!(fs::read(path.join(FILE_NAME)).unwrap(), marked_edge);
    let dir = open_root(path).unwrap().unwrap();
    let persisted = read_document(&dir, Adapter::Build).unwrap();
    assert!(!persisted.entries.contains_key("desk"));

    entries.get_mut("desk").unwrap().endpoint = Endpoint::Port(18741);
    let (restarted, refused) = Bindings::default().reconcile(path, &entries, |_| false);
    assert!(!refused);
    assert_ne!(restarted["desk"], original["desk"]);
    assert_eq!(restarted.get("lab"), original.get("lab"));
}

#[test]
fn a_failed_dual_retirement_holds_until_the_next_successful_save() {
    let root = private_tempdir();
    let path = root.path();
    let original_config = build_voice("Desk", 18741);
    let mut entries = BTreeMap::from([
        ("desk".into(), original_config.clone()),
        ("other".into(), voice("Other", Endpoint::Port(18743))),
    ]);
    let mut bindings = Bindings::default();
    let (original, refused) = bindings.reconcile(path, &entries, |_| false);
    assert!(!refused);
    let (mut restarted, _) = Bindings::default().reconcile(path, &entries, |_| false);
    assert_eq!(restarted, original);

    without_publication("both", || {
        entries.insert("desk".into(), build_voice("Desk", 18742));
        let (while_moved, refused) = bindings.reconcile(path, &entries, |_| false);
        assert!(refused);
        assert!(!while_moved.contains_key("desk"));

        entries.insert("desk".into(), original_config);
        let (while_restored, refused) = bindings.reconcile(path, &entries, |_| false);
        assert!(refused);
        assert!(!while_restored.contains_key("desk"));
        assert_eq!(while_restored.get("other"), original.get("other"));
    });

    // The documents are unchanged after both publications failed. A fresh
    // process can recover the last saved settings for the same registration.
    (restarted, _) = Bindings::default().reconcile(path, &entries, |_| false);
    assert_eq!(restarted, original);

    let (recovered, refused) = bindings.reconcile(path, &entries, |_| false);
    assert!(!refused);
    assert_ne!(recovered["desk"], original["desk"]);
    assert_eq!(recovered.get("other"), original.get("other"));
    let (stable, refused) = Bindings::default().reconcile(path, &entries, |_| false);
    assert!(!refused);
    assert_eq!(stable, recovered);
}

#[test]
fn adding_a_v1_registration_and_a_temporary_refusal_do_not_disarm_history() {
    let root = private_tempdir();
    let path = root.path();
    let mut entries = BTreeMap::from([("desk".into(), build_voice("Desk", 18741))]);
    let mut bindings = Bindings::default();
    let (original, refused) = bindings.reconcile(path, &entries, |_| false);
    assert!(!refused);
    let edge = fs::read(path.join(FILE_NAME)).unwrap();

    entries.insert("lab".into(), build_voice("Lab", 18742));
    let (more, refused) =
        without_publication(FILE_NAME, || bindings.reconcile(path, &entries, |_| false));
    assert!(!refused);
    assert_eq!(more.get("desk"), original.get("desk"));
    assert!(more.contains_key("lab"));

    let desk = entries.remove("desk").unwrap();
    let (during, refused) = without_publication(FILE_NAME, || {
        bindings.reconcile(path, &entries, |id| id == "desk")
    });
    assert!(!refused);
    assert_eq!(during.get("lab"), more.get("lab"));
    assert!(!during.contains_key("desk"));
    assert_eq!(fs::read(path.join(FILE_NAME)).unwrap(), edge);

    entries.insert("desk".into(), desk);
    let (restarted, refused) = Bindings::default().reconcile(path, &entries, |_| false);
    assert!(!refused);
    assert_eq!(restarted, more);
}

fn build_voice(name: &str, port: u16) -> VoiceConfig {
    let mut config = voice(name, Endpoint::Port(port));
    config.adapter = Adapter::Build;
    config
}

#[test]
fn an_unwritable_edge_history_leaves_a_legacy_association_usable() {
    let root = private_tempdir();
    let path = root.path();
    let mut entries = BTreeMap::from([("legacy".into(), voice("Legacy", Endpoint::Port(18741)))]);
    let mut bindings = Bindings::default();
    let (original, refused) = bindings.reconcile(path, &entries, |_| false);
    assert!(!refused);
    let edge_document = fs::read(path.join(FILE_NAME)).unwrap();
    assert!(!edge_history(path).unwrap());

    let mut config = voice("Desk", Endpoint::Port(18742));
    config.adapter = Adapter::Build;
    entries.insert("desk".into(), config);
    let (during, refused) =
        without_publication(FILE_NAME, || bindings.reconcile(path, &entries, |_| false));
    assert!(refused);
    assert_eq!(during, original);
    assert_eq!(fs::read(path.join(FILE_NAME)).unwrap(), edge_document);
    assert!(!path.join(V1_FILE_NAME).exists());

    let (after, refused) = bindings.reconcile(path, &entries, |_| false);
    assert!(!refused);
    assert_eq!(after.get("legacy"), original.get("legacy"));
    assert!(after.contains_key("desk"));
    assert!(edge_history(path).unwrap());
}
