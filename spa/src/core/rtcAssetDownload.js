import { ASSET_CREDIT_MAX } from "./rtcAssetWire.js";

const IDLE_MS = 30_000;
const ETAG = /^"[a-f\d]{64}"$/;
const MESSAGES = {
  network: "The WebRTC download channel closed.",
  timeout: "The WebRTC download stopped making progress.",
  protocol: "The bridge returned an invalid download response.",
  asset_changed: "The file changed while it was being read.",
  asset_incomplete: "The bridge sent an incomplete file.",
  busy: "The bridge is busy. Try the download again.",
  scope_ended: "This bridge connection has ended.",
};

export const assetFailure = (code, retryable = false) => Object.assign(new Error(MESSAGES[code] || "The bridge could not read this file."), {
  code, error_code: code, retryable, uncertain: ["network", "timeout", "scope_ended"].includes(code),
});

const malformed = () => assetFailure("protocol");
const whole = (n) => Number.isSafeInteger(n) && n >= 0;

function selected({ size, offset, length }, range) {
  if (![size, offset, length].every(whole)) return false;
  if (!range) return offset === 0 && length === size;
  return length > 0 && offset === range.start && length === Math.min(range.end ?? size, size) - offset;
}

function describe(asset, { range, etag }) {
  if (!asset || !selected(asset, range) || !ETAG.test(asset.etag)) throw malformed();
  if (etag !== undefined && etag !== asset.etag) throw assetFailure("asset_changed");
  const { size, offset, length, mime } = asset;
  if (typeof mime !== "string" || mime.length > 128) throw malformed();
  return { size, offset, length, etag: asset.etag, mime };
}

/** Owns one consumer and its ≤8 credited data records. No pull is issued by
 * the ReadableStream itself until its reader asks for bytes. */
export function createAssetDownload({ request, signal, send, release }) {
  const accepted = Promise.withResolvers();
  const queue = [];
  let controller;
  let metadata;
  let offset;
  let credit = 0;
  let consumed = 0;
  let creditQueued = false;
  let finished = false;
  let ended = false;
  let timeout;
  let wake;

  const stop = () => {
    ended = true;
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
    queue.length = 0;
    release();
    wake?.();
  };
  const failed = (reason, notify = false) => {
    if (ended) return;
    stop();
    if (notify && !finished) send({ type: "cancel" });
    accepted.reject(reason);
    controller.error(reason);
  };
  const abort = () => failed(signal.reason, true);
  const touch = () => {
    clearTimeout(timeout);
    timeout = setTimeout(() => failed(assetFailure("timeout"), true), IDLE_MS);
  };
  const closeWhenDrained = () => {
    if (!finished || queue.length) return;
    stop();
    controller.close();
  };
  const grant = () => {
    if (finished || creditQueued || consumed === 0) return;
    creditQueued = true;
    send(() => {
      const count = consumed;
      consumed = 0;
      return { type: "credit", count };
    }, ({ count }) => {
      credit += count;
      creditQueued = false;
      if (!ended) grant();
    }, () => !ended && !finished);
  };
  const pull = async () => {
    if (!queue.length && !finished) await new Promise((resolve) => { wake = resolve; });
    wake = null;
    if (ended) return;
    const bytes = queue.shift();
    if (bytes) {
      touch();
      controller.enqueue(bytes);
      consumed += 1;
      grant();
    }
    closeWhenDrained();
  };
  const stream = new ReadableStream({
    start(value) { controller = value; },
    pull,
    cancel() {
      if (ended) return;
      stop();
      if (!finished) send({ type: "cancel" });
    },
  }, { highWaterMark: 0 });

  const opened = ({ asset }) => {
    if (metadata) throw malformed();
    metadata = describe(asset, request);
    offset = metadata.offset;
    accepted.resolve({ ...metadata, stream, signal });
  };
  const finish = () => {
    if (!metadata || finished || offset !== metadata.offset + metadata.length) throw assetFailure("asset_incomplete");
    finished = true;
    wake?.();
    closeWhenDrained();
  };
  return {
    promise: accepted.promise,
    start() {
      touch();
      signal.addEventListener("abort", abort, { once: true });
      send({ type: "open", ...request, credit: ASSET_CREDIT_MAX }, () => { credit = ASSET_CREDIT_MAX; });
    },
    control(control) {
      touch();
      switch (control?.type) {
        case "opened": return opened(control);
        case "finished": return finish();
        case "error": return failed(assetFailure(control.code, control.retryable === true));
        default: throw malformed();
      }
    },
    data(record) {
      if (!metadata || finished || credit < 1 || record.offset !== offset) throw malformed();
      offset += record.bytes.length;
      if (offset > metadata.offset + metadata.length) throw malformed();
      credit -= 1;
      queue.push(record.bytes);
      touch();
      wake?.();
    },
    failed,
  };
}
