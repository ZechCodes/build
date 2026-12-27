// Retry, Edit and Dismiss on a message the bridge never confirmed (#211).
// Each works on the cached row, so each has to survive a reload, a second
// press and an acknowledgement that turns up late.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const address = { entityId: "run-3", agentId: "ag-1", conversationId: "ag-1" };
const threadAddress = { deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" };
const scope = { deviceId: "dev-1", address: (parts) => ({ deviceId: "dev-1", ...parts }) };
const attachment = { path: "photo.png", name: "photo.png", size: 12, mime: "image/png" };
const message = { body: "lost words", attachments: [attachment] };
const STALE = "2026-01-01T00:00:00.000Z";
const reply = { type: "message", data: { sequence: 4, role: "agent", body: "reply" } };

let cache, conversationCache, createChatRepository, mergeThreadItems, threadSend, repositories;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  conversationCache = await import("../src/core/conversationCache.js");
  ({ createChatRepository } = await import("../src/core/chatRepository.js"));
  ({ mergeThreadItems } = await import("../src/core/thread.js"));
  threadSend = await import("../src/core/threadSend.js");
  repositories = [];
});

afterEach(() => {
  repositories.forEach((repository) => repository.dispose());
  delete navigator.locks;
});

/** Keep the first write made under an operation's lock waiting on `gate`, as
 *  another tab holding that lock would. Every later request goes through. */
function holdFirstWrite(operationId, gate) {
  let held = false;
  const request = vi.fn(async (key, write) => {
    if (!held && key.includes(JSON.stringify(operationId))) {
      held = true;
      await gate;
    }
    return write();
  });
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request } });
  return request;
}

const items = async () => (await cache.readCached(threadAddress)).value.items;
const rowOf = async (operationId) => (await items()).find(({ data }) => data.operation_id === operationId)?.data;

async function seed(operationId, status, { sent = message, resume = false } = {}) {
  await conversationCache.writeProvisionalMessage(threadAddress, operationId, sent, { address, message: sent, attempted: true });
  await conversationCache.acknowledgeProvisionalMessage(threadAddress, operationId, null, status, { retryable: true, resume });
  const held = (await cache.readCached(threadAddress)).value;
  held.items.find(({ data }) => data.operation_id === operationId).data.created_at = STALE;
  await cache.writeCached(threadAddress, held);
}

function open(call = vi.fn(), capabilities = ["threads.postOperations"]) {
  const repository = createChatRepository({ scope, call });
  repositories.push(repository);
  repository.configureCapabilities({ api_version: "3.24.0", capabilities });
  return { repository, call, controller: repository.controller(address) };
}

const unknownOperation = () => Object.assign(new Error("unknown operation_id"), { error_code: "not_found" });
const lostReply = () => Object.assign(new Error("lost reply"), { uncertain: true, timedOut: true });
const postsIn = (call) => call.mock.calls.filter(([method]) => method === "thread.post").map(([, params]) => params);
/** A bridge that never saw the operation and takes the post when `answer` does. */
const bridge = (answer) => vi.fn(async (method, params) => {
  if (method === "thread.operation") throw unknownOperation();
  return answer(params);
});
const accepts = (params) => ({ ...params, posted_sequence: 9, operation_status: "queued" });
/** The composer's own send: the row is written, then the post is queued. */
function submit(controller, body) {
  const submission = controller.captureSubmission({ body });
  const staged = threadSend.stageSubmission(threadAddress, submission);
  const settle = (receipt) => threadSend.settleProvisional(threadAddress, submission, receipt);
  return { operationId: submission.operationId, sent: threadSend.postSubmission(controller, submission, settle, staged) };
}

describe("Retry", () => {
  it("keeps the quote through a queued edit and a same-ID retry", async () => {
    const quote = { message_id: "earlier", author: "Agent", excerpt: "Original text", sequence: 1 };
    const { controller, call } = open(bridge(accepts), ["threads.postOperations", "thread.replies"]);
    controller.writeDraft({ body: "first text", reply: quote });
    const submission = controller.captureSubmission({ body: "first text" });
    const staged = threadSend.stageSubmission(threadAddress, submission);
    await staged.persisted;
    const { applied } = await conversationCache.editPendingPost(threadAddress, submission.operationId, "edited in queue");
    expect(applied).toBe(true);
    expect(await rowOf(submission.operationId)).toMatchObject({ body: "edited in queue", reply_to: quote });

    const claimed = await staged.claim();
    await conversationCache.acknowledgeProvisionalMessage(threadAddress, submission.operationId, null, "uncertain", { retryable: true });
    await controller.retryCachedPost(claimed.operationId);
    expect(postsIn(call)).toEqual([expect.objectContaining({
      operation_id: submission.operationId, body: "edited in queue", reply_to: quote.message_id,
    })]);
  });

  it.each(["uncertain", "failed"])("makes an %s row a fresh send at the end before the wire answers", async (status) => {
    await seed("lost", status);
    await seed("other", "uncertain");
    const answer = Promise.withResolvers();
    const { controller, call } = open(bridge(async (params) => { await answer.promise; return accepts(params); }));

    const retried = controller.retryCachedPost("lost");
    await vi.waitFor(async () => expect(await rowOf("lost")).toMatchObject({ delivery_status: "sending" }));
    const rows = await items();
    expect(rows.map(({ data }) => data.operation_id)).toEqual(["other", "lost"]);
    expect(Date.parse(rows[1].data.created_at)).toBeGreaterThan(Date.now() - 60_000);
    expect(rows[1].data).toMatchObject({ body: message.body, attachments: [attachment] });

    answer.resolve();
    await retried;
    expect(postsIn(call)).toMatchObject([{ operation_id: "lost", body: message.body, attachments: [attachment] }]);
    expect((await items()).filter(({ data }) => data.operation_id === "lost")).toMatchObject([
      { data: { sequence: 9, delivery_status: "queued" } },
    ]);
  });

  it("ignores repeat presses while a retry is running, even when it fails", async () => {
    await seed("lost", "uncertain");
    const answer = Promise.withResolvers();
    const { controller, call } = open(bridge(async () => { await answer.promise; throw lostReply(); }));

    const presses = [controller.retryCachedPost("lost"), controller.retryCachedPost("lost")];
    await vi.waitFor(() => expect(postsIn(call)).toHaveLength(1));
    presses.push(controller.retryCachedPost("lost"));
    answer.resolve();
    await Promise.all(presses);

    expect(postsIn(call)).toHaveLength(1);
    expect(await items()).toMatchObject([{ data: { operation_id: "lost", delivery_status: "uncertain", local_post: { retryable: true } } }]);
    await controller.retryCachedPost("lost");
    expect(postsIn(call).map((post) => post.operation_id)).toEqual(["lost", "lost"]);
  });

  it("shows one message when the original send is acknowledged during Retry", async () => {
    await seed("lost", "uncertain");
    const lookup = Promise.withResolvers();
    const call = vi.fn(async (_method, params) => { await lookup.promise; return { ...params, posted_sequence: 3, status: "queued" }; });
    const { controller } = open(call);

    const retried = controller.retryCachedPost("lost");
    await vi.waitFor(() => expect(call).toHaveBeenCalled());
    const canonical = { type: "message", data: { sequence: 3, role: "user", body: message.body, operation_id: "lost", delivery_status: "sent" } };
    await cache.mergeCachedAtomically(threadAddress, (held) => ({ ...held, items: mergeThreadItems(held.items, [canonical, reply]) }));
    lookup.resolve();
    await retried;

    expect(postsIn(call)).toEqual([]);
    expect(await items()).toEqual([canonical, reply]);
  });

  it("goes ahead of a message sent while its cache write is still landing", async () => {
    await seed("lost", "uncertain");
    const write = Promise.withResolvers();
    const locks = holdFirstWrite("lost", write.promise);
    let sequence = 8;
    const { controller, call } = open(bridge((params) => ({ ...accepts(params), posted_sequence: ++sequence })));

    const retried = controller.retryCachedPost("lost");
    const next = submit(controller, "sent after");
    await vi.waitFor(async () => expect(await rowOf(next.operationId)).toMatchObject({ body: "sent after" }));
    expect(locks).toHaveBeenCalled();
    write.resolve();
    await Promise.all([retried, next.sent]);

    expect(postsIn(call).map((post) => post.operation_id)).toEqual(["lost", next.operationId]);
    expect((await items()).map(({ data }) => [data.operation_id, data.sequence])).toEqual([["lost", 9], [next.operationId, 10]]);
  });

  it("lets the next message go when its cache write fails", async () => {
    await seed("lost", "uncertain");
    const write = Promise.withResolvers();
    const locks = holdFirstWrite("lost", write.promise);
    const { controller, call } = open(bridge(accepts));

    const retried = controller.retryCachedPost("lost");
    const refused = expect(retried).rejects.toThrow("disk full");
    const next = submit(controller, "sent after");
    await vi.waitFor(() => expect(locks).toHaveBeenCalled());
    write.reject(new Error("disk full"));
    await refused;
    await next.sent;

    expect(postsIn(call).map((post) => post.operation_id)).toEqual([next.operationId]);
    expect(await rowOf("lost")).toMatchObject({ body: message.body, delivery_status: "uncertain", local_post: { retryable: true } });
  });

  it("resumes after a reload that interrupted it, under the same operation", async () => {
    await seed("lost", "uncertain");
    expect(await conversationCache.restartUndeliveredPost(threadAddress, "lost")).toBe("uncertain");
    const { repository, call } = open(bridge(accepts));
    await repository.resolveUncertainPosts();
    expect(postsIn(call).map((post) => post.operation_id)).toEqual(["lost"]);
    expect(await items()).toMatchObject([{ data: { sequence: 9 } }]);
  });

  it("still resends a known failure to a bridge without an operation ledger", async () => {
    await seed("lost", "failed");
    const { controller, call } = open(vi.fn(async (_method, params) => accepts(params)), []);
    await controller.retryCachedPost("lost");
    expect(postsIn(call)).toHaveLength(1);
    expect(await rowOf("lost")).toMatchObject({ sequence: 9 });
  });
});

describe("Dismiss", () => {
  it.each(["uncertain", "failed"])("removes an %s message for good and never resends it", async (status) => {
    await seed("lost", status, { resume: true });
    const { controller } = open(bridge(accepts), []);
    await expect(controller.resolveFailedPost({ operationId: "lost", edit: false })).resolves.toBe(true);
    expect(await items()).toEqual([]);
    expect(controller.readDraft().body).toBe("");

    const reopened = open(bridge(accepts));
    await reopened.repository.resolveUncertainPosts();
    expect(postsIn(reopened.call)).toEqual([]);
    expect(await items()).toEqual([]);
  });

  it("leaves a late delivery as confirmed history", async () => {
    await seed("lost", "uncertain");
    const { controller } = open();
    await controller.resolveFailedPost({ operationId: "lost", edit: false });
    await conversationCache.acknowledgeProvisionalMessage(threadAddress, "lost", null, "uncertain");
    expect(await items()).toEqual([]);

    const canonical = { type: "message", data: { sequence: 3, role: "user", body: message.body, operation_id: "lost", delivery_status: "sent" } };
    await cache.mergeCachedAtomically(threadAddress, (held) => ({ ...held, items: mergeThreadItems(held.items, [canonical]) }));
    await expect(controller.resolveFailedPost({ operationId: "lost", edit: false })).resolves.toBe(false);
    expect(await items()).toEqual([canonical]);
  });

  it("keeps a message that was acknowledged before the press landed", async () => {
    await seed("lost", "uncertain");
    await conversationCache.acknowledgeProvisionalMessage(threadAddress, "lost", 5, "queued");
    const { controller } = open();
    await expect(controller.resolveFailedPost({ operationId: "lost", edit: false })).resolves.toBe(false);
    expect(await rowOf("lost")).toMatchObject({ sequence: 5 });
  });
});

describe("Edit", () => {
  it("saves a failed message's quote with the edited draft and reuses it on send", async () => {
    const quote = { message_id: "earlier", author: "Agent", excerpt: "Original text", sequence: 1 };
    await seed("lost", "uncertain", { sent: { ...message, reply_to: quote } });
    const first = open(bridge(accepts), ["threads.postOperations", "thread.replies"]);
    await expect(first.controller.resolveFailedPost({ operationId: "lost", edit: true })).resolves.toBe(true);

    const reopened = open(bridge(accepts), ["threads.postOperations", "thread.replies"]);
    await vi.waitFor(() => expect(reopened.controller.readDraft()).toMatchObject({ body: message.body, reply: quote }));
    reopened.controller.writeDraft({ body: "edited reply" });
    await submit(reopened.controller, "edited reply").sent;
    expect(postsIn(reopened.call)).toEqual([expect.objectContaining({ body: "edited reply", reply_to: "earlier" })]);
  });

  it("moves an uncertain message and its attachment into the saved draft", async () => {
    await seed("lost", "uncertain");
    const { controller, call } = open();
    await expect(controller.resolveFailedPost({ operationId: "lost", edit: true })).resolves.toBe(true);
    expect(await items()).toEqual([]);
    expect(call).not.toHaveBeenCalled();

    const reopened = open();
    await vi.waitFor(() => expect(reopened.controller.readDraft()).toMatchObject({
      body: message.body, attachments: [{ descriptor: attachment, status: "ready" }],
    }));
  });

  it.each([
    ["typed text", { body: "newer draft" }],
    ["an attachment alone", { body: "", attachments: [{ descriptor: { ...attachment, path: "other.png", name: "other.png" }, status: "ready" }] }],
  ])("keeps both the message and a draft holding %s", async (_name, draft) => {
    await seed("lost", "uncertain");
    const { controller } = open();
    controller.writeDraft(draft);
    const before = controller.readDraft();
    await expect(controller.resolveFailedPost({ operationId: "lost", edit: true })).rejects.toThrow("Send or clear the current draft");
    expect(controller.readDraft()).toEqual(before);
    expect(await rowOf("lost")).toMatchObject({ body: message.body, delivery_status: "uncertain" });
  });

  it("keeps the row when the draft holding its words could not be saved", async () => {
    await seed("lost", "uncertain");
    const { controller } = open();
    const save = vi.spyOn(controller, "writeDraft").mockImplementation(() => {});
    await expect(controller.resolveFailedPost({ operationId: "lost", edit: true })).rejects.toThrow("Could not save");
    expect(await rowOf("lost")).toMatchObject({ body: message.body, delivery_status: "uncertain" });

    save.mockRestore();
    await expect(controller.resolveFailedPost({ operationId: "lost", edit: true })).resolves.toBe(true);
    expect(controller.readDraft().body).toBe(message.body);
    expect(await rowOf("lost")).toBeUndefined();
  });

  it("is not blocked by the page the reader is only looking at", async () => {
    await seed("lost", "uncertain");
    const { controller } = open(vi.fn(), ["threads.postOperations", "messages.context"]);
const page = { version: 1, items: [{ kind: "file", path: "README.md" }] };
    const offered = controller.bindDraftContext({ snapshot: () => page, removeMany: vi.fn(), subscribe: () => () => {} });
    expect(offered.snapshot()).toEqual(page);
    await expect(controller.resolveFailedPost({ operationId: "lost", edit: true })).resolves.toBe(true);
    expect(controller.readDraft().body).toBe(message.body);
  });
});

describe("Copy to draft, for a recording the agent may already have", () => {
  const recording = { path: "voice.webm", name: "voice-message-2026-12-22-10-00-00.webm", size: 5, mime: "audio/webm" };
  const row = (over = {}) => ({ type: "message", data: {
    sequence: 7, role: "user", body: "Look at this", attachments: [attachment, recording], operation_id: "heard-maybe",
    delivery_status: "uncertain", ...over,
  } });
  const hold = (item) => cache.writeCached(threadAddress, { items: [item, reply] });
  const copy = (controller) => controller.resolveFailedPost({ operationId: "heard-maybe", sequence: 7, edit: true });

  it("puts the message in the draft, keeps the row and sends nothing", async () => {
    await hold(row());
    const { controller, call } = open();
    await expect(copy(controller)).resolves.toBe(true);
    expect(controller.readDraft()).toMatchObject({
      body: "Look at this", attachments: [{ descriptor: attachment, status: "ready" }, { descriptor: recording, status: "ready" }],
    });
    expect(await items()).toEqual([row(), reply]);
    expect(call).not.toHaveBeenCalled();
  });

  it("copies once however often it is pressed, from any view", async () => {
    await hold(row());
    const { controller, call } = open();
    const other = open();
    await copy(controller);
    await expect(copy(controller)).resolves.toBe(true);
    await vi.waitFor(() => expect(other.controller.readDraft().body).toBe("Look at this"));
    await expect(copy(other.controller)).resolves.toBe(true);
    for (const view of [controller, other.controller]) {
      expect(view.readDraft().body).toBe("Look at this");
      expect(view.readDraft().attachments.map(({ descriptor }) => descriptor)).toEqual([attachment, recording]);
    }
    expect(await items()).toEqual([row(), reply]);
    expect(call).not.toHaveBeenCalled();
    expect(other.call).not.toHaveBeenCalled();
  });

  it("can copy again after the draft is cleared", async () => {
    await hold(row());
    const { controller, call } = open();
    await copy(controller);
    controller.writeDraft({ body: "", attachments: [] });
    await expect(copy(controller)).resolves.toBe(true);
    expect(controller.readDraft().body).toBe("Look at this");
    expect(controller.readDraft().attachments.map(({ descriptor }) => descriptor)).toEqual([attachment, recording]);
    expect(call).not.toHaveBeenCalled();
  });

  it("leaves a draft the reader already has as it is", async () => {
    await hold(row());
    const { controller, call } = open();
    controller.writeDraft({ body: "newer draft" });
    const before = controller.readDraft();
    await expect(copy(controller)).rejects.toThrow("Send or clear the current draft");
    expect(controller.readDraft()).toEqual(before);
    expect(await items()).toEqual([row(), reply]);
    expect(call).not.toHaveBeenCalled();
  });

  it.each([
    ["a confirmed recording", { delivery_status: "seen" }],
    ["an unconfirmed message without one", { attachments: [attachment] }],
    ["an unconfirmed upload named like one", { attachments: [{ ...recording, name: "voice-message-notes.mp3", mime: "audio/mpeg" }] }],
  ])("does nothing for %s", async (_name, over) => {
    await hold(row(over));
    const { controller } = open();
    await expect(copy(controller)).resolves.toBe(false);
    expect(controller.readDraft().body).toBe("");
  });

  it("never dismisses the row", async () => {
    await hold(row());
    const { controller, call } = open(vi.fn(), ["threads.postOperations", "threads.dismissFailed"]);
    await expect(controller.resolveFailedPost({ sequence: 7, edit: false })).resolves.toBe(false);
    expect(call).not.toHaveBeenCalled();
    expect(await items()).toEqual([row(), reply]);
  });
});
