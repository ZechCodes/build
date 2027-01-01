//! Run manually with a loopback-only coturn. See web/turn-renewal-soak.mjs.
//! The child uses our real SPA peer. Only the rendezvous and the provider
//! are local fixtures. Never send the generated keys to a log.
use super::*;
use crate::carrier::FrameHandler;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires Chromium, web dependencies and a local coturn"]
async fn chromium_turn_renewal_soak() {
    let trace = crate::voice::soak_trace::Trace::start();
    let revoke = Arc::new(Revoke::default());
    let (mut bridge, project) = echo_bridge(revoke.clone()).await;
    let available = || {
        let service = bridge.intake.execution();
        std::iter::from_fn(|| service.try_asset_read())
            .collect::<Vec<_>>()
            .len()
    };
    let slots = available();
    let app = bridge.session("soak-app").await;
    let term = bridge.session("soak-term").await;
    let mut child = Command::new("node")
        .arg("../web/turn-renewal-soak.mjs")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut output = child.stdin.take().unwrap();
    let mut input = BufReader::new(child.stdout.take().unwrap()).lines();
    let start =
        json!({"project": project, "app": app.key, "term": term.key, "attempt": fresh_token()});
    output
        .write_all(format!("{start}\n").as_bytes())
        .await
        .unwrap();
    let mut candidates = app.candidates.lock().await;
    let seen = AtomicU64::new(0);
    let mut audio = std::pin::pin!(verify_audio(&mut bridge.providers, &seen));
    let mut expected = None;
    loop {
        tokio::select! {
            line = input.next_line() => {
                let Some(line) = line.unwrap() else { break };
                let request: Value = serde_json::from_str(&line).unwrap();
                if let Some(login) = request["login"].as_u64() {
                    trace.nominated(login);
                    continue;
                }
                if let Some(count) = request["finished"].as_u64() {
                    expected = Some(count);
                    break;
                }
                let reply = app.call(request["method"].as_str().unwrap(), request["params"].clone()).await;
                assert_eq!(reply["ok"], true, "signaling refused");
                let answer = json!({"id": request["id"], "answer": reply["result"]});
                output.write_all(format!("{answer}\n").as_bytes()).await.unwrap();
            }
            Some(candidate) = candidates.recv() => {
                if candidate["candidate"].as_str().is_some_and(|s| s.contains(" typ relay ")) {
                    let pushed = json!({"candidate": candidate});
                    output.write_all(format!("{pushed}\n").as_bytes()).await.unwrap();
                }
            }
            _ = &mut audio => panic!("audio stopped before the browser finished"),
        }
    }
    let expected = expected.expect("browser failed before completion");
    assert!(expected > 0);
    timeout(Duration::from_secs(4), async {
        while seen.load(Ordering::Relaxed) < expected {
            tokio::select! {
                _ = &mut audio => panic!("audio ended early"),
                _ = tokio::time::sleep(Duration::from_millis(10)) => {}
            }
        }
    })
    .await
    .unwrap();
    if std::env::var("TURN_SOAK_LEGACY").as_deref() != Ok("1") {
        // Chromium left one stream stalled after its first chunk, with
        // credits exhausted. Refuse the live sign-in without client help.
        assert_eq!(available(), slots - 1, "expected an active asset reader");
        revoke.0.notify_one();
        timeout(Duration::from_secs(4), async {
            while available() != slots {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("refused peer retained its download");
        eprintln!("refusal released the active asset reader");
    }
    output.write_all(b"{\"done\":true}\n").await.unwrap();
    assert!(child.wait().await.unwrap().success());
    trace.verify(expected);
    eprintln!("validated {expected} ordered PCM blocks at the provider");
}

// This future is polled alongside signaling. Require every block to arrive
// in order before acknowledging the end of the run.
async fn verify_audio(providers: &mut mpsc::Receiver<Provider>, seen: &AtomicU64) {
    let mut model = timeout(Duration::from_secs(45), providers.recv())
        .await
        .unwrap()
        .unwrap();
    for index in 0u64.. {
        let block = next_audio(&mut model).await;
        let pcm = STANDARD
            .decode(block.as_str().expect("missing audio"))
            .unwrap();
        let received = u32::from_le_bytes(pcm[..4].try_into().unwrap());
        assert_eq!(u64::from(received), index, "provider block out of order");
        let mut expected = [index as u8; 1920];
        expected[..4].copy_from_slice(&received.to_le_bytes());
        assert!(pcm == expected, "corrupt PCM at block {index}");
        if index.is_multiple_of(1500) {
            eprintln!("voice hop=provider_read count={index} block={received}");
        }
        seen.store(index + 1, Ordering::Relaxed);
    }
}

#[derive(Default)]
struct Revoke(Notify);

#[async_trait::async_trait]
impl crate::device_authority::SessionCheck for Revoke {
    async fn refused(&self, _: uuid::Uuid) -> bool {
        self.0.notified().await;
        true
    }
}

// A byte-for-byte echo in place of terminal and chat handlers. All
// framing, chunking, channel queues and voice admission use production code.
async fn echo_bridge(revoke: Arc<Revoke>) -> (Bridge, String) {
    let state = tempfile::tempdir().unwrap();
    let (port, providers) =
        synthetic_provider_sequence(serde_json::from_value(json!([])).unwrap()).await;
    let voice = Arc::new(VoiceService::for_test(port));
    let context =
        HarnessContext::resolved(state.path().join("mcp.sock"), state.path().to_path_buf())
            .unwrap();
    let app =
        AppState::new_unrooted_configured(state.path().join("worktrees"), "main", false, context)
            .shared();
    let root = state.path().join("source");
    std::fs::create_dir(&root).unwrap();
    let file: Vec<_> = (0..1_600_000).map(|n| (n % 251) as u8).collect();
    std::fs::write(root.join("transfer.bin"), file).unwrap();
    let project = app.lock().unwrap().add_project(root, "main".into());
    let handler = AppState::handler(app.clone());
    let assets = handler.assets.clone();
    let mut handler =
        FrameHandler::with_reply_work(handler.clock.clone(), move |sender, frame, timer, after| {
            if frame.payload["method"] == "soak.echo" {
                return crate::api::reply(
                    frame.payload["id"].clone(),
                    Ok(frame.payload["params"].clone()),
                );
            }
            handler.dispatch_with_reply_work(sender, frame, timer, after)
        });
    handler.assets = assets;
    let intake = FrameIntake::new(handler, transport::generate_transport_keypair());
    app.lock().unwrap().set_authorized_peer_factory(
        WebrtcPeerFactory::with_voice(
            intake.clone(),
            IcePolicy::on_one_network(),
            Some(voice.clone()),
        ),
        tokio::runtime::Handle::current(),
        crate::device_authority::DeviceAuthority::checking(revoke),
    );
    (
        Bridge {
            intake,
            voice,
            providers,
            state,
        },
        project,
    )
}
