import { encodeUploadBytes } from "./fileUploadsModel.js";

// A bridge may accept much larger frames. Keep just one small slice per
// transfer in the channel, so other traffic can pass between acknowledgments.
const CHUNK_BYTES = 256 * 1024;

const readUploadBlob = (blob) => {
  if (blob.arrayBuffer) return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
};

async function sendChunks(file, { upload_id, chunk_bytes }, { signal, callRpc, onProgress }) {
  if (!Number.isSafeInteger(chunk_bytes) || chunk_bytes <= 0) throw new Error("The upload returned an invalid chunk size.");
  const step = Math.min(CHUNK_BYTES, chunk_bytes);
  for (let offset = 0; offset < file.size; offset += step) {
    signal.throwIfAborted();
    const end = Math.min(file.size, offset + step);
    const buffer = await readUploadBlob(file.slice(offset, end));
    signal.throwIfAborted();
    const params = { upload_id, offset, content_b64: encodeUploadBytes(buffer) };
    const { received } = await callRpc("fs.uploadChunk", params, { priority: "background", signal });
    if (received !== end) throw new Error("The upload returned an unexpected byte count. Retry the file.");
    onProgress(received);
  }
}

const interrupted = new Set(["network", "network_error", "scope_ended", "unavailable", "timeout"]);

function uploadFailure(error) {
  if (interrupted.has(error?.code) || /session closed|channel closed|device went offline|unknown upload_id/i.test(error?.message)) {
    return new Error("Connection lost. Try again to restart the upload.", { cause: error });
  }
  return error;
}

/** One session, shared by Files and composer drafts. Even a begin that
 * finishes after cancellation must give its staging file back. */
export async function transferFile(file, params, options) {
  const { callRpc, signal, onBegin } = options;
  signal.throwIfAborted();
  const started = await callRpc("fs.uploadBegin", params);
  const id = { upload_id: started.upload_id };
  let aborting;
  const abort = () => {
    aborting ??= Promise.resolve().then(() => callRpc("fs.uploadAbort", id)).catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    onBegin?.(started);
    await sendChunks(file, started, options);
    signal.throwIfAborted();
    return await callRpc("fs.uploadFinish", id);
  } catch (error) {
    abort();
    throw uploadFailure(error);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
