/** Whether the page is on screen right now. The gate every poll — and every
 *  pushed change event — consults, so both answer the same question the same
 *  way. */
export function pageVisible() {
  return typeof document === "undefined" || !document.hidden;
}

// Chromium moves focus into an embedded project page by blurring the
// parent window, even though the document still owns keyboard focus.
export function focusInFrame() {
  return globalThis.document?.activeElement?.tagName === "IFRAME" && document.hasFocus();
}

// A covered window can stay visible throughout a desktop switch. Give it the
// same catch-up as a shown tab, but avoid a full read on every quick alt-tab.
// Wall time also advances while the page's timers are frozen.
const FOCUS_AWAY_MS = 5_000;

export function onSyncReturn(back) {
  const doc = globalThis.document, win = globalThis.window;
  let blurredAt = null;
  const blur = () => { if (!focusInFrame()) blurredAt = Date.now(); };
  const visible = () => {
    blurredAt = null; // the paired focus event has no second gap to repair
    if (pageVisible()) back("visible");
  };
  const focus = () => {
    const away = blurredAt !== null && Date.now() - blurredAt >= FOCUS_AWAY_MS;
    blurredAt = null;
    if (away && pageVisible()) back("focus");
  };
  doc?.addEventListener("visibilitychange", visible);
  win?.addEventListener("blur", blur);
  win?.addEventListener("focus", focus);
  return () => {
    doc?.removeEventListener("visibilitychange", visible);
    win?.removeEventListener("blur", blur);
    win?.removeEventListener("focus", focus);
  };
}

/** Gate a poll callback on page visibility: a hidden tab's timers keep firing
 *  (browser-throttled), and every firing drives the bridge's expensive diff
 *  work — so hidden tabs skip the call entirely and the next visible tick
 *  catches up. Wrap the interval CALLBACK, never the direct call sites, so
 *  mounting and user actions always go through. */
export function whenVisible(fn) {
  return (...args) => (pageVisible() ? fn(...args) : undefined);
}
