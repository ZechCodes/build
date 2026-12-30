//! An agent's own posts that its owner hears of: messages its level keeps from
//! the user, and anything that says it is blocked. A post is queued in the
//! transaction that stores it and leaves once its notice is stored in the
//! owner's thread. That notice is Build's, never a post, so nothing is handed
//! on a second time.

use super::super::{Store, StoreError};
use super::{
    load, message_alert_id, migrate, next_revision, raise, raising, save, venue, NewAlert,
};
use crate::agent::Agent;
use crate::alert::{AlertKind, AlertSource, AttentionLevel, CheckedAlertDraft};
use crate::thread::ThreadMessage;
use crate::tracker::Actor;
use rusqlite::{params, Params, Row, Transaction};

/// `owner_id` is chosen when the transaction settles, from the level and
/// owners as they then are.
pub(super) const TABLES: &str = "
CREATE TABLE IF NOT EXISTS alert_posts (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 entity_id TEXT NOT NULL,
 agent_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 message_id TEXT NOT NULL,
 body TEXT NOT NULL,
 created_at TEXT NOT NULL,
 blocked INTEGER NOT NULL,
 owner_id TEXT
);";

const COLUMNS: &str =
    "seq,entity_id,agent_id,thread_id,message_id,body,created_at,blocked,owner_id";

/// One message an agent put in its own thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Post {
    entity_id: String,
    agent_id: String,
    thread_id: String,
    message_id: String,
    body: String,
    created_at: String,
}

impl Post {
    pub fn of(entity_id: &str, agent: &Agent, message: &ThreadMessage) -> Self {
        Self {
            entity_id: entity_id.into(),
            agent_id: agent.id.clone(),
            thread_id: agent.thread.id.clone(),
            message_id: message.id.clone(),
            body: message.body.clone(),
            created_at: message.created_at.clone(),
        }
    }

    fn alert_id(&self) -> String {
        message_alert_id(&self.thread_id, &self.message_id)
    }

    /// The alert this message raises.
    pub fn alert(
        self,
        tx: &Transaction<'_>,
        draft: CheckedAlertDraft,
    ) -> Result<NewAlert, StoreError> {
        Ok(NewAlert {
            id: self.alert_id(),
            project_path: venue::project_path(tx, &self.entity_id)?,
            source: AlertSource::Agent {
                entity_id: self.entity_id,
                agent_id: self.agent_id.clone(),
                message_id: Some(self.message_id),
            },
            thread_id: Some(self.thread_id),
            raised_by: Actor::Agent {
                agent_id: self.agent_id,
            },
            draft,
            body: Some(self.body),
            created_at: self.created_at,
        })
    }
}

struct Queued {
    seq: i64,
    post: Post,
    blocked: bool,
    owner_id: Option<String>,
}

impl Queued {
    fn decode(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            seq: row.get(0)?,
            post: Post {
                entity_id: row.get(1)?,
                agent_id: row.get(2)?,
                thread_id: row.get(3)?,
                message_id: row.get(4)?,
                body: row.get(5)?,
                created_at: row.get(6)?,
            },
            blocked: row.get(7)?,
            owner_id: row.get(8)?,
        })
    }

    /// Give a new post to its owner, or one whose owner is gone to the next.
    fn hand_on(self, tx: &Transaction<'_>) -> Result<(), StoreError> {
        let venue = venue::venue_of(tx, &self.post.agent_id)?;
        if let Some(owner) = &self.owner_id {
            if venue::available(tx, owner)? {
                return Ok(());
            }
        } else if !self.blocked && !venue.as_ref().is_some_and(is_quiet) {
            return delivered(tx, self.seq);
        }
        let owner = match &venue {
            Some(venue) => venue.owner.clone(),
            // The agent itself has gone since.
            None => self.project_agent(tx)?,
        };
        match owner {
            Some(owner) => self.give_to(tx, &owner),
            None => {
                delivered(tx, self.seq)?;
                match self.blocked && venue.is_some() {
                    true => ask_the_user(tx, self.post),
                    false => Ok(()),
                }
            }
        }
    }

    fn project_agent(&self, tx: &Transaction<'_>) -> Result<Option<String>, StoreError> {
        let path = venue::project_path(tx, &self.post.entity_id)?;
        match venue::Project::read(tx, &path)?.agent() {
            Some(agent) if venue::available(tx, &agent)? => Ok(Some(agent)),
            _ => Ok(None),
        }
    }

    fn give_to(&self, tx: &Transaction<'_>, owner: &str) -> Result<(), StoreError> {
        tx.prepare_cached("UPDATE alert_posts SET owner_id=?2 WHERE seq=?1")?
            .execute(params![self.seq, owner])?;
        // Wakes the service that delivers it.
        next_revision(tx)?;
        Ok(())
    }
}

/// The level keeps this agent's messages from the user.
fn is_quiet(venue: &crate::alert::AlertVenue) -> bool {
    venue.level != AttentionLevel::Messages
}

/// Nobody but the user can help, so the message asks them. One that already
/// carries an update asks instead, since only an ask can be answered.
fn ask_the_user(tx: &Transaction<'_>, post: Post) -> Result<(), StoreError> {
    if let Some(mut row) = load(tx, &post.alert_id())? {
        if row.is_open() && row.alert.kind == AlertKind::Update {
            row.alert.kind = AlertKind::Ask;
            save(tx, &mut row)?;
        }
        return Ok(());
    }
    match raising::draft(AlertKind::Ask, Vec::new(), &post.body) {
        Some(draft) => raise(tx, post.alert(tx, draft)?),
        None => Ok(()),
    }
}

pub(super) fn queue(tx: &Transaction<'_>, post: &Post, blocked: bool) -> Result<(), StoreError> {
    if migrate::migrating(tx)? {
        return Ok(());
    }
    tx.prepare_cached(
        "INSERT INTO alert_posts(entity_id,agent_id,thread_id,message_id,body,created_at,blocked)
         VALUES(?1,?2,?3,?4,?5,?6,?7)",
    )?
    .execute(params![
        post.entity_id,
        post.agent_id,
        post.thread_id,
        post.message_id,
        post.body,
        post.created_at,
        blocked,
    ])?;
    Ok(())
}

/// Find an owner for every new post, and for one whose owner just went. Until
/// agents can be handed anything, nobody is told.
pub(super) fn hand_on(tx: &Transaction<'_>, rerouting: bool) -> Result<(), StoreError> {
    if !rerouting {
        tx.prepare_cached("DELETE FROM alert_posts WHERE owner_id IS NULL")?
            .execute([])?;
        return Ok(());
    }
    let due = read(
        tx,
        "WHERE owner_id IS NULL
         OR owner_id IN (SELECT agent_id FROM temp.sync_device_agent_touches)",
        [],
    )?;
    due.into_iter().try_for_each(|queued| queued.hand_on(tx))
}

/// An owner given the alert a post carries is told of both by the alert.
pub(super) fn forget_told_by_alert(tx: &Transaction<'_>) -> Result<(), StoreError> {
    for queued in read(tx, "WHERE blocked=1 AND owner_id IS NOT NULL", [])? {
        let alert = load(tx, &queued.post.alert_id())?.map(|row| row.alert);
        let owner = queued.owner_id.unwrap_or_default();
        if alert.is_some_and(|alert| alert.is_held_by(&owner)) {
            delivered(tx, queued.seq)?;
        }
    }
    Ok(())
}

pub(super) fn delivered(tx: &Transaction<'_>, seq: i64) -> Result<(), StoreError> {
    tx.prepare_cached("DELETE FROM alert_posts WHERE seq=?1")?
        .execute([seq])?;
    Ok(())
}

fn read(
    conn: &rusqlite::Connection,
    which: &str,
    bound: impl Params,
) -> Result<Vec<Queued>, StoreError> {
    let sql = format!("SELECT {COLUMNS} FROM alert_posts {which} ORDER BY seq");
    let mut statement = conn.prepare_cached(&sql)?;
    let rows = statement.query_map(bound, Queued::decode)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// A post on its way to the agent that owns its author.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HandedPost {
    pub seq: i64,
    pub project_id: String,
    pub author_id: String,
    pub owner_id: String,
    pub body: String,
    pub blocked: bool,
}

impl Store {
    /// Every post an owner has yet to be told of, oldest first.
    pub(crate) fn handed_posts(&self) -> Result<Vec<HandedPost>, StoreError> {
        self.with_read(|snapshot| {
            let connection = snapshot.connection();
            let queued = read(connection, "WHERE owner_id IS NOT NULL", [])?;
            let handed = queued.into_iter().map(|queued| {
                let path = venue::project_path(connection, &queued.post.entity_id)?;
                Ok(HandedPost {
                    seq: queued.seq,
                    project_id: venue::project_id(connection, &path)?,
                    author_id: queued.post.agent_id,
                    owner_id: queued.owner_id.unwrap_or_default(),
                    body: queued.post.body,
                    blocked: queued.blocked,
                })
            });
            handed.collect()
        })?
    }
}
