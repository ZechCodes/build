use std::path::Path;
use std::sync::Mutex;

use sha2::{Digest, Sha256};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

use super::platform::{archive_for, parse_version};
use super::*;

const ASSET: &str = "rift-fixture.tar.gz";
pub(super) const PROGRAM: &[u8] = b"#!/bin/sh\nexit 0\n";

pub(super) fn tarball(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    let mut tar = tar::Builder::new(encoder);
    for (name, bytes) in entries {
        let mut header = tar::Header::new_gnu();
        header.set_size(bytes.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        tar.append_data(&mut header, name, *bytes).unwrap();
    }
    tar.into_inner().unwrap().finish().unwrap()
}

pub(super) fn pin(bytes: &[u8]) -> PinnedArchive {
    let digest = format!("{:x}", Sha256::digest(bytes));
    PinnedArchive {
        asset: ASSET,
        sha256: Box::leak(digest.into_boxed_str()),
    }
}

pub(super) async fn serving(response: ResponseTemplate) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path(format!("/{ASSET}")))
        .respond_with(response)
        .mount(&server)
        .await;
    server
}

pub(super) fn installer(
    bin: &Path,
    pin: PinnedArchive,
    server: &MockServer,
    check: Result<(), &'static str>,
) -> Installer {
    Installer::from_fixture(
        bin.to_path_buf(),
        pin,
        server.uri(),
        Box::new(move |_| check.map_err(str::to_string)),
    )
}

fn visible_files(bin: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(bin) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .filter(|name| name != ".install.lock")
        .collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread")]
async fn installs_a_verified_program_and_reports_each_phase() {
    let home = tempfile::tempdir().unwrap();
    let bin = managed_bin_dir(home.path());
    let archive = tarball(&[("rift", PROGRAM)]);
    let server = serving(ResponseTemplate::new(200).set_body_bytes(archive.clone())).await;
    let phases = Mutex::new(Vec::new());

    let installed = installer(&bin, pin(&archive), &server, Ok(()))
        .run(|phase| phases.lock().unwrap().push(phase))
        .await
        .unwrap();

    assert_eq!(installed, bin.join("rift"));
    assert_eq!(std::fs::read(&installed).unwrap(), PROGRAM);
    assert_eq!(visible_files(&bin), ["rift"]);
    assert_eq!(
        *phases.lock().unwrap(),
        [
            InstallPhase::Downloading,
            InstallPhase::Verifying,
            InstallPhase::Installing
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn an_archive_that_misses_its_pin_is_discarded() {
    let home = tempfile::tempdir().unwrap();
    let bin = managed_bin_dir(home.path());
    let served = tarball(&[("rift", b"tampered")]);
    let server = serving(ResponseTemplate::new(200).set_body_bytes(served)).await;

    let error = installer(&bin, pin(b"the expected archive"), &server, Ok(()))
        .run(|_| {})
        .await
        .unwrap_err();

    assert_eq!(error, InstallError::Integrity);
    assert!(!bin.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_download_changes_nothing_and_can_be_retried() {
    let home = tempfile::tempdir().unwrap();
    let bin = managed_bin_dir(home.path());
    let archive = tarball(&[("rift", PROGRAM)]);
    let down = serving(ResponseTemplate::new(503)).await;

    let error = installer(&bin, pin(&archive), &down, Ok(()))
        .run(|_| {})
        .await
        .unwrap_err();
    assert!(matches!(error, InstallError::Download(_)), "{error}");
    assert!(!bin.exists());

    let up = serving(ResponseTemplate::new(200).set_body_bytes(archive.clone())).await;
    installer(&bin, pin(&archive), &up, Ok(()))
        .run(|_| {})
        .await
        .unwrap();
    assert_eq!(visible_files(&bin), ["rift"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_program_without_the_needed_commands_is_not_placed() {
    let home = tempfile::tempdir().unwrap();
    let bin = managed_bin_dir(home.path());
    let archive = tarball(&[("rift", PROGRAM)]);
    let server = serving(ResponseTemplate::new(200).set_body_bytes(archive.clone())).await;

    let error = installer(&bin, pin(&archive), &server, Err("it cannot run"))
        .run(|_| {})
        .await
        .unwrap_err();

    assert_eq!(error, InstallError::Unusable("it cannot run".into()));
    assert!(visible_files(&bin).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_program_still_open_for_writing_elsewhere_is_checked_again() {
    let home = tempfile::tempdir().unwrap();
    let bin = managed_bin_dir(home.path());
    let archive = tarball(&[("rift", PROGRAM)]);
    let server = serving(ResponseTemplate::new(200).set_body_bytes(archive.clone())).await;
    let busy = std::io::Error::from_raw_os_error(libc::ETXTBSY);
    let answers = Mutex::new(vec![
        Ok(()),
        Err(format!("the Rift CLI is unavailable ({busy})")),
    ]);
    let installer = Installer::from_fixture(
        bin.clone(),
        pin(&archive),
        server.uri(),
        Box::new(move |_| answers.lock().unwrap().pop().unwrap()),
    );

    installer.run(|_| {}).await.unwrap();

    assert_eq!(visible_files(&bin), ["rift"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_existing_file_or_dangling_link_is_never_replaced() {
    let home = tempfile::tempdir().unwrap();
    let bin = managed_bin_dir(home.path());
    std::fs::create_dir_all(&bin).unwrap();
    let archive = tarball(&[("rift", PROGRAM)]);
    let server = serving(ResponseTemplate::new(200).set_body_bytes(archive.clone())).await;
    let installer = installer(&bin, pin(&archive), &server, Ok(()));

    std::fs::write(bin.join("rift"), "mine").unwrap();
    let error = installer.run(|_| {}).await.unwrap_err();
    assert!(matches!(error, InstallError::Occupied(_)), "{error}");
    assert_eq!(std::fs::read(bin.join("rift")).unwrap(), b"mine");

    std::fs::remove_file(bin.join("rift")).unwrap();
    std::os::unix::fs::symlink(home.path().join("missing"), bin.join("rift")).unwrap();
    let error = installer.run(|_| {}).await.unwrap_err();
    assert!(matches!(error, InstallError::Occupied(_)), "{error}");
    assert!(!home.path().join("missing").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_that_appears_during_the_install_is_kept() {
    let home = tempfile::tempdir().unwrap();
    let bin = managed_bin_dir(home.path());
    let archive = tarball(&[("rift", PROGRAM)]);
    let server = serving(ResponseTemplate::new(200).set_body_bytes(archive.clone())).await;
    let racing = bin.join("rift");
    let written = racing.clone();
    let installer = Installer::from_fixture(
        bin.clone(),
        pin(&archive),
        server.uri(),
        Box::new(move |_| std::fs::write(&written, "theirs").map_err(|error| error.to_string())),
    );

    let error = installer.run(|_| {}).await.unwrap_err();

    assert!(matches!(error, InstallError::Occupied(_)), "{error}");
    assert_eq!(std::fs::read(racing).unwrap(), b"theirs");
    assert_eq!(visible_files(&bin), ["rift"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_concurrent_install_is_refused_and_abandoned_staging_is_cleared() {
    let home = tempfile::tempdir().unwrap();
    let bin = managed_bin_dir(home.path());
    std::fs::create_dir_all(bin.join(".staging-old")).unwrap();
    let archive = tarball(&[("rift", PROGRAM)]);
    let server = serving(ResponseTemplate::new(200).set_body_bytes(archive.clone())).await;
    let installer = installer(&bin, pin(&archive), &server, Ok(()));

    let held = std::fs::File::create(bin.join(".install.lock")).unwrap();
    rustix::fs::flock(&held, rustix::fs::FlockOperation::LockExclusive).unwrap();
    assert_eq!(installer.run(|_| {}).await, Err(InstallError::Busy));
    assert_eq!(visible_files(&bin), [".staging-old"]);

    rustix::fs::flock(&held, rustix::fs::FlockOperation::Unlock).unwrap();
    drop(held);
    installer.run(|_| {}).await.unwrap();
    assert_eq!(visible_files(&bin), ["rift"]);
}

#[test]
fn only_an_archive_of_one_regular_rift_is_accepted() {
    assert_eq!(
        archive::sole_binary(&tarball(&[("rift", PROGRAM)])).unwrap(),
        PROGRAM
    );
    for refused in [
        tarball(&[]),
        tarball(&[("bin/rift", PROGRAM)]),
        tarball(&[("rift", PROGRAM), ("extra", b"x")]),
        b"not an archive".to_vec(),
    ] {
        assert!(archive::sole_binary(&refused).is_err());
    }
}

#[test]
fn unsupported_machines_are_told_why() {
    assert!(archive_for("linux", "x86_64", Some((2, 39))).is_ok());
    assert!(archive_for("macos", "aarch64", None).is_ok());
    assert!(archive_for("macos", "x86_64", None).is_ok());
    let old = archive_for("linux", "x86_64", Some((2, 35))).unwrap_err();
    assert!(
        old.to_string().contains("this device has glibc 2.35"),
        "{old}"
    );
    assert!(archive_for("linux", "x86_64", None).is_err());
    let arm = archive_for("linux", "aarch64", Some((2, 41))).unwrap_err();
    assert!(
        arm.to_string().contains("no build for linux on aarch64"),
        "{arm}"
    );
    assert_eq!(parse_version("2.39"), Some((2, 39)));
    assert_eq!(parse_version("unknown"), None);
}
