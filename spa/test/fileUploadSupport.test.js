import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
let capabilities = { fs: {} };
let active;
vi.mock("../src/core/changeEvents.js", () => ({ bridgeCapabilities: () => capabilities }));
vi.mock("../src/core/deviceContexts.js", () => ({ contextFor: () => active, whenGreeted: (context, dispatch) => context.whenGreeted(dispatch) }));
globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
const { capabilitiesOf } = await import("../src/core/bridgeApi/v1/index.js");
const { uploadAttachment } = await import("../src/core/attachmentUpload.js");
const { fileUploadRpc } = await import("../src/core/fileUploadRpc.js");
const { readFileUploadSupport, rememberFileUploadSupport } = await import("../src/core/fileUploadSupport.js");
const { wipeCache } = await import("../src/core/localCache.js");
beforeEach(async () => { capabilities = { fs: {} }; await wipeCache(); });
const context = () => ({ deviceId: "d", session: { sessionId: "first" }, rpc: vi.fn(async () => ({})), whenGreeted: async (dispatch) => ({ sent: dispatch() }) });
it("derives flags independently from the announced verbs", () => {
  expect(capabilitiesOf({ api_version: "3.24.0", capabilities: ["fs.uploadBegin"] }).fs).toMatchObject({ uploads: true, createDirectory: false });
  expect(capabilitiesOf({ api_version: "3.24.0", capabilities: ["fs.createDirectory"] }).fs).toMatchObject({ uploads: false, createDirectory: true, createFile: false });
  expect(capabilitiesOf({ api_version: "3.24.0", capabilities: ["fs.createFile"] }).fs).toMatchObject({ uploads: false, createDirectory: false, createFile: true });
  expect(capabilitiesOf({ api_version: "3.24.0", capabilities: ["fs.write", "fs.createDirectory"] }).fs.createFile).toBe(false);
});
it("remembers support for cold mounts and older greetings", async () => {
  expect(await readFileUploadSupport("d")).toEqual({ uploads: false, createDirectory: false, createFile: false });
  await rememberFileUploadSupport("d", { fs: { uploads: true, createDirectory: true } });
  expect(await readFileUploadSupport("d")).toEqual({ uploads: true, createDirectory: true, createFile: false });
  await rememberFileUploadSupport("d", { fs: { uploads: true, createDirectory: true, createFile: true } });
  expect(await readFileUploadSupport("d")).toEqual({ uploads: true, createDirectory: true, createFile: true });
  await rememberFileUploadSupport("d", { fs: {} });
  expect(await readFileUploadSupport("d")).toEqual({ uploads: false, createDirectory: false, createFile: false });
});
it("refuses older bridges before beginning writes", async () => {
  const machine = context();
  for (const method of ["fs.uploadBegin", "fs.createDirectory", "fs.createFile"]) await expect(fileUploadRpc(machine)(method, { parent: "", name: "file" })).rejects.toThrow("Update the bridge");
  expect(machine.rpc).not.toHaveBeenCalled();
});
it.each(["3.24.0", "3.84.0"])("requires the large upload capability on %s for attachments over 5 MiB and Files past 256 MiB", async api_version => {
  const machine = context();
  capabilities = capabilitiesOf({ api_version, capabilities: ["fs.uploadBegin"] });
  const call = fileUploadRpc(machine);
  const attachment = { attachment: { project_id: "p" }, size: 5 * 1024 ** 2 + 1, name: "movie.mov" };
  const large = { parent: "", size: 256 * 1024 ** 2 + 1, name: "big.bin" };
  await expect(call("fs.uploadBegin", attachment)).rejects.toThrow(/5 MB.*Update the bridge/);
  await expect(call("fs.uploadBegin", large)).rejects.toThrow(/256 MB.*Update the bridge/);
  expect(machine.rpc).not.toHaveBeenCalled();
  await call("fs.uploadBegin", { ...large, size: 256 * 1024 ** 2 });
  expect(machine.rpc).toHaveBeenCalledOnce();
  machine.rpc.mockClear();
  capabilities = capabilitiesOf({ api_version, capabilities: ["fs.uploadBegin", "fs.largeUploads"] });
  await call("fs.uploadBegin", attachment);
  await call("fs.uploadBegin", large);
  expect(machine.rpc).toHaveBeenCalledTimes(2);
});
it("only adds resume keys to Files uploads with a current large upload greeting", async () => {
  const call = fileUploadRpc(context());
  const params = { parent: "docs", name: "movie.mp4", size: 200 };
  capabilities.fs.uploads = true;
  expect(await call.uploadParameters(params)).toEqual(params);
  capabilities.fs.largeUploads = true;
  const resumable = await call.uploadParameters(params);
  expect(resumable.resume_key).toMatch(/^[a-f0-9-]{36}$/);
  capabilities.fs.largeUploads = false;
  await expect(call("fs.uploadBegin", resumable)).rejects.toThrow(/Update the bridge/);
});
it("never sends a proof prepared on a retired session", async () => {
  const machine = context();
  capabilities.fs = { uploads: true, largeUploads: true };
  machine.whenGreeted = async (dispatch) => {
    const sent = dispatch();
    machine.session = { sessionId: "second" };
    return { sent };
  };
  const sending = fileUploadRpc(machine)("fs.uploadBegin", { resume_key: crypto.randomUUID() });
  await expect(sending).rejects.toThrow(/session closed/);
  expect(machine.rpc).not.toHaveBeenCalled();
});
it("serializes large chat attachments, preserves the thread and releases a cancelled transfer", async () => {
  active = context();
  capabilities = capabilitiesOf({ api_version: "3.24.0", capabilities: ["fs.uploadBegin", "fs.largeUploads"] });
  const pending = Promise.withResolvers();
  const file = Object.assign(new Blob(["movie"]), { name: "test.mov" });
  const target = { entity_id: "e", agent_id: "a", thread_id: "t" };
  const descriptor = { name: file.name, size: file.size, path: "stored.mov", mime: "video/quicktime" };
  let begins = 0;
  const call = vi.fn(async (method) => {
    if (method === "fs.uploadBegin") return { upload_id: String(++begins), chunk_bytes: 20 };
    if (method === "fs.uploadChunk") return begins === 1 ? pending.promise : { received: file.size };
    if (method === "fs.uploadFinish") return descriptor;
  });
  const first = new AbortController();
  const upload = (signal) => uploadAttachment("d", call, target, file, undefined, { signal, onProgress: vi.fn() });
  const cancelled = upload(first.signal);
  const kept = upload(new AbortController().signal);
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
  expect(call).toHaveBeenCalledWith("fs.uploadBegin", {
    attachment: target, name: file.name, size: file.size, resume_key: expect.any(String),
    resume_signature: expect.any(String), resume_public_key: expect.any(String),
  });
  // Cancelling a half-sent WebRTC frame tears down the shared channel.
  expect(call.mock.calls[1][2]).toEqual({ priority: "background" });
  first.abort();
  pending.resolve({ received: file.size });
  await expect(cancelled).rejects.toHaveProperty("name", "AbortError");
  expect(call).toHaveBeenCalledWith("fs.uploadAbort", { upload_id: "1" });
  await expect(kept).resolves.toEqual(descriptor);
  expect(call).toHaveBeenLastCalledWith("fs.uploadFinish", { upload_id: "2" });
});
it("waits for greeting and preserves selectors and options", async () => {
  const machine = context();
  let release;
  machine.whenGreeted = async (dispatch) => { await new Promise((resolve) => { release = resolve; }); return { sent: dispatch() }; };
  const params = { project_id: "p", source_id: "s", parent: "docs", name: "file", size: 4, replace: true };
  const sending = fileUploadRpc(machine)("fs.uploadBegin", params, { priority: "background" });
  expect(machine.rpc).not.toHaveBeenCalled();
  capabilities.fs.uploads = true;
  release();
  await sending;
  expect(machine.rpc).toHaveBeenCalledWith("fs.uploadBegin", params, { priority: "background" });
});
it("allows cleanup and chunk sends after capabilities change", async () => {
  const machine = context();
  for (const method of ["fs.uploadChunk", "fs.uploadFinish", "fs.uploadAbort"]) await fileUploadRpc(machine)(method, { upload_id: "u" });
  expect(machine.rpc).toHaveBeenCalledTimes(3);
});

afterAll(() => { vi.doUnmock("../src/core/changeEvents.js"); vi.doUnmock("../src/core/deviceContexts.js"); vi.resetModules(); });

it("includes a post-greeting pairing hint only on signed uploads", async () => {
  const machine = context();
  machine.uploadQuotaHint = crypto.randomUUID();
  const call = fileUploadRpc(machine);
  const params = { parent: "", name: "movie", size: 10 };
  capabilities.fs = { uploads: true };
  expect(await call.uploadParameters(params)).toEqual(params);
  capabilities.fs.largeUploads = true;
  expect(await call.uploadParameters(params)).toMatchObject({ quota_hint: machine.uploadQuotaHint });
});

it("supports a legacy 3.84 agent attachment up to 50 MiB without a streaming opt-in", async () => {
  const { attachmentRange } = await import("../src/core/attachmentRange.js");
  capabilities = capabilitiesOf({ api_version: "3.84.0", capabilities: ["thread.attachmentChunks", "tasks.attachmentChunks"] });
  const size = 50 * 1024 ** 2;
  const read = vi.fn(async () => ({ size, content_b64: btoa("abc") }));
  await expect(attachmentRange("d", read)).resolves.toMatchObject({ size, legacyRange: true });
  expect(read).toHaveBeenCalledWith({});
  await expect(attachmentRange("d", async () => ({ size: size + 1 }))).rejects.toThrow(/Update the bridge/);
});
