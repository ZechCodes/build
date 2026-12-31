// The bridge connection lives in this tab. The service worker hands a single
// response to the browser's downloader and pulls a page only when it has room.
// Neither end writes to the app's cache or joins pages into a file-sized Blob.
const START_TIMEOUT = 15_000;
const IDLE_TIMEOUT = 120_000;
const unavailable = () => new Error("Large downloads need the Build service worker. Reload the app and try again.");

const released = () => new Error("The file is no longer available.");

/** What `work` answers, or `signal`'s reason as soon as that ends. */
async function whileLive(signal, work) {
  if (!signal) return work();
  signal.throwIfAborted();
  const { promise: ended, reject } = Promise.withResolvers();
  const stop = () => reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try { return await Promise.race([work(), ended]); } finally { signal.removeEventListener("abort", stop); }
}

const workerReady = () => navigator.serviceWorker?.controller?.scriptURL === new URL("/app/sw.js", location.origin).href;

/** Save to a user-picked file when available. Otherwise the worker supplies
 * the same backpressure through the browser's ordinary download manager.
 * `picker: false` prefers the worker, for bytes already on their way.
 * `signal` ends the save, a read it waits for included. A picked file is
 * replaced only if that is live and `current()` holds after the last write. */
export async function streamDownload(name, size, read, { picker = true, signal, current = () => true } = {}) {
  const checkedRead = async (offset) => {
    const bytes = await whileLive(signal, () => read(offset));
    if (!bytes.length || bytes.length > size - offset) throw new Error("The file changed. Try downloading again.");
    return bytes;
  };
  if (!picker && workerReady()) return saveThroughWorker(name, size, checkedRead, signal);
  if (typeof globalThis.showSaveFilePicker === "function" && navigator.userActivation?.isActive !== false) {
    return saveToFile(name, size, checkedRead, () => {
      signal?.throwIfAborted();
      if (!current()) throw released();
    });
  }
  return saveThroughWorker(name, size, checkedRead, signal);
}

async function saveToFile(name, size, read, checkWanted) {
  let handle;
  try {
    handle = await globalThis.showSaveFilePicker({ suggestedName: name });
  } catch (error) {
    if (error.name === "AbortError") return;
    throw error;
  }
  const file = await handle.createWritable();
  try {
    for (let offset = 0; offset < size;) {
      const bytes = await read(offset);
      await file.write(bytes);
      offset += bytes.length;
    }
    checkWanted();
    await file.close();
  } catch (error) {
    await file.abort().catch(() => {});
    throw error;
  }
}

async function sendPage(port, read, offset) {
  const page = await read(offset);
  const end = offset + page.length;
  // The whole buffer moves, so it must hold this page and nothing else.
  const bytes = page.length === page.buffer.byteLength ? page : page.slice();
  port.postMessage(bytes, [bytes.buffer]);
  return end;
}

/** Read one range at a time into the browser's download manager. Reject a
 * stalled handoff (including a tab still using the previous worker) without
 * ever falling back to accumulating bytes on a phone. */
async function saveThroughWorker(name, size, read, signal) {
  if (!workerReady()) throw unavailable();
  const worker = navigator.serviceWorker.controller;
  const { port1: port, port2 } = new MessageChannel();
  let timer;
  try {
    await whileLive(signal, () => new Promise((resolve, reject) => {
      let offset = 0;
      timer = setTimeout(() => reject(unavailable()), START_TIMEOUT);
      port.onmessage = async ({ data }) => {
        if (data.ready) {
          // A navigation gets the attachment response without replacing
          // this document. Chromium bypasses workers for <a download>.
          location.assign(`/app/.download/${data.ready}`);
          return;
        }
        if (data === "cancel") return resolve();
        if (data === "done") return offset === size ? resolve() : reject(unavailable());
        clearTimeout(timer);
        timer = setTimeout(() => reject(new Error("The download stalled. Try again.")), IDLE_TIMEOUT);
        try {
          offset = await sendPage(port, read, offset);
        } catch (error) {
          reject(error);
        }
      };
      worker.postMessage({ type: "build.download", name, size }, [port2]);
    }));
  } catch (error) {
    port.postMessage(null);
    throw error;
  } finally {
    clearTimeout(timer);
    port.close();
  }
}
