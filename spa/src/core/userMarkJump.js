// Going to a message in a chat that may not be loaded yet (#462): one of the
// reader's own from its marker, or an alert's (core/messageJump.js).
//
// The history down to it is read first and drawn once, so the reader lands on
// the message instead of watching page after page go by. One jump at a time:
// pressing another marker meanwhile changes where the read is going.

/**
 * - `load(reached, wanted)`: reads older history until `reached(floor)`.
 *   `wanted()` says whether this jump is still the one asked for. Answers
 *   "loaded", "failed", or "left" when the reader went elsewhere.
 * - `land(sequence)`: draws the message and goes to it. False when the loaded
 *   history does not hold it.
 * - `showLoading(sequence | null)`: which marker is being loaded.
 * - `notify(summary, detail)`: says what went wrong.
 */
export function createUserMarkJump({ load, land, showLoading, notify }) {
  const FROM_MARKER = { load, land, marker: true, again: "Press its marker to try again." };
  let wanted = null; // { sequence, load, land, marker, again, ended }
  let running = null; // the read under way, which every jump shares

  /** Whatever was wanted before has been given up for this. */
  const want = (request) => {
    wanted?.ended("left");
    wanted = request;
    showLoading(request?.marker ? request.sequence : null);
  };

  const settle = ({ sequence, land: arrive, again }, outcome) => {
    if (outcome === "failed") notify("Could not load that message", again);
    else if (outcome === "loaded" && !arrive(sequence)) notify("That message is no longer in this conversation", "");
  };

  const runAll = async () => {
    while (wanted !== null) {
      const request = wanted;
      const outcome = await request.load((floor) => wanted === null || floor <= wanted.sequence, () => wanted === request);
      if (wanted !== request) continue;
      wanted = null;
      showLoading(null);
      settle(request, outcome);
      request.ended(outcome);
    }
  };
  const run = async () => { try { await runAll(); } finally { running = null; } };

  return {
    /** `how` replaces parts of a marker's jump. Answers how this one ended. */
    to(sequence, how = null) {
      const ending = new Promise((ended) => {
        want({ ...FROM_MARKER, ...(how && { marker: false, ...how }), sequence, ended });
      });
      running ??= run();
      return Promise.race([ending, running.then(() => ending)]);
    },
    /** The reader went somewhere else instead. */
    cancel() {
      if (wanted !== null) want(null);
    },
  };
}
