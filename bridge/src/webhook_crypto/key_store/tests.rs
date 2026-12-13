use super::*;
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;

const DEVICE: &str = "dev-1";

fn store_in(dir: &tempfile::TempDir) -> RecipientKeyStore {
    RecipientKeyStore::new(dir.path().join("keys/webhook-recipient-keys.json"), DEVICE)
}

fn pending(publication: Publication) -> RecipientKeyRegistration {
    match publication {
        Publication::Pending(registration) => registration,
        Publication::Current(version) => panic!("expected a pending key, got current {version}"),
    }
}

#[test]
fn a_pending_key_is_persisted_before_publication_and_survives_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let first = pending(store_in(&dir).begin_publication(4, 1_000).unwrap());
    assert_eq!(first.key_version, 1);
    assert_eq!(first.device_epoch, 4);

    let again = pending(store_in(&dir).begin_publication(4, 9_000).unwrap());
    assert_eq!(
        again, first,
        "a lost reply re-sends the same key and version"
    );
}

#[test]
fn a_confirmed_key_is_current_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let registration = pending(store.begin_publication(4, 1_000).unwrap());
    store
        .confirm_publication(registration.key_version, 2_000)
        .unwrap();
    store
        .confirm_publication(registration.key_version, 3_000)
        .unwrap();

    let reopened = store_in(&dir);
    assert_eq!(
        reopened.begin_publication(4, 4_000).unwrap(),
        Publication::Current(1)
    );
}

#[test]
fn a_new_pairing_epoch_publishes_a_new_key() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    store.begin_publication(4, 1_000).unwrap();
    store.confirm_publication(1, 2_000).unwrap();

    let next = pending(store.begin_publication(5, 3_000).unwrap());
    assert_eq!((next.key_version, next.device_epoch), (2, 5));
}

#[test]
fn confirming_an_unknown_version_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let error = store_in(&dir).confirm_publication(7, 1_000).unwrap_err();
    assert!(matches!(
        error,
        KeyStoreError::Keyring(KeyringError::UnknownVersion)
    ));
}

#[test]
fn concurrent_registrations_share_one_pending_key() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(store_in(&dir));
    let handles: Vec<_> = (0..8)
        .map(|_| {
            let store = Arc::clone(&store);
            std::thread::spawn(move || pending(store.begin_publication(4, 1_000).unwrap()))
        })
        .collect();
    let versions: std::collections::BTreeSet<u64> = handles
        .into_iter()
        .map(|handle| handle.join().unwrap().key_version)
        .collect();
    assert_eq!(versions.into_iter().collect::<Vec<_>>(), vec![1]);
}

#[test]
fn the_file_and_its_directory_are_owner_only() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    store.begin_publication(4, 1_000).unwrap();
    let file = dir.path().join("keys/webhook-recipient-keys.json");
    let file_mode = std::fs::metadata(&file).unwrap().permissions().mode() & 0o777;
    let dir_mode = std::fs::metadata(file.parent().unwrap())
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!((file_mode, dir_mode), (0o600, 0o700));
}

#[test]
fn another_devices_keyring_is_refused_not_replaced() {
    let dir = tempfile::tempdir().unwrap();
    store_in(&dir).begin_publication(4, 1_000).unwrap();
    let path = dir.path().join("keys/webhook-recipient-keys.json");
    let before = std::fs::read(&path).unwrap();

    let other = RecipientKeyStore::new(path.clone(), "dev-2");
    let error = other.begin_publication(4, 2_000).unwrap_err();
    assert!(matches!(error, KeyStoreError::DeviceMismatch));
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn a_corrupt_keyring_is_refused_not_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("keys/webhook-recipient-keys.json");
    crate::private_dir::create_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, b"{not json").unwrap();

    let error = store_in(&dir).begin_publication(4, 1_000).unwrap_err();
    assert!(matches!(error, KeyStoreError::Corrupt));
    assert_eq!(std::fs::read(&path).unwrap(), b"{not json");
}

#[test]
fn debug_output_never_shows_a_private_key() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    store.begin_publication(4, 1_000).unwrap();
    let stored = store.load().unwrap().unwrap().to_stored();
    let private_key = stored.keys[0].private_key.clone();

    let shown = format!("{stored:?} {:?} {store:?}", stored.keys[0]);
    assert!(!shown.contains(&private_key), "{shown}");
    assert!(shown.contains("redacted"));
    let error = format!("{:?} {}", KeyStoreError::Corrupt, KeyStoreError::Corrupt);
    assert!(!error.contains(&private_key));
}
