//! The agent's answer never waits for SQLite or for a change subscription.
//! One FIFO per store keeps the first handoff time even under writer contention.
use super::AppState;
use crate::changes::ChangeBus;
use crate::store::{now_rfc3339, Store, StoreError};
use crate::tracker::Actor;
use serde_json::json;
use std::sync::{mpsc, Arc};

#[derive(Clone, Default)]
pub(super) struct CommentReads(Option<Arc<Worker>>);

struct Worker {
    sender: mpsc::Sender<Job>,
    thread: Option<std::thread::JoinHandle<()>>,
}

// Only the final owner waits. Drain accepted reads and release the SQLite
// connection before the store can be restored or reopened at the same path.
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.sender.send(Job::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

enum Job {
    Read(Batch),
    Stop,
    #[cfg(test)]
    Flush(mpsc::Sender<()>),
}

struct Batch {
    project: String,
    task: String,
    agent: String,
    name: String,
    at: String,
    evidence: Evidence,
}

enum Evidence {
    Complete(Vec<String>),
    Excerpts(Vec<(String, String)>),
    Verdict { comment: String, operation: String },
}

impl CommentReads {
    pub(super) fn start(store: Store, changes: Arc<ChangeBus>) -> Result<Self, String> {
        let (send, receive) = mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("comment-reads".into())
            .spawn(move || {
                for job in receive {
                    match job {
                        Job::Stop => break,
                        Job::Read(batch) => {
                            if let Err(error) = batch.save(&store, &changes) {
                                eprintln!("record comment reads: {error}");
                            }
                        }
                        #[cfg(test)]
                        Job::Flush(reply) => {
                            let _ = reply.send(());
                        }
                    }
                }
            })
            .map_err(|error| format!("start comment reader: {error}"))?;
        Ok(Self(Some(Arc::new(Worker {
            sender: send,
            thread: Some(thread),
        }))))
    }

    pub(super) fn record(
        &self,
        project: &str,
        task: &str,
        agent: &str,
        name: &str,
        ids: Vec<String>,
    ) {
        if !ids.is_empty() {
            self.enqueue(project, task, agent, name, Evidence::Complete(ids));
        }
    }

    pub(super) fn record_excerpts(
        &self,
        project: &str,
        task: &str,
        agent: &str,
        name: &str,
        rows: Vec<(String, String)>,
    ) {
        if !rows.is_empty() {
            self.enqueue(project, task, agent, name, Evidence::Excerpts(rows));
        }
    }

    fn enqueue(&self, project: &str, task: &str, agent: &str, name: &str, evidence: Evidence) {
        let Some(worker) = &self.0 else { return };
        let batch = Batch {
            project: project.into(),
            task: task.into(),
            agent: agent.into(),
            name: name.into(),
            at: now_rfc3339(),
            evidence,
        };
        if worker.sender.send(Job::Read(batch)).is_err() {
            eprintln!("comment read worker stopped");
        }
    }

    #[cfg(test)]
    pub(super) fn flush_for_test(&self) {
        let (reply, done) = mpsc::channel();
        self.0
            .as_ref()
            .unwrap()
            .sender
            .send(Job::Flush(reply))
            .unwrap();
        done.recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
    }
}

impl Batch {
    fn save(mut self, store: &Store, changes: &ChangeBus) -> Result<(), StoreError> {
        let ids = match self.evidence {
            Evidence::Complete(ids) => ids,
            Evidence::Excerpts(rows) => store.complete_comment_excerpts(&self.task, &rows)?,
            Evidence::Verdict { comment, operation } => {
                let Some(delivery) = store.load_review_verdict_delivery(&comment)? else {
                    return Ok(());
                };
                if delivery.operation_id != operation
                    || delivery.recipient_agent_id.as_ref() != Some(&self.agent)
                {
                    return Ok(());
                }
                self.task = delivery.task_id;
                vec![comment]
            }
        };
        let changed =
            store.record_comment_reads(&self.task, &self.agent, &self.name, &self.at, &ids)?;
        if !changed.is_empty() {
            changes.note_comment_reads(
                &self.project,
                json!({
                    "task_id":self.task, "comment_ids":changed,
                    "reader":{"agent_id":self.agent,"name":self.name,"read_at":self.at},
                }),
            );
        }
        Ok(())
    }
}

impl AppState {
    pub(super) fn delivered_comments(
        &self,
        owner: &str,
        agent: &str,
        committed: &crate::store::CommittedThreadItems,
    ) {
        use crate::thread::{MessageDeliveryStatus, ThreadItem};
        let mut tasks = std::collections::BTreeMap::<&str, Vec<_>>::new();
        for item in &committed.items {
            let ThreadItem::Message(message) = item else {
                continue;
            };
            if !matches!(
                message.delivery_status,
                Some(MessageDeliveryStatus::Sent | MessageDeliveryStatus::Seen)
            ) {
                continue;
            }
            for source in &message.comment_sources {
                if let Some(text) = message.body.get(source.bytes.clone()) {
                    tasks
                        .entry(&source.task_id)
                        .or_default()
                        .push((source.comment_id.clone(), text.to_owned()));
                }
            }
        }
        for (task, rows) in tasks {
            let Some(project) = self.projects.project_id_of(owner) else {
                continue;
            };
            let name = self
                .actor_words(&Actor::Agent {
                    agent_id: agent.to_owned(),
                })
                .to_agent;
            self.comment_reads
                .record_excerpts(project, task, agent, &name, rows);
        }
    }

    /// A verdict carries the complete reason, even over multiple message
    /// parts. The remaining batch comments are anchors only.
    pub(super) fn delivered_verdict(&self, owner: &str, agent: &str, operation: &str) {
        let Some((comment, _)) = operation
            .strip_prefix("review-verdict:")
            .and_then(|id| id.rsplit_once(':'))
        else {
            return;
        };
        let Some(project) = self.projects.project_id_of(owner) else {
            return;
        };
        let name = self
            .actor_words(&Actor::Agent {
                agent_id: agent.to_owned(),
            })
            .to_agent;
        self.comment_reads.enqueue(
            project,
            "",
            agent,
            &name,
            Evidence::Verdict {
                operation: operation.to_owned(),
                comment: comment.to_owned(),
            },
        );
    }
}

#[test]
fn comment_reads_release_the_store_on_last_owner_drop() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let changes = ChangeBus::new(std::time::Duration::from_millis(10));
    let worker_bus = Arc::downgrade(&changes);
    let reads = CommentReads::start(store, changes).unwrap();
    let control = reads.clone();
    drop(reads);
    control.flush_for_test();
    control.record("project", "task", "agent", "Reader", vec!["comment".into()]);
    drop(control);
    assert!(
        worker_bus.upgrade().is_none(),
        "receipt worker outlived its owners"
    );
}
