//! One background qualification per installed carrier. Session and MCP reads
//! see the disabled harness until its immutable launch target is available.
use super::{readings, Readings};
use crate::harness::{
    dynamic_catalog::{Discovery, DiscoveryError, DynamicHarness, DynamicOffer},
    opencode,
    opencode_harness::{internal_route, OpenCodeHarness},
    pi_rpc,
    pi_rpc_harness::{test_route_requested, PiRpcHarness},
    HarnessContext,
};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

pub(crate) fn readings_for_context(context: &HarnessContext) -> Arc<Readings> {
    if internal_route() || test_route_requested() {
        return fixture(context);
    }
    let Some(home) = discovery_home(context) else {
        return Arc::clone(readings());
    };
    let pi = std::env::var_os("BRIDGE_PI_BIN");
    let oc = std::env::var_os("BRIDGE_OPENCODE_BIN");
    let enabled = |setting: Option<&OsStr>| setting != Some(OsStr::new("off"));
    if !enabled(pi.as_deref()) && !enabled(oc.as_deref()) {
        return Arc::clone(readings());
    }
    let mut owner = Readings::background();
    let pending = Arc::get_mut(&mut owner).expect("new readings");
    if enabled(pi.as_deref()) {
        pending.pi_rpc = OnceLock::new();
    }
    if enabled(oc.as_deref()) {
        pending.opencode = OnceLock::new();
    }
    if owner.pi_rpc.get().is_none() {
        let home = home.clone();
        let bridge = context.bridge_exe.clone();
        schedule(&owner, "discover-pi", move || {
            let harness = PiRpcHarness::configured(&home, pi.as_deref());
            move |owner: &Arc<Readings>| publish_pi(owner, harness, bridge)
        });
    }
    if owner.opencode.get().is_none() {
        let context = context.clone();
        schedule(&owner, "discover-opencode", move || {
            let harness = OpenCodeHarness::configured(&context, &home, oc.as_deref());
            move |owner: &Arc<Readings>| publish_opencode(owner, harness, context.bridge_exe)
        });
    }
    owner.keep_fresh();
    owner
}

// Ordinary unit tests and integration tests must never launch the developer's
// installed assistants. The live tests own both HOME and the bridge state.
fn discovery_home(context: &HarnessContext) -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    if cfg!(test) || !home.is_absolute() {
        return None;
    }
    if cfg!(feature = "testing") {
        let home = home.canonicalize().ok()?;
        let state = crate::config::canonicalize_state_path(&context.state_root).ok()?;
        let scratch = [Path::new("/tmp"), Path::new("/var/tmp")];
        if !scratch
            .iter()
            .any(|root| home != *root && home.starts_with(root))
            || !state.starts_with(home)
        {
            return None;
        }
    }
    Some(home)
}

// Keep private session fixtures synchronous and isolated from automatic lookup.
fn fixture(context: &HarnessContext) -> Arc<Readings> {
    let mut owner = Readings::background();
    let slots = Arc::get_mut(&mut owner).expect("new readings");
    slots.pi_rpc = OnceLock::new();
    slots.opencode = OnceLock::new();
    publish_pi(
        &owner,
        PiRpcHarness::fixture_configured(context),
        context.bridge_exe.clone(),
    );
    publish_opencode(
        &owner,
        OpenCodeHarness::fixture_configured(context),
        context.bridge_exe.clone(),
    );
    owner
}

fn schedule<F>(owner: &Arc<Readings>, name: &str, resolve: impl FnOnce() -> F + Send + 'static)
where
    F: FnOnce(&Arc<Readings>),
{
    let weak = Arc::downgrade(owner);
    let result = std::thread::Builder::new()
        .name(name.into())
        .spawn(move || {
            let publish = resolve();
            if let Some(owner) = weak.upgrade() {
                publish(&owner);
            }
        });
    if let Err(error) = result {
        eprintln!("{name}: {error}");
    }
}

fn publish_pi(owner: &Arc<Readings>, harness: Option<PiRpcHarness>, bridge: PathBuf) {
    let Some(pi) = owner.pi_rpc.get_or_init(|| harness).as_ref() else {
        return;
    };
    if let Some((binary, home)) = pi.discovery() {
        pi_rpc::picker::start(owner, binary.clone(), home.into(), bridge);
    } else if let Some(code) = pi.failure() {
        unavailable(owner, DynamicHarness::PiRpc, code);
    }
}

fn publish_opencode(owner: &Arc<Readings>, harness: Option<OpenCodeHarness>, bridge: PathBuf) {
    let Some(oc) = owner.opencode.get_or_init(|| harness).as_ref() else {
        return;
    };
    if let Some((binary, home)) = oc.discovery() {
        opencode::picker::start(owner, binary.into(), home.into(), bridge);
    } else if let Some(code) = oc.failure() {
        unavailable(owner, DynamicHarness::OpenCode, code);
    }
}

fn unavailable(owner: &Readings, id: DynamicHarness, code: DiscoveryError) {
    owner.publish_dynamic_offer(DynamicOffer {
        id,
        label: String::new(),
        discovery: Discovery::Error { code },
        complete: Some(false),
        dropped_models: 0,
        providers: Vec::new(),
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::AgentProvider;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn a_slow_probe_never_holds_the_catalog_or_grants_creation() {
        let mut owner = Readings::inert();
        Arc::get_mut(&mut owner).unwrap().pi_rpc = OnceLock::new();
        let (release, wait) = mpsc::channel();
        let (done, published) = mpsc::channel();
        schedule(&owner, "delayed-probe", move || {
            wait.recv_timeout(Duration::from_secs(5)).unwrap();
            move |owner: &Arc<Readings>| {
                publish_pi(owner, None, PathBuf::new());
                done.send(()).unwrap();
            }
        });
        assert!(owner.dynamic_picker_enabled());
        assert!(!owner.pi_rpc_mcp_creation_enabled());
        assert!(owner
            .session_harness(AgentProvider::PiRpc)
            .admit_device_default()
            .is_err());
        assert!(owner
            .dynamic_catalog_snapshot()
            .offer(DynamicHarness::PiRpc)
            .is_none());
        release.send(()).unwrap();
        published.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(!owner.dynamic_picker_enabled());
    }
}
