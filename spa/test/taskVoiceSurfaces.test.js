/** @vitest-environment jsdom */
// A voice message in the task's two reply boxes, the full page's and the
// conversation's: the same recording rules through each one's own send path.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, task as wireTask } from "./trackerWireFixture.js";
import { mockTaskViewport, useTaskViewport } from "./taskViewportFixture.js";
import { fakeRecorder, mockVoiceBrowser, READY, RECORDING } from "./voiceRecorderFake.js";
import { tileName } from "./composerTiles.js";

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
const connection = vi.hoisted(() => ({ session: null }));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => connection.session,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));

const PROJECT_KEY = "dev-1|proj-1";
const MODELS = { default_provider: "codex", providers: [{ id: "codex", label: "Codex", efforts: [], models: [
  { id: "astra", label: "Astra", audio_input: true }, { id: "sol", label: "Sol" },
] }] };
const VOICE = { name: "voice-message.webm", path: "/store/voice", mime: "audio/webm", size: 5 };
const FILE = { name: "shot.png", path: "/store/shot", mime: "image/png", size: 3 };
const SECOND_FILE = { ...FILE, name: "more.png", path: "/store/more" };
const OWNER = { kind: "task-comment", taskId: "task-1", projectId: "proj-1" };

/** On a busy computer the reply box needs longer than the usual second. */
const waitFor = (check) => vi.waitFor(check, { timeout: 10_000 });

const SURFACES = [
  ["the task page", "trackerTaskPage", "mountTaskPage", {
    navigate: vi.fn(), catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
  }],
  ["the task conversation", "taskChat", "mountTaskChat", {
    header: "single", backLabel: "Inbox", onBack: vi.fn(), onOpenInProject: vi.fn(), shown: () => true,
  }],
];

describe.each(SURFACES)("a voice message in %s", (_name, module, mountName, own) => {
  let host, call, view, recorder, model, comments, pauseDraftFlush, draftWatch, mountSurface, taskOver;
  const find = (selector) => host.querySelector(selector);
  const field = () => find("[data-task-composer] textarea");
  const send = () => find('[data-task-composer] button[type="submit"]');
  const mic = () => find(".composer-mic");
  const sent = () => call.mock.calls.filter(([method]) => method === "tasks.comment");
  const record = () => ({ task: wireTask({
    id: "task-1", project_id: "proj-1", number: 7, title: "Hear this", status: "in_progress",
    assignee: { kind: "agent", agent_id: "agent-1" }, ...taskOver,
  }), timeline: [] });
  const type = (value) => { field().value = value; field().dispatchEvent(new Event("input", { bubbles: true })); };
  const drop = (name, root = host) => {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files: [new File(["png"], name, { type: "image/png" })] } });
    root.querySelector("[data-task-composer]").dispatchEvent(event);
  };

  const mountOn = (root, mounter, options) => mounter(root, {
    deviceId: "dev-1", projectId: "proj-1", projectKey: PROJECT_KEY, taskId: "task-1", callRpc: call,
    feed: () => ({
      projects: [{ projectKey: PROJECT_KEY, projectRoster: { pinned_agent_id: "agent-1", agents: [{ id: "agent-1", ordinal: 1, provider: "codex", model }] } }],
      workspaces: [{ id: "ws-1", workspace_id: "ws-1", name: "voice", projectKey: PROJECT_KEY, entity_id: "run-1" }],
      items: [{ kind: "branch", projectKey: PROJECT_KEY, run_id: "run-1", agents: [{ id: "agent-1", ordinal: 1, provider: "codex", model }] }],
    }),
    ...options,
  });
  async function mountIn(root, mounter, options) {
    const mounted = mountOn(root, mounter, options);
    // The paperclip stands from the task's first paint, the microphone only where it can be used.
    await waitFor(() => {
      expect(root.querySelector(".composer-attach")?.hidden).toBe(false);
      expect(root.querySelector(".composer-mic").hidden).toBe(model !== "astra" && recorder.state().phase === "idle");
    });
    return mounted;
  }
  async function mount(over = {}) {
    view = await mountIn(host, mountSurface, { ...own, ...over });
  }
  /** A view that leaves forgets an idle recorder, so each mount needs one. */
  async function standInRecorder() {
    const { voiceRecorderFor } = await import("../src/core/voiceRecordings.js");
    recorder = voiceRecorderFor(JSON.stringify(["dev-1", "proj-1", "task-1"]), fakeRecorder);
  }
  const canListen = () => waitFor(() => expect(mic().getAttribute("aria-disabled")).toBe("false"));
  const canSend = () => waitFor(() => expect(send().disabled).toBe(false));
  async function storedDraft() {
    const { readUiRecord } = await import("../src/core/localUiStore.js");
    return (await readUiRecord({ deviceId: "dev-1", entityId: "task-1", kind: "ui-draft", sub: "tracker-task:proj-1" }))?.value;
  }

  /** The task as the cache has it, `over` its usual self. */
  async function holdTask(over = {}) {
    taskOver = over;
    const tracker = await import("../src/core/trackerCache.js");
    await tracker.writeTasksRecord("dev-1", "proj-1", tracker.tasksRecord([record().task], columns()));
    await tracker.writeTaskRecord("dev-1", "proj-1", "task-1", record());
  }

  beforeEach(async () => {
    vi.resetModules();
    pauseDraftFlush = null;
    connection.session = null;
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
      if (method === "tasks.attach") return [FILE, SECOND_FILE].find(file => file.name === params.filename) || VOICE;
      return method === "tasks.comment" ? comments(params, options) : {};
    });
    await holdTask();
    const { writeCached } = await import("../src/core/localCache.js");
    const { deviceModelsAddress } = await import("../src/core/settingsRecords.js");
    await writeCached(deviceModelsAddress("dev-1"), MODELS);
    await standInRecorder();
    // Load the surface in setup so the test budget measures the mounted flow.
    mountSurface = (await import(`../src/core/${module}.js`))[mountName];
  });
  afterEach(() => { view?.dispose(); view = null; draftWatch.mockRestore(); });

  function close() {
    view.dispose();
    view = null;
    host.replaceChildren();
  }

  const chips = (root = host) => [...root.querySelectorAll(".composer-chip.ready")];
  const waitForChips = (count, root = host) => waitFor(() => expect(chips(root)).toHaveLength(count));
  const draftAddress = { deviceId: "dev-1", entityId: "task-1", kind: "ui-draft", sub: "tracker-task:proj-1" };

  async function queueComments(onWrite) {
    const { draftWriteQueue } = await import("./draftQueueFixture.js");
    const queue = draftWriteQueue({ deviceId: "dev-1", methods: ["tasks.comment"], onWrite });
    comments.mockImplementation((params, options) => queue.submit("tasks.comment", params, options));
    await queue.bind();
    return queue;
  }

  it("keeps the recording and a late upload on the original task across a space switch", async () => {
    const { openSpace } = await import("../src/core/spaces.js");
    const upload = Promise.withResolvers();
    await mount();
    const reply = call.getMockImplementation();
    call.mockImplementation((method, ...args) => method === "tasks.attach" ? upload.promise : reply(method, ...args));
    type("private draft");
    const next = field().form.cloneNode(true);
    const nextField = next.querySelector("textarea");
    nextField.value = "different task";
    drop(FILE.name);
    await waitFor(() => expect(call.mock.calls.some(([method]) => method === "tasks.attach")).toBe(true));
    recorder.move(RECORDING);
    openSpace("other");
    close();
    expect(recorder.stop).toHaveBeenCalledOnce();
    host.append(next);
    recorder.move(READY);
    upload.resolve(FILE);
    await waitFor(async () => expect((await storedDraft())?.files?.[0].descriptor).toEqual(FILE));
    expect(nextField.value).toBe("different task");
    next.remove();
    openSpace("default");
    await mount();
    await waitForChips(1);
    expect(find("[data-voice=play]")).toBeTruthy();
    expect(sent()).toHaveLength(0);
  });

  it("sends new words during the recording and releases unknown files on Dismiss", async () => {
    const oldReply = Promise.withResolvers();
    const queue = await queueComments(params => params.body ? {} : oldReply.promise);
    try {
      await mount({ writeOperations: queue.service });
      drop(FILE.name);
      await waitForChips(1);
      recorder.move(READY);
      await canSend();
      send().click();
      await waitFor(() => expect(queue.raws).toHaveLength(1));
      await waitFor(() => expect(field().readOnly).toBe(false));
      type("New words");
      await canSend();
      send().click();
      await waitFor(() => expect(queue.raws.map(row => row.params)).toEqual([
        { task_id: "task-1", body: "", attachments: [FILE, VOICE] },
        { task_id: "task-1", body: "New words" },
      ]));

      await queue.bind("replacement-journal");
      const id = queue.raws[0].id;
      await waitFor(() => expect(queue.service.readOperations().find(row => row.operationId === id))
        .toMatchObject({ state: "outcome_unknown", unresolvedReason: "journal_changed" }));
      await waitFor(() => expect(field().value).toBe(""));
      expect(send().disabled).toBe(true);
      const dismiss = `[data-write-operation="${id}"] [data-write-action="dismiss"]`;
      await waitFor(() => expect(find(dismiss)).not.toBeNull());
      find(dismiss).click();
      await canSend();
      expect(tileName(chips()[0])).toBe(FILE.name);
      await queue.service.reconcile();
      expect(queue.raws).toHaveLength(2);
    } finally {
      oldReply.resolve({});
      await queue.service.close();
    }
  });

  it("sends a recording and its file as a reply, leaving the typed words behind", async () => {
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    const reply = { message_id: "tc-parent", author: "Ada", excerpt: "Say it aloud", selection: "selected" };
    await writeUiRecord(draftAddress, { body: "Later", reply });
    await mount();
    await waitFor(() => expect(find(".composer-reply")?.textContent).toContain("Say it aloud"));
    drop(FILE.name);
    await waitForChips(1);
    recorder.move(READY);
    await canSend();
    send().click();
    await waitFor(() => expect(sent()[0]?.[1]).toEqual({
      task_id: "task-1", body: "", attachments: [FILE, VOICE], reply_to: "tc-parent",
    }));
    await waitFor(() => expect(find(".composer-reply .reply-quote")).toBeNull());
    expect(field().value).toBe("Later");
    expect((await storedDraft()).reply).toBeUndefined();
  });

  it("releases a pre-admission recording claim with no row in the write queue", async () => {
    const file = { ...FILE, descriptor: FILE, status: "ready", draftFileId: "saved-file" };
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    await writeUiRecord(draftAddress, { body: "", files: [file], recordingSubmissions: { "never-queued": [file] } });
    const queue = await queueComments(() => ({}));
    try {
      await mount({ writeOperations: queue.service });
      await waitForChips(1);
      await canSend();
      expect(await queue.service.get("never-queued")).toBeUndefined();
      expect(queue.raws).toHaveLength(0);
      send().click();
      await waitFor(() => expect(queue.raws.map(row => row.params)).toEqual([
        { task_id: "task-1", body: "", attachments: [FILE] },
      ]));
    } finally {
      await queue.service.close();
    }
  });

  it("keeps every word when an older tab replaces a draft without ranges during a send", async () => {
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    await writeUiRecord(draftAddress, { body: "hello" });
    const result = Promise.withResolvers();
    comments.mockReturnValueOnce(result.promise);
    await mount();
    await waitFor(() => expect(field().value).toBe("hello"));
    await canSend();
    send().click();
    await waitFor(() => expect(sent()).toHaveLength(1));
    await writeUiRecord(draftAddress, { body: "good morning everyone" });
    result.resolve({});
    await waitFor(() => expect(field().value).toBe("good morning everyone"));
    expect((await storedDraft()).body).toBe("good morning everyone");
  });

  it.each([
    ["plain text", "hello"],
    ["a trailing newline", "hello\n"],
    ["a trailing space", "hello "],
    ["a leading space", " hello"],
  ])("clears a sent draft from the released app with %s", async (_kind, body) => {
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    const queue = await queueComments(() => ({}));
    const operationId = crypto.randomUUID();
    try {
      // The released app saved the typed body and queued the trimmed body.
      await writeUiRecord(draftAddress, { body, submittedOperationId: operationId });
      await queue.submit("tasks.comment", { task_id: "task-1", body: "hello" }, {
        operationId, owner: OWNER, draft: { body: "hello", attachments: [], files: [] },
      });
      queue.confirm(operationId, { state: "succeeded" });
      await waitFor(async () => expect((await queue.service.get(operationId))?.state).toBe("succeeded"));

      await mount({ writeOperations: queue.service });
      await waitFor(async () => expect((await storedDraft()).submittedOperationId).toBeUndefined());
      expect((await storedDraft()).body).toBe("");
      await waitFor(() => expect(field().value).toBe(""));
      expect(send().disabled).toBe(true);
      expect(queue.raws).toHaveLength(1);
    } finally {
      await queue.service.close();
    }
  });

  it.each(["succeeded", "failed"])("reconciles an uploaded file from the durable recording in a new view: %s", async (status) => {
    const result = Promise.withResolvers();
    const queue = await queueComments(() => ({}));
    const { service } = queue;
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    const reply = { message_id: "tc-parent", author: "Ada", excerpt: "Say it aloud", selection: "voice" };
    await writeUiRecord(draftAddress, { body: "", reply });
    comments.mockImplementationOnce((params, options) => {
      void queue.submit("tasks.comment", params, options).catch(() => {});
      return result.promise;
    });
    await mount({ writeOperations: service });
    drop(FILE.name);
    await waitForChips(1);
    recorder.move(READY);
    await canSend();
    send().click();
    await waitFor(() => expect(queue.raws).toHaveLength(1));
    const { id: operationId } = queue.raws[0];
    expect((await storedDraft()).recordingSubmissions[operationId]).toEqual([
      expect.objectContaining({ descriptor: FILE }),
    ]);

    await waitFor(async () => expect((await storedDraft()).reply).toBeUndefined());
    // The new view must settle from the journal while the original caller's
    // reply is still blocked.
    close();
    recorder.discard();
    await standInRecorder();
    try {
      await mount({ writeOperations: service });
      await waitForChips(1);
      await waitFor(async () => expect((await service.get(operationId))?.state).toBe("accepted"));
      queue.confirm(operationId, status === "succeeded" ? { state: status } : {
        state: status, effect: "unapplied", error: { code: "refused", message: "Refused after acceptance" },
      });
      await waitFor(() => expect(send().disabled).toBe(status === "succeeded"));
      await waitForChips(status === "succeeded" ? 0 : 1);
      expect(sent()).toHaveLength(1);
    } finally {
      if (status === "succeeded") result.resolve({});
      else result.reject(new Error("Refused"));
      await service.close();
    }
  });

  it.each(["reopened", "second open", "single"])("drops an acknowledged file before Send can reuse the %s tray", async (layout) => {
    const result = Promise.withResolvers();
    comments.mockReturnValueOnce(result.promise);
    await mount();
    drop(FILE.name);
    await waitForChips(1);
    recorder.move(READY);
    await canSend();
    send().click();
    await waitFor(() => expect(sent()).toHaveLength(1));
    let otherView;
    let reading = host;
    if (layout === "reopened") {
      close();
      await mount();
    } else if (layout === "second open") {
      reading = document.body.appendChild(document.createElement("div"));
      reading.scrollTo = vi.fn();
      useTaskViewport(reading);
      const [, source, name, options] = SURFACES.find(([, source]) => source !== module);
      const otherMounter = (await import(`../src/core/${source}.js`))[name];
      otherView = await mountIn(reading, otherMounter, options);
    }
    await waitForChips(1, reading);
    const setTimer = globalThis.setTimeout;
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation((work, delay, ...args) =>
      setTimer(work, delay === 180 ? 60_000 : delay, ...args));
    const textarea = reading.querySelector("[data-task-composer] textarea");
    const typeInView = () => {
      textarea.value = "Thank you";
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    };
    try {
      if (layout !== "single") typeInView();
      result.resolve({});
      if (layout === "single") {
        await waitFor(() => expect(textarea.readOnly).toBe(false));
        expect(chips()).toHaveLength(0);
        typeInView();
      }
      await waitForChips(0, reading);
      await waitFor(() => {
        reading.querySelector("[data-task-composer]").requestSubmit();
        expect(sent().map(([, params]) => params)).toEqual([
          { task_id: "task-1", body: "", attachments: [FILE, VOICE] },
          { task_id: "task-1", body: "Thank you" },
        ]);
      });
    } finally {
      result.resolve({});
      timers.mockRestore();
      otherView?.dispose();
    }
  });

  it("keeps newer words and an unsent file when a recording finishes after close", async () => {
    const result = Promise.withResolvers();
    comments.mockReturnValueOnce(result.promise);
    await mount();
    type("Unsent words");
    drop(FILE.name);
    await waitForChips(1);
    recorder.move(READY);
    await canSend();
    send().click();
    await waitFor(() => expect(sent().map(([, params]) => params.attachments)).toEqual([[FILE, VOICE]]));
    close();
    await mount();
    await waitForChips(1);
    drop(SECOND_FILE.name);
    type("Newer words");
    await waitForChips(2);
    await waitFor(async () => expect((await storedDraft()).files).toHaveLength(2));
    result.resolve({});
    await waitForChips(1);
    expect(field().value).toBe("Newer words");
    await canSend();
    send().click();
    await waitFor(() => expect(sent().map(([, params]) => params)).toEqual([
      { task_id: "task-1", body: "", attachments: [FILE, VOICE] },
      { task_id: "task-1", body: "Newer words", attachments: [SECOND_FILE] },
    ]));
  });

  it.each([
    ["a different file", SECOND_FILE],
    ["an identical file attached again", FILE],
  ])("clears sent words in two open views while keeping %s", async (_kind, unsentFile) => {
    await mount();
    const resume = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const otherHost = document.body.appendChild(document.createElement("div"));
    otherHost.scrollTo = vi.fn();
    useTaskViewport(otherHost);
    const [, source, name, options] = SURFACES.find(([, source]) => source !== module);
    const otherMounter = (await import(`../src/core/${source}.js`))[name];
    const otherView = await mountIn(otherHost, otherMounter, options);
    try {
      drop(FILE.name, otherHost);
      await waitForChips(1);
      type("Shared words");
      pauseDraftFlush = async (saving) => {
        await saving;
        entered.resolve();
        await resume.promise;
      };
      await canSend();
      send().click();
      await entered.promise;
      // The file on its way has left both trays, and the new one is in both.
      await waitForChips(0, otherHost);
      drop(unsentFile.name, otherHost);
      await waitForChips(1);
      pauseDraftFlush = null;
      resume.resolve();
      await waitFor(() => expect(sent().map(([, params]) => params)).toEqual([
        { task_id: "task-1", body: "Shared words", attachments: [FILE] },
      ]));
      await waitFor(() => expect([field().value, otherHost.querySelector("textarea").value]).toEqual(["", ""]));
      await waitForChips(1);
      await waitForChips(1, otherHost);
      expect(tileName(chips()[0])).toBe(unsentFile.name);
      expect(tileName(chips(otherHost)[0])).toBe(unsentFile.name);
    } finally {
      resume.resolve();
      otherView.dispose();
      otherHost.remove();
    }
  });

  it("removes a sent file from words typed after reopening during the flush", async () => {
    const resume = Promise.withResolvers();
    const entered = Promise.withResolvers();
    await mount();
    type("Earlier words");
    drop(FILE.name);
    await waitForChips(1);
    pauseDraftFlush = async (saving) => {
      await saving;
      entered.resolve();
      await resume.promise;
    };
    await canSend();
    send().click();
    await entered.promise;
    close();
    await standInRecorder();
    await mount();
    await waitForChips(0);
    expect(field().value).toBe("");
    type("New unsent words");
    try {
      // The saved draft keeps what was sent until the send is admitted.
      await waitFor(async () => expect((await storedDraft()).body).toContain("New unsent words"));
      pauseDraftFlush = null;
      resume.resolve();
      await waitFor(() => expect(sent().map(([, params]) => params)).toEqual([
        { task_id: "task-1", body: "Earlier words", attachments: [FILE] },
      ]));
      await waitFor(async () => expect(await storedDraft()).toMatchObject({ body: "New unsent words" }));
      expect((await storedDraft()).files || []).toEqual([]);
      await waitForChips(0);
      expect(field().value).toBe("New unsent words");
    } finally {
      resume.resolve();
    }
  });

  it("clears an acknowledged legacy comment after a reconnect", async () => {
    const result = Promise.withResolvers();
    comments.mockReturnValueOnce(result.promise);
    await mount();
    type("Already sent on the prior session");
    await canSend();
    send().click();
    await waitFor(() => expect(sent()).toHaveLength(1));
    close();
    connection.session = {};
    await standInRecorder();
    await mount();
    await waitFor(() => expect(find("[data-pending-task-comment]").textContent).toContain("Already sent on the prior session"));
    expect(field().value).toBe("");
    result.resolve({});
    await waitFor(async () => expect((await storedDraft()).body).toBe(""));
    expect(field().value).toBe("");
    expect(sent()).toHaveLength(1);
  });

  async function closeDuringSend() {
    const pending = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const flushed = Promise.withResolvers();
    pauseDraftFlush = async (saving) => {
      entered.resolve();
      await pending.promise;
      await saving;
      flushed.resolve();
    };
    const form = find("[data-task-composer]");
    await canSend();
    form.requestSubmit();
    await entered.promise;
    form.requestSubmit();
    close();
    const mutations = vi.fn();
    const observer = new MutationObserver(mutations);
    observer.observe(form, { attributes: true, childList: true, characterData: true, subtree: true });
    pauseDraftFlush = null;
    pending.resolve();
    return { flushed: flushed.promise, mutations, stop: () => observer.disconnect() };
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
      await waitFor(() => expect(find(".composer-chip.ready")).not.toBeNull());
    }
    if (recording) recorder.move(READY);
    const params = { task_id: "task-1", body: recording ? "" : body };
    if (recording || withFile) params.attachments = [...(withFile ? [FILE] : []), ...(recording ? [VOICE] : [])];
    const closed = await closeDuringSend();
    try {
      await closed.flushed;
      if (!recording) {
        await waitFor(() => expect(sent().map(([, sent]) => sent)).toEqual([params]));
        await waitFor(async () => expect(await storedDraft()).toMatchObject({ body: "" }));
      }
      await standInRecorder();
      await mount();
      await waitFor(() => expect(field().value).toBe(recording ? body : ""));
      if (recording) {
        expect(sent()).toHaveLength(0);
        expect(recorder.state().phase).toBe("ready");
        if (withFile) await waitFor(() => expect(find(".composer-chip.ready")).not.toBeNull());
        await canSend();
        send().click();
        await waitFor(() => expect(recorder.state().phase).toBe("idle"));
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
      await waitFor(() => expect(sent()).toHaveLength(1));
      await standInRecorder();
      await mount();
      find("[data-task-composer]").requestSubmit();
      type("New unsent draft");
      await waitFor(async () => expect((await storedDraft()).body).toContain("New unsent draft"));
      result.resolve({});
      await waitFor(async () => expect(await storedDraft()).toMatchObject({ body: "New unsent draft" }));
      expect(field().value).toBe("New unsent draft");
      await waitFor(() => {
        find("[data-task-composer]").requestSubmit();
        expect(sent().map(([, params]) => params.body)).toEqual(["Earlier comment", "New unsent draft"]);
      });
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
    await waitFor(() => expect(find(".composer-chip.ready")).not.toBeNull());
    const closed = await closeDuringSend();
    try {
      await waitFor(() => expect(sent()).toHaveLength(1));
      await standInRecorder();
      await mount();
      await waitFor(() => expect(find("[data-pending-task-comment]")).not.toBeNull());
      expect(find(".composer-chip.ready")).toBeNull();
      find("[data-task-composer]").requestSubmit();
      result.resolve({});
      await waitFor(async () => expect((await storedDraft()).files || []).toEqual([]));
      expect(find(".composer-chip.ready")).toBeNull();
      expect(sent().map(([, params]) => params.attachments)).toEqual([[FILE]]);
      expect(await storedDraft()).toMatchObject({ body: "" });
      expect(closed.mutations).not.toHaveBeenCalled();
    } finally {
      result.resolve({});
      closed.stop();
    }
  });

  it("asks for the microphone only when pressed, and only for a model that listens", async () => {
    model = "sol";
    await mount();
    await waitFor(() => expect(mic().title).toBe("Recordings can’t reach Sol through Codex."));
    expect(mic().hidden).toBe(true);
    mic().click();
    expect(recorder.start).not.toHaveBeenCalled();
    view.dispose();
    model = "astra";
    await standInRecorder();
    await mount();
    await canListen();
    expect(mic().hidden).toBe(false);
    expect(recorder.start).not.toHaveBeenCalled();
    mic().click();
    expect(recorder.start).toHaveBeenCalledOnce();
  });

  it("stops with the recording's own button and sends only with Send, keeping the words as a draft", async () => {
    await mount();
    await canListen();
    type("A thought for later");
    recorder.move(RECORDING);
    expect(send().disabled).toBe(true);
    find("[data-task-composer]").requestSubmit();
    expect(recorder.stop).not.toHaveBeenCalled();
    find('[aria-label="Stop recording"]').click();
    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(sent()).toEqual([]);
    recorder.move(READY);
    expect(sent()).toEqual([]);
    send().click();
    await waitFor(() => expect(recorder.discard).toHaveBeenCalled());
    expect(sent().map(([, params]) => params)).toEqual([{ task_id: "task-1", body: "", attachments: [VOICE] }]);
    expect(field().value).toBe("A thought for later");
    expect(field().inert).toBe(false);
    await waitFor(() => expect(send().disabled).toBe(false));
  });

  it("marks a selected reply as a kept draft when the task finishes before recording", async () => {
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    const reply = { message_id: "tc-parent", author: "Ada", excerpt: "Say it aloud", selection: "selected" };
    await writeUiRecord(draftAddress, { body: "", reply });
    await mount();
    await waitFor(() => expect(find(".composer-reply")?.textContent).toContain("Say it aloud"));

    await holdTask({ status: "done" });
    await waitFor(() => expect(find("[data-draft-kept]")?.hidden).toBe(false));
    await holdTask();
    await canListen();
    expect(find(".composer-reply")?.textContent).toContain("Say it aloud");
    expect((await storedDraft()).reply).toEqual(reply);
  });

  it("stops and keeps an active recording when the task finishes", async () => {
    await mount();
    await canListen();
    type("A thought for later");
    recorder.stop.mockImplementationOnce(async () => recorder.move(READY));
    recorder.move(RECORDING);

    await holdTask({ status: "done" });
    await waitFor(() => expect(recorder.stop).toHaveBeenCalledOnce());
    expect(recorder.state().recording).toBe(READY.recording);
    expect(recorder.discard).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
    expect(field().value).toBe("A thought for later");

    await holdTask();
    await canSend();
    send().click();
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0][1].attachments).toEqual([VOICE]);
  });

  it("cancels a pending microphone request when the task finishes", async () => {
    await mount();
    await canListen();
    recorder.move({ phase: "requesting" });

    await holdTask({ status: "closed" });
    await waitFor(() => expect(recorder.discard).toHaveBeenCalledOnce());
    expect(recorder.state().phase).toBe("idle");
    mic().click();
    expect(recorder.start).not.toHaveBeenCalled();
  });

  it("pauses playback and keeps the recording when the task finishes", async () => {
    await mount();
    await canListen();
    recorder.move(READY);

    await holdTask({ status: "done" });
    await waitFor(() => expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce());
    expect(recorder.state().recording).toBe(READY.recording);
    expect(recorder.discard).not.toHaveBeenCalled();
  });

  it("sends the files in the tray with the recording", async () => {
    await mount();
    await canListen();
    drop(FILE.name);
    await waitFor(() => expect(send().disabled).toBe(false));
    recorder.move(READY);
    send().click();
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0][1]).toEqual({ task_id: "task-1", body: "", attachments: [FILE, VOICE] });
    await waitFor(() => expect(recorder.state().phase).toBe("idle"));
    expect(send().disabled).toBe(true);
    expect(chips()).toHaveLength(0);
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
    await waitFor(() => expect(notifyError).toHaveBeenCalledWith(expect.any(String), "task is archived"));
    expect(recorder.state().phase).toBe("ready");
    expect(field().value).toBe("Still mine");
    await waitFor(() => expect(send().disabled).toBe(false));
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
    await waitFor(() => expect(find('[data-write-action="retry"]')).not.toBeNull());
    await waitFor(() => expect(send().disabled).toBe(false));
    expect(find("[data-comment-recovery]").textContent).toContain("voice-message.webm");
    expect(find(".composer-chip")).toBeNull();
    expect(recorder.state().phase).toBe("ready");
    find('[data-write-action="retry"]').click();
    await waitFor(() => expect(service.dismiss).toHaveBeenCalled());
    expect(sent().map(([, params]) => params.attachments)).toEqual([[VOICE], [VOICE]]);
    expect(recorder.state().phase).toBe("idle");
  });

  describe("while this machine turns recordings into text", () => {
    /** The settings and the method list as a greeting leaves them. */
    async function transcribes(mode) {
      const { rememberDeviceMethodSupport } = await import("../src/core/deviceMethodSupport.js");
      const { writeCached } = await import("../src/core/localCache.js");
      const { transcriptionAddress } = await import("../src/core/transcriptionSettings.js");
      await writeCached(transcriptionAddress("dev-1"), { mode, ready: true });
      await rememberDeviceMethodSupport("dev-1", ["transcription.settings", "transcription.start"]);
    }
    const forgetModels = async () => {
      const { writeCached } = await import("../src/core/localCache.js");
      const { deviceModelsAddress } = await import("../src/core/settingsRecords.js");
      await writeCached(deviceModelsAddress("dev-1"), null);
    };
    const AGENT = { kind: "agent", agent_id: "agent-1" };
    const HOLDERS = [
      ["an agent that takes no audio", AGENT, "sol"], ["an agent that takes audio", AGENT, "astra"],
      ["the project agent", { kind: "project_agent" }, "sol"], ["the user", { kind: "user" }, "sol"], ["nobody", null, "sol"],
    ];
    const CASES = HOLDERS.flatMap(([holder, assignee, held]) => ["when_needed", "always"]
      .flatMap((mode) => [true, false].map((listed) => ({ holder, assignee, held, mode, listed }))));

    it.each(CASES)("offers the microphone on a task held by $holder ($mode, models listed: $listed)", async ({ assignee, held, mode, listed }) => {
      await holdTask({ assignee });
      model = held;
      await transcribes(mode);
      if (!listed) await forgetModels();
      view = mountOn(host, mountSurface, own);
      await waitFor(() => expect(mic()?.hidden).toBe(false));
      await canListen();
      // And it stays, once the task and the models have been read again.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect([mic().hidden, mic().getAttribute("aria-disabled")]).toEqual([false, "false"]);
    });

    it("offers none on a finished task", async () => {
      await holdTask({ status: "done", state: "done" });
      await transcribes("always");
      view = mountOn(host, mountSurface, own);
      await waitFor(() => expect(host.textContent).toContain("Hear this"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(host.querySelector(".composer-mic:not([hidden])")).toBeNull();
    });

    it("keeps an in-flight transcription until the task reopens", async () => {
      await transcribes("always");
      const result = Promise.withResolvers();
      const { recordingTextFor } = await import("../src/core/recordingText.js");
      const text = recordingTextFor(recorder, () => result.promise);
      await mount();
      await canListen();
      type("My note:");
      recorder.move(READY);
      await waitFor(() => expect(text.state().phase).toBe("working"));

      await holdTask({ status: "done" });
      await waitFor(() => expect(field().readOnly).toBe(true));
      result.resolve("Keep this for later.");
      await waitFor(() => expect(text.state().phase).toBe("done"));
      expect(field().value).toBe("My note:");
      expect(recorder.state().recording).toBe(READY.recording);

      await holdTask();
      await waitFor(() => expect(field().value).toBe("My note: Keep this for later."));
      expect(recorder.state().phase).toBe("idle");
      expect(sent()).toEqual([]);
    });
  });
});
