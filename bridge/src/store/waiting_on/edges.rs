use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DependencyCondition {
    #[default]
    Done,
    ReviewApproved,
}

impl DependencyCondition {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Done => "done",
            Self::ReviewApproved => "review_approved",
        }
    }

    pub(super) fn from_storage(value: &str) -> Self {
        match value {
            "review_approved" => Self::ReviewApproved,
            _ => Self::Done,
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalState {
    #[default]
    NoReview,
    Pending,
    Approved,
    Merged,
    ChangesRequested,
    Rejected,
    Ambiguous,
}

impl ApprovalState {
    pub(super) fn from_storage(value: &str) -> Self {
        match value {
            "pending" => Self::Pending,
            "approved" => Self::Approved,
            "merged" => Self::Merged,
            "changes_requested" => Self::ChangesRequested,
            "rejected" => Self::Rejected,
            "ambiguous" => Self::Ambiguous,
            _ => Self::NoReview,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum WaitingOnEdge {
    Done(String),
    Conditional(ConditionalEdge),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConditionalEdge {
    pub task_id: String,
    pub condition: DependencyCondition,
}

impl WaitingOnEdge {
    pub fn task_id(&self) -> &str {
        match self {
            Self::Done(id) => id,
            Self::Conditional(edge) => &edge.task_id,
        }
    }

    pub(super) fn condition(&self) -> DependencyCondition {
        match self {
            Self::Done(_) => DependencyCondition::Done,
            Self::Conditional(edge) => edge.condition,
        }
    }

    pub(crate) fn done_edges(ids: &[String]) -> Vec<Self> {
        ids.iter().cloned().map(Self::Done).collect()
    }
}

pub(crate) fn parse_edges(values: &Value) -> Result<Vec<WaitingOnEdge>, String> {
    let values = values.as_array().ok_or("waiting_on must be an array")?;
    if values.len() > 100 {
        return Err("waiting_on exceeds 100 input ids".into());
    }
    let mut edges = Vec::new();
    let mut seen = HashMap::new();
    for value in values {
        let edge: WaitingOnEdge = serde_json::from_value(value.clone())
            .map_err(|_| "waiting_on requires task IDs or {task_id, condition} edges")?;
        if edge.task_id().trim().is_empty() || edge.task_id().len() > 128 {
            return Err("waiting_on requires nonempty task IDs of at most 128 bytes".into());
        }
        match seen.insert(edge.task_id().to_string(), edge.condition()) {
            Some(prior) if prior != edge.condition() => {
                return Err("conflicting conditions for the same waiting_on task".into());
            }
            Some(_) => {}
            None => edges.push(edge),
        }
    }
    if edges.len() > 20 {
        return Err("waiting_on exceeds 20 distinct tasks".into());
    }
    Ok(edges)
}
