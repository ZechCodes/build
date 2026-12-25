// Going to one of the reader's own messages that is not loaded yet (#462).
//
// The history down to it is read first and drawn once, so the reader lands on
// the message instead of watching page after page go by. One jump at a time:
// pressing another marker meanwhile changes where the read is going.

/**
 * - `load(reached)`: reads older history until `reached(floor)`. Answers
 *   "loaded", "failed", or "left" when the reader went elsewhere.
 * - `land(sequence)`: draws the message and goes to it. False when the loaded
 *   history does not hold it.
 * - `showLoading(sequence | null)`: which marker is being loaded.
 * - `notify(summary, detail)`: says what went wrong.
 */
export function createUserMarkJump({ load, land, showLoading, notify }) {
  let wanted = null;
  let running = false;

  const settle = (target, outcome) => {
    if (outcome === "failed") notify("Could not load that message", "Press its marker to try again.");
    else if (outcome === "loaded" && !land(target)) notify("That message is no longer in this conversation", "");
  };

  const run = async () => {
    while (wanted !== null) {
      const target = wanted;
      const outcome = await load((floor) => wanted === null || floor <= wanted);
      if (wanted !== null && wanted !== target) continue;
      const cancelled = wanted === null;
      wanted = null;
      showLoading(null);
      if (!cancelled) settle(target, outcome);
    }
  };

  return {
    async to(sequence) {
      wanted = sequence;
      showLoading(sequence);
      if (running) return;
      running = true;
      try { await run(); } finally { running = false; }
    },
    /** The reader went somewhere else instead. */
    cancel() {
      if (wanted === null) return;
      wanted = null;
      showLoading(null);
    },
  };
}
