import { assetFailure, createAssetDownload } from "./rtcAssetDownload.js";
import { ASSET_FRAME_MAX } from "./rtcAssetWire.js";

const BIND_MS = 5_000;
const QUEUE_MS = 30_000;
const OPENINGS = 2;
const WAITERS = 4;
const CONTROL_QUEUE = 12;
const RECEIVE_QUEUE = 32;
const CONTROL_BUFFER = 32 * 1024;
const MAX_ID = 0xffffffff;

const protocol = () => assetFailure("protocol");
const network = () => assetFailure("network");

/** Serial work limits how many encrypted messages and promises this client
 * holds when the browser's message events outrun decryption. */
function serialQueue(limit, consume, failure) {
  const queue = [];
  let processing = false;
  let ended = false;
  const drain = async () => {
    processing = true;
    try {
      while (queue.length) await consume(queue.shift());
    } catch (error) {
      failure(error);
    } finally {
      processing = false;
    }
  };
  return {
    add(item) {
      if (ended) return;
      if (queue.length + Number(processing) >= limit) return failure(protocol());
      queue.push(item);
      if (!processing) void drain();
    },
    close() { ended = true; queue.length = 0; },
  };
}

function sendControls(channel, wire, lifetime, close) {
  const outgoing = serialQueue(CONTROL_QUEUE, async ({ id, make, sent, wanted }) => {
    if (wanted && !wanted()) return;
    const value = typeof make === "function" ? make() : make;
    const packet = await wire.control(id, value);
    lifetime.throwIfAborted();
    if (channel.readyState !== "open" || channel.bufferedAmount + packet.length > CONTROL_BUFFER) throw network();
    channel.send(packet);
    sent?.(value);
  }, close);
  lifetime.addEventListener("abort", outgoing.close, { once: true });
  return (id, make, sent, wanted) => outgoing.add({ id, make, sent, wanted });
}

/** The bridge's answer must name exactly the protocol this client asked for. */
const isBound = ({ id, control }, payloadProtocol) =>
  id === 0 && control?.type === "bound" && control.payload_protocol === payloadProtocol;

function requests(lifetime, send, close) {
  const streams = new Map();
  const pending = [];
  let highest = 0;
  const admit = () => {
    while (!lifetime.aborted && pending.length && streams.size < OPENINGS) {
      if (highest === MAX_ID) return close(network());
      const entry = pending.shift();
      entry.cleanup();
      const id = ++highest;
      const download = createAssetDownload({ ...entry,
        send: (...control) => send(id, ...control),
        release: () => { streams.delete(id); queueMicrotask(admit); },
      });
      streams.set(id, download);
      download.promise.then(entry.resolve, entry.reject);
      download.start();
    }
  };
  const open = async (locator, { range, etag, signal: wanted } = {}) => {
    const signal = wanted ? AbortSignal.any([lifetime, wanted]) : lifetime;
    signal.throwIfAborted();
    if (pending.length >= WAITERS) throw assetFailure("busy");
    const answer = Promise.withResolvers();
    const remove = (reason) => {
      pending.splice(pending.indexOf(entry), 1);
      entry.cleanup();
      answer.reject(reason);
    };
    const abort = () => remove(signal.reason);
    const clock = setTimeout(() => remove(assetFailure("timeout")), QUEUE_MS);
    const entry = { ...answer, request: { locator, range, etag }, signal,
      cleanup() { clearTimeout(clock); signal.removeEventListener("abort", abort); },
    };
    pending.push(entry);
    signal.addEventListener("abort", abort, { once: true });
    admit();
    return answer.promise;
  };
  return {
    open,
    receive(record) {
      if (!record.id || record.id > highest) throw protocol();
      const stream = streams.get(record.id);
      if (record.control) stream?.control(record.control);
      else stream?.data(record);
    },
  };
}

/** `payloadProtocol` is what the bridge offered for the records after `bound`,
 * or nothing for one that only seals. */
export function createRtcAssetClient(channel, wire, payloadProtocol) {
  const lifetime = new AbortController();
  let bound = false;
  let told = false;
  const close = (reason = network()) => {
    lifetime.abort(reason);
    if (channel.readyState !== "closed") channel.close();
  };
  const send = sendControls(channel, wire, lifetime.signal, close);
  const reads = requests(lifetime.signal, send, close);
  const assets = { library: true, open: reads.open };
  const timer = setTimeout(() => close(assetFailure("timeout")), BIND_MS);
  const incoming = serialQueue(RECEIVE_QUEUE, async (bytes) => {
    const record = await wire.receive(bytes);
    lifetime.signal.throwIfAborted();
    if (bound) return reads.receive(record);
    if (!told || !isBound(record, payloadProtocol)) throw protocol();
    if (payloadProtocol) wire.goClear();
    bound = true;
    clearTimeout(timer);
  }, close);
  const onOpen = () => {
    if (told || lifetime.signal.aborted || channel.readyState !== "open") return;
    told = true;
    send(0, { type: "bind", ...(payloadProtocol && { payload_protocol: payloadProtocol }) });
  };
  lifetime.signal.addEventListener("abort", () => { clearTimeout(timer); incoming.close(); }, { once: true });
  const options = { signal: lifetime.signal };
  channel.binaryType = "arraybuffer";
  channel.addEventListener("open", onOpen, options);
  channel.addEventListener("close", () => close(), options);
  channel.addEventListener("error", () => close(), options);
  channel.addEventListener("message", ({ data }) => {
    if (!(data instanceof ArrayBuffer) || data.byteLength > ASSET_FRAME_MAX) return close(protocol());
    incoming.add(new Uint8Array(data));
  }, options);
  onOpen();
  return {
    get assets() { return bound && !lifetime.signal.aborted ? assets : null; },
    close,
  };
}
