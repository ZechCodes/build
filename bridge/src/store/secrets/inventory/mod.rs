//! Internal device-user inventory over a committed metadata snapshot.
use crate::secrets::Result;
use crate::store::StoreWriter;
use serde::Serialize;

#[derive(Serialize)]
pub struct InventoryPage {
    pub secrets: Vec<String>,
}

impl StoreWriter {
    pub fn secret_inventory_page(
        &self,
        _device: &str,
        _project: &str,
        _limit: usize,
    ) -> Result<InventoryPage> {
        Ok(InventoryPage { secrets: vec![] })
    }
}

#[cfg(test)]
mod tests;
