//! Local Tailscale integration. Only a sealed owner action may provision a
//! profile. Renewal belongs to its enabled listener and uses that same identity.
use super::{Direct, HttpSettings};
use crate::http::tls;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::net::{IpAddr, SocketAddr};
use std::os::unix::fs::{symlink, DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

#[cfg(test)]
mod tests;

type Result<T> = std::result::Result<T, &'static str>;
const FAILED: &str = "tailscale_failed";
const HTTPS: &str = "tailscale_https";
const RENEW_BEFORE: Duration = Duration::from_secs(30 * 86400);
const PORT: u16 = 9443;
const MAX_STATUS: u64 = 256 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::http) struct Offer {
    pub origin: String,
    pub bind: SocketAddr,
}

impl Offer {
    fn route(&self, root: &Path, id: &str) -> Direct {
        let live = directory(root, self, id).join("current");
        Direct {
            id: id.to_owned(),
            enabled: true,
            imported: false,
            named: true,
            direct_termination: true,
            ca: None,
            settings: HttpSettings {
                origin: self.origin.clone(),
                bind: self.bind,
                allowed_origins: None,
                tls_cert: live.join("cert.pem"),
                tls_key: live.join("key.pem"),
            },
        }
    }
}

#[derive(Deserialize)]
struct Status {
    #[serde(rename = "BackendState")]
    state: String,
    #[serde(rename = "Self")]
    local: Option<Local>,
    #[serde(rename = "CurrentTailnet")]
    tailnet: Option<Tailnet>,
    #[serde(rename = "CertDomains")]
    domains: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct Tailnet {
    #[serde(rename = "MagicDNSEnabled")]
    magic_dns: Option<bool>,
}

#[derive(Deserialize)]
struct Local {
    #[serde(rename = "DNSName")]
    name: String,
    #[serde(rename = "TailscaleIPs")]
    ips: Option<Vec<IpAddr>>,
}

fn parse_status(data: &[u8]) -> Result<Offer> {
    let status: Status = serde_json::from_slice(data).map_err(|_| FAILED)?;
    if status.state != "Running" {
        return Err("tailscale_off");
    }
    let local = status.local.ok_or("tailscale_off")?;
    let name = local
        .name
        .strip_suffix('.')
        .unwrap_or(&local.name)
        .to_ascii_lowercase();
    if status.tailnet.and_then(|t| t.magic_dns) == Some(false)
        || name.len() > 253
        || !name.ends_with(".ts.net")
        || name.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        || !status
            .domains
            .unwrap_or_default()
            .iter()
            .any(|s| s.eq_ignore_ascii_case(&name))
    {
        return Err(HTTPS);
    }
    // Never let the status response select a wildcard, loopback or LAN bind.
    let ip = local
        .ips
        .unwrap_or_default()
        .into_iter()
        .filter(|ip| match ip {
            IpAddr::V4(addr) => matches!(addr.octets(), [100, 64..=127, _, _]),
            IpAddr::V6(addr) => addr.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
        })
        .min_by_key(IpAddr::is_ipv6)
        .ok_or("tailscale_off")?;
    Ok(Offer {
        origin: format!("https://{name}:{PORT}"),
        bind: SocketAddr::new(ip, PORT),
    })
}

fn program() -> Result<&'static Path> {
    // A service's PATH may include user workspaces or omit Homebrew entirely.
    #[cfg(target_os = "macos")]
    let candidates = [
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
    ];
    #[cfg(not(target_os = "macos"))]
    let candidates = ["/usr/bin/tailscale", "/usr/local/bin/tailscale"];
    candidates
        .into_iter()
        .map(Path::new)
        .find(|path| {
            path.metadata().is_ok_and(|m| {
                m.is_file()
                    && m.mode() & 0o111 != 0
                    && m.mode() & 0o022 == 0
                    && (m.uid() == 0 || m.uid() == rustix::process::geteuid().as_raw())
            })
        })
        .ok_or("tailscale_missing")
}

fn cli_error(bytes: &[u8]) -> &'static str {
    let message = String::from_utf8_lossy(bytes).to_ascii_lowercase();
    if [
        "denied",
        "permission",
        "not authorized",
        "not permitted",
        "must be root",
        "403",
    ]
    .iter()
    .any(|s| message.contains(s))
    {
        "tailscale_permission"
    } else if message.contains("does not support") || message.contains("enable https") {
        HTTPS
    } else if message.contains("not running")
        || message.contains("failed to connect to local tailscaled")
    {
        "tailscale_off"
    } else {
        FAILED
    }
}

// A timeout or cancellation drops the child. Never surface CLI text, the
// machine inventory or any certificate output to logs or the caller.
async fn run(command: &mut Command, staging: Option<&Path>) -> Result<Vec<u8>> {
    let status = staging.is_none();
    let seconds = if status { 2 } else { 12 };
    command
        .kill_on_drop(true)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .stdout(if status {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    if let Some(directory) = staging {
        command.env("TMPDIR", directory);
    }
    if let Some(home) = std::env::var_os("HOME") {
        command.env("HOME", home);
    }
    let mut child = command.spawn().map_err(|_| "tailscale_missing")?;
    let mut err = child.stderr.take().ok_or(FAILED)?.take(4096);
    let out = child.stdout.take();
    let mut error = Vec::new();
    let mut data = Vec::new();
    let exit = tokio::time::timeout(Duration::from_secs(seconds), async {
        let read = async {
            if let Some(out) = out {
                out.take(MAX_STATUS + 1).read_to_end(&mut data).await?;
            }
            Ok::<_, std::io::Error>(())
        };
        tokio::try_join!(child.wait(), err.read_to_end(&mut error), read)
    })
    .await
    .map_err(|_| FAILED)?
    .map_err(|_| FAILED)?
    .0;
    if !exit.success() {
        return Err(cli_error(&error));
    }
    if data.len() as u64 > MAX_STATUS {
        return Err(FAILED);
    }
    Ok(data)
}

async fn discover_with(binary: &Path) -> Result<Offer> {
    let mut command = Command::new(binary);
    command.args(["status", "--json", "--peers=false"]);
    parse_status(&run(&mut command, None).await?)
}

pub(in crate::http) async fn discover() -> Result<Offer> {
    discover_with(program()?).await
}

// The path binds renewal consent to one issuance, name and socket without
// changing the settings schema read by older bridges.
pub(in crate::http) fn directory(root: &Path, offer: &Offer, id: &str) -> PathBuf {
    let digest = Sha256::digest(format!("{id}\n{}\n{}", offer.origin, offer.bind));
    root.join(format!("tailscale-{id}-{digest:x}"))
}

fn identity(route: &Direct) -> Offer {
    Offer {
        origin: route.settings.origin.clone(),
        bind: route.settings.bind,
    }
}

fn managed_directory(root: &Path, route: &Direct) -> Option<PathBuf> {
    // Re-adding a profile changes the route ID. Match the full expected
    // paths from the original issuance UUID, including the identity digest.
    if !route.enabled || !route.direct_termination || route.imported || route.ca.is_some() {
        return None;
    }
    let cert = &route.settings.tls_cert;
    let dir = cert.parent()?.parent()?;
    let id = dir
        .file_name()?
        .to_str()?
        .strip_prefix("tailscale-")?
        .get(..36)?;
    if !super::canonical_id(id) {
        return None;
    }
    let expected = identity(route).route(root, id);
    (*cert == expected.settings.tls_cert && route.settings.tls_key == expected.settings.tls_key)
        .then(|| dir.to_owned())
}

pub(in crate::http) fn managed(root: &Path, route: &Direct) -> bool {
    managed_directory(root, route).is_some()
}

fn private(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|m| {
        m.is_dir() && m.uid() == rustix::process::geteuid().as_raw() && m.mode() & 0o077 == 0
    })
}

pub(in crate::http) async fn issue(
    root: &Path,
    offer: &Offer,
    id: &str,
) -> Result<(PathBuf, PathBuf)> {
    let binary = program()?;
    if !super::canonical_id(id) || !root.is_absolute() || !private(root) {
        return Err(FAILED);
    }
    let dir = directory(root, offer, id);
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&dir)
        .map_err(|_| FAILED)?;
    let route = offer.route(root, id);
    if let Err(error) = replace(&dir, &route, binary).await {
        let _ = fs::remove_dir_all(dir);
        return Err(error);
    }
    Ok((route.settings.tls_cert, route.settings.tls_key))
}

// Only the issuance path can report a bridge renewal. The file watcher
// never infers one from the directory name, hostname or new key. The local
// receipt identifies the previous issued leaf, not an owner trust decision.
#[derive(PartialEq, Eq)]
enum Predecessor {
    Issued(String),
    Unverified(Option<String>),
}

fn predecessor(dir: &Path, route: &Direct) -> Predecessor {
    let settings = &route.settings;
    // Match the private key even when the previous certificate has expired.
    let Ok(pair) = tls::load_identity(&settings.tls_cert, &settings.tls_key) else {
        return Predecessor::Unverified(None);
    };
    let leaf = pair.certificate_fingerprint;
    let receipt = dir.join("current").join(format!("issued-{leaf}"));
    if receipt
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() == 0)
    {
        Predecessor::Issued(leaf)
    } else {
        Predecessor::Unverified(Some(leaf))
    }
}

async fn replace(dir: &Path, route: &Direct, binary: &Path) -> Result<()> {
    if !private(dir) {
        return Err(FAILED);
    }
    let previous = predecessor(dir, route);
    let offer = discover_with(binary).await?;
    if offer != identity(route) {
        return Err("tailscale_changed");
    }
    let name = offer
        .origin
        .strip_prefix("https://")
        .and_then(|s| s.split_once(':'))
        .ok_or(FAILED)?
        .0;
    let staged = tempfile::Builder::new()
        .prefix("pair-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(dir)
        .map_err(|_| FAILED)?;
    let mut candidate = route.clone();
    candidate.settings.tls_cert = staged.path().join("cert.pem");
    candidate.settings.tls_key = staged.path().join("key.pem");
    let mut command = Command::new(binary);
    command.args(["cert", "--min-validity=720h"]);
    for (flag, path) in [
        ("--cert-file=", &candidate.settings.tls_cert),
        ("--key-file=", &candidate.settings.tls_key),
    ] {
        let mut arg = std::ffi::OsString::from(flag);
        arg.push(path);
        command.arg(arg);
    }
    command.arg(name);
    run(&mut command, Some(staged.path())).await?;
    let next = tokio::task::spawn_blocking(move || tls::validate(&candidate))
        .await
        .map_err(|_| FAILED)?
        .map_err(|_| FAILED)?;
    let leaf = next.identity.certificate_fingerprint;
    fs::File::create_new(staged.path().join(format!("issued-{leaf}"))).map_err(|_| FAILED)?;
    if predecessor(dir, route) != previous {
        return Err("tailscale_changed");
    }
    publish(dir, staged)
}

// Publish both files in one rename. The listener's normal reload path handles
// leaf changes, endpoint acknowledgement and retiring previous sessions.
fn publish(dir: &Path, staged: tempfile::TempDir) -> Result<()> {
    let current = dir.join("current");
    let old = fs::read_link(&current).ok();
    let link = staged.path().join("next");
    symlink(staged.path().file_name().ok_or(FAILED)?, &link).map_err(|_| FAILED)?;
    fs::rename(link, current).map_err(|_| FAILED)?;
    let _ = staged.keep();
    if let Some(old) = old.filter(|p| {
        p.file_name() == Some(p.as_os_str())
            && p.as_os_str().as_encoded_bytes().starts_with(b"pair-")
    }) {
        let _ = fs::remove_dir_all(dir.join(old));
    }
    Ok(())
}

async fn renew(root: &Path, route: &Direct) -> Result<()> {
    let saved = route.clone();
    let root_path = root.to_owned();
    let due = tokio::task::spawn_blocking(move || {
        let active = super::Connections::load(&root_path).is_ok_and(|s| s.direct.contains(&saved));
        active
            && tls::validate(&saved)
                .ok()
                .is_none_or(|tls| tls.expires <= SystemTime::now() + RENEW_BEFORE)
    })
    .await
    .map_err(|_| FAILED)?;
    if due {
        let dir = managed_directory(root, route).ok_or(FAILED)?;
        replace(&dir, route, program()?).await?;
    }
    Ok(())
}

pub(super) async fn maintain(root: &Path, route: &Direct) {
    loop {
        let delay = match renew(root, route).await {
            Ok(()) => 12 * 3600,
            Err(_) => {
                eprintln!("Unable to renew the Tailscale certificate. Check Tailscale access and HTTPS settings. Retrying in one hour.");
                3600
            }
        };
        tokio::time::sleep(Duration::from_secs(delay)).await;
    }
}
