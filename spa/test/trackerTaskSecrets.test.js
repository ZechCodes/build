/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { accountId, descriptor, deviceId, projectId, taskId } from "./taskSecretFixtures.js";
import { comment, task } from "./trackerWireFixture.js";

const runtime = vi.hoisted(() => ({
  greeting: null, context: null, opening: null, greetings: new Set(),
  auditRequests: [], revokeRequests: [],
}));
vi.mock("../src/core/deviceContexts.js", async importOriginal => ({
  ...await importOriginal(),
  contextFor: () => runtime.context,
  captureDeviceGreeting: () => runtime.greeting,
  whenGreeted: async (_context, dispatch) => {
    const stands = runtime.opening;
    return stands ? { sent: dispatch(stands), stands } : null;
  },
}));
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: listener => {
    runtime.greetings.add(listener);
    return () => runtime.greetings.delete(listener);
  },
  bridgeCapabilities: () => ({ tasks: { timelinePaged: true, secretAttachments: Boolean(runtime.opening) } }),
  watchChanges: () => ({ dispose() {} }),
}));
vi.mock("../src/core/scopedSyncRuntime.js", () => ({
  lazyViewReadsEnabled: () => false, scopedSyncOwns: () => false, wakeScopedSync: async () => [],
}));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => true, reconnecting: () => true, moved: () => () => {} }),
}));

const scope = { projectId, accountId, taskAttachments: true };
const secret = { ...descriptor, name: "<img src=x onerror=alert(1)>", status: "available", revision: 2,
  attached_at: descriptor.created_at, expires_at: null };
const frozen = (id, name) => ({ secret_id: id, name, scope: "project", ttl_seconds: null, expires_at: null });
const other = frozen("sec_other", "<script>old</script>");
let cache, host, page, storage, address, detailAddress, mountTaskPage;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.head.innerHTML = `<meta name="build-account-id" content="${accountId}">`;
  document.body.innerHTML = '<main id="pane"></main>';
  host = document.querySelector("#pane");
  host.scrollTo = vi.fn();
  storage = await import("../src/core/localCache.js");
  const { createSecretMetadataCache, secretMetadataAddress } = await import("../src/core/secretMetadataCache.js");
  const { taskAddress } = await import("../src/core/trackerCache.js");
  const { rememberTaskSecretSupport } = await import("../src/core/secretSupport.js");
  const audit = await import("../src/core/taskSecretAudit.js");
  captureRequests(audit, "loadTaskSecretAudit", runtime.auditRequests);
  const revocation = await import("../src/core/taskSecretRevocation.js");
  captureRequests(revocation, "revokeTaskSecret", runtime.revokeRequests);
  ({ mountTaskPage } = await import("../src/core/trackerTaskPage.js"));
  const capabilities = { tasks: { secretAttachments: true }, secrets: { attachments: true, sealedUpload: true, metadataEvents: true } };
  cache = createSecretMetadataCache({ deviceId, taskAccountId: accountId, call: vi.fn(), capabilities: () => capabilities.secrets });
  runtime.context = {
    active: () => true, secretMetadataCache: cache,
    onModelCatalogChanged: () => () => {}, modelCatalog: async () => null,
  };
  await rememberTaskSecretSupport(deviceId, capabilities);
  address = secretMetadataAddress(deviceId, scope);
  await storage.writeCached(address, { secrets: [
    secret, { ...secret, secret_id: "sec_unrelated", name: other.name },
    { ...secret, secret_id: other.secret_id, scope: { ...secret.scope, project_id: "another-project" },
      grant: { ...secret.grant, project_id: "another-project" } },
  ] });
  detailAddress = taskAddress(deviceId, projectId, taskId);
  await storage.writeCached(detailAddress, {
    task: task({ id: taskId, project_id: projectId, body: "Cached description", secrets: [frozen(secret.secret_id, "Frozen name")] }),
    has_more: true, next_cursor: "before-head", timeline: [comment({ id: "latest", body: "Head", secrets: [] })],
    timeline_anchor_pages: { old: { timeline: [comment({ id: "old", body: "", secrets: [other] })] } },
  });
});

function captureRequests(module, method, requests) {
  const original = module[method];
  vi.spyOn(module, method).mockImplementation((...args) => {
    const completion = original(...args);
    requests.push(completion);
    return completion;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  page?.dispose();
  cache?.dispose();
  runtime.context = null;
  runtime.greeting = null;
  runtime.opening = null;
  runtime.greetings.clear();
  runtime.auditRequests.length = 0;
  runtime.revokeRequests.length = 0;
  page = null;
});

function mount(callRpc, commentId) {
  page = mountTaskPage(host, {
    projectId, deviceId, projectKey: `${deviceId}|${projectId}`, taskId, commentId, callRpc,
    catalog: () => ({ providers: [] }), refreshCatalog: async () => ({}),
    feed: () => ({ workspaces: [], items: [] }), navigate: vi.fn(),
  });
}

const chip = id => host.querySelector(`[data-task-secret-id="${id}"]`);
const hold = () => new Promise(() => {});

it("shows a frozen task chip before the metadata read, only in its account", async () => {
  const { mountTaskSecrets } = await import("../src/core/taskSecretPage.js");
  const { taskSecretChipsHtml } = await import("../src/core/taskSecretRender.js");
  page = mountTaskSecrets(host, { deviceId, projectId, callRpc: vi.fn(hold), onChange: vi.fn() });
  const render = () => taskSecretChipsHtml([other], page.model());
  expect(render()).toContain("secret-chip-icon");
  expect(render()).not.toContain("<button");
  switchAccount();
  expect(render()).toBe("");
});

it("paints an offline body and anchored secret-only comment by exact ID, with escaped names", async () => {
  mount(vi.fn(hold), "old");
  await vi.waitFor(() => expect(chip(secret.secret_id)?.textContent).toContain(secret.name));
  expect(chip(secret.secret_id).textContent).toContain("Available");
  expect(chip(secret.secret_id).querySelector(".secret-chip-icon svg")).not.toBeNull();
  expect(chip(other.secret_id).querySelector(".secret-chip-icon svg")).not.toBeNull();
  expect(host.querySelector("[data-task-secret-id] [data-secret-remove]")).toBeNull();
  expect(host.querySelector("#comment-old").contains(chip(other.secret_id))).toBe(true);
  expect(chip(other.secret_id).textContent).toContain(other.name);
  expect(chip(other.secret_id).textContent).toContain("Unknown");
  expect(chip(other.secret_id).querySelector("button")).toBeNull();
  expect(host.querySelector("[data-task-secret-id] img, [data-task-secret-id] script")).toBeNull();
});

it("writes pending revoke before dispatch and restores the latest authoritative state on plain refusal", async () => {
  runtime.greeting = { capabilities: { tasks: { secretAttachments: true } }, current: () => true };
  let reject;
  const call = vi.fn((method) => method === "secrets.revoke" ? new Promise((_, refusal) => { reject = refusal; }) : hold());
  mount(call);
  await vi.waitFor(() => expect(chip(secret.secret_id)?.querySelector("[data-task-secret-revoke]")).toBeTruthy());
  chip(secret.secret_id).querySelector("[data-task-secret-revoke]").click();
  await vi.waitFor(() => expect(reject).toBeTypeOf("function"));
  expect((await storage.readCached(address)).value.pendingRevocations[secret.secret_id]).toBeTruthy();
  await vi.waitFor(() => expect(chip(secret.secret_id).textContent).toContain("Revoking"));
  expect(chip(secret.secret_id).querySelector("[data-task-secret-revoke]")?.disabled).toBe(true);
  await cache.upsert({ ...secret, revision: 3, status: "unavailable" }, scope);
  reject(Object.assign(new Error("<b>Revoke refused</b>"), { code: "forbidden" }));
  await vi.waitFor(() => expect(chip(secret.secret_id).textContent).toContain("Unavailable"));
  expect(host.querySelector("[data-task-secret-actions] [role=alert]").textContent).toContain("<b>Revoke refused</b>");
  expect(host.querySelector("[data-task-secret-actions] [role=alert] b")).toBeNull();
  expect((await storage.readCached(address)).value.pendingRevocations[secret.secret_id]).toBeUndefined();
});

it("caches and appends audit pages by scoped cursor and retains them through a failed page", async () => {
  runtime.greeting = { capabilities: { tasks: { secretAttachments: true } }, current: () => true };
  const row = (sequence, outcome) => ({ sequence, outcome, secret_id: secret.secret_id, project_id: projectId,
    actor_id: "fixture", actor_kind: "user", occurred_at: descriptor.created_at, extra: "omit this field" });
  const audit = vi.fn().mockResolvedValueOnce({ events: [row(1, "attached")], next: "cursor-2" })
    .mockResolvedValueOnce({ events: [row(2, "released")], next: "cursor-3" })
    .mockRejectedValueOnce(new Error("Audit rejected"));
  mount(vi.fn((method, params) => method === "secrets.audit" ? audit(params) : hold()));
  await vi.waitFor(() => expect(chip(secret.secret_id)?.querySelector("[data-task-secret-audit]")).toBeTruthy());
  chip(secret.secret_id).querySelector("[data-task-secret-audit]").click();
  await vi.waitFor(() => expect(host.querySelector("[data-task-secret-audit-results]")?.textContent || "").toContain("attached"));
  host.querySelector("[data-task-secret-audit-more]").click();
  await vi.waitFor(() => expect(host.querySelectorAll("[data-task-secret-audit-results] li")).toHaveLength(2));
  expect(audit.mock.calls.map(([params]) => [params.scope, params.after])).toEqual([
    [{ project_id: projectId, task_attachments: true }, 0],
    [{ project_id: projectId, task_attachments: true }, "cursor-2"],
  ]);
  host.querySelector("[data-task-secret-audit-more]").click();
  await vi.waitFor(() => expect(host.querySelector("[data-task-secret-actions] [role=alert]")?.textContent || "").toContain("Audit rejected"));
  expect(host.querySelectorAll("[data-task-secret-audit-results] li")).toHaveLength(2);
  const { taskSecretAuditAddress } = await import("../src/core/taskSecretAudit.js");
  const saved = (await storage.readCached(taskSecretAuditAddress(deviceId, scope, secret.secret_id))).value;
  expect(JSON.stringify(saved)).not.toContain("omit this field");
  expect(saved.next).toBe("cursor-3");
});

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, refuse) => { resolve = done; reject = refuse; });
  return { promise, resolve, reject };
};
const liveActions = () => {
  runtime.greeting = { capabilities: { tasks: { secretAttachments: true } }, current: () => true };
};
const actionButton = (action) => chip(secret.secret_id)?.querySelector(`[data-task-secret-${action}]`);
const metadata = async () => (await storage.readCached(address)).value;
const revoked = { ...secret, status: "revoked", revision: 3, revoked_at: descriptor.created_at + 1 };
const switchAccount = () => {
  document.querySelector('meta[name="build-account-id"]').content = "44444444-4444-4444-8444-444444444444";
};
const leaveProject = () => {
  page.dispose();
  page = null;
  host.replaceChildren();
};
async function holdAction(action, reply, otherwise = hold) {
  liveActions();
  const call = vi.fn((method, params) => method === `secrets.${action}` ? reply.promise : otherwise(method, params));
  mount(call);
  await vi.waitFor(() => expect(actionButton(action)).toBeTruthy());
  actionButton(action).click();
  await vi.waitFor(() => expect(call.mock.calls.some(([method]) => method === `secrets.${action}`)).toBe(true));
  return call;
}

it.each([
  ["switching accounts on the mounted page", switchAccount],
  ["leaving the project without switching accounts", leaveProject],
])("drops a held audit reply after %s", async (_label, retire) => {
  const reply = deferred();
  await holdAction("audit", reply);
  retire();
  reply.resolve({ events: [], next: null });
  await Promise.allSettled(runtime.auditRequests);
  const { taskSecretAuditAddress } = await import("../src/core/taskSecretAudit.js");
  const saved = await storage.readCached(taskSecretAuditAddress(deviceId, scope, secret.secret_id));
  expect(saved?.value ?? null).toBeNull();
});

it.each([
  ["switching accounts on the mounted page", switchAccount],
  ["leaving the project without switching accounts", leaveProject],
])("drops a held revoke success after %s", async (_label, retire) => {
  const reply = deferred();
  await holdAction("revoke", reply);
  const before = await metadata();
  retire();
  reply.resolve(revoked);
  await Promise.allSettled(runtime.revokeRequests);
  expect(await metadata()).toEqual(before);
});

it("clears a definitively refused revoke after leaving the project", async () => {
  const reply = deferred();
  await holdAction("revoke", reply);
  expect((await metadata()).pendingRevocations[secret.secret_id]).toBeTruthy();
  leaveProject();
  reply.reject(Object.assign(new Error("Revoke was refused"), { code: "forbidden" }));
  await Promise.allSettled(runtime.revokeRequests);
  expect((await metadata()).pendingRevocations[secret.secret_id]).toBeUndefined();
  mount(vi.fn(hold));
  await vi.waitFor(() => expect(chip(secret.secret_id)?.textContent || "").toContain("Available"));
  expect(chip(secret.secret_id).textContent).not.toContain("Revoking");
});

it("does not clear a refused revoke in the previous account's cache", async () => {
  const reply = deferred();
  await holdAction("revoke", reply);
  const before = await metadata();
  switchAccount();
  reply.reject(Object.assign(new Error("Revoke was refused"), { code: "forbidden" }));
  await Promise.allSettled(runtime.revokeRequests);
  expect(await metadata()).toEqual(before);
});

it("recovers a held revoke on remount and replays the same operation", async () => {
  const reply = deferred();
  const call = await holdAction("revoke", reply);
  const [, initial] = call.mock.calls.find(([method]) => method === "secrets.revoke");
  await vi.waitFor(() => expect(actionButton("revoke")?.disabled).toBe(true));
  leaveProject();
  expect((await metadata()).pendingRevocations[secret.secret_id]).toMatchObject({ id: initial.operation_id, retry: false });

  const retry = deferred();
  const replay = vi.fn(() => retry.promise);
  mount(vi.fn((method, params) => method === "secrets.revoke" ? replay(params) : hold()));
  await vi.waitFor(() => expect(actionButton("revoke")?.textContent).toBe("Retry revoke"));
  expect(chip(secret.secret_id).textContent).toContain("Revoking");
  actionButton("revoke").click();
  await vi.waitFor(() => expect(replay).toHaveBeenCalledExactlyOnceWith(initial));

  reply.reject(Object.assign(new Error("Old request was refused"), { code: "forbidden" }));
  await Promise.allSettled([runtime.revokeRequests[0]]);
  expect((await metadata()).pendingRevocations[secret.secret_id]).toMatchObject({ id: initial.operation_id, retry: false });
  retry.resolve(revoked);
  await vi.waitFor(() => expect(chip(secret.secret_id).textContent).toContain("Revoked"));
  expect((await metadata()).pendingRevocations[secret.secret_id]).toBeUndefined();
});

it("hydrates two historical windows and retries a missed anchor after a new greeting", async () => {
  runtime.opening = () => true;
  const old = comment({ id: "old", body: "Older comment" });
  const recent = comment({ id: "recent", body: "Recent comment" });
  const saved = (await storage.readCached(detailAddress)).value;
  await storage.writeCached(detailAddress, { ...saved, timeline: [old, recent], timeline_anchor_pages: {} });

  const first = frozen("sec_recent", "RECENT");
  const reply = (owner, ref) => ({ task: saved.task, timeline: [{ ...owner, secrets: [ref] }] });
  const missed = deferred();
  const anchors = vi.fn().mockResolvedValueOnce(reply(recent, first))
    .mockImplementationOnce(() => missed.promise)
    .mockResolvedValueOnce(reply(old, other));
  mount(vi.fn((method, params) => method === "tasks.secretDetail" && params.timeline_anchor ? anchors(params) : hold()));
  await vi.waitFor(() => expect(host.querySelector("#comment-recent")?.contains(chip(first.secret_id))).toBe(true));
  await vi.waitFor(() => expect(anchors).toHaveBeenCalledTimes(2));
  expect(chip(other.secret_id)).toBeNull();
  missed.reject(new Error("The first opening was superseded"));
  for (const greeted of runtime.greetings) greeted(deviceId);
  await vi.waitFor(() => expect(host.querySelector("#comment-old")?.contains(chip(other.secret_id))).toBe(true));
  expect(anchors.mock.calls.map(([params]) => params)).toEqual(["recent", "old", "old"].map(timeline_anchor => ({
    task_id: taskId, timeline_anchor, timeline_paged: true, limit: 50,
  })));
  const hydrated = (await storage.readCached(detailAddress)).value;
  expect(hydrated.timeline.map(row => row.secrets)).toEqual([[other], [first]]);
});

it("updates a frozen deadline on the open task page without an inventory row", async () => {
  const deadline = new Date(2026, 5, 7, 13, 11);
  const ref = { ...other, ttl_seconds: 3600, expires_at: deadline.toISOString() };
  const detail = (await storage.readCached(detailAddress)).value;
  await storage.writeCached(detailAddress, {
    ...detail, task: { ...detail.task, secrets: [ref] },
    timeline: [comment({ id: "latest", body: "Head", secrets: [{ ...ref, secret_id: "sec_reply" }] })],
  });
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    vi.setSystemTime(deadline.getTime() - 30_000);
    mount(vi.fn(hold));
    const labels = () => [...host.querySelectorAll(".thread-secret-chip")].map(node => node.textContent.trim());
    await vi.waitFor(() => expect(labels()).toEqual(Array(2).fill(other.name + " · Project · Expires 1:11 PM")));
    vi.advanceTimersByTime(30_000);
    expect(labels()).toEqual(Array(2).fill(other.name + " · Project · Expired 1:11 PM"));
  } finally {
    page.dispose();
    page = null;
    vi.useRealTimers();
  }
});

it("paints expiry from an offline cache time observation", async () => {
  await storage.writeCached(address, { secrets: [{ ...secret, expires_at: descriptor.created_at + 1 }],
    server_now: descriptor.created_at + 2, observed_at_ms: Date.now() });
  mount(vi.fn(hold));
  await vi.waitFor(() => expect(chip(secret.secret_id)?.textContent || "").toContain("Expired"));
  expect(chip(secret.secret_id).querySelector("[data-task-secret-revoke]")).toBeNull();
});

it("reuses a timed-out revoke's operation ID and leaves the chip terminal after confirmation", async () => {
  runtime.greeting = { capabilities: { tasks: { secretAttachments: true } }, current: () => true };
  const failure = Object.assign(new Error("Timed out"), { uncertain: true });
  const revoked = { ...secret, status: "revoked", revision: 3, revoked_at: descriptor.created_at + 1 };
  const revoke = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(revoked);
  mount(vi.fn((method, params) => method === "secrets.revoke" ? revoke(params) : hold()));
  const button = () => chip(secret.secret_id)?.querySelector("[data-task-secret-revoke]");
  await vi.waitFor(() => expect(button()).toBeTruthy());
  button().click();
  await vi.waitFor(() => expect(button()?.textContent).toBe("Retry revoke"));
  button().click();
  await vi.waitFor(() => expect(chip(secret.secret_id).textContent).toContain("Revoked"));
  expect(revoke.mock.calls[1][0]).toEqual(revoke.mock.calls[0][0]);
  await cache.upsert(secret, scope);
  expect((await storage.readCached(address)).value.secrets.find(row => row.secret_id === secret.secret_id).status).toBe("revoked");
});
