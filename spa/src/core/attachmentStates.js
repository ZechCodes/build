// What one surface knows about the bytes of its attachments: which it holds,
// which it is waiting for, which will not come, and which are on the page.
// Tiles are drawn from `tileState`, and core/threadAttachments.js writes here
// what each fetch answered, so a repaint draws what the last one did.

import { ATTACHMENT_BODY_MAX_BYTES } from "./cacheThresholds.js";
import { isMediaAttachment } from "./attachmentTiles.js";
import { LOADING, WAITING } from "./mediaPlaceholder.js";

/// Bytes are kept because they are fetched once and cannot change. A thread
/// full of screenshots would otherwise re-fetch all of them on every repaint.
/// Bounded so a long session cannot grow without limit.
///
/// The bytes stay out of the markup: a screenshot is megabytes, and
/// re-serialising it into the timeline string 37 times a minute would cost more
/// than it saves. The picture on the page keeps them: `patchElement` leaves a
/// loaded `<img>` its `src`.
const ATTACHMENT_CACHE_MAX = 40;

/** Whether a tile's bytes are worth fetching before anyone opens it. */
const fetchedForItsTile = ({ size }) => !(Number(size) > ATTACHMENT_BODY_MAX_BYTES);

export function createAttachmentStates() {
  const bodies = new Map();
  const pending = new Map();
  /// Fetches that died on the wire rather than being refused (#30). Remembering
  /// one as a refusal would leave a picture failed for the tab's life over a
  /// path that came back seconds later. Remembering nothing would ask a dead
  /// wire again on every repaint. So it is held until the computer is back.
  const deferred = new Map();
  /// Refusals, and bytes the browser could not decode. Kept apart from the
  /// bodies: an undecodable file can still be downloaded, and a refusal must
  /// outlive the eviction of old bytes.
  const failures = new Map();
  /// The natural size of each picture that has been on the page, so a repaint
  /// or a remount gives it its place before it is decoded again.
  const shown = new Map();
  let live = true;
  const owner = new AbortController();

  /// A video played from the bridge is only as good as the connection. One that
  /// cannot stream asks for the file its own way (#2172).
  const heldBody = (path) => {
    const held = bodies.get(path);
    if (held?.body?.playable?.() === false) bodies.delete(path);
    return bodies.get(path);
  };

  const forgetRead = (path, read) => {
    if (pending.get(path) === read) pending.delete(path);
  };
  const beginRead = (path, load) => {
    const abandoned = new AbortController();
    const signal = AbortSignal.any([owner.signal, abandoned.signal]);
    const read = { abandoned, waiting: 0, answer: new Promise((resolve) => { resolve(load(signal)); }) };
    pending.set(path, read);
    const done = () => forgetRead(path, read);
    read.answer.then(done, done);
    return read;
  };
  /// One caller's share of a read. The last one to leave ends it.
  const waitFor = (path, read, signal) => {
    read.waiting += 1;
    if (!signal) return read.answer;
    return new Promise((resolve, reject) => {
      const leave = () => {
        reject(signal.reason);
        read.waiting -= 1;
        if (read.waiting) return;
        forgetRead(path, read);
        read.abandoned.abort(signal.reason);
      };
      signal.addEventListener("abort", leave, { once: true });
      const stay = () => signal.removeEventListener("abort", leave);
      read.answer.then(stay, stay);
      read.answer.then(resolve, reject);
    });
  };

  const release = (path) => {
    deferred.get(path)?.release();
    deferred.delete(path);
  };
  const defer = (path) => {
    if (deferred.has(path)) return;
    let resolve;
    const released = new Promise((done) => { resolve = done; });
    deferred.set(path, { released, release: resolve });
  };
  const settled = (path) => failures.has(path) || deferred.has(path);

  return {
    /// Aborts once the surface is gone, for work that must not outlive it.
    attachmentSignal: owner.signal,
    attachment: heldBody,
    rememberAttachment(path, body) {
      if (!live) return;
      release(path);
      failures.delete(path);
      if (bodies.size >= ATTACHMENT_CACHE_MAX) bodies.delete(bodies.keys().next().value);
      bodies.set(path, body);
    },
    deferAttachment(path) {
      if (live) defer(path);
    },
    attachmentDeferred: (path) => deferred.has(path),
    /// Resolves once a waiting path is worth asking for again.
    attachmentReleased: (path) => deferred.get(path)?.released ?? Promise.resolve(),
    failAttachment(path, failure) {
      if (!live) return;
      release(path);
      shown.delete(path);
      failures.set(path, failure);
    },
    /// Whether asking for this path again on a repaint would be pointless.
    attachmentSettled: settled,

    /// The computer is back: everything a dead path cost is worth asking for
    /// again. Only the deferrals go. Held bytes are content-addressed and
    /// immutable, and a real refusal is still a refusal.
    retryDeferredAttachments() {
      const waiting = [...deferred.keys()];
      waiting.forEach(release);
      return waiting;
    },
    /// The reader pressed Retry: forget everything about this path.
    retryAttachment(path) {
      release(path);
      [bodies, failures, shown].forEach((held) => held.delete(path));
    },
    showAttachment(path, size = {}) {
      if (live && !failures.has(path)) shown.set(path, size);
    },
    /// The page lost the picture and the bytes are gone with it.
    hideAttachment: (path) => void shown.delete(path),

    /** What a media tile is drawn as: null once it is a picture on the page or
     *  a plain play tile, and otherwise the placeholder's state. */
    tileState(attachment) {
      const { path } = attachment;
      if (!isMediaAttachment(attachment.mime)) return null;
      if (shown.has(path)) return { phase: "ready", ...shown.get(path) };
      if (settled(path)) return failures.get(path) || WAITING;
      return fetchedForItsTile(attachment) ? LOADING : { phase: "ready" };
    },
    /** Whether wiring this tile should fill it now. */
    wantsBytes: (attachment) => Boolean(heldBody(attachment.path)) || fetchedForItsTile(attachment),

    /** The body of `path`: held, on its way already, or asked for with
     *  `load(signal)`. A caller whose `signal` aborts stops waiting, and the
     *  read ends when no caller is left. One with no signal, such as a save,
     *  waits to the end. */
    loadAttachment(path, load, signal) {
      if (signal?.aborted) return Promise.reject(signal.reason);
      const held = heldBody(path);
      if (held) return Promise.resolve(held);
      return waitFor(path, pending.get(path) ?? beginRead(path, load), signal);
    },
    disposeAttachments() {
      live = false;
      owner.abort();
      [...deferred.keys()].forEach(release);
      [bodies, pending, failures, shown].forEach((held) => held.clear());
    },
  };
}
