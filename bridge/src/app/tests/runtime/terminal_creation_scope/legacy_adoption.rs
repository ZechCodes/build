use super::*;
use crate::app::device_lifecycle::AdoptionPhase;
use crate::app::AppMutex;
use crate::execution::dispatch::Dispatcher;
use crate::execution::session::Opening;
use std::sync::mpsc;

enum Event {
    Marker,
    Reconcile,
    Settled,
    Reply(Value),
}

struct LegacyShell {
    _dir: tempfile::TempDir,
    app: Arc<AppMutex>,
    handler: FrameHandler,
    dispatcher: Arc<Dispatcher>,
    shell: Value,
    workspace: String,
    store: crate::store::Store,
}

impl LegacyShell {
    fn new() -> Self {
        let (dir, repo) = init_repo();
        let (app, handler) = shared_qa_state_and_handler(&repo, dir.path());
        let (project, store) = {
            let app = app.lock().unwrap();
            (app.project_at(0).id.clone(), app.store.clone().unwrap())
        };
        let shell = call(&handler, "term.create", json!({"project_id":project}));
        assert_eq!(shell["ok"], true, "{shell}");
        let workspace = format!("legacy-{project}");
        {
            let mut app = app.lock().unwrap();
            app.workspaces.remove_staged_adoption(&workspace);
            app.publish_snapshot_projection();
            assert!(app.workspaces.get(&workspace).is_none());
        }
        Self {
            _dir: dir,
            app,
            dispatcher: Arc::new(Dispatcher::new(handler.clone())),
            handler,
            shell,
            workspace,
            store,
        }
    }

    fn observe(
        &self,
        marker: OffLockGate,
        reconcile: Option<OffLockGate>,
    ) -> (mpsc::Sender<Event>, mpsc::Receiver<Event>) {
        let (events, received) = mpsc::channel();
        let writes = events.clone();
        self.app.lock().unwrap().terminal_adoption_observer = Some(Arc::new(move |phase| {
            let (event, gate) = match phase {
                AdoptionPhase::Marker => (Event::Marker, Some(&marker)),
                AdoptionPhase::Reconcile => (Event::Reconcile, reconcile.as_ref()),
                AdoptionPhase::Settled => (Event::Settled, None),
            };
            let _ = writes.send(event);
            if let Some(gate) = gate {
                gate.arrive();
            }
        }));
        (events, received)
    }

    fn submit(&self, method: &str, events: mpsc::Sender<Event>) {
        let sender = SessionSender::legacy(
            "legacy-adoption",
            Opening::new(),
            Arc::new(move |reply| {
                if reply["id"] == "1" {
                    let _ = events.send(Event::Reply(reply));
                }
                true
            }),
        );
        let frame = req(
            method,
            json!({"workspace_id":self.workspace, "term_id":self.shell["result"]["term_id"]}),
        );
        let dispatcher = self.dispatcher.clone();
        tokio::spawn(async move {
            dispatcher.dispatch(sender, frame).await;
        });
    }

    fn assert_installed(&self, events: &mpsc::Receiver<Event>) {
        assert!(matches!(
            events.recv_timeout(PATIENCE).unwrap(),
            Event::Reconcile
        ));
        assert!(matches!(
            events.recv_timeout(PATIENCE).unwrap(),
            Event::Settled
        ));
        assert!(self
            .app
            .lock()
            .unwrap()
            .workspaces
            .get(&self.workspace)
            .is_some());
        assert_eq!(
            self.store.writer().device_registry_generation().unwrap(),
            None
        );
    }

    fn assert_shell_in_list(&self, event: Event) {
        let Event::Reply(reply) = event else {
            panic!("list attempted the marker before sending its reply");
        };
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(
            reply["result"]["terminals"][0]["term_id"],
            self.shell["result"]["term_id"]
        );
    }
}

impl Drop for LegacyShell {
    fn drop(&mut self) {
        let _ = call(
            &self.handler,
            "term.close",
            json!({"term_id":self.shell["result"]["term_id"]}),
        );
    }
}

const PATIENCE: Duration = Duration::from_secs(30);

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_terminal_list_answers_before_writer_and_reconciles_later() {
    list_with_held_writer(PATIENCE);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "nightly timing workflow runs on an isolated runner"]
async fn legacy_terminal_list_with_stalled_writer_finishes_within_100ms() {
    list_with_held_writer(Duration::from_millis(100));
}

fn list_with_held_writer(reply_deadline: Duration) {
    let fixture = LegacyShell::new();
    let (marker, marking) = OffLockGate::new();
    let (replies, events) = fixture.observe(marker, None);
    let first = {
        let _writer = fixture.store.writer_for_test();
        fixture.submit("term.list", replies);
        events.recv_timeout(reply_deadline)
    };
    fixture.assert_shell_in_list(first.expect("list should reply while the writer is held"));
    assert!(matches!(
        events.recv_timeout(PATIENCE).unwrap(),
        Event::Marker
    ));

    // The first adoption has reached its off-lock marker. Take the app guard
    // before the writer so a background reconciler can finish its own write.
    let app = fixture.app.lock().unwrap();
    let writer = fixture.store.writer_for_test();
    marking.release();
    let (overlap, received) = mpsc::channel();
    fixture.submit("term.list", overlap);
    let concurrent = received.recv_timeout(PATIENCE);
    let installed_before_mark = app.workspaces.get(&fixture.workspace).is_some();
    drop(writer);
    drop(app);
    fixture.assert_shell_in_list(
        concurrent.expect("a second list should reply while both guards are held"),
    );
    assert!(!installed_before_mark);
    fixture.assert_installed(&events);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_terminal_attach_waits_for_marker_but_replies_before_reconcile() {
    let fixture = LegacyShell::new();
    let (marker, marking) = OffLockGate::new();
    let (reconcile, reconciling) = OffLockGate::new();
    let (replies, events) = fixture.observe(marker, Some(reconcile));
    fixture.submit("term.attach", replies);
    assert!(matches!(
        events.recv_timeout(PATIENCE).unwrap(),
        Event::Marker
    ));
    let installed_before_mark = fixture
        .app
        .lock()
        .unwrap()
        .workspaces
        .get(&fixture.workspace)
        .is_some();
    // Attach has completed Device admission for the marker. From here the
    // test can stall the writer without waiting for another app reservation.
    let writer = fixture.store.writer_for_test();
    marking.release();
    let before_write = events.try_recv();
    drop(writer);
    let second = events.recv_timeout(PATIENCE).unwrap();
    reconciling.wait_for_arrival();
    let store = fixture.store.clone();
    let read_marker =
        tokio::task::spawn_blocking(move || store.writer().device_registry_generation().unwrap());
    let marked = tokio::time::timeout(PATIENCE, read_marker).await;
    reconciling.release();
    assert!(!installed_before_mark);
    assert!(matches!(before_write, Err(mpsc::TryRecvError::Empty)));
    assert!(
        marked
            .expect("the marker is readable while reconciliation is parked")
            .expect("the marker reader does not panic")
            .is_some(),
        "the reply must follow the durable marker"
    );
    let Event::Reply(reply) = second else {
        panic!("attach attempted to reconcile before sending its reply");
    };
    assert_eq!(reply["ok"], true, "{reply}");
    fixture.assert_installed(&events);
}
