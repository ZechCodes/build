//! Exact source authority for management operations over the inventory projection.
mod audit;
#[cfg(test)]
pub(crate) mod edit;

use super::inventory::{InventoryRow, InventorySource};
use super::{
    change::SecretChange, inventory, material, metadata, records, revoke, task, writes, BlobOrigin,
    BlobStatus,
};
use crate::api::v1::secrets::{ManagementRevokeParams, ManagementRevokeReceipt};
use crate::secrets::{Result, SecretError};
use crate::store::StoreWriter;
use rusqlite::{Connection, Transaction};

pub(crate) struct ManagementTarget {
    pub row: InventoryRow,
    pub current: BlobStatus,
    pub origin: BlobOrigin,
}

/// Call inside the read snapshot or the final write transaction. The inventory
/// binds durable project ownership, including task grants and historical Agent
/// bindings. Archive does not remove the device user's management authority.
pub(crate) fn authorize(
    connection: &Connection,
    retries: Option<&super::SecretReadRetries>,
    device: &str,
    principal: &str,
    source: &InventorySource,
    secret_id: &str,
    now: i64,
) -> Result<ManagementTarget> {
    if principal != "device_user" {
        return Err(SecretError::Unavailable);
    }
    let row = inventory::source_row(connection, retries, device, source, secret_id, now)?;
    let (current, origin) =
        material::status(connection, secret_id)?.ok_or(SecretError::Unavailable)?;
    if current.device_id != device {
        return Err(SecretError::Unavailable);
    }
    Ok(ManagementTarget {
        row,
        current,
        origin,
    })
}

impl StoreWriter {
    pub(crate) fn secret_management_revoke(
        &self,
        device: &str,
        principal: &str,
        asked: &ManagementRevokeParams,
        live: impl Fn() -> bool,
        observe: impl FnOnce(&Transaction<'_>, &BlobStatus) -> Result<(i64, bool)>,
    ) -> Result<(ManagementRevokeReceipt, bool)> {
        crate::secrets::validate_uuid(&asked.operation_id)?;
        let key = revoke::ReceiptKey {
            device,
            creator: principal,
            operation_id: &asked.operation_id,
            secret_id: &asked.secret_id,
            request: serde_json::to_string(&("management", &asked.scope, &asked.secret_id))
                .map_err(|_| SecretError::Invalid)?,
        };
        let (receipt, change) = writes::durable(self, |tx| {
            require_live(&live)?;
            let server_now = metadata::now().max(records::highwater(tx)?);
            let target = authorize(
                tx,
                None,
                device,
                principal,
                &asked.scope,
                &asked.secret_id,
                server_now,
            )?;
            if let Some(receipt) = key.recover(tx)? {
                require_live(&live)?;
                return Ok((receipt, None));
            }
            let (now, expired) = observe(tx, &target.current)?;
            let now = now.max(
                target
                    .current
                    .attached_at
                    .unwrap_or(target.current.created_at),
            );
            revoke::prune_in(tx, now)?;
            let (receipt, change) = target.revoke(tx, principal, now, expired)?;
            key.accept(tx, &receipt, now)?;
            require_live(&live)?;
            Ok((receipt, change))
        })?;
        self.publish_secret_changes(change.as_slice());
        Ok((receipt, change.is_some()))
    }
}

fn require_live(live: impl FnOnce() -> bool) -> Result<()> {
    if live() {
        Ok(())
    } else {
        Err(SecretError::Unauthorized)
    }
}

impl ManagementTarget {
    fn revoke(
        mut self,
        tx: &Transaction<'_>,
        principal: &str,
        now: i64,
        expired: bool,
    ) -> Result<(ManagementRevokeReceipt, Option<SecretChange>)> {
        if let Some(revoked_at) = self.current.revoked_at {
            return Ok((
                ManagementRevokeReceipt {
                    secret: self.row,
                    revoked_at,
                },
                None,
            ));
        }

        let reason = if expired { "expired" } else { "revoked" };
        let change = self.retire(tx, principal, now, reason)?;
        let (current, _) =
            material::status(tx, &self.current.id)?.ok_or(SecretError::Unavailable)?;
        let revoked_at = current.revoked_at.ok_or(SecretError::Unavailable)?;
        self.row.revision = current.revision;
        self.row.status = reason.into();
        Ok((
            ManagementRevokeReceipt {
                secret: self.row,
                revoked_at,
            },
            Some(change),
        ))
    }

    fn retire(
        &self,
        tx: &Transaction<'_>,
        principal: &str,
        now: i64,
        reason: &'static str,
    ) -> Result<SecretChange> {
        if matches!(self.origin, BlobOrigin::Task) {
            let change = SecretChange::capture(tx, &self.current.id)?.retired()?;
            task::retire_task_secret_in(tx, &self.current.id, principal, now, reason)?;
            Ok(change)
        } else {
            let change = material::retire_in(tx, &self.current, self.origin, now, reason)?;
            audit::attribute_revocation(tx, &self.current.id, principal, reason)?;
            Ok(change)
        }
    }
}
