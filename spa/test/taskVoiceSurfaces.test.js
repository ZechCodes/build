/** @vitest-environment jsdom */
// A voice message in the task's two reply boxes, the full page's and the
// conversation's: the same recording rules through each one's own send path.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, task as wireTask } from "./trackerWireFixture.js";
import { mockTaskViewport, useTaskViewport } from "./taskViewportFixture.js";
import { fakeRecorder, mockVoiceBrowser, READY, RECORDING } from "./voiceRecorderFake.js";

vi.mock("../src/core/scopedSyncRuntime.js", () => ({
  lazyViewReadsEnabled: () => false, scopedSyncOwns: () => false, wakeScopedSync: async () => [],
}));
vi.mock("../src/core/scopedSyncRegistry.js", () => ({
  registerScopedSync: () => vi.fn(), projectSyncScope: () => ({}), taskSyncScope: () => ({}),
}));
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {},
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["tasks"] }, tasks: { attachments: true } }),
  watchChanges: () => ({ dispose: () => {} }),
}));
const notifyError = vi.fn();
vi.mock("../src/core/notify.js", () => ({ notifyError: (...args) => notifyError(...args) }));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));

const PROJECT_KEY = "dev-1|proj-1";
const MODELS = { default_provider: "codex", providers: [{ id: "codex", label: "Codex", efforts: [], models: [
  { id: "astra", label: "Astra", audio_input: true }, { id: "sol", label: "Sol" },
] }] };
const VOICE = { name: "voice-message.webm", path: "/store/voice", mime: "audio/webm", size: 5 };
const FILE = { name: "shot.png", path: "/store/shot", mime: "image/png", size: 3 };
const OWNER = { kind: "task-comment", taskId: "task-1", projectId: "proj-1" };

const SURFACES = [
  ["the task page", "trackerTaskPage", "mountTaskPage", {
    navigate: vi.fn(), catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
  }],
  ["the task conversation", "taskChat", "mountTaskChat", {
    header: "single", backLabel: "Inbox", onBack: vi.fn(), onOpenInProject: vi.fn(), shown: () => true,
  }],
];

describe.each(SURFACES)("a voice message in %s", (_name, module, mountName, own) => {
  let host, call, view, recorder, model, comments, pauseDraftFlush, draftWatch;
  const find = (selector) => host.querySelector(selector);
  const field = () => find("[data-task-composer] textarea");
  const send = () => find('[data-task-composer] button[type="submit"]');
  const mic = () => find(".composer-mic");
  const sent = () => call.mock.calls.filter(([method]) => method === "tasks.comment");
  const record = () => ({ task: wireTask({
    id: "task-1", project_id: "proj-1", number: 7, title: "Hear this", status: "in_progress",
    assignee: { kind: "agent", agent_id: "agent-1" },
  }), timeline: [] });
  const type = (value) => { field().value = value; field().dispatchEvent(new Event("input", { bubbles: true })); };
  const drop = (name) => {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files: [new File(["png"], name, { type: "image/png" })] } });
    find("[data-task-composer]").dispatchEvent(event);
  };

  async function mount(over = {}) {
    const mounter = (await import(`../src/core/${module}.js`))[mountName];
    view = mounter(host, {
      deviceId: "dev-1", projectId: "proj-1", projectKey: PROJECT_KEY, taskId: "task-1", callRpc: call,
      feed: () => ({
        workspaces: [{ id: "ws-1", workspace_id: "ws-1", name: "voice", projectKey: PROJECT_KEY, entity_id: "run-1" }],
        items: [{ kind: "branch", projectKey: PROJECT_KEY, run_id: "run-1", agents: [{ id: "agent-1", ordinal: 1, provider: "codex", model }] }],
      }),
      ...own, ...over,
    });
    await vi.waitFor(() => expect(mic()?.hidden).toBe(false));
  }
  /** A view that leaves forgets an idle recorder, so each mount needs one. */
  async function standInRecorder() {
    const { voiceRecorderFor } = await import("../src/core/voiceRecordings.js");
    recorder = voiceRecorderFor(JSON.stringify(["dev-1", "proj-1", "task-1"]), fakeRecorder);
  }
  const canListen = () => vi.waitFor(() => expect(mic().getAttribute("aria-disabled")).toBe("false"));
  const canSend = () => vi.waitFor(() => expect(send().disabled).toBe(false));
  async function storedDraft() {
    const { readUiRecord } = await import("../src/core/localUiStore.js");
    return (await readUiRecord({ deviceId: "dev-1", entityId: "task-1", kind: "ui-draft", sub: "tracker-task:proj-1" }))?.value;
  }

  beforeEach(async () => {
    vi.resetModules();
    pauseDraftFlush = null;
    notifyError.mockClear();
    mockTaskViewport();
    mockVoiceBrowser();
    globalThis.indexedDB = new IDBFactory();
    globalThis.IDBKeyRange = IDBKeyRange;
    const ui = await import("../src/core/localUiState.js");
    const watchUiState = ui.watchUiState;
    draftWatch = vi.spyOn(ui, "watchUiState").mockImplementation((address, ...options) => {
      const writer = watchUiState(address, ...options);
      if (address.sub !== "tracker-task:proj-1" || address.kind !== "ui-draft") return writer;
      return { ...writer, flush: () => pauseDraftFlush?.(writer.flush()) ?? writer.flush() };
    });
    document.body.innerHTML = '<div id="pane"></div>';
    host = document.querySelector("#pane");
    useTaskViewport(host);
    host.scrollTo = vi.fn();
    model = "astra";
    comments = vi.fn(async () => ({}));
    call = vi.fn(async (method, params, options) => {
      if (method === "tasks.get") return record();
      if (method === "tasks.attach") return params.filename === FILE.name ? FILE : VOICE;
      return method === "tasks.comment" ? comments(params, options) : {};
    });
    const tracker = await import("../src/core/trackerCache.js");
    await tracker.writeTasksRecord("dev-1", "proj-1", tracker.tasksRecord([record().task], columns()));
    await tracker.writeTaskRecord("dev-1", "proj-1", "task-1", record());
    const { writeCached } = await import("../src/core/localCache.js");
    const { deviceModelsAddress } = await import("../src/core/settingsRecords.js");
    await writeCached(deviceModelsAddress("dev-1"), MODELS);
    await standInRecorder();
  });
  afterEach(() => { view?.dispose(); view = null; draftWatch.mockRestore(); });

  async function closeDuringSend() {
    const drafts = await import("../src/core/taskCommentDraft.js");
    const dispatch = vi.spyOn(drafts, "sendTaskComment");
    const pending = Promise.withResolvers();
    const entered = Promise.withResolvers();
    pauseDraftFlush = async (saving) => {
      entered.resolve();
      await pending.promise;
      await saving;
    };
    const form = find("[data-task-composer]");
    await canSend();
    form.requestSubmit();
    await entered.promise;
    form.requestSubmit();
    const finished = dispatch.mock.results[0].value;
    dispatch.mockRestore();
    view.dispose();
    view = null;
    host.replaceChildren();
    const mutations = vi.fn();
    const observer = new MutationObserver(mutations);
    observer.observe(form, { attributes: true, childList: true, characterData: true, subtree: true });
    pauseDraftFlush = null;
    pending.resolve();
    return { finished, mutations, stop: () => observer.disconnect() };
  }

  it.each([
    ["words", "Send these words", false, false],
    ["a recording", "", true, false],
    ["words with a recording", "Keep these words", true, false],
    ["an uploaded file", "", false, true],
    ["words and a file with a recording", "Keep these words", true, true],
  ])("settles a send of %s when the page closes during the draft flush", async (_kind, body, recording, withFile) => {
    await mount();
    if (body) type(body);
    if (withFile) {
      drop(FILE.name);
      await vi.waitFor(() => expect(find(".composer-chip.ready")).not.toBeNull());
    }
    if (recording) recorder.move(READY);
    const params = { task_id: "task-1", body: recording ? "" : body };
    if (recording || withFile) params.attachments = [...(withFile ? [FILE] : []), ...(recording ? [VOICE] : [])];
    const closed = await closeDuringSend();
    try {
      await closed.finished;
      if (!recording) {
        await vi.waitFor(() => expect(sent().map(([, sent]) => sent)).toEqual([params]));
        await vi.waitFor(async () => expect(await storedDraft()).toEqual({ body: "" }));
      }
      await standInRecorder();
      await mount();
      await vi.waitFor(() => expect(field().value).toBe(recording ? body : ""));
      if (recording) {
        expect(sent()).toHaveLength(0);
        expect(recorder.state().phase).toBe("ready");
        if (withFile) await vi.waitFor(() => expect(find(".composer-chip.ready")).not.toBeNull());
        await canSend();
        send().click();
        await vi.waitFor(() => expect(recorder.state().phase).toBe("idle"));
        expect(sent().map(([, sent]) => sent)).toEqual([params]);
        expect(field().value).toBe(body);
      } else expect(sent()).toHaveLength(1);
      expect(closed.mutations).not.toHaveBeenCalled();
    } finally {
      closed.stop();
    }
  });

  it("keeps a newer draft when an earlier send finishes after remounting", async () => {
    const result = Promise.withResolvers();
    comments.mockReturnValueOnce(result.promise);
    await mount();
    type("Earlier comment");
    const closed = await closeDuringSend();
    try {
      await vi.waitFor(() => expect(sent()).toHaveLength(1));
      await standInRecorder();
      await mount();
      find("[data-task-composer]").requestSubmit();
      type("New unsent draft");
      await vi.waitFor(async () => expect(await storedDraft()).toEqual({ body: "New unsent draft" }));
      result.resolve({});
      await closed.finished;
      expect(await storedDraft()).toEqual({ body: "New unsent draft" });
      expect(sent().map(([, params]) => params.body)).toEqual(["Earlier comment"]);
      expect(field().value).toBe("New unsent draft");
      expect(closed.mutations).not.toHaveBeenCalled();
    } finally {
      result.resolve({});
      closed.stop();
    }
  });

  it("removes an acknowledged file from a reopened attachment tray", async () => {
    const result = Promise.withResolvers();
    comments.mockReturnValueOnce(result.promise);
    await mount();
    drop(FILE.name);
    await vi.waitFor(() => expect(find(".composer-chip.ready")).not.toBeNull());
    const closed = await closeDuringSend();
    try {
      await vi.waitFor(() => expect(sent()).toHaveLength(1));
      await standInRecorder();
      await mount();
      await vi.waitFor(() => expect(find(".composer-chip.ready")).not.toBeNull());
      find("[data-task-composer]").requestSubmit();
      result.resolve({});
      await closed.finished;
      await vi.waitFor(() => expect(find(".composer-chip.ready")).toBeNull());
      expect(sent().map(([, params]) => params.attachments)).toEqual([[FILE]]);
      expect(await storedDraft()).toEqual({ body: "" });
      expect(closed.mutations).not.toHaveBeenCalled();
    } finally {
      result.resolve({});
      closed.stop();
    }
  });

  it("asks for the microphone only when pressed, and only for a model that listens", async () => {
    model = "sol";
    await mount();
    await vi.waitFor(() => expect(mic().title).toBe("Sol can’t listen to recordings."));
    mic().click();
    expect(recorder.start).not.toHaveBeenCalled();
    expect(notifyError).toHaveBeenCalledWith("Sol can’t listen to recordings.");
    view.dispose();
    model = "astra";
    await standInRecorder();
    await mount();
    await canListen();
    expect(recorder.start).not.toHaveBeenCalled();
    mic().click();
    expect(recorder.start).toHaveBeenCalledOnce();
  });

  it("stops on the first press and sends only on the next, keeping the words as a draft", async () => {
    await mount();
    await canListen();
    type("A thought for later");
    recorder.move(RECORDING);
    expect(send().title).toBe("Stop recording");
    send().click();
    expect(recorder.stop).toHaveBeenCalled();
    expect(sent()).toEqual([]);
    recorder.move(READY);
    expect(sent()).toEqual([]);
    send().click();
    await vi.waitFor(() => expect(recorder.discard).toHaveBeenCalled());
    expect(sent().map(([, params]) => params)).toEqual([{ task_id: "task-1", body: "", attachments: [VOICE] }]);
    expect(field().value).toBe("A thought for later");
    expect(field().inert).toBe(false);
    await vi.waitFor(() => expect(send().disabled).toBe(false));
  });

  it("sends the files in the tray with the recording", async () => {
    await mount();
    await canListen();
    drop(FILE.name);
    await vi.waitFor(() => expect(send().disabled).toBe(false));
    recorder.move(READY);
    send().click();
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0][1]).toEqual({ task_id: "task-1", body: "", attachments: [FILE, VOICE] });
    await vi.waitFor(() => expect(send().disabled).toBe(true));
    expect(recorder.state().phase).toBe("idle");
  });

  it("sends nothing while the browser is still asking for the microphone", async () => {
    await mount();
    await canListen();
    type("Not yet");
    recorder.move({ phase: "requesting" });
    find("[data-task-composer]").requestSubmit();
    await new Promise((done) => setTimeout(done, 20));
    expect(sent()).toEqual([]);
    expect(field().value).toBe("Not yet");
  });

  it("keeps the recording and the words when the comment is refused", async () => {
    comments.mockRejectedValueOnce(new Error("task is archived"));
    await mount();
    await canListen();
    type("Still mine");
    recorder.move(READY);
    send().click();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith(expect.any(String), "task is archived"));
    expect(recorder.state().phase).toBe("ready");
    expect(field().value).toBe("Still mine");
    await vi.waitFor(() => expect(send().disabled).toBe(false));
  });

  it("holds a queued refusal's recording once, and lets go when its retry lands", async () => {
    let rows = [];
    const listeners = new Set();
    const service = {
      readOperations: () => rows,
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
      dismiss: vi.fn(async () => { rows = []; listeners.forEach((listener) => listener()); }),
    };
    comments.mockImplementationOnce(async (_params, { operationId, draft }) => {
      rows = [{ operationId, state: "failed", effect: "unapplied", owner: OWNER, draft, error: { message: "refused" } }];
      listeners.forEach((listener) => listener());
      throw new Error("refused");
    });
    await mount({ writeOperations: service });
    await canListen();
    recorder.move(READY);
    send().click();
    await vi.waitFor(() => expect(find('[data-write-action="retry"]')).not.toBeNull());
    await vi.waitFor(() => expect(send().disabled).toBe(false));
    expect(find("[data-comment-recovery]").textContent).toContain("voice-message.webm");
    expect(find(".composer-chip")).toBeNull();
    expect(recorder.state().phase).toBe("ready");
    find('[data-write-action="retry"]').click();
    await vi.waitFor(() => expect(service.dismiss).toHaveBeenCalled());
    expect(sent().map(([, params]) => params.attachments)).toEqual([[VOICE], [VOICE]]);
    expect(recorder.state().phase).toBe("idle");
  });
});
