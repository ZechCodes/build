//! Conversation reset reserves its members, never the whole device. The
//! claim and the settlement each reserve the complete member set: settlement
//! unions the members carried from the claim with the members bound now, so
//! a binding change during the unlocked interval is covered and refused.
use super::{AppState, ConversationAddress};
use crate::agent::Agent;
use crate::app::read_context::ReadContext;
use crate::app::runtime::agents::scoped::{roster_set, spawn};
use crate::app::scopes::OwnerChain;
use crate::app::AppMutex;
use crate::timing::{FrameTimer, LockedFor};
use std::collections::BTreeSet;

const STALE_BINDING: &str = "stale conversation binding; reset target changed";

/// What the claim reserved, carried through the deferred outcome.
pub(in crate::app) struct ResetScope {
    conversation: String,
    canonical_owner: String,
    members: Vec<String>,
}

impl ResetScope {
    pub(in crate::app) fn new(address: &ConversationAddress, agents: &[Agent]) -> Self {
        Self {
            conversation: address.conversation_id.clone(),
            canonical_owner: address.conversation_entity_id.clone(),
            members: agents.iter().map(|agent| agent.id.clone()).collect(),
        }
    }

    /// The carried members wherever they are bound now, plus every live
    /// member. Unknown ownership falls back to the device.
    fn settlement_chains(&self, context: &ReadContext) -> Option<Vec<OwnerChain>> {
        let mut chains =
            context.delivery_owners(&self.canonical_owner, Some(&self.conversation))?;
        for agent in &self.members {
            chains.push(context.resolve_scope_owner(None, Some(agent)).ok()?);
        }
        Some(chains)
    }

    /// The roster grant stands only while no plan in it is linked; a linked
    /// plan settles under the device, like the claim did.
    pub(in crate::app) fn lock_settlement<'a>(
        &self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
    ) -> LockedFor<'a, AppState> {
        let Ok(app) = state.reserve_published(timer, |context| {
            roster_set(&self.settlement_chains(context)?)
        }) else {
            return timer.lock(state);
        };
        if spawn::device(&app) || self.unlinked_at_settlement(&app) {
            return app;
        }
        drop(app);
        timer.lock(state)
    }

    fn unlinked_at_settlement(&self, app: &AppState) -> bool {
        let published = app.read_context.load();
        published
            .as_ref()
            .and_then(|context| self.settlement_chains(context))
            .is_some_and(|chains| app.unlinked_rosters(&chains))
    }
}

impl AppState {
    /// A member that joined or left while no grant was held changes what the
    /// reset would clear. Refuse before anything is applied.
    pub(super) fn guard_reset_members(
        &self,
        conversation: &str,
        agents: &[Agent],
    ) -> Result<(), String> {
        let carried: BTreeSet<&str> = agents.iter().map(|agent| agent.id.as_str()).collect();
        let mut live = BTreeSet::new();
        for owner in self.runs.keys().chain(self.plans.keys()) {
            live.extend(
                self.entity_agents(owner)?
                    .iter()
                    .filter(|agent| agent.conversation_id() == conversation)
                    .map(|agent| agent.id.as_str()),
            );
        }
        if live == carried {
            Ok(())
        } else {
            Err(STALE_BINDING.into())
        }
    }
}
