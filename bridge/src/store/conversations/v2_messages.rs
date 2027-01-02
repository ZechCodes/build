//! Indexed message walks for the v2 API, inside its read snapshot.

use super::{decode_thread_items, ReadTransaction, StoreError, ThreadItem};
use crate::api::v2::threads::Seek;

impl ReadTransaction<'_> {
    pub(crate) fn v2_message_rows(
        &self,
        agent: &str,
        seek: &Seek,
        limit: usize,
    ) -> Result<Vec<ThreadItem>, StoreError> {
        const BEFORE: &str = "SELECT item FROM thread_items
            WHERE agent_id = ?1 AND message = 1 AND sequence < ?2 AND sequence <= ?3
            ORDER BY sequence DESC LIMIT ?4";
        const AFTER: &str = "SELECT item FROM thread_items
            WHERE agent_id = ?1 AND message = 1 AND sequence > ?2 AND sequence <= ?3
            ORDER BY sequence LIMIT ?4";
        const CHANGES: &str = "SELECT item FROM thread_items
            WHERE agent_id = ?1 AND message = 1 AND updated_sequence > ?2 AND updated_sequence <= ?3
            ORDER BY updated_sequence LIMIT ?4";
        let (sql, from, through) = match *seek {
            Seek::HistoryBefore { before } => (BEFORE, before, i64::MAX as u64),
            Seek::HistoryAfter { after } => (AFTER, after, i64::MAX as u64),
            Seek::ChangePage { after, through, .. } => (CHANGES, after, through),
            Seek::Change { .. } => unreachable!("the request captures a delta upper bound first"),
        };
        let mut statement = self.connection().prepare_cached(sql)?;
        let rows = statement.query_map(
            rusqlite::params![agent, from as i64, through as i64, limit as i64],
            |row| row.get::<_, String>(0),
        )?;
        decode_thread_items(agent, rows)
    }
}
