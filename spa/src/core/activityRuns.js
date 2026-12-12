// The activity behind the folded runs of one conversation.
//
// A folded run is a head until the reader opens it, and what it opens onto is
// not always in hand: a page ships a bounded slice of a run and says in its
// digest how far the whole of it reaches. So a run the window does not hold is
// fetched over that span, written through to the local cache, and never asked
// for again — a run older than the newest message never changes, which is what
// makes it safe to keep until the entity is evicted.
//
// Open state and fetched activity live here. The live tail takes new rows
// from the thread window. A bounded preview fetch can fill gaps left by lean
// paging without fetching that whole live run.

import { ACTIVITY_PREVIEW_ROWS, FULL_ACTIVITY_PREVIEW_ROWS } from "./activityDigest.js";
import { createCachedBodies } from "./cachedBodies.js";
import { mergeCachedRecordsTogether } from "./localCache.js";
import { createThreadHistoryGuard, historyGenerationMatches, retainedActivityItems } from "./threadHistoryGuard.js";
import { threadGenerationParam } from "./threadSync.js";
import { uiAddress, watchUiState } from "./localUiState.js";

/** The local-cache kind one run's items are stored under. */
export const ACTIVITY_RECORD_KIND = "activity";

/** The most items one `thread.activity` answers with — the verb's own default,
 *  and what a run longer than that is paged back through. */
export const ACTIVITY_PAGE_LIMIT = 200;

/** Every conversation numbers its own items from one, so the run a record
 *  belongs to is named by the agent as well as by where the run starts. */
const runRecordSub = (agentId, fromSequence) => `${agentId || ""}:${fromSequence}`;
const activityThreadAddress = ({ deviceId, entityId, conversationId, agentId }) =>
  deviceId && entityId ? { deviceId, entityId, kind: "thread", sub: conversationId || agentId } : null;

/**
 * The open runs of one conversation.
 *
 * Every one of these is spoken to in the key a fold names its run by — the
 * oldest sequence the window holds of it, which is where the run STARTS only
 * when the page did not cut one. The span a digest carries is what bridges the
 * two, and holding that here is what keeps a caller from translating: a
 * translation done wrong is an empty answer, and an empty answer looks exactly
 * like a run nobody has fetched.
 *
 * `itemsOf(runKey)` answers the items held for a run, or undefined — a paint
 * asks it and never waits. `open(digest)` is the only thing that does: it
 * fetches the run the digest describes unless it is already in hand. A stored
 * record landing calls `onChange`; that announcement, rather than the pull's
 * return value, is what tells the pane to paint its new rows.
 */
export function createActivityRuns({ deviceId, entityId, agentId, conversationId, threadId, call, onChange = () => {} }) {
  const openRuns = new Set();
  let foldPaint = Promise.resolve();
  const folds = deviceId && entityId ? watchUiState(
    uiAddress({ deviceId, entityId, view: "thread", kind: "fold", sub: `${agentId || ""}${threadId ? `:${threadId}` : ""}` }),
    (saved) => {
      openRuns.clear();
      for (const key of saved?.openKeys || []) openRuns.add(String(key));
      onChange();
    },
  ) : null;
  // Where each fetched run starts and how far it reaches, learned from the
  // digest that opened it. The record is written under the start; the fold asks
  // with a key somewhere inside the span.
  const spans = new Map();
  const previewKeys = new Set();
  const loadingPreviews = new Set();
  const attemptedPreviews = new Map();
  const openingPreviews = new Map();
  let disposed = false;
  // The runs being fetched right now. A reader pressing the same fold twice
  // while the first answer is still on its way is one ask, not two.
  const asking = new Set();
  const failures = new Map();
  const threadAddress = activityThreadAddress({ deviceId, entityId, conversationId, agentId });
  const bodyAddress = (key) => deviceId && entityId
    ? { deviceId, entityId, kind: ACTIVITY_RECORD_KIND, sub: runRecordSub(threadId ? `${agentId}:${threadId}` : agentId, key) } : null;
  const history = createThreadHistoryGuard({ address: threadAddress, threadId, onChange: () => {
    void trimKnownBodies();
    onChange();
  } });

  async function trimKnownBodies() {
    if (!threadAddress || !history.floor()) return;
    for (const key of [...spans.keys(), ...previewKeys]) {
      await mergeCachedRecordsTogether([bodyAddress(key), threadAddress], (records) => {
        const parent = records[1]?.value;
        const body = records[0]?.value;
        if (!body || !historyGenerationMatches(parent, threadId)) return [null, null];
        const items = retainedActivityItems(body.items, Number(parent.historyStartSequence || 0));
        return items.length === body.items.length ? [null, null] : [{ ...body, items }, null];
      });
    }
  }


  const activityPage = (fromSequence, throughSequence, beforeSequence, limit) =>
    call("thread.activity", {
      entity_id: entityId,
      ...threadGenerationParam(threadId),
      ...(agentId ? { agent_id: agentId } : {}),
      from_sequence: fromSequence,
      through_sequence: throughSequence,
      ...(beforeSequence === null ? {} : { before_sequence: beforeSequence }),
      limit,
    });

  /// One run, whole: the newest page of its span, then the page above that, and
  /// so on until the daemon says there is nothing above. An answer holding
  /// nothing ends the walk whatever it says about what is above it — a page
  /// with no items names no seek to ask the next one with.
  async function fetchRun(fromSequence) {
    const items = [];
    let before = null;
    for (;;) {
      const page = await activityPage(fromSequence, spans.get(fromSequence), before, ACTIVITY_PAGE_LIMIT);
      if (!history.acceptsPage(page)) throw new Error("Conversation changed while loading activity");
      await history.observe(page);
      const arrived = history.filter(page.items);
      items.unshift(...arrived);
      if (!arrived.length || page.has_more !== true) return { fromSequence, items: history.filter(items) };
      before = page.oldest_sequence;
    }
  }

  const guard = deviceId && entityId && threadId ? { address: threadAddress, accepts: history.accepts } : null;
  const bodies = createCachedBodies({
    guard,
    addressOf: bodyAddress,
    fetchMissing: (keys) => Promise.all(keys.map((key) => fetchRun(Number(key)))),
    valueOf: (run) => ({ key: run.fromSequence, value: { items: run.items } }),
    onChange,
  });

  // Lean pages hold one event per bridge run. A bounded preview is keyed by
  // both ends, so extending a live digest cannot reuse a stale preview.
  // A six-row digest needs its own key to refill cached five-row previews.
  const previewKey = (digest) => {
    const span = `preview:${digest.from_sequence}:${digest.through_sequence}`;
    return (digest.rows ?? digest.tool_calls) === FULL_ACTIVITY_PREVIEW_ROWS
      ? `${span}:${FULL_ACTIVITY_PREVIEW_ROWS}` : span;
  };
  const previews = createCachedBodies({
    guard,
    addressOf: bodyAddress,
    async fetchMissing(keys) {
      return Promise.all(keys.map(async (key) => {
        const [, from, through, limit = ACTIVITY_PREVIEW_ROWS] = key.split(":");
        const page = await activityPage(Number(from), Number(through), null, Number(limit));
        if (!history.acceptsPage(page)) throw new Error("Conversation changed while loading activity");
        await history.observe(page);
        return { key, value: { items: history.filter(page.items) } };
      }));
    },
    valueOf: (preview) => preview,
    onChange,
  });
  const previewKeysOf = (digests) => digests
    .filter((digest) => !bodies.has(String(digest.from_sequence))).map(previewKey);

  async function hydrateOpeningPreview(keys) {
    await history.ready;
    try {
      await previews.hydrate(keys, false);
    } finally {
      keys.forEach((key) => openingPreviews.set(key, true));
      if (!disposed) onChange();
    }
  }

  /// Where the run a fold's key sits in starts, or nothing for a key no fetched
  /// run covers — a run the window holds whole, or one nobody has opened.
  const runStartAt = (runKey) => {
    const key = Number(runKey);
    for (const [fromSequence, throughSequence] of spans) {
      if (fromSequence <= key && key <= throughSequence) return fromSequence;
    }
    return null;
  };

  const startsFor = (runKey, digestStarts) => digestStarts ?? [runStartAt(runKey)].filter(Number.isFinite);
  const stateAt = (start) => {
    const key = String(start);
    if (bodies.has(key)) return null;
    if (asking.has(key)) return { loading: true };
    return failures.has(key) ? { error: failures.get(key) } : null;
  };

  return {
    stateOf(runKey, digestStarts) {
      const states = startsFor(runKey, digestStarts).map(stateAt);
      return states.find((state) => state?.loading) || states.find(Boolean) || null;
    },
    itemsOf(runKey, digestStarts) {
      const records = startsFor(runKey, digestStarts).map((start) => bodies.read(String(start))).filter(Boolean);
      return records.length ? history.filter(records.flatMap((record) => record.items)) : undefined;
    },
    readyStarts: () => [...spans.keys()].filter((start) => bodies.has(String(start))),
    previewItems(digests) {
      return history.filter(digests.flatMap((digest) => {
        const full = bodies.read(String(digest.from_sequence));
        return full?.items || previews.read(previewKey(digest))?.items || [];
      }));
    },
    /** Hold a cached preview before an opening paint, without waiting for the wire. */
    preparePreview(digests) {
      const wanted = previewKeysOf(digests).filter((key) => openingPreviews.get(key) !== true);
      const fresh = wanted.filter((key) => !openingPreviews.has(key));
      fresh.forEach((key) => { openingPreviews.set(key, false); previewKeys.add(key); });
      if (fresh.length) void hydrateOpeningPreview(fresh).catch(() => {});
      return wanted.length > 0;
    },
    async loadPreview(digests, state) {
      if (!entityId) return;
      const keys = previewKeysOf(digests).filter((key) => !previews.has(key)
        && !loadingPreviews.has(key) && (!attemptedPreviews.has(key) || attemptedPreviews.get(key) !== state));
      if (!keys.length) return;
      keys.forEach((key) => { previewKeys.add(key); loadingPreviews.add(key); attemptedPreviews.set(key, state); });
      try {
        await history.ready;
        await Promise.allSettled(keys.map((key) => previews.ensure([key])));
        await trimKnownBodies();
      } finally {
        keys.forEach((key) => loadingPreviews.delete(key));
      }
    },

    /** Hold what the run this digest describes contains, and answer whether
     *  that is news. A run already in hand is never asked for twice: it cannot
     *  have changed. An entity with no id has no conversation to ask about. */
    async open(digest) {
      const key = String(digest.from_sequence);
      if (!entityId || bodies.has(key) || asking.has(key)) return false;
      spans.set(digest.from_sequence, digest.through_sequence);
      asking.add(key);
      failures.delete(key);
      onChange();
      try {
        await history.ready;
        const filled = await bodies.ensure([key]);
        await trimKnownBodies();
        return filled.length > 0;
      } catch (error) {
        failures.set(key, error.message);
        throw error;
      } finally {
        asking.delete(key);
        onChange();
      }
    },

    isOpen: (key) => openRuns.has(String(key)),

    /** Flip a run's fold, and answer the side it landed on. */
    toggle(key, previousKeys = []) {
      const runKey = String(key);
      const opened = !openRuns.has(runKey) && !previousKeys.some((prior) => openRuns.has(prior));
      openRuns.delete(runKey);
      previousKeys.forEach((prior) => openRuns.delete(prior));
      if (opened) openRuns.add(runKey);
      if (folds) foldPaint = folds.write({ openKeys: [...openRuns] });
      else onChange();
      return opened;
    },

    openKeys: () => new Set(openRuns),
    whenFoldPainted: () => foldPaint,
    dispose: () => { disposed = true; history.dispose(); folds?.dispose(); bodies.dispose(); previews.dispose(); },
  };
}
