// A video played from the bridge as the browser asks for it. The service
// worker cannot hold the opening's authority, so it passes each media request
// to the page that made it (public/sw.js), and the page answers with bytes it
// read and verified itself. Every read names the version first opened.

import { assetBytes, assetStreams, cannotStream } from "./assetStream.js";
import { deviceContextIdentity } from "./deviceContexts.js";
import { httpFailure } from "./httpEndpoint.js";

const MEDIA_PATH = "/app/.media/";
/** One answer to the player. It asks for the rest itself, so no read stays
 *  open while the player's buffer is full. */
const PART_BYTES = 1_048_576;
const WORKER_ANSWER_MS = 2000;

const live = new Map();
const ready = new WeakSet();
let listening = false;

async function answerWorker({ data, ports: [port] }) {
  if (data?.type !== "media" || !port) return;
  const read = live.get(data.id);
  if (!read) return port.postMessage({ status: 410 });
  const cancelled = new AbortController();
  port.onmessage = () => cancelled.abort();
  const answer = await read(data, cancelled.signal);
  port.postMessage(answer, answer.bytes ? [answer.bytes.buffer] : []);
}

function listen(container) {
  if (listening) return;
  listening = true;
  container.addEventListener("message", (event) => void answerWorker(event));
  container.startMessages();
}

/** Whether the worker in charge of this page can pass media requests on. One
 *  from before this feature never answers. */
export async function canStreamMedia(container = globalThis.navigator?.serviceWorker) {
  const worker = container?.controller;
  if (!worker) return false;
  if (!ready.has(worker)) {
    const { port1, port2 } = new MessageChannel();
    const answered = await new Promise((resolve) => {
      const timer = setTimeout(resolve, WORKER_ANSWER_MS, false);
      port1.onmessage = () => { clearTimeout(timer); resolve(true); };
      worker.postMessage({ type: "media" }, [port2]);
    });
    port1.close();
    if (!answered) return false;
    ready.add(worker);
  }
  listen(container);
  return true;
}

/**
 * The body of a video that stays on the bridge. It has a URL and no bytes.
 * `failure` says why the last read of it failed, which the player cannot.
 * `playable()` is false on a connection that cannot stream, where the file is
 * to be read by pages instead. If supplied, `assertCurrent` binds playback to
 * the original owner's connection and requires an explicit reopen after it ends.
 * `ownerSignal` cancels its pending ranges, including their wait for a slot.
 */
export function streamedMediaBody({ deviceId, locator, size, etag, mime, assertCurrent, ownerSignal }) {
  const account = deviceContextIdentity(deviceId);
  const sameAccount = () => deviceContextIdentity(deviceId) === account;
  const body = {
    mime, failure: null,
    playable: () => Boolean(assertCurrent) || !(sameAccount() && cannotStream(deviceId, locator)),
  };

  const fromStart = (start) => (start < 0 ? Math.max(0, size + start) : start);

  const readPart = async ({ start: asked, end }, signal) => {
    assertCurrent?.();
    const start = fromStart(asked);
    const assets = sameAccount() ? assetStreams(deviceId, locator) : null;
    if (!assets) throw httpFailure("scope_ended", true);
    const range = { start, end: Math.min(end ?? size, start + PART_BYTES, size) };
    const asset = await assets.open(locator, { range, etag, signal });
    if (asset.size !== size) throw httpFailure("asset_changed");
    const bytes = await assetBytes(asset);
    assertCurrent?.();
    return { status: 206, mime, size, start, bytes };
  };

  body.createUrl = () => {
    const id = crypto.randomUUID();
    const released = new AbortController();
    body.failure = null;
    live.set(id, async (wanted, cancelled) => {
      if (wanted.start >= size) return { status: 416, size };
      const view = AbortSignal.any([released.signal, cancelled]);
      const signal = ownerSignal ? AbortSignal.any([view, ownerSignal]) : view;
      try { return await readPart(wanted, signal); } catch (error) {
        if (!view.aborted) body.failure = error;
        return { status: 502 };
      }
    });
    return {
      url: `${MEDIA_PATH}${id}`,
      revoke: () => { live.delete(id); released.abort(); },
    };
  };
  return body;
}
