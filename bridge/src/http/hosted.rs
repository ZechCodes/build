//! Device-signed claim and lifecycle for a Build-managed HTTPS endpoint.

mod claim;
#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod connector;
#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod session;
pub(crate) mod webhook_device;
mod webhook_socket_proof;
pub(crate) use webhook_socket_proof::WebhookSocketProof;

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use tokio::time::Instant;

use self::claim::{Assignment, ClaimClient, ClaimFailure, Reply, Report, RtcGrant, SetupReason};
use super::discovery::CanonicalOrigin;
use super::endpoint_state::EndpointRecord;
use super::settings::OriginMode;
use super::supervisor;
use crate::backoff::Backoff;
use crate::execution::ExecutionService;
use crate::identity::StoredIdentity;
use crate::reachability::Reachability;

const CAPABLE: bool = cfg!(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
));
const RECHECK: Duration = Duration::from_secs(60);
const RETRY_MIN: Duration = Duration::from_secs(2);
const RETRY_MAX: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DeploymentMode {
    Checking,
    WebRtc,
    PersonalReady,
    HostedPending,
    HostedReady,
}

impl DeploymentMode {
    fn label(self) -> &'static str {
        match self {
            Self::Checking => "checking",
            Self::WebRtc => "webrtc",
            Self::PersonalReady => "personal-ready",
            Self::HostedPending => "hosted-pending",
            Self::HostedReady => "hosted-ready",
        }
    }
}

#[derive(Clone)]
pub struct LocalTransport {
    rtc_allowed: Arc<watch::Sender<RtcPermission>>,
    revision: Arc<watch::Sender<Option<u64>>>,
    mode: Arc<watch::Sender<DeploymentMode>>,
    invocation: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct RtcPermission {
    // Keep the local latch even when the issuer allows both routes. A
    // downgraded issuer can restore bootstrap policy on its next claim.
    hosted_ready: bool,
    grant: Option<RtcGrant>,
}

impl RtcPermission {
    fn allows_dial(self) -> bool {
        match self.grant {
            Some(RtcGrant::Independent) => true,
            Some(RtcGrant::Bootstrap) => !self.hosted_ready,
            Some(RtcGrant::Denied) | None => false,
        }
    }
}

impl LocalTransport {
    pub fn new() -> Self {
        Self {
            rtc_allowed: Arc::new(
                watch::channel(RtcPermission {
                    hosted_ready: false,
                    grant: Some(RtcGrant::Bootstrap),
                })
                .0,
            ),
            revision: Arc::new(watch::channel(None).0),
            mode: Arc::new(watch::channel(DeploymentMode::Checking).0),
            invocation: std::env::var("INVOCATION_ID")
                .ok()
                .filter(|value| valid_invocation(value)),
        }
    }

    pub(crate) fn hosted_endpoint_acknowledged(&self) {
        self.rtc_allowed.send_if_modified(|permission| {
            let changed = !permission.hosted_ready;
            permission.hosted_ready = true;
            changed
        });
    }

    pub fn begin_rtc_policy_check(&self) {
        self.rtc_allowed.send_replace(RtcPermission {
            hosted_ready: false,
            grant: None,
        });
    }

    /// Use legacy RTC if the first policy never arrived. An outage does
    /// not replace the last issuer decision.
    pub fn finish_initial_rtc_policy_check(&self) {
        self.rtc_allowed.send_if_modified(|permission| {
            let waiting = permission.grant.is_none();
            permission.grant.get_or_insert(RtcGrant::Bootstrap);
            waiting
        });
    }

    fn apply_claim_permission(&self, grant: Option<RtcGrant>, claim_off: bool) {
        self.rtc_allowed.send_if_modified(|permission| {
            // Only an authoritative allow can reverse a denial. A successful
            // legacy reply without headers otherwise restores bootstrap.
            let grant = match (grant, permission.grant) {
                (None, Some(RtcGrant::Denied)) => RtcGrant::Denied,
                (None, _) => RtcGrant::Bootstrap,
                (Some(grant), _) => grant,
            };
            let next = RtcPermission {
                hosted_ready: permission.hosted_ready && !claim_off,
                grant: Some(grant),
            };
            let changed = *permission != next;
            *permission = next;
            changed
        });
    }

    pub fn uses_https_heartbeat(&self) -> bool {
        let permission = self.rtc_allowed.borrow();
        permission.hosted_ready || permission.grant == Some(RtcGrant::Denied)
    }

    pub fn rtc_permission(&self) -> watch::Receiver<RtcPermission> {
        self.rtc_allowed.subscribe()
    }

    pub fn entitlement_revision(&self, revision: u64) {
        self.revision.send_if_modified(|last| {
            if *last == Some(revision) {
                return false;
            }
            *last = Some(revision);
            true
        });
    }

    pub fn log_initial_check(&self) {
        self.log_mode(DeploymentMode::Checking);
    }

    fn set_mode(&self, mode: DeploymentMode) {
        if self.mode.send_if_modified(|last| {
            if *last == mode {
                return false;
            }
            *last = mode;
            true
        }) {
            self.log_mode(mode);
        }
    }

    fn log_mode(&self, mode: DeploymentMode) {
        if let Some(invocation) = self.invocation.as_deref() {
            eprintln!(
                "bridge transport: {} {invocation} {}",
                std::process::id(),
                mode.label()
            );
        }
    }

    pub fn restore_hosted_history(
        &self,
        state_path: &Path,
        origin_mode: OriginMode,
        identity: &StoredIdentity,
        issuer: &str,
    ) {
        if origin_mode != OriginMode::Hosted || !CAPABLE {
            return;
        }
        let issuer = CanonicalOrigin::parse(issuer).ok();
        let previous = EndpointRecord::current(state_path).ok().flatten();
        if previous.is_some_and(|record| {
            record.hosted_ready_once
                && record.policy.device_id == identity.device_id
                && issuer
                    .as_ref()
                    .is_some_and(|issuer| issuer.as_str() == record.policy.issuer)
        }) {
            self.hosted_endpoint_acknowledged();
        }
    }
}

impl Default for LocalTransport {
    fn default() -> Self {
        Self::new()
    }
}

fn valid_invocation(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Wait for RTC permission before dialing and drop signaling when denied.
/// The already-established peer channels own their own lifetimes.
pub async fn allowed_rtc_dial<T>(
    gate: &mut watch::Receiver<RtcPermission>,
    dial: impl Future<Output = T>,
) -> Option<T> {
    if gate
        .wait_for(|permission| permission.allows_dial())
        .await
        .is_err()
    {
        return std::future::pending().await;
    }
    tokio::select! {
        biased;
        _ = gate.wait_for(|permission| !permission.allows_dial()) => None,
        result = dial => Some(result),
    }
}

#[derive(Clone)]
pub struct Services {
    pub identity: StoredIdentity,
    pub issuer: String,
    pub web_origin: String,
    pub state_path: PathBuf,
    pub state_root: PathBuf,
    pub execution: Arc<ExecutionService>,
    pub voice: Option<Arc<crate::voice::VoiceService>>,
    pub transport: LocalTransport,
    pub hosted_reachability: Reachability,
    pub executable: Option<PathBuf>,
}

impl Services {
    pub async fn run(
        self,
        mode: OriginMode,
        personal_ready: watch::Receiver<bool>,
        shutdown: watch::Receiver<bool>,
    ) -> Result<(), String> {
        self.clean_crashed_runtime();
        let client = ClaimClient::new(&self.identity, &self.issuer)
            .inspect_err(|_| self.transport.finish_initial_rtc_policy_check())
            .map_err(|error| error.to_string())?;
        let report = Report {
            mode,
            hosted_capable: CAPABLE,
        };
        self.maintain(client, report, personal_ready, shutdown)
            .await
    }

    fn clean_crashed_runtime(&self) {
        #[cfg(all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        ))]
        {
            let path = self.state_root.join("hosted-runtime");
            if std::fs::symlink_metadata(&path).is_ok()
                && connector::PrivateRuntime::open(path).is_err()
            {
                crate::logline::say("hosted HTTPS runtime cleanup refused");
            }
        }
    }

    async fn maintain(
        self,
        client: ClaimClient,
        report: Report,
        mut personal_ready: watch::Receiver<bool>,
        mut shutdown: watch::Receiver<bool>,
    ) -> Result<(), String> {
        let mut revision = self.transport.revision.subscribe();
        let mut assignments = Assignments::default();
        let mut schedule = ClaimSchedule::new();
        let mut retire_personal = self.has_retired_personal_origin(report.mode);
        loop {
            revision.borrow_and_update();
            let Some(result) =
                supervisor::prepare_or_shutdown(client.claim(report), &mut shutdown).await
            else {
                break;
            };

            match &result {
                Ok(claim) => self
                    .transport
                    .apply_claim_permission(claim.rtc_grant, matches!(&claim.reply, Reply::Off)),
                Err(ClaimFailure::LegacyIssuer) => {
                    self.transport.apply_claim_permission(None, false)
                }
                Err(_) => self.transport.finish_initial_rtc_policy_check(),
            }
            let result = result.map(|claim| claim.reply);
            let delay = schedule.delay(&result);
            if matches!(&result, Ok(Reply::Assigned(_))) {
                // The new hosted registration supersedes the personal epoch.
                retire_personal = false;
            }
            self.apply(result, &mut assignments, &personal_ready).await;
            if retire_personal {
                retire_personal = !self.retire_personal_origin(&mut shutdown).await;
            }
            let due = Instant::now() + delay;
            let wait = wait_for_claim(due, &mut revision, &mut personal_ready, &self.transport);
            if supervisor::prepare_or_shutdown(wait, &mut shutdown)
                .await
                .is_none()
            {
                break;
            }
        }
        assignments.stop().await;
        Ok(())
    }

    fn has_retired_personal_origin(&self, mode: OriginMode) -> bool {
        mode == OriginMode::Hosted
            && EndpointRecord::current(&self.state_path)
                .ok()
                .flatten()
                .is_some_and(|record| {
                    record.policy.device_id == self.identity.device_id
                        && record.policy.assignment_generation.is_none()
                        && (record.enabled
                            || record.registered_epoch.as_deref() != Some(&record.endpoint_epoch))
                })
    }

    async fn retire_personal_origin(&self, shutdown: &mut watch::Receiver<bool>) -> bool {
        let registration = supervisor::reconcile_disabled(&self.identity, self.state_path.clone());
        let attempt = tokio::time::timeout(Duration::from_secs(5), registration);
        matches!(
            supervisor::prepare_or_shutdown(attempt, shutdown).await,
            Some(Ok(Ok(())))
        )
    }

    async fn apply(
        &self,
        result: Result<Reply, ClaimFailure>,
        assignments: &mut Assignments,
        personal_ready: &watch::Receiver<bool>,
    ) {
        match result {
            Ok(Reply::Assigned(assignment)) => {
                assignments.select(self, assignment).await;
            }
            Err(ClaimFailure::LegacyIssuer) if self.transport.uses_https_heartbeat() => {}
            Ok(Reply::Off) | Err(ClaimFailure::LegacyIssuer) => {
                assignments.stop().await;
                self.transport
                    .set_mode(if self.transport.uses_https_heartbeat() {
                        DeploymentMode::Checking
                    } else {
                        DeploymentMode::WebRtc
                    });
            }
            Ok(Reply::Personal) => {
                self.transport.set_mode(if *personal_ready.borrow() {
                    DeploymentMode::PersonalReady
                } else {
                    DeploymentMode::Checking
                });
            }
            Ok(Reply::Setup { reason }) => {
                assignments.stop().await;
                self.transport.set_mode(DeploymentMode::HostedPending);
                if matches!(reason, SetupReason::UpdateRequired) {
                    crate::logline::say("hosted HTTPS requires a supported bridge platform");
                }
            }
            Err(ClaimFailure::Refused) => {
                assignments.stop().await;
                self.transport.set_mode(DeploymentMode::Checking);
                crate::logline::say("hosted HTTPS claim refused");
            }
            Err(ClaimFailure::Unavailable) => {}
        }
    }
}

async fn wait_for_claim(
    due: Instant,
    revision: &mut watch::Receiver<Option<u64>>,
    personal_ready: &mut watch::Receiver<bool>,
    transport: &LocalTransport,
) {
    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(due) => return,
            _ = revision.changed() => return,
            result = personal_ready.changed(), if personal_ready.has_changed().is_ok() => {
                let mode = *transport.mode.borrow();
                if result.is_ok() && !*personal_ready.borrow_and_update() && mode == DeploymentMode::PersonalReady {
                    transport.set_mode(DeploymentMode::Checking);
                }
                if result.is_ok() && *personal_ready.borrow() && mode == DeploymentMode::Checking {
                    // Check issuer mode before deciding whether personal registration is deploy evidence.
                    return;
                }
            }
        }
    }
}

struct ClaimSchedule(Backoff);

impl ClaimSchedule {
    fn new() -> Self {
        Self(Backoff::new(RETRY_MIN, RETRY_MAX))
    }

    fn delay(&mut self, result: &Result<Reply, ClaimFailure>) -> Duration {
        match result {
            Ok(Reply::Setup {
                reason: SetupReason::UpdateRequired,
            }) => RECHECK,
            Ok(Reply::Setup { .. }) | Err(ClaimFailure::Unavailable | ClaimFailure::Refused) => {
                let delay = self.0.current();
                self.0.increase();
                delay
            }
            _ => {
                self.0.reset();
                RECHECK
            }
        }
    }
}

#[derive(Default)]
struct Assignments {
    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    running: Option<session::ActiveAssignment>,
}

impl Assignments {
    async fn select(&mut self, service: &Services, next: Assignment) {
        #[cfg(all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        ))]
        {
            if self
                .running
                .as_ref()
                .is_some_and(|running| running.matches(&next))
            {
                return;
            }
            self.stop().await;
            service.transport.set_mode(DeploymentMode::HostedPending);
            self.running = Some(session::ActiveAssignment::start(service, next));
        }
        #[cfg(not(all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )))]
        let _ = (service, next);
    }

    async fn stop(&mut self) {
        #[cfg(all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        ))]
        if let Some(running) = self.running.take() {
            running.stop().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn hosted_history_restores_rtc_fence_only_for_the_same_acknowledged_pairing() {
        use super::super::endpoint_state::EndpointPolicy;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("endpoint.json");
        let identity = crate::identity::generate("fixture");
        let other_device = crate::identity::generate("different fixture");
        let issuer = "https://issuer.example";
        let policy = EndpointPolicy {
            device_id: identity.device_id.clone(),
            issuer: issuer.into(),
            origin: "https://bridge.example".into(),
            allowed_origins: vec![issuer.into()],
            certificate_fingerprint: "fixture-leaf".into(),
            assignment_generation: Some(5),
            option_id: None,
            direct_termination: false,
        };
        let pending = EndpointRecord::prepare(&path, Some(policy))
            .unwrap()
            .unwrap();
        let can_dial = |mode, device, issuer| {
            let restarted = LocalTransport::new();
            restarted.restore_hosted_history(&path, mode, device, issuer);
            let allowed = restarted.rtc_permission().borrow().allows_dial();
            allowed
        };

        assert!(
            can_dial(OriginMode::Hosted, &identity, issuer),
            "unacknowledged endpoint"
        );
        pending.acknowledge(&path).unwrap();
        EndpointRecord::prepare(&path, None).unwrap();
        assert_eq!(
            can_dial(OriginMode::Hosted, &identity, issuer),
            !CAPABLE,
            "matching pairing after retirement"
        );
        assert!(
            can_dial(OriginMode::Hosted, &other_device, issuer),
            "different device"
        );
        assert!(
            can_dial(OriginMode::Hosted, &identity, "https://other.example"),
            "different issuer"
        );
        assert!(
            can_dial(OriginMode::Personal, &identity, issuer),
            "personal override"
        );
    }

    async fn post_revision(
        server: &wiremock::MockServer,
        transport: &LocalTransport,
        status: u16,
        revision: u64,
        size: usize,
    ) {
        use crate::presence::post_test_heartbeat;
        use wiremock::{
            matchers::{method, path},
            Mock, ResponseTemplate,
        };
        let mut body = format!(r#"{{"entitlement_revision":{revision}}}"#);
        body.extend(std::iter::repeat_n(' ', size - body.len()));
        server.reset().await;
        Mock::given(method("POST"))
            .and(path("/api/devices/heartbeat"))
            .respond_with(ResponseTemplate::new(status).set_body_raw(body, "application/json"))
            .expect(1)
            .mount(server)
            .await;
        let url = format!("{}/api/devices/heartbeat", server.uri());
        assert_eq!(post_test_heartbeat(&url, transport).await, status == 200);
        server.verify().await;
    }

    #[tokio::test]
    async fn hosted_heartbeat_revision_wakes_the_claim_before_its_poll() {
        let transport = LocalTransport::new();
        let mut revision = transport.revision.subscribe();
        let (_personal, mut readiness) = watch::channel(false);
        let server = wiremock::MockServer::start().await;

        post_revision(&server, &transport, 200, 6, 1024).await;
        tokio::time::timeout(
            Duration::from_secs(1),
            wait_for_claim(
                Instant::now() + RECHECK,
                &mut revision,
                &mut readiness,
                &transport,
            ),
        )
        .await
        .expect("a heartbeat revision wakes the claim before its scheduled poll");
        assert_eq!(*revision.borrow_and_update(), Some(6));
    }

    #[tokio::test]
    async fn hosted_heartbeat_revision_ignores_oversize_unchanged_and_refused_replies() {
        let transport = LocalTransport::new();
        let mut revision = transport.revision.subscribe();
        let server = wiremock::MockServer::start().await;
        post_revision(&server, &transport, 200, 6, 1024).await;
        assert_eq!(*revision.borrow_and_update(), Some(6));
        for (status, hint, size) in [(200, 6, 1024), (200, 7, 1025), (403, 7, 1024)] {
            post_revision(&server, &transport, status, hint, size).await;
            assert!(
                !revision.has_changed().unwrap(),
                "ignored heartbeat hint ({status}, {hint}, {size})"
            );
        }
        post_revision(&server, &transport, 200, 5, 1024).await;
        assert!(
            revision.has_changed().unwrap(),
            "a lower changed revision also wakes the claim"
        );
        assert_eq!(*revision.borrow_and_update(), Some(5));
    }

    #[tokio::test]
    async fn independent_rtc_survives_hosted_acknowledgement_in_either_order() {
        for ready_first in [true, false] {
            let transport = LocalTransport::new();
            transport.begin_rtc_policy_check();
            if ready_first {
                transport.hosted_endpoint_acknowledged();
            }
            transport.apply_claim_permission(Some(RtcGrant::Independent), false);
            transport.hosted_endpoint_acknowledged();
            transport.finish_initial_rtc_policy_check();
            assert!(transport.uses_https_heartbeat());
            let mut gate = transport.rtc_permission();
            assert!(gate.borrow().allows_dial());
            assert_eq!(allowed_rtc_dial(&mut gate, async { 1 }).await, Some(1));
            transport.apply_claim_permission(Some(RtcGrant::Denied), false);
            assert!(!gate.borrow().allows_dial());
            transport.apply_claim_permission(None, true);
            assert!(!gate.borrow().allows_dial());
        }
    }

    #[test]
    fn issuer_downgrade_restores_the_hosted_bootstrap_fence() {
        for legacy in [Some(RtcGrant::Bootstrap), None] {
            let transport = LocalTransport::new();
            transport.hosted_endpoint_acknowledged();
            let gate = transport.rtc_permission();
            transport.apply_claim_permission(Some(RtcGrant::Independent), false);
            assert!(gate.borrow().allows_dial());
            transport.apply_claim_permission(legacy, false);
            assert!(!gate.borrow().allows_dial());
            assert!(transport.uses_https_heartbeat());
            transport.apply_claim_permission(legacy, true);
            assert!(gate.borrow().allows_dial());
            assert!(!transport.uses_https_heartbeat());
        }
    }

    #[tokio::test]
    async fn hosted_rtc_bootstraps_until_ready_and_stops_redialling() {
        let transport = LocalTransport::new();
        let calls = AtomicUsize::new(0);
        let mut gate = transport.rtc_permission();
        let dial = || async { calls.fetch_add(1, Ordering::Relaxed) };
        assert_eq!(allowed_rtc_dial(&mut gate, dial()).await, Some(0));
        transport.hosted_endpoint_acknowledged();
        assert!(tokio::time::timeout(
            Duration::from_millis(5),
            allowed_rtc_dial(&mut gate, dial())
        )
        .await
        .is_err());
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        transport.apply_claim_permission(Some(RtcGrant::Bootstrap), true);
        assert_eq!(allowed_rtc_dial(&mut gate, dial()).await, Some(1));
    }

    #[tokio::test(start_paused = true)]
    async fn issuer_denial_blocks_rtc_until_an_authoritative_allow() {
        let transport = LocalTransport::new();
        transport.begin_rtc_policy_check();
        let mut gate = transport.rtc_permission();
        let dial = || async { true };
        let blocked = |result: Result<Option<bool>, _>| assert!(result.is_err());
        let wait = Duration::from_secs(30);
        blocked(tokio::time::timeout(wait, allowed_rtc_dial(&mut gate, dial())).await);

        transport.apply_claim_permission(Some(RtcGrant::Denied), true);
        assert!(transport.uses_https_heartbeat());
        transport.apply_claim_permission(None, true);
        blocked(tokio::time::timeout(wait, allowed_rtc_dial(&mut gate, dial())).await);

        transport.apply_claim_permission(Some(RtcGrant::Bootstrap), false);
        assert_eq!(allowed_rtc_dial(&mut gate, dial()).await, Some(true));
    }

    #[tokio::test]
    async fn legacy_issuer_can_start_signaling_and_a_later_denial_stops_it() {
        let transport = LocalTransport::new();
        transport.begin_rtc_policy_check();
        transport.apply_claim_permission(None, false);
        let (started, signal) = tokio::sync::oneshot::channel();
        let mut gate = transport.rtc_permission();
        let active = tokio::spawn(async move {
            allowed_rtc_dial(&mut gate, async {
                started.send(()).unwrap();
                std::future::pending::<()>().await
            })
            .await
        });
        signal.await.unwrap();
        transport.apply_claim_permission(Some(RtcGrant::Denied), false);
        assert_eq!(active.await.unwrap(), None);
    }

    #[test]
    fn hosted_acknowledgment_outweighs_an_in_flight_bootstrap_reply() {
        let transport = LocalTransport::new();
        transport.hosted_endpoint_acknowledged();
        transport.apply_claim_permission(Some(RtcGrant::Bootstrap), false);
        assert!(!transport.rtc_permission().borrow().allows_dial());
    }

    #[tokio::test]
    async fn hosted_connector_is_never_installed_for_free_or_personal_claims() {
        use crate::execution::FrameHandler;
        use crate::timing::FrameClock;
        let directory = tempfile::tempdir().unwrap();
        let execution = ExecutionService::new(FrameHandler::new(FrameClock::new(), |_, _, _| {
            serde_json::Value::Null
        }));
        let transport = LocalTransport::new();
        let service = Services {
            identity: crate::identity::generate("fixture"),
            issuer: "https://issuer.example".into(),
            web_origin: "https://issuer.example".into(),
            state_path: directory.path().join("endpoint.json"),
            state_root: directory.path().to_owned(),
            execution,
            voice: None,
            transport: transport.clone(),
            hosted_reachability: Reachability::unreachable(),
            executable: Some(directory.path().join("must-not-be-opened")),
        };
        let mut assignments = Assignments::default();
        let ready = watch::channel(true).1;
        service
            .apply(Ok(Reply::Off), &mut assignments, &ready)
            .await;
        assert_eq!(*transport.mode.borrow(), DeploymentMode::WebRtc);
        assert!(transport.rtc_permission().borrow().allows_dial());
        service
            .apply(Ok(Reply::Personal), &mut assignments, &ready)
            .await;
        assert_eq!(*transport.mode.borrow(), DeploymentMode::PersonalReady);
        assert!(transport.rtc_permission().borrow().allows_dial());
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
    }

    #[test]
    fn hosted_claim_pending_retries_with_bounded_backoff() {
        let mut schedule = ClaimSchedule::new();
        let pending = Ok(Reply::Setup {
            reason: SetupReason::Provisioning,
        });
        assert_eq!(schedule.delay(&pending), RETRY_MIN);
        assert_eq!(schedule.delay(&pending), RETRY_MIN * 2);
        for _ in 0..10 {
            assert!(schedule.delay(&pending) <= RETRY_MAX);
        }
        assert_eq!(schedule.delay(&Ok(Reply::Off)), RECHECK);
        assert_eq!(schedule.delay(&pending), RETRY_MIN);
    }
}
