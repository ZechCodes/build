//! Where the user's own messages are in a stored conversation.
//!
//! A long conversation is mostly other rows with large bodies, so one partial
//! index holds everything a marker needs and the read never opens those rows.

use rusqlite::{Connection, Row};

use super::retention::{index_definition, replace_index};
use super::{ReadTransaction, Store, StoreError};
use crate::thread::{ThreadItem, UserMessageCandidate, UserMessageMark, UserMessagePage};

const INDEX: &str = "thread_items_user_messages";

/// `ThreadMessage::is_on_the_users_side` over a stored row. A row that is not
/// valid JSON is nobody's message; without the guard one such row would fail
/// the index build and every later write. The index and the read repeat this
/// predicate and the columns below verbatim.
const USER_MESSAGE_SQL: &str = "message = 1 AND CASE \
    WHEN NOT json_valid(item) THEN 0 \
    WHEN json_extract(item, '$.data.role') = 'user' THEN \
        COALESCE(json_extract(item, '$.data.from_build'), 0) = 0 \
        AND json_extract(item, '$.data.from_agent') IS NULL \
        AND json_extract(item, '$.data.task_action') IS NULL \
        AND json_extract(item, '$.data.sent_to') IS NULL \
        AND json_extract(item, '$.data.answers_options_of') IS NULL \
        AND COALESCE(json_extract(item, '$.data.delivery_status'), '') != 'dismissed' \
        AND NOT (COALESCE(json_extract(item, '$.data.source'), 'chat') = 'completion' \
            AND instr(json_extract(item, '$.data.body'), 'Completion report') > 0) \
    ELSE 0 END";
const ID_SQL: &str = "CASE WHEN json_valid(item) THEN json_extract(item, '$.data.id') END";
const CREATED_AT_SQL: &str =
    "CASE WHEN json_valid(item) THEN json_extract(item, '$.data.created_at') END";
/// Only a message that handed a task over needs its body read, to tell an
/// automatic one from one the user added to.
const HANDS_OVER_TASK_SQL: &str =
    "CASE WHEN json_valid(item) THEN json_extract(item, '$.data.from_task') IS NOT NULL END";

fn definition() -> String {
    format!(
        "CREATE INDEX {INDEX} ON thread_items(agent_id, sequence, {ID_SQL}, {CREATED_AT_SQL}, \
         {HANDS_OVER_TASK_SQL}) WHERE {USER_MESSAGE_SQL}"
    )
}

fn page_sql() -> String {
    format!(
        "SELECT sequence, {ID_SQL}, {CREATED_AT_SQL}, \
         CASE WHEN {HANDS_OVER_TASK_SQL} THEN item END \
         FROM thread_items INDEXED BY {INDEX} \
         WHERE agent_id = ?1 AND sequence > ?2 AND {USER_MESSAGE_SQL} \
         ORDER BY sequence LIMIT ?3"
    )
}

/// Built at open, and again only when its definition changes.
pub(super) fn ensure_index(conn: &Connection) -> Result<(), StoreError> {
    let definition = definition();
    if index_definition(conn, INDEX)?.as_deref() != Some(definition.as_str()) {
        replace_index(conn, INDEX, &definition)?;
    }
    Ok(())
}

fn candidate(row: &Row<'_>) -> rusqlite::Result<UserMessageCandidate> {
    let sequence = row.get::<_, i64>(0)?.unsigned_abs();
    let text = |column| {
        row.get_ref(column)
            .map(|value| value.as_str().ok().map(str::to_string))
    };
    let (id, created_at, task_item) = (text(1)?, text(2)?, text(3)?);
    let mark = match task_item {
        Some(item) => task_message_mark(&item),
        // A row without a readable id or time cannot be opened from a marker.
        None => id.zip(created_at).map(|(id, created_at)| UserMessageMark {
            id,
            sequence,
            created_at,
        }),
    };
    Ok(UserMessageCandidate { sequence, mark })
}

fn task_message_mark(item: &str) -> Option<UserMessageMark> {
    super::conversations::count_decoded_items(1);
    match serde_json::from_str(item) {
        Ok(ThreadItem::Message(message)) => message.user_message_mark(),
        _ => None,
    }
}

impl Store {
    pub fn user_messages_after(
        &self,
        agent_id: &str,
        after_sequence: u64,
        limit: usize,
    ) -> Result<UserMessagePage, StoreError> {
        ReadTransaction::new(&self.connection()).user_messages_after(
            agent_id,
            after_sequence,
            limit,
        )
    }
}

impl ReadTransaction<'_> {
    /// The user's messages after `after_sequence`, oldest first.
    pub fn user_messages_after(
        &self,
        agent_id: &str,
        after_sequence: u64,
        limit: usize,
    ) -> Result<UserMessagePage, StoreError> {
        let after = i64::try_from(after_sequence).unwrap_or(i64::MAX);
        let mut statement = self.connection().prepare_cached(&page_sql())?;
        let candidates = statement
            .query_map(
                rusqlite::params![agent_id, after, (limit + 1) as i64],
                candidate,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(UserMessagePage::cut(candidates, limit))
    }
}

#[cfg(test)]
mod tests;
