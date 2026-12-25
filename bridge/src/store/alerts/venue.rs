//! Where an alert is, and who is above it: levels, owners and places, read
//! from the rows of the transaction that is about to commit.

use super::super::{ReadTransaction, StoreError};
use crate::alert::{AlertHolder, AlertPlace, AlertRouting, AlertSource, AlertVenue, RecordedLevel};
use crate::alert::{AttentionLevel, LevelSetBy};
use crate::run::RunState;
use crate::tracker::{Actor, Assignee, Task};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

#[derive(Deserialize)]
struct AgentRecord {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    topic: Option<String>,
    #[serde(default)]
    created_by: Option<String>,
    #[serde(default = "watched_by_default")]
    watched: bool,
    #[serde(flatten)]
    recorded_level: RecordedLevel,
    #[serde(default)]
    thread: ThreadRecord,
}

#[derive(Default, Deserialize)]
struct ThreadRecord {
    #[serde(default)]
    id: String,
}

fn watched_by_default() -> bool {
    true
}

struct AgentFacts {
    entity_id: String,
    ordinal: u32,
    record: AgentRecord,
}

impl AgentFacts {
    fn title(&self) -> String {
        let named = [&self.record.name, &self.record.topic];
        let given = named.into_iter().flatten().find(|name| !name.is_empty());
        given
            .cloned()
            .unwrap_or_else(|| format!("Agent {}", self.ordinal))
    }

    fn level(&self) -> (AttentionLevel, LevelSetBy) {
        let watches = AttentionLevel::watches_agent;
        self.record
            .recorded_level
            .read(self.record.watched, watches)
    }
}

/// Where an alert counts and how it is routed, as the rows now stand.
pub(super) struct Standing {
    pub routing: AlertRouting,
    pub title: String,
    pub raiser_owners: Vec<String>,
    on_task: AlertPlace,
    in_raiser_thread: Option<AlertPlace>,
    watches: BTreeSet<String>,
}

impl Standing {
    pub fn place(&self, in_raiser_thread: bool) -> &AlertPlace {
        self.in_raiser_thread
            .as_ref()
            .filter(|_| in_raiser_thread)
            .unwrap_or(&self.on_task)
    }

    /// Who is above what it was raised on, nearest first.
    pub fn owners(self) -> Vec<String> {
        let AlertRouting {
            raised_in,
            above_owner,
            ..
        } = self.routing;
        raised_in.owner.into_iter().chain(above_owner).collect()
    }

    /// The rows the alert is worked out from, with its holder.
    pub fn watches(&self, holder: &AlertHolder) -> BTreeSet<String> {
        let mut watches = self.watches.clone();
        if let AlertHolder::Agent { agent_id } = holder {
            watches.insert(agent_id.clone());
        }
        watches
    }
}

/// Whether an agent can still be told something. A stopped one is started by
/// what it is sent; one whose run is over is not, though its row stays.
pub(super) fn available(conn: &Connection, agent_id: &str) -> Result<bool, StoreError> {
    let state: Option<Option<String>> = conn
        .prepare_cached(
            "SELECT CASE WHEN json_valid(run.record) THEN json_extract(run.record,'$.state') END
             FROM agents JOIN implementations AS run ON run.id=agents.owner_id
             WHERE agents.id=?1",
        )?
        .query_row([agent_id], |row| row.get(0))
        .optional()?;
    let state = state.flatten().map(serde_json::Value::String);
    let state = state.and_then(|state| serde_json::from_value::<RunState>(state).ok());
    Ok(state.is_some_and(|state| !state.is_terminal()))
}

/// A digest of everything routing reads from one agent's or task's row. The
/// alerts worked out from the row are out of date when this changes, and only
/// then. A row that is gone has a digest too.
pub(super) fn facts(conn: &Connection, row_id: &str) -> Result<String, StoreError> {
    let said = match agent(conn, row_id)? {
        Some(facts) => agent_says(conn, row_id, &facts)?,
        None => task_says(conn, row_id)?,
    };
    let digest = Sha256::digest(said.to_string());
    Ok(digest[..8].iter().map(|it| format!("{it:02x}")).collect())
}

fn agent_says(conn: &Connection, agent_id: &str, facts: &AgentFacts) -> Result<Value, StoreError> {
    let path = project_path(conn, &facts.entity_id)?;
    Ok(json!([
        facts.title(),
        facts.level(),
        facts.record.created_by,
        facts.record.thread.id,
        available(conn, agent_id)?,
        workspace_id(conn, &facts.entity_id)?,
        project_id(conn, &path)?,
        project_agent(conn, &path)?,
        path,
    ]))
}

fn task_says(conn: &Connection, task_id: &str) -> Result<Value, StoreError> {
    let Some(task) = ReadTransaction::new(conn).load_tracker_task(task_id)? else {
        return Ok(Value::Null);
    };
    Ok(json!([
        task.title,
        task.level_and_chooser(),
        task.created_by,
        task.assignee,
        task.links.parent_task_id,
    ]))
}

/// The project's id, or its path while it has none registered.
pub(super) fn project_id(conn: &Connection, path: &str) -> Result<String, StoreError> {
    let id = conn
        .prepare_cached("SELECT project_id FROM device_project_ids WHERE path=?1")?
        .query_row([path], |row| row.get(0))
        .optional()?;
    Ok(id.unwrap_or_else(|| path.to_string()))
}

/// The project an owner's agents work in.
pub(super) fn project_path(conn: &Connection, entity_id: &str) -> Result<String, StoreError> {
    let path = conn
        .prepare_cached("SELECT project_path FROM device_owner_projects WHERE owner_id=?1")?
        .query_row([entity_id], |row| row.get(0))
        .optional()?;
    Ok(path.unwrap_or_default())
}

fn agent(conn: &Connection, agent_id: &str) -> Result<Option<AgentFacts>, StoreError> {
    let row: Option<(String, u32, String)> = conn
        .prepare_cached("SELECT owner_id,ordinal,record FROM agents WHERE id=?1")?
        .query_row([agent_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .optional()?;
    row.map(|(entity_id, ordinal, record)| {
        Ok(AgentFacts {
            entity_id,
            ordinal,
            record: serde_json::from_str(&record).map_err(|source| StoreError::Corrupt {
                path: format!("agents/{agent_id}").into(),
                source,
            })?,
        })
    })
    .transpose()
}

/// The conversation an agent is in now.
pub(super) fn thread_id(conn: &Connection, agent_id: &str) -> Result<Option<String>, StoreError> {
    Ok(agent(conn, agent_id)?.map(|facts| facts.record.thread.id))
}

/// What an agent is called, or its id once it is gone.
pub(super) fn agent_name(conn: &Connection, agent_id: &str) -> Result<String, StoreError> {
    Ok(agent(conn, agent_id)?.map_or_else(|| agent_id.to_owned(), |facts| facts.title()))
}

pub(super) fn agent_level(
    conn: &Connection,
    agent_id: &str,
) -> Result<Option<AttentionLevel>, StoreError> {
    Ok(agent(conn, agent_id)?.map(|facts| facts.level().0))
}

fn project_agent(conn: &Connection, path: &str) -> Result<Option<String>, StoreError> {
    Ok(conn
        .prepare_cached(
            "SELECT pin.pinned_agent_id FROM device_owner_projects AS owner
             JOIN device_owner_pins AS pin ON pin.owner_id=owner.owner_id
             JOIN agents ON agents.id=pin.pinned_agent_id
             WHERE owner.project_path=?1 LIMIT 1",
        )?
        .query_row([path], |row| row.get(0))
        .optional()?)
}

pub(super) fn workspace_id(
    conn: &Connection,
    entity_id: &str,
) -> Result<Option<String>, StoreError> {
    Ok(conn
        .prepare_cached(
            "SELECT root.workspace_id FROM device_owner_projects AS owner
             JOIN device_workspace_roots AS root ON root.root=owner.workspace_path
             WHERE owner.owner_id=?1",
        )?
        .query_row([entity_id], |row| row.get(0))
        .optional()?)
}

/// Who gets what is raised on this agent or task when the user does not.
pub(super) fn owner_of(conn: &Connection, source_id: &str) -> Result<Option<String>, StoreError> {
    Ok(found(conn, source_id)?.and_then(|found| found.owners.into_iter().next()))
}

/// This agent's thread or this task, as routing sees it now. Its owner is the
/// one agent that can be told, and nobody when that agent's run is over.
pub(super) fn venue_of(
    conn: &Connection,
    source_id: &str,
) -> Result<Option<AlertVenue>, StoreError> {
    let Some(found) = found(conn, source_id)? else {
        return Ok(None);
    };
    let mut venue = AlertVenue {
        level: found.level,
        level_set_by: found.level_set_by,
        owner: found.owners.into_iter().next(),
    };
    if let Some(owner) = &venue.owner {
        if !available(conn, owner)? {
            venue.owner = None;
        }
    }
    Ok(Some(venue))
}

fn found(conn: &Connection, source_id: &str) -> Result<Option<Found>, StoreError> {
    if let Some(facts) = agent(conn, source_id)? {
        let project = Project::read(conn, &project_path(conn, &facts.entity_id)?)?;
        return project.thread(source_id);
    }
    let path: Option<String> = conn
        .prepare_cached("SELECT project_key FROM tracker_tasks WHERE id=?1")?
        .query_row([source_id], |row| row.get(0))
        .optional()?;
    match path {
        Some(path) => Project::read(conn, &path)?.task(source_id),
        None => Ok(None),
    }
}

/// One project's agents and tasks, as routing asks about them.
pub(super) struct Project<'a> {
    conn: &'a Connection,
    id: String,
    project_agent: Option<String>,
}

impl<'a> Project<'a> {
    pub fn read(conn: &'a Connection, path: &str) -> Result<Self, StoreError> {
        Ok(Self {
            conn,
            id: project_id(conn, path)?,
            project_agent: project_agent(conn, path)?,
        })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn agent(&self) -> Option<String> {
        self.project_agent.clone()
    }

    /// The creator or filer while it is there, else the project agent.
    fn owner(&self, creator: Option<&str>) -> Result<Option<String>, StoreError> {
        match creator {
            Some(creator) if available(self.conn, creator)? => Ok(Some(creator.into())),
            _ => Ok(self.project_agent.clone()),
        }
    }

    /// The agents above one, nearest first, ending with the project agent.
    pub fn owners(&self, agent_id: &str) -> Result<Vec<String>, StoreError> {
        let mut above: Vec<String> = Vec::new();
        let mut current = agent_id.to_string();
        while self.project_agent.as_deref() != Some(&current) {
            let creator = agent(self.conn, &current)?.and_then(|facts| facts.record.created_by);
            let met = |id: &str| id == agent_id || above.iter().any(|known| known == id);
            // A creator already below it can only send it round again.
            let creator = creator.filter(|id| !met(id));
            let Some(owner) = self.owner(creator.as_deref())?.filter(|id| !met(id)) else {
                break;
            };
            above.push(owner.clone());
            current = owner;
        }
        Ok(above)
    }

    /// Where the alert stands. `None` when what it was raised on is gone.
    pub fn standing(
        &self,
        source: &AlertSource,
        raised_by: &Actor,
    ) -> Result<Option<Standing>, StoreError> {
        let raiser = match raised_by.agent_id() {
            Some(id) => self.thread(id)?,
            None => None,
        };
        let raised_in = match source {
            AlertSource::Agent { agent_id, .. } => self.thread(agent_id)?,
            AlertSource::Task { task_id, .. } => self.task(task_id)?,
        };
        Ok(raised_in.map(|found| {
            let mut watches = found.watches;
            let mut owners = found.owners.into_iter();
            let owner = owners.next();
            let (raiser_thread, raiser_owners, in_raiser_thread) = match raiser {
                Some(thread) => {
                    watches.extend(thread.watches);
                    (
                        Some(AlertVenue {
                            level: thread.level,
                            level_set_by: thread.level_set_by,
                            owner: thread.owners.first().cloned(),
                        }),
                        thread.owners,
                        Some(thread.place),
                    )
                }
                None => (None, Vec::new(), None),
            };
            Standing {
                routing: AlertRouting {
                    raised_in: AlertVenue {
                        level: found.level,
                        level_set_by: found.level_set_by,
                        owner,
                    },
                    above_owner: owners.collect(),
                    raised_by: raised_by.clone(),
                    raiser_thread,
                },
                title: found.title,
                raiser_owners,
                on_task: found.place,
                in_raiser_thread,
                watches,
            }
        }))
    }

    fn thread(&self, agent_id: &str) -> Result<Option<Found>, StoreError> {
        let Some(facts) = agent(self.conn, agent_id)? else {
            return Ok(None);
        };
        let (level, level_set_by) = facts.level();
        let owners = self.owners(agent_id)?;
        let mut watches: BTreeSet<String> = owners.iter().cloned().collect();
        watches.insert(agent_id.into());
        Ok(Some(Found {
            level,
            level_set_by,
            owners,
            title: facts.title(),
            place: AlertPlace {
                project_id: self.id.clone(),
                workspace_id: workspace_id(self.conn, &facts.entity_id)?,
                agent_id: Some(agent_id.into()),
                task_ids: Vec::new(),
            },
            watches,
        }))
    }

    fn task(&self, task_id: &str) -> Result<Option<Found>, StoreError> {
        let Some(task) = ReadTransaction::new(self.conn).load_tracker_task(task_id)? else {
            return Ok(None);
        };
        let (level, level_set_by) = task.level_and_chooser();
        let mut owners: Vec<String> = Vec::new();
        if let Some(owner) = self.owner(task.created_by.agent_id())? {
            let above = self.owners(&owner)?;
            owners.push(owner);
            owners.extend(above);
        }
        let task_ids = self.with_parents(&task)?;
        let holder = match &task.assignee {
            Some(Assignee::Agent { agent_id }) => Some(agent_id.clone()),
            Some(Assignee::ProjectAgent) => self.project_agent.clone(),
            _ => None,
        };
        let workspace_id = match &holder {
            Some(id) => match agent(self.conn, id)? {
                Some(facts) => workspace_id(self.conn, &facts.entity_id)?,
                None => None,
            },
            None => None,
        };
        let watches = task_ids.iter().chain(&owners).chain(&holder);
        Ok(Some(Found {
            level,
            level_set_by,
            title: task.title.clone(),
            watches: watches.cloned().collect(),
            place: AlertPlace {
                project_id: self.id.clone(),
                workspace_id,
                agent_id: None,
                task_ids,
            },
            owners,
        }))
    }

    /// The task, then its parents, nearest first.
    fn with_parents(&self, task: &Task) -> Result<Vec<String>, StoreError> {
        let mut ids = vec![task.id.clone()];
        let mut parent = task.links.parent_task_id.clone();
        while let Some(id) = parent.filter(|id| !ids.contains(id)) {
            let above: Option<Option<String>> = self
                .conn
                .prepare_cached(
                    "SELECT json_extract(record,'$.links.parent_task_id')
                     FROM tracker_tasks WHERE id=?1",
                )?
                .query_row([&id], |row| row.get(0))
                .optional()?;
            let Some(above) = above else { break };
            ids.push(id);
            parent = above;
        }
        Ok(ids)
    }
}

/// A thread or a task on the way to becoming a [`Standing`].
struct Found {
    level: AttentionLevel,
    level_set_by: LevelSetBy,
    owners: Vec<String>,
    title: String,
    place: AlertPlace,
    watches: BTreeSet<String>,
}
