// @vitest-environment jsdom
import { expect, it, vi, beforeEach, afterEach } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { writeCached, wipeCache } = await import("../src/core/localCache.js");
const { reviewDiffAddress, reviewCommitsAddress } = await import("../src/core/taskReviewReads.js");
const { timelineHtml } = await import("../src/core/trackerTaskRender.js");
const { createReviewConversation } = await import("../src/core/taskReviewConversation.js");

const scope = { deviceId: "dev", projectId: "p", taskId: "t" };
const directory = { id: "src", status: "git" };
const snapshot = { id: "r1", number: 1, directories: [directory], created_at: "2026-10-23T11:00:00Z" };
const review = { mode: "pull_request", snapshots: [snapshot] };
const anchor = { snapshot_id: "r1", directory_id: "src", side: "new", path: "a.js", line: 10 };
const row = { key: "comment", type: "comment", actor: { kind: "user" }, body: "Look here", anchor };
const patch = "diff --git a/a.js b/a.js\n@@ -8 +9,2 @@\n-old\n+first\n+second\n";
const address = reviewDiffAddress({ ...scope, snapshot, directory }, {}, anchor.path);
const support = { diff: true, commits: true, commit: true };
let conversation;
let host;
let intersect;
beforeEach(async () => {
  await wipeCache();
  host = document.createElement("div");
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback) { intersect = () => callback([...host.querySelectorAll("[data-review-anchor]")].map(target => ({ target, isIntersecting: true }))); }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => { conversation?.dispose(); vi.unstubAllGlobals(); });

function render(rows, callRpc) {
  function paint() {
    const data = conversation.read(review, rows, support);
    host.innerHTML = timelineHtml(rows, { ...scope, review, reviewSupport: support, reviewSnapshots: [snapshot], conversation: data });
  }
  conversation = createReviewConversation({ ...scope, host, onChange: paint, callRpc });
  paint();
}

it("loads a snippet only when near, using the saved patch, side and revision", async () => {
  await writeCached(address, { patch, content_key: "v1" });
  const rpc = vi.fn();
  render([row], rpc);
  await Promise.resolve();
  expect(host.querySelector(".review-snippet")).toBeNull();
  intersect();
  await vi.waitFor(() => expect(host.querySelector(".review-snippet")).not.toBeNull());
  expect([...host.querySelectorAll(".review-snippet .code")].map(td => td.textContent)).toEqual(["old", "first", "second"]);
  expect(rpc).not.toHaveBeenCalled();
});

it("requests an uncached commit snippet once through the existing diff reader", async () => {
  const rpc = vi.fn(async () => ({ patch, files: [{ path: "a.js", content_key: "v" }] }));
  render([{ ...row, anchor: { ...anchor, commit: "abc" } }], rpc);
  await Promise.resolve();
  expect(rpc).not.toHaveBeenCalled();
  intersect();
  await vi.waitFor(() => expect(host.querySelector(".review-snippet")?.textContent).toContain("second"));
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(rpc).toHaveBeenCalledWith("tasks.review.diff", expect.objectContaining({ mode: "commit", commit: "abc", paths: ["a.js"] }));
});

it("subscribes to cached commit lists and escapes the subject", async () => {
  render([row], vi.fn());
  await writeCached(reviewCommitsAddress({ ...scope, snapshot, directory }), { commits: [{ oid: "f".repeat(40), subject: "<mark>Fix</mark>", time: 1699000000 }] });
  await vi.waitFor(() => expect(host.textContent).toContain("<mark>Fix</mark>"));
  expect(host.querySelector("mark")).toBeNull();
  expect(host.textContent).toContain("fffffff");
});

it("keeps a pending excerpt across an unrelated timeline repaint and handles duplicate anchors once", async () => {
  const source = Promise.withResolvers();
  const rpc = vi.fn(() => source.promise);
  const rows = [row, { ...row, key: "other", anchor: { ...anchor, side: "old", line: 8 } }];
  render(rows, rpc);
  await Promise.resolve();
  intersect();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  rows[0] = structuredClone(row);
  conversation.read(review, rows, support);
  source.resolve({ patch, files: [{ path: "a.js", content_key: "v" }] });
  await vi.waitFor(() => expect(host.querySelectorAll(".review-snippet")).toHaveLength(2));
  expect(host.querySelector("#comment-other .review-snippet").textContent).not.toContain("second");
});

it("uses a patch that arrives after an unsuccessful first read", async () => {
  const rpc = vi.fn().mockRejectedValue(new Error("Source unavailable"));
  render([row], rpc);
  await Promise.resolve();
  intersect();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  expect(host.querySelector(".review-snippet")).toBeNull();
  await writeCached(address, { patch, content_key: "v1" });
  intersect();
  await vi.waitFor(() => expect(host.querySelector(".review-snippet")?.textContent).toContain("second"));
  expect(rpc).toHaveBeenCalledTimes(1);
});
