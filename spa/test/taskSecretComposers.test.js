// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createHash } from "node:crypto";
import { accountId, descriptor, deviceId, projectId, taskId } from "./taskSecretFixtures.js";
import { columns, task, comment } from "./trackerWireFixture.js";
import { chooseTaskAction } from "./taskHeaderControls.js";
import { tileNames } from "./composerTiles.js";

const runtime = vi.hoisted(() => ({ context: null, opening: null, greetings: new Set() }));
vi.mock("@build/secure-transport", async original => ({
  ...await original(),
  sealSecretUpload: vi.fn(async () => "synthetic sealed composer value"),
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

const body = "Original\r\nbody";
const savedRef = { secret_id: "sec_saved", name: "SAVED", scope: "project", ttl_seconds: null, expires_at: null };
const attached = { secret_id: descriptor.secret_id, name: descriptor.name, scope: "project", ttl_seconds: null, expires_at: null };
const saved = task({ id: taskId, project_id: projectId, body, secrets: [savedRef] });
const capabilities = { tasks: { secretAttachments: true, bodyPrecondition: true } };
const raw = "synthetic composer input";
const hold = () => new Promise(() => {});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, refuse) => { resolve = done; reject = refuse; });
  return { promise, resolve, reject };
};

let host, mounted, modules, call, result;
const find = selector => host.querySelector(selector);
const writes = method => call.mock.calls.filter(([name]) => name === method).map(([, params]) => params);

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.head.innerHTML = `<meta name="build-account-id" content="${accountId}">`;
  document.body.innerHTML = '<main id="pane"></main>';
  host = document.querySelector("#pane");
  host.scrollTo = vi.fn();
  const [app, cache, tracker, page, pane, secret, checklist] = await Promise.all([
    import("../src/appState.js"), import("../src/core/localCache.js"), import("../src/core/trackerCache.js"),
    import("../src/core/trackerTaskPage.js"), import("../src/core/trackerTasksPane.js"),
    import("../src/core/secretSupport.js"), import("../src/core/taskChecklistSupport.js"),
  ]);
  modules = { cache, tracker, page, pane };
  app.App.devices = [{ id: deviceId, transport_public_key_b64: "fixture-key" }];
  runtime.opening = { current: () => true, capabilities };
  result = deferred();
  call = vi.fn((method, params) => {
    if (method === "secrets.create") return Promise.resolve({
      ...descriptor, name: params.name, request_id: params.request_id, scope: params.scope, ttl_seconds: params.ttl_seconds,
      secret_id: params.name === descriptor.name ? descriptor.secret_id : "sec_second_fixture",
    });
    if (method === "secrets.revoke") return Promise.resolve({
      ...descriptor, scope: writes("secrets.create").at(-1).scope, status: "revoked", revision: 2,
    });
    if (["tasks.create", "tasks.update", "tasks.comment"].includes(method)) return result.promise;
    if (method === "tasks.attach") return Promise.resolve({ id: "file-1", name: "evidence.txt", mime: "text/plain" });
    return hold();
  });
  runtime.context = { active: () => true, deviceId, rpc: call, onModelCatalogChanged: () => () => {}, modelCatalog: async () => null };
  await secret.rememberTaskSecretSupport(deviceId, capabilities);
  await checklist.rememberTaskChecklistSupport(deviceId, capabilities);
  await cache.writeCached(tracker.taskAddress(deviceId, projectId, taskId), { task: saved, timeline: [] });
  await cache.writeCached(tracker.tasksAddress(deviceId, projectId), { tasks: [saved], columns: columns() });
});

afterEach(() => {
  mounted?.dispose();
  mounted = null;
  runtime.opening = null;
  runtime.context = null;
  runtime.greetings.clear();
});

function mount(target) {
  const options = { projectId, deviceId, projectKey: `${deviceId}|${projectId}`, taskId, callRpc: call,
    catalog: () => ({ providers: [] }), refreshCatalog: async () => ({}),
    feed: () => ({ workspaces: [], items: [] }), navigate: vi.fn() };
  mounted = target === "new_body" ? modules.pane.mountTasksPane(host, options) : modules.page.mountTaskPage(host, options);
}

function type(field, value) {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

const shown = async selector => {
  await vi.waitFor(() => expect(find(selector)).toBeTruthy());
  return find(selector);
};

/** Reopening a saved draft draws its chip, then locks the composer while the
 * draft is rechecked. Send is ready only once that lock lifts. The lock is
 * short enough to fall between two polls, so it is observed. */
function watchComposerRecovery() {
  let locked = false;
  const observer = new MutationObserver(() => { locked ||= Boolean(find("#task-comment")?.readOnly); });
  observer.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ["readonly"] });
  return async () => {
    const send = '[data-task-composer] button[type="submit"]';
    try {
      await vi.waitFor(() => expect({ locked, sendDisabled: find(send)?.disabled }).toEqual({ locked: true, sendDisabled: false }));
    } finally {
      observer.disconnect();
    }
    return find(send);
  };
}

async function stage(target, secondName) {
  if (target === "new_body") {
    (await shown("[data-task-new]")).click();
    type(await shown("#task-new-summary"), "Secret filing");
    (await shown("#task-new-bodyattach .caret")).click();
  } else if (target === "body") {
    await shown("button[data-task-more]");
    chooseTaskAction(host, "edit-body");
    (await shown("[data-task-body-secret]:not([hidden])")).click();
  } else {
    (await shown("#task-commentattach .caret")).click();
  }
  if (target !== "body") {
    (await shown('.composer-attach .splitmenu:not([hidden]) [data-action="secret"]')).click();
  }
  await vi.waitFor(() => expect(document.querySelector("#secret-value")).toBeTruthy());
  const value = document.querySelector("#secret-value");
  document.querySelector("#secret-key").value = descriptor.name;
  value.value = raw;
  if (secondName) {
    document.querySelector("[data-secret-add]").click();
    const [, second] = document.querySelectorAll("[data-secret-row]");
    second.querySelector('[name="secret-key"]').value = secondName;
    second.querySelector('[name="secret-value"]').value = "second synthetic task value";
    second.querySelector("[data-expiry-clock]").click();
    second.querySelector('[data-expiry-choice="3600"]').click();
  }
  document.querySelector("[data-secret-submit]").click();
  expect(value.value).toBe("");
  expect(value.type).toBe("password");
  await shown('[data-secret-id="sec_fixture"]');
}

it("files a cache-backed pending task and replaces its local ID on acceptance", async () => {
  mount("new_body");
  await stage("new_body");
  find("[data-compose-file]").click();
  await vi.waitFor(() => expect(writes("tasks.create")).toHaveLength(1));
  const [params] = writes("tasks.create");
  expect(params).toMatchObject({ title: "Secret filing", secret_ids: [attached.secret_id] });
  expect(params.draft_id).toBe(writes("secrets.create")[0].scope.draft_id);
  const pending = await shown("[data-pending-task-create]");
  expect(pending.textContent).toContain("Secret filing");
  expect(pending.textContent).toContain(descriptor.name);
  type(find("[data-task-search]"), params.title);
  result.resolve({ task: task({ id: "task-filed", project_id: projectId, title: params.title, secrets: [attached] }) });
  await shown('[data-task="task-filed"]');
  await vi.waitFor(() => expect(find("[data-pending-task-create]")).toBeNull());
});

it("sends the original body hash and ordered refs and rolls back only the refused edit", async () => {
  mount("body");
  await stage("body");
  type(find("[data-task-body-draft]"), "Edited body");
  find("[data-task-body-save]").click();
  await vi.waitFor(() => expect(writes("tasks.update")).toHaveLength(1));
  const [params] = writes("tasks.update");
  expect(params).toMatchObject({ expected_body_hash: createHash("sha256").update(body).digest("hex"),
    expected_secret_ids: [savedRef.secret_id], secret_ids: [savedRef.secret_id, attached.secret_id] });
  expect((await shown("[data-pending-task-body]")).textContent).toContain(descriptor.name);
  result.reject(Object.assign(new Error("Edit refused"), { uncertain: false }));
  await vi.waitFor(() => expect(find("[data-task-body-error]").textContent).toContain("Edit refused"));
  expect(find("[data-pending-task-body]")).toBeNull();
  expect(find("[data-task-body-draft]").value).toBe("Edited body");
  expect(find('[data-secret-id="sec_fixture"]')).toBeTruthy();
});

it("keeps a secret-only comment pending after reply loss and replays the exact request on reload", async () => {
  mount("comment");
  await stage("comment");
  find('[data-task-composer] button[type="submit"]').click();
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(1));
  const [params] = writes("tasks.comment");
  expect(params).toMatchObject({ body: "", secret_ids: [attached.secret_id] });
  const local = await shown("[data-pending-task-comment]");
  expect(local.textContent).toContain(descriptor.name);
  expect((await journal("comment")).attempt.params).toEqual(params);
  result.reject(Object.assign(new Error("lost reply"), { uncertain: true }));
  await vi.waitFor(() => expect(find("[data-task-composer] [data-task-secret-retry]")?.hidden).toBe(false));
  mounted.dispose();
  host.replaceChildren();
  result = deferred();
  mount("comment");
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(2));
  expect(writes("tasks.comment")[1]).toEqual(params);
  await shown("[data-pending-task-comment]");
  result.resolve({ task: saved, comment: comment({ id: "comment-filed", task_id: taskId, body: "", secrets: [attached] }) });
  await shown("#comment-comment-filed");
  await vi.waitFor(() => expect(find("[data-pending-task-comment]")).toBeNull());
  expect(writes("secrets.create")).toHaveLength(1);
  expect(JSON.stringify(writes("tasks.comment"))).not.toContain(raw);
  expect(JSON.stringify(writes("tasks.comment"))).not.toContain("synthetic sealed composer value");
});

it("keeps the words and a saved secret that the composer has not drawn when it closes during the draft flush", async () => {
  mount("comment");
  await stage("comment");
  mounted.dispose();
  host.replaceChildren();
  result.resolve({});

  const ui = await import("../src/core/localUiState.js");
  const sends = await import("../src/core/taskCommentSend.js");
  const secretSupport = await import("../src/core/secretSupport.js");
  const readSupport = vi.spyOn(secretSupport, "readSecretSupport").mockImplementation(hold);
  const flush = Promise.withResolvers();
  const started = Promise.withResolvers();
  const watch = ui.watchUiState;
  const intercept = vi.spyOn(ui, "watchUiState").mockImplementation((address, ...options) => {
    const writer = watch(address, ...options);
    if (address.kind !== "ui-draft" || address.entityId !== taskId) return writer;
    return { ...writer, async flush() {
      const saving = writer.flush();
      started.resolve();
      await flush.promise;
      await saving;
    } };
  });
  const dispatch = vi.spyOn(sends, "sendTaskWords");
  try {
    mount("comment");
    type(await shown("#task-comment"), "Send only with the staged secret");
    expect(find("[data-secret-remove]")).toBeNull();
    find('[data-task-composer] button[type="submit"]').click();
    await started.promise;
    mounted.dispose();
    host.replaceChildren();
    flush.resolve();
    await dispatch.mock.results[0].value;
    expect(writes("tasks.comment")).toEqual([]);
    expect((await journal("comment")).attempt).toBeNull();
    intercept.mockRestore();
    readSupport.mockRestore();
    result = deferred();
    const recovered = watchComposerRecovery();
    mount("comment");
    await shown("[data-secret-remove]");
    await vi.waitFor(() => expect(find("#task-comment").value).toBe("Send only with the staged secret"));
    (await recovered()).click();
    await vi.waitFor(() => expect(writes("tasks.comment")).toEqual([expect.objectContaining({
      body: "Send only with the staged secret", secret_ids: [attached.secret_id],
    })]));
    result.resolve({ task: saved, comment: comment({ id: "comment-filed", task_id: taskId, body: "Send only with the staged secret", secrets: [attached] }) });
    await shown("#comment-comment-filed");
  } finally {
    flush.resolve();
    dispatch.mockRestore();
    intercept.mockRestore();
    readSupport.mockRestore();
  }
});

const detail = async (id = taskId) => (await modules.cache.readCached(modules.tracker.taskAddress(deviceId, projectId, id)))?.value;

async function journal(target) {
  const { taskSecretFormAddress } = await import("../src/core/taskSecretForm.js");
  return (await modules.cache.readCached(taskSecretFormAddress({
    accountId, deviceId, projectId, target, taskId: target === "new_body" ? undefined : taskId,
  })))?.value;
}

it("restores a refused create with its uploaded file and revokes only the staged secret on discard", async () => {
  mount("new_body");
  await stage("new_body");
  const file = find("#task-new-bodyfile");
  Object.defineProperty(file, "files", { value: [new File(["fixture"], "evidence.txt", { type: "text/plain" })] });
  file.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(writes("tasks.attach")).toHaveLength(1));
  await vi.waitFor(() => expect(find("[data-compose-file]").disabled).toBe(false));
  find("[data-compose-file]").click();
  await vi.waitFor(() => expect(writes("tasks.create")).toHaveLength(1));
  const [params] = writes("tasks.create");
  expect(params.attachments).toEqual([{ id: "file-1", name: "evidence.txt", mime: "text/plain" }]);
  expect((await journal("new_body")).attempt.params).toEqual(params);
  result.reject(Object.assign(new Error("Filing refused"), { uncertain: false }));
  await vi.waitFor(() => expect(find(".task-compose-error").textContent).toContain("Filing refused"));
  expect((await journal("new_body")).attempt).toBeNull();
  expect(find("#task-new-summary").value).toBe("Secret filing");
  expect(tileNames(find(".task-compose"))).toContain("evidence.txt");
  find("[data-compose-cancel]").click();
  document.querySelector("[data-confirm-ok]").click();
  await vi.waitFor(() => expect(find(".task-compose")).toBeNull());
  expect(writes("secrets.revoke")).toEqual([expect.objectContaining({ secret_id: attached.secret_id })]);
  expect(writes("tasks.create")).toHaveLength(1);
});

it("confirms removal and publishes the accepted empty set with the existing body", async () => {
  mount("body");
  await shown("button[data-task-more]");
  chooseTaskAction(host, "edit-body");
  (await shown('[data-task-body-secrets] [data-secret-remove="sec_saved"]')).click();
  find("[data-task-body-save]").click();
  expect(writes("tasks.update")).toHaveLength(0);
  document.querySelector("[data-confirm-ok]").click();
  await vi.waitFor(() => expect(writes("tasks.update")).toHaveLength(1));
  const [params] = writes("tasks.update");
  expect(params).toMatchObject({ body: "Original\nbody", secret_ids: [], expected_secret_ids: ["sec_saved"] });
  expect((await detail()).task.secrets).toEqual([savedRef]);
  expect((await journal("body")).attempt.params).toEqual(params);
  result.resolve({ task: { ...saved, body: params.body, secrets: [] } });
  await vi.waitFor(async () => expect((await detail()).task.secrets).toEqual([]));
  expect((await journal("body")).attempt).toBeNull();
  expect(writes("secrets.revoke")).toHaveLength(0);
});

it("settles an accepted body attempt without overwriting a newer cached body", async () => {
  mount("body");
  await stage("body");
  type(find("[data-task-body-draft]"), "My submitted edit");
  find("[data-task-body-save]").click();
  await vi.waitFor(() => expect(writes("tasks.update")).toHaveLength(1));
  const address = modules.tracker.taskAddress(deviceId, projectId, taskId);
  const newer = { ...saved, body: "Newer bridge edit", secrets: [savedRef, attached] };
  await modules.cache.writeCached(address, { task: newer, timeline: [comment({ id: "newer-comment" })] });
  result.resolve({ task: { ...saved, body: "My submitted edit", secrets: [savedRef, attached] } });
  await vi.waitFor(async () => expect((await journal("body")).attempt).toBeNull());
  expect((await detail()).task).toEqual(newer);
  expect((await detail()).timeline[0].id).toBe("newer-comment");
});

it("retains an uncertain create across navigation and a downgraded greeting, then replays its exact intent", async () => {
  mount("new_body");
  await stage("new_body");
  find("[data-compose-file]").click();
  await vi.waitFor(() => expect(writes("tasks.create")).toHaveLength(1));
  const [params] = writes("tasks.create");
  result.reject(Object.assign(new Error("lost reply"), { uncertain: true }));
  await shown("[data-task-secret-retry]:not([hidden])");
  mounted.dispose();
  host.replaceChildren();

  runtime.opening = { current: () => true, capabilities: { tasks: {} } };
  mount("new_body");
  await shown("[data-pending-task-create]");
  await vi.waitFor(() => expect(host.textContent).toContain("Update this device’s bridge"));
  expect(writes("tasks.create")).toHaveLength(1);
  expect((await journal("new_body")).attempt.params).toEqual(params);

  runtime.opening = { current: () => true, capabilities };
  result = deferred();
  (await shown("[data-task-secret-retry]:not([hidden])")).click();
  await vi.waitFor(() => expect(writes("tasks.create")).toHaveLength(2));
  expect(writes("tasks.create")[1]).toEqual(params);
  type(find("[data-task-search]"), params.title);
  result.resolve({ task: task({ id: "replayed-task", project_id: projectId, title: params.title, secrets: [attached] }) });
  await shown('[data-task="replayed-task"]');
  expect((await detail("replayed-task")).task.secrets).toEqual([attached]);
  expect((await journal("new_body")).attempt).toBeNull();
});

it("keeps newer cached comments and the refused secret draft for a new attempt", async () => {
  mount("comment");
  await stage("comment");
  const field = find("#task-comment");
  type(field, "My comment");
  find('[data-task-composer] button[type="submit"]').click();
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(1));
  const address = modules.tracker.taskAddress(deviceId, projectId, taskId);
  const newer = comment({ id: "another-comment", body: "Someone else commented" });
  await modules.cache.writeCached(address, { task: saved, timeline: [newer] });
  result.reject(Object.assign(new Error("Comment refused"), { uncertain: false }));
  await vi.waitFor(() => expect(find("[data-task-composer] [data-task-secret-form-status]").textContent).toContain("Comment refused"));
  expect((await journal("comment")).attempt).toBeNull();
  expect(find("[data-pending-task-comment]")).toBeNull();
  expect((await detail()).timeline).toEqual([newer]);
  expect(field.value).toBe("My comment");
  expect(find('[data-secret-id="sec_fixture"]')).toBeTruthy();
});

it("retains the pending record without publishing a held reply after an account switch", async () => {
  mount("comment");
  await stage("comment");
  find('[data-task-composer] button[type="submit"]').click();
  await shown("[data-pending-task-comment]");
  const held = (await journal("comment")).attempt;
  document.querySelector('meta[name="build-account-id"]').content = "44444444-4444-4444-8444-444444444444";
  result.resolve({ task: saved, comment: comment({ id: "late-comment", task_id: taskId, body: "", secrets: [attached] }) });
  await result.promise;
  expect((await journal("comment")).attempt).toEqual(held);
  expect((await detail()).timeline).toEqual([]);
});

it("keeps a staged comment queued offline and dispatches it after a capable greeting", async () => {
  mount("comment");
  await stage("comment");
  runtime.opening = null;
  find('[data-task-composer] button[type="submit"]').click();
  await shown("[data-pending-task-comment]");
  expect(writes("tasks.comment")).toHaveLength(0);
  const held = (await journal("comment")).attempt;
  expect(held.transportAttempted).toBeUndefined();
  runtime.opening = { current: () => true, capabilities };
  for (const listener of runtime.greetings) listener(deviceId);
  await vi.waitFor(() => expect(writes("tasks.comment")).toEqual([held.params]));
  result.resolve({ task: saved, comment: comment({ id: "after-greeting", task_id: taskId, body: "", secrets: [attached] }) });
  await shown("#comment-after-greeting");
});

it("requires a fresh base when the ordered secret set changes without a text change", async () => {
  mount("body");
  await stage("body");
  type(find("[data-task-body-draft]"), "Keep this draft");
  const address = modules.tracker.taskAddress(deviceId, projectId, taskId);
  await modules.cache.writeCached(address, { task: { ...saved, secrets: [] }, timeline: [] });
  await vi.waitFor(() => expect(find("[data-task-body-rebase]").hidden).toBe(false));
  expect(find("[data-task-body-save]").disabled).toBe(true);
  expect(find("[data-task-body-draft]").value).toBe("Keep this draft");
  find("[data-task-body-rebase]").click();
  find("[data-task-body-save]").click();
  await vi.waitFor(() => expect(writes("tasks.update")).toHaveLength(1));
  expect(writes("tasks.update")[0]).toMatchObject({ expected_secret_ids: [], secret_ids: [attached.secret_id] });
  result.resolve({ task: { ...saved, body: "Keep this draft", secrets: [attached] } });
  await vi.waitFor(async () => expect((await detail()).task.secrets).toEqual([attached]));
});


it("submits two staged project secrets in one task comment using the same draft", async () => {
  mount("comment");
  await stage("comment", "SECOND_TOKEN");
  await shown('[data-secret-id="sec_second_fixture"]');
  const [first, second] = writes("secrets.create");
  expect(first.scope).toEqual(second.scope);
  expect(first.grant).toEqual(second.grant);
  expect(second).toMatchObject({ name: "SECOND_TOKEN", grant: { scope: "project" }, ttl_seconds: 3600 });
  expect(first.request_id).not.toBe(second.request_id);
  find('[data-task-composer] button[type="submit"]').click();
  await vi.waitFor(() => expect(writes("tasks.comment")).toHaveLength(1));
  expect(writes("tasks.comment")[0]).toMatchObject({
    body: "", draft_id: first.scope.draft_id, secret_ids: [descriptor.secret_id, "sec_second_fixture"],
  });
});
