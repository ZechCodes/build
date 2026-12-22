// An agent the rail was told to open before its roster names it.
//
// A link to an agent that was just made can reach the rail ahead of the roster
// that lists it. Falling back to another conversation there would lose the
// link, and the next message would go to the wrong agent. So the choice is held
// until the roster names the agent, the reader chooses something else, or the
// time runs out, which is what a link to a deleted agent comes to.

import { PENDING_GRACE_MS } from "./optimistic.js";

export const AWAITED_AGENT_MS = PENDING_GRACE_MS;

const names = (agents, id) => agents.some((agent) => agent.id === id);

/**
 * `onMissing()` runs once per wait, when a read first lacks the agent: the time
 * to ask for a fresh roster. `onExpired()` runs when the wait is given up.
 */
export function createAwaitedAgent({ onMissing, onExpired }) {
  let awaitedId = null;
  let timer = null;

  const stop = () => {
    clearTimeout(timer);
    timer = null;
    awaitedId = null;
  };
  const expire = () => {
    stop();
    onExpired();
  };

  return {
    /** Wait for this agent, unless `roster` already names it, instead of any
     *  before it. Null waits for none. */
    expect(agentId, roster) {
      stop();
      awaitedId = names(roster, agentId) ? null : agentId;
    },
    /** Whether a read must leave the selection alone. `roster` is what the
     *  bridge last said, `shown` the same with this client's pending changes. */
    holds({ roster, shown }) {
      if (names(roster, awaitedId)) stop();
      if (!awaitedId || names(shown, awaitedId)) return false;
      if (timer === null) {
        timer = setTimeout(expire, AWAITED_AGENT_MS);
        onMissing();
      }
      return true;
    },
    stop,
  };
}
