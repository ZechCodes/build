// The app queues at most 11 blocks. Retain recent completed turns too, to
// acknowledge a cut racing with their last render or a newer reply.
const RETAINED_TURNS = 24;
const CUTS_PER_HOLD_INTERVAL = 8192;

export function createPlaybackCuts() {
  const turns = new Map();
  const serverCuts = new Set();
  let heldThrough = 0;

  function retain(turn) {
    let state = turns.get(turn);
    if (state) return state;
    state = { end: 0, samples: undefined };
    turns.set(turn, state);
    if (turns.size > RETAINED_TURNS) {
      turns.delete(turns.keys().next().value);
    }
    return state;
  }

  return {
    delivered(turn, end) { retain(turn).end = end; },
    cleared: (turn) => serverCuts.has(turn),
    cutLocally: (turn) => turns.get(turn)?.samples !== undefined,
    clear(turn) {
      if (turn <= heldThrough || serverCuts.has(turn)) return false;
      if (serverCuts.size >= CUTS_PER_HOLD_INTERVAL) throw new Error("protocol");
      serverCuts.add(turn);
      return true;
    },
    resumed(turn) {
      heldThrough = Math.max(heldThrough, turn);
      for (const past of serverCuts) {
        if (past <= heldThrough) serverCuts.delete(past);
      }
    },
    count(turn, samplePrefix) {
      const state = turns.get(turn);
      if (state?.samples !== undefined) return state.samples;
      // Even an evicted turn can have a block in the worklet. Always cut it.
      const measured = samplePrefix();
      if (!state) return 0;
      state.samples = Number.isSafeInteger(measured) && measured >= 0 ? Math.min(measured, state.end) : 0;
      return state.samples;
    },
  };
}
