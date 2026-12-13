//! Pinning: a registration captures an immutable, content-addressed revision.

use super::*;
use sha2::{Digest, Sha256};

#[test]
fn revisions_are_sha256_digests_that_round_trip() {
    let fixture = Fixture::new();
    let path = fixture.write_script("handler.sh", "echo hi");
    let revision = fixture.store.pin(&path).unwrap();
    let digest: String = Sha256::digest(fs::read(&path).unwrap())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert_eq!(revision.to_string(), format!("sha256:{digest}"));
    assert_eq!(
        revision.to_string().parse::<ScriptRevision>().unwrap(),
        revision
    );
    assert_eq!(
        fixture.store.pin(&path).unwrap(),
        revision,
        "same bytes, same revision"
    );
}

#[test]
fn revision_parsing_refuses_other_forms() {
    let hex = "a".repeat(64);
    for refused in [
        hex.clone(),
        format!("sha1:{hex}"),
        format!("sha256:{}", "A".repeat(64)),
        format!("sha256:{}", "a".repeat(63)),
        format!("sha256:{}", "a".repeat(65)),
        format!("sha256:{}g", "a".repeat(63)),
        "sha256:../../etc/passwd".to_owned(),
    ] {
        assert!(refused.parse::<ScriptRevision>().is_err(), "{refused}");
    }
}

#[test]
fn changed_project_files_do_not_change_a_pinned_revision() {
    let fixture = Fixture::new();
    let path = fixture.write_script("handler.sh", "echo v1");
    let first = fixture.store.pin(&path).unwrap();

    fixture.write_script("handler.sh", "echo v2");
    assert_eq!(fixture.run(&first, &request(b"")).unwrap().text(), "v1\n");

    let second = fixture.store.pin(&path).unwrap();
    assert_ne!(first, second);
    assert_eq!(fixture.run(&second, &request(b"")).unwrap().text(), "v2\n");

    fs::remove_file(&path).unwrap();
    assert_eq!(fixture.run(&first, &request(b"")).unwrap().text(), "v1\n");
}

#[test]
fn pinning_refuses_what_is_not_a_bounded_script_file() {
    use std::os::unix::fs::symlink;
    let fixture = Fixture::new();
    let project = fixture.root().join("project");
    let target = fixture.write_script("target.sh", "echo hi");

    symlink(&target, project.join("link.sh")).unwrap();
    assert!(matches!(
        fixture.store.pin(&project.join("link.sh")),
        Err(PinError::NotRegularFile)
    ));

    assert!(matches!(
        fixture.store.pin(&project),
        Err(PinError::NotRegularFile)
    ));

    let fifo = project.join("fifo.sh");
    let fifo_path = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo_path.as_ptr(), 0o600) }, 0);
    assert!(matches!(
        fixture.store.pin(&fifo),
        Err(PinError::NotRegularFile)
    ));

    let big = project.join("big.sh");
    let mut bytes = b"#!/bin/sh\n".to_vec();
    bytes.resize(MAX_SCRIPT_BYTES as usize + 1, b'#');
    fs::write(&big, &bytes).unwrap();
    assert!(matches!(fixture.store.pin(&big), Err(PinError::TooLarge)));
    bytes.truncate(MAX_SCRIPT_BYTES as usize);
    fs::write(&big, &bytes).unwrap();
    assert!(fixture.store.pin(&big).is_ok());

    let plain = project.join("plain.txt");
    fs::write(&plain, "echo no interpreter line\n").unwrap();
    assert!(matches!(
        fixture.store.pin(&plain),
        Err(PinError::NoInterpreterLine)
    ));

    assert!(matches!(
        fixture.store.pin(&project.join("missing.sh")),
        Err(PinError::Unreadable(_))
    ));
}

#[test]
fn unknown_or_tampered_revisions_never_run() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let unknown: ScriptRevision = format!("sha256:{}", "0".repeat(64)).parse().unwrap();
    assert_eq!(
        fixture.run(&unknown, &request(b"")).unwrap_err(),
        HandlerFailure::RevisionUnavailable
    );

    let revision = fixture.pin("handler.sh", "echo original");
    let hex = revision
        .to_string()
        .trim_start_matches("sha256:")
        .to_owned();
    let pinned = fixture.root().join("handlers").join("revisions").join(hex);
    fs::set_permissions(&pinned, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(&pinned, "#!/bin/sh\necho tampered\n").unwrap();
    assert_eq!(
        fixture.run(&revision, &request(b"")).unwrap_err(),
        HandlerFailure::RevisionUnavailable
    );
}

#[test]
fn the_store_is_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let revision = fixture.pin("handler.sh", "echo hi");
    let root = fixture.root().join("handlers");
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&root), 0o700);
    assert_eq!(mode(&root.join("revisions")), 0o700);
    let hex = revision
        .to_string()
        .trim_start_matches("sha256:")
        .to_owned();
    assert_eq!(mode(&root.join("revisions").join(hex)), 0o500);
}
