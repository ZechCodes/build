use super::{AgentWrite, ConversationAddress, ReviewerMessage};
use crate::models::AgentProvider;
use crate::thread::{MessageDeliveryStatus, MessageReply, ThreadItem, ThreadMessage};
use serde_json::Value;

impl AgentWrite<'_> {
    pub(super) fn quote_chat_reply(
        &mut self,
        params: &Value,
        address: &ConversationAddress,
        provider: AgentProvider,
        messages: &mut [ReviewerMessage],
    ) -> Result<(), String> {
        let Some(target) = params.get("reply_to") else {
            return Ok(());
        };
        let id = target
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .ok_or("invalid reply_to: expected a message ID")?;
        let [message] = messages else {
            return Err("invalid reply_to: expected a single chat message".into());
        };
        if params.get("option_reply").is_some() {
            return Err("invalid reply_to: option replies already address a message".into());
        }
        if crate::harness::harness_for(provider).requires_unadorned_command(message.body.trim()) {
            return Err("invalid reply_to: send the provider command on its own".into());
        }
        let source = self.chat_reply_target(address, id)?;
        let name = self.agent_name(&address.conversation_entity_id, &address.conversation_id);
        message.reply_to = Some(MessageReply::from_message(&source, name.as_deref()));
        Ok(())
    }

    fn chat_reply_target(
        &mut self,
        address: &ConversationAddress,
        id: &str,
    ) -> Result<ThreadMessage, String> {
        let thread = self.conversation_at(address)?;
        let floor = thread.history_start_sequence.unwrap_or_default();
        let resident = thread.items.iter().rev().find_map(|item| match item {
            ThreadItem::Message(message) if message.id == id => Some(message.clone()),
            _ => None,
        });
        let source = match resident {
            None if thread.total_item_count() > thread.items.len() as u64 => self
                .with_store(|store| store.thread_message_by_id(&address.conversation_id, id))
                .transpose()
                .map_err(|error| format!("conversation store: {error}"))?
                .flatten(),
            source => source,
        };
        source
            .filter(|message| {
                message.sequence >= floor
                    && message.delivery_status != Some(MessageDeliveryStatus::Dismissed)
            })
            .ok_or_else(|| "unknown reply_to message in this conversation".to_string())
    }
}
