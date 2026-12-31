import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { threadWindow, syncThreadWindow } from "../src/core/threadSync.js";
import { widenCachedThread } from "../src/core/agentRailContext.js";
import { createChatRepository } from "../src/core/chatRepository.js";
import { applyConversationReset, reconcileConversationGeneration } from "../src/core/conversationReset.js";
import { readCached, wipeCache, writeCached } from "../src/core/localCache.js";
import * as cache from "../src/core/localCache.js";
import { recordKey } from "../src/core/idbRecords.js";
import { createCompactionChoice } from "../src/core/conversationCompaction.js";
import { createWatchToggle } from "../src/core/watchToggle.js";
import { insertRecord } from "../src/core/optimistic.js";
import { acknowledgeProvisionalMessage, pendingPostOwners, prunePendingPostOwner, removeFailedPost, withdrawProvisionalMessage } from "../src/core/conversationCache.js";
import { stageSubmission } from "../src/core/threadSend.js";
import { isUndeliveredPost, provisionalThreadItem, retryableLocalPost } from "../src/core/thread.js";
import { readUiRecord, writeUiRecord } from "../src/core/localUiStore.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
const address = { deviceId: "reset-device", entityId: "run-1", kind: "thread", sub: "conversation-1" };
const item = (sequence, body) => ({ type: "message", data: { sequence, id: `m${sequence}`, role: "user", body } });
const held = { thread_id: "new-thread", items: [item(4, "fresh words")], deliveredSequence: 4, activityDigests: [] };
beforeEach(async () => { await wipeCache(); });

it("recovers a saved draft when the first controller opens after an automatic generation change", async () => {
  const repo = createChatRepository({ scope: { deviceId: address.deviceId, address: parts => ({ ...parts, deviceId: address.deviceId }) },
    call: async () => ({}) });
  const identity = { entityId: address.entityId, agentId: "agent-1", conversationId: address.sub };
  const previous = repo.draftAddress({ ...identity, threadId: "saved-draft-thread" });
  await writeUiRecord(previous, { body: "Saved before reopening" });
  await writeCached(address, { thread_id: "saved-draft-thread", thread_generation_revision: 1, items: [] });
  await reconcileConversationGeneration({ deviceId: address.deviceId, entityId: address.entityId,
    agent: { id: identity.agentId, conversation_id: address.sub, thread_id: "reopened-thread", thread_generation_revision: 2 } });

  const controller = repo.controller({ ...identity, threadId: "reopened-thread", threadGenerationRevision: 2 });
  await vi.waitFor(() => expect(controller.readDraft().body).toBe("Saved before reopening"));
  await vi.waitFor(async () => expect(await readUiRecord(previous)).toBeUndefined());
  repo.dispose();
});

it("preserves local pending messages as recoverable rows while discarding cleared history", async () => {
  const old = { ...address, threadId: "thread:conversation-1" };
  const next = { ...address, threadId: "replacement" };
  const pending = (operationId, deliveryStatus, attempted) => {
    const message = { body: operationId };
    const entry = provisionalThreadItem({ operationId, deliveryStatus, message });
    entry.data.local_post = { message, attempted, resume: true };
    return entry;
  };
  await writeCached(address, { thread_id: old.threadId, thread_generation_revision: 0, deliveredSequence: 8,
    items: [item(1, "cleared history"), pending("on the wire", "sending", true),
      pending("waiting behind it", "sending", false), pending("reply lost", "uncertain", true)] });

  await reconcileConversationGeneration({ ...address,
    agent: { id: "agent-1", conversation_id: address.sub, thread_id: next.threadId, thread_generation_revision: 1 } });
  const newWindow = (await readCached(address)).value;
  expect(newWindow.deliveredSequence).toBe(0);
  expect(newWindow.items.map(({ data }) => [data.body, data.delivery_status])).toEqual([
    ["on the wire", "uncertain"], ["waiting behind it", "failed"], ["reply lost", "uncertain"],
  ]);
  for (const { data } of newWindow.items) {
    expect(data).toMatchObject({ retired_post_thread_id: old.threadId, sequence: null });
    expect(data).not.toHaveProperty("local_post");
    expect(data).not.toHaveProperty("legacy_post");
    expect(isUndeliveredPost(data)).toBe(true);
    expect(retryableLocalPost(data)).toBeFalsy();
  }
  await acknowledgeProvisionalMessage(old, "on the wire", 9, "sent");
  await acknowledgeProvisionalMessage(address, "on the wire", 9, "sent");
  await withdrawProvisionalMessage(old, "waiting behind it");
  await withdrawProvisionalMessage(address, "reply lost"); // An old client supplied no generation.
  expect((await readCached(address)).value).toEqual(newWindow);
  expect(await removeFailedPost(next, "waiting behind it")).toBe(true);
  expect((await readCached(address)).value.items.map(({ data }) => data.body)).toEqual(["on the wire", "reply lost"]);
});

it("names the secrets of an undelivered message without keeping what could send them", async () => {
  const old = { ...address, threadId: "thread:conversation-1" };
  await writeCached(address, { thread_id: old.threadId, thread_generation_revision: 0, deliveredSequence: 0, items: [] });
  await stageSubmission(old, {
    operationId: "with-secret",
    address: { entityId: address.entityId, conversationId: address.sub, agentId: "agent-1", threadId: old.threadId },
    message: { body: "use the key", secret_ids: ["sec_1"] },
    originalDraft: { body: "use the key", secrets: [{ secret_id: "sec_1", name: "API_KEY", grant: { scope: "project" }, ttl_seconds: null }] },
  }).persisted;
  const beforeNames = provisionalThreadItem({ operationId: "older-app", message: { body: "older", secret_ids: ["sec_2"] } });
  const window = (await readCached(address)).value;
  await writeCached(address, { ...window, items: [...window.items, beforeNames] });

  for (const revision of [1, 2]) {
    await reconcileConversationGeneration({ ...address, agent: { id: "agent-1", conversation_id: address.sub,
      thread_id: `replacement-${revision}`, thread_generation_revision: revision } });
    const rows = (await readCached(address)).value.items.map(({ data }) => data);
    expect(rows.map(({ body, retired_secret_names }) => [body, retired_secret_names])).toEqual([
      ["use the key", ["API_KEY"]], ["older", ["the secret"]],
    ]);
    expect(JSON.stringify(rows)).not.toContain("sec_");
  }
});

it("keeps text staged after its generation was retired out of the new thread's send queue", async () => {
  const old = { ...address, threadId: "thread:conversation-1" };
  const agent = { id: "agent-1", owner_id: address.entityId, conversation_id: address.sub,
    thread_id: "replacement", thread_generation_revision: 1, choice_revision: 1 };
  await reconcileConversationGeneration({ ...address, agent });
  const journal = { deviceId: address.deviceId, entityId: "", kind: "sync-device-record",
    sub: JSON.stringify(["agent", agent.id]) };
  await writeCached(journal, { row: agent });
  const submitted = stageSubmission(old, {
    operationId: "saving-during-clear",
    address: { entityId: address.entityId, conversationId: address.sub, agentId: agent.id, threadId: old.threadId },
    message: { body: "saved for editing" }, originalDraft: { body: "saved for editing" },
  });

  await expect(submitted.persisted).rejects.toThrow(/cleared/);
  await expect(submitted.claim()).rejects.toThrow(/cleared/);
  expect(await pendingPostOwners(address.deviceId)).toEqual([]);
  expect((await readCached(address)).value.items).toMatchObject([
    { data: { body: "saved for editing", delivery_status: "failed", retired_post_thread_id: old.threadId } },
  ]);
});

it("reports a queued send's failed claim after the generation it was saved to is cleared", async () => {
  const old = { ...address, threadId: "thread:conversation-1" };
  const agent = { id: "agent-1", conversation_id: address.sub, thread_id: "replacement", thread_generation_revision: 1 };
  const staged = stageSubmission(old, {
    operationId: "waiting",
    address: { entityId: address.entityId, conversationId: address.sub, agentId: agent.id, threadId: old.threadId },
    message: { body: "still here" }, originalDraft: { body: "still here" },
  });
  await staged.persisted;
  await reconcileConversationGeneration({ ...address, agent });
  await expect(staged.claim()).rejects.toThrow(/cleared/);
  await prunePendingPostOwner(old);
  expect((await readCached(address)).value.items).toMatchObject([
    { data: { body: "still here", delivery_status: "failed", retired_post_thread_id: old.threadId } },
  ]);
});

it("checks repeated current generations without taking the cache write lane or reading bulk records", async () => {
  await writeCached(address, held);
  const transaction = vi.spyOn(IDBDatabase.prototype, "transaction");
  const readValues = vi.spyOn(IDBObjectStore.prototype, "getAll");
  const readKeys = vi.spyOn(IDBObjectStore.prototype, "getAllKeys");
  try {
    for (let index = 0; index < 3; index += 1) {
      await reconcileConversationGeneration({ ...address,
        agent: { id: "agent-1", conversation_id: address.sub, thread_id: held.thread_id } });
    }
    expect(transaction.mock.calls.filter(([, mode]) => mode === "readwrite")).toHaveLength(0);
    expect(readValues).not.toHaveBeenCalled();
    expect(readKeys).not.toHaveBeenCalled();
  } finally {
    transaction.mockRestore();
    readValues.mockRestore();
    readKeys.mockRestore();
  }
});

it("an unchanged preflight cannot admit an append after another tab resets the thread", async () => {
  const agent = { id: "agent-1", conversation_id: address.sub, thread_id: held.thread_id };
  await writeCached(address, held);
  const readCanonical = cache.readCanonicalCached;
  const preflight = vi.spyOn(cache, "readCanonicalCached").mockImplementationOnce(async (key) => {
    const observed = await readCanonical(key);
    await writeCached(address, { thread_id: "reset-elsewhere", thread_generation_revision: 1,
      retired_thread_ids: [held.thread_id], items: [], deliveredSequence: 0 });
    return observed;
  });
  try {
    await reconcileConversationGeneration({ ...address, agent });
  } finally {
    preflight.mockRestore();
  }
  expect((await readCached(address)).value.thread_id).toBe("reset-elsewhere");
  await syncThreadWindow({ ...address, agentId: agent.id, conversationId: address.sub,
    call: async () => ({ thread_id: held.thread_id, items: [item(5, "retired words")] }) });
  expect((await readCached(address)).value.items).toEqual([]);
});

describe("a cleared conversation's generation", () => {
  it("rejects a page from the previous thread even when its sequence is larger", () => {
    expect(threadWindow(held, { thread_id: "old-thread", items: [item(50, "old words")] })).toBe(null);
  });
  it("keeps the fresh generation on empty pages", () => {
    const empty = threadWindow(null, { thread_id: "new-thread", items: [], thread_total: 0 });
    expect(empty).toMatchObject({ thread_id: "new-thread", items: [], deliveredSequence: 0 });
  });
  it("rejects an old older-page answer after the replacement reaches the same sequence", async () => {
    await writeCached(address, held);
    await widenCachedThread(address, { thread_id: "old-thread", items: [item(3, "old words")] }, 4);
    expect((await readCached(address)).value.items).toEqual(held.items);
  });
  it("retires old drafts and pending submissions when another client changes the generation", async () => {
    const repo = createChatRepository({ scope: { deviceId: "reset-device" }, call: async () => ({}), storage: null });
    const identity = { entityId: "run-1", agentId: "agent-1", conversationId: "conversation-1", threadId: "old-thread" };
    const old = repo.controller(identity);
    old.writeDraft({ body: "old draft" });
    const submission = old.captureSubmission();
    const fresh = repo.controller({ ...identity, threadId: "new-thread" });
    expect(fresh).not.toBe(old);
    expect(fresh.readDraft().body).toBe("");
    expect(() => repo.assertSubmissionActive(submission)).toThrow(/cleared|generation/);
    repo.dispose();
  });
});

it("a shared cache reset retires another client's offscreen draft, attachments and queued send", async () => {
  const first = createChatRepository({ scope: { deviceId: "reset-device" }, call: async () => ({}), storage: null });
  const other = createChatRepository({ scope: { deviceId: "reset-device" }, call: async () => ({}), storage: null });
  const identity = { entityId: "run-1", agentId: "agent-1", conversationId: "conversation-1", threadId: "old-thread" };
  const old = other.controller(identity);
  old.threadState.rememberAttachment("old.png", { body: "secret" });
  old.writeDraft({ body: "secret draft" });
  const submission = old.captureSubmission();
  await writeCached(address, { thread_id: "new-thread", items: [], deliveredSequence: 0, retired_thread_ids: ["old-thread"] });
  await vi.waitFor(() => expect(() => other.assertSubmissionActive(submission)).toThrow(/cleared|generation/));
  expect(old.threadState.attachment("old.png")).toBe(undefined);
  expect(old.readDraft().body).toBe("");
  expect(other.controller({ ...identity, threadId: "new-thread" }).readDraft().body).toBe("");
  first.dispose(); other.dispose();
});

it("orders resets by canonical generation even when aliases have incomparable model choice revisions", async () => {
  await writeCached(address, { ...held, thread_id: "generation-8", thread_generation_revision: 8 });
  await reconcileConversationGeneration({ deviceId: address.deviceId, entityId: address.entityId,
    agent: { id: "alias-b", conversation_id: address.sub, thread_id: "generation-9", thread_generation_revision: 9, choice_revision: 2 } });
  expect((await readCached(address)).value.thread_id).toBe("generation-9");
  await reconcileConversationGeneration({ deviceId: address.deviceId, entityId: address.entityId,
    agent: { id: "alias-a", conversation_id: address.sub, thread_id: "generation-8", thread_generation_revision: 8, choice_revision: 100 } });
  expect((await readCached(address)).value.thread_id).toBe("generation-9");
});
it("drops legacy content when an offline browser learns a reset generation", async () => {
  await writeCached(address, { items: [item(100, "forgotten legacy words")], deliveredSequence: 100 });
  await reconcileConversationGeneration({ deviceId: address.deviceId, entityId: address.entityId,
    agent: { id: "agent-1", conversation_id: address.sub, thread_id: "thread:conversation-1:reset-uuid", thread_generation_revision: 1 } });
  expect((await readCached(address)).value.items).toEqual([]);
});
it("an in-flight old forward page cannot append words or repair debt after reset", async () => {
  await writeCached(address, { thread_id: "old-thread", items: [item(99, "old words")], deliveredSequence: 99 });
  let answer;
  let asked = false;
  const syncing = syncThreadWindow({ deviceId: address.deviceId, entityId: address.entityId, agentId: "agent-1", conversationId: address.sub,
    call: async (_method, params) => { asked = true; expect(params.thread_id).toBe("old-thread"); return new Promise((resolve) => { answer = resolve; }); } });
  await vi.waitFor(() => expect(asked).toBe(true));
  await writeCached(address, { ...held, thread_id: "new-thread", thread_generation_revision: 1 });
  answer({ thread_id: "old-thread", items: [], thread_last_sequence: 200 });
  await syncing;
  expect((await readCached(address)).value).toEqual({ ...held, thread_id: "new-thread", thread_generation_revision: 1 });
});

const rowAddress = { ...address, kind: "row", sub: "" };
const context = { deviceId: address.deviceId, active: () => true };
const resetAnswer = (over = {}) => ({ entity_id: address.entityId, agent_id: "agent-1", conversation_id: address.sub,
  previous_thread_id: "old-thread", thread_id: "new-thread", thread_generation_revision: 1,
  agent: { id: "agent-1", conversation_id: address.sub, thread_id: "new-thread", thread_generation_revision: 1 },
  thread: { thread_id: "new-thread", items: [], sessions: [] }, ...over });

it("a late earlier reset answer cannot replace the current agent or primary summary", async () => {
  const answer = resetAnswer();
  const row = { agents: [{ ...answer.agent, thread_id: "newer-thread", thread_generation_revision: 2 }], summary: "fresh summary" };
  await writeCached(address, { thread_id: "newer-thread", thread_generation_revision: 2, items: [] });
  await writeCached(rowAddress, row);
  await applyConversationReset(context, answer);
  expect((await readCached(rowAddress)).value).toEqual(row);
});

it("preserves the primary summary and thread when clearing a separate secondary conversation", async () => {
  const primary = { id: "primary", conversation_id: "primary-conversation", thread_id: "primary-thread" };
  const secondary = { id: "agent-1", conversation_id: address.sub, thread_id: "old-thread" };
  const row = { summary: "primary words", last_error: "primary failure", agents: [primary, secondary], thread: { id: "primary-thread", items: [item(2, "primary words")] } };
  await writeCached(rowAddress, row);
  await applyConversationReset(context, resetAnswer());
  expect((await readCached(rowAddress)).value).toEqual({ ...row, agents: [primary, resetAnswer().agent] });
});

it("clears the primary summary and nested transcript when an alias clears its canonical conversation", async () => {
  const primary = { id: "primary", conversation_id: address.sub, thread_id: "old-thread" };
  const row = { summary: "old summary", last_error: "old error", agents: [primary, { ...primary, id: "agent-1" }],
    run: { summary: "old summary", agents: [primary], thread: { id: "old-thread", items: [item(2, "old words")] } } };
  await writeCached(rowAddress, row);
  await applyConversationReset(context, resetAnswer());
  expect((await readCached(rowAddress)).value).toMatchObject({ summary: "", last_error: null, run: { summary: "", thread: resetAnswer().thread } });
});

it("purges cached legacy activity and surfaces for every canonical alias while retaining a sibling", async () => {
  const agent = { id: "agent-1", conversation_id: address.sub, thread_id: "old-thread" };
  await writeCached(rowAddress, { agents: [agent, { ...agent, id: "alias-2" }, { id: "sibling", conversation_id: "other-conversation", thread_id: "other-thread" }] });
  const replicas = ["agent-1", "alias-2", "sibling"].flatMap((id) => [
    { ...address, kind: "surfaces", sub: id }, { ...address, kind: "activity", sub: `${id}:run-1` },
  ]);
  for (const replica of replicas) await writeCached(replica, { body: "stored words" });
  await applyConversationReset(context, resetAnswer());
  for (const replica of replicas) expect(Boolean(await readCached(replica))).toBe(replica.sub.startsWith("sibling"));
});

it("immediately replaces cached alias generations and summaries on another owner", async () => {
  const otherRowAddress = { ...rowAddress, entityId: "other-owner" };
  const otherThreadAddress = { ...address, entityId: "other-owner" };
  const alias = { id: "alias-2", conversation_id: address.sub, thread_id: "old-thread", thread_generation_revision: 0,
    last_message_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-01T00:00:00Z",
    provider: "pi_rpc", model: "mock/alias-model", choice_revision: 5, active_model: "mock/old-active-model", rejected_model: "mock/old-active-model",
    topic: "old topic", unread_count: 8, working: true, last_context_tokens: 40000 };
  await writeCached(otherRowAddress, { agents: [alias], summary: "old summary", thread: { id: "old-thread", items: [item(10, "other owner old words")] } });
  await writeCached(otherThreadAddress, { thread_id: "old-thread", items: [item(10, "other owner old words")], deliveredSequence: 10 });
  await applyConversationReset(context, resetAnswer());
  const otherRow = (await readCached(otherRowAddress)).value;
  expect(otherRow.agents[0]).toMatchObject({ provider: "pi_rpc", model: "mock/alias-model", thread_id: "new-thread", thread_generation_revision: 1,
    last_message_at: null, ended_at: null, choice_revision: 6, active_model: "mock/alias-model",
    rejected_model: null, topic: null, unread_count: 0, working: false, last_context_tokens: null });
  expect(otherRow.thread.items).toEqual([]);
  expect(otherRow.summary).toBe("");
  expect((await readCached(otherThreadAddress)).value.items).toEqual([]);
});

it("replaces roster and row aliases in bounded reads without loading patch or activity bodies", async () => {
  const { agent, previous_thread_id: oldThreadId } = resetAnswer();
  const oldAgent = { ...agent, thread_id: oldThreadId, thread_generation_revision: 0 };
  const roster = { ...rowAddress, entityId: "z-project", kind: "project-agents" };
  const rowAlias = { ...oldAgent, id: "row-alias" };
  const rosterAlias = { ...oldAgent, id: "roster-alias" };
  const sibling = { id: "sibling", conversation_id: "other-conversation", thread_id: "other-thread" };
  await writeCached(address, { thread_id: oldThreadId, items: [item(1, "old words")] });
  await writeCached(rowAddress, { agents: [oldAgent, rowAlias, sibling] });
  await writeCached(roster, { agents: [rosterAlias] });
  const otherRows = Array.from({ length: 40 }, (_, index) => ({ ...rowAddress, entityId: `other-${index}` }));
  await Promise.all(otherRows.map((row) => writeCached(row, { agents: [sibling] })));
  const activity = (owner, sub) => ({ ...owner, kind: "activity", sub });
  const retired = [
    activity(rowAddress, `${rowAlias.id}:${oldThreadId}:run-1`),
    activity(roster, `${rosterAlias.id}:run-2`),
  ];
  const kept = [
    activity(rowAddress, `${rowAlias.id}:${agent.thread_id}:run-3`),
    activity(rowAddress, `${sibling.id}:run-4`),
    { ...address, kind: "patch", sub: "commit-1" },
    { ...address, entityId: "unrelated-checkout", kind: "patch", sub: "commit-2" },
  ];
  await Promise.all([...retired, ...kept].map((at) => writeCached(at, { body: "cached body" })));

  const readValues = vi.spyOn(IDBObjectStore.prototype, "getAll");
  const readRecord = vi.spyOn(IDBObjectStore.prototype, "get");
  try {
    expect(await reconcileConversationGeneration({ ...address, agent })).toBe(true);
    expect(readValues).not.toHaveBeenCalled();
    const readKeys = readRecord.mock.calls.map(([key]) => key);
    for (const at of [...retired, ...kept]) expect(readKeys).not.toContain(recordKey(at));
    const aliasSourceKeys = new Set([rowAddress, roster, ...otherRows].map(recordKey));
    const batches = new Map();
    readRecord.mock.calls.forEach(([key], index) => {
      const { transaction } = readRecord.mock.contexts[index];
      if (transaction.mode !== "readonly" || !aliasSourceKeys.has(key)) return;
      batches.set(transaction, (batches.get(transaction) || 0) + 1);
    });
    expect(batches.size).toBeGreaterThan(1);
    expect(Math.max(...batches.values())).toBeLessThanOrEqual(32);
  } finally {
    readValues.mockRestore();
    readRecord.mockRestore();
  }
  expect((await readCached(rowAddress)).value.agents).toEqual([agent,
    expect.objectContaining({ id: rowAlias.id, thread_id: agent.thread_id }), sibling]);
  expect((await readCached(roster)).value.agents).toEqual([
    expect.objectContaining({ id: rosterAlias.id, thread_id: agent.thread_id })]);
  expect(await Promise.all(retired.map(readCached))).toEqual([undefined, undefined]);
  expect((await Promise.all(kept.map(readCached))).map((record) => record.value.body)).toEqual(kept.map(() => "cached body"));
});

it("keeps model, watching and compaction mutations tied to the fresh generation", async () => {
  const call = vi.fn(async () => ({}));
  const repo = createChatRepository({ scope: { deviceId: "reset-device" }, call, storage: null });
  const fresh = repo.controller({ entityId: address.entityId, agentId: "agent-1", conversationId: address.sub, threadId: "fresh-thread" });
  await fresh.chooseModel({ model: "next-model", effort: "high" });
  await createWatchToggle({ entityId: address.entityId, agentId: "agent-1", threadId: "fresh-thread", call }).press();
  await createCompactionChoice({ call, capture: async () => null, write: async () => {} }).choose({
    entityId: address.entityId, agent: { id: "agent-1", thread_id: "fresh-thread" }, maxContextTokens: 150000,
  });
  expect(call.mock.calls.map(([method, params]) => [method, params.thread_id])).toEqual([
    ["agent.choose", "fresh-thread"], ["conversation.watch", "fresh-thread"], ["conversation.settings", "fresh-thread"],
  ]);
  repo.dispose();
});

it("retires a first-message optimistic projection and refuses its delayed scope migration", async () => {
  const repo = createChatRepository({ scope: { deviceId: "reset-device" }, call: async () => ({}), storage: null });
  const identity = { entityId: address.entityId, agentId: "agent-1", conversationId: address.sub, threadId: "old-thread" };
  repo.controller(identity);
  const store = repo.optimisticStore();
  const oldScope = `${repo.scopeKey}:thread:rail:agent-1:old-thread`;
  const freshScope = `${repo.scopeKey}:thread:rail:agent-1:fresh-thread`;
  let finish;
  const waiting = new Promise((resolve) => { finish = resolve; });
  const settling = store.runOptimistic({ scope: oldScope, records: [insertRecord("first-message", { body: "old optimistic words" })],
    call: async (handle) => { await waiting; handle.moveScope(oldScope, freshScope); } });
  expect(store.pendingIn(oldScope)).toHaveLength(1);
  repo.controller({ ...identity, threadId: "fresh-thread", threadGenerationRevision: 1 });
  expect(store.pendingIn(oldScope)).toEqual([]);
  finish(); await settling;
  expect(store.pendingIn(freshScope)).toEqual([]);
  repo.dispose();
});

it("resetting one project worker retires its exact generation while shared-owner sibling drafts survive", async () => {
  const { projectAgentsAddress } = await import("../src/core/projectAgentsCache.js");
  const owner = "shared-owner";
  const agent = (id) => ({ id, conversation_id: `${id}-chat`, thread_id: `${id}-old`, thread_generation_revision: 0,
    project_role: id === "pin" ? "coordinator" : "worker", state: "live" });
  const agents = [agent("worker-a"), agent("worker-b"), agent("pin")];
  const rosterAddress = projectAgentsAddress(address.deviceId, owner);
  await writeCached(rosterAddress, { entity_id: owner, pinned_agent_id: "pin", agents });
  const repo = createChatRepository({ scope: { deviceId: address.deviceId }, call: async () => ({}), storage: null });
  const controllers = agents.map((a) => repo.controller({ entityId: owner, agentId: a.id, conversationId: a.conversation_id, threadId: a.thread_id }));
  for (const [index, controller] of controllers.entries()) controller.writeDraft({ body: `draft-${index}` });
  const submission = controllers[0].captureSubmission();
  const a = { ...agents[0], thread_id: "worker-a-new", thread_generation_revision: 1, state: "idle" };
  await writeCached({ deviceId: address.deviceId, entityId: owner, kind: "thread", sub: a.conversation_id }, { thread_id: "worker-a-old", items: [], deliveredSequence: 0 });
  await applyConversationReset({ deviceId: address.deviceId, active: () => true }, {
    entity_id: owner, agent_id: a.id, conversation_id: a.conversation_id, previous_thread_id: "worker-a-old", agent: a,
  });
  expect((await readCached(rosterAddress)).value.agents).toEqual([a, agents[1], agents[2]]);
  expect(() => repo.assertSubmissionActive(submission)).toThrow(/cleared|generation/);
  expect(controllers[1].readDraft().body).toBe("draft-1");
  expect(controllers[2].readDraft().body).toBe("draft-2");
  repo.dispose();
});

it("starts retention again at one after a generation reset", async () => {
  await writeCached(address, { thread_id: "old-thread", historyStartSequence: 900, items: [], deliveredSequence: 899 });
  await reconcileConversationGeneration({ deviceId: address.deviceId, entityId: address.entityId,
    agent: { id: "agent-1", conversation_id: address.sub, thread_id: "replacement", thread_generation_revision: 2 } });
  const reset = (await readCached(address)).value;
  const fresh = threadWindow(reset, { thread_id: "replacement", history_start_sequence: 1, items: [item(1, "fresh words")] });
  expect(fresh.historyStartSequence).toBe(1);
  expect(fresh.items.map((one) => one.data.sequence)).toEqual([1]);
});
