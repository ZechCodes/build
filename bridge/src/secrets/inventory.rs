use super::*;
use crate::store::secrets::inventory::{InventoryPage, InventoryQuery};
use crate::store::ReadConnection;

impl SecretService {
    pub(crate) fn inventory_page(
        &self,
        query: &InventoryQuery,
        connection: Option<&mut ReadConnection>,
    ) -> Result<InventoryPage> {
        // One key check for effective eligibility. Committed metadata describes
        // each grant's presence; only get authenticates the selected ciphertext.
        let check_key = || match query {
            InventoryQuery::Agent { .. } => self.vault()?.validate_key(),
            _ => Ok(()),
        };
        let device = self.device_id();
        match connection {
            Some(connection) => {
                check_key()?;
                let clock = self.inner.read_clock.snapshot();
                connection.read(|read| read.secret_inventory_with_clock(device, query, &clock))?
            }
            None => {
                let clock = self.state();
                check_key()?;
                self.inner
                    .writer
                    .secret_inventory_with_clock(device, query, &clock)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::GrantScope;
    use std::{sync::mpsc, time::Duration};

    #[test]
    fn inventory_read_keeps_monotonic_expiry_while_writer_holds_clock() {
        let fixture = release_tests::Fixture::new();
        let caller = &fixture.caller;
        let project = GrantScope::Project {
            project_id: caller.project_id.clone(),
        };
        let expiring = fixture.secret(project.clone(), Some(10));
        let live = fixture.secret_named(project, None, "SYNTHETIC_OTHER", "synthetic-user");
        let query = InventoryQuery::Agent {
            project_id: caller.project_id.clone(),
            owner_id: caller.owner_id.clone(),
            agent_id: caller.agent_id.clone(),
            conversation_id: caller.conversation_id.clone(),
            generation: caller.generation.clone(),
            include_task_attachments: false,
            include_environment: false,
            secret_ids: Some(vec![expiring.context.id, live.context.id.clone()]),
            limit: 10,
            after: None,
        };
        fixture.set_time(1005, 10);
        let mut connection = fixture.store.read_pool().try_acquire().unwrap();
        let service = &fixture.service;
        let (send, receive) = mpsc::channel();
        let result = std::thread::scope(|scope| {
            let _clock = service.state();
            let writer = fixture.store.writer_for_test();
            let _transaction = writer.unchecked_transaction().unwrap();
            scope.spawn(move || {
                send.send(service.inventory_page(&query, Some(&mut connection)))
                    .unwrap();
            });
            receive.recv_timeout(Duration::from_secs(2))
        });
        let page = result
            .expect("inventory read should finish while the writer holds the secret clock")
            .unwrap();
        assert_eq!(page.server_now, 1005);
        assert_eq!(page.secrets.len(), 1);
        assert_eq!(page.secrets[0].secret_id, live.context.id);
    }
}
