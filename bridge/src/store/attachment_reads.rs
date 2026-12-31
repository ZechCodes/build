//! Exact ownership checks for byte downloads, including older retained records.

use super::{ReadTransaction, StoreError};
use rusqlite::params;

impl ReadTransaction<'_> {
    pub(crate) fn task_owns_attachment(&self, task: &str, path: &str) -> Result<bool, StoreError> {
        Ok(self.connection().query_row(
            "SELECT EXISTS (
                SELECT 1 FROM tracker_tasks AS task, json_each(task.record, '$.attachments') AS file
                WHERE task.id = ?1 AND json_extract(file.value, '$.path') = ?2
            ) OR EXISTS (
                SELECT 1 FROM tracker_comments AS comment, json_each(comment.record, '$.attachments') AS file
                WHERE comment.task_id = ?1 AND json_extract(file.value, '$.path') = ?2
            )",
            params![task, path],
            |row| row.get(0),
        )?)
    }

    pub(crate) fn thread_owns_attachment(
        &self,
        conversation: &str,
        generation: &str,
        path: &str,
    ) -> Result<bool, StoreError> {
        let connection = self.connection();
        let registered: bool = connection.query_row(
            "SELECT EXISTS (
                SELECT 1 FROM conversation_attachment_uploads
                WHERE conversation_id = ?1 AND thread_id = ?2 AND path = ?3
            )",
            params![conversation, generation, path],
            |row| row.get(0),
        )?;
        if registered {
            return Ok(true);
        }
        Ok(connection.query_row(
            "SELECT EXISTS (
                SELECT 1 FROM thread_items AS message, json_each(message.item, '$.data.attachments') AS file
                WHERE message.agent_id = ?1 AND message.message = 1
                    AND json_extract(file.value, '$.path') = ?2
            )",
            params![conversation, path],
            |row| row.get(0),
        )?)
    }
}
