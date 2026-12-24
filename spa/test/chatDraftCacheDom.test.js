// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const localUiStateModule = "../src/core/localUiState.js";

afterEach(() => vi.doUnmock(localUiStateModule));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function draftWriterHarness() {
  let paint = () => {};
  let pending;
  let persisted;
  let retry;
  const flushes = [];
  const watchUiState = vi.fn((_address, nextPaint, { store, combine }) => {
    paint = nextPaint;
    return {
      ready: Promise.resolve(),
      schedule(value) { pending = combine(pending, value); },
      flush: vi.fn(() => {
        const value = pending === undefined ? undefined : combine(retry, pending);
        pending = undefined;
        const gate = deferred();
        const flush = {
          value,
          release() {
            if (value !== undefined) {
              persisted = store.unstored(persisted, value);
              retry = undefined;
            }
            // A superseded write commits but does not read back or paint while
            // a newer edit is pending.
            if (value !== undefined && pending === undefined) paint(persisted);
            gate.resolve();
          },
          reject(error = new Error("draft cache unavailable")) { retry = value; gate.reject(error); },
        };
        flushes.push(flush);
        return gate.promise;
      }),
      write: vi.fn(),
      dispose: vi.fn(),
    };
  });
  return { watchUiState, flushes, persisted: () => persisted };
}

const uiAddress = ({ deviceId = "", entityId = "", view, kind, sub = "" }) => ({
  deviceId, entityId, kind: `ui-${kind}`, sub: `${view}:${sub}`,
});

async function repositoryWithWriter(writer) {
  vi.resetModules();
  vi.doMock(localUiStateModule, () => ({ uiAddress, watchUiState: writer.watchUiState }));
  const { createChatRepository } = await import("../src/core/chatRepository.js");
  const repository = createChatRepository({ scope: {}, call: vi.fn() });
  const identity = { entityId: "run-1", agentId: "agent-1", conversationId: "conversation-1" };
  return { repository, controller: repository.controller(identity) };
}

const greeting = { api_version: "3.36.0", capabilities: [] };

it("announces a typed draft after its cache write can be read back", async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  const { createChatRepository } = await import("../src/core/chatRepository.js");
  const { readUiRecord } = await import("../src/core/localUiStore.js");
  const identity = { entityId: "run-1", agentId: "agent-1", conversationId: "conversation-1" };
  const repository = createChatRepository({ scope: { deviceId: "dev-1" }, call: vi.fn() });
  const controller = repository.controller(identity);
  const observed = [];
  controller.subscribe(() => observed.push(controller.readDraft().body));
  controller.writeDraft({ body: "cached words" });
  expect(observed).toEqual([]);
  await vi.waitFor(() => expect(observed).toContain("cached words"));
  expect((await readUiRecord(repository.draftAddress(identity))).value.body).toBe("cached words");
  controller.dispose();
});

it("waits for a newer draft scheduled during a capability flush", async () => {
  const writer = draftWriterHarness();
  const { repository, controller } = await repositoryWithWriter(writer);
  const observed = [];
  controller.subscribe(() => observed.push(controller.readDraft().body));
  controller.writeDraft({ body: "first edit" });

  repository.configureCapabilities(greeting);
  expect(writer.flushes).toHaveLength(1);
  controller.writeDraft({ body: "newer edit" });
  writer.flushes[0].release();
  await Promise.resolve();
  await Promise.resolve();

  expect(observed).not.toContain("newer edit");
  expect(writer.flushes).toHaveLength(2);
  writer.flushes[1].release();
  await vi.waitFor(() => expect(observed).toContain("newer edit"));
  expect(writer.persisted().body).toBe("newer edit");
  controller.dispose();
});

it("waits for a draft scheduled after an idle capability flush starts", async () => {
  const writer = draftWriterHarness();
  const { repository, controller } = await repositoryWithWriter(writer);
  const observed = [];
  controller.subscribe(() => observed.push(controller.readDraft().body));

  repository.configureCapabilities(greeting);
  expect(writer.flushes).toHaveLength(1);
  controller.writeDraft({ body: "late edit" });
  writer.flushes[0].release();
  await Promise.resolve();
  await Promise.resolve();

  expect(observed).not.toContain("late edit");
  expect(writer.flushes).toHaveLength(2);
  writer.flushes[1].release();
  await vi.waitFor(() => expect(observed).toContain("late edit"));
  expect(writer.persisted().body).toBe("late edit");
  controller.dispose();
});

it("stays silent after a rejected flush and announces after a later committed edit", async () => {
  const writer = draftWriterHarness();
  const { repository, controller } = await repositoryWithWriter(writer);
  const observed = [];
  controller.subscribe(() => observed.push(controller.readDraft().body));
  controller.writeDraft({ body: "uncommitted edit" });

  repository.configureCapabilities(greeting);
  writer.flushes[0].reject();
  await Promise.resolve();
  await Promise.resolve();
  expect(observed).toEqual([]);

  controller.writeDraft({ body: "committed retry" });
  repository.configureCapabilities(greeting);
  expect(writer.flushes).toHaveLength(2);
  writer.flushes[1].release();
  await vi.waitFor(() => expect(observed).toContain("committed retry"));
  expect(writer.persisted().body).toBe("committed retry");
  controller.dispose();
});

describe("a draft another view still holds when the reader clears the conversation", () => {
  const previous = { entityId: "run-1", agentId: "agent-1", conversationId: "conversation-1",
    threadId: "old-thread", threadGenerationRevision: 1 };
  const current = { ...previous, threadId: "new-thread", threadGenerationRevision: 2 };

  /** Clear in one view, let the other hear of the new thread first, and answer
   *  with what the new thread's composer then holds. */
  async function draftAfterClear(request) {
    vi.resetModules();
    globalThis.indexedDB = new IDBFactory();
    globalThis.IDBKeyRange = IDBKeyRange;
    const { createChatRepository } = await import("../src/core/chatRepository.js");
    const { readUiRecord } = await import("../src/core/localUiStore.js");
    const view = () => createChatRepository({ scope: { deviceId: "device-1" }, call: vi.fn() });
    const clearing = view();
    const other = view();
    other.controller(previous).writeDraft({ body: "old words" });
    await vi.waitFor(async () => expect((await readUiRecord(other.draftAddress(previous)))?.value.body).toBe("old words"));

    await clearing.clearConversation(previous, previous.threadId, request).catch(() => {});
    other.observeThreadGeneration(current.conversationId, current.threadId, current.threadGenerationRevision);
    other.controller(current).writeDraft({ body: "new words" });

    let saved;
    await vi.waitFor(async () => {
      saved = (await readUiRecord(other.draftAddress(current)))?.value.body;
      expect(saved).toContain("new words");
      expect((await readUiRecord(other.draftAddress(previous)))?.value.body).toBeUndefined();
    });
    clearing.dispose();
    other.dispose();
    return saved;
  }

  it("is dropped once the bridge clears it", async () => {
    expect(await draftAfterClear(async () => ({}))).toBe("new words");
  });

  it("is dropped when the answer to the clear is lost", async () => {
    const lost = Object.assign(new Error("Connection lost"), { uncertain: true });
    expect(await draftAfterClear(async () => { throw lost; })).toBe("new words");
  });

  it("is kept when the bridge refuses the clear", async () => {
    expect(await draftAfterClear(async () => { throw new Error("Agent is busy"); })).toContain("old words");
  });
});

describe("a draft carried through repairs", () => {
  const generation = (revision) => ({ entityId: "run-1", agentId: "agent-1", conversationId: "conversation-1",
    threadId: `thread-${revision}`, threadGenerationRevision: revision });
  const secret = {
    secret_id: "sec_1", request_id: "11111111-1111-4111-8111-111111111111", name: "API_KEY", ttl_seconds: null,
    grant: { scope: "environment", environment_id: "device-1" },
    scope: { owner_id: "run-1", conversation_id: "conversation-1", generation: "thread-1", draft_id: null },
    created_at: 1, attached_at: null, expires_at: null, revoked_at: null, revision: 1, status: "staged",
  };
  const attachAgain = { kind: "secret", name: "API_KEY", status: "failed", descriptor: null,
    error: "The conversation changed. Attach this secret again." };

  async function openRepository() {
    vi.resetModules();
    globalThis.indexedDB = new IDBFactory();
    globalThis.IDBKeyRange = IDBKeyRange;
    const { createChatRepository } = await import("../src/core/chatRepository.js");
    const { readUiRecord } = await import("../src/core/localUiStore.js");
    const repository = createChatRepository({ scope: { deviceId: "device-1" }, call: vi.fn() });
    const saved = async (revision) => (await readUiRecord(repository.draftAddress(generation(revision))))?.value;
    const repairTo = (revision) => repository.observeThreadGeneration("conversation-1", `thread-${revision}`, revision);
    return { repository, saved, repairTo };
  }

  it.each([["beside words", "Use the key"], ["on its own", ""]])("asks for a secret %s again", async (_, body) => {
    const { repository, saved, repairTo } = await openRepository();
    repository.controller(generation(1)).writeDraft({ body, secrets: [secret] });
    await vi.waitFor(async () => expect((await saved(1))?.secrets).toHaveLength(1));

    repairTo(2);
    const current = repository.controller(generation(2));
    await vi.waitFor(() => expect(current.readDraft()).toMatchObject({ body, secrets: [], attachments: [attachAgain] }));
    await vi.waitFor(async () => expect(await saved(1)).toBeUndefined());
    expect(JSON.stringify((await saved(2)).secrets)).toBe("[]");

    repairTo(3);
    await vi.waitFor(() => expect(repository.controller(generation(3)).readDraft())
      .toMatchObject({ body, secrets: [], attachments: [attachAgain] }));
    repository.dispose();
  });

  // The gaps span the whole save that the first repair starts.
  it.each([0, 6, 10, 14, 18, 20, 22, 26])("keeps the words when a second repair lands %i ticks after the first", async (gap) => {
    const { repository, saved, repairTo } = await openRepository();
    repository.controller(generation(1)).writeDraft({ body: "Half-typed words" });
    await vi.waitFor(async () => expect((await saved(1))?.body).toBe("Half-typed words"));

    repairTo(2);
    for (let tick = 0; tick < gap; tick += 1) await new Promise((resolve) => setImmediate(resolve));
    repairTo(3);
    await vi.waitFor(() => expect(repository.controller(generation(3)).readDraft().body).toBe("Half-typed words"));
    await vi.waitFor(async () => expect((await saved(3))?.body).toBe("Half-typed words"));
    await vi.waitFor(async () => expect([await saved(1), await saved(2)]).toEqual([undefined, undefined]));
    expect(repository.controller(generation(3)).readDraft().body).toBe("Half-typed words");
    repository.dispose();
  });
});
