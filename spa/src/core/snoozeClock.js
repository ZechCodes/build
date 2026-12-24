// Repaints what a snooze holds back once it ends (#343).
//
// Nothing arrives to mark the moment a snooze runs out, so every surface that
// paints a count or a badge from the cache keeps one of these: it is handed the
// items on each paint and calls back when the earliest of them ends. A page
// that was suspended past the end is caught up when it wakes.

import { nextSnoozeEnd } from "./snooze.js";

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export function createSnoozeClock(onEnd) {
  let timer = null;
  let end = null;
  let listening = false;

  const clear = () => {
    clearTimeout(timer);
    timer = null;
  };

  function check() {
    if (end === null) return;
    if (Date.now() < end) {
      arm();
      return;
    }
    end = null;
    onEnd();
  }

  function arm() {
    clear();
    timer = setTimeout(check, Math.min(MAX_TIMEOUT_MS, end - Date.now()));
  }

  /** Listens only once something is snoozed; most surfaces never need it. */
  function listen() {
    if (listening) return;
    listening = true;
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pageshow", check);
  }

  return {
    /** Wait for the first of these to end; replaces what was waited for. */
    follow(items) {
      const next = nextSnoozeEnd(items);
      if (next === end) return;
      end = next;
      clear();
      if (end === null) return;
      listen();
      arm();
    },
    dispose() {
      end = null;
      clear();
      if (!listening) return;
      listening = false;
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pageshow", check);
    },
  };
}
