// A device whose bridge keeps task comments the way the real one does: each
// `tasks.comment` adds one, whether or not its reply arrives. It greets with
// the checked-in greeting that the bridge's own contract tests hold to.
import hello from "../../fixtures/api/v1/session.hello.json";
import { normalizeError } from "../src/core/bridgeApi/v1/index.js";
import { createWriteOperationService } from "../src/core/writeOperations.js";
import { memoryWriteCache } from "./memoryWriteCache.js";

export const realGreeting = () => structuredClone(hello.result);

export const lostReply = () => normalizeError(Object.assign(new Error("the connection closed"), { uncertain: true }));
export const neverSent = () => normalizeError(Object.assign(new Error("no connection"), { uncertain: false }));
export const refusal = (code, message) => normalizeError(Object.assign(new Error(message),
  { bridgeRefusal: true, error_code: code, uncertain: false }));

/** `faults` holds one entry per comment call: what happens instead of a plain
 * answer. `stores` says whether the bridge kept the comment. */
export function reviewBridge({ faults = [], timeline = [] } = {}) {
  let serial = 0;
  const bridge = {
    timeline: [...timeline], calls: [], faults: [...faults], readable: true,
    comments: () => bridge.timeline.filter((entry) => entry.type === "comment"),
    sent: () => bridge.calls.filter(([method]) => method === "tasks.comment").map(([, params]) => params),
    store({ task_id, body, ...rest }) {
      const comment = { type: "comment", id: `tc-${++serial}`, author: { kind: "user" }, body: body.trim(), refs: [], attachments: [], ...rest };
      bridge.timeline.push(comment);
      return comment;
    },
    async callRpc(method, params) {
      bridge.calls.push([method, structuredClone(params)]);
      if (method === "tasks.get") {
        if (!bridge.readable) throw neverSent();
        return { task: { id: params.task_id }, timeline: structuredClone(bridge.timeline) };
      }
      const fault = bridge.faults.shift();
      if (fault?.before) await fault.before();
      const comment = !fault?.error || fault.stores ? bridge.store(params) : null;
      if (fault?.error) throw fault.error;
      return { task: { id: params.task_id }, comment };
    },
  };
  return bridge;
}

/** The durable write service the app uses, over an in-memory cache. */
export function reviewWrites({ cache = memoryWriteCache() } = {}) {
  let id = 0;
  const service = createWriteOperationService({ cache, randomUUID: () => `op-${++id}`, setTimeout: () => 1, clearTimeout: () => {}, random: () => 0.5 });
  const greeting = realGreeting();
  const session = { onWriteFrame: () => () => {},
    callRaw: async () => ({ journal_incarnation: greeting.journal_incarnation, operations: [] }) };
  return { cache, service, connect: () => service.bind({ session, greeting }) };
}
