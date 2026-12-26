//! Only the final, successful reply establishes what this agent was given.
//! Both the independent read service and deferred writes reach this boundary.
use super::ControlPlane;
use crate::app::comment_reads::CommentReads;
use serde_json::Value;

pub(super) struct Reader {
    agent: String,
    name: String,
    project: String,
    pub(super) confirm_output: bool,
}

impl Reader {
    /// The task_id on the outer frame is the session principal. Keep the
    /// committed name through a concurrent retirement, but grant no read
    /// until the ordinary session and result fences have all succeeded.
    pub(super) fn capture(plane: &ControlPlane, frame: &Value) -> Option<Self> {
        if !crate::mcp::may_return_comment(&frame["request"]) {
            return None;
        }
        let agent = frame["task_id"].as_str()?;
        let (project, name) = plane.owners.load().as_ref()?.comment_reader(agent)?;
        Some(Self {
            agent: agent.into(),
            name,
            project,
            confirm_output: frame["confirm_output"] == true,
        })
    }

    pub(super) fn pending(self, reply: &Value) -> Option<Pending> {
        if reply["ok"] != true {
            return None;
        }
        let evidence = evidence(&reply["result"])?;
        Some(Pending {
            reader: self,
            evidence,
        })
    }
}

// Never retain task bodies or a full response while the adapter flushes.
pub(super) struct Pending {
    reader: Reader,
    evidence: Evidence,
}

enum Evidence {
    Full { task: String, ids: Vec<String> },
    Excerpts(Vec<(String, String, String)>),
}

impl Pending {
    pub(super) fn delivered(self, reads: &CommentReads) {
        let reader = self.reader;
        match self.evidence {
            Evidence::Full { task, ids } => {
                reads.record(&reader.project, &task, &reader.agent, &reader.name, ids)
            }
            Evidence::Excerpts(rows) => {
                for (task, id, text) in rows {
                    reads.record_text(
                        &reader.project,
                        &task,
                        &reader.agent,
                        &reader.name,
                        &id,
                        &text,
                    );
                }
            }
        }
    }
}

fn evidence(result: &Value) -> Option<Evidence> {
    // get_task and assign_task (including retry) use the full timeline
    // projection. list_tasks hydrates timelines internally but returns none.
    if let Some(timeline) = result["timeline"].as_array() {
        let task = result["task"]["id"].as_str()?;
        let ids: Vec<_> = timeline
            .iter()
            .filter(|row| row["type"] == "comment" && row["task_id"] == task)
            .filter_map(|row| full_body_id(row, "id"))
            .collect();
        return (!ids.is_empty()).then(|| Evidence::Full {
            task: task.into(),
            ids,
        });
    }
    if let Some(id) = full_body_id(result, "comment_id") {
        return Some(Evidence::Full {
            task: result["task_id"].as_str()?.into(),
            ids: vec![id],
        });
    }
    excerpts(result)
}

fn full_body_id(row: &Value, key: &str) -> Option<String> {
    row["body"].as_str()?;
    row[key].as_str().map(str::to_owned)
}

// The worker compares these strings with the source comment. An alert can
// carry just the first line or custom text. A reply quote can be shortened.
fn excerpts(result: &Value) -> Option<Evidence> {
    let mut rows: Vec<_> = result["alerts"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(result.get("alert"))
        .filter_map(|alert| {
            let source = &alert["source"];
            Some((
                source["task_id"].as_str()?.into(),
                source["comment_id"].as_str()?.into(),
                alert["text"].as_str()?.into(),
            ))
        })
        .collect();
    let comment = &result["comment"];
    if let (Some(task), Some(id), Some(text)) = (
        comment["task_id"].as_str(),
        comment["reply_to"].as_str(),
        comment["reply_quote"]["excerpt"].as_str(),
    ) {
        rows.push((task.into(), id.into(), text.into()));
    }
    (!rows.is_empty()).then_some(Evidence::Excerpts(rows))
}
