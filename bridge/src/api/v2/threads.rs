//! Thread messages use separate cursors for position and update order.

use std::collections::BTreeMap;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};

use super::{Error, Execution, Input, Operation, Query};
use crate::{
    app::read_context::ReadService,
    store::ReadConnection,
    thread::{MessageDeliveryStatus, MessageRole, ThreadItem},
};

pub(crate) const CAPABILITY: &str = "v2.threads.messages";
pub(super) const OPERATIONS: &[Operation] = &[Operation {
    id: CAPABILITY,
    method: "GET",
    path: "/v2/threads/{thread}/messages",
    scope: "bridge:read",
    execution: Execution::SqlRead,
    response_max_bytes: 8 * 1024 * 1024,
    handle,
    parse: ListMessages::parse,
}];

pub(crate) struct ListMessages {
    pub(crate) thread: String,
    pub(crate) selection: Selection,
    pub(crate) limit: usize,
}

pub(crate) enum Selection {
    Tail,
    Before(u64),
    After(u64),
    Cursor(String),
    ChangedSince(String),
}

impl ListMessages {
    fn parse(mut path: BTreeMap<&str, String>, mut query: Query) -> Result<Input, Error> {
        let thread = path
            .remove("thread")
            .filter(|part| crate::application_events::watch::valid_id(part))
            .ok_or(Error::InvalidTarget)?;
        let limit = query
            .one("limit")?
            .map(|n| {
                n.parse::<usize>()
                    .ok()
                    .filter(|n| (1..=100).contains(n))
                    .ok_or(Error::InvalidQuery)
            })
            .transpose()?
            .unwrap_or(50);
        let before = query.one("before")?;
        let after = query.one("after")?;
        let cursor = query.one("cursor")?;
        let changed = query.one("changed_since")?;
        query.check_empty()?;
        let selection = match (before, after, cursor, changed) {
            (None, None, None, None) => Selection::Tail,
            (Some(before), None, None, None) => Selection::Before(position(&before)?),
            (None, Some(after), None, None) => Selection::After(position(&after)?),
            (None, None, Some(cursor), None) => Selection::Cursor(cursor),
            (None, None, None, Some(changed)) => Selection::ChangedSince(changed),
            _ => return Err(Error::InvalidQuery),
        };
        Ok(Input::ListMessages(Self {
            thread,
            selection,
            limit,
        }))
    }
}

fn position(value: &str) -> Result<u64, Error> {
    value
        .parse::<u64>()
        .ok()
        .filter(|n| *n <= i64::MAX as u64)
        .ok_or(Error::InvalidQuery)
}

fn handle(
    service: &ReadService,
    input: Input,
    connection: Option<ReadConnection>,
) -> Result<serde_json::Value, Error> {
    let Input::ListMessages(list) = input else {
        return Err(Error::Internal);
    };
    service.v2_thread_messages(&list, connection)
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Seek {
    Change {
        after: u64,
    },
    ChangePage {
        since: u64,
        after: u64,
        through: u64,
    },
    HistoryAfter {
        after: u64,
    },
    HistoryBefore {
        before: u64,
    },
}

#[derive(Clone, Copy)]
pub(crate) struct Identity<'a> {
    pub(crate) database: &'a str,
    pub(crate) thread: &'a str,
    pub(crate) generation: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Cursor<'a> {
    database: &'a str,
    thread: &'a str,
    generation: u64,
    seek: Seek,
}

impl Identity<'_> {
    pub(crate) fn encode(&self, seek: Seek) -> String {
        let encoded = serde_json::to_vec(&Cursor {
            database: self.database,
            thread: self.thread,
            generation: self.generation,
            seek,
        })
        .expect("thread cursor fields serialize");
        URL_SAFE_NO_PAD.encode(encoded)
    }

    pub(crate) fn decode(&self, raw: &str, changed_since: bool) -> Result<Seek, Error> {
        if raw.len() > 1024 {
            return Err(Error::InvalidCursor);
        }
        let bytes = URL_SAFE_NO_PAD
            .decode(raw)
            .map_err(|_| Error::InvalidCursor)?;
        let cursor: Cursor<'_> =
            serde_json::from_slice(&bytes).map_err(|_| Error::InvalidCursor)?;
        if cursor.thread != self.thread
            || changed_since != matches!(cursor.seek, Seek::Change { .. })
        {
            return Err(Error::InvalidCursor);
        }
        if cursor.database != self.database || cursor.generation != self.generation {
            return Err(Error::CursorExpired);
        }
        Ok(cursor.seek)
    }
}

#[derive(Serialize)]
pub(crate) struct Message<'a> {
    pub(crate) id: &'a str,
    pub(crate) position: String,
    pub(crate) updated_position: String,
    pub(crate) author: MessageRole,
    pub(crate) body: &'a str,
    pub(crate) created_at: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) delivery: Option<MessageDeliveryStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) operation_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) seen_at: Option<&'a str>,
}

#[derive(Serialize)]
pub(crate) struct Changes<'a> {
    pub(crate) items: Vec<Message<'a>>,
    pub(crate) removed: Vec<&'a str>,
}

impl<'a> Changes<'a> {
    /// Shared authorized GET projection. Omit attachment bytes, secret
    /// descriptors and internal delivery/agent metadata from both outputs.
    pub(crate) fn messages(rows: &'a [ThreadItem]) -> Self {
        let mut items = Vec::new();
        let mut removed = Vec::new();
        for row in rows {
            let ThreadItem::Message(message) = row else {
                continue;
            };
            if row.is_dismissed() {
                removed.push(message.id.as_str());
            } else {
                items.push(Message {
                    id: &message.id,
                    position: message.sequence.to_string(),
                    updated_position: row.latest_sequence().to_string(),
                    author: message.role,
                    body: &message.body,
                    created_at: &message.created_at,
                    delivery: message.delivery_status,
                    operation_id: message.operation_id.as_deref(),
                    seen_at: message.seen_at.as_deref(),
                });
            }
        }
        Self { items, removed }
    }
}

#[cfg(test)]
#[path = "thread_tests.rs"]
mod tests;
