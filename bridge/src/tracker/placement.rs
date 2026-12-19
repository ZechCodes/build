//! Where a task sits (#1217): under a parent, at the top, and in or out of
//! Later.
//!
//! One reading of the two fields for every entry that takes them —
//! `tasks.create`, `tasks.update`, MCP `create_task` and MCP `place_task` — so
//! a caller is held to the same words whichever door it came in by.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// The parent keys of a `placed` event's payload: where the task went
/// (`null` for top-level) and, when it was under one before, where from.
/// Written by every placement, so a review opened under a task reads like a
/// sub-task filed there.
pub fn record_parent_move(payload: &mut Map<String, Value>, to: Option<&str>, from: Option<&str>) {
    payload.insert("parent_task_id".to_string(), to.into());
    if let Some(from) = from {
        payload.insert("from_parent_task_id".to_string(), from.into());
    }
}

/// What a call asked about a task's parent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParentChange {
    /// Put it under this task.
    Under(String),
    /// Take it out from under whatever it was under.
    TopLevel,
}

/// Where a call asked a task to go. Each field is absent when the call did
/// not name it, so "leave it where it is" and "put it at the top" stay two
/// different requests.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Placement {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<ParentChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub later: Option<bool>,
}

impl Placement {
    /// `parent_task_id` (an id, or null for top-level) and `later` (true or
    /// false), read off one call's params. Both absent is an empty placement,
    /// not a refusal: most calls that may place a task do not.
    pub fn from_params(params: &Value) -> Result<Placement, String> {
        let parent = match params.get("parent_task_id") {
            None => None,
            Some(Value::Null) => Some(ParentChange::TopLevel),
            Some(Value::String(id)) if !id.trim().is_empty() => Some(ParentChange::Under(
                crate::renamed_ids::current_id(id.trim()),
            )),
            Some(_) => return Err("parent_task_id must be a task id or null".to_string()),
        };
        let later = match params.get("later") {
            None | Some(Value::Null) => None,
            Some(Value::Bool(later)) => Some(*later),
            Some(_) => return Err("later must be true or false".to_string()),
        };
        Ok(Placement { parent, later })
    }

    pub fn under(parent_task_id: &str) -> Placement {
        Placement {
            parent: Some(ParentChange::Under(parent_task_id.to_string())),
            later: None,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.parent.is_none() && self.later.is_none()
    }

    /// Whether this names a parent to go under, rather than the top or
    /// nothing.
    pub fn names_a_parent(&self) -> bool {
        matches!(self.parent, Some(ParentChange::Under(_)))
    }
}

/// Return the parent itself and every ancestor, checking the same placement
/// constraints during request preparation and in the writer transaction.
pub(crate) fn checked_parent_chain(
    task: &super::Task,
    parent_id: &str,
    mut load_parent: impl FnMut(&str) -> Result<Option<super::Task>, String>,
) -> Result<Vec<String>, String> {
    let mut chain = Vec::new();
    let mut at = Some(parent_id.to_owned());
    while let Some(id) = at {
        if id == task.id {
            return Err(format!(
                "task {parent_id} is already below this one — a parent link cannot close a loop"
            ));
        }
        let Some(next) = load_parent(&id)? else {
            return Err(format!("unknown parent_task_id: {parent_id}"));
        };
        if next.project_path != task.project_path {
            return Err(format!("task {parent_id} is not in this task's project"));
        }
        chain.push(id);
        if chain.len() > super::MAX_LINKS_PER_KIND {
            return Err("parent chain is too deep".to_string());
        }
        at = next.links.parent_task_id;
    }
    Ok(chain)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn absent_null_and_an_id_are_three_requests() {
        assert!(Placement::from_params(&json!({})).unwrap().is_empty());
        assert_eq!(
            Placement::from_params(&json!({ "parent_task_id": null }))
                .unwrap()
                .parent,
            Some(ParentChange::TopLevel)
        );
        let under =
            Placement::from_params(&json!({ "parent_task_id": "task-1", "later": true })).unwrap();
        assert_eq!(
            under,
            Placement {
                later: Some(true),
                ..Placement::under("task-1")
            }
        );
        assert_eq!(
            Placement::from_params(&json!({ "later": null })).unwrap(),
            Placement::default()
        );
    }

    #[test]
    fn anything_else_is_refused() {
        for params in [
            json!({ "parent_task_id": "" }),
            json!({ "parent_task_id": 7 }),
            json!({ "later": "yes" }),
        ] {
            assert!(Placement::from_params(&params).is_err(), "{params}");
        }
    }
}
