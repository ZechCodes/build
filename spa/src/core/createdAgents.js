// Agents this client made that no cached roster names yet.
//
// `agent.add` answers with the agent itself, and the roster that lists it can
// follow seconds later (#296). A chat opened on the new agent in between has a
// confirmed recipient and nothing to draw it from, so the answer is kept here
// and laid over the roster until the roster has its own word on the agent.
//
// In memory, and not in the cached roster: a roster read before the agent was
// made can land after it, and would take the agent off again.

const agentsByOwner = new Map();

const ownerKey = ({ deviceId, entityId }) => JSON.stringify([deviceId, entityId]);
const heldFor = (owner) => agentsByOwner.get(ownerKey(owner)) || [];

const keep = (owner, agents) => {
  if (agents.length) agentsByOwner.set(ownerKey(owner), agents);
  else agentsByOwner.delete(ownerKey(owner));
};

/** Keep the agent `agent.add` answered with. One without its conversation's id
 *  is left to the roster: a chat bound to a guess could not be bound again. */
export function rememberCreatedAgent(owner, agent) {
  if (!owner.entityId || !agent?.id || !agent.conversation_id) return;
  keep(owner, [...heldFor(owner).filter((held) => held.id !== agent.id), agent]);
}

/** The roster with this client's own new agents after it. */
export function withCreatedAgents(owner, roster) {
  const missing = heldFor(owner).filter((held) => !roster.some((agent) => agent.id === held.id));
  return missing.length ? [...roster, ...missing] : roster;
}

/** Drop what the roster now names: from here on it alone says who exists. */
export function settleCreatedAgents(owner, roster) {
  keep(owner, heldFor(owner).filter((held) => !roster.some((agent) => agent.id === held.id)));
}

export function forgetCreatedAgent(owner, agentId) {
  keep(owner, heldFor(owner).filter((held) => held.id !== agentId));
}

export const resetCreatedAgents = () => agentsByOwner.clear();
