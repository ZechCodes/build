use super::writes;
use crate::secrets::{validate_id, Result, SecretError, MAX_RETAINED_BLOBS};
use crate::store::StoreWriter;
use rusqlite::{params, Connection, OptionalExtension};

const MAX_RETAINED_AGENT_BLOBS: i64 = 800;

#[derive(Clone, Copy)]
pub(crate) enum Payer {
    DeviceUser,
    Agent,
}

impl Payer {
    fn as_str(self) -> &'static str {
        match self {
            Self::DeviceUser => "device_user",
            Self::Agent => "agent",
        }
    }
}

impl StoreWriter {
    pub(crate) fn reserve_secret_blob(
        &self,
        id: &str,
        device: &str,
        payer: Payer,
        material_version: i64,
    ) -> Result<()> {
        validate_id(id)?;
        writes::durable(self, |tx| {
            check_retained(tx, device, None, MAX_RETAINED_BLOBS)?;
            if matches!(payer, Payer::Agent) {
                check_agent_retained(tx, device, None)?;
            }
            let already_used: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM secret_records WHERE id=?1 OR active_blob_id=?1)
                     OR EXISTS(SELECT 1 FROM secret_blob_allocations WHERE physical_id=?1)",
                [id],
                |row| row.get(0),
            )?;
            if already_used {
                return Err(SecretError::Conflict);
            }
            let inserted = tx.execute(
                "INSERT INTO secret_blob_allocations VALUES (?1, ?2, ?3, ?4)",
                params![id, device, payer.as_str(), material_version],
            )?;
            if inserted != 1 {
                return Err(SecretError::Unavailable);
            }
            Ok(())
        })
    }

    pub(crate) fn retired_secret_blob(&self, id: &str) -> Result<Option<String>> {
        self.with_read(|snapshot| {
            Ok(snapshot
                .query_row(
                    "SELECT COALESCE(active_blob_id,id) FROM secret_records
                 WHERE id=?1 AND blob_present=1 AND revoked_at IS NOT NULL",
                    [id],
                    |row| row.get(0),
                )
                .optional()?)
        })?
    }

    pub(crate) fn secret_blob_collectible(&self, id: &str) -> Result<bool> {
        self.with_read(|snapshot| {
            Ok(snapshot.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM secret_records
                 WHERE blob_present=1 AND revoked_at IS NULL
                 AND (active_blob_id=?1 OR (id=?1 AND active_blob_id IS NULL)))",
                [id],
                |row| row.get(0),
            )?)
        })?
    }

    /// Earlier bridge versions could leave a file without durable attribution.
    /// Charge discovered blob files conservatively until confirmed absent.
    pub(crate) fn account_for_discovered_blobs<'a>(
        &self,
        device: &str,
        files: impl Iterator<Item = &'a String>,
    ) -> Result<()> {
        let mut files = files.peekable();
        if files.peek().is_none() {
            return Ok(());
        }
        writes::durable(self, |tx| {
            let mut insert = tx.prepare(
                "INSERT INTO secret_blob_allocations VALUES (?1,?2,'agent',1)
                 ON CONFLICT(physical_id) DO NOTHING",
            )?;
            for name in files {
                insert.execute(params![name, device])?;
            }
            Ok(())
        })
    }

    /// Complete removal after the file is absent and its parent directory synced.
    /// A historical file ID cannot alter the presence of a different selection.
    pub fn secrets_mark_deleted(&self, physical_id: &str) -> Result<()> {
        crate::secrets::vault::validate_cleanup_name(physical_id)?;
        writes::durable(self, |tx| {
            tx.execute(
                "UPDATE secret_records SET blob_present=0,revision=revision+1
                 WHERE blob_present=1 AND revoked_at IS NOT NULL
                 AND (active_blob_id=?1 OR (id=?1 AND active_blob_id IS NULL))",
                [physical_id],
            )?;
            tx.execute(
                "DELETE FROM secret_blob_allocations WHERE physical_id=?1",
                [physical_id],
            )?;
            let still_retained: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM secret_records WHERE blob_present=1
                    AND (active_blob_id=?1 OR (id=?1 AND active_blob_id IS NULL)))
                    OR EXISTS(SELECT 1 FROM secret_blob_allocations WHERE physical_id=?1)",
                [physical_id],
                |row| row.get(0),
            )?;
            if still_retained {
                return Err(SecretError::Unavailable);
            }
            Ok(())
        })
    }

    /// Read both sides under the same SQLite connection guard. The service
    /// serializes this snapshot and deletion with pointer publication.
    pub(crate) fn secret_blob_inventory(&self) -> Result<(Vec<String>, Vec<String>)> {
        self.with_read(|connection| {
            let selected = ids(
                connection,
                "SELECT COALESCE(active_blob_id,id) FROM secret_records WHERE blob_present=1",
            )?;
            let allocated = ids(
                connection,
                "SELECT physical_id FROM secret_blob_allocations",
            )?;
            Ok((selected, allocated))
        })?
    }
}

fn ids(connection: &Connection, sql: &str) -> Result<Vec<String>> {
    let mut statement = connection.prepare(sql)?;
    let ids = statement
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(ids)
}

pub(super) fn check_retained(
    connection: &Connection,
    device: &str,
    excluding: Option<&str>,
    limit: usize,
) -> Result<()> {
    let retained: i64 = connection.query_row(
        "SELECT COUNT(*) FROM secret_blob_allocations
         WHERE device_id=?1 AND physical_id IS NOT ?2",
        params![device, excluding],
        |row| row.get(0),
    )?;
    if retained >= limit as i64 {
        return Err(SecretError::Limit);
    }
    Ok(())
}

pub(super) fn check_agent_retained(
    connection: &Connection,
    device: &str,
    excluding: Option<&str>,
) -> Result<()> {
    let retained: i64 = connection.query_row(
        "SELECT COUNT(*) FROM secret_blob_allocations
         WHERE device_id=?1 AND payer='agent' AND physical_id IS NOT ?2",
        params![device, excluding],
        |row| row.get(0),
    )?;
    if retained >= MAX_RETAINED_AGENT_BLOBS {
        return Err(SecretError::Limit);
    }
    Ok(())
}
