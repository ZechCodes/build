import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assetBytes, createAssetStreams } from "../src/core/assetRequests.js";

const FILE = Uint8Array.from({ length: 1000 }, (_, index) => index % 251);
const locator = { kind: "task_attachment", task_id: "t", path: "a é.webm" };

const bodyOf = (chunks, end) => new ReadableStream({
  pull(controller) {
    if (chunks.length) controller.enqueue(chunks.shift());
    else end(controller);
  },
}, { highWaterMark: 0 });
const closes = (controller) => controller.close();
const breaks = (controller) => controller.error(new TypeError("cut"));

function serve(headers, { file = FILE, etag = '"v1"', cutAt, end = breaks, change = {} } = {}) {
  const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(headers.Range ?? "") ?? [];
  const start = Number(from ?? 0);
  const stop = to ? Math.min(Number(to) + 1, file.length) : file.length;
  const sent = file.slice(start, cutAt ?? stop);
  return new Response(bodyOf(sent.length ? [sent] : [], cutAt === undefined ? closes : end), {
    status: headers.Range ? 206 : 200,
    headers: { ETag: etag, "Content-Type": "video/webm", "Content-Length": String(stop - start),
      ...(headers.Range && { "Content-Range": `bytes ${start}-${stop - 1}/${file.length}` }), ...change },
  });
}
const refuse = (status, error_code, retryable = false) => new Response(JSON.stringify({ error: error_code, error_code, retryable }), { status });

function harness(...answers) {
  const session = new AbortController();
  const sent = [];
  const fetchAsset = vi.fn(async (headers, signal) => {
    sent.push(headers);
    signal.throwIfAborted();
    const answer = answers.shift() ?? {};
    return typeof answer === "function" ? answer(headers) : answer instanceof Response ? answer : serve(headers, answer);
  });
  return { assets: createAssetStreams({ fetchAsset, lifetime: session.signal }), sent, session, fetchAsset };
}
const settle = async (promise) => { promise.catch(() => {}); await vi.runAllTimersAsync(); return promise; };

describe("asset streams", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reads a whole file in one GET named by its locator", async () => {
    const { assets, sent } = harness();
    const asset = await assets.open(locator);
    expect(asset).toMatchObject({ size: 1000, offset: 0, length: 1000, etag: '"v1"', mime: "video/webm" });
    expect(await assetBytes(asset)).toEqual(FILE);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty("Range");
    expect(sent[0]["X-Build-Asset"]).toMatch(/^[\w-]+$/);
    expect(JSON.parse(Buffer.from(sent[0]["X-Build-Asset"], "base64url"))).toEqual(locator);
  });

  it("reads an empty file", async () => {
    const { assets } = harness({ file: new Uint8Array() });
    expect(await assetBytes(await assets.open(locator))).toEqual(new Uint8Array());
  });

  it("reads one range of one version", async () => {
    const { assets, sent } = harness();
    const asset = await assets.open(locator, { range: { start: 700, end: 800 }, etag: '"v1"' });
    expect(asset).toMatchObject({ size: 1000, offset: 700, length: 100 });
    expect(await assetBytes(asset)).toEqual(FILE.slice(700, 800));
    expect(sent[0]).toMatchObject({ Range: "bytes=700-799", "If-Match": '"v1"' });
  });

  it.each([
    ["another version", { etag: '"v2"' }, "asset_changed"],
    ["a missing version", { change: { ETag: "" } }, "protocol"],
    ["the wrong range", { change: { "Content-Range": "bytes 1-99/1000" } }, "protocol"],
    ["a length that disagrees", { change: { "Content-Length": "7" } }, "protocol"],
    ["a whole file for a range", (headers) => serve({ ...headers, Range: undefined }), "protocol"],
    ["a refusal", refuse(404, "not_found"), "not_found"],
    ["a replaced file", refuse(412, "asset_changed"), "asset_changed"],
    ["ended authority", refuse(401, "invalid_credential"), "scope_ended"],
  ])("refuses %s and frees the slot", async (_name, answer, code) => {
    const { assets, fetchAsset } = harness(answer, answer instanceof Response ? answer.clone() : answer);
    for (let turn = 0; turn < 2; turn += 1) {
      await expect(assets.open(locator, { range: { start: 0, end: 100 }, etag: '"v1"' })).rejects.toMatchObject({ code });
    }
    expect(fetchAsset).toHaveBeenCalledTimes(2);
    await expect(assets.open(locator)).resolves.toBeTruthy();
  });

  it("waits out a busy bridge", async () => {
    const { assets, fetchAsset } = harness(refuse(429, "overloaded", true), refuse(429, "overloaded", true));
    expect((await settle(assets.open(locator))).size).toBe(1000);
    expect(fetchAsset).toHaveBeenCalledTimes(3);
  });

  it("holds at most two bodies, and lets a waiter leave", async () => {
    const { assets, fetchAsset } = harness();
    const one = await assets.open(locator);
    await assets.open(locator);
    const gone = new AbortController();
    const left = assets.open(locator, { signal: gone.signal });
    const next = assets.open(locator);
    gone.abort(new Error("moved on"));
    await expect(left).rejects.toThrow("moved on");
    expect(fetchAsset).toHaveBeenCalledTimes(2);
    await assetBytes(one);
    expect((await next).size).toBe(1000);
    expect(fetchAsset).toHaveBeenCalledTimes(3);
  });

  it("frees a slot when a body is cancelled or aborted", async () => {
    const { assets } = harness();
    const stop = new AbortController();
    const cancelled = await assets.open(locator);
    const aborted = await assets.open(locator, { signal: stop.signal });
    await cancelled.stream.cancel();
    stop.abort(new Error("closed"));
    await expect(assetBytes(aborted)).rejects.toThrow("closed");
    await assets.open(locator);
    await expect(assets.open(locator)).resolves.toBeTruthy();
  });

  it("carries on from the next byte after a cut body", async () => {
    const { assets, sent } = harness({ cutAt: 300 }, { cutAt: 650 });
    expect(await settle(assets.open(locator).then(assetBytes))).toEqual(FILE);
    expect(sent.slice(1)).toMatchObject([
      { Range: "bytes=300-999", "If-Match": '"v1"' }, { Range: "bytes=650-999", "If-Match": '"v1"' },
    ]);
  });

  it.each([
    ["a changed file", refuse(412, "asset_changed"), "asset_changed", 2],
    ["a whole file", (headers) => serve({ ...headers, Range: undefined }), "protocol", 2],
    ["ended authority", refuse(401, "invalid_credential"), "scope_ended", 2],
  ])("never joins %s to a cut body", async (_name, answer, code, calls) => {
    const { assets, fetchAsset } = harness({ cutAt: 300 }, answer);
    await expect(settle(assets.open(locator).then(assetBytes))).rejects.toMatchObject({ code });
    expect(fetchAsset).toHaveBeenCalledTimes(calls);
  });

  it("gives up after a few unreachable resumes", async () => {
    const down = () => { throw new TypeError("offline"); };
    const { assets, fetchAsset } = harness({ cutAt: 300 }, ...Array(9).fill(down));
    await expect(settle(assets.open(locator).then(assetBytes))).rejects.toMatchObject({ code: "network" });
    expect(fetchAsset).toHaveBeenCalledTimes(6);
  });

  it("spends one resume budget over a stream that keeps being cut, then lets its slot go", async () => {
    const { assets, fetchAsset } = harness({ cutAt: 300 }, {}, ...Array(9).fill({ cutAt: 300 }));
    const cut = assets.open(locator).then(assetBytes);
    cut.catch(() => {});
    await assets.open(locator);
    const third = assets.open(locator);
    await vi.runAllTimersAsync();
    await expect(cut).rejects.toMatchObject({ code: "network" });
    // Two opens, five resumes, and the read that waited for the slot.
    expect(fetchAsset).toHaveBeenCalledTimes(8);
    await expect(third).resolves.toBeTruthy();
  });

  it("closes the answer of a resume whose file changed size", async () => {
    const cancelled = vi.fn();
    const larger = (headers) => {
      const answer = serve(headers, { change: { "Content-Range": "bytes 300-999/2000" } });
      vi.spyOn(answer.body, "cancel").mockImplementation(async () => cancelled());
      return answer;
    };
    const { assets } = harness({ cutAt: 300 }, larger);
    await expect(settle(assets.open(locator).then(assetBytes))).rejects.toMatchObject({ code: "asset_changed" });
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("discards a body that ends short", async () => {
    const { assets, fetchAsset } = harness({ cutAt: 300, end: closes });
    await expect(assets.open(locator).then(assetBytes)).rejects.toMatchObject({ code: "asset_incomplete" });
    expect(fetchAsset).toHaveBeenCalledOnce();
  });

  it("ends every read with the session, and never resumes one", async () => {
    const { assets, session, fetchAsset } = harness({ cutAt: 300 });
    const asset = await assets.open(locator);
    const reading = assetBytes(asset);
    reading.catch(() => {});
    session.abort(Object.assign(new Error("ended"), { code: "scope_ended" }));
    await vi.runAllTimersAsync();
    await expect(reading).rejects.toMatchObject({ code: "scope_ended" });
    await expect(assets.open(locator)).rejects.toMatchObject({ code: "scope_ended" });
    expect(fetchAsset).toHaveBeenCalledOnce();
  });

  describe("without an answer", () => {
    const never = () => new Promise(() => {});
    // A pull that adds nothing leaves the read that asked for it pending.
    const hangs = () => {};
    /** A body that sends `text` and then neither more nor an end. */
    const opened = (status, text, headers = {}) => new Response(bodyOf([new TextEncoder().encode(text)], hangs), { status, headers });
    const pullHangs = { cutAt: 300, end: hangs };
    const code = (promise) => promise.then(() => "answered", (error) => error.code);

    it("carries a silent stream on from its last byte", async () => {
      const { assets, sent } = harness(pullHangs);
      expect(await settle(assets.open(locator).then(assetBytes))).toEqual(FILE);
      expect(sent[1]).toMatchObject({ Range: "bytes=300-999", "If-Match": '"v1"' });
    });

    it("gives up on a stream that stays silent, and lets its slot go", async () => {
      const { assets, fetchAsset } = harness(pullHangs, {}, ...Array(5).fill(never));
      const silent = code(assets.open(locator).then(assetBytes));
      await assets.open(locator);
      const third = assets.open(locator);
      await vi.runAllTimersAsync();
      expect(await silent).toBe("network");
      expect(await assetBytes(await third)).toEqual(FILE);
      expect(fetchAsset).toHaveBeenCalledTimes(8);
    });

    it("leaves a reader alone that asks for nothing", async () => {
      const { assets, fetchAsset } = harness({ cutAt: 300, end: closes, change: { "Content-Length": "300" } });
      const { stream } = await assets.open(locator);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect((await stream.getReader().read()).value).toHaveLength(300);
      expect(fetchAsset).toHaveBeenCalledOnce();
    });

    it("gives up on headers that never come", async () => {
      const { assets } = harness(never);
      expect(await settle(code(assets.open(locator)))).toBe("network");
    });

    it("lets go of refusals that never finish", async () => {
      const { assets, fetchAsset } = harness(() => opened(404, "{"), () => opened(404, "{"));
      const refused = [assets.open(locator), assets.open(locator)].map(code);
      const third = assets.open(locator);
      await vi.advanceTimersByTimeAsync(35_000);
      expect(await assetBytes(await third)).toEqual(FILE);
      expect(await Promise.all(refused)).toEqual(["network", "network"]);
      expect(fetchAsset).toHaveBeenCalledTimes(3);
    });

    it.each([
      ["waits to resume", 200, 1],
      ["is resuming", 400, 2],
    ])("asks nothing more once cancelled while it %s", async (_name, after, calls) => {
      const { assets, fetchAsset } = harness({ cutAt: 300 }, never);
      const reader = (await assets.open(locator)).stream.getReader();
      await reader.read();
      void reader.read();
      await vi.advanceTimersByTimeAsync(after);
      expect(fetchAsset).toHaveBeenCalledTimes(calls);
      await reader.cancel();
      expect(calls === 1 || fetchAsset.mock.calls[1][1].aborted).toBe(true);
      await vi.runAllTimersAsync();
      expect(fetchAsset).toHaveBeenCalledTimes(calls);
    });
  });

  it("does not start a queued read after sign-out", async () => {
    const { assets, session, sent } = harness();
    await assets.open(locator);
    await assets.open(locator);
    const queued = assets.open(locator);
    session.abort();
    await expect(queued).rejects.toThrow();
    expect(sent).toHaveLength(2);
  });

  it("lets go of an answer whose caller left before it was handed over", async () => {
    const cancelled = vi.fn();
    const held = () => new Response(new ReadableStream({ cancel: cancelled }, { highWaterMark: 0 }), { headers: { "Content-Length": "1000", ETag: '"v1"' } });
    const { assets } = harness(held, held);
    const leaving = [0, 1].map(async () => {
      const caller = new AbortController();
      const opening = assets.open(locator, { signal: caller.signal });
      await Promise.resolve();
      caller.abort();
      return opening;
    });
    const next = assets.open(locator).then(assetBytes);
    expect((await Promise.allSettled(leaving)).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect(cancelled).toHaveBeenCalledTimes(2);
    expect(await next).toEqual(FILE);
  });

  it("answers one signal for the session and the caller, whatever its requests do", async () => {
    const { assets, session } = harness({ cutAt: 300 });
    const caller = new AbortController();
    const [bare, asked] = [await assets.open(locator), await assets.open(locator, { signal: caller.signal })];
    await settle(assetBytes(bare));
    expect([bare.signal.aborted, asked.signal.aborted]).toEqual([false, false]);
    caller.abort();
    expect([bare.signal.aborted, asked.signal.aborted]).toEqual([false, true]);
    session.abort();
    expect(bare.signal.aborted).toBe(true);
  });
});
