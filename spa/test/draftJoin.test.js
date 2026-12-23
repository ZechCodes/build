// @vitest-environment jsdom
// What is written before a conversation's saved draft is read joins it, over
// the real store and the real controller (#296).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { joinDrafts } from "../src/core/draftJoin.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const store = vi.hoisted(() => ({ gate: null, read: null }));
vi.mock("../src/core/localUiStore.js", async (original) => {
  const actual = await original();
  store.read = actual.readUiRecord;
  return { ...actual, readUiRecord: async (address) => { await store.gate; return actual.readUiRecord(address); } };
});
const { createChatRepository } = await import("../src/core/chatRepository.js");
const { writeUiRecord } = await import("../src/core/localUiStore.js");

const FILE = { name: "notes.txt", size: 12, mime: "text/plain", status: "ready",
  descriptor: { filename: "notes.txt", path: "attachments/notes.txt", mime: "text/plain", size: 12 }, error: "" };
const MORE = { ...FILE, name: "more.txt", descriptor: { ...FILE.descriptor, filename: "more.txt", path: "attachments/more.txt" } };

describe("the join of two drafts", () => {
  const draft = (over) => ({ body: "", attachments: [], secrets: [], viewing_context: undefined, ...over });

  it("puts the saved text and files first and names a secret once", () => {
    const secret = { secret_id: "s-1" };
    expect(joinDrafts(
      draft({ body: "earlier", attachments: [FILE], secrets: [secret] }),
      draft({ body: "hello", attachments: [MORE], secrets: [secret, { secret_id: "s-2" }] }),
    )).toMatchObject({ body: "earlier\n\nhello", attachments: [FILE, MORE], secrets: [secret, { secret_id: "s-2" }] });
  });

  it("adds no gap to a draft that is only files", () => {
    expect(joinDrafts(draft({ attachments: [FILE] }), draft({ body: "hello" })).body).toBe("hello");
  });
});

describe("a draft written before the saved one is read", () => {
  let repository, controller, address, identity, call, release, identities = 0;

  const saved = async () => (await store.read(address))?.value;
  const expectSaved = (value) => vi.waitFor(async () => expect(await saved()).toMatchObject(value));

  beforeEach(() => {
    identities += 1;
    identity = { entityId: "run-1", agentId: `agent-${identities}`, conversationId: "chat-1" };
    call = vi.fn(async () => ({}));
    repository = createChatRepository({ scope: { deviceId: "dev-1" }, call });
    address = repository.draftAddress(identity);
    store.gate = new Promise((resolve, reject) => {
      release = { read: resolve, fail: () => reject(new Error("store unavailable")) };
    });
    store.gate.catch(() => {});
    controller = repository.controller(identity);
  });
  afterEach(() => {
    release.read();
    store.gate = null;
    repository.dispose();
  });
  const settle = (how = "read") => { release[how](); store.gate = null; };

  it("is saved by itself when nothing was saved, and so is every later edit", async () => {
    controller.joinDraft("hello");
    settle();
    await expectSaved({ body: "hello" });
    controller.joinDraft("");
    expect(controller.joiningDraft()).toBe(false);
    controller.writeDraft({ body: "hello again" });
    await expectSaved({ body: "hello again" });
  });

  it("is saved when the saved draft could not be read", async () => {
    controller.joinDraft("hello");
    settle("fail");
    await expectSaved({ body: "hello" });
  });

  it("joins the saved one when the page lets go of the conversation first", async () => {
    await writeUiRecord(address, { body: "earlier", attachments: [FILE], secrets: [], owner: "an earlier page" });
    controller.joinDraft("hello");
    repository.dispose();
    settle();
    await expectSaved({ body: "earlier\n\nhello", attachments: [FILE] });
  });

  it("leaves the saved one alone when nothing was written", async () => {
    await writeUiRecord(address, { body: "earlier", attachments: [FILE], secrets: [], owner: "an earlier page" });
    controller.joinDraft("");
    settle();
    await vi.waitFor(() => expect(controller.readDraft().body).toBe("earlier"));
    controller.writeDraft({ body: "earlier, changed" });
    await expectSaved({ body: "earlier, changed", attachments: [FILE] });
  });

  it("joins waiting words without reviving the draft another view already sent", async () => {
    await writeUiRecord(address, { body: "earlier", attachments: [FILE], secrets: [] });
    settle();
    await vi.waitFor(() => expect(controller.readDraft().body).toBe("earlier"));

    const paused = Promise.withResolvers();
    store.gate = paused.promise;
    const receiving = createChatRepository({ scope: { deviceId: "dev-1" }, call });
    try {
      const waiting = receiving.controller(identity);
      waiting.joinDraft("waiting words");
      const { body, attachments } = controller.readDraft();
      await controller.post(controller.captureSubmission({ body, attachments: attachments.map(file => file.descriptor) }));
      expect(call.mock.calls.filter(([method]) => method === "thread.post")).toEqual([
        ["thread.post", expect.objectContaining({ body: "earlier", attachments: [FILE.descriptor] }), expect.anything()],
      ]);
      await expectSaved({ body: "", attachments: [] });
      paused.resolve();
      await expectSaved({ body: "waiting words", attachments: [] });
      expect(waiting.readDraft()).toMatchObject({ body: "waiting words", attachments: [] });
    } finally {
      paused.resolve();
      receiving.dispose();
    }
  });

  it.each([
    ["words", [], false],
    ["words and a file", [FILE], false],
    ["words edited and a file added after Send", [FILE], true],
  ])("keeps only unsent content when a second view joins %s before the send clears", async (_name, files, edited) => {
    await writeUiRecord(address, { body: "earlier", attachments: files, secrets: [] });
    settle();
    await vi.waitFor(() => expect(controller.readDraft().body).toBe("earlier"));

    const paused = Promise.withResolvers();
    store.gate = paused.promise;
    const receiving = createChatRepository({ scope: { deviceId: "dev-1" }, call });
    const reply = Promise.withResolvers();
    call.mockReturnValueOnce(reply.promise);
    const scheduled = Promise.withResolvers();
    const setTimer = globalThis.setTimeout;
    let intercept = true;
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation((work, delay, ...args) => {
      if (delay !== 180 || !intercept) return setTimer(work, delay, ...args);
      intercept = false;
      scheduled.resolve();
      return setTimer(work, 60_000, ...args);
    });
    try {
      const waiting = receiving.controller(identity);
      waiting.joinDraft("waiting words");
      paused.resolve();
      await scheduled.promise;
      const { body, attachments } = controller.readDraft();
      const posted = controller.post(controller.captureSubmission({ body, attachments: attachments.map(file => file.descriptor) }));
      await vi.waitFor(() => expect(call.mock.calls.filter(([method]) => method === "thread.post")).toHaveLength(1));
      if (edited) {
        const current = waiting.readDraft();
        waiting.writeDraft({ body: `${current.body}, edited`, attachments: [...current.attachments, MORE] });
        controller.writeDraft({ body: "another unsent draft" });
      }
      waiting.announceCapabilityChange();
      reply.resolve({});
      await posted;
      const expected = edited ? ["another unsent draft", "waiting words, edited"] : ["waiting words"];
      const check = (record) => {
        expect(record?.body.split("\n\n").sort()).toEqual(expected);
        expect(record?.attachments).toEqual(edited ? [MORE] : []);
      };
      await vi.waitFor(async () => check(await saved()));
      await vi.waitFor(() => check(waiting.readDraft()));
    } finally {
      reply.resolve({});
      paused.resolve();
      timers.mockRestore();
      receiving.dispose();
    }
  });

  it("can recover rejected words and their file while keeping another view’s draft", async () => {
    await writeUiRecord(address, { body: "earlier", attachments: [FILE], secrets: [] });
    settle();
    await vi.waitFor(() => expect(controller.readDraft().body).toBe("earlier"));
    const receiving = createChatRepository({ scope: { deviceId: "dev-1" }, call });
    const reply = Promise.withResolvers();
    call.mockReturnValueOnce(reply.promise);
    try {
      const waiting = receiving.controller(identity);
      const submission = controller.captureSubmission({ body: "earlier", attachments: [FILE.descriptor] });
      const posted = controller.post(submission).catch(error => controller.restoreRejected(submission, error));
      await expectSaved({ body: "", attachments: [] });
      waiting.writeDraft({ body: "still waiting", attachments: [MORE] });
      await expectSaved({ body: "still waiting", attachments: [MORE] });
      reply.reject(new Error("Refused"));
      expect(["restored", "retained"]).toContain(await posted);
      await vi.waitFor(async () => {
        const record = await saved();
        expect(record.body).toContain("still waiting");
        expect(record.attachments).toContainEqual(MORE);
        if (record.body.includes("earlier")) expect(record.attachments).toContainEqual(FILE);
        else expect(controller.retryableFailures()).toContainEqual(expect.objectContaining({
          message: expect.objectContaining({ body: "earlier", attachments: [FILE.descriptor] }),
        }));
      });
    } finally {
      reply.resolve({});
      receiving.dispose();
    }
  });

  it("restores the sent text and uploaded file to an otherwise empty draft after refusal", async () => {
    await writeUiRecord(address, { body: "earlier", attachments: [FILE], secrets: [] });
    settle();
    await vi.waitFor(() => expect(controller.readDraft().body).toBe("earlier"));
    const { body, attachments } = controller.readDraft();
    call.mockRejectedValueOnce(new Error("Refused"));
    const submission = controller.captureSubmission({ body, attachments: attachments.map(file => file.descriptor) });
    const failed = await controller.post(submission).catch(error => error);
    expect(controller.restoreRejected(submission, failed)).toBe("restored");
    await expectSaved({ body: "earlier", attachments: [FILE] });
  });

  it("saves an earlier attachment edit after its write fails during the next text edit", async () => {
    await writeUiRecord(address, { body: "earlier", attachments: [], secrets: [] });
    settle();
    await vi.waitFor(() => expect(controller.readDraft().body).toBe("earlier"));
    const storeModule = await import("../src/core/localUiStore.js");
    const entered = Promise.withResolvers();
    const rejected = Promise.withResolvers();
    const write = vi.spyOn(storeModule, "writeUiRecord").mockImplementationOnce(() => {
      entered.resolve();
      return rejected.promise;
    });
    try {
      controller.writeDraft({ attachments: [MORE] });
      await entered.promise;
      controller.writeDraft({ body: "earlier, edited" });
      rejected.reject(new Error("Transient draft store error"));
      await expectSaved({ body: "earlier, edited", attachments: [MORE] });
      expect(controller.readDraft()).toMatchObject({ body: "earlier, edited", attachments: [MORE] });
    } finally {
      rejected.resolve();
      write.mockRestore();
    }
  });
});
