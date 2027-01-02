//! Owner-side configuration for local HTTPS addresses and app profiles.

use std::io::{self, Write};
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};

use super::{Connections, Direct};
use crate::http::{
    discovery::CanonicalOrigin,
    policy::HttpPolicy,
    settings::{HttpSettings, OriginMode},
    tls,
};

const USAGE: &str = "Usage
  build-bridge connections list
  build-bridge connections profile add --label NAME --bind IP:PORT --cert ABS_PATH --key ABS_PATH [--ca ABS_PATH]
  build-bridge connections profile remove ID
  build-bridge connections add --origin HTTPS_ORIGIN --bind IP:PORT --cert ABS_PATH --key ABS_PATH [ROUTE_OPTIONS] --accept-direct
  build-bridge connections test [ID]
  build-bridge connections test --origin HTTPS_ORIGIN --bind IP:PORT --cert ABS_PATH --key ABS_PATH [ROUTE_OPTIONS]
  build-bridge connections edit ID [ROUTE_OPTIONS] [--enable] [--accept-direct]
  build-bridge connections disable ID [--confirm-last-route]
  build-bridge connections remove ID [--confirm-last-route]
  build-bridge connections hosted --confirm-hosted
  build-bridge connections reload

Route options include --origin, --bind, --cert, --key, --ca ABS_PATH,
--default-roots, --app-origin HTTPS_ORIGIN (repeatable), and --default-app-origin.
Use --direct-termination only when the client connects straight to this
bridge. Without that declaration new routes require an explicit client choice.
A profile permits an owner to use that certificate and bind from the app.
Use protected local files for TLS keys. Review the Direct HTTPS disclosure
before passing --accept-direct.";

pub fn run(root: &Path, args: &[String]) -> Result<(), String> {
    run_with(root, args, &mut io::stdout().lock())
}

fn run_with(root: &Path, args: &[String], output: &mut dyn Write) -> Result<(), String> {
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    let message = match args.as_slice() {
        ["help" | "-h" | "--help"] => USAGE.to_owned(),
        ["reload"] => {
            let settings = Connections::load(root)?;
            settings.active().ok_or("no active Direct HTTPS address")?;
            super::persist_bytes(&root.join("connections.reload"), b"reload\n")?;
            "Certificate check requested.".into()
        }
        [command, flags @ ..] => configure(root, command, flags)?,
        [] => return Err(USAGE.into()),
    };
    writeln!(output, "{message}").map_err(|_| "cannot write connection summary".into())
}

fn configure(root: &Path, command: &str, args: &[&str]) -> Result<String, String> {
    let mut connections = Connections::load(root)?;
    match (command, args) {
        ("list", []) => list(&connections),
        ("add", flags) => save_route(root, &mut connections, None, flags),
        ("profile", flags) => profile(root, &mut connections, flags),
        ("test", flags) => test(&connections, flags),
        ("edit", [id, flags @ ..]) => {
            let index = route_index(&connections, id)?;
            save_route(root, &mut connections, Some(index), flags)
        }
        ("disable" | "remove", [id, flags @ ..]) => {
            retire(root, &mut connections, id, command == "remove", flags)
        }
        ("hosted", flags) => use_hosted(root, &mut connections, flags),
        _ => Err(USAGE.into()),
    }
}

fn list(connections: &Connections) -> Result<String, String> {
    let mode = match connections.mode {
        OriginMode::Personal => "Personal",
        OriginMode::Hosted => "Hosted",
    };
    let mut summary = format!(
        "Configured HTTPS mode {mode} (revision {})",
        connections.revision
    );
    for profile in &connections.profiles {
        summary.push_str(&format!(
            "\nProfile {}  {}  bind {}",
            profile.id, profile.label, profile.bind
        ));
    }
    for direct in &connections.direct {
        let origin = CanonicalOrigin::parse(&direct.settings.origin)
            .map_err(|_| "invalid saved Direct HTTPS origin")?;
        let status = if direct.enabled {
            "enabled"
        } else {
            "disabled"
        };
        summary.push_str(&format!(
            "\n{}  {}  bind {}  {status}  {}",
            direct.id,
            origin,
            direct.settings.bind,
            if direct.direct_termination {
                "direct"
            } else {
                "explicit choice"
            }
        ));
        if direct.imported && tls::validate(direct).is_ok_and(|tls| tls.unknown_issuer) {
            summary.push_str(&format!("\n{}", direct.issuer_warning()));
        }
    }
    Ok(summary)
}

pub(super) fn route_index(connections: &Connections, id: &str) -> Result<usize, String> {
    connections
        .direct
        .iter()
        .position(|direct| direct.id == id)
        .ok_or_else(|| "Direct HTTPS route not found".into())
}

fn profile(root: &Path, connections: &mut Connections, flags: &[&str]) -> Result<String, String> {
    match flags {
        ["add", args @ ..] => {
            let options = RouteOptions::parse(args)?;
            if options.origin.is_some()
                || options.enable
                || options.default_roots
                || options.accept_direct
                || options.direct_termination
                || options.default_app_origin
                || !options.app_origins.is_empty()
            {
                return Err(USAGE.into());
            }
            let id = uuid::Uuid::new_v4().to_string();
            connections.profiles.push(super::owner::Profile {
                id: id.clone(),
                label: options.label.ok_or("--label is required")?.to_owned(),
                bind: parse_bind(options.bind.ok_or("--bind is required")?)?,
                tls_cert: required_path(options.cert, None, "--cert")?,
                tls_key: required_path(options.key, None, "--key")?,
                ca: options.ca(None)?,
            });
            connections.commit(root)?;
            Ok(format!("Saved certificate and bind profile {id}."))
        }
        ["remove", id] => {
            let index = connections
                .profiles
                .iter()
                .position(|p| p.id == *id)
                .ok_or("profile not found")?;
            if connections
                .direct
                .iter()
                .any(|d| connections.profiles[index].matches(d))
            {
                return Err("edit or remove addresses using this profile first".into());
            }
            connections.profiles.remove(index);
            connections.commit(root)?;
            Ok("Removed certificate and bind profile.".into())
        }
        _ => Err(USAGE.into()),
    }
}

fn save_route(
    root: &Path,
    connections: &mut Connections,
    index: Option<usize>,
    args: &[&str],
) -> Result<String, String> {
    let options = RouteOptions::parse(args)?;
    let previous = index.map(|index| &connections.direct[index]);
    let accept = options.accept_direct;
    let route = options.build(previous)?;
    let disclosure = consent_required(previous, &route).then(|| consent(&route, connections.mode));
    if let (Some(disclosure), false) = (&disclosure, accept) {
        return Err(format!(
            "{disclosure}\nRerun with --accept-direct to confirm."
        ));
    }
    validate_local(&route)?;

    let id = route.id.clone();
    match index {
        Some(index) => connections.direct[index] = route,
        None => connections.direct.push(route),
    }
    // Before first start a local add still explicitly chooses personal
    // mode. An existing hosted tunnel stays independent of named addresses.
    if connections.revision == 0 {
        connections.mode = OriginMode::Personal;
    }
    connections.commit(root)?;
    let saved = format!("Saved Direct HTTPS route {id}.");
    Ok(match disclosure {
        Some(text) => format!("{text}\n{saved}"),
        None => saved,
    })
}

fn consent_required(previous: Option<&Direct>, next: &Direct) -> bool {
    previous.is_none_or(|previous| {
        previous.direct_termination != next.direct_termination
            || previous.settings.origin != next.settings.origin
            || previous.settings.allowed_origins != next.settings.allowed_origins
            || previous.ca != next.ca
            || (!previous.enabled && next.enabled)
    })
}

fn consent(route: &Direct, mode: OriginMode) -> String {
    let mut text = format!(
        "Direct HTTPS at {} terminates TLS on this bridge. The app and bridge can read code, prompts, and terminal traffic. Any proxy that terminates TLS can also read this traffic. The paired issuer receives this address, even on a private network.",
        route.settings.origin,
    );
    match &route.settings.allowed_origins {
        Some(origins) => text.push_str(&format!(
            "\nAllowed app origins are {}.",
            origins.join(", ")
        )),
        None => text.push_str("\nThe bridge's configured app origin is allowed."),
    }
    text.push_str(" Clients need to trust the certificate chain.");
    if mode == OriginMode::Hosted {
        text.push_str("\nA configured Build hosted tunnel stays separate.");
    }
    if route.direct_termination {
        text.push_str(" Only confirm direct termination if there is no intervening TLS proxy. Automatic can try this address.");
    } else {
        text.push_str(" Clients must choose this address explicitly.");
    }
    text
}

fn test(connections: &Connections, args: &[&str]) -> Result<String, String> {
    let route = match args {
        [] if connections.direct.len() > 1 => return Err("choose an HTTPS address by ID".into()),
        [] => connections
            .direct
            .first()
            .cloned()
            .ok_or("no Direct HTTPS route is configured")?,
        [id] if !id.starts_with("--") => connections.direct[route_index(connections, id)?].clone(),
        flags => RouteOptions::parse(flags)?.build(None)?,
    };
    let tls = validate_local(&route)?;
    if tls.unknown_issuer {
        return Ok(route.issuer_warning());
    }
    let origin = parse_origin(&route.settings.origin)?;
    Ok(format!(
        "Passed local Direct HTTPS checks for {origin}. Check reachability and certificate trust from a client device."
    ))
}

fn retire(
    root: &Path,
    connections: &mut Connections,
    id: &str,
    remove: bool,
    flags: &[&str],
) -> Result<String, String> {
    let index = route_index(connections, id)?;
    match flags {
        ["--confirm-last-route"] => (),
        [] if !remove && !connections.direct[index].enabled => return Ok("Direct HTTPS is already disabled.".into()),
        [] if connections.has_sibling(index) => (),
        [] => return Err("This is the last Direct HTTPS route. Removing or disabling it can disconnect clients. Rerun with --confirm-last-route to confirm.".into()),
        _ => return Err(USAGE.into()),
    }
    let message = if remove {
        connections.direct.remove(index);
        "Removed the Direct HTTPS route."
    } else {
        connections.direct[index].enabled = false;
        "Disabled the Direct HTTPS route."
    };
    connections.commit(root)?;
    Ok(message.into())
}

fn use_hosted(
    root: &Path,
    connections: &mut Connections,
    flags: &[&str],
) -> Result<String, String> {
    if connections.direct.iter().any(|route| !route.named) {
        return Err("Remove the Direct HTTPS route before requesting hosted HTTPS.".into());
    }
    let disclosure = "Requesting hosted HTTPS can provision a Build tunnel for eligible devices. Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare's edge, not at your Build bridge.";
    match flags {
        ["--confirm-hosted"] => (),
        [] => {
            return Err(format!(
                "{disclosure}\nRerun with --confirm-hosted to confirm."
            ));
        }
        _ => return Err(USAGE.into()),
    }
    if connections.mode != OriginMode::Hosted {
        connections.mode = OriginMode::Hosted;
        connections.commit(root)?;
    }
    Ok(format!("{disclosure}\nSaved hosted HTTPS mode."))
}

#[derive(Default)]
struct RouteOptions<'a> {
    origin: Option<&'a str>,
    bind: Option<&'a str>,
    cert: Option<&'a str>,
    key: Option<&'a str>,
    ca: Option<&'a str>,
    app_origins: Vec<&'a str>,
    default_roots: bool,
    default_app_origin: bool,
    enable: bool,
    accept_direct: bool,
    direct_termination: bool,
    label: Option<&'a str>,
}

impl<'a> RouteOptions<'a> {
    fn parse(mut args: &[&'a str]) -> Result<Self, String> {
        let mut options = Self::default();
        while let Some((&flag, remaining)) = args.split_first() {
            args = remaining;
            match flag {
                "--origin" => set_once(&mut options.origin, &mut args)?,
                "--bind" => set_once(&mut options.bind, &mut args)?,
                "--cert" => set_once(&mut options.cert, &mut args)?,
                "--key" => set_once(&mut options.key, &mut args)?,
                "--ca" => set_once(&mut options.ca, &mut args)?,
                "--app-origin" => options.app_origins.push(next_value(&mut args)?),
                "--default-roots" => options.default_roots = true,
                "--default-app-origin" => options.default_app_origin = true,
                "--enable" => options.enable = true,
                "--accept-direct" => options.accept_direct = true,
                "--direct-termination" => options.direct_termination = true,
                "--label" => set_once(&mut options.label, &mut args)?,
                _ => return Err(USAGE.into()),
            }
        }
        Ok(options)
    }

    fn build(self, previous: Option<&Direct>) -> Result<Direct, String> {
        if self.label.is_some() {
            return Err("--label requires profile add".into());
        }
        if self.enable && previous.is_none() {
            return Err("--enable requires editing an existing route".into());
        }
        let saved = previous.map(|route| &route.settings);
        let named_origin = self
            .origin
            .or_else(|| saved.map(|settings| settings.origin.as_str()))
            .ok_or("--origin is required")?;
        let origin = parse_origin(named_origin)?.to_string();
        let bind = self
            .bind
            .map(parse_bind)
            .transpose()?
            .or_else(|| saved.map(|settings| settings.bind))
            .ok_or("--bind is required")?;
        let tls_cert = required_path(
            self.cert,
            saved.map(|settings| settings.tls_cert.as_path()),
            "--cert",
        )?;
        let tls_key = required_path(
            self.key,
            saved.map(|settings| settings.tls_key.as_path()),
            "--key",
        )?;
        let allowed_origins = self.app_origins(saved)?;
        let ca = self.ca(previous)?;
        let id = previous.map_or_else(
            || uuid::Uuid::new_v4().to_string(),
            |route| route.id.clone(),
        );
        Ok(Direct {
            id,
            enabled: self.enable || previous.is_none_or(|route| route.enabled),
            settings: HttpSettings {
                bind,
                origin,
                tls_cert,
                tls_key,
                allowed_origins,
            },
            ca,
            imported: false,
            named: previous.is_none_or(|route| route.named),
            direct_termination: self.direct_termination
                || previous.is_some_and(|route| {
                    route.direct_termination && self.origin.is_none() && self.bind.is_none()
                }),
        })
    }

    fn app_origins(&self, saved: Option<&HttpSettings>) -> Result<Option<Vec<String>>, String> {
        if self.default_app_origin {
            return if self.app_origins.is_empty() {
                Ok(None)
            } else {
                Err("choose --app-origin or --default-app-origin".into())
            };
        }
        if self.app_origins.is_empty() {
            return saved
                .and_then(|settings| settings.allowed_origins.as_deref())
                .map(|origins| canonical_app_origins(origins.iter().map(String::as_str)))
                .transpose();
        }
        canonical_app_origins(self.app_origins.iter().copied()).map(Some)
    }

    fn ca(&self, previous: Option<&Direct>) -> Result<Option<PathBuf>, String> {
        match (self.ca, self.default_roots) {
            (Some(_), true) => Err("choose --ca or --default-roots".into()),
            (Some(path), false) => absolute_path(path).map(Some),
            (None, false) => Ok(previous.and_then(|route| route.ca.clone())),
            (None, true) => Ok(None),
        }
    }
}

fn next_value<'a>(args: &mut &[&'a str]) -> Result<&'a str, String> {
    let (&value, tail) = args.split_first().ok_or("route option requires a value")?;
    if value.starts_with("--") {
        return Err("route option requires a value".into());
    }
    *args = tail;
    Ok(value)
}

fn set_once<'a>(value: &mut Option<&'a str>, args: &mut &[&'a str]) -> Result<(), String> {
    if value.is_some() {
        return Err("each route option can be supplied once".into());
    }
    *value = Some(next_value(args)?);
    Ok(())
}

fn canonical_app_origins<'a>(
    origins: impl Iterator<Item = &'a str>,
) -> Result<Vec<String>, String> {
    let mut allowed = Vec::new();
    for value in origins {
        let origin = CanonicalOrigin::parse(value)
            .map_err(|_| "--app-origin requires an exact HTTPS origin")?
            .to_string();
        if allowed.len() == 16 || allowed.contains(&origin) {
            return Err("supply up to 16 distinct HTTPS app origins".into());
        }
        allowed.push(origin);
    }
    Ok(allowed)
}

pub(in crate::http) fn parse_origin(input: &str) -> Result<CanonicalOrigin, String> {
    let origin =
        CanonicalOrigin::parse(input).map_err(|_| "--origin requires an exact HTTPS origin")?;
    let authority = origin.as_str().strip_prefix("https://").unwrap_or_default();
    if reserved_host_label(authority) {
        return Err("the origin uses a reserved Build hosted tunnel hostname".into());
    }
    Ok(origin)
}

fn reserved_host_label(authority: &str) -> bool {
    // Match the hostname forms reserved before allocation by the issuer.
    let Some((label, _)) = authority.split_once('.') else {
        return false;
    };
    let Some((prefix, hex)) = label.split_once('-') else {
        return false;
    };
    matches!(prefix, "b" | "bd")
        && hex.len() == 32
        && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn parse_bind(input: &str) -> Result<SocketAddr, String> {
    input
        .parse::<SocketAddr>()
        .ok()
        .filter(|bind| bind.port() != 0)
        .ok_or_else(|| "--bind requires an explicit IP address and nonzero port".into())
}

fn required_path(input: Option<&str>, saved: Option<&Path>, flag: &str) -> Result<PathBuf, String> {
    match input {
        Some(value) => absolute_path(value),
        None => saved
            .map(Path::to_owned)
            .ok_or_else(|| format!("{flag} is required")),
    }
}

fn absolute_path(input: &str) -> Result<PathBuf, String> {
    let path = Path::new(input);
    if !path.is_absolute()
        || path.components().any(|part| part == Component::ParentDir)
        || input.len() > 4096
        || input.chars().any(char::is_control)
    {
        return Err("TLS file options require absolute local paths".into());
    }
    Ok(path.to_owned())
}

pub(super) fn validate_local(
    route: &Direct,
) -> Result<tls::ValidatedTls, tls::validation::ProfileError> {
    let settings = &route.settings;
    let origin = parse_origin(&settings.origin)?;
    let allowed = settings.allowed_origins.as_deref().unwrap_or_default();
    if settings.bind.port() == 0 {
        return Err("--bind requires an explicit IP address and nonzero port".into());
    }
    HttpPolicy::new(origin.as_str(), allowed)?;
    tls::validation::validate_profile(route)
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    use rcgen::{BasicConstraints, CertificateParams, ExtendedKeyUsagePurpose, IsCa, KeyPair};

    use super::*;

    const ORIGIN: &str = "https://bridge.example.test";
    const FILE_MARKER: &str = "private-marker";

    struct Fixture {
        directory: tempfile::TempDir,
        arguments: Vec<String>,
    }

    impl Fixture {
        fn new() -> Self {
            let directory = crate::test_support::private_tempdir();
            let paths = ["chain.pem", "private-marker.key", "ca.pem"]
                .map(|name| directory.path().join(name));
            let mut ca = CertificateParams::default();
            ca.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
            let ca_key = KeyPair::generate().unwrap();
            let ca = ca.self_signed(&ca_key).unwrap();
            let leaf_key = KeyPair::generate().unwrap();
            let mut leaf = CertificateParams::new(vec!["bridge.example.test".into()]).unwrap();
            leaf.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
            let leaf = leaf.signed_by(&leaf_key, &ca, &ca_key).unwrap();
            fs::write(&paths[0], leaf.pem()).unwrap();
            fs::write(&paths[1], leaf_key.serialize_pem()).unwrap();
            fs::set_permissions(&paths[1], fs::Permissions::from_mode(0o600)).unwrap();
            fs::write(&paths[2], ca.pem()).unwrap();

            let mut arguments = owned(&["--origin", ORIGIN, "--bind", "127.0.0.1:9443"]);
            for (flag, path) in ["--cert", "--key", "--ca"].into_iter().zip(paths) {
                arguments.extend([flag.into(), path.into_os_string().into_string().unwrap()]);
            }
            Self {
                directory,
                arguments,
            }
        }

        fn execute(&self, args: Vec<String>) -> Result<String, String> {
            let mut output = Vec::new();
            run_with(self.directory.path(), &args, &mut output)?;
            Ok(String::from_utf8(output).unwrap())
        }

        fn add(&self, flags: &[&str]) -> Result<String, String> {
            let mut args = owned(&["add"]);
            args.extend_from_slice(&self.arguments);
            args.extend(owned(flags));
            self.execute(args)
        }

        fn state(&self) -> Connections {
            Connections::load(self.directory.path()).unwrap()
        }
    }

    fn owned(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_owned()).collect()
    }

    fn list_with_home_profile(fixture: &Fixture) -> serde_json::Value {
        use crate::http::connections::owner::apply;
        use serde_json::json;

        let mut args = owned(&["profile", "add", "--label", "Home"]);
        args.extend_from_slice(&fixture.arguments[2..]);
        fixture.execute(args).unwrap();
        apply(fixture.directory.path(), json!({"action":"list"})).unwrap()
    }

    #[test]
    fn app_uses_only_local_profiles_and_rechecks_revision() {
        use crate::http::connections::owner::{apply, stage};
        use serde_json::json;
        let fixture = Fixture::new();
        let root = fixture.directory.path();
        let list = list_with_home_profile(&fixture);
        assert!(!list.to_string().contains(FILE_MARKER));
        let profile_id = &list["profiles"][0]["id"];
        let mut request =
            json!({"action":"test", "origin": ORIGIN, "revision":1, "profile_id":profile_id});
        let (_, target) = stage(root, request.clone()).unwrap();
        assert_eq!(target, crate::http::connections::probe::Listener::Staged);
        assert!(fixture.state().direct.is_empty());
        request["action"] = json!("add");
        assert!(apply(root, request.clone()).is_err());
        request["accept_direct"] = json!(true);
        for key in [
            "bind",
            "tls_key",
            "tls_cert",
            "command",
            "ca",
            "allowed_origins",
        ] {
            let mut invalid = request.clone();
            invalid[key] = json!("/other");
            assert!(apply(root, invalid).is_err());
        }
        let saved = apply(root, request.clone()).unwrap();
        assert_eq!(saved["revision"], 2);
        assert_eq!(saved["addresses"][0]["profile_id"], *profile_id);
        assert_eq!(
            saved["profiles"][0]["used_by"],
            json!([saved["addresses"][0]["id"]])
        );
        assert!(!saved.to_string().contains(FILE_MARKER));
        assert!(apply(root, request).is_err());
        assert_eq!(fixture.state().mode, OriginMode::Hosted);
    }

    #[test]
    fn app_keeps_the_profile_reserved_through_disable_and_edit() {
        use crate::http::connections::owner::apply;
        use serde_json::json;

        let fixture = Fixture::new();
        let root = fixture.directory.path();
        let list = list_with_home_profile(&fixture);
        let profile_id = &list["profiles"][0]["id"];
        let saved = apply(
            root,
            json!({
                "action": "add", "origin": ORIGIN, "revision": 1,
                "profile_id": profile_id, "accept_direct": true,
            }),
        )
        .unwrap();
        let id = &saved["addresses"][0]["id"];
        let mut retire = json!({"action":"disable","revision":2,"id":id});
        assert!(apply(root, retire.clone()).is_err());
        retire["confirm_last_route"] = json!(true);
        let disabled = apply(root, retire).unwrap();
        assert_eq!(disabled["addresses"][0]["enabled"], false);
        assert_eq!(disabled["profiles"][0]["used_by"], json!([id]));
        let edited = apply(root, json!({"action":"edit", "id":id, "origin":ORIGIN, "revision":3, "profile_id":profile_id, "accept_direct":true})).unwrap();
        assert_eq!(edited["addresses"][0]["id"], *id);
        assert_eq!(edited["addresses"][0]["enabled"], true);
        assert!(fixture
            .execute(owned(&["profile", "remove", profile_id.as_str().unwrap()]))
            .is_err());
        apply(
            root,
            json!({"action":"remove","revision":4,"id":id,"confirm_last_route":true}),
        )
        .unwrap();
        fixture
            .execute(owned(&["profile", "remove", profile_id.as_str().unwrap()]))
            .unwrap();
    }

    #[tokio::test]
    async fn alternate_certificate_on_a_live_bind_is_not_a_network_failure() {
        use crate::http::connections::{owner, probe};
        use serde_json::json;
        let fixture = Fixture::new();
        let replacement = Fixture::new();
        let root = fixture.directory.path();
        fixture.add(&["--accept-direct"]).unwrap();
        let mut args = owned(&["profile", "add", "--label", "Replacement"]);
        args.extend_from_slice(&replacement.arguments[2..]);
        fixture.execute(args).unwrap();
        let list = owner::apply(root, json!({"action": "list"})).unwrap();
        let id = &list["addresses"][0]["id"];
        let profile = &list["profiles"][0];
        assert_eq!(profile["used_by"], json!([id]));
        let mut request = json!({
            "action": "test", "id": id, "origin": ORIGIN, "profile_id": profile["id"],
            "revision": list["revision"],
        });
        let (draft, target) = owner::stage(root, request.clone()).unwrap();
        assert_eq!(
            probe::check(draft, target).await,
            json!({"reason":"in_use"})
        );
        let disabled = owner::apply(root, json!({
            "action": "disable", "id": id, "confirm_last_route": true, "revision": list["revision"],
        })).unwrap();
        request["revision"] = disabled["revision"].clone();
        let (_, target) = owner::stage(root, request).unwrap();
        assert_eq!(target, probe::Listener::Staged);

        // A disabled address still blocks a new wildcard profile on the same port.
        let mut args = owned(&[
            "profile",
            "add",
            "--label",
            "Wildcard",
            "--bind",
            "0.0.0.0:9443",
        ]);
        args.extend_from_slice(&replacement.arguments[4..]);
        fixture.execute(args).unwrap();
        let list = owner::apply(root, json!({"action": "list"})).unwrap();
        assert_eq!(list["profiles"][1]["used_by"], json!([id]));
    }

    #[test]
    fn independent_routes_refuse_origin_and_bind_aliases() {
        let mut fixture = Fixture::new();
        fixture.add(&["--accept-direct"]).unwrap();
        let first = fixture.state().direct[0].id.clone();
        fixture.arguments[3] = "127.0.0.1:9444".into();
        fixture.arguments[1] = "https://BRIDGE.example.test:443/".into();
        assert!(fixture.add(&["--accept-direct"]).is_err());
        fixture.arguments[1] = "https://bridge.example.test:444".into();
        for bind in [
            "0.0.0.0:9443",
            "[::]:9443",
            "[::ffff:127.0.0.1]:9443",
            "127.0.0.1:9443",
        ] {
            fixture.arguments[3] = bind.into();
            assert!(fixture.add(&["--accept-direct"]).is_err());
        }
        fixture.arguments[3] = "127.0.0.1:9444".into();
        fixture.add(&["--accept-direct"]).unwrap();
        let second = fixture.state().direct[1].id.clone();
        assert_ne!(first, second);
        fixture.execute(owned(&["disable", &first])).unwrap();
        assert!(fixture.execute(owned(&["remove", &second])).is_err());
        fixture.execute(owned(&["remove", &first])).unwrap();
        assert_eq!(fixture.state().active().unwrap().id, second);
    }

    #[test]
    fn untrusted_legacy_import_warns_until_first_successful_edit() {
        let mut fixture = Fixture::new();
        let ca = fixture.arguments.pop().unwrap();
        fixture.arguments.pop();
        assert!(fixture.add(&["--accept-direct"]).is_err());
        let load = || {
            Connections::initialize(fixture.directory.path(), |key| match key {
                "BRIDGE_HTTP_ENABLED" => Some("true".into()),
                "BRIDGE_HTTP_ORIGIN" => Some(ORIGIN.into()),
                "BRIDGE_HTTP_BIND" => Some(fixture.arguments[3].clone()),
                "BRIDGE_HTTP_TLS_CERT" => Some(fixture.arguments[5].clone()),
                "BRIDGE_HTTP_TLS_KEY" => Some(fixture.arguments[7].clone()),
                _ => None,
            })
            .unwrap()
        };
        let id = load().direct[0].id.clone();
        assert!(load().direct[0].imported);
        for command in [owned(&["list"]), owned(&["test", &id])] {
            let output = fixture.execute(command).unwrap();
            assert!(output.contains(&format!("build-bridge connections edit {id} --ca ")));
            assert!(!output.contains(FILE_MARKER));
        }
        assert!(fixture
            .execute(owned(&["edit", &id, "--bind", "127.0.0.1:8443"]))
            .is_err());
        assert!(load().direct[0].imported);
        fixture
            .execute(owned(&["edit", &id, "--ca", &ca, "--accept-direct"]))
            .unwrap();
        assert!(!load().direct[0].imported);
        assert!(!fixture.execute(owned(&["list"])).unwrap().contains("--ca"));
        assert!(fixture
            .execute(owned(&["edit", &id, "--default-roots", "--accept-direct"]))
            .is_err());
    }

    #[test]
    fn add_requires_consent_and_reports_only_route_metadata() {
        let fixture = Fixture::new();
        let error = fixture.add(&[]).unwrap_err();
        for text in [
            ORIGIN,
            "issuer",
            "bridge",
            "--accept-direct",
            "hosted",
            "proxy",
        ] {
            assert!(error.contains(text), "missing {text:?} from disclosure");
        }
        assert!(fixture.state().direct.is_empty());

        fixture.add(&["--accept-direct"]).unwrap();
        let saved = fixture.state();
        assert_eq!(saved.mode, OriginMode::Personal);
        assert_eq!(saved.direct[0].settings.origin, ORIGIN);
        let output = fixture.execute(owned(&["list"])).unwrap();
        assert!(output.contains(ORIGIN));
        assert!(output.contains(&saved.direct[0].id));
        assert!(!output.contains(FILE_MARKER));
        assert!(fixture.add(&["--accept-direct"]).is_err());
        assert_eq!(fixture.state().revision, saved.revision);
    }

    #[test]
    fn test_is_local_and_disable_remove_and_hosted_require_explicit_consent() {
        let mut fixture = Fixture::new();
        let bound = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        fixture.arguments[3] = bound.local_addr().unwrap().to_string();
        let mut test = owned(&["test"]);
        test.extend_from_slice(&fixture.arguments);
        let output = fixture.execute(test).unwrap();
        assert!(output.contains("local"));
        assert!(fixture.state().direct.is_empty());
        fixture.add(&["--accept-direct"]).unwrap();
        let saved = fixture.state();
        let id = &saved.direct[0].id;
        fixture.execute(owned(&["test", id])).unwrap();

        for command in ["disable", "remove"] {
            let error = fixture.execute(owned(&[command, id])).unwrap_err();
            assert!(error.contains("--confirm-last-route"));
            assert_eq!(fixture.state().revision, saved.revision);
        }
        fixture
            .execute(owned(&["disable", id, "--confirm-last-route"]))
            .unwrap();
        assert!(!fixture.state().direct[0].enabled);
        assert!(fixture.execute(owned(&["edit", id, "--enable"])).is_err());
        fixture
            .execute(owned(&["edit", id, "--enable", "--accept-direct"]))
            .unwrap();
        assert!(fixture.state().direct[0].enabled);
        fixture
            .execute(owned(&["remove", id, "--confirm-last-route"]))
            .unwrap();
        assert_eq!(fixture.state().mode, OriginMode::Personal);
        assert!(fixture.state().direct.is_empty());
        let disclosure = "Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare's edge, not at your Build bridge.";
        let error = fixture.execute(owned(&["hosted"])).unwrap_err();
        assert!(error.contains(disclosure), "{error}");
        assert!(error.contains("--confirm-hosted"));
        let output = fixture
            .execute(owned(&["hosted", "--confirm-hosted"]))
            .unwrap();
        assert!(output.contains(disclosure), "{output}");
        assert_eq!(fixture.state().mode, OriginMode::Hosted);
    }

    #[test]
    fn refuses_unsafe_inputs_and_masks_tls_paths() {
        let fixture = Fixture::new();
        fixture.add(&["--accept-direct"]).unwrap();
        let saved = fixture.state();
        let id = &saved.direct[0].id;
        for (option, value) in [
            ("--bind", "localhost:9443"),
            ("--bind", "[::1]:0"),
            (
                "--origin",
                "https://bd-0123456789abcdef0123456789abcdef.example.test",
            ),
            ("--origin", "https://127.1"),
            ("--origin", "https://bridge.example.test/path"),
            ("--app-origin", "*"),
            ("--key", "relative-private-marker.key"),
            ("--cert", "/private-marker/../certificate.pem"),
            ("--ca", "/private-marker/no-such-file.pem"),
            ("--unknown-private-marker", "value"),
        ] {
            let args = owned(&["edit", id, option, value, "--accept-direct"]);
            let error = fixture.execute(args).unwrap_err();
            assert!(!error.contains(FILE_MARKER), "unmasked diagnostic");
            assert_eq!(fixture.state().revision, saved.revision);
        }
        let error = fixture
            .execute(owned(&[
                "edit",
                id,
                "--app-origin",
                "https://app.example.test",
            ]))
            .unwrap_err();
        assert!(error.contains("--accept-direct"));
        assert_eq!(fixture.state().revision, saved.revision);
        fixture
            .execute(owned(&[
                "edit",
                id,
                "--app-origin",
                "https://APP.example.test:443/",
                "--accept-direct",
            ]))
            .unwrap();
        let saved = fixture.state();
        assert_eq!(saved.direct[0].id, *id);
        assert_eq!(
            saved.direct[0].settings.allowed_origins.as_deref().unwrap(),
            &["https://app.example.test"]
        );
    }
}
