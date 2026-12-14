//! Key retention against receipts, in both lock orders. A retired key is
//! kept `RETIRED_KEY_RETENTION_MS` after its replacement was confirmed (R),
//! and past that for as long as a stored call sealed to it is unsettled.

use std::sync::mpsc;
use std::time::Duration;

use base64::Engine;

use crate::store::webhook_inbox::{
    SealedWebhookCall, WebhookBinding, WebhookCallId, WebhookFailureCode, WebhookSettlement,
    WebhookTarget,
};
use crate::store::Store;
use crate::webhook_crypto::{
    test_seal, EnvelopeHeader, Publication, RecipientKeyStore, RETIRED_KEY_RETENTION_MS,
};
use crate::webhook_runner::keys::prune_holding_writer;
use crate::webhook_runner::{prepare, prune_retired_keys, Prepared};

const DEVICE: &str = "6f1c1a52-8c1e-4d4f-9a53-2f0f7e9b8c01";
const HOUR_MS: u64 = 60 * 60 * 1000;
const LEASE_MS: u64 = 60_000;
/// When the replacement key was confirmed and the old one retired.
const RETIRED_AT: u64 = 50 * HOUR_MS;
const CUTOFF: u64 = RETIRED_AT + RETIRED_KEY_RETENTION_MS;

struct Fixture {
    _dir: tempfile::TempDir,
    store: Store,
    keys: RecipientKeyStore,
    old_public: Vec<u8>,
}

impl Fixture {
    /// Key 1 (epoch 4) retired at `RETIRED_AT` by key 2 (epoch 5).
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        let keys = RecipientKeyStore::new(dir.path().join("keys.json"), DEVICE);
        let Publication::Pending(first) = keys.begin_publication(4, 1_000).unwrap() else {
            panic!("a new keyring publishes a new key");
        };
        keys.confirm_publication(1, 1_000).unwrap();
        let Publication::Pending(second) = keys.begin_publication(5, RETIRED_AT).unwrap() else {
            panic!("a new epoch publishes a new key");
        };
        keys.confirm_publication(second.key_version, RETIRED_AT)
            .unwrap();
        let old_public = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(&first.public_key_b64url)
            .unwrap();
        Self {
            _dir: dir,
            store,
            keys,
            old_public,
        }
    }

    /// The last call the hosted side could have sealed to key 1: received
    /// just before key 2 was confirmed.
    fn late_call(&self) -> SealedWebhookCall {
        let received_at_ms = RETIRED_AT - 1;
        let revision = format!("sha256:{}", "ab".repeat(32));
        let header = EnvelopeHeader {
            device_id: DEVICE.into(),
            hook_id: "hk_1".into(),
            delivery_id: "late".into(),
            handler_revision: revision.clone(),
            device_epoch: 4,
            key_version: 1,
            received_at_ms,
        };
        let plaintext = test_seal::plaintext(&[("content-type", "application/json")], b"{}");
        SealedWebhookCall {
            id: WebhookCallId {
                device_id: DEVICE.into(),
                device_epoch: 4,
                delivery_id: "late".into(),
            },
            binding: WebhookBinding {
                hook_id: "hk_1".into(),
                handler_revision: revision,
                key_version: 1,
                target: WebhookTarget {
                    entity_id: "run-1".into(),
                    agent_id: "agent-1".into(),
                },
            },
            received_at_ms,
            sealed: test_seal::seal(&self.old_public, &header, &plaintext),
        }
    }

    /// Prune at `now` while a receipt of the late call waits on the writer;
    /// returns what was pruned once the receipt has committed.
    fn prune_with_receipt_behind(&self, now: u64) -> Vec<u64> {
        let (accepted_tx, accepted_rx) = mpsc::channel();
        let pruned = prune_holding_writer(&self.store, &self.keys, now, || {
            let accepting = self.store.clone();
            let call = self.late_call();
            std::thread::spawn(move || {
                accepting.webhook_accept(&call).unwrap();
                accepted_tx.send(()).unwrap();
            });
            assert!(
                accepted_rx
                    .recv_timeout(Duration::from_millis(300))
                    .is_err(),
                "the receipt waits for the prune"
            );
        })
        .unwrap();
        accepted_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("the receipt commits after the prune");
        pruned
    }

    /// Claim the stored call and open it as the runner would.
    fn open_stored(&self, now: u64) -> Prepared {
        let claimed = self
            .store
            .webhook_claim_next(now, LEASE_MS)
            .unwrap()
            .expect("the call is stored");
        prepare(&self.keys, &claimed).unwrap()
    }
}

fn opened(prepared: &Prepared) -> bool {
    matches!(prepared, Prepared::Ready { .. })
}

#[test]
fn a_call_stored_before_the_prune_keeps_its_retired_key_past_the_cutoff() {
    let fx = Fixture::new();
    fx.store.webhook_accept(&fx.late_call()).unwrap();
    assert!(prune_retired_keys(&fx.store, &fx.keys, CUTOFF + HOUR_MS)
        .unwrap()
        .is_empty());
    let prepared = fx.open_stored(CUTOFF + HOUR_MS);
    assert!(opened(&prepared), "{prepared:?}");
}

#[test]
fn a_retired_key_goes_once_its_last_call_settles() {
    let fx = Fixture::new();
    fx.store.webhook_accept(&fx.late_call()).unwrap();
    let claimed = fx
        .store
        .webhook_claim_next(CUTOFF, LEASE_MS)
        .unwrap()
        .unwrap();
    fx.store
        .webhook_settle(
            &claimed.id,
            claimed.attempt,
            WebhookSettlement::Refused(WebhookFailureCode::TargetMissing),
            CUTOFF,
        )
        .unwrap();
    assert_eq!(
        prune_retired_keys(&fx.store, &fx.keys, CUTOFF).unwrap(),
        vec![1]
    );
}

/// Pruning first, with the receipt blocked behind it: the key survives from
/// the earliest cutoff a registration could have computed (two hours of
/// waiting before confirmation) up to the true cutoff, so the call opens.
#[test]
fn a_call_stored_behind_the_prune_still_opens_before_the_cutoff() {
    let began = RETIRED_AT - 2 * HOUR_MS;
    for now in [began + RETIRED_KEY_RETENTION_MS, CUTOFF - 1] {
        let fx = Fixture::new();
        assert!(fx.prune_with_receipt_behind(now).is_empty(), "at {now}");
        let prepared = fx.open_stored(now);
        assert!(opened(&prepared), "at {now}: {prepared:?}");
    }
}

/// At the cutoff, a call received before R yet first stored now is one the
/// hosted side held for over seven days, which it expires instead of
/// delivering. Were one stored anyway, it is refused as undecryptable and
/// nothing reaches a script.
#[test]
fn a_call_stored_behind_the_prune_at_the_cutoff_is_refused_unopened() {
    let fx = Fixture::new();
    assert_eq!(fx.prune_with_receipt_behind(CUTOFF), vec![1]);
    assert!(matches!(
        fx.open_stored(CUTOFF),
        Prepared::Refused(WebhookFailureCode::DecryptFailed)
    ));
}
