//! What a client reads about voice while it connects: the Opening offers it,
//! and the greeting that follows on the same Opening does not name it.
//!
//! `spa/test/voiceOfferWire.test.js` runs this by name and connects the app on
//! the two replies it prints.
use super::*;
use crate::app::{AppMutex, AppState};
use crate::harness::HarnessContext;

const PRINT_REPLIES: &str = "BUILD_PRINT_VOICE_REPLIES";

#[tokio::test]
async fn voice_is_offered_by_the_opening_and_not_by_the_greeting_after_it() {
    let directory = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(directory.path()).unwrap();
    let context = HarnessContext::resolved(root.join("mcp.sock"), root.clone()).unwrap();
    let state = AppState::new_unrooted_configured(root.join("worktrees"), "main", true, context)
        .with_task_store(root.join("store"))
        .unwrap();
    let handler = AppState::handler(Arc::new(AppMutex::new(state)));
    let voice = Arc::new(crate::voice::VoiceService::for_test(1024));
    let runtime = runtime_with(ExecutionService::new(handler), verifier(authority()))
        .with_voice(Some(voice.clone()));
    let app = runtime.router();

    let opening = opened(&app).await;
    let session_id = opening["session_id"].as_str().unwrap();
    let subscription = subscription(&app, session_id).await;
    let mut events = stream(&app, session_id, &subscription).await;
    assert_eq!(next_event(&mut events).await.0, "hello");
    let (status, reply) = greeting_request(&app, session_id, Some(&subscription)).await;

    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(
        opening["greeting"]["voice"]["model"],
        voice.legacy_model().unwrap()
    );
    assert_eq!(opening["transport"]["voice_websocket"]["version"], 1);
    let greeting = &reply["result"];
    assert_eq!(
        greeting["bridge_epoch"],
        opening["greeting"]["bridge_epoch"]
    );
    assert!(greeting.get("voice").is_none(), "{greeting}");
    if std::env::var_os(PRINT_REPLIES).is_some() {
        let replies = json!({"opening": opening, "greeting": reply});
        println!("BUILD_VOICE_REPLIES={replies}");
    }
    runtime.shutdown();
}
