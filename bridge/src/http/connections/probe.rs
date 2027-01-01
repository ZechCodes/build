//! Owner-authorized TLS loop test. Send no HTTP, credentials or application
//! data. A matching certificate alone doesn't prove this process answered.
//! Compare TLS channel bindings at both ends of the same handshake.
use super::Direct;
use crate::http::tls;
use std::net::SocketAddr;
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_rustls::{TlsAcceptor, TlsConnector};

const LABEL: &[u8] = b"EXPORTER-Build-Direct-HTTPS-test-v1";
type Binding = [u8; 32];
static HANDSHAKES: LazyLock<broadcast::Sender<(SocketAddr, Binding)>> =
    LazyLock::new(|| broadcast::channel(32).0);

pub(in crate::http) fn observe(local: SocketAddr, server: &rustls::ServerConnection) {
    if HANDSHAKES.receiver_count() != 0 {
        if let Ok(binding) = server.export_keying_material([0; 32], LABEL, None) {
            let _ = HANDSHAKES.send((local, binding));
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Listener {
    Staged,
    Running,
    InUse,
}

pub(crate) async fn check(route: Direct, listener: Listener) -> serde_json::Value {
    // Only our own saved bind can produce this answer. Never expose the
    // reason for a failed network connection or an unexpected bind failure.
    if listener == Listener::InUse {
        return serde_json::json!({"reason": "in_use"});
    }
    let ok = reached(route, listener == Listener::Running).await;
    serde_json::json!({"ok": ok})
}

pub(crate) async fn reached(route: Direct, active: bool) -> bool {
    let started = tokio::time::Instant::now();
    let deadline = started + Duration::from_secs(4);
    let verified = matches!(
        tokio::time::timeout_at(deadline, handshake(route, active)).await,
        Ok(Ok(()))
    );
    // Do not distinguish timeouts, refused sockets, TLS errors or another
    // service, including through the time at which the answer is available.
    if !verified {
        tokio::time::sleep_until(deadline).await;
    }
    verified
}

async fn handshake(route: Direct, active: bool) -> Result<(), ()> {
    let bind = route.settings.bind;
    let address = reqwest::Url::parse(&route.settings.origin).map_err(|_| ())?;
    let host = address.host_str().ok_or(())?.trim_matches(['[', ']']);
    let port = address.port_or_known_default().ok_or(())?;
    let (name, client, server) = tokio::task::spawn_blocking(move || {
        let server = tls::validate(&route).map_err(|_| ())?.identity.config;
        let name = tls::validation::server_name(&route.settings.origin).map_err(|_| ())?;
        let roots = tls::validation::load_roots(route.ca.as_deref()).map_err(|_| ())?;
        let client = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .map_err(|_| ())?
        .with_root_certificates(roots)
        .with_no_client_auth();
        Ok::<_, ()>((
            name,
            TlsConnector::from(Arc::new(client)),
            TlsAcceptor::from(server),
        ))
    })
    .await
    .map_err(|_| ())??;
    let mut live = HANDSHAKES.subscribe();
    let staged = if active {
        None
    } else {
        Some(TcpListener::bind(bind).await.map_err(|_| ())?)
    };
    let connect = async {
        let socket = TcpStream::connect((host, port)).await.map_err(|_| ())?;
        let tls = client.connect(name, socket).await.map_err(|_| ())?;
        tls.get_ref()
            .1
            .export_keying_material([0; 32], LABEL, None)
            .map_err(|_| ())
    };
    if let Some(staged) = staged {
        let accept = async {
            let (socket, _) = staged.accept().await.map_err(|_| ())?;
            let tls = server.accept(socket).await.map_err(|_| ())?;
            tls.get_ref()
                .1
                .export_keying_material([0; 32], LABEL, None)
                .map_err(|_| ())
        };
        let (left, right) = tokio::try_join!(connect, accept)?;
        return (left == right).then_some(()).ok_or(());
    }
    let expected = connect.await?;
    while let Ok((local, actual)) = live.recv().await {
        if local.port() == bind.port()
            && (bind.ip().is_unspecified() || local.ip() == bind.ip())
            && expected == actual
        {
            return Ok(());
        }
    }
    Err(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::settings::HttpSettings;
    use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn verifies_both_sides_of_a_staged_handshake_and_releases_the_socket() {
        let dir = crate::test_support::private_tempdir();
        let addr = TcpListener::bind("127.0.0.1:0")
            .await
            .unwrap()
            .local_addr()
            .unwrap();
        let mut ca = CertificateParams::default();
        ca.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let rootkey = KeyPair::generate().unwrap();
        let root = ca.self_signed(&rootkey).unwrap();
        let key = KeyPair::generate().unwrap();
        let leaf = CertificateParams::new(vec!["127.0.0.1".into()])
            .unwrap()
            .signed_by(&key, &root, &rootkey)
            .unwrap();
        let file = |name: &str, body: String| {
            let path = dir.path().join(name);
            fs::write(&path, body).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
            path
        };
        let route = Direct {
            id: uuid::Uuid::new_v4().to_string(),
            enabled: true,
            named: true,
            direct_termination: true,
            imported: false,
            ca: Some(file("ca", root.pem())),
            settings: HttpSettings {
                bind: addr,
                origin: format!("https://{addr}"),
                tls_key: file("key", key.serialize_pem()),
                tls_cert: file("leaf", leaf.pem()),
                allowed_origins: None,
            },
        };
        assert!(reached(route, false).await);
        assert!(TcpListener::bind(addr).await.is_ok());
    }
}
