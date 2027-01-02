// The conversation's records, without a rail around them: what a seed reports,
// what a re-read replaces, and what a message sent from here puts on the
// record before the wire has carried it.

import { describe, it, expect, beforeEach, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const identity = {
  deviceId: "dev-1",
  entityId: "run-3",
  agentId: "ag-1",
  surfaceSessionGeneration: "gen-1",
};
const threadAddress = { deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" };
const item = (sequence) => ({ type: "message", data: { sequence, role: "agent", body: `m-${sequence}` } });
const savedWindow = { items: [item(4)], deliveredSequence: 4 };
const shells = (description) => ({ shells: [{ id: "sh-1", description, state: "running" }] });

let cache, surfaces, conversationCache;
let seededThread, seededSurfaces, standing, threadCache;

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((done) => setTimeout(done, 0));
};

const stubThreadCache = () => ({
  seeded: null,
  seeds: 0,
  resets: 0,
  seedWindow(window) {
    this.seeds += 1;
    this.seeded = window;
    return !!window;
  },
  reset() {
    this.resets += 1;
  },
});

const mountCache = () =>
  conversationCache.createConversationCache({
    addressOf: () => standing,
    threadCache,
    onThreadSeeded: (agentId) => {
      seededThread = agentId;
    },
    onSurfacesSeeded: (seen) => {
      seededSurfaces = seen;
    },
  });

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  surfaces = await import("../src/core/surfacesCache.js");
  conversationCache = await import("../src/core/conversationCache.js");
  seededThread = null;
  seededSurfaces = null;
  standing = identity;
  threadCache = stubThreadCache();
});

const saveSurfaces = (snapshot) =>
  cache.writeCached(surfaces.surfacesCacheAddress(identity), surfaces.surfacesRecord(snapshot, "gen-1"));

describe("opening a conversation from what is on disk", () => {
  it("reports both records to whoever is painting", async () => {
    await cache.writeCached(threadAddress, savedWindow);
    await saveSurfaces(shells("cargo test"));
    const held = mountCache();

    expect(await held.seed()).toBe(true);

    expect(threadCache.seeded).toEqual(savedWindow);
    expect(seededThread).toBe("ag-1");
    expect(seededSurfaces.surfaces).toEqual(shells("cargo test"));
  });

  it("reports a cold thread record so its caller can prioritize the shared sync", async () => {
    const held = mountCache();

    expect(await held.seed()).toBe(false);
    expect(threadCache.seeds).toBe(0);
  });

  it("names the record the panel is reading, so a watcher can hear it move", () => {
    expect(mountCache().address()).toEqual(threadAddress);
    standing = null;
    expect(mountCache().address()).toBe(null);
  });

  it("reads the records once per conversation", async () => {
    await cache.writeCached(threadAddress, savedWindow);
    const held = mountCache();
    await held.seed();
    threadCache.seeded = null;

    await held.seed();
    expect(threadCache.seeded).toBe(null);
  });

  // The record IS the conversation: a write to it — a page the sync layer
  // pulled, a push it applied, a message this panel sent — is read back whole
  // rather than merged into what the panel was holding.
  it("opens the record again whenever it moves", async () => {
    await cache.writeCached(threadAddress, savedWindow);
    const held = mountCache();
    await held.seed();

    const wider = { items: [item(1), item(4)], deliveredSequence: 4 };
    await cache.writeCached(threadAddress, wider);
    await held.reread();

    expect(threadCache.seeded).toEqual(wider);
    expect(seededThread).toBe("ag-1");
  });

  it("keeps a painted window when a cache reread finds no record", async () => {
    await cache.writeCached(threadAddress, savedWindow);
    const held = mountCache();
    await held.seed();

    await cache.evictEntity("dev-1", "run-3");
    await held.reread();

    expect(threadCache.seeded).toEqual(savedWindow);
    expect(threadCache.seeds).toBe(1);
  });

  it("reports nothing for the agent the reader left while the read was in flight", async () => {
    await cache.writeCached(threadAddress, savedWindow);
    await saveSurfaces(shells("cargo test"));
    const held = mountCache();

    const seeding = held.seed();
    standing = { ...identity, agentId: "ag-2" };
    await seeding;

    expect(seededThread).toBe(null);
    expect(seededSurfaces).toBe(null);
  });

  it("reports nothing at all while the entity or the device is unknown", async () => {
    await cache.writeCached(threadAddress, savedWindow);
    standing = null;
    const held = mountCache();

    await held.seed();
    expect(seededThread).toBe(null);

    standing = identity;
    await held.seed();
    expect(seededThread).toBe("ag-1");
  });

  it("reports no surfaces for a record it cannot read", async () => {
    await cache.writeCached(surfaces.surfacesCacheAddress(identity), { surfaces: "boom" });
    const held = mountCache();

    await held.seed();
    expect(seededSurfaces).toBe(null);
  });

  it("does not seed a legacy or replaced process snapshot", async () => {
    const address = surfaces.surfacesCacheAddress(identity);
    await cache.writeCached(address, surfaces.surfacesRecord(shells("old"), "gen-old"));
    const held = mountCache();
    await held.seed();
    expect(seededSurfaces).toBe(null);
  });

  it("drops a seed when the process generation changes during its async read", async () => {
    await saveSurfaces(shells("old"));
    const held = mountCache();
    const seeding = held.seed();
    standing = { ...identity, surfaceSessionGeneration: "gen-2" };
    await seeding;
    expect(seededSurfaces).toBe(null);
  });

  it("drops a seed when the entity changes without changing the agent id", async () => {
    await saveSurfaces(shells("old entity"));
    const held = mountCache();
    const seeding = held.seed();
    standing = { ...identity, entityId: "run-4" };
    await seeding;
    expect(seededSurfaces).toBe(null);
  });
});

// A sent message is on the conversation the moment it is written, and the
// conversation is the record — so that is where it goes, keyed by the
// operation carrying it, and it leaves when the wire brings the real thing.
describe("a message sent from this panel", () => {
  const sentItems = async () => (await cache.readCached(threadAddress)).value.items;

  it("stands on the record until the post has been answered", async () => {
    await cache.writeCached(threadAddress, savedWindow);

    await conversationCache.writeProvisionalMessage(threadAddress, "op-1", { body: "ship it" });

    const items = await sentItems();
    expect(items.map((entry) => entry.data.body)).toEqual(["m-4", "ship it"]);
    expect(items[1].data.sequence).toBe(null);
    expect(items[1].data.delivery_status).toBe("sending");
  });

  it("stages fresh text on the thread confirmed by the journal and claims it once", async () => {
    const oldAddress = { ...identity, conversationId: "ag-1", threadId: "old", threadGenerationRevision: "9" };
    const target = { ...threadAddress, threadId: "old" };
    const journal = { deviceId: identity.deviceId, entityId: "", kind: "sync-device-record", sub: JSON.stringify(["agent", identity.agentId]) };
    await cache.writeCached(threadAddress, { ...savedWindow, thread_id: "current", thread_generation_revision: "10" });
    await cache.writeCached(journal, {
      row: { id: identity.agentId, owner_id: identity.entityId, thread_id: "current", thread_generation_revision: "10", choice_revision: 4 },
    });
    const message = { body: "keep these words" };
    const post = await conversationCache.stageProvisionalMessage(target, "op-1", { address: oldAddress, message, attempted: false });
    expect(post).toMatchObject({ address: { threadId: "current" }, choiceRevision: 4, message });
    expect(await conversationCache.claimPendingPost(target, "op-1")).toBeNull();
    const current = { ...target, threadId: "current" };
    expect(await conversationCache.claimPendingPost(current, "op-1")).toMatchObject({ attempted: true, message });
    expect(await conversationCache.claimPendingPost(current, "op-1")).toBeNull();
    expect((await sentItems()).map(({ data }) => data.body)).toEqual(["m-4", message.body]);
  });

  it.each([{ attachments: [{ path: "uploads/file.txt" }] }, { secret_ids: ["staged-secret"] }, { interrupt: true }])(
    "keeps a generation-bound submission from being moved to a different transcript (%j)", async (fields) => {
      const oldAddress = { ...identity, conversationId: "ag-1", threadId: "old", threadGenerationRevision: "1" };
      await cache.writeCached(threadAddress, { ...savedWindow, thread_id: "current", thread_generation_revision: "2" });
      const journal = { deviceId: identity.deviceId, entityId: "", kind: "sync-device-record", sub: JSON.stringify(["agent", identity.agentId]) };
      await cache.writeCached(journal, { row: { owner_id: identity.entityId, id: identity.agentId, thread_id: "current", choice_revision: 4 } });
      const message = { body: "this is still a draft", ...fields };
      expect(await conversationCache.stageProvisionalMessage({ ...threadAddress, threadId: "old" }, "op-1",
        { address: oldAddress, message, attempted: false })).toBeNull();
      expect(await sentItems()).toEqual(savedWindow.items);
    },
  );

  it("uses the edited text when claiming and refuses edits or deletes that lose the claim", async () => {
    const message = { body: "first words" };
    await conversationCache.writeProvisionalMessage(threadAddress, "op-1", message, { message, attempted: false });
    const edit = conversationCache.editPendingPost(threadAddress, "op-1", "edited words");
    const claim = conversationCache.claimPendingPost(threadAddress, "op-1");
    const lateEdit = conversationCache.editPendingPost(threadAddress, "op-1", "too late");
    const lateDelete = conversationCache.deletePendingPost(threadAddress, "op-1");

    expect(await edit).toMatchObject({ applied: true });
    expect(await claim).toMatchObject({ attempted: true, message: { body: "edited words" } });
    expect(await lateEdit).toMatchObject({ applied: false });
    expect(await lateDelete).toMatchObject({ applied: false });
    expect(await sentItems()).toMatchObject([{ data: { body: "edited words" } }]);
  });

  it("cannot claim a message Delete already removed", async () => {
    const message = { body: "delete me" };
    await conversationCache.writeProvisionalMessage(threadAddress, "op-1", message, { message, attempted: false });

    expect(await conversationCache.deletePendingPost(threadAddress, "op-1")).toMatchObject({ applied: true });
    expect(await conversationCache.claimPendingPost(threadAddress, "op-1")).toBeNull();
    expect(await sentItems()).toEqual([]);
  });

  it("recovers a restarted conversation in order using its frozen post and operation ID", async () => {
    const { createChatRepository } = await import("../src/core/chatRepository.js");
    const address = { entityId: "run-3", agentId: "ag-1", conversationId: "ag-1" };
    const scope = { deviceId: "dev-1", address: (parts) => ({ deviceId: "dev-1", ...parts }) };
    for (const [n, operationId] of ["op-1", "op-2"].entries()) {
      const message = { body: `message ${n}`, attachments: [], interrupt: n === 0 };
      await conversationCache.writeProvisionalMessage(threadAddress, operationId, message, {
        address, message, choiceRevision: 3, attempted: n === 0,
      });
    }
    const call = vi.fn(async (method, params) => {
      if (method === "thread.operation") throw Object.assign(new Error("unknown operation_id"), { error_code: "not_found" });
      return { ...params, posted_sequence: Number(params.operation_id.at(-1)), operation_status: "queued" };
    });
    const repository = createChatRepository({ scope, call });
    repository.configureCapabilities({ api_version: "3.24.0", capabilities: ["threads.postOperations"] });
    await repository.resolveUncertainPosts();

    expect(call.mock.calls.map(([method, params]) => [method, params.operation_id])).toEqual([
      ["thread.operation", "op-1"], ["thread.post", "op-1"], ["thread.post", "op-2"],
    ]);
    expect(call.mock.calls[1][1]).toMatchObject({ body: "message 0", interrupt: true, choice_revision: 3 });
    expect((await sentItems()).map(({ data }) => [data.sequence, data.delivery_status])).toEqual([[1, "queued"], [2, "queued"]]);
    repository.dispose();
  });

  it.each(["Retry", "a later send on the same opening"])("checks the original operation again via %s", async (trigger) => {
    const { createChatRepository } = await import("../src/core/chatRepository.js");
    const { postSubmission, settleProvisional, stageSubmission } = await import("../src/core/threadSend.js");
    let attempts = 0;
    const call = vi.fn(async (method, params) => {
      if (method === "thread.operation") throw Object.assign(new Error("unknown operation_id"), { error_code: "not_found" });
      if (++attempts <= 2) throw Object.assign(new Error("lost reply"), { uncertain: true, timedOut: true });
      return { ...params, posted_sequence: 4 + attempts, operation_status: "queued" };
    });
    const scope = { deviceId: "dev-1", address: (parts) => ({ deviceId: "dev-1", ...parts }) };
    const repository = createChatRepository({ scope, call });
    repository.configureCapabilities({ api_version: "3.24.0", capabilities: ["threads.postOperations"] });
    const controller = repository.controller({ entityId: "run-3", agentId: "ag-1", conversationId: "ag-1" });
    const submission = controller.captureSubmission({ body: "recover this" });
    const staged = stageSubmission(threadAddress, submission);
    await postSubmission(controller, submission, (receipt) => settleProvisional(threadAddress, submission, receipt), staged);
    expect(await sentItems()).toMatchObject([{ data: { delivery_status: "uncertain", local_post: { retryable: true } } }]);

    let later;
    if (trigger === "Retry") {
      await controller.retryCachedPost(submission.operationId);
    } else {
      later = controller.captureSubmission({ body: "next message" });
      await postSubmission(controller, later, (receipt) => settleProvisional(threadAddress, later, receipt), stageSubmission(threadAddress, later));
    }

    const posts = call.mock.calls.filter(([method]) => method === "thread.post");
    expect(posts.map(([, params]) => params.operation_id)).toEqual([
      submission.operationId, submission.operationId, submission.operationId, ...(later ? [later.operationId] : []),
    ]);
    const items = await sentItems();
    expect(items[0]).toMatchObject({ data: { delivery_status: "queued", sequence: 7 } });
    expect(items[0].data).not.toHaveProperty("local_post");
    repository.dispose();
  });

  it("checks an unindexed legacy stand-in when its controller opens after greeting", async () => {
    const { createChatRepository } = await import("../src/core/chatRepository.js");
    const address = { entityId: "run-3", agentId: "ag-1", conversationId: "ag-1" };
    const scope = { deviceId: "dev-1", address: (parts) => ({ deviceId: "dev-1", ...parts }) };
    await cache.writeCached(threadAddress, { items: [{ type: "message", data: {
      role: "user", provisional: true, operation_id: "legacy", body: "older pending text", delivery_status: "queued",
    } }] });
    const call = vi.fn(async () => { throw Object.assign(new Error("unknown operation_id"), { error_code: "not_found" }); });
    const repository = createChatRepository({ scope, call });
    repository.configureCapabilities({ api_version: "3.24.0", capabilities: ["threads.postOperations"] });
    await repository.resolveUncertainPosts();
    expect(call).not.toHaveBeenCalled();

    repository.controller(address);

    await vi.waitFor(async () => expect(await sentItems()).toMatchObject([{ data: { legacy_post: "restore" } }]));
    expect(call).toHaveBeenCalledExactlyOnceWith("thread.operation", expect.objectContaining({ operation_id: "legacy" }));
    repository.dispose();
  });

  it.each(["reconnect", "Retry", "Edit", "Cancel"])("handles a retryable failed post on %s", async (action) => {
    const { createChatRepository } = await import("../src/core/chatRepository.js");
    const address = { entityId: "run-3", agentId: "ag-1", conversationId: "ag-1" };
    const scope = { deviceId: "dev-1", address: (parts) => ({ deviceId: "dev-1", ...parts }) };
    const message = { body: "retryable message", attachments: [] };
    await conversationCache.writeProvisionalMessage(threadAddress, "failed", message, { address, message, attempted: true });
    await conversationCache.acknowledgeProvisionalMessage(threadAddress, "failed", null, "failed", {
      retryable: true, resume: action !== "Retry",
    });
    const call = vi.fn(async (method, params) => {
      if (method === "thread.operation") throw Object.assign(new Error("unknown operation_id"), { error_code: "not_found" });
      return { ...params, posted_sequence: 7, operation_status: "queued" };
    });
    const repository = createChatRepository({ scope, call });
    const controller = repository.controller(address);
    const removed = action === "Edit" || action === "Cancel";
    if (removed) await expect(controller.resolveFailedPost({ operationId: "failed", edit: action === "Edit" })).resolves.toBe(true);
    repository.configureCapabilities({ api_version: "3.24.0", capabilities: ["threads.postOperations"] });
    if (action === "Retry") await controller.retryCachedPost("failed");
    await repository.resolveUncertainPosts();

    if (removed) {
      expect(call).not.toHaveBeenCalled();
      expect(await sentItems()).toEqual([]);
      expect(controller.readDraft().body).toBe(action === "Edit" ? message.body : "");
    } else {
      expect(call.mock.calls.map(([method]) => method)).toEqual(["thread.operation", "thread.post"]);
      expect(call.mock.calls[1][1]).toMatchObject({ body: message.body, operation_id: "failed" });
      expect(await sentItems()).toMatchObject([{ data: { sequence: 7, delivery_status: "queued" } }]);
    }
    repository.dispose();
  });

  it("does not resend a failure that Cancel removes while reconnect is posting its predecessor", async () => {
    const { createChatRepository } = await import("../src/core/chatRepository.js");
    const address = { entityId: "run-3", agentId: "ag-1", conversationId: "ag-1" };
    const scope = { deviceId: "dev-1", address: (parts) => ({ deviceId: "dev-1", ...parts }) };
    for (const [id, attempted] of [["first", false], ["failed", true]]) {
      const message = { body: id, attachments: [] };
      await conversationCache.writeProvisionalMessage(threadAddress, id, message, { address, message, attempted });
    }
    await conversationCache.acknowledgeProvisionalMessage(threadAddress, "failed", null, "failed", { retryable: true, resume: true });
    const release = Promise.withResolvers();
    const started = Promise.withResolvers();
    const call = vi.fn(async (_method, params) => {
      if (params.operation_id === "first") {
        started.resolve();
        await release.promise;
      }
      return { ...params, posted_sequence: 7 };
    });
    const repository = createChatRepository({ scope, call });
    const controller = repository.controller(address);
    repository.configureCapabilities({ api_version: "3.24.0" });
    const reconnect = repository.resolveUncertainPosts();
    await started.promise;
    try {
      await expect(controller.resolveFailedPost({ operationId: "failed", edit: false })).resolves.toBe(true);
    } finally {
      release.resolve();
      await reconnect;
    }
    expect(call.mock.calls.map(([, params]) => params.operation_id)).toEqual(["first"]);
    expect(await sentItems()).toMatchObject([{ data: { operation_id: "first", sequence: 7 } }]);
    repository.dispose();
  });

  it.each(["edit", "cancel", "occupied", "context-only"])("handles a cached failure with %s", async (action) => {
    const { createChatRepository } = await import("../src/core/chatRepository.js");
    const address = { entityId: "run-3", agentId: "ag-1", conversationId: "ag-1" };
    const scope = { deviceId: "dev-1", address: (parts) => ({ deviceId: "dev-1", ...parts }) };
    const viewing_context = { version: 1, items: [{ kind: "task", task_id: "task-1", number: 12, title: "Login" }] };
    const attachment = { path: "photo.png", name: "photo.png", size: 12, mime: "image/png" };
    const data = { role: "user", provisional: true, operation_id: "legacy", body: "older pending text",
      delivery_status: "failed", legacy_post: "restore", viewing_context, attachments: [attachment] };
    await cache.writeCached(threadAddress, { ...savedWindow, items: [...savedWindow.items, { type: "message", data }] });
    const call = vi.fn();
    const repository = createChatRepository({ scope, call });
    const controller = repository.controller(address);
    const draft = action === "context-only" ? { viewing_context } : { body: "newer draft" };
    if (action !== "edit") controller.writeDraft(draft);

    const result = controller.resolveFailedPost({ operationId: "legacy", edit: action !== "cancel" });
    if (["occupied", "context-only"].includes(action)) {
      await expect(result).rejects.toThrow("Send or clear the current draft");
      expect(await sentItems()).toContainEqual({ type: "message", data });
    } else {
      await expect(result).resolves.toBe(true);
      await conversationCache.acknowledgeProvisionalMessage(threadAddress, "legacy", null, "failed", { legacy: "restore" });
      expect(await sentItems()).toEqual(savedWindow.items);
    }
    repository.dispose();

    const reopened = createChatRepository({ scope, call });
    const restored = reopened.controller(address);
    if (action === "edit") {
      await vi.waitFor(() => expect(restored.readDraft()).toMatchObject({ body: data.body, viewing_context,
        attachments: [{ descriptor: attachment, status: "ready" }] }));
      reopened.configureCapabilities({ api_version: "3.24.0", capabilities: ["messages.context"] });
      expect(restored.captureSubmission({ body: "revised" }).message).toMatchObject({ body: "revised", viewing_context });
    } else {
      await vi.waitFor(() => expect(restored.readDraft()).toMatchObject(draft));
    }
    expect(call).not.toHaveBeenCalled();
    reopened.dispose();
  });

  it("dismisses a bridge-owned failure at its exact generation and caches the reply", async () => {
    const { createChatRepository } = await import("../src/core/chatRepository.js");
    const scope = { deviceId: "dev-1", address: (parts) => ({ deviceId: "dev-1", ...parts }) };
    const threadId = "thread-generation";
    const failed = { type: "message", data: { sequence: 8, role: "user", body: "failed", delivery_status: "failed" } };
    const dismissed = { type: "message", data: { sequence: 8, updated_sequence: 10, role: "user", delivery_status: "dismissed" } };
    const call = vi.fn(async () => ({ item: dismissed, thread_id: threadId }));
    await cache.writeCached(threadAddress, { ...savedWindow, thread_id: threadId, items: [failed], deliveredSequence: 8 });
    const repository = createChatRepository({ scope, call });
    repository.configureCapabilities({ api_version: "3.52.0", capabilities: ["threads.dismissFailed"] });
    const controller = repository.controller({ entityId: "run-3", agentId: "ag-1", conversationId: "ag-1", threadId });

    await expect(controller.resolveFailedPost({ sequence: 8, edit: false })).resolves.toBe(true);
    expect(call).toHaveBeenCalledExactlyOnceWith("thread.dismiss_failed", {
      entity_id: "run-3", agent_id: "ag-1", conversation_id: "ag-1", thread_id: threadId, sequence: 8,
    });
    expect(await sentItems()).toEqual([dismissed]);
    expect((await cache.readCached(threadAddress)).value.deliveredSequence).toBe(8);
    await expect(controller.resolveFailedPost({ sequence: 8, edit: false })).resolves.toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
    repository.dispose();
  });

  it("continues the saved first-unread walk after a write confirmation", async () => {
    const { refreshWriteOperation } = await import("../src/core/writeOperationRefresh.js");
    const target = threadAddress;
    const generation = { thread_id: "thread-A", thread_generation_revision: 3 };
    const thread = { deviceId: target.deviceId, operationId: "confirmed-post",
      request: { method: "thread.post", params: { entity_id: target.entityId, conversation_id: target.sub, ...generation } },
      overlay: [{ address: target }] };
    await cache.writeCached(target, { ...generation, items: [item(14), item(15)], forwardFrom: 13, catchingUpThrough: 227,
      deliveredSequence: 15, olderItemsRemain: true });
    const held = await cache.readCanonicalCached(target);
    const operationCache = { observePublication: vi.fn(async ({ canonical }) => canonical.map(({ address }) => address)),
      get: async () => undefined };
    const frame = { state: "succeeded", published: [] };
    const edited = { type: "message", data: { ...item(16).data, updated_sequence: 228 } };
    const authority = { active: () => true, call: vi.fn(async (_method, params) => ({
      ...generation, items: params.newest ? [item(227), item(229)] : [edited, item(17)],
      thread_last_sequence: 229, has_more: true,
    })) };
    await refreshWriteOperation({ cache: operationCache, frame, record: thread, authority });

    expect(authority.call).toHaveBeenCalledExactlyOnceWith("thread.page", expect.objectContaining({
      ...generation, after_sequence: 15,
    }));
    const [published] = operationCache.observePublication.mock.calls[0][0].canonical;
    expect(published.guard).toEqual({ written: cache.recordWriteOf(held) });
    expect(published.value).toMatchObject({
      items: [item(14), item(15), edited, item(17)], forwardFrom: 13, catchingUpThrough: 229,
      deliveredSequence: 17, olderItemsRemain: true,
    });
  });

  it("does not widen the saved window when a late dismissal lands behind it", async () => {
    const { createChatRepository } = await import("../src/core/chatRepository.js");
    const scope = { deviceId: "dev-1", address: (parts) => ({ deviceId: "dev-1", ...parts }) };
    const threadId = "thread-generation";
    const failed = { type: "message", data: { ...item(13).data, role: "user", delivery_status: "failed" } };
    const marker = { ...failed, data: { ...failed.data, delivery_status: "dismissed", updated_sequence: 228 } };
    await cache.writeCached(threadAddress, { thread_id: threadId, items: [failed], deliveredSequence: 13 });
    const requested = Promise.withResolvers();
    const receipt = Promise.withResolvers();
    const call = vi.fn(async () => { requested.resolve(); return receipt.promise; });
    const repository = createChatRepository({ scope, call });
    repository.configureCapabilities({ api_version: "3.52.0", capabilities: ["threads.dismissFailed"] });
    const controller = repository.controller({ entityId: "run-3", agentId: "ag-1", conversationId: "ag-1", threadId });

    try {
      const dismissed = controller.resolveFailedPost({ sequence: 13, edit: false });
      await requested.promise;
      const items = Array.from({ length: 50 }, (_, index) => item(178 + index));
      await cache.writeCached(threadAddress, { thread_id: threadId, items, deliveredSequence: 227, olderItemsRemain: true });
      receipt.resolve({ item: marker, thread_id: threadId });

      await expect(dismissed).resolves.toBe(true);
      expect(await sentItems()).toEqual(items);
      expect((await cache.readCached(threadAddress)).value.deliveredSequence).toBe(227);
    } finally {
      receipt.resolve({ item: marker, thread_id: threadId });
      repository.dispose();
    }
  });

  it("retries a bridge dismissal with Edit after the replacement draft has committed", async () => {
    const { createChatRepository } = await import("../src/core/chatRepository.js");
    const scope = { deviceId: "dev-1", address: (parts) => ({ deviceId: "dev-1", ...parts }) };
    const threadId = "thread-generation";
    const viewing_context = { version: 1, items: [{ kind: "file", path: "README.md" }] };
    const attachment = { path: "photo.png", name: "photo.png", size: 12, mime: "image/png" };
    const failed = { type: "message", data: { sequence: 8, role: "user", body: "failed", delivery_status: "failed",
      viewing_context, attachments: [attachment] } };
    const dismissed = { type: "message", data: { sequence: 8, updated_sequence: 10, role: "user", delivery_status: "dismissed" } };
    const call = vi.fn().mockRejectedValueOnce(new Error("Temporary dismissal failure"))
      .mockResolvedValueOnce({ item: dismissed, thread_id: threadId });
    await cache.writeCached(threadAddress, { ...savedWindow, thread_id: threadId, items: [failed], deliveredSequence: 8 });
    const openController = () => {
      const repository = createChatRepository({ scope, call });
      repository.configureCapabilities({ api_version: "3.52.0", capabilities: ["threads.dismissFailed"] });
      return { repository, controller: repository.controller({ entityId: "run-3", agentId: "ag-1", conversationId: "ag-1", threadId }) };
    };
    const first = openController();
    const edit = { sequence: 8, edit: true };
    await expect(first.controller.resolveFailedPost(edit)).rejects.toThrow("Temporary dismissal failure");
    expect(await sentItems()).toEqual([failed]);
    first.repository.dispose();

    const reopened = openController();
    await vi.waitFor(() => expect(reopened.controller.readDraft()).toMatchObject({ body: "failed", viewing_context,
      attachments: [{ descriptor: attachment, status: "ready" }] }));
    const draft = reopened.controller.readDraft();
    await expect(reopened.controller.resolveFailedPost(edit)).resolves.toBe(true);
    expect(reopened.controller.readDraft()).toEqual(draft);
    expect(await sentItems()).toEqual([dismissed]);
    expect(call).toHaveBeenCalledTimes(2);
    reopened.repository.dispose();
  });

  it("opens a record for the first thing ever said in a conversation", async () => {
    await conversationCache.writeProvisionalMessage(threadAddress, "op-1", { body: "first words" });

    const record = (await cache.readCached(threadAddress)).value;
    expect(record.items.map((entry) => entry.data.body)).toEqual(["first words"]);
    expect(record.deliveredSequence).toBe(0);
  });

  it("takes the sequence the post was written at", async () => {
    await cache.writeCached(threadAddress, savedWindow);
    await conversationCache.writeProvisionalMessage(threadAddress, "op-1", { body: "ship it" });

    await conversationCache.acknowledgeProvisionalMessage(threadAddress, "op-1", 5, "sent");

    const items = await sentItems();
    expect(items[1].data.sequence).toBe(5);
    expect(items[1].data.delivery_status).toBe("sent");
  });

  it("keeps bridge acceptance when another tab reports a late failed check", async () => {
    const message = { body: "ship it" };
    await conversationCache.writeProvisionalMessage(threadAddress, "op-1", message, { message, attempted: true });
    await conversationCache.acknowledgeProvisionalMessage(threadAddress, "op-1", 5, "queued");
    await conversationCache.acknowledgeProvisionalMessage(threadAddress, "op-1", null, "uncertain");

    expect(await sentItems()).toMatchObject([{ data: { sequence: 5, delivery_status: "queued" } }]);
  });

  it("comes back off the record when the post was refused", async () => {
    await cache.writeCached(threadAddress, savedWindow);
    await conversationCache.writeProvisionalMessage(threadAddress, "op-1", { body: "ship it" });

    await conversationCache.withdrawProvisionalMessage(threadAddress, "op-1");

    expect((await sentItems()).map((entry) => entry.data.body)).toEqual(["m-4"]);
  });

  // Nothing waits on these writes: the send is already on its way and the
  // announcement the write makes is what paints. So a disk that will not take
  // one has to come back as a warning and stop there — a rejection nobody is
  // holding is an unhandled rejection at the top of an ordinary send.
  it("warns rather than throws at a send when the disk will not take the write", async () => {
    vi.resetModules();
    vi.doMock("../src/core/localCache.js", async () => ({
      ...(await vi.importActual("../src/core/localCache.js")),
      mergeCachedAtomically: () => Promise.reject(new Error("the cache is gone")),
    }));
    const writes = await import("../src/core/conversationCache.js");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(writes.writeProvisionalMessage(threadAddress, "op-1", { body: "ship it" })).resolves.toBeUndefined();
    await expect(writes.acknowledgeProvisionalMessage(threadAddress, "op-1", 5, "sent")).resolves.toBeUndefined();
    await expect(writes.withdrawProvisionalMessage(threadAddress, "op-1")).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
    vi.doUnmock("../src/core/localCache.js");
  });

  it("leaves the record alone when there is nothing of that operation on it", async () => {
    await cache.writeCached(threadAddress, savedWindow);
    const before = await cache.readCached(threadAddress);

    await conversationCache.withdrawProvisionalMessage(threadAddress, "op-nothing");
    await conversationCache.acknowledgeProvisionalMessage(threadAddress, "op-nothing", 9, "sent");

    expect((await cache.readCached(threadAddress)).at).toBe(before.at);
  });
});

// The Records table (plan stage 4) addresses a transcript `ws | thread | agent
// or conversation id`: the workspace is the entity, the conversation id is the
// sub-key. Addressing it the other way round — the conversation id AS the
// entity — put the transcript outside the workspace's prefix, where
// `evictWorkspaceData` and the 72 h expiry could never reach it, so a Done or
// Deleted workspace left its conversations on disk for ever.
describe("where a conversation's transcript is stored", () => {
  const conversational = { ...identity, conversationId: "conv-9" };
  const conversationAddress = { deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "conv-9" };

  it("keeps a conversation-keyed transcript under the workspace, keyed by the conversation", () => {
    standing = conversational;
    expect(mountCache().address()).toEqual(conversationAddress);
  });

  it("seeds that transcript back from under the workspace", async () => {
    await cache.writeCached(conversationAddress, savedWindow);
    standing = conversational;
    const held = mountCache();

    await held.seed();

    expect(threadCache.seeded).toEqual(savedWindow);
  });

  it("leaves the whole transcript inside the workspace's eviction prefix", async () => {
    await cache.writeCached(conversationAddress, savedWindow);
    await cache.evictEntity("dev-1", "run-3");
    expect(await cache.readCached(conversationAddress)).toBeUndefined();
  });
});

describe("the conversation the reader switched away from", () => {
  it("forgets the seed, the window and what was on disk", async () => {
    await cache.writeCached(threadAddress, savedWindow);
    await saveSurfaces(shells("cargo test"));
    const held = mountCache();
    await held.seed();
    seededThread = null;

    held.reset();
    expect(threadCache.resets).toBe(1);

    await held.seed();
    expect(seededThread).toBe("ag-1");
  });

  it("settles a message sent to it whatever the panel has moved on to", async () => {
    // The address is taken from the submission, not from what is on screen: a
    // reader who presses send and walks to another bubble has still sent it.
    await cache.writeCached(threadAddress, savedWindow);
    await conversationCache.writeProvisionalMessage(threadAddress, "op-1", { body: "ship it" });
    standing = { ...identity, agentId: "ag-2" };

    await conversationCache.acknowledgeProvisionalMessage(threadAddress, "op-1", 5, "sent");
    await settle();

    expect((await cache.readCached(threadAddress)).value.items[1].data.sequence).toBe(5);
  });
});
