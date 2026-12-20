//! One runner step at a time with a fake script and fake agents: claim,
//! open, run, settle, then admission.

use std::cell::RefCell;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;

use crate::store::webhook_hooks::{NewWebhookHook, WebhookHookState};
use crate::store::webhook_inbox::post_retry_delay_ms;
use crate::store::webhook_inbox::{
    PendingWebhookMessage, SealedWebhookCall, WebhookBinding, WebhookCallId, WebhookCallState,
    WebhookFailureCode, WebhookTarget,
};
use crate::store::Store;
use crate::webhook_crypto::{test_seal, EnvelopeHeader, Publication, RecipientKeyStore};
use crate::webhook_handler::{HandlerFailure, ScriptRevision, WebhookRequest};
use crate::webhook_inbox::{EnqueueError, WebhookMessageSink};
use crate::webhook_runner::runner::Waypoint;
use crate::webhook_runner::{
    AgentRoster, CallHandler, Ran, RunError, RunnerParts, StopSignal, WebhookRunner,
};
use crate::webhook_socket::protocol::{Hook, HookList};
use crate::webhook_socket::RevocationGate;

const DEVICE: &str = "6f1c1a52-8c1e-4d4f-9a53-2f0f7e9b8c01";
const EPOCH: u64 = 4;
const RECEIVED_AT: u64 = 1_765_000_000_000;

fn revision() -> String {
    format!("sha256:{}", "ab".repeat(32))
}

/// The agents, recording what reached them.
#[derive(Default)]
struct Agents {
    refusal: Option<WebhookFailureCode>,
    posted: Vec<PendingWebhookMessage>,
    /// Signalled after each post, as a daemon stop landing mid-batch.
    stop_after_post: Option<StopSignal>,
    /// The post lands but its reply is lost.
    lose_replies: bool,
    /// Every operation id whose receipt was looked up.
    lookups: RefCell<Vec<String>>,
}

impl AgentRoster for Agents {
    fn webhook_target_refusal(&self, _: &str, _: &WebhookTarget) -> Option<WebhookFailureCode> {
        self.refusal
    }
}

impl WebhookMessageSink for Agents {
    fn already_enqueued(&self, operation_id: &str) -> Result<bool, String> {
        self.lookups.borrow_mut().push(operation_id.to_owned());
        Ok(self.posted.iter().any(|m| m.operation_id == operation_id))
    }

    fn enqueue(&mut self, message: &PendingWebhookMessage) -> Result<(), EnqueueError> {
        self.posted.push(message.clone());
        if let Some(stop) = &self.stop_after_post {
            stop.stop();
        }
        if self.lose_replies {
            return Err(EnqueueError::Retry("reply lost".into()));
        }
        Ok(())
    }
}

type During = Box<dyn FnOnce() + Send>;

/// A script that answers `answer`, after running `during` once.
struct FakeScript {
    answer: Result<String, HandlerFailure>,
    runs: Mutex<Vec<(ScriptRevision, WebhookRequest)>>,
    during: Mutex<Option<During>>,
}

impl CallHandler for FakeScript {
    fn run(
        &self,
        revision: &ScriptRevision,
        request: &WebhookRequest,
    ) -> Result<String, HandlerFailure> {
        self.runs.lock().unwrap().push((*revision, request.clone()));
        if let Some(during) = self.during.lock().unwrap().take() {
            during();
        }
        self.answer.clone()
    }

    fn lease_ms(&self) -> u64 {
        60_000
    }
}

struct Fixture {
    keys: RecipientKeyStore,
    dir: tempfile::TempDir,
    store: Store,
    gate: RevocationGate,
    script: Arc<FakeScript>,
    agents: Arc<Mutex<Agents>>,
    public: Vec<u8>,
    clock: Arc<AtomicU64>,
    runner: WebhookRunner<Mutex<Agents>>,
}

fn fixture(answer: Result<String, HandlerFailure>) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let keys = RecipientKeyStore::new(dir.path().join("keys.json"), DEVICE);
    let Publication::Pending(key) = keys.begin_publication(EPOCH, 1_000).unwrap() else {
        panic!("a new keyring publishes a key");
    };
    keys.confirm_publication(key.key_version, 1_000).unwrap();
    let public = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(&key.public_key_b64url)
        .unwrap();
    store
        .webhook_hook_reserve(&NewWebhookHook {
            registration_key: "reg-1".into(),
            device_id: DEVICE.into(),
            device_epoch: EPOCH,
            project_id: "proj-1".into(),
            target: WebhookTarget {
                entity_id: "run-1".into(),
                agent_id: "agent-1".into(),
            },
            handler_revision: revision(),
            label: "CI".into(),
            reserved_at_ms: 1_000,
        })
        .unwrap();
    store.webhook_hook_activate("reg-1", "hk_1", 2_000).unwrap();
    let gate = RevocationGate::new();
    welcome(&gate, EPOCH);
    let script = Arc::new(FakeScript {
        answer,
        runs: Mutex::default(),
        during: Mutex::default(),
    });
    let agents = Arc::new(Mutex::new(Agents::default()));
    let clock = Arc::new(AtomicU64::new(RECEIVED_AT + 1_000));
    let ticks = clock.clone();
    let runner = WebhookRunner::new(RunnerParts {
        store: store.clone(),
        keys: keys.clone(),
        gate: gate.clone(),
        handler: script.clone(),
        agents: agents.clone(),
        clock: Arc::new(move || ticks.load(Ordering::SeqCst)),
    });
    Fixture {
        keys,
        dir,
        store,
        gate,
        script,
        agents,
        public,
        clock,
        runner,
    }
}

fn welcome(gate: &RevocationGate, epoch: u64) {
    gate.update(
        DEVICE,
        &HookList {
            device_epoch: epoch,
            hooks: vec![Hook {
                hook_id: "hk_1".into(),
                project_id: "proj-1".into(),
                target_agent_id: "agent-1".into(),
                handler_revision: revision(),
            }],
        },
    );
}

impl Fixture {
    /// Store a call as the socket would, sealed to `public`.
    fn accept_sealed_to(&self, public: &[u8], delivery: &str) {
        self.accept_for_hook("hk_1", public, delivery);
    }

    /// Store a call for `hook` as the socket would, sealed to `public`.
    fn accept_for_hook(&self, hook: &str, public: &[u8], delivery: &str) {
        let header = EnvelopeHeader {
            device_id: DEVICE.into(),
            hook_id: hook.into(),
            delivery_id: delivery.into(),
            handler_revision: revision(),
            device_epoch: EPOCH,
            key_version: 1,
            received_at_ms: RECEIVED_AT,
        };
        let plaintext =
            test_seal::plaintext(&[("x-hub-signature-256", "sha256=00")], b"{\"ok\":true}");
        self.store
            .webhook_accept(&SealedWebhookCall {
                id: WebhookCallId {
                    device_id: DEVICE.into(),
                    device_epoch: EPOCH,
                    delivery_id: delivery.into(),
                },
                binding: WebhookBinding {
                    hook_id: hook.into(),
                    handler_revision: revision(),
                    key_version: 1,
                    target: WebhookTarget {
                        entity_id: "proj-1".into(),
                        agent_id: "agent-1".into(),
                    },
                },
                received_at_ms: RECEIVED_AT,
                sealed: test_seal::seal(public, &header, &plaintext),
            })
            .unwrap();
    }

    fn accept(&self) {
        let public = self.public.clone();
        self.accept_sealed_to(&public, "d1");
    }

    fn script_runs(&self) -> usize {
        self.script.runs.lock().unwrap().len()
    }

    fn posted(&self) -> Vec<PendingWebhookMessage> {
        self.agents.lock().unwrap().posted.clone()
    }

    fn outcome(&self) -> (WebhookCallState, Option<WebhookFailureCode>) {
        let outcome = self
            .store
            .webhook_unreported_outcomes(10)
            .unwrap()
            .remove(0);
        (outcome.state, outcome.failure_code)
    }

    fn pending_calls(&self) -> i64 {
        self.store
            .writer_for_test()
            .query_row(
                "SELECT COUNT(*) FROM webhook_inbox WHERE state='pending'",
                [],
                |row| row.get(0),
            )
            .unwrap()
    }
}

#[test]
fn a_call_runs_its_script_with_the_trusted_receipt_time_and_posts_to_the_run() {
    let fx = fixture(Ok("deploy finished".into()));
    fx.accept();
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    let runs = fx.script.runs.lock().unwrap().clone();
    let [(ran, request)] = runs.as_slice() else {
        panic!("one run: {}", runs.len());
    };
    assert_eq!(ran.to_string(), revision());
    assert_eq!(request.body(), b"{\"ok\":true}");
    assert_eq!(
        request.received_at().as_millisecond(),
        i64::try_from(RECEIVED_AT).unwrap()
    );
    assert_eq!(fx.runner.drain(8).unwrap().delivered, 1);
    let posted = fx.posted();
    assert_eq!(posted.len(), 1);
    assert_eq!(posted[0].binding.target.entity_id, "run-1");
    assert!(posted[0].agent_input.contains("deploy finished"));
    assert_eq!(fx.outcome().0, WebhookCallState::Delivered);
}

#[test]
fn nothing_to_claim_is_idle() {
    let fx = fixture(Ok("x".into()));
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Idle);
}

#[test]
fn a_call_that_cannot_be_opened_is_refused_before_any_script() {
    let fx = fixture(Ok("x".into()));
    let other = RecipientKeyStore::new(fx.dir.path().join("other.json"), DEVICE);
    let Publication::Pending(key) = other.begin_publication(EPOCH, 1_000).unwrap() else {
        panic!("a key");
    };
    let wrong = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(&key.public_key_b64url)
        .unwrap();
    fx.accept_sealed_to(&wrong, "d1");
    assert_eq!(
        fx.runner.run_one().unwrap(),
        Ran::Refused(WebhookFailureCode::DecryptFailed)
    );
    assert_eq!(fx.script_runs(), 0);
    assert_eq!(
        fx.outcome(),
        (
            WebhookCallState::Refused,
            Some(WebhookFailureCode::DecryptFailed)
        )
    );
}

#[test]
fn script_failures_settle_under_their_own_code_and_post_nothing() {
    for (failure, code) in [
        (
            HandlerFailure::TimedOut,
            WebhookFailureCode::HandlerTimedOut,
        ),
        (
            HandlerFailure::RunnerUnsupported,
            WebhookFailureCode::HandlerRunnerUnsupported,
        ),
        (
            HandlerFailure::OutputEmpty,
            WebhookFailureCode::HandlerOutputEmpty,
        ),
    ] {
        let fx = fixture(Err(failure));
        fx.accept();
        assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Err(code)));
        assert_eq!(fx.runner.drain(8).unwrap().delivered, 0);
        assert!(fx.posted().is_empty());
        assert_eq!(
            fx.outcome(),
            (WebhookCallState::ScriptFailed, Some(code)),
            "{failure:?}"
        );
    }
}

#[test]
fn an_unreadable_keyring_hands_the_claim_back_uncharged() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    std::fs::write(fx.dir.path().join("keys.json"), b"not json").unwrap();
    assert!(matches!(fx.runner.run_one(), Err(RunError::Keys(_))));
    assert_eq!(fx.script_runs(), 0);
    let claimed = fx.store.webhook_claim_next(0, 1).unwrap().unwrap();
    assert_eq!(claimed.attempt, 1, "the failed open charged no attempt");
}

#[test]
fn without_a_current_hook_list_nothing_runs_and_nothing_is_charged() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    fx.gate.invalidate();
    assert!(matches!(fx.runner.run_one(), Err(RunError::Claim(_))));
    assert_eq!(fx.script_runs(), 0);
    assert_eq!(fx.pending_calls(), 1);
}

#[test]
fn a_stalled_connection_stops_the_next_script_from_starting() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    fx.accept_sealed_to(&fx.public.clone(), "d2");
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    // The socket's silence limit ends the session and empties the gate.
    fx.gate.invalidate();
    assert!(matches!(fx.runner.run_one(), Err(RunError::Claim(_))));
    assert_eq!(fx.script_runs(), 1);
    assert_eq!(fx.pending_calls(), 1);
}

#[test]
fn a_hook_revoked_before_the_claim_never_runs() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    fx.store
        .webhook_hook_set_state("hk_1", WebhookHookState::Revoked)
        .unwrap();
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Idle);
    assert_eq!(fx.script_runs(), 0);
    assert_eq!(
        fx.outcome(),
        (
            WebhookCallState::Refused,
            Some(WebhookFailureCode::HookRevoked)
        )
    );
}

#[test]
fn a_closed_run_at_claim_never_runs() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    fx.agents.lock().unwrap().refusal = Some(WebhookFailureCode::TargetClosed);
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Idle);
    assert_eq!(fx.script_runs(), 0);
    assert_eq!(fx.outcome().1, Some(WebhookFailureCode::TargetClosed));
}

#[test]
fn a_hook_revoked_while_its_script_runs_is_never_posted() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    let store = fx.store.clone();
    *fx.script.during.lock().unwrap() = Some(Box::new(move || {
        store
            .webhook_hook_set_state("hk_1", WebhookHookState::Revoked)
            .unwrap();
    }));
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    assert_eq!(fx.runner.drain(8).unwrap().refused, 1);
    assert!(fx.posted().is_empty());
    assert_eq!(fx.outcome().1, Some(WebhookFailureCode::HookRevoked));
}

#[test]
fn a_re_pairing_after_the_script_is_never_posted() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    // The device re-paired: the next welcome is for a new epoch.
    welcome(&fx.gate, EPOCH + 1);
    assert_eq!(fx.runner.drain(8).unwrap().refused, 1);
    assert!(fx.posted().is_empty());
    assert_eq!(fx.outcome().1, Some(WebhookFailureCode::HookRevoked));
}

#[test]
fn a_re_pairing_before_the_claim_never_runs() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    welcome(&fx.gate, EPOCH + 1);
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Idle);
    assert_eq!(fx.script_runs(), 0);
    assert_eq!(fx.outcome().1, Some(WebhookFailureCode::HookRevoked));
}

#[test]
fn an_expired_lease_comes_back_without_a_browser() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    let claimed = fx
        .store
        .webhook_claim_next(fx.clock.load(Ordering::SeqCst), 60_000)
        .unwrap()
        .unwrap();
    assert_eq!(fx.runner.maintain().unwrap(), 0, "the lease is live");
    fx.clock.fetch_add(60_001, Ordering::SeqCst);
    assert_eq!(fx.runner.maintain().unwrap(), 1);
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    assert!(claimed.attempt < 2);
}

/// Wait up to five seconds for `ready`.
fn eventually(ready: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !ready() {
        assert!(Instant::now() < deadline, "timed out");
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Run `step` on another thread while this one holds the app lock. Once
/// `waiting` shows the worker is past its entry check and waiting on the
/// lock, stop is signalled, then the lock released.
fn stop_while_waiting_for_the_app_lock<T: Send + 'static>(
    fx: Fixture,
    waiting: impl FnOnce(&Fixture),
    step: impl FnOnce(&WebhookRunner<Mutex<Agents>>) -> T + Send + 'static,
) -> (Fixture, T) {
    let fx = Arc::new(fx);
    let held = fx.agents.lock().unwrap();
    let worker = {
        let fx = fx.clone();
        std::thread::spawn(move || step(&fx.runner))
    };
    waiting(&fx);
    fx.runner.stop_signal().stop();
    drop(held);
    let answer = worker.join().unwrap();
    let Ok(fx) = Arc::try_unwrap(fx) else {
        panic!("the worker has finished");
    };
    (fx, answer)
}

fn running_calls(fx: &Fixture) -> i64 {
    fx.store
        .writer_for_test()
        .query_row(
            "SELECT COUNT(*) FROM webhook_inbox WHERE state='running'",
            [],
            |row| row.get(0),
        )
        .unwrap()
}

fn assert_uncharged_and_pending(fx: &Fixture) {
    assert_eq!(fx.pending_calls(), 1);
    let claimed = fx.store.webhook_claim_next(0, 1).unwrap().unwrap();
    assert_eq!(claimed.attempt, 1, "the handed-back claim charged nothing");
}

#[test]
fn a_stopped_runner_claims_nothing() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    fx.runner.stop_signal().stop();
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Stopped);
    assert_eq!(fx.script_runs(), 0);
    assert_eq!(fx.pending_calls(), 1);
}

#[test]
fn a_claim_waiting_on_the_app_lock_at_stop_starts_no_script() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    // The claim holds the row while its roster check waits on the lock.
    let (fx, ran) = stop_while_waiting_for_the_app_lock(
        fx,
        |fx| eventually(|| running_calls(fx) == 1),
        |runner| runner.run_one().unwrap(),
    );
    assert_eq!(ran, Ran::Stopped);
    assert_eq!(fx.script_runs(), 0);
    assert_uncharged_and_pending(&fx);
}

#[test]
fn a_stop_while_the_keyring_is_read_starts_no_script() {
    let mut fx = fixture(Ok("x".into()));
    fx.accept();
    let stop = fx.runner.stop_signal();
    fx.runner = fx.runner.with_probe(move |at| {
        if at == Waypoint::Prepare {
            stop.stop();
        }
    });
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Stopped);
    assert_eq!(fx.script_runs(), 0);
    assert_uncharged_and_pending(&fx);
}

#[test]
fn a_drain_waiting_on_the_app_lock_at_stop_posts_nothing() {
    let mut fx = fixture(Ok("x".into()));
    fx.accept();
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    let (reached, waypoints) = mpsc::channel();
    let reached = Mutex::new(reached);
    fx.runner = fx
        .runner
        .with_probe(move |at| reached.lock().unwrap().send(at).unwrap());
    let (fx, report) = stop_while_waiting_for_the_app_lock(
        fx,
        |_| {
            let at = waypoints.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(at, Waypoint::AppLock);
        },
        |runner| runner.drain(8).unwrap(),
    );
    assert_eq!(report.delivered, 0);
    assert!(fx.posted().is_empty());
    assert_eq!(
        fx.store
            .webhook_pending_messages(RECEIVED_AT * 2, 5)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn an_empty_inbox_drains_without_waiting_for_the_app_lock() {
    let fx = Arc::new(fixture(Ok("x".into())));
    let held = fx.agents.lock().unwrap();
    let (finished, report) = mpsc::channel();
    let worker = {
        let fx = fx.clone();
        std::thread::spawn(move || finished.send(fx.runner.drain(8).unwrap()).unwrap())
    };
    let report = report.recv_timeout(Duration::from_secs(5));
    drop(held);
    worker.join().unwrap();
    assert_eq!(
        report.expect("a drain with nothing queued never waits for the app lock"),
        crate::webhook_inbox::DrainReport::default()
    );
}

#[test]
fn a_stop_mid_batch_admits_nothing_further() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    fx.accept_sealed_to(&fx.public.clone(), "d2");
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    fx.agents.lock().unwrap().stop_after_post = Some(fx.runner.stop_signal());
    assert_eq!(fx.runner.drain(8).unwrap().delivered, 1);
    assert_eq!(fx.posted().len(), 1);
    assert_eq!(
        fx.store
            .webhook_pending_messages(RECEIVED_AT * 2, 5)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn a_post_whose_reply_was_lost_is_reconciled_after_restart_never_reposted() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    fx.agents.lock().unwrap().lose_replies = true;
    let lost = fx.runner.drain(8).unwrap();
    assert_eq!((lost.delivered, lost.retry), (0, 1));
    let [original] = fx.posted().try_into().unwrap();

    // The next process, past the retry backoff, with the same agents.
    let agents = Arc::new(Mutex::new(Agents {
        posted: fx.posted(),
        ..Agents::default()
    }));
    let after_backoff = fx.clock.load(Ordering::SeqCst) + post_retry_delay_ms(1);
    let restarted = WebhookRunner::new(RunnerParts {
        store: fx.store.clone(),
        keys: fx.keys.clone(),
        gate: fx.gate.clone(),
        handler: fx.script.clone(),
        agents: agents.clone(),
        clock: Arc::new(move || after_backoff),
    });
    restarted.recover_after_restart().unwrap();
    assert_eq!(restarted.drain(8).unwrap().delivered, 1);
    let agents = agents.lock().unwrap();
    assert_eq!(
        agents.lookups.borrow().as_slice(),
        std::slice::from_ref(&original.operation_id)
    );
    assert_eq!(agents.posted, [original], "never posted twice");
    assert_eq!(fx.script_runs(), 1, "the script never reran");
}

/// Land `change` on the gate after the claim, while the keyring is read.
fn after_the_claim(fx: &mut Fixture, change: impl Fn(&RevocationGate) + Send + Sync + 'static) {
    let gate = fx.gate.clone();
    let runner = std::mem::replace(&mut fx.runner, fixture(Ok(String::new())).runner);
    fx.runner = runner.with_probe(move |at| {
        if at == Waypoint::Prepare {
            change(&gate);
        }
    });
}

#[test]
fn a_connection_lost_after_the_claim_hands_it_back_before_the_script() {
    let mut fx = fixture(Ok("x".into()));
    fx.accept();
    after_the_claim(&mut fx, RevocationGate::invalidate);
    assert!(matches!(fx.runner.run_one(), Err(RunError::Claim(_))));
    assert_eq!(fx.script_runs(), 0);
    assert_uncharged_and_pending(&fx);
}

#[test]
fn a_hook_revoked_by_a_new_welcome_after_the_claim_is_refused_before_the_script() {
    let mut fx = fixture(Ok("x".into()));
    fx.accept();
    after_the_claim(&mut fx, |gate| {
        gate.update(
            DEVICE,
            &HookList {
                device_epoch: EPOCH,
                hooks: vec![],
            },
        );
    });
    assert_eq!(
        fx.runner.run_one().unwrap(),
        Ran::Refused(WebhookFailureCode::HookRevoked)
    );
    assert_eq!(fx.script_runs(), 0);
    assert_eq!(fx.runner.drain(8).unwrap(), Default::default());
    assert!(fx.posted().is_empty());
    assert_eq!(
        fx.outcome(),
        (
            WebhookCallState::Refused,
            Some(WebhookFailureCode::HookRevoked)
        )
    );
}

#[test]
fn a_re_pairing_after_the_claim_is_refused_before_the_script() {
    let mut fx = fixture(Ok("x".into()));
    fx.accept();
    after_the_claim(&mut fx, |gate| welcome(gate, EPOCH + 1));
    assert_eq!(
        fx.runner.run_one().unwrap(),
        Ran::Refused(WebhookFailureCode::HookRevoked)
    );
    assert_eq!(fx.script_runs(), 0);
    assert!(fx.posted().is_empty());
    assert_eq!(fx.outcome().1, Some(WebhookFailureCode::HookRevoked));
}

#[test]
fn a_hook_revoked_locally_after_the_claim_is_refused_before_the_script() {
    let mut fx = fixture(Ok("x".into()));
    fx.accept();
    let store = fx.store.clone();
    let runner = std::mem::replace(&mut fx.runner, fixture(Ok(String::new())).runner);
    fx.runner = runner.with_probe(move |at| {
        if at == Waypoint::Prepare {
            store
                .webhook_hook_set_state("hk_1", WebhookHookState::Revoked)
                .unwrap();
        }
    });
    assert_eq!(
        fx.runner.run_one().unwrap(),
        Ran::Refused(WebhookFailureCode::HookRevoked)
    );
    assert_eq!(fx.script_runs(), 0);
    assert!(fx.posted().is_empty());
}

#[test]
fn a_tick_runs_a_stored_call_through_to_its_post() {
    let fx = fixture(Ok("deploy finished".into()));
    fx.accept();
    assert!(fx.runner.tick(true), "work was done");
    assert_eq!(fx.posted().len(), 1);
    assert_eq!(fx.outcome().0, WebhookCallState::Delivered);
    assert!(!fx.runner.tick(false), "nothing left");
}

#[test]
fn a_live_lease_survives_a_socket_reconnect_and_returns_only_when_it_expires() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    fx.store
        .webhook_claim_next(fx.clock.load(Ordering::SeqCst), 60_000)
        .unwrap()
        .unwrap();
    // The socket's connection ends and a fresh welcome arrives.
    fx.gate.invalidate();
    welcome(&fx.gate, EPOCH);
    assert!(!fx.runner.tick(false));
    assert_eq!(running_calls(&fx), 1, "the reconnect left the lease alone");
    assert_eq!(fx.script_runs(), 0);
    fx.clock.fetch_add(60_001, Ordering::SeqCst);
    assert!(fx.runner.tick(false));
    assert_eq!(fx.script_runs(), 1);
    assert_eq!(fx.posted().len(), 1);
}

#[test]
fn a_tick_without_a_hook_list_runs_and_charges_nothing() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    fx.gate.invalidate();
    assert!(!fx.runner.tick(true));
    assert_eq!(fx.script_runs(), 0);
    assert_uncharged_and_pending(&fx);
}

/// A second hook, `hk_2`, on the same run, in force on both the socket's
/// list and the registry.
fn add_hook_b(fx: &Fixture) {
    fx.store
        .webhook_hook_reserve(&NewWebhookHook {
            registration_key: "reg-2".into(),
            device_id: DEVICE.into(),
            device_epoch: EPOCH,
            project_id: "proj-1".into(),
            target: WebhookTarget {
                entity_id: "run-1".into(),
                agent_id: "agent-1".into(),
            },
            handler_revision: revision(),
            label: "CD".into(),
            reserved_at_ms: 1_000,
        })
        .unwrap();
    fx.store
        .webhook_hook_activate("reg-2", "hk_2", 2_000)
        .unwrap();
    let hook = |id: &str| Hook {
        hook_id: id.into(),
        project_id: "proj-1".into(),
        target_agent_id: "agent-1".into(),
        handler_revision: revision(),
    };
    fx.gate.update(
        DEVICE,
        &HookList {
            device_epoch: EPOCH,
            hooks: vec![hook("hk_1"), hook("hk_2")],
        },
    );
}

/// Calls `a` for `hk_1`, then `b` for `hk_2`, in that order.
fn a_then_b(answer: &str) -> Fixture {
    let fx = fixture(Ok(answer.into()));
    add_hook_b(&fx);
    let public = fx.public.clone();
    fx.accept_for_hook("hk_1", &public, "a");
    fx.accept_for_hook("hk_2", &public, "b");
    fx
}

/// Leave `hk_1`'s row holding a value this version cannot read.
fn damage_hook_a(fx: &Fixture) {
    fx.store
        .writer_for_test()
        .execute(
            "UPDATE webhook_hooks SET state='mystery' WHERE hook_id='hk_1'",
            [],
        )
        .unwrap();
}

fn call_state(fx: &Fixture, delivery: &str) -> String {
    fx.store
        .writer_for_test()
        .query_row(
            "SELECT state FROM webhook_inbox WHERE delivery_id=?1",
            [delivery],
            |row| row.get(0),
        )
        .unwrap()
}

fn ran_deliveries(fx: &Fixture) -> Vec<String> {
    let runs = fx.script.runs.lock().unwrap();
    runs.iter()
        .map(|(_, request)| request.delivery_id().as_str().to_owned())
        .collect()
}

#[test]
fn a_damaged_hook_row_at_claim_refuses_its_call_and_the_next_hook_runs() {
    let fx = a_then_b("deployed");
    damage_hook_a(&fx);
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    assert_eq!(ran_deliveries(&fx), ["b"], "only B's script ran");
    assert_eq!(call_state(&fx, "a"), "refused");
    assert_eq!(fx.runner.drain(1).unwrap().delivered, 1);
    let posted = fx.posted();
    assert_eq!(posted.len(), 1);
    assert_eq!(posted[0].id.delivery_id, "b");
    let outcomes = fx.store.webhook_unreported_outcomes(10).unwrap();
    let a = outcomes
        .iter()
        .find(|o| o.id.delivery_id == "a")
        .expect("A has an outcome");
    assert_eq!(
        (a.state, a.failure_code),
        (
            WebhookCallState::Refused,
            Some(WebhookFailureCode::HookRevoked)
        )
    );
    assert_eq!(hook_a_state(&fx), "mystery", "the row is left as it was");
}

fn hook_a_state(fx: &Fixture) -> String {
    fx.store
        .writer_for_test()
        .query_row(
            "SELECT state FROM webhook_hooks WHERE hook_id='hk_1'",
            [],
            |row| row.get(0),
        )
        .unwrap()
}

#[test]
fn a_damaged_hook_row_at_admission_refuses_its_message_and_the_next_is_posted() {
    let fx = a_then_b("deployed");
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    damage_hook_a(&fx);
    let first = fx.runner.drain(1).unwrap();
    assert_eq!((first.refused, first.delivered), (1, 0));
    assert!(fx.posted().is_empty(), "A was never posted");
    let second = fx.runner.drain(1).unwrap();
    assert_eq!(second.delivered, 1);
    let posted = fx.posted();
    assert_eq!(posted.len(), 1);
    assert_eq!(posted[0].id.delivery_id, "b");
    assert_eq!(call_state(&fx, "a"), "refused");
    assert_eq!(call_state(&fx, "b"), "delivered");
    assert_eq!(hook_a_state(&fx), "mystery");
}

fn drop_the_hook_table(fx: &Fixture) {
    fx.store
        .writer_for_test()
        .execute("DROP TABLE webhook_hooks", [])
        .unwrap();
}

#[test]
fn a_registry_outage_at_claim_keeps_the_call_pending_and_uncharged() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    drop_the_hook_table(&fx);
    assert!(matches!(fx.runner.run_one(), Err(RunError::Claim(_))));
    assert_eq!(fx.script_runs(), 0);
    assert_uncharged_and_pending(&fx);
}

#[test]
fn a_registry_outage_at_admission_posts_nothing_and_keeps_it_queued() {
    let fx = fixture(Ok("x".into()));
    fx.accept();
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Settled(Ok(())));
    drop_the_hook_table(&fx);
    let _ = fx.runner.drain(1);
    assert!(fx.posted().is_empty());
    assert_eq!(call_state(&fx, "d1"), "delivering");
}

/// Hold the store's writer from another thread as the recheck starts, so
/// its registry read waits; `during` lands while it waits, then the writer
/// is released. Returns the helper thread to join.
fn while_the_recheck_waits_on_the_writer(
    fx: &mut Fixture,
    during: impl Fn(&RevocationGate, &StopSignal) + Send + Sync + 'static,
) -> Arc<Mutex<Option<std::thread::JoinHandle<()>>>> {
    let store = fx.store.clone();
    let gate = fx.gate.clone();
    let stop = fx.runner.stop_signal();
    let helper = Arc::new(Mutex::new(None));
    let slot = helper.clone();
    let during = Arc::new(during);
    let runner = std::mem::replace(&mut fx.runner, fixture(Ok(String::new())).runner);
    fx.runner = runner.with_probe(move |at| {
        if at != Waypoint::Recheck {
            return;
        }
        let (held, holding) = mpsc::channel();
        let (store, gate, stop, during) =
            (store.clone(), gate.clone(), stop.clone(), during.clone());
        *slot.lock().unwrap() = Some(std::thread::spawn(move || {
            let guard = store.writer_for_test();
            held.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(300));
            during(&gate, &stop);
            drop(guard);
        }));
        holding.recv().unwrap();
    });
    helper
}

fn join(helper: &Mutex<Option<std::thread::JoinHandle<()>>>) {
    helper
        .lock()
        .unwrap()
        .take()
        .expect("the recheck was reached")
        .join()
        .unwrap();
}

#[test]
fn a_stop_while_the_recheck_waits_on_the_writer_starts_no_script() {
    let mut fx = fixture(Ok("x".into()));
    fx.accept();
    let helper = while_the_recheck_waits_on_the_writer(&mut fx, |_, stop| stop.stop());
    assert_eq!(fx.runner.run_one().unwrap(), Ran::Stopped);
    join(&helper);
    assert_eq!(fx.script_runs(), 0);
    assert_uncharged_and_pending(&fx);
}

#[test]
fn a_disconnect_while_the_recheck_waits_on_the_writer_starts_no_script() {
    let mut fx = fixture(Ok("x".into()));
    fx.accept();
    let helper = while_the_recheck_waits_on_the_writer(&mut fx, |gate, _| gate.invalidate());
    assert!(matches!(fx.runner.run_one(), Err(RunError::Claim(_))));
    join(&helper);
    assert_eq!(fx.script_runs(), 0);
    assert_uncharged_and_pending(&fx);
}
