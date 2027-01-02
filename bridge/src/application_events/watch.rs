//! Exact watch interests mapped to the existing ChangeBus subscriptions.

use std::{collections::HashMap, sync::Mutex};

use serde::Deserialize;
use serde_json::{json, Value};

#[cfg(test)]
use super::Top;
use super::{Frame, Queue};
use crate::{
    api::v2::Error,
    changes::{Scope, CHANGES_EVENT},
    execution::ExecutionService,
};

const MAX_WATCHES_PER_BINDING: usize = 32;
const MAX_IDS_PER_BINDING: usize = 512;
const PREFIX: &str = "application-watch-";

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "topic", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Target {
    Task {
        task_id: String,
    },
    Agent {
        agent_id: String,
    },
    ProjectTasks {
        project_id: String,
    },
    Thread {
        thread_id: String,
        kinds: Vec<ThreadChange>,
    },
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ThreadChange {
    Messages,
    Delivery,
}

pub(crate) fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':'))
}

impl Target {
    pub(crate) fn owner(&self, execution: &ExecutionService) -> Result<Option<String>, Error> {
        match self {
            Self::Agent { agent_id } => execution
                .event_agent_owner(agent_id)
                .map(Some)
                .ok_or(Error::NotFound),
            Self::Thread { thread_id, .. } => execution
                .event_thread_owner(thread_id)
                .map(Some)
                .ok_or(Error::NotFound),
            _ => Ok(None),
        }
    }

    pub(crate) fn is_valid(&self) -> bool {
        match self {
            Self::Task { task_id } => valid_id(task_id),
            Self::Agent { agent_id } => valid_id(agent_id),
            Self::ProjectTasks { project_id } => valid_id(project_id),
            Self::Thread { thread_id, kinds } => {
                valid_id(thread_id) && (1..=2).contains(&kinds.len())
            }
        }
    }

    pub(crate) fn resource(&self) -> String {
        match self {
            Self::Task { task_id } => format!("/v2/tasks/{task_id}/timeline?include=task"),
            Self::Agent { agent_id } => format!("/v2/agents/{agent_id}"),
            Self::ProjectTasks { project_id } => format!("/v2/projects/{project_id}/tasks"),
            Self::Thread { thread_id, .. } => format!("/v2/threads/{thread_id}/messages"),
        }
    }

    pub(crate) fn subscribe(&self, token: &str, entity: Option<&str>) -> Value {
        let (scope, kind) = match self {
            Self::Task { .. } => (Scope::All, "tasks"),
            Self::Agent { .. } => (
                Scope::Entity(entity.expect("resolved agent owner").to_owned()),
                "state",
            ),
            Self::ProjectTasks { project_id } => (Scope::Entity(project_id.clone()), "tasks"),
            Self::Thread { .. } => (
                entity.map_or(Scope::All, |id| Scope::Entity(id.to_owned())),
                "thread",
            ),
        };
        json!({"subscription_id": token, "scope": scope, "kinds": [kind]})
    }

    pub(crate) fn frame(
        &self,
        id: &str,
        entity: Option<&str>,
        database: Option<&str>,
        payload: &Value,
    ) -> Option<Frame> {
        let item = payload["items"]
            .as_array()?
            .iter()
            .find(|item| self.changed(item, entity))?;
        let data = database.and_then(|database| self.delta(database, item));
        Some(Frame::changed(
            id,
            &self.resource(),
            data.as_ref()
                .and_then(super::thread_data::ThreadData::delta),
        ))
    }

    fn delta(&self, database: &str, item: &Value) -> Option<super::thread_data::ThreadData> {
        let Self::Thread { thread_id, .. } = self else {
            return None;
        };
        let tip = item["thread"]
            .as_array()?
            .iter()
            .find(|tip| tip["thread_id"] == *thread_id)?;
        super::thread_data::complete(database, thread_id, tip)
    }

    fn changed(&self, item: &Value, entity: Option<&str>) -> bool {
        if item["state"]["resync"] == true || item["entity_id"] == "board" {
            return true;
        }
        match self {
            Self::Task { task_id } => {
                item["tasks"]["truncated"] == true
                    || item["tasks"]["task_ids"]
                        .as_array()
                        .is_some_and(|tasks| tasks.iter().any(|id| id == task_id))
            }
            Self::Agent { .. } => {
                item["entity_id"].as_str() == entity && item.get("state").is_some()
            }
            Self::ProjectTasks { project_id } => {
                item["entity_id"] == *project_id && item.get("tasks").is_some()
            }
            Self::Thread { thread_id, .. } => item["thread"]
                .as_array()
                .is_some_and(|tips| tips.iter().any(|tip| tip["thread_id"] == *thread_id)),
        }
    }
}

#[derive(Default)]
pub(crate) struct Watches(Mutex<HashMap<String, Option<Watch>>>);

struct Watch {
    target: Target,
    token: String,
    entity: Option<String>,
    confirmed: bool,
}

pub(crate) enum Install {
    New(String),
    Existing,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum WatchError {
    Conflict,
    Full,
}

impl Watches {
    /// Insert receiving state before exposing the interest to ChangeBus.
    pub(crate) fn begin(
        &self,
        id: &str,
        target: Target,
        entity: Option<String>,
    ) -> Result<Install, WatchError> {
        let mut watches = self.0.lock().unwrap();
        if let Some(existing) = watches.get(id) {
            return match existing {
                Some(watch)
                    if watch.confirmed && watch.target == target && watch.entity == entity =>
                {
                    Ok(Install::Existing)
                }
                _ => Err(WatchError::Conflict),
            };
        }
        if watches.len() >= MAX_IDS_PER_BINDING
            || watches.values().flatten().count() >= MAX_WATCHES_PER_BINDING
        {
            return Err(WatchError::Full);
        }
        let token = format!("{PREFIX}{}", uuid::Uuid::new_v4());
        watches.insert(
            id.to_owned(),
            Some(Watch {
                target,
                token: token.clone(),
                entity,
                confirmed: false,
            }),
        );
        Ok(Install::New(token))
    }

    pub(crate) fn confirm(&self, id: &str) {
        if let Some(Some(watch)) = self.0.lock().unwrap().get_mut(id) {
            watch.confirmed = true;
        }
    }

    pub(crate) fn remove(&self, id: &str) -> Option<String> {
        let mut watches = self.0.lock().unwrap();
        let watch = watches.get_mut(id)?.take()?;
        Some(watch.token)
    }

    pub(crate) fn contains(&self, id: &str) -> bool {
        self.0.lock().unwrap().get(id).is_some_and(Option::is_some)
    }

    /// True means the bus event belonged to our namespace. A retired watch
    /// consumes its late events without exposing them as legacy pushes.
    #[cfg(test)]
    pub(crate) fn publish(&self, payload: &Value, queue: &Queue) -> bool {
        self.publish_with_data(payload, queue, None)
    }

    pub(crate) fn publish_with_data(
        &self,
        payload: &Value,
        queue: &Queue,
        database: Option<&str>,
    ) -> bool {
        self.route(payload, database, |frame| {
            queue.push(frame);
        })
    }

    pub(crate) fn route(
        &self,
        payload: &Value,
        database: Option<&str>,
        publish: impl FnOnce(Frame),
    ) -> bool {
        let Some(token) = payload["subscription_id"]
            .as_str()
            .filter(|id| id.starts_with(PREFIX))
        else {
            return false;
        };
        if payload["type"] != CHANGES_EVENT {
            return true;
        }
        let watches = self.0.lock().unwrap();
        if let Some((id, watch)) = watches
            .iter()
            .filter_map(|(id, watch)| Some((id, watch.as_ref()?)))
            .find(|(_, watch)| watch.token == token)
        {
            if let Some(frame) = watch
                .target
                .frame(id, watch.entity.as_deref(), database, payload)
            {
                publish(frame);
            }
        }
        true
    }
}

#[cfg(test)]
#[path = "watch_tests.rs"]
mod tests;
