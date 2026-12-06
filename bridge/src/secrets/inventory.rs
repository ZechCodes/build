use super::*;
use crate::store::secrets::inventory::{InventoryPage, InventoryQuery};
use crate::store::ReadConnection;

impl SecretService {
    pub(crate) fn inventory_page(
        &self,
        query: &InventoryQuery,
        connection: Option<&mut ReadConnection>,
    ) -> Result<InventoryPage> {
        let clock = self.state();
        // One key check for effective eligibility. Committed metadata describes
        // each grant's presence; only get authenticates the selected ciphertext.
        if matches!(query, InventoryQuery::Agent { .. }) {
            self.vault()?.validate_key()?;
        }
        let device = self.device_id();
        match connection {
            Some(connection) => {
                connection.read(|read| read.secret_inventory_with_clock(device, query, &clock))?
            }
            None => self
                .inner
                .writer
                .secret_inventory_with_clock(device, query, &clock),
        }
    }
}
