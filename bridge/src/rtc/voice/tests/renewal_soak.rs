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
    let mut bridge = echo_bridge().await;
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
    let start = json!({"app": app.key, "term": term.key, "attempt": fresh_token()});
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

// A byte-for-byte echo in place of file, terminal and chat handlers. All
// framing, chunking, channel queues and voice admission use production code.
async fn echo_bridge() -> Bridge {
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
    let handler = AppState::handler(app.clone());
    let handler =
        FrameHandler::with_reply_work(handler.clock.clone(), move |sender, frame, timer, after| {
            if frame.payload["method"] == "soak.echo" {
                return crate::api::reply(
                    frame.payload["id"].clone(),
                    Ok(frame.payload["params"].clone()),
                );
            }
            handler.dispatch_with_reply_work(sender, frame, timer, after)
        });
    let intake = FrameIntake::new(handler, transport::generate_transport_keypair());
    app.lock()
        .unwrap()
        .set_peer_factory(WebrtcPeerFactory::with_voice(
            intake.clone(),
            IcePolicy::on_one_network(),
            Some(voice.clone()),
        ));
    Bridge {
        intake,
        voice,
        providers,
        state,
    }
}
