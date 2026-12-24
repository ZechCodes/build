// The real bridge process (bridge/examples/session_bridge.rs) as calls: from a
// session the way a tab's rpc makes them, from no session at all, and from an
// agent the way its harness does. It is built before the run
// (test/setup/bridgeFixtureBuild.js).
import { startSessionBridge } from "./bridgeFixture.js";

function answered({ ok, result, error, ...refusal }, name) {
  if (ok) return result;
  throw Object.assign(new Error(`${name}: ${error}`), { ...refusal, bridgeRefusal: true });
}

/** `onPush(session, frame)` hears every frame that answers no call. */
export function startBridgeCalls({ onPush }) {
  const { next, send, stop } = startSessionBridge({
    onLine: (line) => {
      if (!(line.session && line.frame) || "ok" in line.frame) return false;
      onPush(line.session, line.frame);
      return true;
    },
  });
  const sessions = new Map();
  let ids = 0;
  const outside = async (op, name) => {
    const id = ++ids;
    send({ ...op, id });
    return answered((await next((line) => line.direct && line.id === id)).reply, name);
  };
  return {
    stop, next,
    /** A call from no connected client: another device, or the agent's world. */
    direct: (method, params) => outside({ op: "direct", method, params }, method),
    /** One of an agent's own tool calls. */
    tool: ({ entityId, agentId }, tool, args) =>
      outside({ op: "tool", entity_id: entityId, agent_id: agentId, tool, arguments: args }, tool),
    /** A call on one session, the way this tab's rpc sends it. */
    call: async (session, method, params) => {
      const signal = sessions.get(session)?.signal;
      if (!signal || signal.aborted) throw new Error(`session ${session} is closed`);
      const id = ++ids;
      send({ op: "call", session, id, method, params });
      return answered((await next(
        (line) => line.session === session && line.frame?.id === id && "ok" in line.frame,
        20000,
        signal,
      )).frame, method);
    },
    open: async (session) => {
      sessions.set(session, new AbortController());
      send({ op: "open", session });
      await next((line) => line.session === session && line.opened);
    },
    close: async (session) => {
      // A real session RPC rejects its pending calls when its carrier closes.
      // Let the old cache pass stand down before the new session reads.
      sessions.get(session)?.abort();
      send({ op: "close", session });
      await next((line) => line.session === session && line.closed);
    },
  };
}
