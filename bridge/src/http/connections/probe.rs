//! Owner-authorized TLS loop test. Send no HTTP, credentials or application
//! data. A matching certificate alone doesn't prove this process answered.
//! Compare TLS channel bindings at both ends of the same handshake.
use super::Direct;
use crate::execution::session::Opening;
use crate::http::tls;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_rustls::{TlsAcceptor, TlsConnector};

mod browser;
pub(in crate::http) use browser::{mount, release};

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
    verify(route, active).await.is_ok()
}

pub(in crate::http) async fn diagnose(
    route: Direct,
    listener: Listener,
    opening: Opening,
    web_origin: &str,
) -> Value {
    if listener == Listener::InUse {
        return json!({"reason":"in_use"});
    }
    release(&opening, Some(route.settings.bind)).await;
    match verify(route.clone(), listener == Listener::Running).await {
        Ok((socket, tls)) => match browser::start(&route, socket, tls, opening, web_origin) {
            Some(probe) => json!({"ok":true, "probe":probe}),
            None => json!({"reason":"listener"}),
        },
        Err(reason) => {
            // Manual probes cannot opt into network details by supplying
            // arbitrary targets and labelling them as suggestions.
            let settings = route.settings;
            let published = tokio::task::spawn_blocking(move || {
                tls::validation::published_origins(&settings.tls_cert, settings.bind.port())
                    .contains(&settings.origin)
            })
            .await
            .unwrap_or(false);
            if published || matches!(reason, "listener" | "profile") {
                json!({"reason":reason})
            } else {
                json!({"ok":false})
            }
        }
    }
}

type Verified = (Option<TcpListener>, Arc<rustls::ServerConfig>);

async fn verify(route: Direct, active: bool) -> Result<Verified, &'static str> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    let result = tokio::time::timeout_at(deadline, handshake(route, active))
        .await
        .unwrap_or(Err("unreachable"));
    if result.is_err() {
        tokio::time::sleep_until(deadline).await;
    }
    result
}

async fn handshake(route: Direct, active: bool) -> Result<Verified, &'static str> {
    let bind = route.settings.bind;
    let address = reqwest::Url::parse(&route.settings.origin).map_err(|_| "profile")?;
    let host = address
        .host_str()
        .ok_or("profile")?
        .trim_matches(['[', ']']);
    let port = address.port_or_known_default().ok_or("profile")?;
    let (name, client, server) = tokio::task::spawn_blocking(move || {
        let server = tls::validate(&route)
            .map_err(|_| "profile")?
            .identity
            .config;
        let name = tls::validation::server_name(&route.settings.origin).map_err(|_| "profile")?;
        let roots = tls::validation::load_roots(route.ca.as_deref()).map_err(|_| "profile")?;
        let client = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .map_err(|_| "profile")?
        .with_root_certificates(roots)
        .with_no_client_auth();
        Ok::<_, &'static str>((name, TlsConnector::from(Arc::new(client)), server))
    })
    .await
    .map_err(|_| "profile")??;
    let mut live = HANDSHAKES.subscribe();
    let staged = if active {
        None
    } else {
        Some(TcpListener::bind(bind).await.map_err(|_| "listener")?)
    };
    let connect = async {
        let endpoints = tokio::net::lookup_host((host, port))
            .await
            .map_err(|_| "dns")?
            .take(32)
            .collect::<Vec<_>>();
        if endpoints.is_empty() {
            return Err("dns");
        }
        let socket = TcpStream::connect(&endpoints[..]).await.map_err(|error| {
            if error.kind() == std::io::ErrorKind::ConnectionRefused {
                "port"
            } else {
                "unreachable"
            }
        })?;
        let tls = client.connect(name, socket).await.map_err(|_| "tls")?;
        tls.get_ref()
            .1
            .export_keying_material([0; 32], LABEL, None)
            .map_err(|_| "tls")
    };
    if let Some(socket) = &staged {
        let accept = async {
            let (socket, _) = socket.accept().await.map_err(|_| "tls")?;
            let tls = TlsAcceptor::from(server.clone())
                .accept(socket)
                .await
                .map_err(|_| "tls")?;
            tls.get_ref()
                .1
                .export_keying_material([0; 32], LABEL, None)
                .map_err(|_| "tls")
        };
        let (left, right) = tokio::try_join!(connect, accept)?;
        return (left == right).then_some((staged, server)).ok_or("tls");
    }
    let expected = connect.await?;
    while let Ok((local, actual)) = live.recv().await {
        if local.port() == bind.port()
            && (bind.ip().is_unspecified() || local.ip() == bind.ip())
            && expected == actual
        {
            return Ok((None, server));
        }
    }
    Err("unreachable")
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
        let opening = Opening::testing();
        let check = || {
            diagnose(
                route.clone(),
                Listener::Staged,
                opening.clone(),
                "https://app.example",
            )
        };
        // The first browser may fail before it sends a GET. An immediate
        // owner retry must reclaim the draft socket and retire the old URL.
        let previous = check().await;
        assert_eq!(previous["ok"], true);
        let trial = check().await;
        assert_ne!(previous["probe"], trial["probe"]);
        assert_eq!(trial["ok"], true);
        let path = format!(
            "https://{addr}/.well-known/build-bridge/check/{}",
            trial["probe"].as_str().unwrap()
        );
        let client = reqwest::Client::builder()
            .no_proxy()
            .tls_certs_only([reqwest::Certificate::from_der(root.der()).unwrap()])
            .build()
            .unwrap();
        let image = |origin: &'static str| client.get(&path).header("Origin", origin).send();
        let retired = path.replace(
            trial["probe"].as_str().unwrap(),
            previous["probe"].as_str().unwrap(),
        );
        assert_eq!(
            client
                .get(retired)
                .header("Origin", "https://app.example")
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        assert_eq!(image("https://other.example").await.unwrap().status(), 404);
        assert_eq!(client.get(&path).send().await.unwrap().status(), 404);
        for (header, value) in [
            ("Cookie", "session=unused"),
            ("Authorization", "Bearer unused"),
            ("Host", "other.example"),
        ] {
            let rejected = client
                .get(&path)
                .header("Origin", "https://app.example")
                .header(header, value)
                .send()
                .await
                .unwrap();
            assert_eq!(rejected.status(), 404);
            assert!(!rejected
                .headers()
                .contains_key("access-control-allow-origin"));
        }
        let response = image("https://app.example").await.unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(
            response.headers()["access-control-allow-origin"],
            "https://app.example"
        );
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert_eq!(response.headers()["content-type"], "image/gif");
        assert!(!image("https://app.example")
            .await
            .is_ok_and(|r| r.status().is_success()));
        release(&opening, None).await;
        assert!(reached(route, false).await);
        assert!(TcpListener::bind(addr).await.is_ok());
    }
}
