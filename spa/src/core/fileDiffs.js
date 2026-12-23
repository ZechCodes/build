// The per-file diffs behind one git status.
//
// `git.status` carries shape: which files changed, how much, and a content_key
// naming what each one holds right now. The body of a file — its unified diff —
// is asked for on its own through `git.diff`, cached under its path, and
// answered by path. So a poll that finds nothing new costs one small answer,
// an edit refetches one file, and a file the reader never opens is never sent.
//
// The decisions are pure and exported on their own; `createFileDiffs` is the
// one thing that talks to the wire and the cache.

import { createCachedBodies } from "./cachedBodies.js";
import { BODY_PAGE_BYTES, pageFromAnswer, textPagesOf } from "./bodyPages.js";
import { withinBytes } from "./cacheLifetime.js";
import { bridgeCapabilities } from "./changeEvents.js";
import { coordinatedRead, rpcReadKey } from "./readRequests.js";
import { lazyViewReadsEnabled } from "./scopedSyncRuntime.js";

/** The local-cache kind one file's body is stored under, sub-keyed by path. */
export const FILE_DIFF_RECORD_KIND = "filediff";

/** The most paths one `git.diff` takes — the bridge errors past it. */
export const GIT_DIFF_MAX_PATHS = 50;
export const FILE_DIFF_MAX_BYTES = 1_048_576;

const filesOf = (status) => (status && status.files) || [];

/** Every path the shape names, in its own order. */
export const statusPaths = (status) => filesOf(status).map((file) => file.path);

/** Whether `body` is the body of the content `contentKey` names. A body whose
 *  key differs is what the file held before the last edit. */
export function bodyMatches(body, contentKey) {
  return Boolean(body && body.content_key === contentKey);
}

/** What is held for a path more than one file displays as: no patch, and a
 *  key no row wears, so it never reads as any one file's body. */
const AMBIGUOUS_BODY = Object.freeze({ content_key: "", patch: "", truncated: false, ambiguous: true });

/** The paths more than one of the shape's files display as. A name that is not
 *  UTF-8 is shown with its odd bytes replaced, so two can read the same, and
 *  asking by path cannot say which is meant. */
export function ambiguousPaths(status) {
  const seen = new Set();
  const repeated = new Set();
  for (const path of statusPaths(status)) (seen.has(path) ? repeated : seen).add(path);
  return repeated;
}

const nothingCached = () => undefined;
const isOpen = (openPaths, path) => Boolean(openPaths && openPaths.has(path));

/** The paths whose bodies are worth asking for now.
 *
 *  An open file with no body, or one whose content moved, is fetched eagerly:
 *  it is on screen. A collapsed file waits for the reader to expand it or for
 *  the warmer to reach it in idle time. A path several files display as is
 *  never worth asking for: no answer could say whose body it is.
 *
 *  `openPaths` is a Set of paths; `cached` answers the body held for a path. */
export function pathsToFetch(status, options = {}) {
  const bodyOf = options.cached || nothingCached;
  const ambiguous = ambiguousPaths(status);
  return filesOf(status)
    .filter((file) => isOpen(options.openPaths, file.path) && !ambiguous.has(file.path))
    .filter((file) => !bodyMatches(bodyOf(file.path), file.content_key))
    .map((file) => file.path);
}

/** The paths one call at a time, in request order. */
export function batchPaths(paths, max = GIT_DIFF_MAX_PATHS) {
  const batches = [];
  for (let start = 0; start < paths.length; start += max) batches.push(paths.slice(start, start + max));
  return batches;
}

/** A previous fill's outcome, already delivered to whoever asked for it: the
 *  chain reads it only to know the turn is over. */
const alreadyDelivered = () => undefined;

/** Fills run one at a time, so two callers — a poll and a reader opening a
 *  file — never ask `git.diff` for the same paths at once. */
function createFillQueue() {
  let tail = Promise.resolve();
  return (work) => {
    const started = tail.then(work, work);
    tail = started.then(alreadyDelivered, alreadyDelivered);
    return started;
  };
}

/**
 * The file bodies of one checkout.
 *
 * `bodyOf(path)` answers `{ content_key, patch, truncated }` or undefined — a
 * paint asks it and never waits. `sync` keeps the open files' bodies current
 * against a status shape, `warm` fills the rest in the background, and both
 * answer how many bodies were filled so a caller can repaint only on news.
 *
 * A body over the cap, or one the bridge cut, is kept in pages (#95,
 * core/bodyPages.js), and `bodyOf` then also answers `pages: { end, total,
 * complete }`. `more(path)` reads the page after the last one held, which only
 * a bridge announcing `bodies.pages` can answer (`canPage`); one that cannot
 * is never sent a `range`, and the cut body stays what its answer carried.
 *
 * A path the bridge refuses as `ambiguous` — more than one file displays as it,
 * even where a cut or stale shape shows only one — holds a body that says so
 * and no patch. It is asked for again once the shape moves, never before.
 */
export function createFileDiffs({
  deviceId,
  entityId,
  scope,
  call,
  requestPriority = "foreground",
  requestScope = call,
  canPage = () => bridgeCapabilities(deviceId).bodies?.pages === true,
  onChange = () => {},
}) {
  let disposed = false;
  const enqueue = createFillQueue();
  const repository = scope.run_id
    ? `run:${scope.run_id}`
    : scope.worktree_id
      ? `worktree:${scope.project_id || ""}:${scope.worktree_id}`
      : `project:${scope.project_id || ""}`;
  /** One `git.diff` read, shared with any other caller asking the same thing
   *  of the same checkout at once. */
  const readDiff = (params) => {
    const key = rpcReadKey({ deviceId, requestScope, repository, call, method: "git.diff", params });
    return coordinatedRead({
      key,
      priority: requestPriority,
      load: (envelope) => call("git.diff", params, envelope),
    });
  };

  /** The page of `path`'s diff the bridge cuts from `offset`, named by the
   *  version the bridge gives the whole patch; null where the bridge cannot
   *  cut one — asked as the page is wanted, so a bridge greeted after this
   *  checkout mounted is read on from — or where its answer is no page. A path
   *  refused as ambiguous answers a page of no version, which is news the body
   *  moved, so the reader asks for it whole and holds the refusal. */
  const readPage = async (path, offset) => {
    if (!canPage()) return null;
    const answer = await readDiff({ ...scope, paths: [path], range: { offset, bytes: BODY_PAGE_BYTES } });
    const file = (answer.files || [])[0];
    if (file?.ambiguous) return { of: null };
    return file?.range ? pageFromAnswer(file, "patch") : null;
  };

  /** What names the shape being filled: its key, or itself where it has none. */
  let shape = null;
  const refusedUnder = new Map(); // path → the shape it was answered ambiguous under
  const refused = (path) => refusedUnder.has(path) && refusedUnder.get(path) === shape;

  const fetchMissing = async (paths) => {
    const under = shape;
    const files = (await readDiff({ ...scope, paths })).files || [];
    for (const file of files) {
      if (file.ambiguous) refusedUnder.set(file.path, under);
      else refusedUnder.delete(file.path);
    }
    return files;
  };

  const bodies = createCachedBodies({
    addressOf: (path) =>
      deviceId && entityId ? { deviceId, entityId, kind: FILE_DIFF_RECORD_KIND, sub: path } : null,
    fetchMissing,
    valueOf: (file) => ({
      key: file.path,
      value: file.ambiguous
        ? AMBIGUOUS_BODY
        : { content_key: file.content_key, patch: file.patch, truncated: Boolean(file.truncated) },
    }),
    cacheable: (body) => !body.truncated && withinBytes(body.patch, FILE_DIFF_MAX_BYTES),
    // A body over the cap, or cut, is kept in pages named by the version the
    // bridge gives the whole patch — a content key does not name a patch, which
    // moves with HEAD and the base while the file stands still — or, from a
    // bridge that cannot page, split here out of the answer.
    pages: {
      field: "patch",
      split: (body, of) => textPagesOf(body.patch, { of, cut: body.truncated }),
      readPage,
    },
    onChange,
  });

  const bodyOf = (path) => bodies.read(path);

  async function fetchBatches(paths) {
    let filled = 0;
    for (const batch of batchPaths(paths)) {
      if (disposed) break;
      filled += (await bodies.ensure(batch)).length;
    }
    return filled;
  }

  /** The open paths the shape has no matching body for, less those already
   *  refused under it. */
  const wantedPaths = (status, openPaths) =>
    pathsToFetch(status, { openPaths, cached: bodyOf }).filter((path) => !refused(path));

  /** Hold no patch for a path the shape itself shows more than once. Once one
   *  file is left its key can match the patch held before, which may have been
   *  the other's. */
  const dropAmbiguousBodies = async (status) => {
    for (const path of ambiguousPaths(status)) {
      if (!bodyOf(path)?.ambiguous) await bodies.replace(path, AMBIGUOUS_BODY);
    }
  };

  /** One pass over a shape: fetch what the pass is about, then — because the
   *  local cache can answer with the body a file held before its last edit —
   *  fetch again whatever came back stale. A body from the wire matches by
   *  definition, or is refused, so two goes are always enough. */
  async function fill(status, { openPaths = null, budget = Infinity }) {
    if (disposed) return 0;
    shape = status?.status_key ?? status;
    await dropAmbiguousBodies(status);
    const wanted = wantedPaths(status, openPaths).slice(0, budget);
    if (!wanted.length || disposed) return 0;
    const filled = await fetchBatches(wanted);
    const stale = wantedPaths(status, new Set(wanted));
    return stale.length && !disposed ? filled + (await fetchBatches(stale)) : filled;
  }

  return {
    bodyOf,
    canPage,
    /** Read the next page of `path`'s paged body into the cache. Answers
     *  whether one landed; the repaint comes through `onChange`. */
    more: (path) => bodies.more(path),
    sync: ({ status, openPaths = null }) => enqueue(() => fill(status, { openPaths })),
    warm: (status, { budget = GIT_DIFF_MAX_PATHS } = {}) =>
      enqueue(() => lazyViewReadsEnabled(deviceId) ? 0 : fill(status, { openPaths: new Set(statusPaths(status)), budget })),
    dispose: () => {
      disposed = true;
      bodies.dispose();
    },
  };
}
