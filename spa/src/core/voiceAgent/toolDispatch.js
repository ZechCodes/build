import { howItEnded } from "./lateChange.js";
import { onItsOwn } from "./listAnswers.js";
import { createReplyRooms } from "./replyRoom.js";

function workBudget(remaining, expire) {
  let deadline, timer;
  function resume() {
    deadline = performance.now() + remaining;
    timer = setTimeout(expire, remaining);
  }
  resume();
  return {
    current: () => deadline === null || performance.now() < deadline,
    pause() {
      remaining = deadline - performance.now();
      deadline = null;
      clearTimeout(timer);
    },
    resume,
    close: () => clearTimeout(timer),
  };
}

function callControls(lifetime, { isLive, isHeld, onApproved, room }, remainingMs) {
  const { signal } = lifetime;
  const budget = workBudget(remainingMs, () => lifetime.abort("expired"));
  const isCurrent = () => isLive() && !isHeld() && !signal.aborted && budget.current();
  let sent = false;
  let firstWasSent = () => false;
  const shared = new Set();
  /** Waiting for someone else takes nothing from the time this call has. */
  async function paused(wait) {
    budget.pause();
    try { return await wait(); }
    finally { if (!signal.aborted) budget.resume(); }
  }
  return {
    signal, isCurrent, approved: onApproved, close: budget.close,
    /** Build has sent the change this call is for, so it may go through whatever
     * becomes of the call. */
    sent() { sent = true; },
    /** Whether it did so itself, whatever the calls it stands or falls with did. */
    hasSent: () => sent,
    wasSent: () => sent || firstWasSent() || [...shared].some((first) => first.wasSent()),
    /** This call repeats a change another call is making, so that one being sent
     * counts for both, until it fails and this call makes the change itself. */
    repeats(first) { firstWasSent = first?.wasSent ?? (() => false); },
    /** Part of this change is one that another call is making or has made, so
     * that one being sent counts for both. */
    shares(first) { shared.add(first); },
    waitForUser: async (show) => isCurrent() ? paused(() => room.away(show)) : false,
    /** What `packed` answers with within the bytes it is given. */
    fit: async (packed) => isCurrent() ? paused(() => room.fit(packed)) : onItsOwn(packed),
  };
}

/** Each admitted call has authority only until its session or call is retired. */
export function createToolDispatch({ handler, tools, startingMap, signal, isLive, isHeld, isRegistered, onApproved = () => {} }) {
  const pending = new Map();
  const rooms = createReplyRooms();

  function retire(id, reason = "cancelled") {
    pending.get(id)?.abort(reason);
    pending.delete(id);
  }

  /** What the registration supplies for this session, and nothing when it can't. */
  async function supplied(source) {
    try {
      const value = typeof source === "function" ? await source({ signal }) : source;
      return !signal.aborted && isRegistered() ? value : undefined;
    } catch {
      return undefined;
    }
  }

  async function schema() {
    const definitions = await supplied(tools);
    return Array.isArray(definitions) ? definitions : [];
  }

  function refusal(call) {
    if (!isLive()) return "cancelled";
    if (isHeld()) return "held";
    if (!handler || !isRegistered()) return "unavailable";
    if (pending.has(call.id)) return "duplicate";
    return null;
  }

  async function dispatch(call) {
    const error = refusal(call);
    if (error) return { error };
    const lifetime = new AbortController();
    pending.set(call.id, lifetime);
    const room = rooms.open(call.responseId ?? call.id);
    const current = () => isLive() && isRegistered() && (call.requestCurrent?.() ?? true);
    const controls = callControls(lifetime, { isLive: current, isHeld, onApproved, room }, call.remainingMs ?? 12_000);
    const cancelled = Promise.withResolvers();
    lifetime.signal.addEventListener("abort", cancelled.resolve, { once: true });
    const work = async () => {
      try {
        return await handler(call, controls);
      } catch {
        return { error: "failed" };
      }
    };
    const cutShort = (result) => {
      const reason = lifetime.signal.reason ?? "cancelled";
      return controls.wasSent() ? howItEnded(reason, result) : { error: reason };
    };
    let answer;
    try {
      const result = work();
      const finished = await Promise.race([result, cancelled.promise]);
      answer = controls.isCurrent() ? finished : await cutShort(result);
      return answer;
    } finally {
      room.close(answer);
      controls.close();
      if (pending.get(call.id) === lifetime) pending.delete(call.id);
      if (!lifetime.signal.aborted) lifetime.abort("finished");
    }
  }

  return {
    schema, startingMap: () => supplied(startingMap), dispatch, retire,
    busy: () => pending.size > 0,
    cancelAll: (reason) => { for (const id of pending.keys()) retire(id, reason); },
  };
}
