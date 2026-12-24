// Reviews against the greeting a real bridge sends: it lists no durable
// acceptance for tasks.comment, so they go as ordinary comments.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { createTaskReviewBatch, readTaskReviewDraft, submitVoiceReviewBatch } from "../src/core/taskReviewBatch.js";
import { uiAddress } from "../src/core/localUiState.js";
import { readUiRecord, writeUiRecord } from "../src/core/localUiStore.js";
import { ANSWER_TIMEOUT_MS } from "../src/core/sessionRpc.js";
import { lostReply, neverSent, realGreeting, refusal, reviewBridge, reviewWrites } from "./taskReviewBridgeFixture.js";

const anchor = { snapshot_id: "snapshot", directory_id: "dir:one", path: "src/a.js", side: "new", line: 3 };
// The UI store keeps its database open, so every test reviews its own task.
let taskId = "";
let scope;
let address;
let tests = 0;
const OLD_REFUSAL = "This bridge does not support durable acceptance for this action";
const saved = async () => (await readUiRecord(address))?.value;
const mounted = [];

function mount(bridge, writes, options = {}) {
  const model = createTaskReviewBatch({ ...scope, callRpc: bridge.callRpc, writeOperations: writes?.service, ...options });
  mounted.push(model);
  return model;
}
async function reviewPage({ connected = true, ...faults } = {}) {
  const bridge = reviewBridge(faults);
  const writes = reviewWrites();
  if (connected) await writes.connect();
  const model = mount(bridge, writes);
  await model.ready;
  return { bridge, writes, model };
}
/** A review as an earlier app version saved it. */
async function saveStuckReview(fields = {}) {
  const operation = (operationId, params, after) => ({ operationId, method: "tasks.comment", params, after,
    owner: { kind: "review-batch", taskId, projectId: "P", snapshotId: "snapshot" }, draft: { body: params.body } });
  const drafts = [{ id: "draft", body: "Fix this line", anchor }];
  const submission = { id: "stuck", drafts, priorAnchors: [], summary: "Please fix", verdict: "request_changes", acknowledged: [],
    operations: [operation("old-1", { task_id: taskId, body: "Fix this line", anchor }, []),
      operation("old-2", { task_id: taskId, body: "Please fix", opinion: { snapshot_id: "snapshot", verdict: "request_changes" } }, ["old-1"])], ...fields };
  await writeUiRecord(address, { drafts, summary: "Please fix", submission });
  return submission;
}
/** Run `act` as the browser saves the first record that satisfies `when`. */
function onSave(when, act) {
  const put = IDBObjectStore.prototype.put;
  let done = false;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (record, key) {
    if (!done && when(record.value?.submission)) { done = true; act(); }
    return put.call(this, record, key);
  });
}
const accepted = (count) => (submission) => submission?.acknowledged.length === count && !submission.send?.attempt;
const storageFull = () => { throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); };
const settle = async () => { for (let n = 0; n < 40; n++) await new Promise((resolve) => setTimeout(resolve, 0)); };

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory(); globalThis.IDBKeyRange = IDBKeyRange;
  taskId = `task-${++tests}`;
  scope = { deviceId: "D", projectId: "P", taskId, taskNumber: 970, snapshot: { id: "snapshot", number: 2 } };
  address = uiAddress({ deviceId: "D", entityId: "P", kind: "draft", view: "task-review-batch", sub: JSON.stringify([taskId, "snapshot"]) });
});
afterEach(() => { for (const model of mounted.splice(0)) model.dispose(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("uses the bridge's own list of durable methods, without task comments", () => {
  const source = readFileSync("../bridge/src/api/writes.rs", "utf8");
  const [, list] = source.match(/ACK_CONFIRM_METHODS: &\[&str\] = &\[([^\]]*)\]/);
  expect(realGreeting().ack_confirm_methods).toEqual([...list.matchAll(/"([^"]+)"/g)].map(([, method]) => method));
  expect(realGreeting().ack_confirm_methods).not.toContain("tasks.comment");
});

describe("submitting a review to a real bridge", () => {
  it.each(["approve", "request_changes", "reject"])("records %s with its pending comments", async (verdict) => {
    const { bridge, model } = await reviewPage();
    await model.add({ body: "Fix this line", anchor });
    await model.summary("Overall note");
    await model.submit(verdict);
    expect(bridge.comments()).toEqual([
      expect.objectContaining({ body: "Fix this line", anchor }),
      expect.objectContaining({ body: expect.stringContaining("Overall note"), opinion: { snapshot_id: "snapshot", verdict } }),
    ]);
    expect(model.read()).toMatchObject({ drafts: [], summary: "", submission: null, error: "" });
  });

  it("records a verdict on its own, and pending comments without one", async () => {
    const { bridge, model } = await reviewPage();
    await model.submit("approve");
    await model.add({ body: "A thought", anchor });
    await model.submit();
    expect(bridge.sent()).toEqual([
      { task_id: taskId, body: "Approved.", opinion: { snapshot_id: "snapshot", verdict: "approve" } },
      { task_id: taskId, body: "A thought", anchor },
    ]);
  });

  it("sends once when submitted twice at once", async () => {
    const { bridge, model } = await reviewPage();
    await Promise.all([model.submit("approve"), model.submit("approve")]);
    expect(bridge.comments()).toHaveLength(1);
  });

  it("sends a second identical verdict even though the first reads the same", async () => {
    const { bridge, model } = await reviewPage();
    await model.submit("approve");
    await model.submit("approve");
    expect(bridge.comments()).toHaveLength(2);
  });

  it("keeps the drafts until the bridge has accepted every comment", async () => {
    const during = [];
    const { model } = await reviewPage({ faults: [null, { before: async () => during.push(await saved()) }] });
    await model.add({ body: "Fix this line", anchor });
    await model.submit("request_changes");
    expect(during[0].drafts).toHaveLength(1);
    expect(during[0].submission.acknowledged).toHaveLength(1);
  });
});

describe("a review that cannot finish", () => {
  it("says a refused review was not sent, then sends it on retry", async () => {
    const { bridge, model } = await reviewPage({ faults: [{ error: neverSent() }] });
    await model.add({ body: "Fix this line", anchor });
    await expect(model.submit("request_changes")).rejects.toThrow("This device could not be reached.");
    expect(model.read()).toMatchObject({ canRetry: true, canEdit: true, submission: { status: "failed" } });
    expect(model.read().drafts).toHaveLength(1);
    await model.retry();
    expect(bridge.comments()).toHaveLength(2);
    expect(model.read().submission).toBeNull();
  });

  it("reports the bridge's refusal and returns the comments that were not sent", async () => {
    const { bridge, model } = await reviewPage({ faults: [null, { error: refusal("task_terminal", "This task is finished.") }] });
    await model.add({ body: "First", anchor });
    await model.add({ body: "Second", anchor: { ...anchor, line: 9 } });
    await model.summary("Summary");
    await expect(model.submit("approve")).rejects.toMatchObject({ message: "This task is finished.", code: "task_terminal" });
    expect(model.read().failure).toMatchObject({ code: "task_terminal" });
    await model.recover();
    expect(model.read()).toMatchObject({ submission: null, summary: "Summary", drafts: [{ body: "Second" }] });
    expect(bridge.comments()).toHaveLength(1);
  });

  it("goes on from where it stopped", async () => {
    const { bridge, model } = await reviewPage({ faults: [null, { error: neverSent() }] });
    await model.add({ body: "First", anchor });
    await model.add({ body: "Second", anchor: { ...anchor, line: 9 } });
    await expect(model.submit("approve")).rejects.toThrow();
    await model.retry();
    expect(bridge.comments().map(({ body }) => body)).toEqual(["First", "Second", expect.stringContaining("#L3")]);
  });

  it("sends nothing when a failed review is reopened, until Retry", async () => {
    const { bridge, writes, model } = await reviewPage({ faults: [null, { error: neverSent() }] });
    await model.add({ body: "First", anchor });
    await expect(model.submit("approve")).rejects.toThrow();
    model.dispose();
    const reopened = mount(bridge, writes);
    await reopened.ready;
    await settle();
    expect(bridge.sent()).toHaveLength(2);
    expect(reopened.read()).toMatchObject({ canRetry: true, submission: { status: "failed" } });
    await reopened.retry();
    expect(bridge.comments()).toHaveLength(2);
    expect(reopened.read().submission).toBeNull();
  });

  it("sends nothing while the task's earlier comments cannot be read", async () => {
    const { bridge, model } = await reviewPage();
    bridge.readable = false;
    await expect(model.submit("approve")).rejects.toThrow("This device could not be reached.");
    expect(bridge.sent()).toEqual([]);
    bridge.readable = true;
    await model.retry();
    expect(bridge.comments()).toHaveLength(1);
  });
});

describe("a lost reply", () => {
  it.each([0, 1, 2])("finds the stored comment %i and never sends it twice", async (lost) => {
    const faults = [null, null, null];
    faults[lost] = { error: lostReply(), stores: true };
    const { bridge, model } = await reviewPage({ faults });
    await model.add({ body: "Same words", anchor });
    await model.add({ body: "Same words", anchor });
    await model.submit("approve");
    expect(bridge.comments()).toHaveLength(3);
    expect(bridge.sent()).toHaveLength(3);
    expect(model.read().submission).toBeNull();
  });

  it("does not take an earlier identical comment for the lost one", async () => {
    const earlier = { type: "comment", id: "tc-earlier", author: { kind: "user" }, body: "Approved.", opinion: { snapshot_id: "snapshot", verdict: "approve" } };
    const { model } = await reviewPage({ timeline: [earlier], faults: [{ error: lostReply() }] });
    await expect(model.submit("approve")).rejects.toMatchObject({ unknown: true });
    expect(model.read()).toMatchObject({ unknown: true, canRetry: true, canEdit: false });
  });

  it("does not take this review's own identical comment for the lost one", async () => {
    const { bridge, model } = await reviewPage({ faults: [null, { error: lostReply() }] });
    await model.add({ body: "Same words", anchor });
    await model.add({ body: "Same words", anchor });
    await expect(model.submit("approve")).rejects.toMatchObject({ unknown: true });
    expect(model.read()).toMatchObject({ unknown: true, canEdit: false });
    expect(bridge.comments()).toHaveLength(1);
  });

  it("checks the task when the browser could not record an accepted comment", async () => {
    const { bridge, model } = await reviewPage();
    await model.add({ body: "Fix this line", anchor });
    onSave(accepted(1), storageFull);
    await expect(model.submit("approve")).rejects.toMatchObject({ unknown: true });
    expect(model.read()).toMatchObject({ unknown: true, canRetry: true, canEdit: false });
    await model.retry();
    expect(bridge.sent()).toHaveLength(2);
    expect(model.read().submission).toBeNull();
  });

  it("keeps an unknown result unknown until the bridge can no longer be working on it", async () => {
    let now = 1_000_000;
    const bridge = reviewBridge({ faults: [{ error: lostReply() }] });
    const writes = reviewWrites(); await writes.connect();
    const model = mount(bridge, writes, { now: () => now });
    await model.ready;
    await expect(model.submit("approve")).rejects.toMatchObject({ unknown: true });
    await expect(model.recover()).rejects.toThrow("still being checked");
    now += ANSWER_TIMEOUT_MS - 1;
    await expect(model.retry()).rejects.toMatchObject({ unknown: true });
    expect(bridge.sent()).toHaveLength(1);
    now += 1;
    await model.retry();
    expect(bridge.comments()).toHaveLength(1);
    expect(model.read().submission).toBeNull();
  });

  it("accepts a comment that turns up on the task later", async () => {
    const { bridge, model } = await reviewPage({ faults: [{ error: lostReply() }] });
    await expect(model.submit("approve")).rejects.toMatchObject({ unknown: true });
    bridge.store(bridge.sent()[0]);
    await model.retry();
    expect(bridge.sent()).toHaveLength(1);
    expect(model.read().submission).toBeNull();
  });

  it("checks the task before trusting an internal refusal", async () => {
    const internal = () => refusal("internal", "Something went wrong.");
    const { bridge, model } = await reviewPage({ faults: [{ error: internal(), stores: true }, { error: internal() }] });
    await model.submit("approve");
    expect(bridge.comments()).toHaveLength(1);
    await expect(model.submit("request_changes")).rejects.toMatchObject({ message: "Something went wrong.", unknown: false });
    await model.retry();
    expect(bridge.comments()).toHaveLength(2);
  });

  it("looks for the comment when the page closed before the reply", async () => {
    let answer;
    const { bridge, model, writes } = await reviewPage({ faults: [{ before: () => new Promise((resolve) => { answer = resolve; }) }] });
    void model.submit("approve").catch(() => {});
    await vi.waitFor(() => expect(bridge.sent()).toHaveLength(1));
    const midway = await saved();
    model.dispose();
    answer();
    await vi.waitFor(async () => expect((await saved()).submission).toBeNull());
    // The same record, had the whole app closed there.
    await writeUiRecord(address, midway);
    const reopened = mount(bridge, writes);
    await reopened.ready;
    await vi.waitFor(() => expect(reopened.read().submission).toBeNull());
    expect(bridge.comments()).toHaveLength(1);
  });
});

describe("a review an earlier app version could not send", () => {
  it.each([true, false])("sends the refused review once on retry (connected: %s)", async (connected) => {
    await saveStuckReview({ enqueueError: OLD_REFUSAL });
    const { bridge, model, writes } = await reviewPage({ connected });
    await settle();
    expect(bridge.sent()).toEqual([]);
    expect(model.read()).toMatchObject({ canRetry: true, error: "Your review hasn't been sent.", submission: { status: "failed" } });
    await model.retry();
    if (!connected) await writes.connect();
    await vi.waitFor(() => expect(model.read().submission).toBeNull());
    expect(bridge.comments()).toEqual([
      expect.objectContaining({ body: "Fix this line", anchor }),
      expect.objectContaining({ body: "Please fix", opinion: { snapshot_id: "snapshot", verdict: "request_changes" } }),
    ]);
  });

  it("sends a review saved before the app connected and then declined", async () => {
    const writes = reviewWrites();
    const submission = await saveStuckReview();
    await writes.service.enqueueBatch(submission.operations);
    await writes.connect();
    expect(writes.service.readOperations()[0]).toMatchObject({ state: "failed", error: { code: "write_unsupported" } });
    const bridge = reviewBridge();
    const model = mount(bridge, writes);
    await model.ready;
    await settle();
    expect(bridge.sent()).toEqual([]);
    expect(model.read()).toMatchObject({ canRetry: true, canEdit: true });
    await model.retry();
    await model.retry();
    expect(bridge.comments()).toHaveLength(2);
    expect(model.read().submission).toBeNull();
  });
});

describe("a review submitted before the device connects", () => {
  it("sends once after the bridge greets", async () => {
    const { bridge, writes, model } = await reviewPage({ connected: false });
    await model.add({ body: "Fix this line", anchor });
    await model.submit("request_changes");
    expect(model.read()).toMatchObject({ error: "", submission: { status: "queued", waitsForDevice: true } });
    expect(bridge.sent()).toEqual([]);
    await writes.connect();
    await vi.waitFor(() => expect(model.read().submission).toBeNull());
    expect(bridge.comments()).toHaveLength(2);
  });

  it("sends when the review is next opened, if the page was closed at the time", async () => {
    const { bridge, writes, model } = await reviewPage({ connected: false });
    await model.submit("approve");
    model.dispose();
    await writes.connect();
    const onSent = vi.fn();
    const reopened = mount(bridge, writes, { onSent });
    await reopened.ready;
    await vi.waitFor(() => expect(reopened.read().submission).toBeNull());
    expect(bridge.comments()).toHaveLength(1);
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
  });

  it("sends once from two open tabs", async () => {
    let tail = Promise.resolve();
    vi.stubGlobal("navigator", { locks: { request: (_name, work) => { const run = tail.then(work); tail = run.catch(() => {}); return run; } } });
    const { bridge, writes, model } = await reviewPage({ connected: false });
    const other = mount(bridge, writes);
    await other.ready;
    await model.submit("approve");
    await vi.waitFor(() => expect(other.read().submission).not.toBeNull());
    await writes.connect();
    await vi.waitFor(() => { expect(model.read().submission).toBeNull(); expect(other.read().submission).toBeNull(); });
    await settle();
    expect(bridge.comments()).toHaveLength(1);
  });
});

describe("a voice verdict", () => {
  async function offer(faults) {
    const { bridge, writes, model } = await reviewPage({ faults });
    await model.add({ body: "Fix this line", anchor });
    const result = await submitVoiceReviewBatch(scope, await readTaskReviewDraft(scope),
      { summary: "Not yet", verdict: "request_changes", writeOperations: writes.service, callRpc: bridge.callRpc });
    return { bridge, writes, model, result };
  }

  it("records the review and says it was sent", async () => {
    const { bridge, result } = await offer();
    expect(result).toEqual({ status: "verdict_sent", revision: 2 });
    expect(bridge.comments()).toHaveLength(2);
    expect((await saved()).submission).toBeNull();
  });

  it("says a review that was not sent is saved, and the page can send it", async () => {
    const { bridge, model, result } = await offer([{ error: neverSent() }]);
    expect(result).toEqual({ error: "review_not_sent" });
    await vi.waitFor(() => expect(model.read().canRetry).toBe(true));
    await model.retry();
    expect(bridge.comments()).toHaveLength(2);
  });

  it("says the result is unknown when the reply was lost", async () => {
    const { result } = await offer([{ error: lostReply() }]);
    expect(result).toEqual({ status: "unknown" });
  });

  it("says the result is unknown when the browser could not record an accepted comment", async () => {
    onSave(accepted(1), storageFull);
    const { bridge, result } = await offer();
    expect(result).toEqual({ status: "unknown" });
    expect(bridge.comments()).toHaveLength(1);
  });

  it("says which part is missing when only some comments were sent", async () => {
    const { bridge, result } = await offer([null, { error: neverSent() }]);
    expect(result).toEqual({ error: "review_part_sent" });
    expect(bridge.comments()).toHaveLength(1);
  });

  it("does not say the verdict was sent when another tab took the review back", async () => {
    const tab = mount(reviewBridge(), reviewWrites());
    await tab.ready;
    let edited;
    onSave(accepted(1), () => { edited = tab.recover(); });
    const { bridge, result } = await offer();
    await edited;
    expect((await saved()).submission).toBeNull();
    expect(bridge.comments().filter(({ opinion }) => opinion)).toEqual([]);
    expect(result).toEqual({ status: "unknown" });
  });
});
