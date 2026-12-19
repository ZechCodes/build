const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** Update relative message times and Status holds without reading the wire.
 * Recheck after a suspended page wakes. */
export function createInboxClock(redraw) {
  let timer = null;
  let disposed = false;

  const clear = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const wake = () => {
    if (!disposed && !document.hidden) redraw();
  };
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("pageshow", wake);

  return {
    update(deadline, nowMs = Date.now()) {
      clear();
      if (disposed) return;
      if (!Number.isFinite(deadline)) return;
      timer = setTimeout(redraw, Math.min(MAX_TIMEOUT_MS, deadline - nowMs));
    },
    dispose() {
      disposed = true;
      clear();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("pageshow", wake);
    },
  };
}
