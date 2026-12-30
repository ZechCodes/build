//! Store reads, transactions, notifications, and boot recovery stay in adapters.

use std::collections::HashMap;

use crate::operation::{OperationReceipt, OperationStatus};

/// Owned by the post through its save. It can move to the SQL worker with
/// the candidate record and is dropped with that candidate on failure.
pub(in crate::app) struct PendingOperationAcceptance {
    pub(in crate::app) conversation_owner_id: String,
    pub(in crate::app) receipt: OperationReceipt,
    pub(in crate::app) secrets: Option<crate::secrets::SecretPostBinding>,
    pub(in crate::app) webhook: Option<crate::store::webhook_hooks::WebhookPostAdmission>,
}

impl PendingOperationAcceptance {
    pub(in crate::app) fn check_owner(&self, owner_id: &str) -> Result<(), String> {
        if self.conversation_owner_id != owner_id {
            return Err("thread.post: conversation owner changed".into());
        }
        Ok(())
    }
}

#[derive(Default)]
pub(in crate::app) struct OperationLedger {
    receipts: HashMap<String, OperationReceipt>,
}

impl OperationLedger {
    pub(in crate::app) fn forget_conversation(&mut self, conversation_id: &str) {
        self.receipts
            .retain(|_, receipt| receipt.conversation_id != conversation_id);
    }

    /// Only successful no-Store saves hydrate this process-local mirror.
    pub(in crate::app) fn remember_in_memory_acceptance(&mut self, receipt: &OperationReceipt) {
        self.receipts
            .insert(receipt.operation_id.clone(), receipt.clone());
    }

    pub(in crate::app) fn cached(&self, operation_id: &str) -> Option<&OperationReceipt> {
        self.receipts.get(operation_id)
    }

    pub(in crate::app) fn read_snapshot(&self) -> HashMap<String, OperationReceipt> {
        self.receipts.clone()
    }

    /// No-Store compare-and-set decision. Never use this as a second gate after
    /// an authoritative Store transition has succeeded.
    pub(in crate::app) fn cached_has_status(
        &self,
        operation_id: &str,
        expected: OperationStatus,
    ) -> bool {
        self.receipts
            .get(operation_id)
            .is_some_and(|receipt| receipt.status == expected)
    }

    /// Record an already-authorized transition without checking cached status.
    ///
    /// The Store-success adapter calls this unconditionally after Store returns
    /// true. The no-Store adapter first calls `cached_has_status`. Absence is
    /// silently ignored exactly as the current mirror update is.
    pub(in crate::app) fn record_transition_if_cached(
        &mut self,
        operation_id: &str,
        next: OperationStatus,
        execution_error: Option<&str>,
    ) -> Option<String> {
        let receipt = self.receipts.get_mut(operation_id)?;
        receipt.status = next;
        receipt.execution_error = execution_error.map(str::to_string);
        Some(receipt.entity_id.clone())
    }
}

#[cfg(test)]
mod tests;
