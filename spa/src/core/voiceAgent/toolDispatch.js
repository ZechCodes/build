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

function callControls(lifetime, { isLive, isHeld, onApproved }, remainingMs) {
  const { signal } = lifetime;
  const budget = workBudget(remainingMs, () => lifetime.abort("expired"));
  const isCurrent = () => isLive() && !isHeld() && !signal.aborted && budget.current();
  return {
    signal, isCurrent, approved: onApproved, close: budget.close,
    async waitForUser(show) {
      if (!isCurrent()) return false;
      budget.pause();
      try { return await show(); }
      finally { if (!signal.aborted) budget.resume(); }
    },
  };
}

/** Each admitted call has authority only until its session or call is retired. */
export function createToolDispatch({ handler, tools, signal, isLive, isHeld, isRegistered, onApproved = () => {} }) {
  const pending = new Map();

  function retire(id, reason = "cancelled") {
    pending.get(id)?.abort(reason);
    pending.delete(id);
  }

  async function schema() {
    try {
      const definitions = typeof tools === "function" ? await tools({ signal }) : tools;
      return !signal.aborted && isRegistered() && Array.isArray(definitions) ? definitions : [];
    } catch {
      return [];
    }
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
    const controls = callControls(lifetime, { isLive, isHeld, onApproved }, call.remainingMs ?? 12_000);
    const cancelled = Promise.withResolvers();
    lifetime.signal.addEventListener("abort", () => {
      cancelled.resolve({ error: lifetime.signal.reason });
    }, { once: true });
    const work = async () => {
      try {
        return await handler(call, controls);
      } catch {
        return { error: "failed" };
      }
    };
    try {
      const result = await Promise.race([work(), cancelled.promise]);
      return controls.isCurrent() ? result : { error: lifetime.signal.reason ?? "cancelled" };
    } finally {
      controls.close();
      if (pending.get(call.id) === lifetime) pending.delete(call.id);
      if (!lifetime.signal.aborted) lifetime.abort("finished");
    }
  }

  return {
    schema, dispatch, retire,
    busy: () => pending.size > 0,
    cancelAll: (reason) => { for (const id of pending.keys()) retire(id, reason); },
  };
}
