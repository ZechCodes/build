// @vitest-environment jsdom
// A voice message in the conversation panel: what is posted, what stays in the
// box, and where a recording is kept while the reader is elsewhere.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { fakeRecorder, mockVoiceBrowser, READY, RECORDING } from "./voiceRecorderFake.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const recorders = [];
vi.mock("../src/core/voiceRecorder.js", async (original) => ({
  ...await original(),
  createVoiceRecorder: () => { recorders.push(fakeRecorder()); return recorders.at(-1); },
}));
vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed: () => () => {}, startFeed: () => {}, stopFeed: () => {}, refreshFeed: async () => [],
}));
vi.mock("../src/core/inboxView.js", () => ({
  markSeen: async () => {}, noteSelfAction: async () => {}, mountInboxList: () => {}, inboxListRouteChanged: () => {},
}));
const notifyError = vi.fn();
vi.mock("../src/core/notify.js", () => ({ notifyError: (...args) => notifyError(...args), notifySuccess: () => {} }));

const { mountAgentRail, resetAgentRailMemory } = await import("../src/core/agentRail.js");
const { openSpace } = await import("../src/core/spaces.js");
const { createChatRepository } = await import("../src/core/chatRepository.js");
const { provisionalThreadItem } = await import("../src/core/thread.js");
const { wipeCache, writeCached } = await import("../src/core/localCache.js");
const { deviceModelsAddress } = await import("../src/core/settingsRecords.js");
const { scopeFor } = await import("../src/core/cacheScope.js");
const { writeRailThread, writeRailWorkItem } = await import("./railCacheFixture.js");

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const VOICE = { name: "voice-message.webm", path: "/store/voice", mime: "audio/webm", size: 5 };
const CATALOG = { default_provider: "codex", providers: [{ id: "codex", label: "Codex", efforts: [], models: [
  { id: "astra", label: "Astra", audio_input: true }, { id: "sol", label: "Sol" },
] }] };

const branchRow = (agentOver = {}) => ({
  kind: "branch", project_id: "p1", branch: "build/login", run_id: "run-3", worktree_id: "wt-3",
  agents: [{ id: "ag-1", ordinal: 1, provider: "codex", model: "astra", state: "live", unread_count: 0, working: false, ...agentOver }],
  run: { run_id: "run-3", thread: { items: [], sessions: [] } },
});

let rail, repository, calls, postReply, upload;
const call = async (method, params) => {
  calls.push({ method, params });
  if (method === "models.list") return CATALOG;
  if (method === "thread.attach") return upload || VOICE;
  if (method === "thread.post") return { ...postReply, operation_id: params.operation_id };
  return {};
};
const posts = () => calls.filter(({ method }) => method === "thread.post");
const composer = () => document.querySelector("#railinput");
const send = () => document.querySelector("#railsend");
const recorder = () => recorders.at(-1);
const type = (text) => { composer().value = text; composer().dispatchEvent(new Event("input", { bubbles: true })); };

const mount = async (deviceId = "dev-1", chatRepository = repository) => {
  rail = mountAgentRail(document.getElementById("agent-rail"), {
    kind: "branch", deviceId, projectId: "p1", branch: "build/login",
    cacheScope: scopeFor(deviceId), chatRepository, call,
  });
  await vi.waitFor(() => expect(recorders.length).toBeGreaterThan(0));
};
/** The live button. The composer is rebuilt once the roster names its agent, so
 *  one read before then may be off the page. */
const mic = () => document.querySelector("#rail-composer .composer-mic");
/** The composer standing is the agent's own, and so is the last recorder made:
 *  the one mounted ahead of the roster has no model to name. */
const agentsComposer = () => vi.waitFor(() => expect(mic().title).toMatch(/^(Record a voice message|Recordings can’t reach Sol)/));
const open = async (row = branchRow()) => { await writeRailWorkItem(row); await mount(); await agentsComposer(); };

beforeEach(async () => {
  document.body.innerHTML = bodyHtml;
  HTMLElement.prototype.scrollTo = vi.fn();
  localStorage.clear();
  resetAgentRailMemory();
  await wipeCache();
  await writeCached(deviceModelsAddress("dev-1"), CATALOG);
  mockVoiceBrowser();
  recorders.length = 0;
  calls = [];
  upload = null;
  postReply = { posted_sequence: 7 };
  notifyError.mockClear();
  repository = createChatRepository({ scope: scopeFor("dev-1"), call });
});
afterEach(() => {
  rail?.dispose();
  rail = null;
  repository.dispose();
});

describe("a voice message in the conversation", () => {
  it("posts the recording on its own and leaves the typed words in the box", async () => {
    await open();
    type("half a thought");
    recorder().move(READY);
    await vi.waitFor(() => expect([send().dataset.action, send().disabled]).toEqual(["send", false]));
    send().click();

    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].params).toMatchObject({ entity_id: "run-3", agent_id: "ag-1", body: "" });
    expect(posts()[0].params.attachments.map(({ path }) => path)).toEqual([VOICE.path]);
    expect(composer().value).toBe("half a thought");
    expect(recorder().state().phase).toBe("idle");
  });

  it("keeps a recording its agent cannot listen to, and does not offer to send it", async () => {
    await open(branchRow({ model: "sol" }));
    recorder().move(READY);
    await vi.waitFor(() => expect(send().getAttribute("aria-label")).toBe("Recordings can’t reach Sol through Codex."));
    expect(send().disabled).toBe(true);
    send().click();
    expect(posts()).toEqual([]);
    expect(recorder().state().phase).toBe("ready");
  });

  it("hides the microphone from a model that cannot listen, and records nothing", async () => {
    await open(branchRow({ model: "sol" }));
    expect(mic().title).toBe("Recordings can’t reach Sol through Codex.");
    expect(mic().hidden).toBe(true);
    mic().click();
    expect(recorder().start).not.toHaveBeenCalled();
    expect(posts()).toEqual([]);
  });

  it("names the model on the live microphone when the roster lands after the composer", async () => {
    await mount();
    await vi.waitFor(() => expect(mic().title).toBe("Recordings can’t reach this agent’s model."));
    const early = mic();
    await writeRailWorkItem(branchRow({ model: "sol" }));

    await vi.waitFor(() => expect(mic().title).toBe("Recordings can’t reach Sol through Codex."));
    expect(mic().getAttribute("aria-label")).toBe("Recordings can’t reach Sol through Codex.");
    expect(early.isConnected).toBe(false);
  });

  it("finds the recording again on coming back to the conversation", async () => {
    await open();
    const first = recorder();
    first.move(READY);
    rail.dispose();
    document.body.innerHTML = bodyHtml;
    await mount();

    await vi.waitFor(() => expect(document.querySelector("#rail-composer [data-voice=play]")).toBeTruthy());
    // Only the first recorder was ever given a recording to play. The view that
    // left let go of it; the new one and the recording's text listen.
    expect(first.listeners.size).toBe(2);
  });

  it("keeps the microphone draft and a late upload out of the next space's chat", async () => {
    await open();
    const first = recorder();
    const pending = Promise.withResolvers();
    upload = pending.promise;
    const file = new File(["private"], "notes.txt", { type: "text/plain" });
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files: [file] } });
    composer().dispatchEvent(drop);
    await vi.waitFor(() => expect(calls.some(row => row.method === "thread.attach")).toBe(true));
    first.move(RECORDING);
    openSpace("other");
    rail.dispose();
    expect(first.stop).toHaveBeenCalledOnce();
    const other = createChatRepository({ scope: scopeFor("dev-2"), call });
    try {
      document.body.innerHTML = bodyHtml;
      await writeCached(deviceModelsAddress("dev-2"), CATALOG);
      await writeRailWorkItem(branchRow(), { deviceId: "dev-2" });
      await mount("dev-2", other);
      await agentsComposer();
      first.move(READY);
      pending.resolve({ name: file.name, path: "/store/notes.txt", mime: file.type, size: file.size });
      await pending.promise;
      expect(document.querySelector("#rail-composer [data-voice=play], #rail-composer .composer-chip")).toBeNull();
      expect(recorder().state().phase).toBe("idle");
    } finally {
      openSpace("default");
      rail.dispose();
      other.dispose();
    }
    document.body.innerHTML = bodyHtml;
    await mount();
    await vi.waitFor(() => expect(document.querySelector("#rail-composer .composer-chip.ready")?.getAttribute("aria-label")).toContain(file.name));
    expect(document.querySelector("#rail-composer [data-voice=play]")).toBeTruthy();
    expect(posts()).toHaveLength(0);
  });

  it("refuses to bring a failed message back while a recording stands in the box", async () => {
    await open();
    await writeRailThread("run-3", "ag-1", { items: [provisionalThreadItem({
      operationId: "failed-post", deliveryStatus: "failed", message: { body: "tighten the login flow" },
    })] });
    const edit = () => document.querySelector('#rail-body [data-thread-post-action="edit-failed"]');
    await vi.waitFor(() => expect(edit()).toBeTruthy());
    type("words already here");
    recorder().move(RECORDING);
    edit().click();

    await vi.waitFor(() => expect(JSON.stringify(notifyError.mock.calls)).toContain("Send or discard the recording"));
    expect(edit()).toBeTruthy();
    expect(composer().value).toBe("words already here");
    expect(recorder().state().phase).toBe("recording");
  });

  describe("when its delivery reports an error", () => {
    const START_ERROR = "The harness could not be started";
    const headingAfterSending = async (agentOver, reply) => {
      postReply = { posted_sequence: 7, ...reply };
      await open(branchRow(agentOver));
      recorder().move(READY);
      await vi.waitFor(() => expect([send().dataset.action, send().disabled]).toEqual(["send", false]));
      send().click();
      const entry = () => document.querySelector(".chat-recovery-entry");
      await vi.waitFor(() => expect(entry()).toBeTruthy());
      expect(entry().textContent).toContain(reply.operation_error);
      return entry().querySelector("strong").textContent;
    };

    it("says a running agent refused the recording", async () => {
      expect(await headingAfterSending({}, { operation_status: "delivered", operation_error: "This model can’t listen" }))
        .toBe("Recording not sent");
    });

    it("does not call it unsent when the running agent may have it", async () => {
      expect(await headingAfterSending({}, { operation_status: "uncertain", operation_error: "The connection closed" }))
        .toBe("Delivery uncertain");
    });

    it("still says that the agent did not start when it was not running", async () => {
      expect(await headingAfterSending({ state: "idle", start_error: START_ERROR },
        { operation_status: "delivered", operation_error: START_ERROR })).toBe("Message saved; agent did not start");
    });
  });
});
