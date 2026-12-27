// How often updates that arrive on their own are taken up (#2033).
//
// A load, a reconnect or a busy project writes the cache dozens of times a
// second, and a surface that answered each write with a read or a redraw spent
// its time on states nobody saw. Here the first update is taken up at once and
// the ones right behind it together. The wait between two runs grows while
// updates keep coming, up to LONGEST_WAIT_MS, and it is counted from the last
// run, so a stream that never stops is still taken up that often.
//
// What the user does never waits. A press or a key opens a moment in which
// every update is taken up at once, because the change it makes reaches a
// surface through the same cache as everyone else's.
//
// Timers, not animation frames: a hidden tab gets no frames, and its title and
// badge are counted from what is drawn.

import { isTextEntry } from "./openSurface.js";

const SHORTEST_WAIT_MS = 16;
export const LONGEST_WAIT_MS = 250;
/** No run for this long, and the next updates are the start of something new.
 * Longer than the longest wait, or a steady stream would look quiet each time it waited that long. */
const QUIET_MS = 2 * LONGEST_WAIT_MS;
/** How long after a press what arrives may be its answer. */
export const USER_ACTS_MS = 1000;

const PRESSES = ["pointerup", "click", "change", "submit", "drop"];
const followed = new WeakSet();
let actedAt = -Infinity;

const noteAct = () => { actedAt = performance.now(); };
/** Typing changes only the field; Enter and Escape act, and so does a key pressed anywhere else. */
const keyActs = (event) => event.key === "Enter" || event.key === "Escape" || !isTextEntry(event.target);

function followUser(view) {
  if (!view?.addEventListener || followed.has(view)) return;
  followed.add(view);
  const options = { capture: true, passive: true };
  for (const type of PRESSES) view.addEventListener(type, noteAct, options);
  view.addEventListener("keydown", (event) => { if (keyActs(event)) noteAct(); }, options);
}

/**
 * Pace `run`. `now()` runs it at once, with whatever was waiting; `soon()` is
 * for an update nobody asked for, and runs it now or with the others behind
 * it. `stop()` drops what is waiting.
 */
export function createPace(run) {
  let ranAt = -Infinity;
  let wait = SHORTEST_WAIT_MS;
  let timer = null;
  followUser(globalThis.window);

  function stop() {
    clearTimeout(timer);
    timer = null;
  }

  function take(nextWait) {
    stop();
    const at = performance.now();
    wait = at - ranAt >= QUIET_MS ? SHORTEST_WAIT_MS : nextWait;
    ranAt = at;
    run();
  }

  /** Leaves the wait as it is: only updates nobody asked for make it longer. */
  const now = () => take(wait);
  const together = () => take(Math.min(wait * 2, LONGEST_WAIT_MS));

  function soon() {
    const at = performance.now();
    if (at - actedAt < USER_ACTS_MS) now();
    else if (at - ranAt >= wait) together();
    else timer ??= setTimeout(together, ranAt + wait - at);
  }

  return { now, soon, stop };
}
