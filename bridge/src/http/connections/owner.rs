//! Owner operations after sealed request authorization. Only local CLI
//! profiles and the discovered Tailscale identity can supply paths or binds.
use super::tailscale::{self, Offer};
use super::{canonical_id, cli, overlap, probe::Listener, Connections, Direct, HttpSettings};
use crate::http::tls::validation::ProfileError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};

#[cfg(test)]
mod tests;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Profile {
    pub id: String,
    pub label: String,
    pub bind: SocketAddr,
    pub tls_cert: PathBuf,
    pub tls_key: PathBuf,
    pub ca: Option<PathBuf>,
}

impl Profile {
    pub(super) fn validate(&self) -> Result<(), String> {
        if !canonical_id(&self.id)
            || self.label.trim().is_empty()
            || self.label.len() > 80
            || self
                .label
                .chars()
                .any(|c| c.is_control() || matches!(c, '/' | '\\'))
            || self.bind.port() == 0
            || !self.tls_cert.is_absolute()
            || !self.tls_key.is_absolute()
            || self.ca.as_ref().is_some_and(|path| !path.is_absolute())
        {
            return Err("invalid certificate profile or label".into());
        }
        Ok(())
    }

    pub(super) fn matches(&self, route: &Direct) -> bool {
        self.bind == route.settings.bind
            && self.tls_cert == route.settings.tls_cert
            && self.tls_key == route.settings.tls_key
            && self.ca == route.ca
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, tag = "action", rename_all = "lowercase")]
enum Request {
    List {},
    Test {
        #[serde(default)]
        diagnostics: bool,
        #[serde(default)]
        certificate_reasons: Value,
        revision: u64,
        id: Option<String>,
        origin: String,
        profile_id: String,
    },
    Tailscale {
        revision: u64,
        origin: String,
        bind: SocketAddr,
        accept_public_name: bool,
        renew_id: Option<String>,
    },
    Add {
        revision: u64,
        origin: String,
        profile_id: String,
        accept_direct: bool,
    },
    Edit {
        revision: u64,
        id: String,
        origin: String,
        profile_id: String,
        accept_direct: bool,
    },
    Disable {
        revision: u64,
        id: String,
        #[serde(default)]
        confirm_last_route: bool,
    },
    Remove {
        revision: u64,
        id: String,
        #[serde(default)]
        confirm_last_route: bool,
    },
}

fn parse(request: Value) -> Result<Request, String> {
    serde_json::from_value(request).map_err(|_| "invalid HTTPS request".into())
}

fn current(root: &Path, expected: u64) -> Result<Connections, String> {
    let state = Connections::load(root)?;
    if state.revision != expected || expected == 0 {
        return Err("HTTPS settings changed. Refresh before trying again.".into());
    }
    Ok(state)
}

fn snapshot(root: &Path, state: &Connections) -> Value {
    let profiles = state
        .profiles
        .iter()
        .map(|p| {
            // Disabled routes still reserve their binds. Different profiles
            // can refer to overlapping sockets, including wildcard listeners.
            let used_by: Vec<_> = state
                .direct
                .iter()
                .filter(|d| overlap(p.bind, d.settings.bind))
                .map(|d| &d.id)
                .collect();
            json!({
                "id": p.id, "label": p.label, "bind": p.bind, "used_by": used_by,
                "origins": crate::http::tls::validation::published_origins(&p.tls_cert, p.bind.port()),
            })
        })
        .collect::<Vec<_>>();
    let addresses = state
        .direct
        .iter()
        .map(|d| {
            json!({
                "id": d.id, "origin": d.settings.origin,
                "profile_id": state.profiles.iter().find(|p| p.matches(d)).map(|p| &p.id),
                "enabled": d.enabled, "managed": tailscale::managed(root, d),
            })
        })
        .collect::<Vec<_>>();
    json!({"revision":state.revision, "profiles":profiles, "addresses":addresses, "certificate_reasons":true, "published_addresses":true})
}

// For a fresh staged test the caller owns the tentative socket. Never expose
// this value or its errors to the app verbatim, as Direct contains file paths.
pub(in crate::http) fn stage(
    root: &Path,
    request: Value,
) -> Result<(Direct, Listener), ProfileError> {
    let Request::Test {
        certificate_reasons,
        diagnostics,
        revision,
        id,
        origin,
        profile_id,
    } = parse(request)?
    else {
        return Err("expected an HTTPS test".into());
    };
    let mut state = current(root, revision)?;
    let index = id.map(|id| cli::route_index(&state, &id)).transpose()?;
    prepare(
        &mut state,
        index,
        &origin,
        &profile_id,
        diagnostics || certificate_reasons == Value::Bool(true),
    )
}

fn prepare(
    state: &mut Connections,
    index: Option<usize>,
    origin: &str,
    profile_id: &str,
    diagnostics: bool,
) -> Result<(Direct, Listener), ProfileError> {
    let profile = state
        .profiles
        .iter()
        .find(|p| p.id == profile_id)
        .ok_or("unknown certificate profile")?;
    let previous = index.map(|i| &state.direct[i]);
    let route = Direct {
        id: previous.map_or_else(|| uuid::Uuid::new_v4().to_string(), |old| old.id.clone()),
        named: previous.is_none_or(|old| old.named),
        imported: false,
        direct_termination: true,
        enabled: true,
        ca: profile.ca.clone(),
        settings: HttpSettings {
            bind: profile.bind,
            tls_cert: profile.tls_cert.clone(),
            tls_key: profile.tls_key.clone(),
            allowed_origins: previous.and_then(|old| old.settings.allowed_origins.clone()),
            origin: cli::parse_origin(origin)?.to_string(),
        },
    };
    // The server presents the profile's certificate regardless of the
    // advertised name. The client still verifies the proposed name.
    let listener = match previous.filter(|old| old.enabled) {
        Some(old) if profile.matches(old) => Listener::Running,
        Some(old) if overlap(profile.bind, old.settings.bind) => Listener::InUse,
        _ => Listener::Staged,
    };
    if let Some(i) = index {
        state.direct[i] = route.clone();
    } else {
        state.direct.push(route.clone());
    }
    state.validate()?;
    // Writes and tests by older apps keep the generic failure. Only a
    // negotiated test can return a reason inside the sealed response.
    cli::validate_local(&route).map_err(|error| match error {
        ProfileError::Name | ProfileError::Expired | ProfileError::Untrusted if diagnostics => {
            error
        }
        _ => "check the HTTPS address and certificate profile".into(),
    })?;
    Ok((route, listener))
}

pub fn apply(root: &Path, request: Value) -> Result<Value, String> {
    let request = parse(request)?;
    let mut state = match request {
        Request::List {} => return Ok(snapshot(root, &Connections::load(root)?)),
        Request::Test { .. } | Request::Tailscale { .. } => {
            return Err("expected a settings operation".into())
        }
        Request::Add { revision, .. }
        | Request::Edit { revision, .. }
        | Request::Disable { revision, .. }
        | Request::Remove { revision, .. } => current(root, revision)?,
    };
    let remove = matches!(request, Request::Remove { .. });
    match request {
        Request::Add {
            origin,
            profile_id,
            accept_direct: true,
            ..
        } => {
            prepare(&mut state, None, &origin, &profile_id, false)?;
        }
        Request::Edit {
            id,
            origin,
            profile_id,
            accept_direct: true,
            ..
        } => {
            let index = cli::route_index(&state, &id)?;
            prepare(&mut state, Some(index), &origin, &profile_id, false)?;
        }
        Request::Disable {
            id,
            confirm_last_route,
            ..
        }
        | Request::Remove {
            id,
            confirm_last_route,
            ..
        } => {
            let index = cli::route_index(&state, &id)?;
            if !confirm_last_route && !state.has_sibling(index) {
                return Err("confirm removing the last Direct HTTPS address".into());
            }
            if remove {
                state.direct.remove(index);
            } else {
                state.direct[index].enabled = false;
            }
        }
        _ => return Err("confirm who can read Direct HTTPS traffic first".into()),
    }
    state.commit(root)?;
    state.revision += 1;
    Ok(snapshot(root, &state))
}

// The owner can create a profile or replace the credentials of one
// existing route. Only a matching signed renew_id selects the latter.
enum Target {
    New,
    Renewal {
        route: usize,
        profile: Option<usize>,
    },
}

impl Target {
    fn renew_id<'a>(&self, state: &'a Connections) -> Option<&'a str> {
        match *self {
            Self::New => None,
            Self::Renewal { route, .. } => Some(&state.direct[route].id),
        }
    }

    fn install(self, state: &mut Connections, mut issued: Profile) {
        if let Self::Renewal { route, profile } = self {
            let address = &mut state.direct[route];
            address.settings.tls_cert.clone_from(&issued.tls_cert);
            address.settings.tls_key.clone_from(&issued.tls_key);
            address.ca = None;
            if let Some(index) = profile {
                let existing = &mut state.profiles[index];
                issued.id.clone_from(&existing.id);
                issued.label.clone_from(&existing.label);
                *existing = issued;
                return;
            }
        }
        state.profiles.push(issued);
    }
}

fn target(root: &Path, state: &Connections, offer: &Offer) -> Option<Target> {
    if let Some(route) = state
        .direct
        .iter()
        .position(|d| d.settings.origin == offer.origin)
    {
        let d = &state.direct[route];
        if !d.enabled
            || d.imported
            || !d.direct_termination
            || d.settings.bind != offer.bind
            || tailscale::managed(root, d)
        {
            return None;
        }
        let profile = state.profiles.iter().position(|p| p.matches(d));
        return (profile.is_some() || state.profiles.len() < super::MAX_ROUTES)
            .then_some(Target::Renewal { route, profile });
    }
    available(state, offer).then_some(Target::New)
}

// A status read can suggest only the local node. A listed profile already
// covering that origin wins, including when it needs a saved port corrected.
fn available(state: &Connections, offer: &Offer) -> bool {
    state.direct.len() < super::MAX_ROUTES
        && state.profiles.len() < super::MAX_ROUTES
        && !state.direct.iter().any(|route| {
            overlap(route.settings.bind, offer.bind) || route.settings.origin == offer.origin
        })
        && !state.profiles.iter().any(|p| {
            crate::http::tls::validation::published_origins(&p.tls_cert, p.bind.port())
                .contains(&offer.origin)
        })
}

pub(in crate::http) async fn list(root: PathBuf, request: Value) -> Result<Value, ()> {
    if !matches!(parse(request), Ok(Request::List {})) {
        return Err(());
    }
    let discovered = super::tailscale::discover().await;
    tokio::task::spawn_blocking(move || {
        let state = Connections::load(&root).map_err(|_| ())?;
        let mut result = snapshot(&root, &state);
        match discovered {
            Ok(offer) => {
                if let Some(target) = target(&root, &state, &offer) {
                    result["tailscale"] = json!({"origin":offer.origin, "bind":offer.bind});
                    if let Some(id) = target.renew_id(&state) {
                        result["tailscale"]["renew_id"] = json!(id);
                    }
                }
            }
            Err("tailscale_missing") => {}
            Err(reason) => result["tailscale"] = json!({"reason":reason}),
        }
        Ok(result)
    })
    .await
    .map_err(|_| ())?
}

pub(in crate::http) async fn provision(
    root: PathBuf,
    opening: crate::execution::session::Opening,
    request: Value,
) -> Result<Value, ()> {
    let Request::Tailscale {
        revision,
        origin,
        bind,
        accept_public_name: true,
        renew_id,
    } = parse(request).map_err(|_| ())?
    else {
        return Err(());
    };
    let requested = tailscale::Offer { origin, bind };
    let path = root.clone();
    let Some((mut state, requested, target)) = tokio::task::spawn_blocking(move || {
        let state = current(&path, revision).ok()?;
        let target = target(&path, &state, &requested)?;
        (target.renew_id(&state) == renew_id.as_deref()).then_some((state, requested, target))
    })
    .await
    .map_err(|_| ())?
    else {
        return Ok(json!({"reason":"changed"}));
    };
    if !opening.is_open() {
        return Err(());
    }
    let offer = match tailscale::discover().await {
        Ok(offer) if offer == requested => offer,
        Ok(_) => return Ok(json!({"reason":"tailscale_changed"})),
        Err(reason) => return Ok(json!({"reason":reason})),
    };
    if !opening.is_open() {
        return Err(());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let (tls_cert, tls_key) = match tailscale::issue(&root, &offer, &id).await {
        Ok(pair) => pair,
        Err(reason) => return Ok(json!({"reason":reason})),
    };
    tokio::task::spawn_blocking(move || {
        let directory = tailscale::directory(&root, &offer, &id);
        target.install(
            &mut state,
            Profile {
                id,
                label: "Tailscale".into(),
                bind: offer.bind,
                tls_cert,
                tls_key,
                ca: None,
            },
        );
        // A new profile still needs a separate approved add/edit. Renewal
        // only changes the credentials of the explicitly selected route.
        if !opening.is_open() || state.commit(&root).is_err() {
            // A durability error after rename can leave a committed profile.
            if Connections::load(&root).is_ok_and(|s| {
                !s.profiles
                    .iter()
                    .any(|p| p.tls_cert.starts_with(&directory))
            }) {
                let _ = std::fs::remove_dir_all(directory);
            }
            return Ok(json!({"reason":"changed"}));
        }
        state.revision += 1;
        Ok(snapshot(&root, &state))
    })
    .await
    .map_err(|_| ())?
}
