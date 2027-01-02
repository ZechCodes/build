use super::*;
use std::os::unix::fs::symlink;

struct Fixture {
    _root: tempfile::TempDir,
    state: PathBuf,
    cwd: PathBuf,
    scope: RecoveryScope,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let state = root.path().join("state");
        let cwd = root.path().join("checkout");
        fs::create_dir(&state).unwrap();
        fs::create_dir(&cwd).unwrap();
        Self {
            _root: root,
            state,
            cwd,
            scope: RecoveryScope {
                entity_id: "project-fixture".into(),
                agent_id: "project-fixture-worker".into(),
                conversation_id: "conversation-fixture".into(),
                thread_id: "thread-fixture".into(),
            },
        }
    }

    fn open(&self, saved: Option<&str>) -> Result<Session, Error> {
        Session::prepare(
            &self.state,
            &self.cwd,
            &self.scope.agent_id,
            &self.scope,
            saved,
        )
    }
}

#[test]
fn empty_session_has_an_exact_durable_private_identity() {
    let fixture = Fixture::new();
    let mut fresh = fixture.open(None).unwrap();
    let id = fresh.id().to_owned();
    let file = fresh.file().to_owned();
    assert!(file.is_file());
    assert_eq!(fs::metadata(&file).unwrap().mode() & 0o777, 0o600);
    assert_eq!(
        fs::metadata(file.parent().unwrap()).unwrap().mode() & 0o777,
        0o700
    );
    assert!(matches!(fixture.open(Some(&id)), Err(Error::SessionBusy)));
    // An unrelated fork can keep this descriptor open until exec.
    let _inherited = fresh.preparing.as_ref().unwrap().0.try_clone().unwrap();
    fresh.release_preparation();
    let supervisor = lock(file.parent().unwrap()).unwrap();
    drop(fresh);
    assert!(matches!(fixture.open(Some(&id)), Err(Error::SessionBusy)));
    let _inherited_supervisor = supervisor.0.try_clone().unwrap();
    drop(supervisor);

    let resumed = fixture.open(Some(&id)).unwrap();
    assert_eq!(resumed.file(), file);
    assert_eq!(resumed.id(), id);
    assert_ne!(fixture.open(None).unwrap().id(), id);
}

#[test]
fn missing_exact_session_does_not_select_another_session() {
    let mut fixture = Fixture::new();
    let original = fixture.open(None).unwrap();
    let id = original.id().to_owned();
    let file = original.file().to_owned();
    drop(original);
    let other = fixture.open(None).unwrap();
    assert_ne!(other.id(), id);
    fixture.scope.thread_id = "foreign-thread".into();
    assert!(matches!(
        fixture.open(Some(&id)),
        Err(Error::SessionIdentity)
    ));
    fixture.scope.thread_id = "thread-fixture".into();
    fs::remove_file(file).unwrap();
    assert!(matches!(
        fixture.open(Some(&id)),
        Err(Error::SessionIdentity)
    ));
}

#[test]
fn symlinks_and_mismatched_native_path_or_id_are_refused() {
    let fixture = Fixture::new();
    let original = fixture.open(None).unwrap();
    let other = fixture.open(None).unwrap();
    let id = original.id().to_owned();
    let file = original.file().to_owned();
    assert_eq!(
        original.verify(&json!({"sessionFile": other.file(), "sessionId": id})),
        Err(Error::SessionIdentity)
    );
    assert_eq!(
        original.verify(&json!({"sessionFile": file, "sessionId": other.id()})),
        Err(Error::SessionIdentity)
    );
    let _inherited = original.preparing.as_ref().unwrap().0.try_clone().unwrap();
    drop(original);
    fs::remove_file(&file).unwrap();
    symlink(other.file(), &file).unwrap();
    assert!(matches!(
        fixture.open(Some(&id)),
        Err(Error::SessionIdentity)
    ));
    fs::remove_file(&file).unwrap();
    fs::remove_file(file.with_file_name(IDENTITY_FILE)).unwrap();
    fs::remove_dir(file.parent().unwrap()).unwrap();
    symlink(other.file().parent().unwrap(), file.parent().unwrap()).unwrap();
    assert!(matches!(
        fixture.open(Some(&id)),
        Err(Error::SessionIdentity)
    ));
}
