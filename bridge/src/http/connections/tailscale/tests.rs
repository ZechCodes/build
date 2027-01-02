use super::*;
use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair};
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt;

const HOST: &str = "desk.tail1234.ts.net";
const ID: &str = "00477215-6619-461c-9156-df19baec2345";

fn status() -> Value {
    json!({
        "BackendState":"Running",
        "Self":{"DNSName":format!("{HOST}."),"TailscaleIPs":["fd7a:115c:a1e0::1","100.81.80.46"]},
        "CertDomains":[HOST],
        "Peer":{"someone":{"DNSName":"other.tail1234.ts.net."}}
    })
}

fn offer() -> Offer {
    Offer {
        origin: format!("https://{HOST}:9443"),
        bind: "100.81.80.46:9443".parse().unwrap(),
    }
}

#[test]
fn only_the_local_tailnet_identity_can_be_offered() {
    let parse = |s: Value| parse_status(s.to_string().as_bytes());
    assert_eq!(parse(status()), Ok(offer()));
    let mut value = status();
    value["Self"]["TailscaleIPs"] = json!(["fd7a:115c:a1e0::1"]);
    assert_eq!(
        parse(value.clone()).unwrap().bind.to_string(),
        "[fd7a:115c:a1e0::1]:9443"
    );
    value["Self"]["TailscaleIPs"] = json!(["0.0.0.0", "127.0.0.1", "192.168.0.1", "::"]);
    assert!(parse(value).is_err());
    for name in [
        "--help.ts.net",
        "a/b.ts.net",
        "desk.example",
        "desk..ts.net",
        "*.test.ts.net",
    ] {
        let mut value = status();
        value["Self"]["DNSName"] = json!(name);
        value["CertDomains"] = json!([name]);
        assert!(parse(value).is_err());
    }
    let mut value = status();
    value["CurrentTailnet"] = json!({"MagicDNSEnabled":false});
    assert_eq!(parse(value), Err("tailscale_https"));
    let mut value = status();
    value["CertDomains"] = json!(["other.tail1234.ts.net"]);
    assert_eq!(parse(value.clone()), Err("tailscale_https"));
    value["CertDomains"] = Value::Null;
    assert_eq!(parse(value.clone()), Err("tailscale_https"));
    value["BackendState"] = json!("Stopped");
    assert_eq!(parse(value), Err("tailscale_off"));
}

fn cli(root: &Path, script: &str) -> PathBuf {
    let path = root.join("fixture");
    fs::write(&path, format!("#!/bin/sh\nset -eu\n{script}\n")).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    path
}

#[tokio::test]
async fn discovery_is_read_only_and_failures_are_bounded_and_redacted() {
    let root = crate::test_support::private_tempdir();
    let script = format!(
        "[ \"$*\" = 'status --json --peers=false' ]; [ \"$TAILSCALE_BE_CLI\" = 1 ]; echo '{}'",
        status()
    );
    assert_eq!(discover_with(&cli(root.path(), &script)).await, Ok(offer()));
    let denied = cli(
        root.path(),
        "echo 'access denied: private path' >&2; exit 1",
    );
    assert_eq!(discover_with(&denied).await, Err("tailscale_permission"));
    // Refuse oversized output at once instead of waiting for the deadline.
    let oversized = cli(root.path(), "head -c 300000 /dev/zero; exec sleep 10");
    let started = std::time::Instant::now();
    assert_eq!(discover_with(&oversized).await, Err("tailscale_failed"));
    assert!(started.elapsed() < STATUS_DEADLINE);
    let stall = cli(root.path(), "exec sleep 10");
    assert_eq!(discover_with(&stall).await, Err("tailscale_failed"));
}

fn certificate(root: &Path, name: &str) {
    let mut params = CertificateParams::default();
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    let ca_key = KeyPair::generate().unwrap();
    let ca = params.self_signed(&ca_key).unwrap();
    let key = KeyPair::generate().unwrap();
    let leaf = CertificateParams::new(vec![name.to_owned()])
        .unwrap()
        .signed_by(&key, &ca, &ca_key)
        .unwrap();
    fs::write(root.join("ca"), ca.pem()).unwrap();
    fs::write(root.join("cert"), leaf.pem()).unwrap();
    fs::write(root.join("key"), key.serialize_pem()).unwrap();
}

#[tokio::test]
async fn only_matching_approved_routes_renew_and_failed_rotation_keeps_the_pair() {
    let tmp = crate::test_support::private_tempdir();
    let root = tmp.path();
    let expected = offer();
    let mut route = expected.route(root, ID);
    // A removed address may be added again with the same approved profile.
    route.id = uuid::Uuid::new_v4().to_string();
    assert!(managed(root, &route));
    assert_eq!(
        managed_directory(root, &route),
        Some(directory(root, &expected, ID))
    );
    assert!(!managed(&root.join("other-channel"), &route));
    let mut changed = route.clone();
    changed.settings.bind.set_port(443);
    assert!(!managed(root, &changed));
    changed = route.clone();
    changed.settings.origin = "https://other.tail1234.ts.net:9443".into();
    assert!(!managed(root, &changed));
    changed = route.clone();
    changed.settings.tls_key = root.join("operator-owned.key");
    assert!(!managed(root, &changed));
    changed = route.clone();
    changed.enabled = false;
    assert!(!managed(root, &changed));

    let live = directory(root, &expected, ID).join("current");
    let live = live.display();
    let script = format!(
        r#"
      base=$(dirname "$0")
      if [ "$1" = status ]; then cat "$base/status"; exit; fi
      # The Mac app runs sandboxed. It can't write to the bridge's folder,
      # and opens a window unless told that it's a command.
      [ "$TAILSCALE_BE_CLI" = 1 ] || exit 1
      [ "$*" = "cert --min-validity=720h --cert-file=- --key-file=- {HOST}" ] || exit 1
      if [ -f "$base/manual" ]; then
          cp "$base/cert" "{live}/cert.pem"
          cp "$base/key" "{live}/key.pem"
      fi
      cat "$base/cert" "$base/key"
    "#
    );
    let program = cli(root, &script);
    route.ca = Some(root.join("ca"));
    certificate(root, HOST);
    fs::write(root.join("status"), status().to_string()).unwrap();
    let dir = directory(root, &expected, ID);
    crate::private_dir::create_all(&dir).unwrap();
    let renamed = root.join("renamed");
    fs::rename(&dir, &renamed).unwrap();
    symlink(&renamed, &dir).unwrap();
    assert!(replace(&dir, &route, &program).await.is_err());
    assert!(renamed.read_dir().unwrap().next().is_none());
    fs::remove_file(&dir).unwrap();
    fs::rename(renamed, &dir).unwrap();
    replace(&dir, &route, &program).await.unwrap();
    let before = fs::read_link(dir.join("current")).unwrap();
    assert!(matches!(predecessor(&dir, &route), Predecessor::Issued(_)));
    assert_eq!(
        fs::metadata(&route.settings.tls_key).unwrap().mode() & 0o077,
        0
    );
    assert!(tls::validate(&route).is_ok());
    assert!(!fs::read_to_string(&route.settings.tls_cert)
        .unwrap()
        .contains("PRIVATE KEY"));
    let mut other = status();
    other["Self"]["TailscaleIPs"] = json!(["100.81.80.47"]);
    fs::write(root.join("status"), other.to_string()).unwrap();
    assert_eq!(
        replace(&dir, &route, &program).await,
        Err("tailscale_changed")
    );
    fs::write(root.join("status"), status().to_string()).unwrap();
    certificate(root, "bad.tail1234.ts.net");
    assert!(replace(&dir, &route, &program).await.is_err());
    assert_eq!(fs::read_link(dir.join("current")).unwrap(), before);
    // Another writer replaces the pair during issuance. Even if both pairs
    // are valid, the bridge must not count this as its own rotation.
    certificate(root, HOST);
    fs::write(root.join("manual"), []).unwrap();
    assert!(replace(&dir, &route, &program).await.is_err());
    assert_eq!(fs::read_link(dir.join("current")).unwrap(), before);
    let manual = tls::validate(&route)
        .unwrap()
        .identity
        .certificate_fingerprint;
    assert!(matches!(
        predecessor(&dir, &route),
        Predecessor::Unverified(Some(_))
    ));
    fs::remove_file(root.join("manual")).unwrap();
    certificate(root, HOST);
    replace(&dir, &route, &program).await.unwrap();
    assert_ne!(
        tls::validate(&route)
            .unwrap()
            .identity
            .certificate_fingerprint,
        manual
    );
    assert_ne!(fs::read_link(dir.join("current")).unwrap(), before);
    assert!(!dir.join(before).exists());
    assert!(matches!(predecessor(&dir, &route), Predecessor::Issued(_)));
    assert!(tls::validate(&route).is_ok());
}

#[tokio::test]
async fn a_first_certificate_may_take_longer_than_a_signed_request() {
    // Tailscale waits up to 30 seconds for a new DNS record to spread. The
    // approval that started it lasts just as long.
    assert!(CERT_DEADLINE >= Duration::from_secs(120));
    let root = crate::test_support::private_tempdir();
    let stall = cli(root.path(), "exec sleep 10");
    let limit = Duration::from_millis(200);
    assert_eq!(
        run(&stall, &["cert"], limit).await.map(|_| ()),
        Err("tailscale_timeout")
    );
}

#[test]
fn incomplete_certificate_output_is_refused() {
    let root = crate::test_support::private_tempdir();
    certificate(root.path(), HOST);
    let cert = fs::read(root.path().join("cert")).unwrap();
    for output in [&b""[..], b"\xff", &cert] {
        assert!(write_pair(root.path(), output).is_err());
        assert!(!root.path().join("key.pem").exists());
    }
}
