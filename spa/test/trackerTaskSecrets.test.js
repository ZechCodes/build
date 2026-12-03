/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { accountId, descriptor, deviceId, projectId, taskId } from "./taskSecretFixtures.js";
import { comment, task } from "./trackerWireFixture.js";

const runtime = vi.hoisted(() => ({ greeting: null, context: null }));
vi.mock("../src/core/deviceContexts.js", async importOriginal => ({
  ...await importOriginal(),
  contextFor: () => runtime.context,
  captureDeviceGreeting: () => runtime.greeting,
}));
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {},
  bridgeCapabilities: () => ({ tasks: { timelinePaged: true } }),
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
let cache, host, page, storage, address, mountTaskPage;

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
  ({ mountTaskPage } = await import("../src/core/trackerTaskPage.js"));
  const capabilities = { tasks: { secretAttachments: true }, secrets: { attachments: true, sealedUpload: true, metadataEvents: true } };
  cache = createSecretMetadataCache({ deviceId, taskAccountId: accountId, call: vi.fn(), capabilities: () => capabilities.secrets });
  runtime.context = { active: () => true, secretMetadataCache: cache };
  await rememberTaskSecretSupport(deviceId, capabilities);
  address = secretMetadataAddress(deviceId, scope);
  await storage.writeCached(address, { secrets: [
    secret, { ...secret, secret_id: "sec_unrelated", name: other.name },
    { ...secret, secret_id: other.secret_id, scope: { ...secret.scope, project_id: "another-project" },
      grant: { ...secret.grant, project_id: "another-project" } },
  ] });
  await storage.writeCached(taskAddress(deviceId, projectId, taskId), {
    task: task({ id: taskId, project_id: projectId, body: "Cached description", secrets: [frozen(secret.secret_id, "Frozen name")] }),
    has_more: true, next_cursor: "before-head", timeline: [comment({ id: "latest", body: "Head", secrets: [] })],
    timeline_anchor_pages: { old: { timeline: [comment({ id: "old", body: "", secrets: [other] })] } },
  });
});

afterEach(() => {
  page?.dispose();
  cache?.dispose();
  runtime.context = null;
  runtime.greeting = null;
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

it("paints an offline body and anchored secret-only comment by exact ID, with escaped names", async () => {
  mount(vi.fn(hold), "old");
  await vi.waitFor(() => expect(chip(secret.secret_id)?.textContent).toContain(secret.name));
  expect(chip(secret.secret_id).textContent).toContain("Available");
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

it("fences a held audit after leaving the project or switching accounts", async () => {
  runtime.greeting = { capabilities: { tasks: { secretAttachments: true } }, current: () => true };
  let resolve;
  const call = vi.fn((method) => method === "secrets.audit" ? new Promise(done => { resolve = done; }) : hold());
  mount(call);
  await vi.waitFor(() => expect(chip(secret.secret_id)?.querySelector("[data-task-secret-audit]")).toBeTruthy());
  chip(secret.secret_id).querySelector("[data-task-secret-audit]").click();
  await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
  page.dispose();
  document.querySelector('meta[name="build-account-id"]').content = "44444444-4444-4444-8444-444444444444";
  resolve({ events: [], next: null });
  const { taskSecretAuditAddress } = await import("../src/core/taskSecretAudit.js");
  await vi.waitFor(async () => {
    const held = await storage.readCached(taskSecretAuditAddress(deviceId, scope, secret.secret_id));
    expect(held?.value ?? null).toBeNull();
  });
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
