//! Offline validation for a personal HTTPS identity and its advertised origin.

use std::cell::Cell;
use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::RootCertStore;
use sha2::{Digest, Sha256};
use webpki::{EndEntityCert, KeyUsage, VerifiedPath};
use x509_parser::{certificate::X509Certificate, parse_x509_certificate};

use crate::http::discovery::CanonicalOrigin;

use super::{build_identity, parse_certificates, read_pem, LoadedTls};

pub struct ValidatedTls {
    pub identity: LoadedTls,
    /// Earliest expiration among the leaf and intermediates that verified.
    pub expires: SystemTime,
    /// Digest of the ordered DER chain served by this identity.
    pub chain_digest: [u8; 32],
    pub unknown_issuer: bool,
}

pub fn validate(route: &crate::http::connections::Direct) -> Result<ValidatedTls, String> {
    validate_profile(route).map_err(String::from)
}

// Keep the CLI's detailed diagnostics local. The setup service recognizes
// only the three typed failures below, never arbitrary text from a file.
#[derive(Debug, thiserror::Error)]
pub(in crate::http) enum ProfileError {
    #[error("HTTP TLS certificate SAN does not match the HTTPS origin")]
    Name,
    #[error("HTTP TLS certificate chain has expired")]
    Expired,
    #[error("HTTP TLS chain does not reach a trusted CA")]
    Untrusted,
    #[error("{0}")]
    Other(String),
}

impl From<String> for ProfileError {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

impl From<&str> for ProfileError {
    fn from(message: &str) -> Self {
        Self::Other(message.into())
    }
}

impl From<ProfileError> for String {
    fn from(error: ProfileError) -> Self {
        error.to_string()
    }
}

pub(in crate::http) fn validate_profile(
    route: &crate::http::connections::Direct,
) -> Result<ValidatedTls, ProfileError> {
    let settings = &route.settings;
    let validated = validate_at(
        &settings.tls_cert,
        &settings.tls_key,
        &settings.origin,
        route.ca.as_deref(),
        SystemTime::now(),
        route.imported,
    )?;
    if validated.expires <= SystemTime::now() {
        return Err(ProfileError::Expired);
    }
    Ok(validated)
}

pub(super) fn validate_at(
    cert_path: &Path,
    key_path: &Path,
    origin: &str,
    ca_path: Option<&Path>,
    now: SystemTime,
    imported: bool,
) -> Result<ValidatedTls, ProfileError> {
    let server_name = server_name(origin)?;
    let certificates = parse_certificates(&read_pem(cert_path, false)?)?;
    let key_bytes = read_pem(key_path, true)?;
    let roots = load_roots(ca_path)?;
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let (expires, unknown_issuer) = verify_chain(
        &certificates,
        &server_name,
        &roots,
        &provider,
        now,
        imported && ca_path.is_none(),
    )?;
    let chain_digest = chain_digest(&certificates);
    let identity = build_identity(certificates, &key_bytes, provider)?;
    Ok(ValidatedTls {
        identity,
        expires,
        chain_digest,
        unknown_issuer,
    })
}

pub(in crate::http) fn server_name(origin: &str) -> Result<ServerName<'static>, String> {
    let invalid_origin = "invalid HTTPS origin for HTTP TLS";
    let origin = CanonicalOrigin::parse(origin).map_err(|_| invalid_origin)?;
    let url = reqwest::Url::parse(origin.as_str()).map_err(|_| invalid_origin)?;
    let host = url.host_str().ok_or(invalid_origin)?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(ServerName::from(ip));
    }
    ServerName::try_from(host.to_owned()).map_err(|_| invalid_origin.into())
}

pub(in crate::http) fn load_roots(ca_path: Option<&Path>) -> Result<RootCertStore, String> {
    let mut roots = RootCertStore::empty();
    // Native stores can contain entries unusable by rustls. Trust comes only
    // from the entries it could import and any explicitly configured CA PEM.
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    if let Some(path) = ca_path {
        let pem = read_pem(path, false)?;
        for certificate in parse_certificates(&pem)? {
            let invalid_ca = "invalid HTTP TLS private CA certificate";
            let ca = parse_one_certificate(&certificate).map_err(|_| invalid_ca)?;
            if !ca.is_ca() {
                return Err(invalid_ca.into());
            }
            check_key_usage(&ca, true).map_err(|_| invalid_ca)?;
            roots.add(certificate).map_err(|_| invalid_ca)?;
        }
    }
    Ok(roots)
}

fn verify_chain(
    certificates: &[CertificateDer<'static>],
    server_name: &ServerName<'_>,
    roots: &RootCertStore,
    provider: &CryptoProvider,
    now: SystemTime,
    allow_unknown_issuer: bool,
) -> Result<(SystemTime, bool), ProfileError> {
    let now = UnixTime::since_unix_epoch(
        now.duration_since(UNIX_EPOCH)
            .map_err(|_| "system clock precedes Unix epoch")?,
    );
    let (leaf, intermediates) = certificates
        .split_first()
        .ok_or("HTTP TLS certificate chain is empty")?;
    // Some clients may inspect extra entries even when a shorter path works.
    for certificate in certificates {
        parse_one_certificate(certificate).map_err(chain_error)?;
    }
    let leaf = EndEntityCert::try_from(leaf).map_err(chain_error)?;
    leaf.verify_is_valid_for_subject_name(server_name)
        .map_err(chain_error)?;

    // Reject invalid candidate paths without discarding other valid paths
    // (for example, when several cross-signed intermediates were supplied).
    let verified_expiry = Cell::new(None);
    let check_path = |path: &VerifiedPath<'_>| {
        let expires = path_expiry(path, now)?;
        verified_expiry.set(Some(expires));
        Ok(())
    };
    let result = leaf.verify_for_usage(
        provider.signature_verification_algorithms.all,
        &roots.roots,
        intermediates,
        now,
        KeyUsage::server_auth(),
        None,
        Some(&check_path),
    );
    let (deadline, unknown_issuer) = match result {
        Ok(_) => (
            verified_expiry.get().ok_or("missing certificate expiry")?,
            false,
        ),
        Err(webpki::Error::UnknownIssuer) if allow_unknown_issuer => {
            // Only the server's own imported identity can lack a local trust
            // anchor. Never change client trust. WebPKI checked the leaf's
            // dates, EKU and role, but no verified path ran our callback.
            (
                imported_expiry(certificates, now).map_err(chain_error)?,
                true,
            )
        }
        Err(error) => return Err(chain_error(error)),
    };
    let expires = UNIX_EPOCH
        .checked_add(Duration::from_secs(deadline.as_secs()))
        .ok_or("invalid HTTP TLS certificate expiry")?;
    Ok((expires, unknown_issuer))
}

fn imported_expiry(
    certificates: &[CertificateDer<'_>],
    now: UnixTime,
) -> Result<UnixTime, webpki::Error> {
    let (leaf, chain) = certificates.split_first().ok_or(webpki::Error::BadDer)?;
    let deadline = certificate_expiry(leaf, now, false)?;
    chain.iter().try_fold(deadline, |expiry, der| {
        let ca = parse_one_certificate(der)?;
        if !ca.is_ca() {
            return Err(webpki::Error::EndEntityUsedAsCa);
        }
        if ca.validity().not_before.timestamp() > now.as_secs() as i64 {
            return Err(webpki::Error::InvalidCertValidity);
        }
        if let Some(eku) = ca
            .extended_key_usage()
            .map_err(|_| webpki::Error::ExtensionValueInvalid)?
        {
            if !eku.value.server_auth && !eku.value.any {
                return Err(webpki::Error::ExtensionValueInvalid);
            }
        }
        certificate_expiry(der, now, true).map(|time| time.min(expiry))
    })
}

fn path_expiry(path: &VerifiedPath<'_>, now: UnixTime) -> Result<UnixTime, webpki::Error> {
    let leaf = certificate_expiry(&path.end_entity().der(), now, false)?;
    path.intermediate_certificates()
        .try_fold(leaf, |expires, intermediate| {
            certificate_expiry(&intermediate.der(), now, true).map(|time| time.min(expires))
        })
}

fn certificate_expiry(
    der: &CertificateDer<'_>,
    now: UnixTime,
    ca: bool,
) -> Result<UnixTime, webpki::Error> {
    let certificate = parse_one_certificate(der)?;
    check_key_usage(&certificate, ca)?;

    let seconds = u64::try_from(certificate.validity().not_after.timestamp())
        .map_err(|_| webpki::Error::InvalidCertValidity)?;
    let not_after = UnixTime::since_unix_epoch(Duration::from_secs(seconds));
    // WebPKI accepts the certificate at equality. The listener stops at
    // the deadline, so a candidate must still be valid strictly after now.
    if now >= not_after {
        return Err(webpki::Error::CertExpired {
            time: now,
            not_after,
        });
    }
    Ok(not_after)
}

fn check_key_usage(certificate: &X509Certificate<'_>, ca: bool) -> Result<(), webpki::Error> {
    // WebPKI verifies extended key usage. Enforce the separate KeyUsage
    // extension when present for TLS signing and certificate signing.
    if let Some(usage) = certificate
        .key_usage()
        .map_err(|_| webpki::Error::ExtensionValueInvalid)?
    {
        let allowed = if ca {
            usage.value.key_cert_sign()
        } else {
            usage.value.digital_signature()
        };
        if !allowed {
            return Err(webpki::Error::ExtensionValueInvalid);
        }
    }
    Ok(())
}

fn parse_one_certificate<'a>(
    der: &'a CertificateDer<'_>,
) -> Result<X509Certificate<'a>, webpki::Error> {
    match parse_x509_certificate(der.as_ref()) {
        Ok(([], certificate)) => Ok(certificate),
        _ => Err(webpki::Error::BadDer),
    }
}

fn chain_error(error: webpki::Error) -> ProfileError {
    match error {
        webpki::Error::CertNotValidForName(_) => ProfileError::Name,
        webpki::Error::CertExpired { .. } => ProfileError::Expired,
        webpki::Error::CertNotValidYet { .. } => {
            "HTTP TLS certificate chain is not yet valid".into()
        }
        webpki::Error::UnknownIssuer => ProfileError::Untrusted,
        webpki::Error::RequiredEkuNotFoundContext(_) | webpki::Error::ExtensionValueInvalid => {
            "HTTP TLS certificate chain has invalid key usage or extensions".into()
        }
        _ => "HTTP TLS certificate chain failed verification".into(),
    }
}

fn chain_digest(certificates: &[CertificateDer<'_>]) -> [u8; 32] {
    let mut hash = Sha256::new();
    for certificate in certificates {
        let der = certificate.as_ref();
        hash.update((der.len() as u64).to_be_bytes());
        hash.update(der);
    }
    hash.finalize().into()
}

// The issuer learns only a saved origin. Bound each profile's share of the
// sealed listing and never take names from intermediate certificates or CNs.
pub(in crate::http) fn published_origins(path: &Path, port: u16) -> Vec<String> {
    use x509_parser::extensions::GeneralName;
    let Ok(chain) = read_pem(path, false).and_then(|pem| parse_certificates(&pem)) else {
        return Vec::new();
    };
    let Ok(leaf) = parse_one_certificate(&chain[0]) else {
        return Vec::new();
    };
    let Ok(Some(names)) = leaf.subject_alternative_name() else {
        return Vec::new();
    };
    let mut remaining = 1536usize;
    let mut origins = Vec::new();
    for name in &names.value.general_names {
        let host = match name {
            GeneralName::DNSName(dns)
                if dns.is_ascii()
                    && dns.len() <= 253
                    && dns
                        .bytes()
                        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'.' | b'-'))
                    && dns.parse::<IpAddr>().is_err() =>
            {
                dns.to_ascii_lowercase()
            }
            GeneralName::IPAddress(bytes) => match **bytes {
                [a, b, c, d] => std::net::Ipv4Addr::new(a, b, c, d).to_string(),
                _ => {
                    let Ok(ip) = <[u8; 16]>::try_from(*bytes) else {
                        continue;
                    };
                    format!("[{}]", std::net::Ipv6Addr::from(ip))
                }
            },
            _ => continue,
        };
        let Ok(origin) =
            crate::http::connections::cli::parse_origin(&format!("https://{host}:{port}"))
        else {
            continue;
        };
        let origin = origin.to_string();
        if origins.contains(&origin) {
            continue;
        }
        let Some(left) = remaining.checked_sub(origin.len() + 3) else {
            break;
        };
        remaining = left;
        origins.push(origin);
    }
    origins
}

#[cfg(test)]
mod publication {
    use super::*;

    #[test]
    fn uses_only_concrete_leaf_sans_and_canonicalizes_the_port() {
        let directory = crate::test_support::private_tempdir();
        let path = directory.path().join("chain");
        let cert = |names: &[&str]| {
            rcgen::generate_simple_self_signed(
                names.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            )
            .unwrap()
            .cert
            .pem()
        };
        let leaf = cert(&[
            "*.example.org",
            "Desk.example.org",
            "desk.example.org",
            "192.168.1.4",
            "::1",
        ]);
        std::fs::write(&path, leaf + &cert(&["authority.example.org"])).unwrap();
        assert_eq!(
            published_origins(&path, 443),
            [
                "https://desk.example.org",
                "https://192.168.1.4",
                "https://[::1]",
            ]
        );
        assert_eq!(
            published_origins(&path, 9443)[0],
            "https://desk.example.org:9443"
        );
        std::fs::write(&path, "invalid").unwrap();
        assert!(published_origins(&path, 9443).is_empty());
    }
}
