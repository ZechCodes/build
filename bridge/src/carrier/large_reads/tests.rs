use super::*;
use crate::carrier::{testing, FrameHandler, FrameIntake, OutboundEnvelope, SessionSender, Unsent};
use crate::timing::FrameClock;
use crate::transport;
use serde_json::json;
use std::time::Instant;

const PAGE_BYTES: usize = 1_048_576;

struct AppWire {
    intake: Arc<FrameIntake>,
    carrier: CarrierHandle,
    receiver: mpsc::UnboundedReceiver<OutboundEnvelope>,
    key: String,
}

impl AppWire {
    fn open(handler: FrameHandler) -> Self {
        let device = transport::generate_transport_keypair();
        let intake = FrameIntake::new(handler, device.clone());
        let (carrier, mut receiver) = CarrierHandle::open_app_channel(false);
        let key = transport::generate_session_key();
        intake
            .open(
                "app",
                &testing::session_init("app", &device.public_key_b64, &key),
                &carrier,
            )
            .unwrap();
        receiver.try_recv().unwrap();
        Self {
            intake,
            carrier,
            receiver,
            key,
        }
    }

    async fn send(&self, id: u64, method: &str, params: Value) {
        let frame = testing::client_request(
            &self.key,
            "app",
            "data",
            json!({"id": id, "method": method, "params": params}),
        );
        self.intake.accept(frame, &self.carrier).await.unwrap();
    }

    async fn request(&mut self, id: u64, method: &str, params: Value) {
        self.send(id, method, params).await;
        let (receipt, _) = self.read().await;
        assert_eq!(receipt["id"], id);
        assert_eq!(receipt["accepted"], true);
    }

    async fn read(&mut self) -> (Value, Unsent) {
        let frame = testing::within_patience(self.receiver.recv()).await;
        (
            SessionSender::decrypt_push(&self.key, &frame),
            frame.unsent(),
        )
    }

    fn reads(&self) -> &LargeReads {
        self.carrier.large_reads.as_ref().unwrap().get().unwrap()
    }
}

impl Drop for AppWire {
    fn drop(&mut self) {
        self.intake.close_carrier(&self.carrier);
    }
}

fn range(path: &str, offset: usize, bytes: usize) -> Value {
    json!({"path": path, "range": {"offset": offset, "bytes": bytes}})
}

fn page(reply: Value, id: u64, offset: usize) -> Vec<u8> {
    assert_eq!(reply["id"], id);
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["result"]["range"]["version"], "one");
    assert_eq!(reply["result"]["range"]["offset"], offset);
    crate::encoding::b64decode(reply["result"]["content_b64"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn legacy_middle_page_waits_off_intake_and_resumes_after_one_reply_drains() {
    let file = (0..2 * PAGE_BYTES + 12)
        .map(|byte| (byte % 251) as u8)
        .collect::<Vec<_>>();
    let expected = file.clone();
    let (started, mut observed) = mpsc::unbounded_channel();
    let handler = FrameHandler::new(FrameClock::new(), move |_, frame, _| {
        let Some(id) = frame.payload["id"].as_u64() else {
            return Value::Null;
        };
        started.send((id, Instant::now())).unwrap();
        if !matches!(id, 1 | 4 | 7) {
            return json!({"id": id, "ok": true, "result": {}});
        }
        let offset = frame.payload["params"]["range"]["offset"].as_u64().unwrap() as usize;
        let end = (offset + PAGE_BYTES).min(file.len());
        json!({"id": id, "ok": true, "result": {
            "content_b64": crate::encoding::b64encode(&file[offset..end]),
            "range": {"offset": offset, "end": end, "total": file.len(), "version": "one"}
        }})
    });
    let mut wire = AppWire::open(handler);
    wire.request(1, "fs.read", range("legacy.txt", 0, PAGE_BYTES))
        .await;
    assert_eq!(testing::within_patience(observed.recv()).await.0, 1);
    let (first, sent) = wire.read().await;
    let mut file = page(first, 1, 0);
    drop(sent);

    // Hold two unrelated replies at the writer boundary.
    wire.request(2, "fs.read", range("other.txt", 0, PAGE_BYTES))
        .await;
    assert_eq!(testing::within_patience(observed.recv()).await.0, 2);
    let (reply, one) = wire.read().await;
    assert_eq!(reply["id"], 2);
    wire.request(3, "fs.read", range("other.txt", PAGE_BYTES, PAGE_BYTES))
        .await;
    assert_eq!(testing::within_patience(observed.recv()).await.0, 3);
    let (reply, two) = wire.read().await;
    assert_eq!(reply["id"], 3);
    assert_eq!(wire.reads().slots.available_permits(), 0);

    wire.request(4, "fs.read", range("legacy.txt", PAGE_BYTES, PAGE_BYTES))
        .await;
    wire.send(8, "ping", json!({})).await;
    assert_eq!(wire.read().await.0["result"]["pong"], true);
    wire.request(5, "fs.read", range("tiny.txt", 0, 4096)).await;
    assert_eq!(testing::within_patience(observed.recv()).await.0, 5);
    assert_eq!(wire.read().await.0["id"], 5);
    wire.request(6, "tasks.get", json!({"id": "small"})).await;
    assert_eq!(testing::within_patience(observed.recv()).await.0, 6);
    assert_eq!(wire.read().await.0["id"], 6);
    wire.request(
        9,
        "tasks.review.diff",
        json!({"mode": "changes", "paths": ["legacy.txt"], "patch": true,
            "range": {"offset": 0, "bytes": SMALL_BODY_BYTES}}),
    )
    .await;
    assert_eq!(testing::within_patience(observed.recv()).await.0, 9);
    assert_eq!(wire.read().await.0["id"], 9);
    assert!(observed.try_recv().is_err());

    let released = Instant::now();
    drop(one);
    let (id, started_at) = testing::within_patience(observed.recv()).await;
    assert_eq!(id, 4);
    assert!(started_at >= released);
    let (middle, sent) = wire.read().await;
    file.extend(page(middle, 4, PAGE_BYTES));
    assert_eq!(wire.reads().slots.available_permits(), 0);
    drop(sent);
    wire.request(
        7,
        "fs.read",
        range("legacy.txt", 2 * PAGE_BYTES, PAGE_BYTES),
    )
    .await;
    assert_eq!(testing::within_patience(observed.recv()).await.0, 7);
    file.extend(page(wire.read().await.0, 7, 2 * PAGE_BYTES));
    assert_eq!(file, expected);
    drop(two);
    assert_eq!(wire.reads().slots.available_permits(), 2);
}

#[tokio::test]
async fn pending_count_is_bounded_and_retirement_recovers_both_reply_slots() {
    let (started, mut observed) = mpsc::unbounded_channel();
    let handler = FrameHandler::new(FrameClock::new(), move |_, frame, _| {
        if let Some(id) = frame.payload["id"].as_u64() {
            started.send(id).unwrap();
            return json!({"id": id, "ok": true});
        }
        Value::Null
    });
    let mut wire = AppWire::open(handler);
    let mut in_flight = Vec::new();
    for id in 1..=2 {
        wire.request(id, "fs.read", range("legacy.txt", 0, PAGE_BYTES))
            .await;
        assert_eq!(testing::within_patience(observed.recv()).await, id);
        let (reply, held) = wire.read().await;
        assert_eq!(reply["id"], id);
        in_flight.push(held);
    }
    for id in 3..=2 + MAX_WAITING as u64 {
        wire.request(id, "fs.read", range("legacy.txt", 0, PAGE_BYTES))
            .await;
    }
    let refused = 3 + MAX_WAITING as u64;
    wire.request(refused, "fs.read", range("legacy.txt", 0, PAGE_BYTES))
        .await;
    let (reply, _) = wire.read().await;
    assert_eq!(reply["id"], refused);
    assert_eq!(reply["error_code"], "busy");
    assert!(observed.try_recv().is_err());

    wire.intake.close_carrier(&wire.carrier);
    tokio::time::timeout(std::time::Duration::from_secs(2), wire.reads().tx.closed())
        .await
        .unwrap();
    drop(in_flight);
    assert_eq!(wire.reads().slots.available_permits(), 2);
    assert!(observed.try_recv().is_err());
}

#[test]
fn selects_requests_that_can_carry_a_large_body() {
    for (method, params, large) in [
        ("fs.read", json!({}), true),
        ("fs.read", json!({"range": {"bytes": 65536}}), false),
        ("fs.read", json!({"range": {"bytes": 65537}}), true),
        ("tasks.attachment", json!({}), true),
        ("thread.attachment", json!({"length": 4096}), false),
        ("project.asset_read", json!({"length": PAGE_BYTES}), true),
        (
            "tasks.review.diff",
            json!({"mode": "blob", "patch": false}),
            true,
        ),
        (
            "tasks.review.diff",
            json!({"mode": "blob", "range": {"bytes": 4096}}),
            false,
        ),
        (
            "tasks.review.diff",
            json!({"mode": "since", "patch": false}),
            false,
        ),
        ("tasks.review.diff", json!({"mode": "commit"}), true),
        ("tasks.review.diff", json!({}), true),
        ("tasks.review.diff", json!({"mode": "commits"}), false),
        ("tasks.review.diff", json!({"mode": "tree"}), false),
        ("git.show", json!({"max_bytes": 4096}), false),
        ("git.diff", json!({"patch": false}), true),
        (
            "git.changeset_diff",
            json!({"range": {"bytes": 4096}}),
            false,
        ),
        ("git.unpushed", json!({"patch": false}), false),
        ("run.diff", json!({"patch": false}), false),
        ("worktree.diff", json!({"patch": false}), false),
        ("task.stage_diff", json!({"patch": false}), true),
        ("writes.subscribe", json!({}), false),
        ("board.list", json!({}), false),
    ] {
        assert_eq!(
            can_be_large(&json!({"method": method, "params": params})),
            large,
            "{method} {params}"
        );
    }
    for mode in [
        None,
        Some("changes"),
        Some("commit"),
        Some("since"),
        Some("blob"),
    ] {
        for (bytes, large) in [(65_536, false), (65_537, true)] {
            let mut params = json!({"paths": ["legacy.txt"], "patch": true,
                "range": {"offset": 0, "bytes": bytes}});
            if let Some(mode) = mode {
                params["mode"] = json!(mode);
            }
            assert_eq!(
                can_be_large(&json!({"method": "tasks.review.diff", "params": params})),
                large,
                "{params}"
            );
        }
    }
}
