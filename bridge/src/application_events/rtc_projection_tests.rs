use super::*;
use std::sync::atomic::AtomicUsize;

#[derive(Default)]
struct TaskReader {
    revision: AtomicUsize,
    reads: AtomicUsize,
    valid: AtomicBool,
}

impl TaskReader {
    fn source(self: &Arc<Self>) -> ReadView {
        let reader = self.clone();
        Arc::new(move |_| {
            reader.reads.fetch_add(1, Ordering::Relaxed);
            let revision = reader.revision.load(Ordering::Relaxed);
            let view = Snapshot::task(&json!({
                "status":"ok", "cursor":format!("revision-{revision}"),
                "records":[{"kind":"task_head","row":{"task":{"id":"t"},
                    "timeline":[{"id":"comment","body":format!("Comment {revision}")}]}}],
            }))?;
            let authority = reader.clone();
            Some(ReadSnapshot::new(view, move || {
                authority.valid.load(Ordering::Relaxed)
            }))
        })
    }

    fn at(&self, revision: usize) {
        self.revision.store(revision, Ordering::Relaxed);
    }
}

fn watch(id: &str, database: &str, read: &ReadView) -> Projection {
    Projection::new(
        id.into(),
        Target::Task {
            task_id: "t".into(),
        },
        None,
        Some(database.into()),
        Some(read.clone()),
    )
}

fn update() -> Value {
    json!({"type":"changes","items":[{"entity_id":"project","tasks":{"task_ids":["t"]}}]})
}

#[test]
fn application_event_batch_reads_once_with_independent_watch_cursors() {
    let reader = Arc::new(TaskReader::default());
    reader.valid.store(true, Ordering::Relaxed);
    let source = reader.source();
    reader.at(1);
    let first = watch("first", "db", &source);
    reader.at(2);
    let second = watch("second", "db", &source);
    reader.at(3);

    let payload = update();
    let mut batch = BatchViews::default();
    let a = first.prepare(&payload, &mut batch).unwrap();
    let b = second.prepare(&payload, &mut batch).unwrap();
    assert_eq!(
        reader.reads.load(Ordering::Relaxed),
        3,
        "two initial cursors and one shared refresh"
    );
    assert_eq!(
        (a["subscription"].as_str(), a["before"].as_str()),
        (Some("first"), Some("revision-1"))
    );
    assert_eq!(
        (b["subscription"].as_str(), b["before"].as_str()),
        (Some("second"), Some("revision-2"))
    );
    assert_eq!(a["after"], "revision-3");
    assert_eq!(b["after"], a["after"]);
    assert_eq!(a["data"]["items"][0]["body"], "Comment 3");
    assert_eq!(b["data"], a["data"]);

    reader.at(4);
    let next = first.prepare(&payload, &mut BatchViews::default()).unwrap();
    assert_eq!(next["after"], "revision-4");
    assert_eq!(reader.reads.load(Ordering::Relaxed), 4);
}

#[test]
fn application_event_batch_is_scoped_to_the_reader_and_database_and_rechecks_authority() {
    let reader = Arc::new(TaskReader::default());
    reader.valid.store(true, Ordering::Relaxed);
    reader.at(1);
    let source = reader.source();
    let unrelated_source = reader.source();
    let watches = [
        watch("first", "db", &source),
        watch("second", "db", &source),
        watch("database", "another-db", &source),
        watch("reader", "db", &unrelated_source),
    ];
    reader.at(2);
    let mut batch = BatchViews::default();
    let payload = update();
    for watch in [&watches[0], &watches[2], &watches[3]] {
        assert_eq!(
            watch.prepare(&payload, &mut batch).unwrap()["after"],
            "revision-2"
        );
    }
    assert_eq!(
        reader.reads.load(Ordering::Relaxed),
        7,
        "four seeds and three separate refreshes"
    );
    reader.valid.store(false, Ordering::Relaxed);
    let retired = watches[1].prepare(&payload, &mut batch).unwrap();
    assert!(retired.get("data").is_none(), "{retired}");
    assert_eq!(reader.reads.load(Ordering::Relaxed), 7);
}
