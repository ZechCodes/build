//! The `harnesses.changed` push: the harness inventory moved, so the
//! snapshot a client holds is out of date (#434).
//!
//! The inventory is a service of its own (`harness::inventory`), sweeping
//! whether or not anyone is connected; this only follows its revision for
//! each greeted session, the way `models.changed` follows the CLI readings.

use std::sync::Arc;

use super::AppState;
use crate::harness::inventory::Inventory;

impl AppState {
    /// Serve `harnesses.*`, and announce their changes, from `inventory`
    /// rather than the process's own.
    pub fn with_harness_inventory(mut self, inventory: Arc<Inventory>) -> Self {
        self.harness_inventory = inventory;
        self
    }

    pub(crate) fn harness_inventory(&self) -> &Arc<Inventory> {
        &self.harness_inventory
    }
}
