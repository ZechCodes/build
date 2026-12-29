use super::super::{edgeinstant, synthetic_provider, ToolDefinitions};
use super::*;
use futures_util::{FutureExt, StreamExt};
use serde_json::Value;
use std::fs::{self, Permissions};
use std::os::unix::fs::{symlink, PermissionsExt};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixListener;

/// A model's private socket, in the folder a service manager would make for it.
struct Private {
    _root: TempDir,
    folder: PathBuf,
    path: PathBuf,
    listener: UnixListener,
}

impl Private {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("model");
        fs::create_dir(&folder).unwrap();
        let path = folder.join("m.sock");
        let listener = UnixListener::bind(&path).unwrap();
        chmod(&folder, 0o700);
        chmod(&path, 0o600);
        Self {
            _root: root,
            folder,
            path,
            listener,
        }
    }

    async fn dial(path: &Path) -> Option<ProviderError> {
        let endpoint = Endpoint::Socket(path.to_owned());
        edgeinstant::connect(&endpoint, ToolDefinitions::default())
            .await
            .err()
    }

    fn untouched(&self) -> bool {
        self.listener.accept().now_or_never().is_none()
    }

    async fn answer(&self, line: &str, status: &str) {
        self.answer_json(line, status, "").await;
    }

    async fn answer_json(&self, line: &str, status: &str, body: &str) {
        let (mut stream, _) = self.listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            request.push(stream.read_u8().await.unwrap());
        }
        let request = String::from_utf8(request).unwrap().to_lowercase();
        assert!(request.starts_with(&line.to_lowercase()), "{request}");
        assert!(request.contains("\r\nhost: 127.0.0.1\r\n"), "{request}");
        assert!(!request.contains("\r\norigin:"), "{request}");
        let head = format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nLocation: http://example.test/\r\n\r\n", body.len());
        stream.write_all(head.as_bytes()).await.unwrap();
        if !body.is_empty() {
            stream.write_all(body.as_bytes()).await.unwrap();
        }
    }
}

fn chmod(path: &Path, mode: u32) {
    fs::set_permissions(path, Permissions::from_mode(mode)).unwrap();
}

async fn closed(path: &Path) -> Option<Closed> {
    connect_private(path, own_uid()).await.err()
}

const READY: &str = "GET /readyz HTTP/1.1\r\n";
const UPGRADE: &str = "GET /v1/realtime HTTP/1.1\r\n";

#[tokio::test]
async fn build_readiness_uses_the_shared_version_and_status_cases() {
    use ServiceState::*;
    let traces: Value =
        serde_json::from_str(include_str!("../../../../voice-service/transport.json")).unwrap();
    for case in traces["readiness"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let status = match case["status"].as_u64().unwrap() {
            200 => "200 OK",
            302 => "302 Found",
            503 => "503 Service Unavailable",
            status => panic!("unhandled fixture status {status}"),
        };
        let expected = match name {
            "minimal" | "future_offers" => Ready,
            "starting" => Starting,
            "busy" => Busy,
            "unsupported_version" | "malformed_readiness" | "redirect" => Incompatible,
            _ => panic!("unhandled fixture {name}"),
        };
        let model = Private::new();
        let endpoint = Endpoint::Socket(model.path.clone());
        let body = case["body"].to_string();
        let (probe, ()) = tokio::join!(
            endpoint.readiness_for(Adapter::Build),
            model.answer_json(READY, status, &body)
        );
        assert_eq!(probe.state(), expected, "{name}");
        assert!(model.untouched(), "{name} never upgrades on discovery");
    }
}

#[test]
fn only_dialable_places_are_valid() {
    for good in [
        Endpoint::Port(1024),
        Endpoint::Socket("/run/user/1000/voice/m.sock".into()),
    ] {
        assert_eq!(good.clone().valid(), Some(good));
    }
    for bad in ["", "m.sock", "./m.sock", "/", "/run/..", "/run/\0/m.sock"] {
        assert_eq!(Endpoint::Socket(bad.into()).valid(), None, "{bad:?}");
    }
    let long = format!("/{}", "a".repeat(108));
    assert_eq!(Endpoint::Socket(long.into()).valid(), None);
    assert_eq!(Endpoint::Port(1023).valid(), None);
}

#[tokio::test]
async fn a_private_socket_carries_a_whole_session() {
    let (port, provider) = synthetic_provider().await;
    let model = Private::new();
    let endpoint = Endpoint::Socket(model.path.clone());
    // What the guide's forwarder does, for the readiness check and the session.
    tokio::spawn(async move {
        loop {
            let (mut near, _) = model.listener.accept().await.unwrap();
            tokio::spawn(async move {
                let mut far = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                let _ = tokio::io::copy_bidirectional(&mut near, &mut far).await;
            });
        }
    });
    let (mut input, _output) = edgeinstant::connect(&endpoint, ToolDefinitions::default())
        .await
        .unwrap();
    let mut provider = provider.await.unwrap();
    input.send_audio(&[7; 1920]).await.unwrap();
    let audio = provider.next().await.unwrap().unwrap();
    let audio: Value = serde_json::from_str(audio.to_text().unwrap()).unwrap();
    assert_eq!(audio["type"], "input_audio_buffer.append");
}

#[tokio::test]
async fn a_socket_keeps_readiness_busy_and_redirects_apart() {
    for (status, expected) in [
        ("302 Found", ProviderError::Unavailable),
        ("503 Service Unavailable", ProviderError::NotReady),
    ] {
        let model = Private::new();
        let (error, ()) = tokio::join!(Private::dial(&model.path), model.answer(READY, status));
        assert_eq!(error, Some(expected));
        assert!(model.untouched());
    }
    let model = Private::new();
    let (error, ()) = tokio::join!(Private::dial(&model.path), async {
        model.answer(READY, "200 OK").await;
        model.answer(UPGRADE, "503 Service Unavailable").await;
    });
    assert_eq!(error, Some(ProviderError::Busy));
}

#[tokio::test]
async fn never_dials_a_socket_other_accounts_could_reach() {
    let model = Private::new();
    for (path, mode) in [
        (&model.path, 0o660),
        (&model.path, 0o602),
        (&model.path, 0o604),
        (&model.folder, 0o710),
        (&model.folder, 0o701),
        (&model.folder, 0o750),
    ] {
        let before = fs::metadata(path).unwrap().permissions();
        chmod(path, mode);
        let error = Private::dial(&model.path).await;
        assert_eq!(error, Some(ProviderError::Unsafe), "{mode:o}");
        assert_eq!(closed(&model.path).await, Some(Closed::Refused));
        assert!(model.untouched(), "{mode:o}");
        fs::set_permissions(path, before).unwrap();
    }

    let linked_folder = model.folder.with_file_name("linked");
    symlink(&model.folder, &linked_folder).unwrap();
    let linked_socket = model.folder.join("linked.sock");
    symlink(&model.path, &linked_socket).unwrap();
    for path in [linked_folder.join("m.sock"), linked_socket] {
        let error = Private::dial(&path).await;
        assert_eq!(error, Some(ProviderError::Unsafe));
        assert_eq!(closed(&path).await, Some(Closed::Refused));
        assert!(model.untouched());
    }

    let file = model.folder.join("file");
    fs::write(&file, "").unwrap();
    chmod(&file, 0o600);
    let missing = model.folder.join("missing.sock");
    for (path, why, code) in [
        (file, Closed::Refused, ProviderError::Unsafe),
        (missing, Closed::Unreachable, ProviderError::Unavailable),
    ] {
        let error = Private::dial(&path).await;
        assert_eq!(error, Some(code));
        assert_eq!(closed(&path).await, Some(why));
    }
}

#[tokio::test]
async fn sends_nothing_when_another_account_is_listening() {
    let model = Private::new();
    // The files are the bridge's own, so only the listener can be refused.
    let refused = connect_private(&model.path, own_uid() + 1).await;
    assert_eq!(refused.err(), Some(Closed::Refused));
    let (mut stream, _) = model.listener.accept().await.unwrap();
    assert_eq!(stream.read(&mut [0; 1]).await.unwrap(), 0);
    assert_eq!(closed(&model.path).await, None);
}

#[tokio::test]
async fn a_stopped_model_is_unreachable_rather_than_refused() {
    let Private {
        _root,
        folder,
        path,
        listener,
    } = Private::new();
    drop(listener);
    assert_eq!(closed(&path).await, Some(Closed::Unreachable));
    fs::remove_dir_all(&folder).unwrap();
    assert_eq!(closed(&path).await, Some(Closed::Unreachable));
}

#[test]
fn repeated_refusals_log_one_line_an_hour() {
    let logged = Mutex::new(None);
    let start = Instant::now();
    let lines = |from: u64, to: u64| {
        (from..to)
            .filter(|second| log_is_due(&logged, start + Duration::from_secs(*second)))
            .count()
    };
    assert_eq!(lines(0, 3600), 1);
    assert_eq!(lines(3600, 7200), 1);
}

#[tokio::test]
async fn checks_the_socket_again_for_the_connection_that_carries_audio() {
    let model = Private::new();
    let (error, ()) = tokio::join!(Private::dial(&model.path), async {
        let (mut stream, _) = model.listener.accept().await.unwrap();
        chmod(&model.folder, 0o755);
        let mut request = [0; 512];
        assert_ne!(stream.read(&mut request).await.unwrap(), 0);
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
            .await
            .unwrap();
    });
    assert_eq!(error, Some(ProviderError::Unsafe));
    assert!(model.untouched());
}
