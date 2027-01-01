//! One row per explicit choice. Empty agent_id addresses the project itself.
//! A replacement swaps the bytes and the public revision in one transaction.
use super::{Store, StoreError};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
pub(crate) struct IconDescriptor {
    pub project_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    pub kind: String,
    pub revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
}

impl Store {
    pub(crate) fn icon_descriptors(&self) -> Result<Vec<IconDescriptor>, StoreError> {
        self.with_read(|read| {
            let mut query = read.connection().prepare_cached(
                "SELECT project_id, NULLIF(agent_id,''), kind, revision, emoji
                 FROM identity_icons ORDER BY project_id, agent_id",
            )?;
            let rows = query.query_map([], |row| {
                Ok(IconDescriptor {
                    project_id: row.get(0)?,
                    agent_id: row.get(1)?,
                    kind: row.get(2)?,
                    revision: row.get(3)?,
                    emoji: row.get(4)?,
                })
            })?;
            Ok(rows.collect::<Result<_, _>>()?)
        })?
    }

    pub(crate) fn icon_bytes(
        &self,
        project_id: &str,
        agent_id: Option<&str>,
        revision: &str,
    ) -> Result<Option<Vec<u8>>, StoreError> {
        self.with_read(|read| {
            Ok(read
                .connection()
                .query_row(
                    "SELECT png FROM identity_icons
                 WHERE project_id=?1 AND agent_id=?2 AND revision=?3 AND kind='image'",
                    params![project_id, agent_id.unwrap_or_default(), revision],
                    |row| row.get(0),
                )
                .optional()?)
        })?
    }

    pub(crate) fn save_icon(
        &self,
        icon: &IconDescriptor,
        png: Option<&[u8]>,
    ) -> Result<(), StoreError> {
        self.in_transaction(|tx| {
            let owner = icon.agent_id.as_deref().unwrap_or_default();
            if icon.kind == "default" {
                tx.execute(
                    "DELETE FROM identity_icons WHERE project_id=?1 AND agent_id=?2",
                    params![icon.project_id, owner],
                )?;
            } else {
                tx.execute(
                    "INSERT INTO identity_icons(project_id,agent_id,kind,revision,emoji,png)
                     VALUES (?1,?2,?3,?4,?5,?6)
                     ON CONFLICT(project_id,agent_id) DO UPDATE SET
                       kind=excluded.kind, revision=excluded.revision,
                       emoji=excluded.emoji, png=excluded.png",
                    params![
                        icon.project_id,
                        owner,
                        icon.kind,
                        icon.revision,
                        icon.emoji,
                        png
                    ],
                )?;
            }
            Ok(())
        })
    }
}
