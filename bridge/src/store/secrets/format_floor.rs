use crate::secrets::vault::format_floor::FormatFloor;
use crate::store::StoreWriter;

impl StoreWriter {
    pub(crate) fn secret_vault_format_floor(&self) -> crate::secrets::Result<Option<FormatFloor>> {
        self.with_read(|snapshot| FormatFloor::from_database(snapshot))?
    }
}
