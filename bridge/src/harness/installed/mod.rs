//! What the agent CLIs installed on this machine say they can run.
//!
//! A harness's catalog is what Build knows about a provider's models; whether
//! the CLI on this machine can run each of them is a separate fact, and a
//! changing one — mise and the CLIs' own updaters replace the binary behind a
//! `PATH` entry that never changes itself (#203). So each CLI is asked (see
//! [`probe`]), the answer is kept here as a [`CliReading`], and what a harness
//! offers is its catalog seen through that reading (see [`offer`]).
//!
//! Nothing that answers a client waits on a CLI: [`Readings::reading`] answers
//! from what it holds and asks again in the background once the answer is
//! older than [`READING_TTL`], sooner after a failed ask or an executable
//! change. A client reading the published catalog brings that down to
//! [`CATALOG_FRESHNESS`], behind its answer ([`Readings::catalog_was_read`]).
//! A periodic refresh keeps cached clients current, and a session
//! that reports its own version ([`observe_version`]) asks again at once when
//! it differs. Every change is
//! counted on [`Readings::changes`], which the `models.changed` push follows.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use arc_swap::ArcSwap;
use semver::Version;
use tokio::sync::watch;

use crate::harness::{
    dynamic_catalog::{DynamicCatalog, DynamicOffer},
    harness_for, Harness,
};
use crate::models::{AgentProvider, ModelChoice};

mod catalog;
mod claude_account;
pub mod executable;
pub(crate) mod offer;
pub(crate) mod probe;

use executable::Executable;

pub use offer::{ModelOffer, OfferedModel, UnavailableModel};
pub use probe::{CliProbe, CLAUDE_MODELS, CODEX_MODEL_LIST, NO_PROBE, VERSION_FLAG};

/// How long an answer stands before the next ask for it asks the CLI again.
pub const READING_TTL: Duration = Duration::from_secs(10 * 60);

/// How old an answer may be when a client reads the catalog: an older one is
/// asked again behind that read. Also what ends the round trip from
/// `models.changed` to `models.list`, which finds a new answer.
pub const CATALOG_FRESHNESS: Duration = Duration::from_secs(60);

/// Initial retry delay after a failed or incomplete answer, doubled after
/// each further failure up to the TTL. Also the periodic refresh interval.
const RETRY_BACKOFF: Duration = Duration::from_secs(15);

/// How old an answer may be and still refuse a session on its own word. An
/// older one is asked again first, so a CLI updated a minute ago is not
/// refused for the version it replaced.
pub const REFUSAL_FRESHNESS: Duration = Duration::from_secs(30);

/// What one installed CLI said about itself.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CliReading {
    /// Its version, where it said one Build could read.
    pub version: Option<Version>,
    /// The models it lists as its own, where it can list them. Every one,
    /// hidden included: what a picker offers and what a session may be started
    /// on are two different questions. Claude uses an empty list for an
    /// explicit revocation, and `None` for an incomplete response.
    pub listed: Option<Vec<ListedModel>>,
}

/// One model a CLI lists as its own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedModel {
    pub id: String,
    /// Canonical target of a selectable alias, when the CLI resolved it.
    pub resolved_id: Option<String>,
    pub label: String,
    /// Kept out of the CLI's own picker, and so out of Build's.
    pub hidden: bool,
    pub efforts: Vec<String>,
    /// The CLI says this model takes audio as input. False when it does not
    /// say, so nothing is offered on a guess.
    pub audio_input: bool,
}

/// Where a background ask runs.
type Scheduler = Arc<dyn Fn(Box<dyn FnOnce() + Send>) + Send + Sync>;
type ClaudeAccount = Arc<dyn Fn() -> Option<claude_account::Account> + Send + Sync>;
type Clock = Arc<dyn Fn() -> Instant + Send + Sync>;

#[derive(Default)]
struct Entry {
    reading: Option<Arc<CliReading>>,
    reading_usable: bool,
    /// When the latest attempt finished, even if its answer was not kept.
    read_at: Option<Instant>,
    asking: Option<u64>,
    generation: u64,
    retry: bool,
    retry_delay: Duration,
    /// The executable that gave the held reading.
    executable: Option<Executable>,
    /// The latest attempt's executable, so a failed replacement does not
    /// bypass its retry delay on every catalog read or refresh.
    attempted_executable: Option<Executable>,
    /// A repeated session hint must not bypass a failed probe's backoff just
    /// because the retained usable reading still has an older version.
    observed_version: Option<Version>,
    claude_account: Option<claude_account::Account>,
    /// The last Claude attempt can verify the version without a model list.
    claude_version_verified: bool,
    probe: Option<&'static dyn CliProbe>,
}

impl Entry {
    fn current_for(&self, binary: &str, executable: &Option<Executable>) -> bool {
        if binary == "claude" {
            self.claude_version_verified && &self.attempted_executable == executable
        } else {
            !self.retry && &self.executable == executable
        }
    }

    fn claude_catalog_reading(
        &mut self,
        mut reading: Arc<CliReading>,
        scoped: bool,
    ) -> Arc<CliReading> {
        self.claude_version_verified = reading.version.is_some();
        if scoped && self.claude_account.is_none() && reading.listed.is_some() {
            Arc::make_mut(&mut reading).listed = None;
        }
        let held = self.reading.as_ref().and_then(|held| held.version.as_ref());
        if reading
            .version
            .as_ref()
            .is_some_and(|version| Some(version) != held)
            || reading.listed.as_ref().is_some_and(Vec::is_empty)
        {
            self.reading_usable = false;
        }
        if scoped && reading.version.is_none() {
            if let Some(version) = held.or(self.observed_version.as_ref()) {
                Arc::make_mut(&mut reading).version = Some(version.clone());
            }
        }
        reading
    }

    fn record_attempt(
        &mut self,
        reading: Arc<CliReading>,
        retry: bool,
        executable: Option<Executable>,
        now: Instant,
        ttl: Duration,
    ) -> bool {
        self.retry_delay = if retry {
            let delay = if self.retry && self.attempted_executable == executable {
                self.retry_delay.saturating_mul(2)
            } else {
                RETRY_BACKOFF
            };
            delay.min(ttl)
        } else {
            Duration::ZERO
        };
        self.retry = retry;
        self.read_at = Some(now);
        self.attempted_executable = executable.clone();
        if retry && self.reading_usable {
            return false;
        }
        let changed = self.reading.as_deref() != Some(reading.as_ref());
        self.reading = Some(reading);
        self.reading_usable = !retry;
        self.executable = executable;
        changed
    }
}

/// Dropping a scheduled job (including failed thread creation) or unwinding
/// out of a probe must release the claim and permit a later retry.
struct PendingAsk {
    readings: Arc<Readings>,
    binary: &'static str,
    executable: Option<Executable>,
    generation: u64,
    completed: bool,
}

impl PendingAsk {
    fn run(&mut self, probe: &'static dyn CliProbe) {
        self.readings.read_and_record(
            self.binary,
            probe,
            self.executable.clone(),
            self.generation,
            true,
        );
        self.completed = true;
    }
}

impl Drop for PendingAsk {
    fn drop(&mut self) {
        if !self.completed {
            let recorded = self.readings.record(
                self.binary,
                Arc::new(CliReading::default()),
                true,
                self.executable.clone(),
                self.generation,
                true,
            );
            if recorded {
                eprintln!(
                    "cli probe: {}: probe did not finish; will retry",
                    self.binary
                );
            }
        }
    }
}

/// A look at how old the answers are, waiting for its thread. Starting it, or
/// losing it before it starts, lets the next catalog read schedule another.
struct PendingCheck(Arc<Readings>);

impl PendingCheck {
    fn run(self) {
        let readings = Arc::clone(&self.0);
        drop(self);
        for provider in AgentProvider::ALL {
            let harness = harness_for(provider);
            readings.ask_if_older(harness.binary(), harness.cli_probe(), CATALOG_FRESHNESS);
        }
    }
}

impl Drop for PendingCheck {
    fn drop(&mut self) {
        self.0.checking.store(false, Ordering::Release);
    }
}

/// Every CLI's last usable answer, or its latest answer until one succeeds.
pub struct Readings {
    entries: Mutex<HashMap<&'static str, Entry>>,
    catalog: ArcSwap<Vec<crate::models::ProviderCatalog>>,
    dynamic_catalog: ArcSwap<DynamicCatalog>,
    opencode: Option<super::opencode_harness::OpenCodeHarness>,
    pi_rpc: Option<super::pi_rpc_harness::PiRpcHarness>,
    ttl: Duration,
    schedule: Option<Scheduler>,
    now: Clock,
    claude_account: Option<ClaudeAccount>,
    changed: watch::Sender<u64>,
    /// A catalog read's check is scheduled and has not started.
    checking: AtomicBool,
    /// Asked in place of every CLI's own probe, in a test.
    #[cfg(test)]
    stand_in: Option<&'static dyn CliProbe>,
}

impl Readings {
    /// Readings that ask on a thread of their own.
    fn background() -> Arc<Self> {
        let mut readings = Self::with(
            Some(Arc::new(|ask: Box<dyn FnOnce() + Send>| {
                let spawned = std::thread::Builder::new()
                    .name("cli-probe".to_string())
                    .spawn(ask);
                if let Err(error) = spawned {
                    eprintln!("cli probe: cannot start a probe thread: {error}");
                }
            })),
            Arc::new(Instant::now),
            READING_TTL,
        );
        Arc::get_mut(&mut readings)
            .expect("just made")
            .claude_account = Some(Arc::new(claude_account::current));
        readings
    }

    /// Readings that never ask, so every catalog is served whole. What the
    /// unit tests' process-wide instance is: a test that means to probe builds
    /// its own, and no other test starts a real CLI by listing a catalog.
    #[cfg(any(test, feature = "testing"))]
    pub fn inert() -> Arc<Self> {
        Self::with(None, Arc::new(Instant::now), READING_TTL)
    }

    /// Readings that ask on the calling thread, and ask `probe` whichever CLI
    /// is meant: an app test's stand-in for every installed CLI.
    #[cfg(test)]
    pub(crate) fn answering_inline(probe: &'static dyn CliProbe) -> Arc<Self> {
        Self::answering_inline_at(probe, Arc::new(Instant::now))
    }

    #[cfg(test)]
    pub(crate) fn answering_inline_at(probe: &'static dyn CliProbe, now: Clock) -> Arc<Self> {
        let mut readings = Self::with(
            Some(Arc::new(|ask: Box<dyn FnOnce() + Send>| ask())),
            now,
            READING_TTL,
        );
        Arc::get_mut(&mut readings).expect("just made").stand_in = Some(probe);
        readings
    }

    fn with(schedule: Option<Scheduler>, now: Clock, ttl: Duration) -> Arc<Self> {
        Arc::new(Self {
            entries: Mutex::new(HashMap::new()),
            catalog: ArcSwap::from_pointee(catalog::initial()),
            dynamic_catalog: ArcSwap::from_pointee(DynamicCatalog::default()),
            opencode: None,
            pi_rpc: None,
            ttl,
            schedule,
            now,
            claude_account: None,
            changed: watch::channel(0).0,
            checking: AtomicBool::new(false),
            #[cfg(test)]
            stand_in: None,
        })
    }

    /// What `binary` last said, asking it again in the background when that is
    /// older than the TTL or has never been asked. `None` until the first
    /// answer lands.
    pub fn reading(
        self: &Arc<Self>,
        binary: &'static str,
        probe: &'static dyn CliProbe,
    ) -> Option<Arc<CliReading>> {
        self.held_with_age(binary, probe).0
    }

    /// [`Self::reading`], with how old it is.
    fn held_with_age(
        self: &Arc<Self>,
        binary: &'static str,
        probe: &'static dyn CliProbe,
    ) -> (Option<Arc<CliReading>>, Option<Duration>) {
        let executable = self.ask_if_older(binary, probe, self.ttl);
        let entries = self.entries.lock().unwrap();
        let Some(entry) = entries.get(binary) else {
            return (None, None);
        };
        let age = entry
            .read_at
            .filter(|_| entry.current_for(binary, &executable))
            .map(|read_at| (self.now)().duration_since(read_at));
        (entry.reading.clone(), age)
    }

    /// Ask `binary` again in the background when its executable changed or its
    /// answer has stood for `most`, or for a failed ask's shorter delay.
    /// Returns the executable looked at.
    fn ask_if_older(
        self: &Arc<Self>,
        binary: &'static str,
        probe: &'static dyn CliProbe,
        most: Duration,
    ) -> Option<Executable> {
        self.update_claude_account(binary);
        let executable = executable::identify(binary);
        let stale = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.entry(binary).or_default();
            entry.probe = Some(probe);
            let lifetime = if entry.retry {
                entry.retry_delay.min(most)
            } else {
                most
            };
            let expired = entry
                .read_at
                .is_none_or(|read_at| (self.now)().duration_since(read_at) >= lifetime);
            self.claim_ask(entry, expired || entry.attempted_executable != executable)
        };
        if let Some(generation) = stale {
            self.ask(binary, probe, executable.clone(), generation);
        }
        executable
    }

    /// What `binary` says, asked again here and now unless its answer is
    /// younger than `fresh`: the caller waits on the CLI, for at most the
    /// probe's deadline. Only for a caller off every RPC and the event loop —
    /// the spawn gate, which is about to start the CLI anyway. Readings that
    /// never ask answer what they hold.
    pub fn fresh_reading(
        self: &Arc<Self>,
        binary: &'static str,
        probe: &'static dyn CliProbe,
        fresh: Duration,
    ) -> Option<Arc<CliReading>> {
        self.update_claude_account(binary);
        let executable = executable::identify(binary);
        let generation = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.entry(binary).or_default();
            let young = entry
                .read_at
                .filter(|_| entry.current_for(binary, &executable))
                .is_some_and(|read_at| (self.now)().duration_since(read_at) < fresh);
            if young || self.schedule.is_none() {
                return entry.reading.clone();
            }
            entry.generation += 1;
            entry.generation
        };
        // The spawn verdict uses this probe's own answer, even if another
        // caller updates the cache before this call returns.
        Some(self.read_and_record(binary, probe, executable, generation, false))
    }

    /// A session of `binary` says it runs `version`: a new hint differing from
    /// the held reading asks again now; repeats honor a failed ask's backoff.
    pub fn observe_version(
        self: &Arc<Self>,
        binary: &'static str,
        probe: &'static dyn CliProbe,
        version: &Version,
    ) {
        self.update_claude_account(binary);
        let differs = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.entry(binary).or_default();
            entry.probe = Some(probe);
            let new_hint = entry.observed_version.as_ref() != Some(version);
            entry.observed_version = Some(version.clone());
            let retry_due = entry
                .read_at
                .is_none_or(|read_at| (self.now)().duration_since(read_at) >= entry.retry_delay);
            let held = entry
                .reading
                .as_ref()
                .and_then(|reading| reading.version.as_ref());
            let wanted = held != Some(version) && (new_hint || !entry.retry || retry_due);
            self.claim_ask(entry, wanted)
        };
        if let Some(generation) = differs {
            self.ask(binary, probe, executable::identify(binary), generation);
        }
    }

    /// Counts every reading that changed what it said. A receiver wakes once
    /// per change, whoever it is.
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    /// Published catalogs without a probe, filesystem observation or reader lock.
    pub fn catalog_snapshot(&self) -> Arc<Vec<crate::models::ProviderCatalog>> {
        self.catalog.load_full()
    }

    pub fn dynamic_catalog_snapshot(&self) -> Arc<DynamicCatalog> {
        self.dynamic_catalog.load_full()
    }

    #[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
    pub(crate) fn with_creation_fixtures(
        home: &std::path::Path,
        opencode: bool,
        pi_rpc: bool,
    ) -> Arc<Self> {
        let mut readings = Self::inert();
        let fixture = Arc::get_mut(&mut readings).unwrap();
        fixture.opencode =
            opencode.then(|| super::opencode_harness::OpenCodeHarness::fixture(home));
        fixture.pi_rpc =
            pi_rpc.then(|| super::pi_rpc_harness::PiRpcHarness::admission_fixture(home));
        readings
    }

    pub(crate) fn dynamic_picker_enabled(&self) -> bool {
        self.pi_rpc.is_some()
            || self
                .opencode
                .as_ref()
                .is_some_and(|harness| harness.picker_enabled())
    }

    pub(crate) fn pi_rpc_mcp_creation_enabled(&self) -> bool {
        self.pi_rpc
            .as_ref()
            .is_some_and(|harness| harness.mcp_creation_enabled())
    }

    pub(crate) fn session_harness(&self, provider: AgentProvider) -> &dyn Harness {
        if let Some(harness) = self.opencode.as_ref().filter(|h| h.provider() == provider) {
            return harness;
        }
        if let Some(harness) = self.pi_rpc.as_ref().filter(|h| h.provider() == provider) {
            return harness;
        }
        harness_for(provider)
    }

    pub(crate) fn admit_choice(&self, choice: &ModelChoice) -> Result<(), String> {
        self.session_harness(choice.provider).admit_choice(choice)
    }

    pub(crate) fn validate_catalog_choice(&self, choice: &ModelChoice) -> Result<(), String> {
        self.session_harness(choice.provider)
            .validate_catalog_choice(choice, &self.dynamic_catalog_snapshot())
    }

    /// Publish a complete observation for one harness. Reads and validations
    /// keep using their immutable snapshot while a producer replaces it.
    /// Each adapter owns the ordering of observations for its harness.
    pub fn publish_dynamic_offer(&self, offer: DynamicOffer) {
        let offer = offer.sanitized();
        let previous = self.dynamic_catalog.rcu(|catalog| {
            if catalog.offer(offer.id) == Some(&offer) {
                return Arc::clone(catalog);
            }
            let mut next = (**catalog).clone();
            next.replace(offer.clone());
            Arc::new(next)
        });
        if previous.offer(offer.id) != Some(&offer) {
            self.changed.send_modify(|count| *count += 1);
        }
    }

    /// A client was answered with the published catalog: ask again behind it
    /// each CLI whose answer is older than [`CATALOG_FRESHNESS`]. Even finding
    /// that out is left to the background, so the read touches no file and
    /// waits for no lock, and reads that arrive together share one look.
    pub fn catalog_was_read(self: &Arc<Self>) {
        let Some(schedule) = &self.schedule else {
            return;
        };
        if self.checking.swap(true, Ordering::AcqRel) {
            return;
        }
        let check = PendingCheck(Arc::clone(self));
        schedule(Box::new(move || check.run()));
    }

    /// Schedule initial observations before clients read the published catalog.
    pub fn warm(self: &Arc<Self>) {
        for provider in AgentProvider::ALL {
            let harness = harness_for(provider);
            self.reading(harness.binary(), harness.cli_probe());
        }
    }

    #[cfg(test)]
    fn held(&self, binary: &'static str) -> Option<Arc<CliReading>> {
        let entries = self.entries.lock().unwrap();
        entries.get(binary).and_then(|entry| entry.reading.clone())
    }

    /// Passive evidence for a launch snapshot. A failed latest attempt gives
    /// no version authority; this read never schedules a probe.
    pub(crate) fn compaction_version(&self, binary: &str) -> Option<String> {
        let entries = self.entries.lock().unwrap();
        let entry = entries.get(binary)?;
        if (binary == "claude" && !entry.claude_version_verified)
            || (binary != "claude" && entry.retry)
        {
            return None;
        }
        entry
            .reading
            .as_ref()?
            .version
            .as_ref()
            .map(ToString::to_string)
    }

    /// Whether this caller is the one to ask: the entry wants asking, no ask
    /// is already under way, and these readings ask at all.
    fn claim_ask(&self, entry: &mut Entry, wanted: bool) -> Option<u64> {
        if wanted && entry.asking.is_none() && self.schedule.is_some() {
            entry.generation += 1;
            entry.asking = Some(entry.generation);
            return entry.asking;
        }
        None
    }

    fn ask(
        self: &Arc<Self>,
        binary: &'static str,
        probe: &'static dyn CliProbe,
        executable: Option<Executable>,
        generation: u64,
    ) {
        let Some(schedule) = &self.schedule else {
            return;
        };
        let mut pending = PendingAsk {
            readings: Arc::clone(self),
            binary,
            executable,
            generation,
            completed: false,
        };
        schedule(Box::new(move || pending.run(probe)));
    }

    fn read_and_record(
        &self,
        binary: &'static str,
        probe: &'static dyn CliProbe,
        executable: Option<Executable>,
        generation: u64,
        ends_ask: bool,
    ) -> Arc<CliReading> {
        #[cfg(test)]
        let reader = self.stand_in.unwrap_or(probe);
        #[cfg(not(test))]
        let reader = probe;
        self.entries
            .lock()
            .unwrap()
            .entry(binary)
            .or_default()
            .probe = Some(probe);
        let reading = Arc::new(if ends_ask {
            reader.read(binary)
        } else {
            reader.read_for_refusal(binary)
        });
        self.update_claude_account(binary);
        let retry = probe.needs_retry(&reading);
        self.record(
            binary,
            Arc::clone(&reading),
            retry,
            executable,
            generation,
            ends_ask,
        );
        reading
    }

    fn update_claude_account(&self, binary: &'static str) {
        if binary != "claude" {
            return;
        }
        let Some(current) = &self.claude_account else {
            return;
        };
        // Read the selector under the entry lock so concurrent callers
        // cannot apply an older observation after a newer one.
        let mut entries = self.entries.lock().unwrap();
        let entry = entries.entry(binary).or_default();
        let identity = current();
        if entry.claude_account == identity {
            return;
        }
        entry.claude_account = identity;
        entry.generation += 1;
        entry.read_at = None;
        entry.reading_usable = false;
        entry.retry = false;
        let Some(reading) = entry.reading.as_mut() else {
            return;
        };
        if Arc::make_mut(reading).listed.take().is_some() {
            let previous = self.catalog.load();
            self.catalog
                .store(Arc::new(catalog::observed(&entries, &previous)));
            self.changed.send_modify(|count| *count += 1);
        }
    }

    /// Revisit previously requested CLIs even when every client uses its
    /// cached catalog. The normal claim still permits only one ask per CLI.
    fn refresh(self: &Arc<Self>) {
        let probes: Vec<_> = self
            .entries
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(binary, entry)| entry.probe.map(|probe| (*binary, probe)))
            .collect();
        for (binary, probe) in probes {
            self.reading(binary, probe);
        }
    }

    fn keep_fresh(self: &Arc<Self>) {
        let readings = Arc::downgrade(self);
        let spawned = std::thread::Builder::new()
            .name("cli-refresh".into())
            .spawn(move || loop {
                std::thread::sleep(RETRY_BACKOFF);
                let Some(readings) = readings.upgrade() else {
                    break;
                };
                readings.refresh();
            });
        if let Err(error) = spawned {
            eprintln!("cli probe: cannot start the refresh thread: {error}");
        }
    }

    /// Record the newest attempt, keeping a usable answer through failures.
    /// An older background job still releases its own claim, but cannot
    /// overwrite a newer spawn-gate read.
    fn record(
        &self,
        binary: &'static str,
        reading: Arc<CliReading>,
        retry: bool,
        executable: Option<Executable>,
        generation: u64,
        ends_ask: bool,
    ) -> bool {
        let changed = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.entry(binary).or_default();
            if ends_ask && entry.asking == Some(generation) {
                entry.asking = None;
            }
            if entry.generation != generation {
                return false;
            }
            let reading = if binary == "claude" {
                entry.claude_catalog_reading(reading, self.claude_account.is_some())
            } else {
                reading
            };
            let revoked = binary == "claude" && reading.listed.as_ref().is_some_and(Vec::is_empty);
            let retry = retry
                || binary == "claude" && self.claude_account.is_some() && reading.listed.is_none();
            let changed = entry.record_attempt(reading, retry, executable, (self.now)(), self.ttl);
            // An explicit sign-out is useful evidence for the fallback even
            // though discovery still retries it to detect the next sign-in.
            entry.reading_usable |= revoked;
            let previous = self.catalog.load();
            let installation_changed = previous.iter().any(|row| {
                entries
                    .get(row.binary)
                    .filter(|entry| entry.read_at.is_some())
                    .is_some_and(|entry| row.installed != entry.attempted_executable.is_some())
            });
            self.catalog
                .store(Arc::new(catalog::observed(&entries, &previous)));
            changed || installation_changed
        };
        if changed {
            self.changed.send_modify(|count| *count += 1);
        }
        true
    }
}

/// The readings this process serves catalogs from.
pub fn readings() -> &'static Arc<Readings> {
    static READINGS: OnceLock<Arc<Readings>> = OnceLock::new();
    READINGS.get_or_init(|| {
        #[cfg(test)]
        {
            Readings::inert()
        }
        #[cfg(not(test))]
        {
            Readings::background()
        }
    })
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) fn readings_for_context(context: &super::HarnessContext) -> Arc<Readings> {
    let opencode = super::opencode_harness::OpenCodeHarness::configured(context);
    let pi_rpc = super::pi_rpc_harness::PiRpcHarness::configured(context);
    if opencode.is_none() && pi_rpc.is_none() {
        return Arc::clone(readings());
    }
    let mut readings = Readings::background();
    let configured = Arc::get_mut(&mut readings).expect("new catalog");
    configured.opencode = opencode;
    configured.pi_rpc = pi_rpc;
    if let Some((binary, home)) = readings.opencode.as_ref().and_then(|h| h.discovery()) {
        super::opencode::picker::start(
            &readings,
            binary.into(),
            home.into(),
            context.bridge_exe.clone(),
        );
    }
    if let Some((binary, home)) = readings.pi_rpc.as_ref().and_then(|h| h.discovery()) {
        super::pi_rpc::picker::start(
            &readings,
            binary.into(),
            home.into(),
            context.bridge_exe.clone(),
        );
    }
    readings
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(crate) fn readings_for_context(context: &super::HarnessContext) -> Arc<Readings> {
    let _ = context;
    Arc::clone(readings())
}

/// What `provider` offers on this machine: its catalog, seen through what its
/// CLI last said.
pub fn model_offer(provider: AgentProvider) -> ModelOffer {
    model_offer_from(readings(), provider)
}

/// The same, seen through `readings`.
pub fn model_offer_from(readings: &Arc<Readings>, provider: AgentProvider) -> ModelOffer {
    let harness = harness_for(provider);
    let reading = readings.reading(harness.binary(), harness.cli_probe());
    let mut offer = harness.offer(reading.as_deref());
    for model in &mut offer.models {
        model.audio_input = harness.delivers_recordings() && hears(reading.as_deref(), &model.id);
    }
    offer
}

/// Refuse a session on a model the installed CLI cannot run correctly, before
/// it is started: an older Claude Code gets a 400 from the API on every turn,
/// or runs the model at a 200k window, and neither says so where the person
/// who chose the model will look (#203). A CLI Build knows nothing about is
/// never refused, and one whose answer is older than [`REFUSAL_FRESHNESS`] is
/// asked again before it is: this waits on the CLI, so it is for the spawn
/// path alone, which runs off every RPC.
pub fn refuse_unrunnable(readings: &Arc<Readings>, choice: &ModelChoice) -> Result<(), String> {
    readings.admit_choice(choice)?;
    let harness = harness_for(choice.provider);
    let held = readings.reading(harness.binary(), harness.cli_probe());
    if refusal(harness, choice, held.as_deref()).is_none() {
        return Ok(());
    }
    let fresh = readings.fresh_reading(harness.binary(), harness.cli_probe(), REFUSAL_FRESHNESS);
    refusal(harness, choice, fresh.as_deref()).map_or(Ok(()), Err)
}

/// Why `choice` would be refused on what `readings` hold now, without asking
/// any CLI: for an RPC, which cannot wait on one. Only an answer younger than
/// [`REFUSAL_FRESHNESS`] refuses; an older one leaves the verdict to the
/// spawn, which asks again first.
pub fn held_refusal(readings: &Arc<Readings>, choice: &ModelChoice) -> Option<String> {
    if let Err(reason) = readings.admit_choice(choice) {
        return Some(reason);
    }
    let harness = harness_for(choice.provider);
    let (reading, read_at) = readings.held_with_age(harness.binary(), harness.cli_probe());
    if read_at.is_none_or(|age| age >= REFUSAL_FRESHNESS) {
        return None;
    }
    refusal(harness, choice, reading.as_deref())
}

fn refusal(
    harness: &dyn Harness,
    choice: &ModelChoice,
    reading: Option<&CliReading>,
) -> Option<String> {
    let model = choice.model.as_deref()?;
    harness.offer(reading).refusal(model, harness.cli_name())
}

/// Whether `choice`'s model can be handed a recording: its harness has a way
/// to pass sound on, and the installed CLI lists the model with audio input.
/// Answers from what `readings` hold, so it is false before the CLI has
/// answered, and for a choice that names no model.
pub fn listens(readings: &Arc<Readings>, choice: &ModelChoice) -> bool {
    listens_on(harness_for(choice.provider), choice, |harness| {
        readings.reading(harness.binary(), harness.cli_probe())
    })
}

/// [`listens`], asking the CLI again before saying no, as
/// [`refuse_unrunnable`] does. It waits on the CLI, so it is for delivery
/// alone, which runs off every RPC.
pub fn listens_when_asked_again(readings: &Arc<Readings>, choice: &ModelChoice) -> bool {
    listens(readings, choice)
        || listens_on(harness_for(choice.provider), choice, |harness| {
            readings.fresh_reading(harness.binary(), harness.cli_probe(), REFUSAL_FRESHNESS)
        })
}

/// Why a recording for `choice` would be refused on what `readings` hold now,
/// for an RPC, which cannot wait on a CLI. As with [`held_refusal`], an answer
/// older than [`REFUSAL_FRESHNESS`] refuses nothing: delivery asks again.
pub fn held_recording_refusal(readings: &Arc<Readings>, choice: &ModelChoice) -> Option<String> {
    let harness = harness_for(choice.provider);
    let may_listen = harness.delivers_recordings()
        && choice.model.as_deref().is_some_and(|model| {
            let (reading, read_at) = readings.held_with_age(harness.binary(), harness.cli_probe());
            read_at.is_none_or(|age| age >= REFUSAL_FRESHNESS) || hears(reading.as_deref(), model)
        });
    (!may_listen).then(|| recording_refusal(choice))
}

/// Why `choice` was not handed a recording: what the connection can pass on,
/// never what the model itself is able to do.
pub fn recording_refusal(choice: &ModelChoice) -> String {
    let harness = harness_for(choice.provider);
    let connection = harness.cli_name();
    if !harness.delivers_recordings() {
        return format!("Build can\u{2019}t pass recordings to {connection} yet.");
    }
    match choice.model.as_deref() {
        Some(model) => format!("{connection} doesn\u{2019}t accept recordings for {model}."),
        None => format!("Choose a {connection} model that accepts recordings first."),
    }
}

/// The CLI is asked only for a harness that could pass the sound on.
fn listens_on(
    harness: &'static dyn Harness,
    choice: &ModelChoice,
    reading: impl FnOnce(&'static dyn Harness) -> Option<Arc<CliReading>>,
) -> bool {
    choice.model.as_deref().is_some_and(|model| {
        harness.delivers_recordings() && hears(reading(harness).as_deref(), model)
    })
}

fn hears(reading: Option<&CliReading>, chosen: &str) -> bool {
    let listed = reading.and_then(|reading| reading.listed.as_ref());
    listed.into_iter().flatten().any(|model| {
        model.audio_input && (model.id == chosen || model.resolved_id.as_deref() == Some(chosen))
    })
}

/// A running session of `provider` reported the version it is.
pub fn observe_version(provider: AgentProvider, reported: &str) {
    let Some(version) = probe::version_in(reported) else {
        return;
    };
    let harness = harness_for(provider);
    readings().observe_version(harness.binary(), harness.cli_probe(), &version);
}

/// Ask every harness's CLI once, so the first catalog a client reads is
/// already the installed one.
pub fn warm() {
    readings().warm();
    static REFRESHING: OnceLock<()> = OnceLock::new();
    REFRESHING.get_or_init(|| readings().keep_fresh());
}

#[cfg(test)]
mod tests;
