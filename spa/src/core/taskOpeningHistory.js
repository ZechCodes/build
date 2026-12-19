import { timelineAskResolution } from "./taskTimelineWindow.js";

// Advance through older unread pages as each cursor lands. Give a failed
// cursor one delayed retry. Cache paints never reset an attempt budget.
const RETRY_DELAY_MS = 300;
const MAX_CONSECUTIVE_FAILURES = 2;

export function createTaskOpeningHistory({ selection, read, eligible, generationOf }) {
  const attempted = new Set();
  let timer;
  let disposed = false;
  let pending = false;
  let failures = 0;
  let generation = generationOf();

  const current = (key, owner) => !disposed && owner === generationOf() && eligible() && selection()?.key === key;

  async function load({ cursor, key }, owner, retry) {
    if (!current(key, owner)) return;
    pending = true;
    const written = await read(cursor);
    pending = false;
    if (owner === generationOf()) failures = written ? 0 : failures + 1;
    if (!retry && failures === 1 && current(key, owner) && !written) {
      timer = setTimeout(() => { void load({ cursor, key }, owner, true); }, RETRY_DELAY_MS);
    }
    advance();
  }

  function advance() {
    if (disposed || pending || !eligible()) return;
    const nextGeneration = generationOf();
    if (nextGeneration !== generation) {
      attempted.clear();
      failures = 0;
      generation = nextGeneration;
    }
    const next = selection();
    if (!next || attempted.has(next.key) || failures >= MAX_CONSECUTIVE_FAILURES) return;
    attempted.add(next.key);
    clearTimeout(timer);
    void load(next, generation, false);
  }

  return {
    advance,
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}

export function taskHistorySelection(record) {
  const cursor = record?.next_cursor;
  return cursor ? { cursor, key: JSON.stringify([record.timeline_incarnation, timelineAskResolution(record), cursor]) } : null;
}
