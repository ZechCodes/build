use super::*;
use crate::app::snapshot_projection::work_counts;
use crate::reclaim::LifecycleRecord;
use crate::tracker::{Actor, Task, TaskEvent, TaskEventKind};
use std::sync::{mpsc, Barrier};
use std::time::{Duration, Instant};

const WORKSPACES: usize = 30;
const TASKS: usize = 2_500;
const WATCHED: usize = 250;
// Leave headroom around the measured daily workload for scheduling noise.
// The separate render count still limits the work to the affected rows.
const BUDGET: Duration = Duration::from_millis(200);

struct Board {
    _directory: tempfile::TempDir,
    state: Arc<AppMutex>,
    project: String,
    workspaces: Vec<String>,
    linked_tasks: Vec<String>,
}

impl Board {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(directory.path()).unwrap();
        let (mut app, project) = tracked_with_origin(&root);
        let workspaces: Vec<_> = (0..WORKSPACES)
            .map(|index| workspace(&mut app, &project, &format!("quiet-{index:02}")))
            .collect();
        for id in &workspaces {
            app.workspace_lifecycle.insert(
                id.clone(),
                LifecycleRecord {
                    idle: true,
                    last_activity_ms: Some(now_ms()),
                    holds: vec!["task_open".into()],
                    ..LifecycleRecord::default()
                },
            );
        }
        let key = app.tracker_project_path(&project).unwrap();
        let now = crate::store::now_rfc3339();
        let mut linked_tasks = Vec::new();
        let drafts = (0..TASKS).map(|index| {
            let mut task = Task::drafted(&key, &format!("Task {index}"), Actor::User, &now);
            task.watched = index < WATCHED;
            if let Some(id) = workspaces.get(index) {
                linked_tasks.push(task.id.clone());
                task.links.workspace_ids.push(id.clone());
            }
            let created = TaskEvent::new(
                &task.id,
                Actor::User,
                TaskEventKind::Created,
                Value::Null,
                &now,
            );
            (task, vec![created])
        });
        app.tracker_store()
            .unwrap()
            .seed_tracker_tasks_with_activity_for_test(drafts)
            .unwrap();
        let admission: Vec<_> = linked_tasks
            .iter()
            .map(|id| (id.clone(), key.clone()))
            .collect();
        app.publish_task_admission(&admission);
        super::super::project_agent::project_agent(&mut app, &project);
        app.initialize_snapshot_projection();
        app.initialize_read_context();
        Self {
            _directory: directory,
            state: app.shared(),
            project,
            workspaces,
            linked_tasks,
        }
    }

    fn digest_with_reader(&self, at: i64) -> (Duration, Duration, work_counts::Counts) {
        let start = Barrier::new(2);
        std::thread::scope(|scope| {
            let (done, finished) = mpsc::channel::<()>();
            let reader_start = &start;
            let reader = scope.spawn(move || {
                reader_start.wait();
                let mut longest = Duration::ZERO;
                loop {
                    let read = Instant::now();
                    let reply = call(
                        &self.state,
                        "tasks.get",
                        json!({"task_id": self.linked_tasks[0]}),
                    );
                    longest = longest.max(read.elapsed());
                    assert_eq!(reply["ok"], true, "{reply:?}");
                    if finished.try_recv() != Err(mpsc::TryRecvError::Empty) {
                        return longest;
                    }
                    std::thread::yield_now();
                }
            });
            start.wait();
            let began = Instant::now();
            let (_, work) = work_counts::measure(|| {
                AppState::sweep_idle_digests(&self.state, at, &impatient());
            });
            let elapsed = began.elapsed();
            drop(done);
            (elapsed, reader.join().unwrap(), work)
        })
    }

    fn verify_first_digest(&self, day: i64) {
        let notices = project_agent_notices(&self.state, &self.project);
        assert_eq!(notices.len(), 1, "{notices:?}");
        let snapshot = self.state.lock().unwrap().read_view.load();
        let board = snapshot.get("board.list", "").unwrap();
        let inbox = board["items"].as_array().unwrap();
        assert_eq!(
            inbox
                .iter()
                .filter(|row| row["kind"] == "tracker_task")
                .count(),
            WATCHED
        );
        let lifecycle = self
            .state
            .lock()
            .unwrap()
            .tracker_store()
            .unwrap()
            .load_workspace_lifecycle()
            .unwrap();
        for (index, (workspace, task)) in self.workspaces.iter().zip(&self.linked_tasks).enumerate()
        {
            assert!(notices[0].contains(&format!(
                "quiet-{index:02} ({workspace}): #{} Task {index} (Backlog)",
                index + 1
            )));
            let events = timeline_kinds(&self.state, task);
            assert_eq!(events.len(), 1, "{events:?}");
            assert_eq!(events[0]["kind"], "workspace_idle");
            assert_eq!(events[0]["actor"], json!({"kind": "build"}));
            assert_eq!(events[0]["payload"]["workspace_id"], *workspace);
            assert_eq!(lifecycle[workspace].noticed_at_ms, Some(day));
            let row = inbox.iter().find(|row| row["task_id"] == *task).unwrap();
            assert_eq!(row["last_event"]["actor"], "Build");
            assert_eq!(row["unread"], 0);
        }
    }

    fn verify_repeat_digest(&self, day: i64) {
        for at in [day + 1, day + DAY_MS] {
            AppState::sweep_idle_digests(&self.state, at, &impatient());
        }
        assert_eq!(project_agent_notices(&self.state, &self.project).len(), 2);
        for task in &self.linked_tasks {
            assert_eq!(timeline_kinds(&self.state, task).len(), 1);
        }
    }
}

#[test]
fn workspace_digest_keeps_a_large_board_responsive() {
    let board = Board::new();
    let explicit = Instant::now();
    let refused = call(
        &board.state,
        "workspace.reclaim",
        json!({"workspace_id": board.workspaces[0]}),
    );
    eprintln!(
        "explicit reclaim admission {:?}: {refused}",
        explicit.elapsed()
    );
    assert_eq!(refused["ok"], false, "{refused}");
    let day = quiet_day();
    let holds = board.state.capture_app_holds("workspace.reclaim.digest");
    let (elapsed, read, work) = board.digest_with_reader(day);
    let (acquisitions, held, longest) = holds.selected.summary();
    eprintln!(
        "workspace digest {elapsed:?}, {acquisitions} holds totaling {held:?} (max {longest:?}), \
         competing task read {read:?}, {work:?}"
    );
    board.verify_first_digest(day);
    board.verify_repeat_digest(day);
    profile_successful_reclaim(&board);
    assert!(
        acquisitions > 0 && longest < BUDGET && read < BUDGET,
        "digest lock {longest:?}, read {read:?}"
    );
    assert!(work.watched_tasks <= WORKSPACES, "{work:?}");
}

fn profile_successful_reclaim(board: &Board) {
    finish(&board.state, &board.linked_tasks[0]);
    let params = json!({"workspace_id": board.workspaces[0]});
    let start = Instant::now();
    let (answer, job) = board
        .state
        .lock()
        .unwrap()
        .dispatch_deferring("workspace.reclaim", &params);
    eprintln!("explicit reclaim reservation {:?}", start.elapsed());
    answer.unwrap();
    let mut job = job.unwrap();
    for stage in ["initial probe", "final probe", "removal"] {
        let measured = job.run();
        let start = Instant::now();
        let next = board.state.lock().unwrap().apply_deferred_stage(
            "workspace.reclaim",
            &params,
            measured,
        );
        eprintln!("explicit reclaim {stage} settlement {:?}", start.elapsed());
        match next {
            DeferredNext::Again(next) => job = next,
            DeferredNext::Answered(answer) => {
                answer.unwrap();
                assert_eq!(stage, "removal");
                return;
            }
        }
    }
    panic!("reclaim did not finish");
}
