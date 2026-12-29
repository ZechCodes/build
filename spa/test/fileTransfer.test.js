import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { discardUploadRetry, transferFile } from "../src/core/fileTransfer.js";

const file = new File(["abcdef"], "movie.mp4");
const params = { parent: "docs", name: file.name, size: file.size };
const key = crypto.randomUUID();
const descriptor = { path: "docs/movie.mp4", size: 6 };

function rpc({ interrupted, received = 4 }) {
  let begins = 0;
  const caller = vi.fn(async (method, input) => {
    if (method === "fs.uploadBegin") return { upload_id: String(++begins), chunk_bytes: 2, received: begins === 1 ? 0 : received };
    if (method === "fs.uploadFinish") return descriptor;
    if (method !== "fs.uploadChunk") return {};
    if (begins === 1 && input.offset === 2) throw interrupted;
    return { received: input.offset + atob(input.content_b64).length };
  });
  caller.uploadParameters = async params => ({ ...params, resume_key: key });
  return caller;
}

const makeOptions = callRpc => ({
  callRpc, onProgress: vi.fn(), onWaiting: vi.fn(), signal: new AbortController().signal,
});
const calls = (call, method) => call.mock.calls.filter(([verb]) => verb === method).map(([, input]) => input);
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it.each([
  ["a lost ACK", new Error("session closed"), 4, [0, 2, 4]],
  ["a lost chunk", Object.assign(new Error("timed out"), { timedOut: true }), 2, [0, 2, 2, 4]],
  ["a new opening without the partial", new Error("unknown upload_id"), 0, [0, 2, 0, 2, 4]],
])("continues after %s at the offset confirmed by the bridge", async (_, interrupted, received, offsets) => {
  const options = makeOptions(rpc({ interrupted, received }));
  const result = transferFile(file, params, options);
  await vi.runAllTimersAsync();
  await expect(result).resolves.toEqual(descriptor);
  expect(calls(options.callRpc, "fs.uploadBegin")).toEqual(Array(2).fill({ ...params, resume_key: key }));
  expect(calls(options.callRpc, "fs.uploadChunk").map(chunk => chunk.offset)).toEqual(offsets);
  expect(calls(options.callRpc, "fs.uploadAbort")).toEqual([]);
  expect(calls(options.callRpc, "fs.uploadFinish")).toEqual([{ upload_id: "2" }]);
  expect(options.onWaiting).toHaveBeenCalledWith(true);
  expect(options.onWaiting).toHaveBeenLastCalledWith(false);
});

it("cancels while waiting without another begin", async () => {
  const options = makeOptions(rpc({ interrupted: new Error("the channel closed") }));
  const controller = new AbortController();
  const result = transferFile(file, params, { ...options, signal: controller.signal });
  const rejected = expect(result).rejects.toHaveProperty("name", "AbortError");
  await vi.advanceTimersByTimeAsync(1);
  expect(options.onWaiting).toHaveBeenCalledWith(true);
  controller.abort();
  await vi.runAllTimersAsync();
  await rejected;
  expect(calls(options.callRpc, "fs.uploadBegin")).toHaveLength(1);
  expect(calls(options.callRpc, "fs.uploadAbort")).toEqual([{ upload_id: "1" }]);
});

it("keeps a disk-space refusal intact and does not retry", async () => {
  const interrupted = Object.assign(new Error("Not enough space on this computer."), { code: "unavailable" });
  const options = makeOptions(rpc({ interrupted }));
  await expect(transferFile(file, params, options)).rejects.toBe(interrupted);
  expect(calls(options.callRpc, "fs.uploadBegin")).toHaveLength(1);
  expect(calls(options.callRpc, "fs.uploadAbort")).toHaveLength(1);
});

it("gives up clearly after repeated interruptions with no progress", async () => {
  const callRpc = rpc({});
  callRpc.mockImplementation(async () => { throw new Error("session closed"); });
  const result = expect(transferFile(file, params, makeOptions(callRpc))).rejects.toThrow(/Connection lost/);
  await vi.runAllTimersAsync();
  await result;
  expect(calls(callRpc, "fs.uploadBegin").length).toBeGreaterThan(1);
  expect(calls(callRpc, "fs.uploadBegin").length).toBeLessThan(20);
});

it("accepts a completed descriptor after a lost finish ACK without publishing twice", async () => {
  const callRpc = rpc({});
  callRpc.mockResolvedValueOnce({ upload_id: "1", chunk_bytes: 8, received: file.size })
    .mockRejectedValueOnce(new Error("session closed"))
    .mockResolvedValueOnce({ upload_id: "1", chunk_bytes: 8, received: file.size, completed: descriptor });
  const pending = transferFile(file, params, makeOptions(callRpc));
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toEqual(descriptor);
  expect(calls(callRpc, "fs.uploadFinish")).toHaveLength(1);
  expect(calls(callRpc, "fs.uploadChunk")).toHaveLength(0);
});

it.each([-1, 7, "3", 1.5])("rejects an invalid resume offset %s before reading a slice", async received => {
  const callRpc = rpc({});
  callRpc.mockResolvedValueOnce({ upload_id: "1", chunk_bytes: 8, received });
  await expect(transferFile(file, params, makeOptions(callRpc))).rejects.toThrow(/byte count/);
  expect(calls(callRpc, "fs.uploadChunk")).toHaveLength(0);
  expect(calls(callRpc, "fs.uploadAbort")).toHaveLength(1);
});

it("never automatically repeats an old bridge's unkeyed write", async () => {
  const callRpc = rpc({ interrupted: new Error("session closed") });
  delete callRpc.uploadParameters;
  await expect(transferFile(file, params, makeOptions(callRpc))).rejects.toThrow(/Connection lost/);
  expect(calls(callRpc, "fs.uploadBegin")).toEqual([params]);
});

it.each(["Upload is still settling. Try again.", "client session has ended"])("waits when begin reports %s", async message => {
  const callRpc = rpc({});
  callRpc.mockRejectedValueOnce(new Error(message)).mockResolvedValueOnce({ completed: descriptor });
  const pending = transferFile(file, params, makeOptions(callRpc));
  const checking = expect(pending).resolves.toEqual(descriptor);
  await Promise.all([checking, vi.runAllTimersAsync()]);
  expect(calls(callRpc, "fs.uploadBegin")).toHaveLength(2);
});

function disconnect(callRpc) {
  let offline = true;
  const leave = vi.fn();
  let moved;
  callRpc.watch = () => ({
    away: () => offline,
    moved: fn => { moved = fn; return leave; },
  });
  return { leave, reconnect: () => { offline = false; moved(); } };
}

it("waits without polling while offline and resumes on a reachable session 50 minutes later", async () => {
  const options = makeOptions(rpc({ interrupted: new Error("session closed") }));
  const device = disconnect(options.callRpc);
  const result = transferFile(file, params, options);
  const checking = expect(result).resolves.toEqual(descriptor);
  await vi.advanceTimersByTimeAsync(50 * 60_000);
  expect(calls(options.callRpc, "fs.uploadBegin")).toHaveLength(1);
  device.reconnect();
  await checking;
  expect(device.leave).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("limits offline waits to one hour and keeps the original key for a manual retry", async () => {
  const options = { ...makeOptions(rpc({ interrupted: new Error("session closed") })), retryHandle: {} };
  const { callRpc } = options;
  const device = disconnect(callRpc);
  const failed = expect(transferFile(file, params, options)).rejects.toThrow(/Connection lost/);
  await Promise.all([failed, vi.advanceTimersByTimeAsync(60 * 60_000)]);
  expect(device.leave).toHaveBeenCalledOnce();
  expect(calls(callRpc, "fs.uploadAbort")).toHaveLength(0);
  callRpc.uploadParameters = vi.fn(async params => ({ ...params, resume_key: crypto.randomUUID() }));
  device.reconnect();
  await expect(transferFile(file, params, options)).resolves.toEqual(descriptor);
  expect(calls(callRpc, "fs.uploadBegin")).toEqual(Array(2).fill({ ...params, resume_key: key }));
});

async function retainedRetry() {
  let blocked = true;
  const callRpc = vi.fn(async (method, input) => {
    if (method === "fs.uploadBegin") return { upload_id: "held", chunk_bytes: 2, received: 2 };
    if (method === "fs.uploadFinish") return descriptor;
    if (method === "fs.uploadAbort") return {};
    if (blocked) throw new Error("session closed");
    return { received: input.offset + atob(input.content_b64).length };
  });
  callRpc.uploadParameters = vi.fn(async params => ({ ...params, resume_key: key }));
  const options = { ...makeOptions(callRpc), retryHandle: {} };
  const failed = expect(transferFile(file, params, options)).rejects.toThrow(/Connection lost/);
  await Promise.all([failed, vi.runAllTimersAsync()]);
  expect(calls(callRpc, "fs.uploadAbort")).toEqual([]);
  callRpc.mockClear();
  blocked = false;
  return options;
}

it("lets manual Retry claim the partial before stale cleanup can abort it", async () => {
  const options = await retainedRetry();
  const { callRpc, retryHandle } = options;
  const resumed = transferFile(file, params, options);
  discardUploadRetry(retryHandle);
  await vi.runAllTimersAsync();
  await expect(resumed).resolves.toEqual(descriptor);
  expect(callRpc.uploadParameters).toHaveBeenCalledOnce();
  expect(calls(callRpc, "fs.uploadBegin")).toEqual([{ ...params, resume_key: key }]);
  expect(calls(callRpc, "fs.uploadChunk").map(chunk => chunk.offset)).toEqual([2, 4]);
  expect(calls(callRpc, "fs.uploadFinish")).toEqual([{ upload_id: "held" }]);
  expect(calls(callRpc, "fs.uploadAbort")).toEqual([]);
});

it.each(["held", "expired", "completed"])("discards a failed upload twice with one lookup (%s)", async state => {
  const { callRpc, retryHandle } = await retainedRetry();
  if (state === "expired") callRpc.mockRejectedValueOnce(new Error("No unfinished upload"));
  if (state === "completed") callRpc.mockResolvedValueOnce({ upload_id: "held", completed: descriptor });
  const device = disconnect(callRpc);
  discardUploadRetry(retryHandle);
  discardUploadRetry(retryHandle);
  await vi.advanceTimersByTimeAsync(5000);
  expect(callRpc).not.toHaveBeenCalled();
  device.reconnect();
  await vi.runAllTimersAsync();
  expect(calls(callRpc, "fs.uploadBegin")).toEqual([{ ...params, resume_key: key, resume_only: true }]);
  expect(calls(callRpc, "fs.uploadAbort")).toEqual(state === "held" ? [{ upload_id: "held" }] : []);
  expect(vi.getTimerCount()).toBe(0);
});

it("shortens queued frames on a slow link and grows them again after recovery", async () => {
  const KiB = 1024;
  const movie = new File([new Uint8Array(3 * 1024 * KiB)], "slow.mp4");
  const chunks = [];
  const callRpc = async (method, params) => {
    if (method === "fs.uploadBegin") return { upload_id: "u", chunk_bytes: 4 * 1024 * KiB };
    if (method === "fs.uploadFinish") return { size: movie.size };
    const length = atob(params.content_b64).length;
    chunks.push(length / KiB);
    vi.advanceTimersByTime(chunks.length === 1 ? 1200 : 100);
    return { received: params.offset + length };
  };
  const result = await transferFile(movie, { name: movie.name, size: movie.size }, makeOptions(callRpc));
  expect(result.size).toBe(movie.size);
  expect(chunks).toEqual([1024, 256, 512, 1024, 256]);
});

it("keeps a smaller ceiling after an unacknowledged chunk times out", async () => {
  const KiB = 1024;
  const movie = new File([new Uint8Array(3 * 1024 * KiB)], "narrow-link.mp4");
  const chunks = [];
  let received = 0;
  const callRpc = async (method, input) => {
    if (method === "fs.uploadBegin") return { upload_id: "u", chunk_bytes: 4 * 1024 * KiB, received };
    if (method === "fs.uploadFinish") return { size: received };
    expect(input.offset).toBe(received);
    const length = atob(input.content_b64).length;
    chunks.push(length / KiB);
    if (length > 512 * KiB) throw Object.assign(new Error("timed out"), { timedOut: true });
    received += length;
    return { received };
  };
  callRpc.uploadParameters = async params => ({ ...params, resume_key: key });
  const result = transferFile(movie, { name: movie.name, size: movie.size }, makeOptions(callRpc));
  await Promise.all([expect(result).resolves.toEqual({ size: movie.size }), vi.runAllTimersAsync()]);
  expect(chunks).toEqual([1024, 512, 512, 512, 512, 512, 512]);
});

it("reclaims a cancelled partial on the new opening after a long offline interval", async () => {
  const controller = new AbortController();
  let connected = true;
  let owner = "old";
  let removed = false;
  const callRpc = vi.fn(async (method, input) => {
    if (method === "fs.uploadBegin") {
      expect(input.resume_key).toBe(key);
      if (!connected) throw new Error("session closed");
      if (controller.signal.aborted) owner = "new";
      return { upload_id: "original", chunk_bytes: 2, received: 0 };
    }
    if (method === "fs.uploadChunk") {
      connected = false;
      throw new Error("session closed");
    }
    if (method === "fs.uploadAbort") {
      if (!connected) throw new Error("session closed");
      if (owner !== "new") throw new Error("unknown upload_id");
      expect(input.upload_id).toBe("original");
      removed = true;
    }
  });
  callRpc.uploadParameters = async params => ({ ...params, resume_key: key });
  const device = disconnect(callRpc);
  const result = transferFile(file, params, { ...makeOptions(callRpc), signal: controller.signal });
  const rejected = expect(result).rejects.toHaveProperty("name", "AbortError");
  await vi.advanceTimersByTimeAsync(1);
  controller.abort();
  await rejected;
  await vi.advanceTimersByTimeAsync(45 * 60_000);
  expect(removed).toBe(false);
  connected = true;
  device.reconnect();
  await vi.advanceTimersByTimeAsync(1);
  expect(removed).toBe(true);
  expect(calls(callRpc, "fs.uploadChunk")).toHaveLength(1);
  expect(calls(callRpc, "fs.uploadFinish")).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["partial", "expired", "finished"])("cancels after a lost begin reply with lookup only (%s)", async state => {
  const controller = new AbortController();
  const callRpc = vi.fn(async (method, input) => {
    if (method !== "fs.uploadBegin") return {};
    if (!input.resume_only) throw new Error("session closed");
    if (state === "expired") throw new Error("No unfinished upload");
    return { upload_id: "original", completed: state === "finished" ? descriptor : undefined };
  });
  callRpc.uploadParameters = async params => ({ ...params, resume_key: key });
  const device = disconnect(callRpc);
  const result = transferFile(file, params, { ...makeOptions(callRpc), signal: controller.signal });
  const rejected = expect(result).rejects.toHaveProperty("name", "AbortError");
  await vi.advanceTimersByTimeAsync(1);
  controller.abort();
  await rejected;
  await vi.advanceTimersByTimeAsync(10);
  device.reconnect();
  await vi.runAllTimersAsync();
  expect(calls(callRpc, "fs.uploadBegin")).toEqual([
    { ...params, resume_key: key }, { ...params, resume_key: key, resume_only: true },
  ]);
  expect(calls(callRpc, "fs.uploadAbort")).toEqual(state === "partial" ? [{ upload_id: "original" }] : []);
  expect(vi.getTimerCount()).toBe(0);
});
