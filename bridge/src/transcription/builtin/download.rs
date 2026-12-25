//! Fetches one pinned file, and keeps it only if it is exactly that file.

use super::error::InstallError;
use super::release::Pin;
use reqwest::{Client, Response, StatusCode};
use sha2::{Digest, Sha256};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::time::Duration;

const CONNECT_LIMIT: Duration = Duration::from_secs(15);
/// The longest wait for the next bytes. A slow download may take its time.
const STALL_LIMIT: Duration = Duration::from_secs(30);

pub(super) struct Downloader(Client);

impl Downloader {
    /// Over HTTPS only, through every redirect.
    pub(super) fn new() -> Result<Self, InstallError> {
        Self::with(true)
    }

    #[cfg(test)]
    pub(super) fn allowing_http() -> Self {
        Self::with(false).unwrap()
    }

    fn with(https_only: bool) -> Result<Self, InstallError> {
        Client::builder()
            .https_only(https_only)
            .connect_timeout(CONNECT_LIMIT)
            .read_timeout(STALL_LIMIT)
            .build()
            .map(Self)
            .map_err(failed)
    }

    /// Save `pin` from the folder at `url` to `path`, a new file, telling
    /// `received` how many more bytes arrived.
    pub(super) async fn fetch(
        &self,
        url: &str,
        pin: &Pin,
        path: &Path,
        received: &(dyn Fn(u64) + Send + Sync),
    ) -> Result<(), InstallError> {
        let mut answer = self.answer(&format!("{url}/{}", pin.name)).await?;
        let mut file = new_file(path)?;
        let mut digest = Sha256::new();
        let mut left = pin.bytes;
        while let Some(chunk) = answer.chunk().await.map_err(failed)? {
            left = left
                .checked_sub(chunk.len() as u64)
                .ok_or(InstallError::Changed)?;
            digest.update(&chunk);
            file.write_all(&chunk)?;
            received(chunk.len() as u64);
        }
        if left != 0 || format!("{:x}", digest.finalize()) != pin.sha256 {
            return Err(InstallError::Changed);
        }
        tokio::task::block_in_place(|| file.sync_all())?;
        Ok(())
    }

    async fn answer(&self, url: &str) -> Result<Response, InstallError> {
        let request = self.0.get(url).header("User-Agent", "build-bridge");
        let answer = request.send().await.map_err(failed)?;
        match answer.status() {
            // It was there when it was pinned.
            StatusCode::NOT_FOUND | StatusCode::GONE => Err(InstallError::Changed),
            _ => answer.error_for_status().map_err(failed),
        }
    }
}

fn new_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

fn failed(error: reqwest::Error) -> InstallError {
    InstallError::Download(error.without_url().to_string())
}

#[cfg(test)]
mod tests {
    use super::super::fixture::serve;
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use wiremock::{MockServer, ResponseTemplate};

    const PIN: Pin = Pin {
        name: "file",
        bytes: 5,
        sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    };

    async fn fetched(answer: ResponseTemplate) -> (Result<Vec<u8>, InstallError>, u64) {
        let server = MockServer::start().await;
        serve(&server, "file", answer).await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file");
        let received = AtomicU64::new(0);
        let count = |bytes| {
            received.fetch_add(bytes, Ordering::Relaxed);
        };
        let result = Downloader::allowing_http()
            .fetch(&server.uri(), &PIN, &path, &count)
            .await;
        let saved = result.map(|()| std::fs::read(&path).unwrap());
        (saved, received.into_inner())
    }

    fn body(contents: &str) -> ResponseTemplate {
        ResponseTemplate::new(200).set_body_string(contents)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn exactly_the_pinned_file_is_kept() {
        let (saved, received) = fetched(body("hello")).await;
        assert_eq!(saved.unwrap(), b"hello");
        assert_eq!(received, 5);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn another_file_a_longer_or_shorter_one_and_none_have_changed() {
        let gone = ResponseTemplate::new(404);
        for answer in [body("jello"), body("hello!"), body("hell"), gone] {
            assert_eq!(fetched(answer).await.0, Err(InstallError::Changed));
        }
        let message = InstallError::Changed.to_string();
        assert!(message.contains("has changed"));
        assert!(message.contains("your own transcription server or command"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_failing_server_is_a_failed_download_that_names_no_address() {
        let (saved, _) = fetched(ResponseTemplate::new(503)).await;
        let Err(InstallError::Download(reason)) = saved else {
            panic!("{saved:?}");
        };
        assert!(!reason.contains("127.0.0.1"), "{reason}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn plain_http_is_refused() {
        let server = MockServer::start().await;
        serve(&server, "file", body("hello")).await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file");
        let fetched = Downloader::new()
            .unwrap()
            .fetch(&server.uri(), &PIN, &path, &|_| {})
            .await;
        assert!(matches!(fetched, Err(InstallError::Download(_))));
        assert!(server.received_requests().await.unwrap().is_empty());
        assert!(!path.exists());
    }
}
