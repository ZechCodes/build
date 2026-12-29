//! Registry snapshots and per-service generations shared by every carrier.

mod bindings;
mod registrations;
mod selection;

#[cfg(test)]
mod tests;

pub use selection::{InvalidVoiceDestination, VoiceDestination, VoiceRefusal, VoiceSelection};

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::{stream, StreamExt};
use serde_json::{json, Value};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::{sleep_until, timeout_at, Instant as TokioInstant};
use uuid::Uuid;

use self::bindings::Bindings;
use self::selection::Generation;
use super::config::{Adapter, LegacyRegistration, VoiceConfig};
use super::debug_log::DIRECTORY;
use super::edgeinstant::ProviderError;
use super::endpoint::{Endpoint, Probe, Readiness};
use crate::api::v1::voice_services::{
    ListResult, ServiceRow, ServiceState, TransportKind, CAPABILITY, DEBUG_CAPABILITY, METHOD,
};

const LEGACY: &str = "legacy";
const CHECK_CACHE: Duration = Duration::from_secs(2);
const CHECK_BUDGET: Duration = Duration::from_secs(3);
const LOG_INTERVAL: Duration = Duration::from_secs(60 * 60);
const MAX_SAFE_REVISION: u64 = (1 << 53) - 1;

pub(super) struct Registry {
    files: Option<Arc<AsyncMutex<Files>>>,
    snapshot: Arc<Mutex<Snapshot>>,
    checking: AsyncMutex<()>,
    readiness: Readiness,
    debug_log_path: Option<String>,
}

struct Files {
    root: PathBuf,
    bindings: Bindings,
    legacy_warning: Option<Instant>,
    registry_warning: Option<Instant>,
    bindings_warning: Option<Instant>,
}

#[derive(Default)]
struct Snapshot {
    entries: BTreeMap<String, Entry>,
    revision: u64,
    registration_error: bool,
}

struct Entry {
    config: VoiceConfig,
    binding: Option<Uuid>,
    generation: Arc<Generation>,
    legacy_offer: Option<Arc<Generation>>,
    observation: Option<Observation>,
    last_probe: Option<Instant>,
}

struct Observation {
    state: ServiceState,
    started: Instant,
    checked_at: String,
    features: Option<super::service_v1::Features>,
}

impl Registry {
    pub(super) fn load(root: &Path) -> Self {
        let mut files = Files {
            root: root.into(),
            bindings: Bindings::default(),
            legacy_warning: None,
            registry_warning: None,
            bindings_warning: None,
        };
        let snapshot = Mutex::new(Snapshot::default());
        files.refresh(&snapshot);
        Self {
            files: Some(Arc::new(AsyncMutex::new(files))),
            snapshot: Arc::new(snapshot),
            checking: AsyncMutex::new(()),
            readiness: Readiness::default(),
            debug_log_path: (cfg!(all(target_os = "linux", target_arch = "x86_64"))
                && root.is_absolute())
            .then(|| root.join(DIRECTORY))
            .and_then(|path| path.into_os_string().into_string().ok()),
        }
    }

    #[cfg(test)]
    pub(super) fn for_test(port: u16) -> Self {
        let mut snapshot = Snapshot::default();
        snapshot.replace(
            BTreeMap::from([(
                LEGACY.into(),
                VoiceConfig {
                    model: "Synthetic EdgeIn".into(),
                    endpoint: Endpoint::Port(port),
                    adapter: Adapter::Edgeinstant,
                },
            )]),
            BTreeMap::from([(LEGACY.into(), Uuid::new_v4())]),
            false,
        );
        Self {
            files: None,
            snapshot: Arc::new(Mutex::new(snapshot)),
            checking: AsyncMutex::new(()),
            readiness: Readiness::default(),
            debug_log_path: None,
        }
    }

    pub(super) async fn refresh(&self) {
        let Some(files) = &self.files else { return };
        let mut files = Arc::clone(files).lock_owned().await;
        let snapshot = Arc::clone(&self.snapshot);
        // Keep the file lock inside the blocking task if its requester leaves.
        tokio::task::spawn_blocking(move || files.refresh(&snapshot))
            .await
            .expect("voice registry scan task did not panic");
    }

    pub(super) fn legacy(&self) -> Option<(String, VoiceSelection)> {
        let snapshot = self.snapshot.lock().unwrap();
        let entry = snapshot.entries.get(LEGACY)?;
        Some((entry.config.model.clone(), entry.selection(LEGACY, false)))
    }

    pub(super) fn debug_log_path(&self) -> Option<&str> {
        self.debug_log_path.as_deref()
    }

    pub(super) fn debug_model(&self, selection: &VoiceSelection) -> Option<String> {
        let snapshot = self.snapshot.lock().unwrap();
        let entry = snapshot.entries.get(&selection.id)?;
        Arc::ptr_eq(entry.generation(selection.explicit), &selection.generation)
            .then(|| entry.config.model.clone())
    }

    pub(super) fn advertise(&self, greeting: &mut Value) -> Option<VoiceSelection> {
        let legacy = self.legacy();
        if let Some(capabilities) = greeting["capabilities"].as_array_mut() {
            capabilities.extend([METHOD, CAPABILITY].map(|capability| json!(capability)));
            if self.debug_log_path().is_some() {
                capabilities.push(json!(DEBUG_CAPABILITY));
            }
            if legacy.is_some() {
                capabilities.push(json!("voice.duplex.v1"));
            }
            capabilities.extend(
                [
                    "voice.tools.v1",
                    "voice.announcements.v1",
                    "voice.context.v1",
                    "voice.notices.v1",
                    "voice.clock.v1",
                    "voice.approvals.v1",
                    "voice.service_options.v1",
                ]
                .map(|capability| json!(capability)),
            );
        }
        legacy.map(|(model, selection)| {
            greeting["voice"] = json!({"adapter":"edgeinstant","model":model,"controls":2});
            selection
        })
    }

    pub(super) fn select(
        &self,
        request: Option<&VoiceDestination>,
        legacy: Option<&VoiceSelection>,
    ) -> Result<VoiceSelection, VoiceRefusal> {
        let snapshot = self.snapshot.lock().unwrap();
        let id = request.map_or(LEGACY, |request| &request.id);
        let entry = snapshot.entries.get(id).ok_or(VoiceRefusal::ServiceGone)?;
        let selection = entry.selection(id, request.is_some());
        let matches = match request {
            Some(request) => entry.binding == Some(request.binding),
            None => legacy.is_some_and(|offer| selection.same_generation(offer)),
        };
        if matches {
            Ok(selection)
        } else if request.is_none() && legacy.is_none() {
            Err(VoiceRefusal::ServiceGone)
        } else {
            Err(VoiceRefusal::DestinationChanged)
        }
    }

    pub(super) async fn list(&self, epoch: &str, check: bool) -> ListResult {
        if check {
            let deadline = TokioInstant::now() + CHECK_BUDGET;
            if timeout_at(deadline, self.refresh()).await.is_ok() {
                self.check(deadline).await;
            }
        } else {
            self.refresh().await;
        }
        let snapshot = self.snapshot.lock().unwrap();
        ListResult {
            bridge_epoch: epoch.into(),
            revision: snapshot.revision,
            services: snapshot.rows(),
            registration_error: snapshot.registration_error,
            debug_log_path: self.debug_log_path.clone(),
        }
    }

    async fn check(&self, deadline: TokioInstant) {
        let Ok(_check) = self.checking.try_lock() else {
            return;
        };
        let targets = self.snapshot.lock().unwrap().probe_targets();
        let mut probes = stream::iter(targets)
            .map(|target| self.probe(target))
            .buffer_unordered(Readiness::CONCURRENT);
        let until_deadline = sleep_until(deadline);
        tokio::pin!(until_deadline);
        let mut observations = Vec::new();
        loop {
            let next = tokio::select! {
                biased;
                _ = &mut until_deadline => break,
                next = probes.next() => next,
            };
            let Some(observation) = next else { break };
            observations.extend(observation);
        }
        drop(probes);
        self.snapshot.lock().unwrap().observe(observations, true);
    }

    async fn probe(&self, target: VoiceSelection) -> Option<(VoiceSelection, Observation)> {
        let started = Instant::now();
        let verdict = tokio::select! {
            biased;
            _ = target.invalidated() => return None,
            result = self.probe_selected(&target, || target.ensure_current().is_ok()) => result.ok()?,
        };
        let mut observation = Observation::new(verdict.state(), started);
        observation.features = verdict.features();
        Some((target, observation))
    }

    pub(super) async fn probe_selected(
        &self,
        selection: &VoiceSelection,
        is_live: impl Fn() -> bool,
    ) -> Result<Probe, ProviderError> {
        self.readiness
            .check(&selection.endpoint, selection.adapter, is_live)
            .await
    }

    pub(super) fn record_start(
        &self,
        selection: &VoiceSelection,
        state: ServiceState,
        started: Instant,
    ) {
        self.snapshot.lock().unwrap().observe(
            [(selection.clone(), Observation::new(state, started))],
            false,
        );
    }
}

impl Files {
    fn refresh(&mut self, snapshot: &Mutex<Snapshot>) {
        let mut scan = registrations::scan(&self.root);
        let (legacy_present, legacy_error) = match VoiceConfig::read(&self.root) {
            Ok(LegacyRegistration::Enabled(legacy)) => {
                scan.entries.insert(LEGACY.into(), legacy);
                (true, false)
            }
            Ok(LegacyRegistration::Disabled) => (true, false),
            Ok(LegacyRegistration::Missing) => (false, false),
            Err(_) => (true, true),
        };
        let (bindings, bindings_error) = self.bindings.reconcile(&self.root, &scan.entries, |id| {
            if id == LEGACY {
                legacy_present
            } else {
                scan.may_contain(id)
            }
        });
        self.log_refusals(legacy_error, scan.registration_error, bindings_error);
        snapshot.lock().unwrap().replace(
            scan.entries,
            bindings,
            legacy_error || scan.registration_error || bindings_error,
        );
    }

    fn log_refusals(&mut self, legacy: bool, registry: bool, bindings: bool) {
        if legacy && log_due(&mut self.legacy_warning) {
            eprintln!("{}", super::config::REFUSED);
        }
        if registry && log_due(&mut self.registry_warning) {
            eprintln!("Voice service registration refused. Check the local voice configuration.");
        }
        if bindings && log_due(&mut self.bindings_warning) {
            eprintln!("Voice service binding store refused. Check the local voice binding files.");
        }
    }
}

fn log_due(previous: &mut Option<Instant>) -> bool {
    let now = Instant::now();
    let due = previous.is_none_or(|last| now.duration_since(last) >= LOG_INTERVAL);
    if due {
        *previous = Some(now);
    }
    due
}

impl Snapshot {
    fn replace(
        &mut self,
        configs: BTreeMap<String, VoiceConfig>,
        mut bindings: BTreeMap<String, Uuid>,
        registration_error: bool,
    ) {
        let before = self.rows();
        let mut old = std::mem::take(&mut self.entries);
        for (id, config) in configs {
            let binding = bindings.remove(&id);
            let previous = old.remove(&id);
            let entry = Entry::replace(&id, previous, config, binding);
            self.entries.insert(id, entry);
        }
        for entry in old.into_values() {
            entry.invalidate(VoiceRefusal::ServiceGone);
        }
        let changed = self.registration_error != registration_error || before != self.rows();
        self.registration_error = registration_error;
        if changed {
            self.advance();
        }
    }

    fn advance(&mut self) {
        self.revision = (self.revision + 1).min(MAX_SAFE_REVISION);
    }

    fn rows(&self) -> Vec<ServiceRow> {
        self.entries
            .iter()
            .filter_map(|(id, entry)| entry.row(id))
            .collect()
    }

    fn probe_targets(&self) -> Vec<VoiceSelection> {
        let mut eligible: Vec<_> = self
            .entries
            .iter()
            .filter(|(_, entry)| {
                entry.binding.is_some()
                    && entry
                        .last_probe
                        .is_none_or(|last| last.elapsed() >= CHECK_CACHE)
            })
            .collect();
        // Give services left out by the previous deadline a chance on the
        // next check even if the short cache for earlier probes has expired.
        eligible.sort_by_key(|(_, entry)| entry.last_probe);
        eligible
            .into_iter()
            .map(|(id, entry)| entry.selection(id, true))
            .collect()
    }

    fn observe(
        &mut self,
        observations: impl IntoIterator<Item = (VoiceSelection, Observation)>,
        probe: bool,
    ) {
        let mut changed = false;
        for (target, observation) in observations {
            let Some(entry) = self.entries.get_mut(&target.id) else {
                continue;
            };
            if Arc::ptr_eq(entry.generation(target.explicit), &target.generation) {
                changed |= entry.observe(observation, probe);
            }
        }
        if changed {
            self.advance();
        }
    }
}

impl Entry {
    fn replace(
        id: &str,
        previous: Option<Self>,
        config: VoiceConfig,
        binding: Option<Uuid>,
    ) -> Self {
        let legacy = id == LEGACY;
        if let Some(mut entry) = previous {
            if entry.config.endpoint == config.endpoint && entry.config.adapter == config.adapter {
                if entry.binding != binding {
                    entry
                        .generation
                        .invalidate(VoiceRefusal::DestinationChanged);
                    entry.generation = Generation::new();
                    entry.observation = None;
                    entry.last_probe = None;
                }
                if legacy && entry.config.model != config.model {
                    if let Some(offer) = entry.legacy_offer.replace(Generation::new()) {
                        offer.invalidate(VoiceRefusal::DestinationChanged);
                    }
                }
                entry.config = config;
                entry.binding = binding;
                return entry;
            }
            entry.invalidate(VoiceRefusal::DestinationChanged);
        }
        Self {
            config,
            binding,
            generation: Generation::new(),
            legacy_offer: legacy.then(Generation::new),
            observation: None,
            last_probe: None,
        }
    }

    fn invalidate(&self, refusal: VoiceRefusal) {
        self.generation.invalidate(refusal);
        if let Some(offer) = &self.legacy_offer {
            offer.invalidate(refusal);
        }
    }

    fn generation(&self, explicit: bool) -> &Arc<Generation> {
        if explicit {
            &self.generation
        } else {
            self.legacy_offer.as_ref().unwrap_or(&self.generation)
        }
    }

    fn selection(&self, id: &str, explicit: bool) -> VoiceSelection {
        VoiceSelection {
            id: id.into(),
            generation: Arc::clone(self.generation(explicit)),
            endpoint: self.config.endpoint.clone(),
            adapter: self.config.adapter,
            explicit,
        }
    }

    fn row(&self, id: &str) -> Option<ServiceRow> {
        Some(ServiceRow {
            id: id.into(),
            name: self.config.model.clone(),
            adapter: self.config.adapter.as_str().into(),
            binding: self.binding?.to_string(),
            transport_kind: match self.config.endpoint {
                Endpoint::Port(_) => TransportKind::Port,
                Endpoint::Socket(_) => TransportKind::Socket,
            },
            state: self
                .observation
                .as_ref()
                .map_or(ServiceState::Unchecked, |it| it.state),
            checked_at: self.observation.as_ref().map(|it| it.checked_at.clone()),
            features: self
                .observation
                .as_ref()
                .and_then(|it| it.features)
                .map(|features| features.names().into_iter().map(str::to_owned).collect()),
        })
    }

    fn observe(&mut self, mut observation: Observation, probe: bool) -> bool {
        self.last_probe = Some(Instant::now());
        if self.binding.is_none()
            || self.observation.as_ref().is_some_and(|previous| {
                previous.started > observation.started
                    || (probe
                        && self.config.adapter == Adapter::Edgeinstant
                        && observation.state == ServiceState::Ready
                        && previous.state == ServiceState::Incompatible)
            })
        {
            return false;
        }
        if !probe && observation.state == ServiceState::Ready {
            observation.features = self.observation.as_ref().and_then(|it| it.features);
        }
        let changed = self.observation.as_ref().is_none_or(|previous| {
            previous.state != observation.state
                || previous.checked_at != observation.checked_at
                || previous.features != observation.features
        });
        self.observation = Some(observation);
        changed
    }
}

impl Observation {
    fn new(state: ServiceState, started: Instant) -> Self {
        Self {
            state,
            started,
            checked_at: jiff::Timestamp::now().to_string(),
            features: None,
        }
    }
}
