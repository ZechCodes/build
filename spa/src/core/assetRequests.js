// One verified byte stream per bridge file, over the bridge's authorized asset
// GET (docs/bridge-asset-stream.md). Previews, seeks and saves on one opening
// share its two slots. A stream closes only after every byte it promised, and
// an interrupted one carries on from the next byte of the same version.

import { httpFailure } from "./httpEndpoint.js";
import { boundedJson } from "./httpFetch.js";

const OPENING_SLOTS = 2;
const BUSY_RETRY_MS = [250, 500, 1000, 2000, 4000];
/** The resumes one stream may make over its whole life, however far it got. */
const RESUME_WAITS_MS = [250, 500, 1000, 2000, 4000];
/** The longest one read waits on the network. */
const STALL_MS = 30_000;
const ERROR_BYTES = 64 * 1024;
const QUOTED_ETAG = /^"[^"\r\n]{1,256}"$/;
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;

// Marked uncertain, so a surface waits for the computer instead of refusing.
const droppedConnection = () => httpFailure("network", true);

const jittered = (delay) => Math.round(delay * (0.8 + Math.random() * 0.4));

const wait = (delay, signal) => new Promise((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, delay);
  signal.addEventListener("abort", stop, { once: true });
});

/** `work`, or a dropped connection once it has been silent too long. `giveUp`
 *  then ends it. */
function unlessStalled(work, giveUp) {
  let timer;
  const stalled = new Promise((_resolve, reject) => {
    timer = setTimeout(() => { reject(droppedConnection()); giveUp(); }, STALL_MS);
  });
  return Promise.race([work, stalled]).finally(() => clearTimeout(timer));
}

/** Turns are taken in order. A waiter that gives up leaves the queue. */
function createSlots(count) {
  let free = count;
  const queue = [];
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else free += 1;
  };
  const once = () => {
    let held = true;
    return () => { if (held) { held = false; release(); } };
  };
  return async (signal) => {
    signal.throwIfAborted();
    if (free > 0) free -= 1;
    else await new Promise((resolve, reject) => {
      const leave = () => { queue.splice(queue.indexOf(turn), 1); reject(signal.reason); };
      const turn = () => { signal.removeEventListener("abort", leave); resolve(); };
      signal.addEventListener("abort", leave, { once: true });
      queue.push(turn);
    });
    return once();
  };
}

async function refusalOf(response) {
  if (response.status === 401) {
    void response.body?.cancel().catch(() => {});
    return httpFailure("scope_ended");
  }
  const body = await boundedJson(response, ERROR_BYTES).catch(() => null);
  const code = typeof body?.error_code === "string" ? body.error_code : "protocol";
  return Object.assign(httpFailure(code), {
    ...(typeof body?.error === "string" && { message: body.error }),
    httpStatus: response.status, retryable: response.status === 429 || body?.retryable === true, bridgeRefusal: true,
  });
}

const wholeNumber = (text) => (/^\d+$/.test(text ?? "") ? Number(text) : NaN);

/** Which bytes a 200 or a 206 says it carries. */
function spanOf(response, range) {
  const length = wholeNumber(response.headers.get("Content-Length"));
  if (!range) return { status: 200, offset: 0, length, size: length };
  const [, first, last, size] = (CONTENT_RANGE.exec(response.headers.get("Content-Range") ?? "") ?? []).map(Number);
  return { status: 206, offset: first, length: last - first + 1, size, declared: length };
}

function answersRange({ offset, length, size }, range) {
  if (!range) return true;
  return offset === range.start && offset + length === Math.min(range.end ?? size, size);
}

const wellFormed = ({ status, size, length, declared = length }) => [size, length].every(Number.isSafeInteger)
  && declared === length && (status === 200 || length > 0);

function describe(response, { range, etag }) {
  const span = spanOf(response, range);
  const version = response.headers.get("ETag") ?? "";
  if (response.status !== span.status || !wellFormed(span) || !answersRange(span, range)) throw httpFailure("protocol");
  if (!QUOTED_ETAG.test(version)) throw httpFailure("protocol");
  if (etag && version !== etag) throw httpFailure("asset_changed");
  return {
    size: span.size, offset: span.offset, length: span.length, etag: version,
    mime: response.headers.get("Content-Type") || "application/octet-stream",
  };
}

const rangeHeader = ({ start, end }) => `bytes=${start}-${end === undefined ? "" : end - 1}`;
const base64Url = (value) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
  .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

const headersFor = ({ asset, range, etag }) => ({
  "X-Build-Asset": asset,
  ...(range && { Range: rangeHeader(range) }),
  ...(etag && { "If-Match": etag }),
});

/** The rest of a file whose body was cut off part-way. */
async function resumed(request, { opened, at, waits, signal, answer }) {
  let failure = droppedConnection();
  while (waits.length) {
    await wait(jittered(waits.shift()), signal);
    try {
      const range = { start: at, end: opened.offset + opened.length };
      const next = await answer({ ...request, range, etag: opened.etag }, signal);
      if (next.opened.size !== opened.size) {
        void next.response.body?.cancel().catch(() => {});
        throw httpFailure("asset_changed");
      }
      return next.response.body.getReader();
    } catch (error) {
      signal.throwIfAborted();
      if (error.code !== "network") throw error;
      failure = error;
    }
  }
  throw failure;
}

function verifiedStream(request, { response, opened, signal, release, answer }) {
  let reader = response.body?.getReader();
  let held = 0;
  const waits = [...RESUME_WAITS_MS];
  const cancelled = new AbortController();
  const wanted = AbortSignal.any([signal, cancelled.signal]);
  const quit = () => void reader.cancel().catch(() => {});
  const readOn = async () => {
    for (;;) {
      let part;
      try { part = await unlessStalled(reader.read(), quit); } catch (error) {
        wanted.throwIfAborted();
        if (error?.error_code && error.code !== "network") throw error;
        reader = await resumed(request, { opened, at: opened.offset + held, waits, signal: wanted, answer });
        continue;
      }
      if (part.done) throw httpFailure("asset_incomplete");
      if (part.value.byteLength) return part.value;
    }
  };
  let stop = () => {};
  const settle = () => { signal.removeEventListener("abort", stop); release(); };
  return new ReadableStream({
    start(controller) {
      stop = () => {
        settle();
        void reader?.cancel().catch(() => {});
        controller.error(signal.reason);
      };
      signal.addEventListener("abort", stop, { once: true });
      if (opened.length) return;
      settle();
      controller.close();
    },
    async pull(controller) {
      try {
        const bytes = await readOn();
        wanted.throwIfAborted();
        held += bytes.byteLength;
        if (held > opened.length) throw httpFailure("protocol");
        controller.enqueue(bytes);
        if (held < opened.length) return;
        settle();
        controller.close();
      } catch (error) {
        // Whoever ended this stream has let its slot go.
        if (wanted.aborted) return;
        settle();
        quit();
        controller.error(error);
      }
    },
    cancel(reason) {
      settle();
      cancelled.abort(reason);
      return reader?.cancel(reason).catch(() => {});
    },
  }, { highWaterMark: 0 });
}

/**
 * The asset reads of one opening. `fetchAsset(headers, signal)` sends the
 * authorized GET, and `lifetime` ends with the opening.
 *
 * `open(locator, { range: { start, end }, etag, signal })` answers
 * `{ size, etag, mime, offset, length, stream, signal }`; `end` is exclusive,
 * and `signal` ends with the opening or the caller's own, never at the last byte.
 */
export function createAssetStreams({ fetchAsset, lifetime }) {
  const takeSlot = createSlots(OPENING_SLOTS);
  const accepted = async (request, signal) => {
    let response;
    try { response = await fetchAsset(headersFor(request), signal, request); } catch (error) {
      signal.throwIfAborted();
      throw error?.code ? error : droppedConnection();
    }
    if (!response.ok) throw await refusalOf(response);
    return response;
  };
  const send = async (request, signal) => {
    const stalled = new AbortController();
    const response = await unlessStalled(accepted(request, AbortSignal.any([signal, stalled.signal])), () => stalled.abort());
    try { return { response, opened: describe(response, request) }; } catch (error) {
      void response.body?.cancel().catch(() => {});
      throw error;
    }
  };
  const answer = async (request, signal) => {
    for (let attempt = 0; ; attempt += 1) {
      try { return await send(request, signal); } catch (error) {
        signal.throwIfAborted();
        if (!error.retryable || attempt >= BUSY_RETRY_MS.length) throw error;
        await wait(jittered(BUSY_RETRY_MS[attempt]), signal);
      }
    }
  };
  return {
    async open(locator, { range, etag, signal: wanted } = {}) {
      const signal = wanted ? AbortSignal.any([lifetime, wanted]) : lifetime;
      const request = { asset: base64Url(locator), locator, range, etag };
      const release = await takeSlot(signal);
      try {
        signal.throwIfAborted();
        const { response, opened } = await answer(request, signal);
        if (signal.aborted) void response.body?.cancel().catch(() => {});
        signal.throwIfAborted();
        return { ...opened, signal, stream: verifiedStream(request, { response, opened, signal, release, answer }) };
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}

/** Everything an opened asset carries, in one array. */
export async function assetBytes({ length, stream }) {
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const reader = stream.getReader(); ;) {
    const { value, done } = await reader.read();
    if (done) return bytes;
    bytes.set(value, at);
    at += value.byteLength;
  }
}
