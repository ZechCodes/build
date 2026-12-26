//! Terminal and session frames that read published leaves keep answering
//! while a legacy whole-device writer waits behind a narrow holder (#158 S7).
use super::*;
use crate::app::rpc::dispatch_frame_for_test;
use crate::app::scopes::legacy_waiter::with_device_waiter_behind_narrow;
use crate::app::AppMutex;
use crate::app::PeersSlot;
use crate::transport::Frame;

struct Fixture {
    _dir: tempfile::TempDir,
    repo: PathBuf,
    state: Arc<AppMutex>,
    _handler: FrameHandler,
    peers: Arc<PeersSlot>,
}

impl Fixture {
    fn new() -> Self {
        let (dir, repo) = init_repo();
        let (state, handler) = shared_state_and_handler(&repo, dir.path());
        let peers = state.lock().unwrap().peers_slot();
        Self {
            _dir: dir,
            repo,
            state,
            _handler: handler,
            peers,
        }
    }

    fn root(&self) -> PathBuf {
        AppState::canonical_root(&self.repo)
    }

    fn with_shell(self) -> Self {
        let root = self.root();
        self.state.lock().unwrap().session_registry.test_insert_tab(
            TabKey {
                root: root.clone(),
                tab_id: "term-1".to_string(),
            },
            gated_tab(&root, TabRole::Shell, GatedHarness::new()),
        );
        self
    }

    fn project(&self) -> String {
        self.state.lock().unwrap().project_at(0).id.clone()
    }

    /// Dispatch `frame` while a device writer is queued behind a narrow hold.
    fn behind_waiter(&self, sender: SessionSender, frame: Frame) -> Value {
        let state = Arc::clone(&self.state);
        let peers = Arc::clone(&self.peers);
        with_device_waiter_behind_narrow(&self.state, move || {
            dispatch_frame_for_test(
                &state,
                &peers,
                sender,
                frame,
                FrameClock::new().frame("legacy.off_mutex"),
            )
        })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_hello_answers_while_a_device_writer_waits() {
    let f = Fixture::new();
    let greeted = f.behind_waiter(
        SessionSender::detached("s-hello"),
        req("session.hello", json!({})),
    );
    assert_eq!(greeted["ok"], true, "{greeted}");
    assert_eq!(greeted["result"]["push_events"], true, "{greeted}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn term_input_answers_while_a_device_writer_waits() {
    let f = Fixture::new().with_shell();
    let typed = f.behind_waiter(
        SessionSender::detached("s-input"),
        req(
            "term.input",
            json!({ "term_id": "term-1", "data": b64encode(b"ls\r") }),
        ),
    );
    assert_eq!(typed["ok"], true, "{typed}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn term_resize_answers_while_a_device_writer_waits() {
    let f = Fixture::new().with_shell();
    let resized = f.behind_waiter(
        SessionSender::detached("s-resize"),
        req(
            "term.resize",
            json!({ "term_id": "term-1", "cols": 100, "rows": 30 }),
        ),
    );
    assert_eq!(resized["ok"], true, "{resized}");
    assert_eq!(resized["result"]["live"], true, "{resized}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn term_ack_answers_while_a_device_writer_waits() {
    let f = Fixture::new().with_shell();
    let acked = f.behind_waiter(
        SessionSender::detached("s-ack"),
        req("term.ack", json!({ "term_id": "term-1", "cursor": 0 })),
    );
    assert_eq!(acked["ok"], true, "{acked}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unknown_term_id_is_refused_while_a_device_writer_waits() {
    let f = Fixture::new();
    let typed = f.behind_waiter(
        SessionSender::detached("s-unknown"),
        req(
            "term.input",
            json!({ "term_id": "term-9", "data": b64encode(b"ls\r") }),
        ),
    );
    assert_eq!(typed["ok"], false, "{typed}");
    assert!(
        typed["error"].to_string().contains("unknown term_id"),
        "{typed}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn term_attach_answers_while_a_device_writer_waits() {
    let f = Fixture::new().with_shell();
    let (sender, _pushes, _key) = SessionSender::observable("s-attach");
    let attached = f.behind_waiter(sender, req("term.attach", json!({ "term_id": "term-1" })));
    assert_eq!(attached["ok"], true, "{attached}");
    assert_eq!(attached["result"]["term_id"], "term-1", "{attached}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scoped_term_attach_answers_while_a_device_writer_waits() {
    let f = Fixture::new().with_shell();
    let project = f.project();
    let (sender, _pushes, _key) = SessionSender::observable("s-attach-scoped");
    let attached = f.behind_waiter(
        sender,
        req(
            "term.attach",
            json!({ "term_id": "term-1", "project_id": project }),
        ),
    );
    assert_eq!(attached["ok"], true, "{attached}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn close_frame_answers_while_a_device_writer_waits() {
    let f = Fixture::new().with_shell();
    let (sender, _pushes, _key) = SessionSender::observable("s-closing");
    let screens = f.state.lock().unwrap().session_registry.screen_handles();
    let [screen] = screens.as_slice() else {
        panic!("one shell screen: {}", screens.len());
    };
    screen.attach(&sender, None);
    assert_eq!(screen.attached(), 1);
    let closed = f.behind_waiter(
        sender,
        Frame {
            frame_type: crate::transport::CLOSE_FRAME_TYPE.into(),
            ..req("", json!({}))
        },
    );
    assert_eq!(closed["ok"], true, "{closed}");
    assert_eq!(
        screen.attached(),
        0,
        "the closed session left the screen off the published tab index"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_cleanup_returns_while_a_device_writer_waits() {
    let f = Fixture::new().with_shell();
    let state = Arc::clone(&f.state);
    let reaped = with_device_waiter_behind_narrow(&f.state, move || {
        AppState::reap_orphaned_terminals_with_probe(&state, |_| false)
    });
    // Busy is a skipped tick; a later tick still reaps the vanished root.
    assert!(reaped.is_empty(), "{reaped:?}");
    assert_eq!(first_reap(&f.state), vec!["term-1".to_string()]);
}

/// Tick until one reaps. The change bus's flush can hold the device for a
/// moment, and a tick that meets it is skipped like any other busy one.
fn first_reap(state: &Arc<AppMutex>) -> Vec<String> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let reaped = AppState::reap_orphaned_terminals_with_probe(state, |_| false);
        if !reaped.is_empty() || Instant::now() >= deadline {
            return reaped;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}
