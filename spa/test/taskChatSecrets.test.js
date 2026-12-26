// @vitest-environment jsdom
// Secrets on a reply in the task chat (#367). The chat is a second face on the
// task page's comment box, so most cases here open both: one staged draft, one
// attempt journal, and one record of what was sent.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { accountId, descriptor, deviceId, grant, projectId, taskId } from "./taskSecretFixtures.js";
import { columns, comment, task } from "./trackerWireFixture.js";
import { fakeRecorder, mockVoiceBrowser, READY } from "./voiceRecorderFake.js";

const runtime = vi.hoisted(() => ({ context: null, opening: null, greetings: new Set() }));
vi.mock("@build/secure-transport", async original => ({
  ...await original(),
  sealSecretUpload: vi.fn(async () => "synthetic sealed chat value"),
}));
vi.mock("../src/core/deviceContexts.js", async original => ({
  ...await original(),
  contextFor: () => runtime.context,
  captureDeviceGreeting: () => runtime.opening,
}));
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: listener => {
    runtime.greetings.add(listener);
    return () => runtime.greetings.delete(listener);
  },
  bridgeCapabilities: () => ({ tasks: { bodyPrecondition: true, secretAttachments: true } }),
  watchChanges: () => ({ dispose() {} }),
}));
vi.mock("../src/core/scopedSyncRuntime.js", () => ({
  lazyViewReadsEnabled: () => false, scopedSyncOwns: () => false, wakeScopedSync: async () => [],
}));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => true, reconnecting: () => true, moved: () => () => {} }),
}));

const OTHER_TASK = "task-other-fixture";
const raw = "synthetic chat input";
const attached = { secret_id: descriptor.secret_id, name: descriptor.name, scope: "project", ttl_seconds: null, expires_at: null };
const capabilities = { tasks: { secretAttachments: true, bodyPrecondition: true } };
const saved = task({ id: taskId, project_id: projectId });
const other = task({ id: OTHER_TASK, project_id: projectId });
const hold = () => new Promise(() => {});
const SEND = '[data-task-composer] button[type="submit"]';
const CHIP = `[data-task-composer] [data-secret-id="${descriptor.secret_id}"]`;
const PENDING = "[data-pending-task-comment]";

let host, surface, modules, call, result, shown;
const find = selector => host.querySelector(selector);
const field = () => find("[data-task-composer] textarea");
const writes = method => call.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
const shownElement = async selector => {
  await vi.waitFor(() => expect(find(selector)).toBeTruthy());
  return find(selector);
};
const refusal = (message, uncertain) => Object.assign(new Error(message), { uncertain });
const accepted = (id, over = {}) => ({ task: saved, comment: comment({ id, task_id: taskId, body: "", secrets: [attached], ...over }) });

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  localStorage.clear();
  document.head.innerHTML = `<meta name="build-account-id" content="${accountId}">`;
  document.body.innerHTML = '<main id="pane"></main>';
  host = document.querySelector("#pane");
  host.scrollTo = vi.fn();
  shown = true;
  const [app, cache, tracker, page, chat, support, form, metadata] = await Promise.all([
    import("../src/appState.js"), import("../src/core/localCache.js"), import("../src/core/trackerCache.js"),
    import("../src/core/trackerTaskPage.js"), import("../src/core/taskChat.js"),
    import("../src/core/secretSupport.js"), import("../src/core/taskSecretForm.js"),
    import("../src/core/secretMetadataCache.js"),
  ]);
  modules = { cache, tracker, page, chat, support, form, metadata };
  app.App.devices = [{ id: deviceId, transport_public_key_b64: "fixture-key" }];
  runtime.opening = { current: () => true, capabilities };
  result = Promise.withResolvers();
  call = vi.fn((method, params) => {
    if (method === "secrets.create") return Promise.resolve({
      ...descriptor, name: params.name, request_id: params.request_id, scope: params.scope, ttl_seconds: params.ttl_seconds,
    });
    if (method === "secrets.revoke") return Promise.resolve({
      ...descriptor, scope: writes("secrets.create").at(-1)?.scope ?? descriptor.scope, status: "revoked", revision: 2,
    });
    if (method === "tasks.comment") return result.promise;
    if (method === "tasks.attach") return Promise.resolve({ id: "file-1", name: "evidence.txt", path: "/store/file-1", mime: "text/plain" });
    return hold();
  });
  runtime.context = { active: () => true, deviceId, rpc: call, onModelCatalogChanged: () => () => {}, modelCatalog: async () => null };
  await support.rememberTaskSecretSupport(deviceId, capabilities);
  for (const row of [saved, other]) {
    await cache.writeCached(tracker.taskAddress(deviceId, projectId, row.id), { task: row, timeline: [] });
  }
  await cache.writeCached(tracker.tasksAddress(deviceId, projectId), { tasks: [saved, other], columns: columns() });
});

afterEach(() => {
  close();
  runtime.opening = null;
  runtime.context = null;
  runtime.greetings.clear();
});

function close() {
  surface?.dispose();
  surface = null;
  host.replaceChildren();
}

const MOUNT = {
  chat: options => modules.chat.mountTaskChat(host, options),
  page: options => modules.page.mountTaskPage(host, options),
};

function open(face = "chat", over = {}) {
  close();
  surface = MOUNT[face]({
    projectId, deviceId, projectKey: `${deviceId}|${projectId}`, taskId, callRpc: call, header: "single", shown: () => shown,
    catalog: () => ({ providers: [] }), refreshCatalog: async () => ({}), feed: () => ({ workspaces: [], items: [] }),
    navigate: vi.fn(), ...over,
  });
}

function type(value) {
  field().value = value;
  field().dispatchEvent(new Event("input", { bubbles: true }));
}

const secretOption = () => find('[data-task-composer] .composer-attach .splitmenu:not([hidden]) [data-action="secret"]');

async function openModal() {
  await vi.waitFor(() => {
    if (!secretOption()) find("[data-task-composer] .composer-attach .caret").click();
    expect(secretOption()).toBeTruthy();
  });
  secretOption().click();
  await vi.waitFor(() => expect(document.querySelector("#secret-value")).toBeTruthy());
  document.querySelector("#secret-key").value = descriptor.name;
  document.querySelector("#secret-value").value = raw;
  return document.querySelector("#secret-value");
}

async function stage() {
  const value = await openModal();
  document.querySelector("[data-secret-submit]").click();
  expect(value.value).toBe("");
  await shownElement(CHIP);
}

const journal = async (id = taskId) => (await modules.cache.readCached(modules.form.taskSecretFormAddress({
  accountId, deviceId, projectId, target: "comment", taskId: id,
})))?.value;

/** Everything this browser would keep, as one string. */
async function persisted() {
  const held = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })];
  for (const { name } of await indexedDB.databases()) {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    for (const store of database.objectStoreNames) {
      held.push(JSON.stringify(await new Promise((resolve, reject) => {
        const request = database.transaction(store, "readonly").objectStore(store).getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      })));
    }
    database.close();
  }
  return held.join("\n");
}

it("offers Secret in the reply's attach menu only when the machine takes task secrets", async () => {
  await modules.support.rememberTaskSecretSupport(deviceId, { tasks: { secretAttachments: false } });
  open();
  await vi.waitFor(() => expect(find("[data-task-composer] .composer-attach").hidden).toBe(false));
  find("[data-task-composer] .composer-attach .caret").click();
  expect(find('[data-task-composer] [data-action="secret"]')).toBeNull();
  await modules.support.rememberTaskSecretSupport(deviceId, capabilities);
  await vi.waitFor(() => expect(find('[data-task-composer] [data-action="secret"]')).toBeTruthy());
});

it("sends a secret-only reply, shows it pending, then as the filed comment, and keeps its value nowhere", async () => {
  open();
  await stage();
  await vi.waitFor(() => expect(find(SEND).disabled).toBe(false));
  find(SEND).click();
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(1));
  const [params] = writes("tasks.comment");
  expect(params).toMatchObject({ task_id: taskId, body: "", secret_ids: [descriptor.secret_id] });
  expect(params.draft_id).toBe(writes("secrets.create")[0].scope.draft_id);
  expect((await shownElement(PENDING)).textContent).toContain(descriptor.name);
  expect(find("[data-task-chat-empty]").hidden).toBe(true);
  // What is on its way cannot be changed under it.
  expect(field().readOnly).toBe(true);
  expect(find("[data-task-chat-mention]").disabled).toBe(true);
  expect(find("[data-task-comment-discard]").hidden).toBe(true);
  expect(find(SEND).disabled).toBe(true);

  result.resolve(accepted("comment-filed"));
  await shownElement('[data-task-chat-rows="comment-filed"]');
  await vi.waitFor(() => expect(find(PENDING)).toBeNull());
  await vi.waitFor(() => expect(find(CHIP)).toBeNull());
  await vi.waitFor(() => expect(field().readOnly).toBe(false));
  expect(find("[data-task-chat-mention]").disabled).toBe(false);
  const kept = await persisted() + document.documentElement.outerHTML + JSON.stringify(writes("tasks.comment"));
  expect(kept).not.toContain(raw);
  expect(kept).not.toContain("synthetic sealed chat value");
});

it("sends words, a mention, a file and a secret as one comment", async () => {
  open();
  await stage();
  type("Use this @agent:agent-1");
  const input = find('[data-task-composer] input[type="file"]');
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["evidence"], "evidence.txt", { type: "text/plain" })] });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(writes("tasks.attach")).toHaveLength(1));
  await vi.waitFor(() => expect(find(SEND).disabled).toBe(false));
  find(SEND).click();
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(1));
  expect(writes("tasks.comment")[0]).toMatchObject({
    body: "Use this @agent:agent-1", attachments: [{ id: "file-1" }], secret_ids: [descriptor.secret_id],
  });
  result.resolve(accepted("comment-filed", { body: "Use this @agent:agent-1" }));
  await shownElement('[data-task-chat-rows="comment-filed"]');
  await vi.waitFor(() => expect(field().value).toBe(""));
  expect(find("[data-task-composer] .composer-tray").children).toHaveLength(0);
});

it.each([["page", "chat"], ["chat", "page"]])("carries a reply and its secret from the %s to the %s", async (from, to) => {
  open(from);
  await stage();
  type("One draft in both places");
  await vi.waitFor(async () => expect(await persisted()).toContain("One draft in both places"));
  open(to);
  await shownElement(CHIP);
  await vi.waitFor(() => expect(field().value).toBe("One draft in both places"));
  await vi.waitFor(() => expect(find(SEND).disabled).toBe(false));
  find(SEND).click();
  await vi.waitFor(() => expect(writes("tasks.comment")).toEqual([expect.objectContaining({
    body: "One draft in both places", secret_ids: [descriptor.secret_id],
  })]));
  expect(writes("secrets.create")).toHaveLength(1);
});

it("holds a reply whose answer was lost and replays that exact request, on the page as in the chat", async () => {
  open();
  await stage();
  type("Did this land?");
  find(SEND).click();
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(1));
  const [params] = writes("tasks.comment");
  const loseAnswer = async () => {
    const lost = result;
    result = Promise.withResolvers();
    lost.reject(refusal("lost reply", true));
    await vi.waitFor(() => expect(find("[data-task-composer] [data-task-secret-retry]").hidden).toBe(false));
  };
  await loseAnswer();
  expect(find("[data-task-composer] [data-task-secret-form-status]").textContent).toContain("could not be confirmed");
  find("[data-task-composer] [data-task-secret-retry]").click();
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(2));
  await loseAnswer();
  open("page");
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(3));
  await loseAnswer();
  open();
  await shownElement(PENDING);
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(4));
  expect(new Set(writes("tasks.comment").map(sent => JSON.stringify(sent)))).toEqual(new Set([JSON.stringify(params)]));
  result.resolve(accepted("comment-filed", { body: "Did this land?" }));
  await shownElement('[data-task-chat-rows="comment-filed"]');
  await vi.waitFor(() => expect(field().value).toBe(""));
});

it("gives a refused reply back with its words and secret", async () => {
  open();
  await stage();
  type("My reply");
  find(SEND).click();
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(1));
  result.reject(refusal("Comment refused", false));
  await vi.waitFor(() => expect(find("[data-task-composer] [data-task-secret-form-status]").textContent).toContain("Comment refused"));
  expect((await journal()).attempt).toBeNull();
  expect(find(PENDING)).toBeNull();
  expect(field().value).toBe("My reply");
  expect(find(CHIP)).toBeTruthy();
  await vi.waitFor(() => expect(find(SEND).disabled).toBe(false));
});

it("queues a reply while the machine is away and sends it on the next greeting", async () => {
  open();
  await stage();
  runtime.opening = null;
  Object.assign(runtime.context, { offline: true, session: null });
  find(SEND).click();
  await shownElement(PENDING);
  expect(writes("tasks.comment")).toHaveLength(0);
  runtime.opening = { current: () => true, capabilities };
  for (const listener of runtime.greetings) listener(deviceId);
  await vi.waitFor(() => expect(writes("tasks.comment")).toEqual([(expect.objectContaining({ secret_ids: [descriptor.secret_id] }))]));
});

it("keeps a staged secret with its own task when the reader switches", async () => {
  open();
  await stage();
  open("chat", { taskId: OTHER_TASK });
  await vi.waitFor(() => expect(field().readOnly).toBe(false));
  type("A reply elsewhere");
  await vi.waitFor(() => expect(find(SEND).disabled).toBe(false));
  expect(find(CHIP)).toBeNull();
  find(SEND).click();
  await vi.waitFor(() => expect(writes("tasks.comment")).toEqual([{ task_id: OTHER_TASK, body: "A reply elsewhere" }]));
  expect(await journal(OTHER_TASK)).toBeUndefined();
  open();
  await shownElement(CHIP);
});

it("does not carry a secret still being typed into the task opened next, or into a hidden chat", async () => {
  open();
  let value = await openModal();
  open("chat", { taskId: OTHER_TASK });
  // The value goes at once; the sheet may still be leaving.
  expect(value.value).toBe("");
  await vi.waitFor(() => expect(document.querySelector("#secret-value")).toBeNull());

  open();
  value = await openModal();
  shown = false;
  surface.visibilityChanged();
  // The value goes at once; the sheet may still be leaving.
  expect(value.value).toBe("");
  await vi.waitFor(() => expect(document.querySelector("#secret-value")).toBeNull());
  expect(writes("secrets.create")).toHaveLength(0);
});

it("never sends the words alone when the chat closes before its saved secret was drawn", async () => {
  open();
  await stage();
  close();
  const ui = await import("../src/core/localUiState.js");
  const readSupport = vi.spyOn(modules.support, "readSecretSupport").mockImplementation(hold);
  const flush = Promise.withResolvers(), started = Promise.withResolvers();
  const watch = ui.watchUiState;
  const intercept = vi.spyOn(ui, "watchUiState").mockImplementation((address, ...options) => {
    const writer = watch(address, ...options);
    if (address.kind !== "ui-draft" || address.entityId !== taskId) return writer;
    return { ...writer, async flush() {
      started.resolve();
      await flush.promise;
      await writer.flush();
    } };
  });
  const sends = await import("../src/core/taskCommentSend.js");
  const dispatch = vi.spyOn(sends, "sendTaskWords");
  try {
    open();
    await vi.waitFor(() => expect(field().readOnly).toBe(false));
    type("Send only with the staged secret");
    expect(find(CHIP)).toBeNull();
    find(SEND).click();
    await started.promise;
    close();
    flush.resolve();
    await dispatch.mock.results[0].value;
    expect(writes("tasks.comment")).toEqual([]);
    expect((await journal()).attempt).toBeNull();
  } finally {
    flush.resolve();
    dispatch.mockRestore();
    intercept.mockRestore();
    readSupport.mockRestore();
  }
});

/** An agent that can listen holds the task, and the recorder is a stand-in. */
async function openForVoice(face) {
  mockVoiceBrowser();
  const [settings, recordings] = await Promise.all([
    import("../src/core/settingsRecords.js"), import("../src/core/voiceRecordings.js"),
  ]);
  const held = { ...saved, assignee: { kind: "agent", agent_id: "agent-1" } };
  await modules.cache.writeCached(modules.tracker.taskAddress(deviceId, projectId, taskId), { task: held, timeline: [] });
  await modules.cache.writeCached(settings.deviceModelsAddress(deviceId), {
    default_provider: "codex",
    providers: [{ id: "codex", label: "Codex", efforts: [], models: [{ id: "astra", label: "Astra", audio_input: true }] }],
  });
  const recorder = recordings.voiceRecorderFor(JSON.stringify([deviceId, projectId, taskId]), fakeRecorder);
  const projectKey = `${deviceId}|${projectId}`;
  open(face, { feed: () => ({
    workspaces: [{ id: "ws-1", workspace_id: "ws-1", name: "voice", projectKey, entity_id: "run-1" }],
    items: [{ kind: "branch", projectKey, run_id: "run-1", agents: [{ id: "agent-1", ordinal: 1, provider: "codex", model: "astra" }] }],
  }) });
  await vi.waitFor(() => expect(find(".composer-mic")?.getAttribute("aria-disabled")).toBe("false"));
  return recorder;
}

it.each(["chat", "page"])("sends a recording without the staged secret, which stays for the words beside it (%s)", async face => {
  const recorder = await openForVoice(face);
  await stage();
  type("Words for later");
  recorder.move(READY);
  await vi.waitFor(() => expect(find(SEND).disabled).toBe(false));
  find(SEND).click();
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(1));
  expect(writes("tasks.comment")[0]).toEqual({ task_id: taskId, body: "", attachments: [expect.objectContaining({ id: "file-1" })] });
  expect((await journal()).attempt).toBeNull();
  const recording = result;
  result = Promise.withResolvers();
  recording.resolve({});
  await vi.waitFor(() => expect(recorder.state().phase).toBe("idle"));
  await vi.waitFor(() => expect(field().readOnly).toBe(false));
  expect(find(CHIP)).toBeTruthy();
  expect(field().value).toBe("Words for later");

  await vi.waitFor(() => expect(find(SEND).disabled).toBe(false));
  find(SEND).click();
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(2));
  expect(writes("tasks.comment")[1]).toMatchObject({ body: "Words for later", secret_ids: [descriptor.secret_id] });
  expect(writes("tasks.comment")[1].attachments).toBeUndefined();
});

it("discards the draft and its secret together, once the reader agrees", async () => {
  open();
  expect(find("[data-task-comment-discard]").hidden).toBe(true);
  await stage();
  type("Never mind");
  find("[data-task-comment-discard]").click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Discard this comment?"));
  [...document.querySelectorAll("button")].filter(button => button.textContent === "Discard" && !host.contains(button)).at(-1).click();
  await vi.waitFor(() => expect(writes("secrets.revoke")).toHaveLength(1));
  await vi.waitFor(() => expect(find(CHIP)).toBeNull());
  await vi.waitFor(() => expect(field().value).toBe(""));
  expect(find("[data-task-comment-discard]").hidden).toBe(true);
});

it("draws a sent comment's secrets with their live status and revokes one from the chat", async () => {
  const sent = comment({ id: "comment-secret", task_id: taskId, body: "Here it is", secrets: [attached] });
  await modules.cache.writeCached(modules.tracker.taskAddress(deviceId, projectId, taskId), { task: saved, timeline: [sent] });
  const scope = { projectId, accountId, taskAttachments: true };
  await modules.cache.writeCached(modules.metadata.secretMetadataAddress(deviceId, scope), {
    secrets: [{ ...descriptor, scope: { kind: "task", project_id: projectId, task_id: taskId }, grant, status: "available" }],
  });
  open();
  const chip = await shownElement(`[data-task-chat-rows="comment-secret"] [data-task-secret-id="${descriptor.secret_id}"]`);
  await vi.waitFor(() => expect(find(`[data-task-secret-id="${descriptor.secret_id}"]`).textContent).toContain("Available"));
  expect(chip).toBeTruthy();
  find("[data-task-secret-revoke]").click();
  await vi.waitFor(() => expect(writes("secrets.revoke")).toEqual([expect.objectContaining({ secret_id: descriptor.secret_id })]));
});

it("takes no secret while its project is archived", async () => {
  let archived = false;
  open("chat", { readOnly: () => archived });
  await openModal();
  archived = true;
  document.querySelector("[data-secret-submit]").click();
  await vi.waitFor(async () => expect(find("[data-task-composer] [data-task-secret-form-status]").textContent).toContain("changed"));
  expect(writes("secrets.create")).toHaveLength(0);
});
