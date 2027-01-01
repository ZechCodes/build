use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;

use super::*;

/// A CLI that answers with whatever version the test last set, and counts how
/// often it was asked.
struct ScriptedCli {
    version: Mutex<Option<Version>>,
    asked: AtomicUsize,
}

impl ScriptedCli {
    fn leaked(version: &str) -> &'static Self {
        Box::leak(Box::new(Self {
            version: Mutex::new(Version::parse(version).ok()),
            asked: AtomicUsize::new(0),
        }))
    }

    fn set(&self, version: &str) {
        *self.version.lock().unwrap() = Version::parse(version).ok();
    }

    fn asked(&self) -> usize {
        self.asked.load(Ordering::SeqCst)
    }
}

impl CliProbe for ScriptedCli {
    fn read(&self, _binary: &str) -> CliReading {
        self.asked.fetch_add(1, Ordering::SeqCst);
        CliReading {
            version: self.version.lock().unwrap().clone(),
            listed: None,
        }
    }
}

/// A clock the test moves by hand, in seconds past a fixed start.
struct HandClock {
    start: Instant,
    offset_secs: AtomicU64,
}

impl HandClock {
    fn leaked() -> &'static Self {
        Box::leak(Box::new(Self {
            start: Instant::now(),
            offset_secs: AtomicU64::new(0),
        }))
    }

    fn advance(&self, by: Duration) {
        self.offset_secs.fetch_add(by.as_secs(), Ordering::SeqCst);
    }

    fn now(&self) -> Instant {
        self.start + Duration::from_secs(self.offset_secs.load(Ordering::SeqCst))
    }
}

/// Readings that ask on the calling thread, so an ask has landed by the time
/// the call that started it returns.
fn inline(clock: &'static HandClock) -> Arc<Readings> {
    Readings::with(
        Some(Arc::new(|ask: Box<dyn FnOnce() + Send>| ask())),
        Arc::new(move || clock.now()),
        READING_TTL,
    )
}

/// [`inline`] readings that ask `cli` whichever CLI is meant, as a spawn
/// does, by the harness's own probe.
fn inline_standing_in(clock: &'static HandClock, cli: &'static dyn CliProbe) -> Arc<Readings> {
    let mut readings = inline(clock);
    Arc::get_mut(&mut readings).expect("just made").stand_in = Some(cli);
    readings
}

fn version(raw: &str) -> Version {
    Version::parse(raw).unwrap()
}

#[test]
fn catalog_snapshot_does_not_wait_for_probe_state_or_start_probes() {
    let cli = ScriptedCli::leaked("2.1.280");
    let readings = inline(HandClock::leaked());
    readings.reading("claude", cli);
    let guard = readings.entries.lock().unwrap();
    let (sent, received) = std::sync::mpsc::channel();
    let reading = Arc::clone(&readings);
    let reader = std::thread::spawn(move || sent.send(reading.catalog_snapshot()).unwrap());
    let observed = received.recv_timeout(Duration::from_secs(1));
    drop(guard);
    reader.join().unwrap();
    let snapshot = observed.expect("catalog waited for probe state");
    assert_eq!(snapshot.len(), AgentProvider::ALL.len());
    assert_eq!(cli.asked(), 1);
}

#[test]
fn catalog_publication_precedes_notification_and_retains_previous_snapshot() {
    let cli = ScriptedCli::leaked("2.1.280");
    let clock = HandClock::leaked();
    let readings = inline(clock);
    let mut changes = readings.changes();
    readings.reading("claude", cli);
    let before = readings.catalog_snapshot();
    changes.mark_unchanged();
    cli.set("2.1.284");
    clock.advance(READING_TTL);
    readings.refresh();
    assert!(changes.has_changed().unwrap());
    let after = readings.catalog_snapshot();
    for provider in [AgentProvider::Claude, AgentProvider::ClaudeAdk] {
        let old = before.iter().find(|row| row.id == provider).unwrap();
        let new = after.iter().find(|row| row.id == provider).unwrap();
        assert_eq!(old.cli_version.as_deref(), Some("2.1.280"));
        assert_eq!(new.cli_version.as_deref(), Some("2.1.284"));
    }
}

#[test]
fn a_first_ask_reads_the_cli() {
    let cli = ScriptedCli::leaked("2.1.280");
    let readings = inline(HandClock::leaked());

    let reading = readings
        .reading("claude", cli)
        .expect("an inline ask has landed");

    assert_eq!(reading.version, Some(version("2.1.280")));
    assert_eq!(cli.asked(), 1);
}

#[test]
fn an_answer_stands_until_the_ttl_runs_out() {
    let cli = ScriptedCli::leaked("2.1.280");
    let clock = HandClock::leaked();
    let readings = inline(clock);
    readings.reading("claude", cli);

    cli.set("2.1.284");
    clock.advance(READING_TTL - Duration::from_secs(1));
    let within = readings.reading("claude", cli).unwrap();
    clock.advance(Duration::from_secs(1));
    let after = readings.reading("claude", cli).unwrap();

    assert_eq!(within.version, Some(version("2.1.280")));
    assert_eq!(after.version, Some(version("2.1.284")));
    assert_eq!(cli.asked(), 2);
}

#[test]
fn a_session_reporting_another_version_asks_again_at_once() {
    let cli = ScriptedCli::leaked("2.1.280");
    let readings = inline(HandClock::leaked());
    readings.reading("claude", cli);

    cli.set("2.1.284");
    readings.observe_version("claude", cli, &version("2.1.284"));

    assert_eq!(
        readings.reading("claude", cli).unwrap().version,
        Some(version("2.1.284"))
    );
    assert_eq!(cli.asked(), 2);
}

#[test]
fn a_session_reporting_the_held_version_asks_nothing() {
    let cli = ScriptedCli::leaked("2.1.280");
    let readings = inline(HandClock::leaked());
    readings.reading("claude", cli);

    readings.observe_version("claude", cli, &version("2.1.280"));

    assert_eq!(cli.asked(), 1);
}

#[test]
fn only_a_changed_answer_counts_as_a_change() {
    let cli = ScriptedCli::leaked("2.1.280");
    let clock = HandClock::leaked();
    let readings = inline(clock);
    let changes = readings.changes();

    readings.reading("claude", cli);
    assert_eq!(*changes.borrow(), 1, "the first answer is news");
    clock.advance(READING_TTL);
    readings.reading("claude", cli);
    assert_eq!(*changes.borrow(), 1, "the same answer again is not");
    cli.set("2.1.284");
    clock.advance(READING_TTL);
    readings.reading("claude", cli);
    assert_eq!(*changes.borrow(), 2);
}

#[test]
fn one_ask_at_a_time_per_cli() {
    let cli = ScriptedCli::leaked("2.1.280");
    let queued: &'static Mutex<Vec<Box<dyn FnOnce() + Send>>> =
        Box::leak(Box::new(Mutex::new(Vec::new())));
    let readings = Readings::with(
        Some(Arc::new(|ask| queued.lock().unwrap().push(ask))),
        Arc::new(Instant::now),
        READING_TTL,
    );

    assert!(
        readings.reading("claude", cli).is_none(),
        "nothing has landed"
    );
    readings.reading("claude", cli);
    readings.observe_version("claude", cli, &version("2.1.284"));

    assert_eq!(queued.lock().unwrap().len(), 1);
    for ask in queued.lock().unwrap().drain(..) {
        ask();
    }
    assert_eq!(cli.asked(), 1);
    assert!(readings.reading("claude", cli).is_some());
}

#[test]
fn readings_that_never_ask_hold_nothing() {
    let cli = ScriptedCli::leaked("2.1.280");
    let readings = Readings::inert();

    assert!(readings.reading("claude", cli).is_none());
    readings.observe_version("claude", cli, &version("2.1.284"));
    assert_eq!(cli.asked(), 0);
}

#[tokio::test]
async fn a_background_ask_lands_and_is_announced() {
    let cli = ScriptedCli::leaked("2.1.280");
    let readings = Readings::background();
    let mut changes = readings.changes();

    assert!(readings.reading("claude", cli).is_none());
    tokio::time::timeout(Duration::from_secs(5), changes.changed())
        .await
        .expect("the probe thread answers")
        .unwrap();

    assert_eq!(
        readings.reading("claude", cli).unwrap().version,
        Some(version("2.1.280"))
    );
}

fn choice(provider: AgentProvider, model: Option<&str>) -> ModelChoice {
    ModelChoice {
        provider,
        model: model.map(str::to_string),
        effort: None,
    }
}

fn claude_at(raw: &str) -> CliReading {
    CliReading {
        version: Some(version(raw)),
        listed: None,
    }
}

#[test]
fn a_model_newer_than_the_installed_claude_code_is_refused_on_both_carriers() {
    for provider in [AgentProvider::Claude, AgentProvider::ClaudeAdk] {
        let harness = harness_for(provider);
        let refused = refusal(
            harness,
            &choice(provider, Some("claude-sonnet-5-5")),
            Some(&claude_at("2.1.280")),
        );

        assert_eq!(
            refused.as_deref(),
            Some("Build cannot start Claude Sonnet 5.5 here: Claude Code 2.1.280 is installed, and Claude Sonnet 5.5 needs 2.1.284 or newer. An older Claude Code refuses it or runs it with too small a context window. Update Claude Code, or choose another model."),
            "{provider:?}"
        );
    }
}

#[test]
fn what_the_installed_cli_runs_is_started() {
    let harness = harness_for(AgentProvider::ClaudeAdk);
    let reading = claude_at("2.1.280");

    for model in [
        Some("claude-opus-5-5"),
        Some("claude-haiku-4-5-20251001"),
        None,
    ] {
        assert_eq!(
            refusal(
                harness,
                &choice(AgentProvider::ClaudeAdk, model),
                Some(&reading)
            ),
            None,
            "{model:?}"
        );
    }
    assert_eq!(
        refusal(
            harness,
            &choice(AgentProvider::ClaudeAdk, Some("claude-sonnet-5-5")),
            None
        ),
        None,
        "an unread CLI refuses nothing"
    );
}

#[test]
fn a_model_codex_does_not_list_is_refused() {
    let harness = harness_for(AgentProvider::CodexAppServer);
    let reading = CliReading {
        version: Some(version("0.155.1")),
        listed: Some(vec![ListedModel {
            resolved_id: None,
            id: "gpt-6-sol".into(),
            label: "GPT-6-Sol".into(),
            hidden: false,
            efforts: vec!["high".into()],
            audio_input: false,
        }]),
    };

    assert!(refusal(
        harness,
        &choice(AgentProvider::CodexAppServer, Some("gpt-5.2")),
        Some(&reading)
    )
    .is_some());
    assert!(refusal(
        harness,
        &choice(AgentProvider::Codex, Some("gpt-6-sol")),
        Some(&reading)
    )
    .is_none());
}

/// The process-wide readings of a test build never ask, so every spawn a test
/// makes on them is let through.
#[test]
fn the_unit_test_readings_refuse_nothing() {
    assert!(refuse_unrunnable(
        readings(),
        &choice(AgentProvider::ClaudeAdk, Some("claude-sonnet-5-5"))
    )
    .is_ok());
}

/// Claude Code updated after its answer was read: a refusal on an answer
/// older than [`REFUSAL_FRESHNESS`] asks again first, and the answer it gets
/// decides.
#[test]
fn a_stale_refusal_asks_the_cli_again_first() {
    let cli = ScriptedCli::leaked("2.1.280");
    let clock = HandClock::leaked();
    let readings = inline_standing_in(clock, cli);
    let sonnet = choice(AgentProvider::ClaudeAdk, Some("claude-sonnet-5-5"));
    readings.reading("claude", cli);
    cli.set("2.1.284");

    clock.advance(REFUSAL_FRESHNESS - Duration::from_secs(1));
    assert!(
        refuse_unrunnable(&readings, &sonnet).is_err(),
        "a fresh answer refuses on its own word"
    );
    assert_eq!(cli.asked(), 1);

    clock.advance(Duration::from_secs(1));
    assert_eq!(refuse_unrunnable(&readings, &sonnet), Ok(()));
    assert_eq!(cli.asked(), 2);
    assert_eq!(
        readings.reading("claude", cli).unwrap().version,
        Some(version("2.1.284")),
        "the answer asked for is kept"
    );
}

#[test]
fn a_stale_refusal_that_still_holds_says_why() {
    let cli = ScriptedCli::leaked("2.1.280");
    let clock = HandClock::leaked();
    let readings = inline_standing_in(clock, cli);
    readings.reading("claude", cli);
    clock.advance(REFUSAL_FRESHNESS);

    let refused = refuse_unrunnable(
        &readings,
        &choice(AgentProvider::Claude, Some("claude-sonnet-5-5")),
    );

    assert!(refused
        .unwrap_err()
        .starts_with("Build cannot start Claude Sonnet 5.5 here"));
    assert_eq!(cli.asked(), 2);
}

/// A model the CLI runs is never cause to ask it anything.
#[test]
fn a_runnable_model_asks_nothing_before_it_starts() {
    let cli = ScriptedCli::leaked("2.1.284");
    let clock = HandClock::leaked();
    let readings = inline_standing_in(clock, cli);
    readings.reading("claude", cli);
    clock.advance(REFUSAL_FRESHNESS * 2);

    assert_eq!(
        refuse_unrunnable(
            &readings,
            &choice(AgentProvider::ClaudeAdk, Some("claude-sonnet-5-5"))
        ),
        Ok(())
    );
    assert_eq!(cli.asked(), 1);
}

/// What an RPC may refuse on: only a fresh answer, and never by asking.
#[test]
fn a_held_refusal_needs_a_fresh_answer() {
    let cli = ScriptedCli::leaked("2.1.280");
    let clock = HandClock::leaked();
    let readings = inline_standing_in(clock, cli);
    let sonnet = choice(AgentProvider::ClaudeAdk, Some("claude-sonnet-5-5"));
    readings.reading("claude", cli);

    assert!(held_refusal(&readings, &sonnet).is_some());
    clock.advance(REFUSAL_FRESHNESS);
    assert_eq!(held_refusal(&readings, &sonnet), None);
    assert_eq!(cli.asked(), 1);
}

#[test]
fn an_empty_answer_is_retried_after_a_short_backoff() {
    let cli = ScriptedCli::leaked("unreadable");
    let clock = HandClock::leaked();
    let readings = inline(clock);
    assert_eq!(
        *readings.reading("claude", cli).unwrap(),
        CliReading::default()
    );

    cli.set("2.1.284");
    clock.advance(Duration::from_secs(14));
    assert_eq!(readings.reading("claude", cli).unwrap().version, None);
    assert_eq!(cli.asked(), 1, "repeated reads respect the retry backoff");
    clock.advance(Duration::from_secs(1));
    assert_eq!(
        readings.reading("claude", cli).unwrap().version,
        Some(version("2.1.284"))
    );
    assert_eq!(cli.asked(), 2);
}

#[test]
fn a_scheduler_that_drops_an_ask_does_not_wedge_the_cli() {
    let cli = ScriptedCli::leaked("2.1.284");
    let clock = HandClock::leaked();
    let scheduled = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&scheduled);
    let readings = Readings::with(
        Some(Arc::new(move |_ask| {
            counted.fetch_add(1, Ordering::SeqCst);
        })),
        Arc::new(move || clock.now()),
        READING_TTL,
    );
    readings.reading("claude", cli);
    clock.advance(Duration::from_secs(15));
    readings.reading("claude", cli);
    assert_eq!(scheduled.load(Ordering::SeqCst), 2);
}

fn tracked_cli(dir: &std::path::Path, name: &str) -> &'static str {
    let path = dir.join(name);
    crate::isolation::test_fixture::write_executable(&path, "#!/bin/sh\nexit 0\n");
    Box::leak(path.to_str().unwrap().to_string().into_boxed_str())
}

#[test]
fn replacing_an_executable_reasks_before_the_ttl() {
    let dir = tempfile::tempdir().unwrap();
    let binary = tracked_cli(dir.path(), "codex");
    let cli = ScriptedCli::leaked("0.155.1");
    let readings = inline(HandClock::leaked());
    readings.reading(binary, cli);
    cli.set("0.160.0");
    let file = std::fs::File::open(binary).unwrap();
    file.set_modified(std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(345))
        .unwrap();

    assert_eq!(
        readings.reading(binary, cli).unwrap().version,
        Some(version("0.160.0"))
    );
    assert_eq!(cli.asked(), 2);
}

#[test]
fn an_executable_symlink_retarget_reasks_even_with_the_same_mtime() {
    let dir = tempfile::tempdir().unwrap();
    let old = tracked_cli(dir.path(), "codex-old");
    let new = tracked_cli(dir.path(), "codex-new");
    for path in [old, new] {
        std::fs::File::open(path)
            .unwrap()
            .set_modified(std::time::SystemTime::UNIX_EPOCH)
            .unwrap();
    }
    let link = dir.path().join("codex");
    std::os::unix::fs::symlink(old, &link).unwrap();
    let binary = Box::leak(link.to_str().unwrap().to_string().into_boxed_str());
    let cli = ScriptedCli::leaked("0.155.1");
    let readings = inline(HandClock::leaked());
    readings.reading(binary, cli);
    cli.set("0.160.0");
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(new, &link).unwrap();

    assert_eq!(
        readings.reading(binary, cli).unwrap().version,
        Some(version("0.160.0"))
    );
    assert_eq!(cli.asked(), 2);
}

#[test]
fn installing_a_previously_missing_executable_bypasses_backoff() {
    let dir = tempfile::tempdir().unwrap();
    let binary = Box::leak(
        dir.path()
            .join("codex")
            .to_str()
            .unwrap()
            .to_string()
            .into_boxed_str(),
    );
    let cli = ScriptedCli::leaked("unreadable");
    let readings = inline(HandClock::leaked());
    readings.reading(binary, cli);
    tracked_cli(dir.path(), "codex");
    cli.set("0.160.0");

    assert_eq!(
        readings.reading(binary, cli).unwrap().version,
        Some(version("0.160.0"))
    );
    assert_eq!(cli.asked(), 2);
}

#[test]
fn a_fresh_refusal_also_reasks_a_replaced_executable() {
    let dir = tempfile::tempdir().unwrap();
    let binary = tracked_cli(dir.path(), "claude");
    let cli = ScriptedCli::leaked("2.1.280");
    let readings = inline(HandClock::leaked());
    readings.reading(binary, cli);
    cli.set("2.1.284");
    std::fs::File::open(binary)
        .unwrap()
        .set_modified(std::time::SystemTime::UNIX_EPOCH)
        .unwrap();

    assert_eq!(
        readings
            .fresh_reading(binary, cli, REFUSAL_FRESHNESS)
            .unwrap()
            .version,
        Some(version("2.1.284"))
    );
}

#[test]
fn a_periodic_refresh_recovers_an_empty_answer_without_a_catalog_read() {
    let cli = ScriptedCli::leaked("unreadable");
    let clock = HandClock::leaked();
    let readings = inline(clock);
    readings.reading("claude", cli);
    cli.set("2.1.284");
    clock.advance(RETRY_BACKOFF);

    readings.refresh();

    assert_eq!(
        readings.held("claude").unwrap().version,
        Some(version("2.1.284"))
    );
    assert_eq!(cli.asked(), 2);
    assert_eq!(*readings.changes().borrow(), 2, "recovery is announced");
}

#[test]
fn a_codex_version_without_a_model_list_is_retried_soon() {
    let cli = ScriptedCli::leaked("0.160.0");
    let clock = HandClock::leaked();
    let readings = inline_standing_in(clock, cli);
    readings.reading("codex", &CODEX_MODEL_LIST);
    clock.advance(RETRY_BACKOFF);

    readings.refresh();

    assert_eq!(
        cli.asked(),
        2,
        "the version alone is not a usable Codex answer"
    );
}

#[test]
fn a_periodic_refresh_keeps_a_successful_answer_for_the_whole_ttl() {
    let cli = ScriptedCli::leaked("2.1.280");
    let clock = HandClock::leaked();
    let readings = inline(clock);
    readings.reading("claude", cli);
    cli.set("2.1.284");
    clock.advance(READING_TTL - RETRY_BACKOFF);
    readings.refresh();
    assert_eq!(cli.asked(), 1);
    clock.advance(RETRY_BACKOFF);
    readings.refresh();
    assert_eq!(
        readings.held("claude").unwrap().version,
        Some(version("2.1.284"))
    );
    assert_eq!(cli.asked(), 2);
}

#[test]
fn a_panicking_probe_releases_its_claim() {
    struct PanicsOnce(AtomicUsize);
    impl CliProbe for PanicsOnce {
        fn read(&self, _binary: &str) -> CliReading {
            assert_ne!(self.0.fetch_add(1, Ordering::SeqCst), 0, "probe panicked");
            claude_at("2.1.284")
        }
    }
    let cli = Box::leak(Box::new(PanicsOnce(AtomicUsize::new(0))));
    let clock = HandClock::leaked();
    let readings = inline(clock);
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(
        || readings.reading("claude", cli)
    ))
    .is_err());
    clock.advance(RETRY_BACKOFF);

    assert_eq!(
        readings.reading("claude", cli).unwrap().version,
        Some(version("2.1.284"))
    );
}

#[test]
fn a_changed_executable_does_not_give_its_old_answer_a_fresh_age() {
    let dir = tempfile::tempdir().unwrap();
    let binary = tracked_cli(dir.path(), "codex");
    let cli = ScriptedCli::leaked("0.155.1");
    let queued: &'static Mutex<Vec<Box<dyn FnOnce() + Send>>> =
        Box::leak(Box::new(Mutex::new(Vec::new())));
    let readings = Readings::with(
        Some(Arc::new(|ask| queued.lock().unwrap().push(ask))),
        Arc::new(Instant::now),
        READING_TTL,
    );
    readings.reading(binary, cli);
    queued.lock().unwrap().pop().unwrap()();
    std::fs::File::open(binary)
        .unwrap()
        .set_modified(std::time::SystemTime::UNIX_EPOCH)
        .unwrap();

    let (held, age) = readings.held_with_age(binary, cli);

    assert_eq!(held.unwrap().version, Some(version("0.155.1")));
    assert_eq!(
        age, None,
        "the old executable's answer cannot refuse a spawn"
    );
    assert_eq!(queued.lock().unwrap().len(), 1);
}

#[test]
fn an_old_background_ask_cannot_replace_a_newer_fresh_answer() {
    for complete_old_ask in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let binary = tracked_cli(dir.path(), "codex");
        let cli = ScriptedCli::leaked("0.155.1");
        let clock = HandClock::leaked();
        let queued: &'static Mutex<Vec<Box<dyn FnOnce() + Send>>> =
            Box::leak(Box::new(Mutex::new(Vec::new())));
        let readings = Readings::with(
            Some(Arc::new(|ask| queued.lock().unwrap().push(ask))),
            Arc::new(move || clock.now()),
            READING_TTL,
        );
        readings.reading(binary, cli);
        cli.set("0.160.0");
        std::fs::File::open(binary)
            .unwrap()
            .set_modified(std::time::SystemTime::UNIX_EPOCH)
            .unwrap();
        let fresh = readings
            .fresh_reading(binary, cli, REFUSAL_FRESHNESS)
            .unwrap();
        assert_eq!(fresh.version, Some(version("0.160.0")));
        cli.set("0.155.1");
        let old = queued.lock().unwrap().pop().unwrap();
        if complete_old_ask {
            old();
        } else {
            drop(old);
        }

        assert_eq!(
            readings.held(binary).unwrap().version,
            Some(version("0.160.0")),
            "old probe completed: {complete_old_ask}"
        );
        clock.advance(READING_TTL);
        readings.reading(binary, cli);
        assert_eq!(queued.lock().unwrap().len(), 1, "the old claim is released");
    }
}

struct ListedCli {
    response: Mutex<CliReading>,
    asked: AtomicUsize,
}

impl ListedCli {
    fn leaked() -> &'static Self {
        Box::leak(Box::new(Self {
            response: Mutex::new(codex_listing("gpt-6.1-sol")),
            asked: AtomicUsize::new(0),
        }))
    }

    fn set(&self, response: CliReading) {
        *self.response.lock().unwrap() = response;
    }

    fn asked(&self) -> usize {
        self.asked.load(Ordering::SeqCst)
    }
}

impl CliProbe for ListedCli {
    fn read(&self, binary: &str) -> CliReading {
        self.asked.fetch_add(1, Ordering::SeqCst);
        // The legacy Pi row has no static model listing. Giving it a Codex
        // answer here would simulate a catalog change when the probe fails.
        if binary == "pi" {
            return CliReading::default();
        }
        self.response.lock().unwrap().clone()
    }
}

fn codex_listing(model: &str) -> CliReading {
    CliReading {
        version: Some(version("0.160.0")),
        listed: Some(vec![ListedModel {
            resolved_id: None,
            id: model.into(),
            label: model.into(),
            hidden: false,
            efforts: vec!["high".into()],
            audio_input: false,
        }]),
    }
}

#[test]
fn failed_model_refreshes_keep_the_last_good_list_without_announcements() {
    let cli = ListedCli::leaked();
    let clock = HandClock::leaked();
    let readings = inline_standing_in(clock, cli);
    let original = readings.reading("codex", &CODEX_MODEL_LIST).unwrap();
    for wait in [READING_TTL, RETRY_BACKOFF] {
        cli.set(CliReading {
            version: Some(version("0.160.0")),
            listed: None,
        });
        clock.advance(wait);
        let held = readings.reading("codex", &CODEX_MODEL_LIST).unwrap();
        assert!(
            Arc::ptr_eq(&original, &held),
            "an incomplete list erased the catalog"
        );
        assert_eq!(
            *readings.changes().borrow(),
            1,
            "a failed refresh is not model news"
        );
    }
    cli.set(codex_listing("gpt-6.1-sol"));
    clock.advance(READING_TTL);
    readings.refresh();
    assert_eq!(
        *readings.changes().borrow(),
        1,
        "the same catalog recovering is not news"
    );
    cli.set(codex_listing("gpt-next"));
    clock.advance(READING_TTL);
    readings.refresh();
    assert_eq!(
        *readings.changes().borrow(),
        2,
        "a changed usable catalog is news"
    );
}

#[test]
fn repeated_session_version_hints_respect_failed_probe_backoff() {
    for failure in [
        CliReading::default(),
        CliReading {
            version: Some(version("0.161.0")),
            listed: None,
        },
    ] {
        let cli = ListedCli::leaked();
        let clock = HandClock::leaked();
        let readings = inline_standing_in(clock, cli);
        let good = readings.reading("codex", &CODEX_MODEL_LIST).unwrap();
        cli.set(failure);
        readings.observe_version("codex", &CODEX_MODEL_LIST, &version("0.161.0"));
        assert_eq!(cli.asked(), 2, "a new version hint asks at once");
        for (index, delay) in [15, 30].into_iter().enumerate() {
            clock.advance(Duration::from_secs(delay - 1));
            readings.observe_version("codex", &CODEX_MODEL_LIST, &version("0.161.0"));
            assert_eq!(cli.asked(), index + 2, "a repeated hint bypassed backoff");
            clock.advance(Duration::from_secs(1));
            readings.observe_version("codex", &CODEX_MODEL_LIST, &version("0.161.0"));
            assert_eq!(cli.asked(), index + 3, "a repeated hint may retry when due");
        }
        readings.observe_version("codex", &CODEX_MODEL_LIST, &version("0.162.0"));
        assert_eq!(cli.asked(), 5, "another new hint still asks at once");
        readings.observe_version("codex", &CODEX_MODEL_LIST, &version("0.162.0"));
        assert_eq!(cli.asked(), 5);
        assert!(Arc::ptr_eq(&good, &readings.held("codex").unwrap()));
        assert_eq!(*readings.changes().borrow(), 1);
    }
}

#[test]
fn a_failed_first_model_probe_still_offers_the_fallback() {
    let cli = ListedCli::leaked();
    cli.set(CliReading {
        version: Some(version("0.160.0")),
        listed: None,
    });
    let readings = inline_standing_in(HandClock::leaked(), cli);
    let reading = readings.reading("codex", &CODEX_MODEL_LIST).unwrap();
    assert_eq!(reading.listed, None);
    let offer = model_offer_from(&readings, AgentProvider::CodexAppServer);
    assert!(offer.models.iter().any(|model| model.id == "gpt-5.2"));
    assert!(offer.refusal("gpt-6.1-sol", "Codex").is_none());
}

#[test]
fn dropping_a_latest_ask_preserves_the_good_catalog_and_retries() {
    let cli = ListedCli::leaked();
    let clock = HandClock::leaked();
    let queued: &'static Mutex<Vec<Box<dyn FnOnce() + Send>>> =
        Box::leak(Box::new(Mutex::new(Vec::new())));
    let mut readings = Readings::with(
        Some(Arc::new(|ask| queued.lock().unwrap().push(ask))),
        Arc::new(move || clock.now()),
        READING_TTL,
    );
    Arc::get_mut(&mut readings).unwrap().stand_in = Some(cli);
    readings.reading("codex", &CODEX_MODEL_LIST);
    let first = queued.lock().unwrap().pop().unwrap();
    first();
    let original = readings.held("codex").unwrap();
    clock.advance(READING_TTL);
    readings.refresh();
    let dropped = queued.lock().unwrap().pop().unwrap();
    drop(dropped);
    assert!(Arc::ptr_eq(&original, &readings.held("codex").unwrap()));
    assert_eq!(*readings.changes().borrow(), 1);
    clock.advance(RETRY_BACKOFF - Duration::from_secs(1));
    readings.refresh();
    assert!(queued.lock().unwrap().is_empty());
    clock.advance(Duration::from_secs(1));
    readings.refresh();
    assert_eq!(queued.lock().unwrap().len(), 1);
}

#[test]
fn persistent_probe_failures_back_off_exponentially_to_the_ttl() {
    let cli = ScriptedCli::leaked("unreadable");
    let clock = HandClock::leaked();
    let readings = inline(clock);
    readings.reading("claude", cli);
    for (index, delay) in [15, 30, 60, 120, 240, 480, 600, 600]
        .into_iter()
        .enumerate()
    {
        clock.advance(Duration::from_secs(delay - 1));
        readings.refresh();
        assert_eq!(cli.asked(), index + 1, "probed before the {delay}s backoff");
        clock.advance(Duration::from_secs(1));
        readings.refresh();
        assert_eq!(cli.asked(), index + 2, "did not probe after {delay}s");
    }
}

#[test]
fn a_successful_probe_resets_the_retry_backoff() {
    let cli = ScriptedCli::leaked("unreadable");
    let clock = HandClock::leaked();
    let readings = inline(clock);
    readings.reading("claude", cli);
    clock.advance(READING_TTL);
    readings.refresh();
    cli.set("2.1.284");
    clock.advance(READING_TTL);
    readings.refresh();
    cli.set("unreadable");
    clock.advance(READING_TTL - Duration::from_secs(1));
    readings.refresh();
    assert_eq!(cli.asked(), 3, "a good answer has the normal TTL");
    clock.advance(Duration::from_secs(1));
    readings.refresh();
    assert_eq!(cli.asked(), 4);
    clock.advance(RETRY_BACKOFF);
    readings.refresh();
    assert_eq!(cli.asked(), 5, "failure after recovery starts again at 15s");
    clock.advance(RETRY_BACKOFF);
    readings.refresh();
    assert_eq!(cli.asked(), 5, "the second failure waits 30s");
}

#[test]
fn a_changed_executable_restarts_backoff_once_without_discarding_good_data() {
    let dir = tempfile::tempdir().unwrap();
    let binary = tracked_cli(dir.path(), "claude");
    let cli = ScriptedCli::leaked("2.1.284");
    let clock = HandClock::leaked();
    let readings = inline(clock);
    let good = readings.reading(binary, cli).unwrap();
    cli.set("unreadable");
    for _ in 0..8 {
        clock.advance(READING_TTL);
        readings.refresh();
    }
    std::fs::File::open(binary)
        .unwrap()
        .set_modified(std::time::SystemTime::UNIX_EPOCH)
        .unwrap();
    let before = cli.asked();
    readings.refresh();
    assert_eq!(
        cli.asked(),
        before + 1,
        "replacement bypasses capped backoff"
    );
    assert!(Arc::ptr_eq(&good, &readings.held(binary).unwrap()));
    clock.advance(RETRY_BACKOFF - Duration::from_secs(1));
    readings.refresh();
    assert_eq!(
        cli.asked(),
        before + 1,
        "one replacement must not keep bypassing backoff"
    );
    clock.advance(Duration::from_secs(1));
    readings.refresh();
    assert_eq!(cli.asked(), before + 2, "replacement starts again at 15s");
}

#[test]
fn a_failed_refresh_does_not_give_retained_data_a_fresh_refusal() {
    let cli = ScriptedCli::leaked("2.1.280");
    let clock = HandClock::leaked();
    let readings = inline_standing_in(clock, cli);
    let sonnet = choice(AgentProvider::ClaudeAdk, Some("claude-sonnet-5-5"));
    let original = readings.reading("claude", cli).unwrap();
    cli.set("unreadable");
    clock.advance(READING_TTL);
    readings.refresh();
    assert!(Arc::ptr_eq(&original, &readings.held("claude").unwrap()));
    assert!(
        held_refusal(&readings, &sonnet).is_none(),
        "retained data is not fresh"
    );
    assert_eq!(
        refuse_unrunnable(&readings, &sonnet),
        Ok(()),
        "a spawn judges its own failed probe"
    );
    assert_eq!(
        cli.asked(),
        3,
        "the spawn must ask rather than trust retained data"
    );
    assert!(Arc::ptr_eq(&original, &readings.held("claude").unwrap()));
    assert_eq!(*readings.changes().borrow(), 1);
}

#[test]
fn compaction_version_is_passive_and_a_failed_refresh_removes_its_authority() {
    let clock = HandClock::leaked();
    let cli = ScriptedCli::leaked("2.1.280");
    let readings = inline(clock);
    assert_eq!(readings.compaction_version("claude"), None);
    assert_eq!(cli.asked(), 0);
    readings.reading("claude", cli);
    assert_eq!(
        readings.compaction_version("claude").as_deref(),
        Some("2.1.280")
    );
    assert_eq!(cli.asked(), 1);
    cli.set("unreadable");
    clock.advance(READING_TTL);
    readings.reading("claude", cli);
    assert_eq!(readings.compaction_version("claude"), None);
    assert_eq!(
        readings.held("claude").unwrap().version,
        Some(version("2.1.280"))
    );
    assert_eq!(cli.asked(), 2, "policy reads never start an extra probe");
}

fn claude_listing(model: &str) -> CliReading {
    CliReading {
        version: Some(version("2.1.354")),
        listed: Some(vec![ListedModel {
            resolved_id: None,
            id: model.into(),
            label: model.into(),
            hidden: false,
            efforts: vec!["high".into()],
            audio_input: false,
        }]),
    }
}

#[test]
fn claude_refreshes_the_shared_picker_without_a_version_change() {
    let cli = ListedCli::leaked();
    let clock = HandClock::leaked();
    let readings = inline_standing_in(clock, cli);
    cli.set(claude_listing("claude-opus-5-5"));
    let providers = [AgentProvider::Claude, AgentProvider::ClaudeAdk];
    for provider in providers {
        assert_eq!(
            model_offer_from(&readings, provider).models[0].id,
            "claude-opus-5-5"
        );
    }
    assert_eq!(cli.asked(), 1);
    let changes = readings.changes();
    let before = *changes.borrow();

    for response in [claude_listing("claude-opus-5-5"), CliReading::default()] {
        cli.set(response);
        clock.advance(READING_TTL);
        readings.refresh();
        assert_eq!(*changes.borrow(), before);
        assert_eq!(
            model_offer_from(&readings, providers[0]).models[0].id,
            "claude-opus-5-5"
        );
    }
    cli.set(claude_listing("claude-opus-5-6"));
    clock.advance(RETRY_BACKOFF);
    readings.refresh();
    assert_eq!(*changes.borrow(), before + 1);
    for provider in providers {
        assert_eq!(
            model_offer_from(&readings, provider).models[0].id,
            "claude-opus-5-6"
        );
    }
}

#[test]
fn claude_discards_a_delayed_old_account_reply_and_forgets_an_unknown_account() {
    use super::claude_account::tests::fixture_account;

    let profiles = tempfile::tempdir().unwrap();
    let account_a = profiles.path().join("a");
    let account_b = profiles.path().join("b");
    for directory in [&account_a, &account_b] {
        std::fs::create_dir(directory).unwrap();
        std::fs::write(directory.join(".credentials.json"), "fake credentials").unwrap();
    }
    let account = Arc::new(Mutex::new(fixture_account(&account_a)));
    let probe = ListedCli::leaked();
    let clock = HandClock::leaked();
    let (schedule, jobs) = std::sync::mpsc::channel::<Box<dyn FnOnce() + Send>>();
    let mut readings = Readings::with(
        Some(Arc::new(move |job| schedule.send(job).unwrap())),
        Arc::new(move || clock.now()),
        READING_TTL,
    );
    let state = Arc::get_mut(&mut readings).unwrap();
    state.stand_in = Some(probe);
    let observed = Arc::clone(&account);
    state.claude_account = Some(Arc::new(move || observed.lock().unwrap().clone()));

    let cached_a = "claude-opus-99-1";
    let late_a = "claude-opus-99-2";
    probe.set(claude_listing(cached_a));
    readings.reading("claude", &CLAUDE_MODELS);
    jobs.try_recv().unwrap()();
    let before = *readings.changes().borrow();
    assert!(readings
        .catalog_snapshot()
        .iter()
        .any(|row| { row.models.iter().any(|model| model.id == cached_a) }));

    clock.advance(READING_TTL);
    readings.refresh();
    let delayed_a = jobs.try_recv().unwrap();
    *account.lock().unwrap() = fixture_account(&account_b);
    // The old result arrives before the next polling sweep sees account B.
    probe.set(claude_listing(late_a));
    delayed_a();
    assert!(readings.held("claude").unwrap().listed.is_none());
    assert_eq!(*readings.changes().borrow(), before + 1);
    assert!(!readings.catalog_snapshot().iter().any(|row| {
        row.models
            .iter()
            .any(|model| model.id == cached_a || model.id == late_a)
    }));

    readings.refresh();
    probe.set(claude_listing("claude-opus-5-6"));
    jobs.try_recv().unwrap()();
    assert_eq!(
        readings.held("claude").unwrap().listed.as_ref().unwrap()[0].id,
        "claude-opus-5-6"
    );

    *account.lock().unwrap() = None;
    readings.refresh();
    assert!(readings.held("claude").unwrap().listed.is_none());
    probe.set(claude_listing("claude-opus-99-1"));
    jobs.try_recv().unwrap()();
    assert!(readings.held("claude").unwrap().listed.is_none());
}

#[test]
fn sign_out_revokes_the_claude_alias_without_changing_a_pin() {
    let cli = ListedCli::leaked();
    let clock = HandClock::leaked();
    let readings = inline_standing_in(clock, cli);
    let mut signed_in = claude_listing("claude-opus-5-6");
    signed_in.listed.as_mut().unwrap().push(ListedModel {
        id: "opus".into(),
        resolved_id: Some("claude-opus-5-6".into()),
        label: "Latest Opus (Claude Opus 5.6)".into(),
        hidden: false,
        efforts: vec!["high".into()],
        audio_input: false,
    });
    cli.set(signed_in);
    let provider = AgentProvider::ClaudeAdk;
    let pin = ModelChoice {
        provider,
        model: Some("claude-opus-5-6".into()),
        effort: Some("high".into()),
    };
    assert!(model_offer_from(&readings, provider)
        .models
        .iter()
        .any(|model| model.id == "opus"));
    let before = *readings.changes().borrow();

    cli.set(CliReading {
        version: Some(version("2.1.354")),
        listed: Some(Vec::new()),
    });
    clock.advance(READING_TTL);
    readings.refresh();

    assert_eq!(*readings.changes().borrow(), before + 1);
    let signed_out = model_offer_from(&readings, provider);
    assert!(!signed_out.models.iter().any(|model| model.id == "opus"));

    cli.set(CliReading::default());
    clock.advance(RETRY_BACKOFF);
    readings.refresh();
    assert_eq!(model_offer_from(&readings, provider), signed_out);
    assert_eq!(*readings.changes().borrow(), before + 1);

    assert!(refuse_unrunnable(&readings, &pin).is_ok());
    assert_eq!(
        harness_for(provider).model_args(&pin),
        ["--model", "claude-opus-5-6", "--effort", "high"]
    );
}

#[test]
fn claude_version_only_evidence_is_fresh_until_a_probe_fails() {
    let cli = ListedCli::leaked();
    let clock = HandClock::leaked();
    let mut readings = inline_standing_in(clock, cli);
    Arc::get_mut(&mut readings).unwrap().claude_account = Some(Arc::new(|| None));
    let choice = ModelChoice {
        provider: AgentProvider::Claude,
        model: Some("claude-sonnet-5-5".into()),
        effort: None,
    };
    cli.set(CliReading {
        version: Some(version("2.1.280")),
        listed: None,
    });
    readings.warm();
    assert_eq!(
        readings.compaction_version("claude").as_deref(),
        Some("2.1.280")
    );
    assert!(held_refusal(&readings, &choice).is_some());

    cli.set(CliReading::default());
    clock.advance(REFUSAL_FRESHNESS);
    assert!(refuse_unrunnable(&readings, &choice).is_ok());
    assert!(held_refusal(&readings, &choice).is_none());
    assert_eq!(readings.compaction_version("claude"), None);
    assert_eq!(
        model_offer_from(&readings, choice.provider).cli_version,
        Some(version("2.1.280"))
    );
}

#[test]
fn only_a_model_its_cli_lists_with_audio_input_listens() {
    let mut reading = codex_listing("gpt-6.3-astra");
    assert!(!hears(Some(&reading), "gpt-6.3-astra"));
    reading.listed.as_mut().unwrap()[0].audio_input = true;
    assert!(hears(Some(&reading), "gpt-6.3-astra"));
    assert!(!hears(Some(&reading), "another-model"));
    assert!(!hears(None, "gpt-6.3-astra"));
}

/// What the picker says of a model and what delivery does with a recording for
/// it are one answer: a harness that passes sound on, and a CLI that lists the
/// model with audio input.
#[test]
fn the_offer_marks_exactly_the_models_that_listen() {
    for (provider, audio_input, expected) in [
        (AgentProvider::CodexAppServer, true, true),
        (AgentProvider::CodexAppServer, false, false),
        // The same CLI and model, driven through a terminal that takes text.
        (AgentProvider::Codex, true, false),
    ] {
        let cli = ListedCli::leaked();
        let mut reading = codex_listing("gpt-6.3-astra");
        reading.listed.as_mut().unwrap()[0].audio_input = audio_input;
        cli.set(reading);
        let readings = inline_standing_in(HandClock::leaked(), cli);
        readings.warm();
        let offer = model_offer_from(&readings, provider);
        assert_eq!(offer.models[0].id, "gpt-6.3-astra");
        assert_eq!(offer.models[0].audio_input, expected, "{provider:?}");
        let chosen = choice(provider, Some("gpt-6.3-astra"));
        assert_eq!(listens(&readings, &chosen), expected, "{provider:?}");
        assert_eq!(listens_when_asked_again(&readings, &chosen), expected);
        assert!(!listens(&readings, &choice(provider, None)));
        let wire = serde_json::to_value(&offer.models[0]).unwrap();
        assert_eq!(wire.get("audio_input").is_some(), expected);
    }
}

/// A CLI updated since it was last asked is asked again before a recording is
/// turned away on its old answer.
#[test]
fn an_old_answer_is_checked_before_a_model_is_said_not_to_listen() {
    let cli = ListedCli::leaked();
    let clock = HandClock::leaked();
    cli.set(codex_listing("gpt-6.3-astra"));
    let readings = inline_standing_in(clock, cli);
    let chosen = choice(AgentProvider::CodexAppServer, Some("gpt-6.3-astra"));
    assert!(!listens_when_asked_again(&readings, &chosen));
    let mut updated = codex_listing("gpt-6.3-astra");
    updated.listed.as_mut().unwrap()[0].audio_input = true;
    cli.set(updated);
    clock.advance(REFUSAL_FRESHNESS);
    assert!(!listens(&readings, &chosen));
    assert!(listens_when_asked_again(&readings, &chosen));
}

/// How many CLIs the harnesses run between them: two carriers share one.
fn installed_clis() -> usize {
    AgentProvider::ALL
        .iter()
        .map(|provider| harness_for(*provider).binary())
        .collect::<std::collections::HashSet<_>>()
        .len()
}

type Jobs = std::sync::mpsc::Receiver<Box<dyn FnOnce() + Send>>;

/// Readings whose background work waits for the test to run it.
fn queued(clock: &'static HandClock, cli: &'static dyn CliProbe) -> (Arc<Readings>, Jobs) {
    let (schedule, jobs) = std::sync::mpsc::channel();
    let mut readings = Readings::with(
        Some(Arc::new(move |job| schedule.send(job).unwrap())),
        Arc::new(move || clock.now()),
        READING_TTL,
    );
    Arc::get_mut(&mut readings).expect("just made").stand_in = Some(cli);
    (readings, jobs)
}

#[test]
fn reading_the_catalog_asks_again_once_an_answer_is_a_minute_old() {
    let cli = ListedCli::leaked();
    let clock = HandClock::leaked();
    let readings = inline_standing_in(clock, cli);
    let every = installed_clis();
    readings.warm();
    assert_eq!(cli.asked(), every);

    clock.advance(CATALOG_FRESHNESS - Duration::from_secs(1));
    readings.catalog_was_read();
    assert_eq!(cli.asked(), every, "a minute has not passed");

    clock.advance(Duration::from_secs(1));
    readings.catalog_was_read();
    assert_eq!(cli.asked(), 2 * every, "each CLI is asked once");
    readings.catalog_was_read();
    assert_eq!(cli.asked(), 2 * every, "and not again at once");
}

#[test]
fn concurrent_catalog_reads_share_one_ask_and_never_do_it_themselves() {
    let cli = ListedCli::leaked();
    let clock = HandClock::leaked();
    let (readings, jobs) = queued(clock, cli);

    readings.catalog_was_read();
    readings.catalog_was_read();
    let check = jobs.try_recv().expect("the check is scheduled");
    assert!(jobs.try_recv().is_err(), "both reads share one check");

    check();
    readings.catalog_was_read();
    jobs.iter().take(installed_clis()).for_each(|ask| ask());
    // The read that came while the CLIs were being asked checked again, and
    // found every answer new.
    while let Ok(job) = jobs.try_recv() {
        job();
    }
    assert_eq!(cli.asked(), installed_clis());
}

#[test]
fn a_catalog_read_does_not_wait_for_probe_state() {
    let (readings, jobs) = queued(HandClock::leaked(), ListedCli::leaked());
    let guard = readings.entries.lock().unwrap();
    let (sent, received) = std::sync::mpsc::channel();
    let reading = Arc::clone(&readings);
    let reader = std::thread::spawn(move || {
        reading.catalog_was_read();
        sent.send(()).unwrap();
    });
    let answered = received.recv_timeout(Duration::from_secs(1));
    drop(guard);
    reader.join().unwrap();
    answered.expect("the read waited for probe state");
    assert!(jobs.try_recv().is_ok());
}

#[test]
fn a_dropped_catalog_check_lets_the_next_read_try_again() {
    let cli = ListedCli::leaked();
    let (readings, jobs) = queued(HandClock::leaked(), cli);

    readings.catalog_was_read();
    drop(jobs.try_recv().unwrap());
    readings.catalog_was_read();

    assert!(jobs.try_recv().is_ok());
    assert_eq!(cli.asked(), 0);
}

#[test]
fn following_a_change_with_a_read_does_not_ask_in_a_loop() {
    let cli = ListedCli::leaked();
    let clock = HandClock::leaked();
    let readings = inline_standing_in(clock, cli);
    readings.warm();
    let changes = readings.changes();
    let before = *changes.borrow();

    cli.set(codex_listing("gpt-next"));
    clock.advance(CATALOG_FRESHNESS);
    readings.catalog_was_read();
    let after = *changes.borrow();
    assert!(after > before, "a changed catalog is news");

    // Every client answers `models.changed` by reading the catalog, and this
    // CLI has something new to say each time it is asked.
    for model in ["gpt-a", "gpt-b", "gpt-c"] {
        cli.set(codex_listing(model));
        readings.catalog_was_read();
    }
    assert_eq!(cli.asked(), 2 * installed_clis());
    assert_eq!(*changes.borrow(), after);
}

#[test]
fn a_catalog_read_whose_ask_fails_keeps_the_models_quietly() {
    let cli = ListedCli::leaked();
    let clock = HandClock::leaked();
    let readings = inline_standing_in(clock, cli);
    readings.warm();
    let before = *readings.changes().borrow();
    let held = readings.catalog_snapshot();

    cli.set(CliReading::default());
    clock.advance(CATALOG_FRESHNESS);
    readings.catalog_was_read();

    assert_eq!(cli.asked(), 2 * installed_clis());
    assert_eq!(*readings.changes().borrow(), before);
    let models = |rows: &[crate::models::ProviderCatalog]| {
        rows.iter()
            .map(|row| serde_json::to_value(&row.models).unwrap())
            .collect::<Vec<_>>()
    };
    assert_eq!(models(&readings.catalog_snapshot()), models(&held));
}

#[test]
fn a_catalog_read_asks_nothing_of_readings_that_never_ask() {
    let readings = Readings::inert();
    readings.catalog_was_read();
    assert!(readings.entries.lock().unwrap().is_empty());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn static_catalog_never_executes_a_pi_wrapper() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("pi");
    std::fs::write(&script, "#!/bin/sh\ntouch \"$0.ran\"\necho 1.10.0\n").unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
    let reading = harness_for(AgentProvider::Pi)
        .cli_probe()
        .read(script.to_str().unwrap());
    assert_eq!(reading, CliReading::default());
    assert!(!script.with_extension("ran").exists());
}
