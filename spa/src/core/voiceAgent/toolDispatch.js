/** Each admitted call has authority only until its session or call is retired. */
export function createToolDispatch({ handler, tools, signal, isLive, isHeld, isRegistered }) {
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

  async function dispatch(call) {
    if (!isLive()) return { error: "cancelled" };
    if (isHeld()) return { error: "held" };
    if (!handler || !isRegistered()) return { error: "unavailable" };
    if (pending.has(call.id)) return { error: "duplicate" };
    const lifetime = new AbortController();
    pending.set(call.id, lifetime);
    const isCurrent = () => isLive() && !isHeld() && !lifetime.signal.aborted;
    const cancelled = Promise.withResolvers();
    lifetime.signal.addEventListener("abort", () => {
      cancelled.resolve({ error: lifetime.signal.reason });
    }, { once: true });
    const work = async () => {
      try {
        return await handler(call, { signal: lifetime.signal, isCurrent });
      } catch {
        return { error: "failed" };
      }
    };
    try {
      const result = await Promise.race([work(), cancelled.promise]);
      return isCurrent() ? result : { error: lifetime.signal.reason ?? "cancelled" };
    } finally {
      if (pending.get(call.id) === lifetime) pending.delete(call.id);
      if (!lifetime.signal.aborted) lifetime.abort("finished");
    }
  }

  return {
    schema, dispatch, retire,
    cancelAll: (reason) => { for (const id of pending.keys()) retire(id, reason); },
  };
}
