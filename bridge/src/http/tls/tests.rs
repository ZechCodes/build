use super::*;
use rcgen::{
    BasicConstraints, Certificate, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa,
    KeyPair, KeyUsagePurpose, SanType,
};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use time::{macros::datetime, OffsetDateTime};

const BEFORE: OffsetDateTime = datetime!(2028-01-01 0:00 UTC);
const NOW: OffsetDateTime = datetime!(2028-01-02 0:00 UTC);
const AFTER: OffsetDateTime = datetime!(2028-01-10 0:00 UTC);
const DNS: &str = "desk.example";

struct Ca {
    certificate: Certificate,
    key: KeyPair,
}

impl Ca {
    fn new(name: &str, issuer: Option<&Ca>, not_after: OffsetDateTime) -> Self {
        let mut params = CertificateParams::default();
        params.distinguished_name.push(DnType::CommonName, name);
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params.key_usages = vec![KeyUsagePurpose::KeyCertSign];
        params.not_before = BEFORE;
        params.not_after = not_after;
        let key = KeyPair::generate().unwrap();
        let certificate = match issuer {
            Some(ca) => params.signed_by(&key, &ca.certificate, &ca.key),
            None => params.self_signed(&key),
        }
        .unwrap();
        Self { certificate, key }
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    cert: PathBuf,
    key: PathBuf,
    root: PathBuf,
    authority: Ca,
    intermediate: Ca,
}

impl Fixture {
    fn new(intermediate_expiry: OffsetDateTime) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let authority = Ca::new("Test root", None, AFTER + time::Duration::DAY);
        let intermediate = Ca::new("Test intermediate", Some(&authority), intermediate_expiry);
        let root = dir.path().join("root.pem");
        let cert = dir.path().join("fullchain.pem");
        let key = dir.path().join("privkey.pem");
        fs::write(&root, authority.certificate.pem()).unwrap();
        Self {
            _dir: dir,
            cert,
            key,
            root,
            authority,
            intermediate,
        }
    }

    fn install(&self, params: CertificateParams) -> Certificate {
        let key = KeyPair::generate().unwrap();
        let leaf = params
            .signed_by(&key, &self.intermediate.certificate, &self.intermediate.key)
            .unwrap();
        fs::write(
            &self.cert,
            format!("{}{}", leaf.pem(), self.intermediate.certificate.pem()),
        )
        .unwrap();
        OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&self.key)
            .unwrap()
            .write_all(key.serialize_pem().as_bytes())
            .unwrap();
        leaf
    }

    fn validate(&self, origin: &str, now: OffsetDateTime) -> Result<ValidatedTls, String> {
        validate_at(
            &self.cert,
            &self.key,
            origin,
            Some(&self.root),
            clock(now),
            false,
        )
        .map_err(String::from)
    }
}

fn clock(time: OffsetDateTime) -> SystemTime {
    UNIX_EPOCH + Duration::from_secs(time.unix_timestamp() as u64)
}

fn leaf(host: &str) -> CertificateParams {
    let mut params = CertificateParams::new(vec![host.to_owned()]).unwrap();
    params.not_before = BEFORE;
    params.not_after = AFTER;
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    params
}

#[test]
fn verifies_the_chain_and_requires_its_intermediate_and_trust_anchor() {
    let fixture = Fixture::new(AFTER);
    let cert = fixture.install(leaf(DNS));
    let origin = "https://desk.example:8443";
    let validated = fixture.validate(origin, NOW).unwrap();
    assert_eq!(validated.expires, clock(AFTER));
    assert_eq!(
        validated.identity.certificate_fingerprint,
        hex(&Sha256::digest(cert.der().as_ref()))
    );

    assert!(validate_at(&fixture.cert, &fixture.key, origin, None, clock(NOW), false).is_err());
    fs::write(&fixture.cert, cert.pem()).unwrap();
    assert!(fixture.validate(origin, NOW).is_err());
}

#[test]
fn imported_chain_still_requires_name_usage_dates_and_matching_key() {
    let expiry = NOW + time::Duration::DAY;
    let fixture = Fixture::new(expiry);
    let origin = "https://desk.example";
    let imported = |now| validate_at(&fixture.cert, &fixture.key, origin, None, clock(now), true);
    fixture.install(leaf(DNS));
    let valid = imported(NOW).unwrap();
    assert!(valid.unknown_issuer);
    assert_eq!(valid.expires, clock(expiry));
    assert!(imported(expiry).is_err());
    assert!(imported(BEFORE - time::Duration::SECOND).is_err());
    let previous_key = fs::read(&fixture.key).unwrap();
    fixture.install(leaf("elsewhere.example"));
    assert!(imported(NOW).is_err());
    let mut wrong = leaf(DNS);
    wrong.key_usages = vec![KeyUsagePurpose::KeyEncipherment];
    fixture.install(wrong);
    assert!(imported(NOW).is_err());
    let mut wrong = leaf(DNS);
    wrong.extended_key_usages = vec![ExtendedKeyUsagePurpose::ClientAuth];
    fixture.install(wrong);
    assert!(imported(NOW).is_err());
    let mut expired = leaf(DNS);
    expired.not_after = NOW;
    fixture.install(expired);
    assert!(imported(NOW).is_err());
    fixture.install(leaf(DNS));
    fs::write(&fixture.key, previous_key).unwrap();
    assert!(imported(NOW).is_err());
}

#[test]
fn rejects_mismatched_keys_and_open_permissions() {
    let fixture = Fixture::new(AFTER);
    fixture.install(leaf(DNS));
    let origin = "https://desk.example";
    fs::set_permissions(&fixture.key, fs::Permissions::from_mode(0o640)).unwrap();
    assert!(fixture.validate(origin, NOW).is_err());

    fs::set_permissions(&fixture.key, fs::Permissions::from_mode(0o600)).unwrap();
    fs::write(&fixture.key, KeyPair::generate().unwrap().serialize_pem()).unwrap();
    assert!(fixture.validate(origin, NOW).is_err());
}

#[test]
fn rejects_wrong_san_types_and_certificate_usage() {
    let fixture = Fixture::new(AFTER);
    let mut names = leaf(DNS);
    names.subject_alt_names = vec![SanType::DnsName("192.0.2.24".try_into().unwrap())];
    fixture.install(names);
    assert!(fixture.validate("https://192.0.2.24", NOW).is_err());

    let mut names = leaf(DNS);
    names.subject_alt_names.clear();
    names.distinguished_name.push(DnType::CommonName, DNS);
    fixture.install(names);
    assert!(fixture.validate("https://desk.example", NOW).is_err());

    let mut wrong_eku = leaf(DNS);
    wrong_eku.extended_key_usages = vec![ExtendedKeyUsagePurpose::ClientAuth];
    fixture.install(wrong_eku);
    assert!(fixture.validate("https://desk.example", NOW).is_err());

    let mut wrong_usage = leaf(DNS);
    wrong_usage.key_usages = vec![KeyUsagePurpose::KeyEncipherment];
    fixture.install(wrong_usage);
    assert!(fixture.validate("https://desk.example", NOW).is_err());
}

#[test]
fn validity_blocks_at_the_first_required_certificate_expiry() {
    let intermediate_expires = NOW + time::Duration::DAY;
    let fixture = Fixture::new(intermediate_expires);
    fixture.install(leaf(DNS));
    let origin = "https://desk.example";
    assert!(fixture
        .validate(origin, BEFORE - time::Duration::SECOND)
        .is_err());
    assert_eq!(
        fixture.validate(origin, BEFORE).unwrap().expires,
        clock(intermediate_expires)
    );
    assert!(fixture.validate(origin, intermediate_expires).is_err());

    let fixture = Fixture::new(AFTER);
    let mut expiring_leaf = leaf(DNS);
    expiring_leaf.not_after = NOW;
    fixture.install(expiring_leaf);
    assert!(fixture
        .validate(origin, NOW - time::Duration::SECOND)
        .is_ok());
    assert!(fixture.validate(origin, NOW).is_err());
    assert!(fixture
        .validate(origin, NOW + time::Duration::SECOND)
        .is_err());
}

#[derive(Debug)]
struct FixedTime;

impl rustls::time_provider::TimeProvider for FixedTime {
    fn current_time(&self) -> Option<rustls::pki_types::UnixTime> {
        Some(rustls::pki_types::UnixTime::since_unix_epoch(
            clock(NOW).duration_since(UNIX_EPOCH).unwrap(),
        ))
    }
}

#[tokio::test]
async fn serves_verified_dns_ipv4_and_ipv6_at_the_controlled_time() {
    let fixture = Fixture::new(AFTER);
    for (host, authority) in [
        (DNS, "desk.example:8443"),
        ("192.0.2.24", "192.0.2.24:8443"),
        ("2001:db8::24", "[2001:db8::24]:8443"),
    ] {
        let cert = fixture.install(leaf(host));
        let validated = fixture
            .validate(&format!("https://{authority}"), NOW)
            .unwrap();
        let mut roots = rustls::RootCertStore::empty();
        roots
            .add(fixture.authority.certificate.der().clone())
            .unwrap();
        let client_config = rustls::ClientConfig::builder_with_details(
            Arc::new(rustls::crypto::aws_lc_rs::default_provider()),
            Arc::new(FixedTime),
        )
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();

        let acceptor = tokio_rustls::TlsAcceptor::from(validated.identity.config);
        let connector = tokio_rustls::TlsConnector::from(Arc::new(client_config));
        let name = rustls::pki_types::ServerName::try_from(host).unwrap();
        let (client_io, server_io) = tokio::io::duplex(4096);
        let (client, server) = tokio::join!(
            connector.connect(name, client_io),
            acceptor.accept(server_io)
        );
        let client = client.unwrap();
        server.unwrap();
        assert_eq!(
            client.get_ref().1.peer_certificates().unwrap()[0],
            *cert.der()
        );
    }
}

#[test]
fn chain_digest_tracks_chain_changes_and_ignores_pem_whitespace() {
    let fixture = Fixture::new(AFTER);
    fixture.install(leaf(DNS));
    let origin = "https://desk.example";
    let first = fixture.validate(origin, NOW).unwrap();
    let pem = fs::read_to_string(&fixture.cert).unwrap();
    fs::write(&fixture.cert, pem.replace('\n', "\r\n")).unwrap();
    let reformatted = fixture.validate(origin, NOW).unwrap();
    assert_eq!(first.chain_digest, reformatted.chain_digest);

    fs::write(
        &fixture.cert,
        format!("{pem}{}", fixture.authority.certificate.pem()),
    )
    .unwrap();
    let with_root = fixture.validate(origin, NOW).unwrap();
    assert_ne!(first.chain_digest, with_root.chain_digest);
    assert_eq!(
        first.identity.certificate_fingerprint,
        with_root.identity.certificate_fingerprint
    );
}

#[test]
fn opens_acme_symlinks_to_regular_files_and_rejects_oversized_files() {
    let fixture = Fixture::new(AFTER);
    fixture.install(leaf(DNS));
    let live_cert = fixture.cert.with_file_name("live-cert.pem");
    let live_key = fixture.key.with_file_name("live-key.pem");
    std::os::unix::fs::symlink(&fixture.cert, &live_cert).unwrap();
    std::os::unix::fs::symlink(&fixture.key, &live_key).unwrap();
    assert!(validate_at(
        &live_cert,
        &live_key,
        "https://desk.example",
        Some(&fixture.root),
        clock(NOW),
        false,
    )
    .is_ok());

    OpenOptions::new()
        .write(true)
        .open(&live_cert)
        .unwrap()
        .set_len(MAX_PEM_BYTES + 1)
        .unwrap();
    assert!(read_pem(&live_cert, false).is_err());
}

#[test]
fn rejects_a_fifo_without_waiting_for_a_writer() {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::sync::mpsc;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tls-fifo");
    let filename = CString::new(path.as_os_str().as_bytes()).unwrap();
    // SAFETY: filename is a NUL-terminated path that stays live for this call.
    assert_eq!(unsafe { libc::mkfifo(filename.as_ptr(), 0o600) }, 0);
    let (send, receive) = mpsc::channel();
    let reader = std::thread::spawn(move || send.send(read_pem(&path, true)).unwrap());
    assert!(receive
        .recv_timeout(Duration::from_secs(2))
        .unwrap()
        .is_err());
    reader.join().unwrap();
}
