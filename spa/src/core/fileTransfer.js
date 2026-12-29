import { encodeUploadBytes } from "./fileUploadsModel.js";
import { isTransientTransportError } from "./transientRead.js";

// One acknowledged slice at a time. Larger frames are possible, but each
// frame occupies the ordered WebRTC channel until all of its parts are sent.
const CHUNK_BYTES = 1024 ** 2;
const MAX_STALLS = 8;
const RETENTION_MS = 60 * 60_000;
const RETRY_MESSAGES = new Set(["unknown upload_id", "Upload is still settling. Try again.", "client session has ended"]);
const pendingRetries = new WeakMap();
class ConnectionLost extends Error {
  constructor(cause) { super("Connection lost. Retry the upload when your device reconnects.", { cause }); }
}
const TRANSPORT_ERRORS = new Set(["network", "network_error", "scope_ended", "timeout"]);

const readUploadBlob = (blob) => {
  if (blob.arrayBuffer) return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
};

function checkCount(received, end) {
  if (received !== end) throw new Error("The upload returned an unexpected byte count. Retry the file.");
}

// A message can follow an upload frame but cannot interrupt it. Reduce
// the next frame when sending takes over half a second. Leave headroom for
// ordinary RTT variation, then ramp back up on a faster network.
function nextChunkSize(step, elapsed, ceiling) {
  if (elapsed < 200) return Math.min(step * 2, ceiling);
  if (elapsed <= 500) return step;
  const smaller = elapsed > 1000 ? step / 4 : step / 2;
  return Math.min(ceiling, Math.max(64 * 1024, Math.floor(smaller)));
}

async function sendChunks(file, started, { signal, callRpc, onProgress, link }) {
  const { upload_id, chunk_bytes, received = 0 } = started;
  if (!Number.isSafeInteger(chunk_bytes) || chunk_bytes <= 0) throw new Error("The upload returned an invalid chunk size.");
  if (!Number.isSafeInteger(received) || received < 0 || received > file.size) throw new Error("Invalid upload byte count.");
  const ceiling = Math.min(link.ceiling, chunk_bytes);
  let step = ceiling;
  onProgress(received);
  for (let offset = received; offset < file.size;) {
    signal.throwIfAborted();
    const end = Math.min(file.size, offset + step);
    const buffer = await readUploadBlob(file.slice(offset, end));
    signal.throwIfAborted();
    const params = { upload_id, offset, content_b64: encodeUploadBytes(buffer) };
    // Never cancel a partially sent frame. That would retire the shared channel.
    const sent = performance.now();
    try {
      const ack = await callRpc("fs.uploadChunk", params, { priority: "background" });
      checkCount(ack.received, end);
    } catch (error) {
      // A timeout has no successful timing sample. Carry the lower limit
      // across reopens, even if the first smaller frame arrives quickly.
      if (interrupted(error)) link.ceiling = Math.min(ceiling, Math.max(64 * 1024, Math.floor((end - offset) / 2)));
      throw error;
    }
    offset = end;
    step = nextChunkSize(step, performance.now() - sent, ceiling);
    onProgress(end);
  }
}

function interrupted(error) {
  // "unavailable" can also be a permanent disk-space refusal.
  return isTransientTransportError(error) || TRANSPORT_ERRORS.has(error?.code)
    || RETRY_MESSAGES.has(error?.message);
}

// When an RPC notices the loss before the device supervisor, allow a
// bounded backoff. Once the device is offline, wait on its registry instead
// of burning through the retry budget before it can reconnect.
async function waitForRetry({ signal, callRpc }, attempt, error) {
  const watch = await callRpc.watch?.();
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let away = watch?.away();
    const finish = (expired = false) => {
      clearTimeout(timer);
      clearTimeout(deadline);
      leave?.();
      signal.removeEventListener("abort", resume);
      if (expired) reject(new ConnectionLost(error));
      else resolve();
    };
    const resume = () => finish();
    const deadline = setTimeout(() => finish(true), RETENTION_MS);
    const timer = setTimeout(() => { if (!watch?.away()) finish(); }, 250 * 2 ** attempt);
    const leave = watch?.moved(() => {
      if (watch.away()) away = true;
      else if (away) finish();
    });
    signal.addEventListener("abort", resume, { once: true });
  });
}

// A lost reply can mean the entire chunk or even the finish landed. Only
// begin is replayed. The bridge owns the offset and any completed descriptor.
async function resumeUpload(file, params, options, own) {
  const { signal, callRpc, onWaiting } = options;
  const link = { ceiling: CHUNK_BYTES };
  let frontier = 0;
  let stalls = 0;
  const onProgress = received => {
    if (received > frontier) { frontier = received; stalls = 0; }
    options.onProgress(received);
  };
  for (;;) {
    signal.throwIfAborted();
    try {
      const started = await callRpc("fs.uploadBegin", params);
      if (started.completed) return started.completed;
      own(started.upload_id);
      signal.throwIfAborted();
      onWaiting?.(false);
      options.onBegin?.(started);
      await sendChunks(file, started, { signal, callRpc, onProgress, link });
      signal.throwIfAborted();
      return await callRpc("fs.uploadFinish", { upload_id: started.upload_id });
    } catch (error) {
      signal.throwIfAborted();
      if (!interrupted(error)) throw error;
      if (!params.resume_key || stalls >= MAX_STALLS) throw new ConnectionLost(error);
      onWaiting?.(true);
      await waitForRetry(options, stalls++, error);
    }
  }
}

function beginFor(file, params, { callRpc, retryHandle }) {
  // Keep a failed transfer's key in memory only. The same File can be
  // selected twice, and Retry with Replace is a different request.
  const saved = pendingRetries.get(retryHandle);
  if (saved?.file === file && saved.target === JSON.stringify(params)) {
    pendingRetries.delete(retryHandle);
    return saved.begin;
  }
  discardUploadRetry(retryHandle);
  return callRpc.uploadParameters(params);
}

async function released(callRpc, upload_id) {
  try {
    await callRpc("fs.uploadAbort", { upload_id });
    return true;
  } catch (error) {
    if (!interrupted(error)) throw error;
    return false;
  }
}

async function releaseOnOpening(callRpc, begin, id) {
  const held = await callRpc("fs.uploadBegin", { ...begin, resume_only: true });
  if (held.completed || !held.upload_id || (id && held.upload_id !== id)) return true;
  return released(callRpc, held.upload_id);
}

// Independent of the cancelled UI and File. A signed lookup can recover
// a lost begin reply but cannot create a replacement for an expired upload.
async function releasePartial(callRpc, begin, id) {
  if (id && await released(callRpc, id)) return;
  if (!begin.resume_key) return;
  const signal = new AbortController().signal;
  for (let attempt = 0; attempt < MAX_STALLS; attempt++) {
    await waitForRetry({ callRpc, signal }, attempt);
    try {
      if (await releaseOnOpening(callRpc, begin, id)) return;
    } catch (error) {
      if (!interrupted(error)) return;
    }
  }
}

// A failed transfer no longer has a live controller. Only a retry or an
// explicit discard consumes its key. Lookup also covers a lost begin reply.
export function discardUploadRetry(retryHandle) {
  const saved = pendingRetries.get(retryHandle);
  if (!saved) return;
  pendingRetries.delete(retryHandle);
  void releasePartial(saved.callRpc, saved.begin).catch(() => {});
}

/** Shared by Files and composer drafts. An abort during a pending begin
 * also cleans up the staging file if that begin succeeds after cancellation. */
export async function transferFile(file, params, options) {
  const { callRpc, signal, retryHandle } = options;
  signal.throwIfAborted();
  const begin = callRpc.uploadParameters ? await beginFor(file, params, options) : params;
  let currentId;
  let releasing = false;
  const abort = () => {
    if (releasing || !currentId) return;
    releasing = true;
    void releasePartial(callRpc, begin, currentId).catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await resumeUpload(file, begin, options, id => { currentId = id; });
  } catch (error) {
    if (error instanceof ConnectionLost && begin.resume_key && retryHandle && !signal.aborted) {
      pendingRetries.set(retryHandle, { begin, callRpc, file, target: JSON.stringify(params) });
    } else if (!currentId && signal.aborted && begin.resume_key) {
      void releasePartial(callRpc, begin).catch(() => {});
    } else abort();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
