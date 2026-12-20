use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use wiremock::{MockServer, ResponseTemplate};

use super::service::*;
use super::tests::{installer, pin, serving, tarball, PROGRAM};
use super::*;

const DEVICE: &str = "device-1";

async fn fixture(
    home: &Path,
    response: impl FnOnce(Vec<u8>) -> ResponseTemplate,
) -> (Arc<RiftInstallService>, MockServer) {
    let archive = tarball(&[("rift", PROGRAM)]);
    let server = serving(response(archive.clone())).await;
    let installer = installer(&managed_bin_dir(home), pin(&archive), &server, Ok(()));
    let service = RiftInstallService::new(
        DEVICE.into(),
        Ok(installer),
        Box::new(|| None),
        Box::new(|| None),
    );
    (Arc::new(service), server)
}

async fn settled(service: &RiftInstallService) -> RiftInstallStatus {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let status = service.status();
            if matches!(
                status.state,
                InstallState::Installed
                    | InstallState::Failed
                    | InstallState::CheckFailed
                    | InstallState::RefreshFailed
            ) {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the attempt ends")
}

#[tokio::test(flavor = "multi_thread")]
async fn duplicate_requests_share_one_attempt_and_refresh_precedes_success() {
    let home = tempfile::tempdir().unwrap();
    let (service, server) = fixture(home.path(), |archive| {
        ResponseTemplate::new(200)
            .set_body_bytes(archive)
            .set_delay(Duration::from_millis(100))
    })
    .await;
    let refreshed = Arc::new(AtomicUsize::new(0));
    let (counter, observed) = (Arc::clone(&refreshed), Arc::downgrade(&service));
    service.set_recheck(move || {
        let (counter, observed) = (Arc::clone(&counter), observed.clone());
        async move {
            let state = observed.upgrade().unwrap().status().state;
            assert_eq!(state, InstallState::Checking);
            counter.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    });
    assert_eq!(service.status().action, Some(InstallAction::Install));

    let first = service.request(DEVICE, RIFT_VERSION).unwrap();
    let second = service.request(DEVICE, RIFT_VERSION).unwrap();
    assert_eq!(first.state, InstallState::Downloading);
    assert_eq!(second.action, None);

    let done = settled(&service).await;
    assert_eq!((done.state, done.error), (InstallState::Installed, None));
    assert_eq!(done.action, None);
    assert_eq!(refreshed.load(Ordering::SeqCst), 1);
    assert_eq!(server.received_requests().await.unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_attempt_says_why_and_is_offered_again() {
    let home = tempfile::tempdir().unwrap();
    let (service, _server) = fixture(home.path(), |_| ResponseTemplate::new(503)).await;

    service.request(DEVICE, RIFT_VERSION).unwrap();
    let failed = settled(&service).await;

    assert_eq!(failed.state, InstallState::Failed);
    assert!(failed.error.unwrap().contains("could not be downloaded"));
    assert_eq!(failed.action, Some(InstallAction::Install));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_existing_rift_unsupported_machine_or_storage_is_explained_and_refused() {
    let home = tempfile::tempdir().unwrap();
    let archive = tarball(&[("rift", PROGRAM)]);
    let server = serving(ResponseTemplate::new(200).set_body_bytes(archive.clone())).await;
    let installer = || {
        let bin_dir = managed_bin_dir(home.path());
        Ok(installer(&bin_dir, pin(&archive), &server, Ok(())))
    };
    let theirs = RiftInstallService::new(
        DEVICE.into(),
        installer(),
        Box::new(|| Some("/opt/bin/rift".into())),
        Box::new(|| None),
    );
    let unsupported = RiftInstallService::new(
        DEVICE.into(),
        Err("no build for this device".into()),
        Box::new(|| None),
        Box::new(|| None),
    );
    let cannot_clone = RiftInstallService::new(
        DEVICE.into(),
        installer(),
        Box::new(|| None),
        Box::new(|| Some("ext4 storage".into())),
    );

    for (service, expected) in [
        (theirs, "/opt/bin/rift"),
        (unsupported, "no build"),
        (cannot_clone, "ext4 storage"),
    ] {
        let service = Arc::new(service);
        let status = service.status();
        assert_eq!(status.action, None);
        assert!(status.reason.unwrap().contains(expected));
        assert!(matches!(
            service.request(DEVICE, RIFT_VERSION),
            Err(RequestError::NotOffered(_))
        ));
    }
    assert!(server.received_requests().await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_confirmation_for_another_version_or_device_starts_nothing() {
    let home = tempfile::tempdir().unwrap();
    let (service, server) = fixture(home.path(), |a| {
        ResponseTemplate::new(200).set_body_bytes(a)
    })
    .await;
    assert_eq!(
        service.request(DEVICE, "0.0.1"),
        Err(RequestError::VersionChanged)
    );
    assert_eq!(
        service.request("device-2", RIFT_VERSION),
        Err(RequestError::OtherDevice)
    );
    assert_eq!(service.status().state, InstallState::Idle);
    assert!(server.received_requests().await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_recheck_keeps_the_install_and_retries_without_downloading() {
    let home = tempfile::tempdir().unwrap();
    let (service, server) = fixture(home.path(), |a| {
        ResponseTemplate::new(200).set_body_bytes(a)
    })
    .await;
    let checks = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&checks);
    service.set_recheck(move || {
        let attempt = counter.fetch_add(1, Ordering::SeqCst);
        async move {
            match attempt {
                0 => Err(RecheckError::Refresh("settings were not refreshed".into())),
                1 => Err(RecheckError::Check("the CLI did not answer".into())),
                2 => panic!("the check crashed"),
                _ => Ok(()),
            }
        }
    });
    let placed = managed_bin_dir(home.path()).join("rift");
    service.request(DEVICE, RIFT_VERSION).unwrap();

    for (state, expected) in [
        (InstallState::RefreshFailed, "settings were not refreshed"),
        (InstallState::CheckFailed, "the CLI did not answer"),
        (InstallState::CheckFailed, "stopped unexpectedly"),
    ] {
        let status = settled(&service).await;
        assert_eq!(status.state, state);
        assert_eq!(status.action, Some(InstallAction::Check));
        assert!(status.error.unwrap().contains(expected));
        assert_eq!(std::fs::read(&placed).unwrap(), PROGRAM);
        let retried = service.request(DEVICE, RIFT_VERSION).unwrap();
        assert_eq!(retried.action, None);
    }

    assert_eq!(settled(&service).await.state, InstallState::Installed);
    assert_eq!(checks.load(Ordering::SeqCst), 4);
    assert_eq!(server.received_requests().await.unwrap().len(), 1);
}
