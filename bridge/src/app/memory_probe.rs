//! Synthetic inputs for the standalone allocator probe. No daemon, store, Git,
//! authentication, socket, or configuration is initialized here.
use super::board_index::{DiffCache, DiffCacheEntry};
use super::read_view::{history::SharedHistory, ReadViewSlot, SharedJson, SnapshotDelta};
use crate::diff::DiffStat;
use crate::thread::{Thread, ThreadEventKind};
use serde_json::{json, Value};
use std::hint::black_box;
use std::sync::mpsc;
use std::time::{Duration, Instant};

const WORKERS: usize = 239;
const CONCURRENT: usize = 12;
const CONVERSATIONS: usize = 200;
const TASKS: usize = 700;
const WORKTREES: usize = 190;
const NOW: &str = "2026-01-01T00:00:00Z";
const TASK_METHOD: &str = "tracker.task.get";
const PARAGRAPH: &str =
    "Synthetic implementation note with a plain text description and a checklist.\n";

#[derive(serde::Serialize)]
struct Reply {
    history: Value,
    tasks: Vec<Value>,
    board: Option<Value>,
}

fn prose(bytes: usize) -> String {
    let mut text = PARAGRAPH.repeat(bytes.div_ceil(PARAGRAPH.len()));
    text.truncate(bytes);
    text
}

fn conversation(index: usize) -> Thread {
    let mut thread = Thread::for_agent(&format!("probe-agent-{index}"));
    for turn in 0..25 + index % 26 {
        thread.post_user(prose(256 + 128 * (turn % 6)), None, NOW);
        thread.push_event(
            ThreadEventKind::ToolUse,
            Some(prose(96 + 64 * (turn % 8))),
            None,
            None,
            NOW,
        );
        thread.push_event(
            ThreadEventKind::ToolResult,
            Some(prose(256 + 96 * (turn % 16))),
            None,
            None,
            NOW,
        );
        let reply_bytes = if (index + turn).is_multiple_of(13) {
            12_288
        } else {
            640 + 256 * (turn % 14)
        };
        thread.post_agent(prose(reply_bytes), None, NOW);
    }
    thread
}

fn task_id(index: usize) -> String {
    format!("probe-task-{index}")
}

fn install_tasks(slot: &ReadViewSlot, scale: usize) {
    let mut delta = SnapshotDelta::new(slot.next_version());
    for index in 0..TASKS * scale {
        let id = task_id(index);
        delta = delta.put(
            TASK_METHOD,
            &id,
            json!({"task_id":id,"title":"Synthetic task","status":"in_progress",
                "body":prose(384 + index % 8 * 256),"updated_at":NOW,
                "labels":["probe", "synthetic"]}),
        );
    }
    assert!(slot.publish_delta(delta));
}

fn diff_cache(count: usize, start: usize) -> (DiffCache, Vec<SharedJson>) {
    let mut cache = DiffCache::default();
    let now = Instant::now();
    let mut rows = Vec::with_capacity(count);
    for index in start..start + count {
        let run = format!("probe-run-{index}");
        let stat = DiffStat {
            files_changed: index % 32,
            insertions: index % 900,
            deletions: index % 450,
        };
        let summary = json!({"branch":format!("probe-branch-{index}"),
            "files_changed":stat.files_changed,"insertions":stat.insertions,
            "deletions":stat.deletions,"uncommitted":stat.to_json()});
        cache.store_entry_for_adapter(
            DiffCacheEntry::RunStat {
                run_id: run.clone(),
                stat: summary,
            },
            now,
        );
        rows.push(SharedJson::value(json!({"run_id":run,
            "stat":cache.run_stat(&run).unwrap().value})));
    }
    (cache, rows)
}

fn publish_reply(slot: &ReadViewSlot, seed: &Thread, round: usize) {
    let mut thread = seed.clone();
    thread.advance_sequence_to(seed.last_sequence() + round as u64);
    thread.post_agent(prose(1024 + 64 * (round % 8)), None, NOW);
    slot.publish_current(|view, version| {
        let id = &thread.agent.id;
        let history = view.history(id).unwrap().updated(&thread);
        Some(SnapshotDelta::new(version).put_history(id, history))
    });
}

fn rebuild_candidate(threads: &[Thread], start: usize, count: usize) -> ReadViewSlot {
    let candidate = ReadViewSlot::default();
    let mut delta = SnapshotDelta::new(candidate.next_version());
    for offset in 0..count {
        let thread = &threads[(start + offset) % threads.len()];
        delta = delta.put_history(&thread.agent.id, SharedHistory::warm(thread, None).unwrap());
    }
    assert!(candidate.publish_delta(delta));
    candidate
}

fn exercise(slot: &ReadViewSlot, threads: &[Thread], worker: usize, round: usize, scale: usize) {
    let source_index = (worker * 7 + round * 17) % threads.len();
    let source = &threads[source_index];
    let view = slot.load();
    // A small fraction of requests take the large history path or need a warm
    // history. Most render a bounded conversation page from the immutable view.
    let shape = (worker + round) % 16;
    let params = if shape < 2 {
        Value::Null
    } else {
        json!({"thread_limit": 40 + shape * 4})
    };
    let candidate =
        (shape < 4).then(|| rebuild_candidate(threads, source_index, (shape + 2) * scale));
    let page = view.history(&source.agent.id).unwrap().render(&params);
    let task_start = (worker * 31 + round * 13) % (TASKS * scale);
    let task_page = (0..16 + shape)
        .map(|offset| {
            view.get_owned(
                TASK_METHOD,
                &task_id((task_start + offset) % (TASKS * scale)),
            )
            .unwrap()
        })
        .collect::<Vec<_>>();
    let (cache, worktrees) = diff_cache(8 + shape, worker * 64 + round);
    let reply = Reply {
        history: page,
        tasks: task_page,
        board: (shape < 3)
            .then(|| view.get_owned("board.list", ""))
            .flatten(),
    };
    black_box(serde_json::to_vec(&reply).unwrap());
    black_box((candidate, cache, worktrees));
    if worker.is_multiple_of(20) {
        publish_reply(slot, &threads[worker / 20 * 13], round);
    }
}

fn work_round(workers: &[mpsc::SyncSender<usize>], completed: &mpsc::Receiver<()>, round: usize) {
    for batch in workers.chunks(CONCURRENT) {
        for worker in batch {
            worker.send(round).unwrap();
        }
        for _ in batch {
            completed
                .recv_timeout(Duration::from_secs(30))
                .expect("probe batch settled");
        }
    }
}

/// Report comparable quiescent checkpoints between equal batches of work.
/// `trim` is the diagnostic after the main measurements, with the fixture live.
pub fn run(
    rounds: usize,
    scale: usize,
    followup_rounds: usize,
    mut sample: impl FnMut(&str, usize),
    trim: impl FnOnce(),
) {
    assert!((1..=4).contains(&scale) && (1..=100).contains(&rounds));
    assert!(followup_rounds <= 24);
    let final_round = rounds + followup_rounds;
    sample("start", 0);
    let threads = (0..CONVERSATIONS * scale)
        .map(conversation)
        .collect::<Vec<_>>();
    sample("threads_seeded", 0);
    let slot = ReadViewSlot::default();
    let mut delta = SnapshotDelta::new(slot.next_version());
    for thread in &threads {
        delta = delta.put_history(&thread.agent.id, SharedHistory::warm(thread, None).unwrap());
    }
    assert!(slot.publish_delta(delta));
    sample("history_published", 0);
    install_tasks(&slot, scale);
    sample("tasks_published", 0);
    let (board, rows) = diff_cache(WORKTREES * scale, 0);
    assert!(
        slot.publish_delta(SnapshotDelta::new(slot.next_version()).put_shared(
            "board.list",
            "",
            SharedJson::object([("runs".into(), SharedJson::array(rows))]),
        ))
    );
    sample("fixture_ready", 0);

    std::thread::scope(|scope| {
        let (done, completed) = mpsc::channel();
        let mut workers = Vec::new();
        for id in 0..WORKERS {
            let (start, assigned) = mpsc::sync_channel(0);
            workers.push(start);
            let done = done.clone();
            let slot = &slot;
            let threads = &threads;
            std::thread::Builder::new()
                .stack_size(512 * 1024)
                .spawn_scoped(scope, move || {
                    for round in assigned {
                        exercise(slot, threads, id, round, scale);
                        done.send(()).unwrap();
                    }
                })
                .expect("start a probe worker");
        }
        drop(done);
        sample("parked", 0);
        for round in 1..=rounds {
            work_round(&workers, &completed, round);
            sample("round", round);
        }
        sample("before_idle", rounds);
        std::thread::sleep(Duration::from_secs(3));
        sample("idle_3s", rounds);
        std::thread::sleep(Duration::from_secs(9));
        sample("plateau", rounds);
        if followup_rounds > 0 {
            sample("post_start", rounds);
            for round in rounds + 1..=final_round {
                work_round(&workers, &completed, round);
                sample("post_round", round);
            }
            sample("after_post", final_round);
        }
        trim();
        sample("trimmed", final_round);
    });
    sample("workers_exited", final_round);
    drop((board, slot, threads));
    sample("fixture_dropped", final_round);
}
