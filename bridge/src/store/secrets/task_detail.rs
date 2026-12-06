//! Frozen descriptors read only for owners selected by an authorized task read.
use crate::store::{ReadTransaction, StoreError};
use crate::thread::{MessageSecret, MessageSecretScope};
use rusqlite::params;
use std::collections::HashMap;

#[derive(Default, Debug)]
pub(crate) struct TaskSecretDescriptors {
    pub(crate) body: Vec<MessageSecret>,
    pub(crate) comments: HashMap<String, Vec<MessageSecret>>,
}

impl ReadTransaction<'_> {
    pub(crate) fn task_secret_descriptors(
        &self,
        project: &str,
        task: &str,
        body: bool,
        comments: &[&str],
    ) -> Result<TaskSecretDescriptors, StoreError> {
        use crate::store::sync::TASK_TIMELINE_MAX_LIMIT;

        if comments.len() > TASK_TIMELINE_MAX_LIMIT {
            return Err(invalid_descriptors());
        }
        let owners: Vec<_> = body
            .then_some(None)
            .into_iter()
            .chain(comments.iter().copied().map(Some))
            .collect();
        if owners.is_empty() {
            return Ok(TaskSecretDescriptors::default());
        }
        let owners_json = serde_json::to_string(&owners).map_err(|_| invalid_descriptors())?;
        // Start each seek from a requested owner. Unique ordinals cap each
        // owner at ten rows, including the NULL owner for the task body.
        let mut query = self.connection().prepare_cached(
            "SELECT b.comment_id, b.secret_id,
                    CASE WHEN length(CAST(b.descriptor AS BLOB)) <= 1024 THEN b.descriptor END
             FROM json_each(?1) owners
             CROSS JOIN secret_task_bindings b INDEXED BY secret_task_bindings_owner
             WHERE b.task_id=?2 AND b.comment_id IS owners.value AND b.project_id=?3
             ORDER BY owners.key,b.ordinal LIMIT ?4",
        )?;
        let mut rows = query.query(params![
            owners_json,
            task,
            project,
            (owners.len() * 10) as i64
        ])?;
        let mut descriptors = TaskSecretDescriptors::default();
        while let Some(row) = rows.next()? {
            let comment = row.get::<_, Option<String>>(0)?;
            let secret_id = row.get::<_, String>(1)?;
            let raw = row
                .get::<_, Option<String>>(2)?
                .ok_or_else(invalid_descriptors)?;
            let descriptor: MessageSecret =
                serde_json::from_str(&raw).map_err(|_| invalid_descriptors())?;
            if descriptor.secret_id != secret_id || descriptor.scope != MessageSecretScope::Project
            {
                return Err(invalid_descriptors());
            }
            match comment {
                Some(id) => descriptors.comments.entry(id).or_default().push(descriptor),
                None => descriptors.body.push(descriptor),
            }
        }
        Ok(descriptors)
    }
}

fn invalid_descriptors() -> StoreError {
    StoreError::TaskSummaryInvalid("invalid task secret descriptors".into())
}

#[cfg(test)]
pub(crate) mod testing;
#[cfg(test)]
mod tests;
