use super::*;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::sync::LazyLock;

const GOOD: &[u8] = b"#!/bin/sh\nprintf verified\n";
static SUMS: LazyLock<String> =
    LazyLock::new(|| format!("{}  {}\n", super::super::digest(GOOD), asset_name(ARCH)));

async fn official(url: &str) -> Result<Vec<u8>, String> {
    assert_eq!(
        url,
        format!("https://github.com/cloudflare/cloudflared/releases/download/{VERSION}/cloudflared-linux-{ARCH}")
    );
    Ok(GOOD.to_vec())
}

async fn offline(_: &str) -> Result<Vec<u8>, String> {
    panic!("unexpected network access")
}

#[tokio::test]
async fn hosted_connector_downloads_only_cloudflare_and_reuses_across_bridge_versions() {
    let root = tempfile::tempdir().unwrap();
    let path = install_with(root.path(), None, SUMS.as_bytes(), official)
        .await
        .unwrap();
    assert_eq!(
        path,
        root.path()
            .join("connectors")
            .join(VERSION)
            .join(asset_name(ARCH))
    );
    assert_eq!(read_executable(&path, true).unwrap(), GOOD);
    let inode = path.metadata().unwrap().ino();
    let legacy = root.path().join("connectors/0.2.17");
    fs::create_dir(&legacy).unwrap();
    let old = legacy.join(asset_name(ARCH));
    fs::write(&old, b"old").unwrap();
    let reused = install_with(root.path(), None, SUMS.as_bytes(), offline)
        .await
        .unwrap();
    assert_eq!(reused.metadata().unwrap().ino(), inode);
    assert_eq!(fs::read(old).unwrap(), b"old");
}

#[tokio::test]
async fn hosted_connector_repairs_tampering_only_after_verified_download() {
    let root = tempfile::tempdir().unwrap();
    let path = install_with(root.path(), None, SUMS.as_bytes(), official)
        .await
        .unwrap();
    let inode = path.metadata().unwrap().ino();
    let tampered = b"#!/bin/sh\nprintf tampered\n";
    fs::write(&path, tampered).unwrap();
    let failure = install_with(root.path(), None, SUMS.as_bytes(), async |_| {
        Err("https://example.invalid/?signature=private".into())
    })
    .await
    .unwrap_err();
    assert_eq!(failure, "connector download failed");
    let failure = install_with(root.path(), None, SUMS.as_bytes(), async |_| {
        Ok(b"wrong download".to_vec())
    })
    .await
    .unwrap_err();
    assert_eq!(failure, "connector hash does not match the built-in pin");
    assert_eq!(fs::read(&path).unwrap(), tampered);
    let repaired = install_with(root.path(), None, SUMS.as_bytes(), official)
        .await
        .unwrap();
    assert_ne!(repaired.metadata().unwrap().ino(), inode);
    assert_eq!(read_executable(&repaired, true).unwrap(), GOOD);
    let child = std::process::Command::new(repaired).output().unwrap();
    assert_eq!(child.stdout, b"verified");
}

#[tokio::test]
async fn hosted_connector_repairs_permissions_and_link_count_but_refuses_symlinks() {
    let root = tempfile::tempdir().unwrap();
    let path = install_with(root.path(), None, SUMS.as_bytes(), official)
        .await
        .unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    install_with(root.path(), None, SUMS.as_bytes(), official)
        .await
        .unwrap();
    assert!(private_executable(&path.metadata().unwrap()));
    let other = root.path().join("other");
    fs::hard_link(&path, &other).unwrap();
    install_with(root.path(), None, SUMS.as_bytes(), official)
        .await
        .unwrap();
    assert_ne!(
        path.metadata().unwrap().ino(),
        other.metadata().unwrap().ino()
    );
    fs::remove_file(&path).unwrap();
    symlink(&other, &path).unwrap();
    assert!(install_with(root.path(), None, SUMS.as_bytes(), offline)
        .await
        .is_err());
    assert!(path.is_symlink());
}

#[tokio::test]
async fn hosted_connector_stages_valid_override_without_changing_source() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("operator");
    fs::write(&source, GOOD).unwrap();
    fs::set_permissions(&source, fs::Permissions::from_mode(0o755)).unwrap();
    let path = install_with(root.path(), Some(source.clone()), SUMS.as_bytes(), offline)
        .await
        .unwrap();
    assert_eq!(read_executable(&path, true).unwrap(), GOOD);
    assert_ne!(
        source.metadata().unwrap().ino(),
        path.metadata().unwrap().ino()
    );
    assert_eq!(source.metadata().unwrap().mode() & 0o777, 0o755);
}

#[test]
fn hosted_connector_has_one_pin_per_supported_linux_platform() {
    let pins = std::str::from_utf8(PINNED_SUMS).unwrap();
    assert_eq!(pins.lines().count(), 2);
    for arch in ["amd64", "arm64"] {
        let name = asset_name(arch);
        let (hash, _) = pins
            .lines()
            .filter_map(|line| line.split_once("  "))
            .find(|(_, file)| *file == name)
            .expect("missing platform pin at VERSION");
        assert_eq!(hash.len(), 64);
        assert!(hash.bytes().all(|byte| byte.is_ascii_hexdigit()));
    }
}

#[tokio::test]
async fn hosted_connector_refuses_bad_override_without_network() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("override");
    fs::write(&path, b"untrusted").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    let error = install_with(root.path(), Some(path.clone()), PINNED_SUMS, offline)
        .await
        .unwrap_err();
    assert_eq!(error, "connector hash does not match the built-in pin");
    assert_eq!(fs::read(path).unwrap(), b"untrusted");
}

#[test]
fn hosted_connector_rejects_wrong_platform_and_tampered_payload() {
    let other = asset_name(if ARCH == "amd64" { "arm64" } else { "amd64" });
    let wrong_platform = format!("{}  {other}\n", super::super::digest(GOOD));
    assert!(verify_pin(wrong_platform.as_bytes(), GOOD).is_err());
    assert!(verify_pin(PINNED_SUMS, b"tampered").is_err());
}
