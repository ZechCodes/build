//! Private local runtime sockets. Values never enter RPC or MCP dispatch.
mod stage_backend;
mod stage_socket;
use stage_backend::{SecretStageBackend, StageAdmission};
mod transport;
use super::runtime::sessions::SecretReleaseAuthority;
use super::AppState;
use crate::app::AppMutex;
use crate::secrets::{Result, SecretError, SecretService, SecretValue};
use crate::timing::LoggedAppLock;
use std::path::Path;
use std::sync::Arc;

struct ReleaseBackend {
    authority: SecretReleaseAuthority,
    service: Option<SecretService>,
}
impl transport::Backend for ReleaseBackend {
    fn release(&self, request: &transport::Request) -> Result<SecretValue> {
        let caller = self
            .authority
            .authenticate(&request.agent_id, &request.capability);
        let Some(caller) = caller else {
            if let Some(service) = &self.service {
                service.record_unauthenticated_failure();
            }
            return Err(SecretError::Unauthorized);
        };
        let service = self.service.as_ref().ok_or(SecretError::Unavailable)?;
        let result = service.release(&caller, &request.secret_id, &request.request_id, || {
            self.authority.revalidate(&caller)
        });
        if matches!(&result, Err(SecretError::Unauthorized)) {
            service.record_unauthenticated_failure();
        }
        result
    }
}

impl AppState {
    pub fn spawn_secret_release_socket(state: Arc<AppMutex>, control_path: String) {
        tokio::spawn(async move {
            let (release, stage) = super::off_the_workers(move || {
                if state.read_context().is_none() {
                    LoggedAppLock::lock(&state, "secret.release.initialize")
                        .initialize_read_context();
                }
                let app = LoggedAppLock::lock_device_read(&state, "secret.release.attach");
                let authority = app.secret_release_authority();
                let service = app.secret_service();
                let release = Arc::new(transport::Plane::new(Arc::new(ReleaseBackend {
                    authority: authority.clone(),
                    service: service.clone(),
                })));
                let stage = Arc::new(stage_socket::Plane::new(
                    Arc::new(SecretStageBackend {
                        authority,
                        service,
                        changes: app.changes.clone(),
                    }),
                    release.connections(),
                ));
                (release, stage)
            })
            .await;
            // Independently bind each listener so stage startup cannot delay get.
            let stage_path = stage_socket_path(&control_path);
            tokio::spawn(async move {
                if let Some(listener) = open_listener(&stage_path, "stage").await {
                    stage_socket::serve(listener, stage).await;
                }
            });
            if let Some(listener) =
                open_listener(&format!("{control_path}.secrets"), "release").await
            {
                transport::serve(listener, release).await;
            }
        });
    }
}

pub(super) fn stage_socket_path(control_path: &str) -> String {
    format!("{control_path}.stage")
}

async fn open_listener(path: &str, purpose: &'static str) -> Option<tokio::net::UnixListener> {
    let path = Path::new(path);
    // Check the platform's sun_path limit without logging configured paths.
    let valid = std::os::unix::net::SocketAddr::from_pathname(path).is_ok();
    if valid {
        if let Ok(listener) = bind_private_listener(path).await {
            return Some(listener);
        }
    }
    eprintln!("secret {purpose} socket unavailable");
    None
}

async fn bind_private_listener(path: &Path) -> std::io::Result<tokio::net::UnixListener> {
    use std::io::ErrorKind;
    // A full accept backlog must not park a runtime worker or be mistaken for
    // stale debris. A timed-out probe always refuses replacement.
    match tokio::time::timeout(
        std::time::Duration::from_millis(250),
        tokio::net::UnixStream::connect(path),
    )
    .await
    {
        Ok(Ok(_)) | Err(_) => {
            return Err(std::io::Error::new(
                ErrorKind::AddrInUse,
                "secret socket already served",
            ))
        }
        Ok(Err(error))
            if matches!(
                error.kind(),
                ErrorKind::NotFound | ErrorKind::ConnectionRefused
            ) => {}
        Ok(Err(error)) => return Err(error),
    }
    let path = path.to_owned();
    let listener = super::off_the_workers(move || bind_socket_file(&path)).await?;
    tokio::net::UnixListener::from_std(listener)
}

fn bind_socket_file(path: &Path) -> std::io::Result<std::os::unix::net::UnixListener> {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.file_type().is_socket() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
                    "unsafe secret socket entry",
                ));
            }
            std::fs::remove_file(path)?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        Err(error) => return Err(error),
    }
    let listener = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)?;
    listener.bind(&socket2::SockAddr::unix(path)?)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    listener.set_nonblocking(true)?;
    listener.listen(128)?;
    Ok(listener.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use socket2::{Domain, SockAddr, Socket, Type};
    use std::os::unix::fs::{symlink, PermissionsExt};
    #[tokio::test]
    async fn full_backlog_probe_is_bounded_and_preserves_live_socket() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("synthetic-backlog.secrets");
        let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
        use std::os::fd::AsRawFd;
        // SAFETY: the listener fd is live; listen changes only its backlog.
        assert_eq!(unsafe { libc::listen(listener.as_raw_fd(), 1) }, 0);
        let mut clients = Vec::new();
        // More attempts than the explicit backlog, with no accept, exercise
        // the full queue even on kernels reporting pending connects as ready.
        for _ in 0..8 {
            match tokio::time::timeout(
                std::time::Duration::from_millis(2),
                tokio::net::UnixStream::connect(&path),
            )
            .await
            {
                Ok(Ok(client)) => clients.push(client),
                Err(_) => break,
                Ok(Err(error)) if error.kind() == std::io::ErrorKind::WouldBlock => break,
                Ok(Err(error)) => panic!("synthetic backlog: {error}"),
            }
        }
        assert!(!clients.is_empty());
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            bind_private_listener(&path),
        )
        .await
        .unwrap();
        assert!(result.is_err(), "a full live socket cannot be replaced");
        assert!(path.exists());
        drop((clients, listener));
    }

    #[tokio::test]
    async fn listener_is_private_and_never_replaces_live_socket_or_other_entry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("synthetic.secrets");
        let first = bind_private_listener(&path).await.unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(bind_private_listener(&path).await.is_err());
        drop(first);
        std::fs::remove_file(&path).unwrap();

        // Leave a socket inode that was never listening. Reclaim no longer
        // depends on all copies of the previous listener having closed.
        let stale = Socket::new(Domain::UNIX, Type::STREAM, None).unwrap();
        stale.bind(&SockAddr::unix(&path).unwrap()).unwrap();
        drop(stale);
        let replacement = bind_private_listener(&path).await.unwrap();
        drop(replacement);
        std::fs::remove_file(&path).unwrap();
        let file = dir.path().join("synthetic-file");
        std::fs::write(&file, b"synthetic-data").unwrap();
        symlink(&file, &path).unwrap();
        assert!(bind_private_listener(&path).await.is_err());
        assert!(std::fs::symlink_metadata(&path)
            .unwrap()
            .file_type()
            .is_symlink());
        std::fs::remove_file(&path).unwrap();
        std::fs::write(&path, b"synthetic-file").unwrap();
        assert!(bind_private_listener(&path).await.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"synthetic-file");
    }
}

#[cfg(test)]
#[tokio::test]
async fn private_agent_stage_shipping_socket_refuses_unauthenticated_stage_and_status_before_value()
{
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let root = tempfile::tempdir().unwrap();
    let state = Arc::new(AppMutex::new(AppState::new_unrooted(
        root.path().join("worktrees"),
        "dev",
        true,
        root.path().join("mcp.sock").to_string_lossy().into_owned(),
    )));
    let control = root.path().join("mcp.sock");
    AppState::spawn_secret_release_socket(state, control.to_string_lossy().into());
    let stage = root.path().join("mcp.sock.stage");
    let connect = || async {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if let Ok(stream) = tokio::net::UnixStream::connect(&stage).await {
                    return stream;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("private stage listener")
    };
    use std::os::unix::fs::PermissionsExt;
    let first = connect().await;
    assert_eq!(
        std::fs::metadata(&stage).unwrap().permissions().mode() & 0o777,
        0o600
    );
    drop(first);
    for request in [
        serde_json::json!({
            "op": "stage_task", "agent_id": "fixture", "capability": "fixture",
            "request_id": uuid::Uuid::nil().to_string(), "length": 1, "name": "FIXTURE",
            "destination": {"target": "new_body", "draft_id": uuid::Uuid::nil().to_string()},
        }),
        serde_json::json!({
            "op": "stage_status", "agent_id": "fixture", "capability": "fixture",
            "request_id": uuid::Uuid::nil().to_string(),
        }),
    ] {
        let mut stream = BufReader::new(connect().await);
        stream
            .write_all(format!("{request}\n").as_bytes())
            .await
            .unwrap();
        let mut line = String::new();
        stream.read_line(&mut line).await.unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&line).ok(),
            Some(serde_json::json!({"ok":false,"error":"unauthorized"}))
        );
    }
}

/// Exercise a single release with a test-controlled socket buffer.
#[cfg(test)]
impl AppState {
    pub(in crate::app) fn serve_secret_release_for_test(
        &self,
        stream: tokio::net::UnixStream,
    ) -> tokio::task::JoinHandle<()> {
        let plane = Arc::new(transport::Plane::new(Arc::new(ReleaseBackend {
            authority: self.secret_release_authority(),
            service: self.secret_service(),
        })));
        tokio::spawn(transport::handle(stream, plane))
    }
}
