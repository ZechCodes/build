// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { IDBObjectStore } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import { createTaskSecretDraftService } from "../src/core/taskSecretDrafts.js";
import { wipeUiRecords } from "../src/core/localUiStore.js";
import { accountId, descriptor, deviceId, draftId, form, grant, requestId, stageScope } from "./taskSecretFixtures.js";

const raw = "synthetic live task value";
const sealed = "synthetic task upload envelope";
const input = () => ({ value: raw, name: descriptor.name, ttlSeconds: 3600 });
const greeting = () => ({ current: () => true, capabilities: { tasks: { secretAttachments: true } } });

function make(options = {}) {
  const fixture = { accountId, deviceId, ...form };
  let current = fixture;
  const call = vi.fn(async () => descriptor);
  const sealUpload = vi.fn(async () => sealed);
  const bound = { identity: fixture, currentIdentity: () => current, greeting,
    call, sealUpload, deviceTransportPublicKey: () => "paired-key", createRequestId: () => requestId,
    cachedSupport: () => true, ...options };
  return { service: createTaskSecretDraftService(bound), call: bound.call, change: patch => { current = { ...current, ...patch }; } };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await wipeUiRecords();
});

it.each([
  { accountId: "another-account" }, { deviceId: "other-device" }, { projectId: "other-project" },
  { formId: "other-form" }, { draftId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, { taskId: "other-task" },
])("wipes the value and refuses dispatch when identity changes during seal (%j)", async patch => {
  let finish;
  const held = new Promise(resolve => { finish = resolve; });
  const { service, call, change } = make({ sealUpload: () => held });
  const live = input();
  const staging = service.stage(live);
  const refused = expect(staging).rejects.toMatchObject({ code: "stale_task_draft" });
  expect(live.value).toBe("");
  change(patch);
  finish(sealed);
  await refused;
  expect(call).not.toHaveBeenCalled();
  expect(await make().service.entries()).toEqual([]);
});

it("paints from cached support after a downgrade and preserves staged refs", async () => {
  const { service } = make();
  await service.stage(input());
  const downgraded = make({ greeting: () => ({ ...greeting(), capabilities: { tasks: { secretAttachments: false } } }) });
  expect(await downgraded.service.entries()).toEqual([descriptor]);
  await expect(downgraded.service.stage(input())).rejects.toMatchObject({ code: "unknown_method" });
  expect(downgraded.call).not.toHaveBeenCalled();
  const hidden = make({ cachedSupport: () => false });
  expect(await hidden.service.entries()).toEqual([]);
});

it("persists only safe metadata and recovers a lost upload by exact request and stage after reload", async () => {
  const idb = vi.spyOn(IDBObjectStore.prototype, "put");
  const storage = vi.spyOn(Storage.prototype, "setItem");
  const channel = vi.spyOn(BroadcastChannel.prototype, "postMessage");
  const firstCall = vi.fn().mockRejectedValue(Object.assign(new Error(raw), { uncertain: true }));
  const clean = vi.fn();
  const live = { ...input(), clearValue: clean };
  const existing = make({ call: firstCall });
  const stop = existing.service.subscribe(() => {});
  await expect(existing.service.stage(live)).rejects.toThrow("could not be confirmed");
  expect(live.value).toBe("");
  expect(clean).toHaveBeenCalledOnce();
  const uploads = firstCall.mock.calls.filter(([method]) => method === "secrets.create");
  expect(uploads).toHaveLength(1);
  expect(uploads[0][1]).toMatchObject({ scope: stageScope, grant, sealed_payload: sealed, request_id: requestId });
  expect(JSON.stringify(firstCall.mock.calls)).not.toContain(raw);

  const call = vi.fn(async () => ({ secrets: [{ ...descriptor, value: raw, sealed_payload: sealed }], next: null, server_now: 1800000000 }));
  const reloaded = make({ call });
  await reloaded.service.reconcile();
  expect(call).toHaveBeenCalledExactlyOnceWith("secrets.list", {
    scope: { project_id: form.projectId, task_attachments: true, task_stage: stageScope },
    request_ids: [requestId], limit: 1,
  }, expect.objectContaining({ assertCurrent: expect.any(Function) }));
  expect(await reloaded.service.entries()).toEqual([descriptor]);
  expect(await reloaded.service.submission()).toEqual({ secret_ids: [descriptor.secret_id], draft_id: draftId });
  expect(await make({ identity: { accountId: "other", deviceId, ...form }, currentIdentity: () => ({ accountId: "other", deviceId, ...form }) }).service.entries()).toEqual([]);
  expect(idb).toHaveBeenCalled();
  expect(channel).toHaveBeenCalled();
  const assertClean = (captured) => {
    expect(JSON.stringify(captured)).not.toContain(raw);
    expect(JSON.stringify(captured)).not.toContain(sealed);
  };
  for (const captured of [idb.mock.calls, storage.mock.calls, channel.mock.calls]) assertClean(captured);
  expect(() => assertClean([{ leaked: raw }])).toThrow();
  expect(() => assertClean([{ leaked: sealed }])).toThrow();
  stop();
});

it("releases an offline upload after a complete empty lookup and lets the user restage the same name", async () => {
  let current = true;
  const offline = make({ greeting: () => ({ ...greeting(), current: () => current }),
    call: vi.fn().mockRejectedValue(new Error("offline")) });
  await expect(offline.service.stage(input())).rejects.toMatchObject({ code: "stage_unresolved" });
  await expect(offline.service.submission()).rejects.toMatchObject({ code: "stage_unresolved" });

  const nextRequestId = "55555555-5555-4555-8555-555555555555";
  const nextDescriptor = { ...descriptor, request_id: nextRequestId };
  const call = vi.fn().mockResolvedValueOnce({ secrets: [], next: null, server_now: 1800000000 })
    .mockResolvedValueOnce(nextDescriptor);
  const sealUpload = vi.fn(async () => "new synthetic envelope");
  current = false;
  const reloaded = make({ call, createRequestId: () => nextRequestId, sealUpload });
  await reloaded.service.reconcile();
  await reloaded.service.reconcile();

  expect(call).toHaveBeenCalledExactlyOnceWith("secrets.list", {
    scope: { project_id: form.projectId, task_attachments: true, task_stage: stageScope },
    request_ids: [requestId], limit: 1,
  }, expect.objectContaining({ assertCurrent: expect.any(Function) }));
  expect(sealUpload).not.toHaveBeenCalled();
  await expect(reloaded.service.submission()).resolves.toEqual({ secret_ids: [], draft_id: draftId });

  await expect(reloaded.service.stage(input())).resolves.toEqual(nextDescriptor);
  expect(sealUpload).toHaveBeenCalledOnce();
  expect(call).toHaveBeenLastCalledWith("secrets.create", expect.objectContaining({
    name: descriptor.name, request_id: nextRequestId, sealed_payload: "new synthetic envelope",
  }), expect.objectContaining({ assertCurrent: expect.any(Function) }));
});

it.each([{}, { next: "another-page" }])("keeps an unresolved upload when an empty lookup is incomplete (%j)", async page => {
  await expect(make({ call: vi.fn().mockRejectedValue(new Error("offline")) }).service.stage(input()))
    .rejects.toMatchObject({ code: "stage_unresolved" });
  const call = vi.fn().mockResolvedValue({ secrets: [], server_now: 1800000000, ...page });
  const { service } = make({ call });
  await expect(service.reconcile()).rejects.toMatchObject({ code: "stage_mismatch" });
  await expect(service.submission()).rejects.toMatchObject({ code: "stage_unresolved" });
});

it("retains an unresolved request when a lookup returns a different stage", async () => {
  await expect(make({ call: vi.fn().mockRejectedValue(new Error("lost reply")) }).service.stage(input())).rejects.toThrow(/confirmed/);
  const bad = make({ call: vi.fn(async () => ({ secrets: [{ ...descriptor, scope: { ...stageScope, task_id: "different" } }], next: null, server_now: 1800000000 })) });
  await expect(bad.service.reconcile()).rejects.toMatchObject({ code: "stage_mismatch" });
  expect(await bad.service.entries()).toEqual([]);
  const resumed = make({ call: vi.fn(async () => ({ secrets: [descriptor], next: null, server_now: 1800000000 })) });
  await resumed.service.reconcile();
  expect(await resumed.service.entries()).toEqual([descriptor]);
});

it("replays the stage revocation operation ID across reload and blocks submission while its result is uncertain", async () => {
  await make().service.stage(input());
  const operationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const lost = make({ createOperationId: () => operationId, call: vi.fn().mockRejectedValue(new Error("lost revoke")) });
  await expect(lost.service.remove(descriptor.secret_id)).rejects.toMatchObject({ code: "revoke_unresolved" });
  const revoked = { ...descriptor, status: "revoked", revision: 2, revoked_at: 1800000010 };
  const recovered = make({ call: vi.fn(async () => revoked) });
  await expect(recovered.service.submission()).rejects.toMatchObject({ code: "stage_unresolved" });
  await expect(recovered.service.remove(descriptor.secret_id)).resolves.toEqual(revoked);
  expect(recovered.call).toHaveBeenCalledExactlyOnceWith("secrets.revoke", {
    scope: { project_id: form.projectId, task_attachments: true }, secret_id: descriptor.secret_id, operation_id: operationId,
  }, expect.objectContaining({ assertCurrent: expect.any(Function) }));
  expect(await recovered.service.entries()).toEqual([]);
});

it("keeps a queued create reserved when the immediate lookup is empty", async () => {
  let sameOpening = true;
  let opening = { ...greeting(), current: () => sameOpening };
  const empty = { secrets: [], next: null };
  const call = vi.fn().mockRejectedValueOnce(new Error("lost create reply"))
    .mockResolvedValueOnce(empty).mockResolvedValueOnce(empty)
    .mockResolvedValueOnce({ secrets: [descriptor], next: null });
  const { service } = make({ call, greeting: () => opening });
  await expect(service.stage(input())).rejects.toMatchObject({ code: "stage_unresolved" });
  await expect(service.submission()).rejects.toMatchObject({ code: "stage_unresolved" });
  await service.reconcile();
  await expect(service.submission()).rejects.toMatchObject({ code: "stage_unresolved" });
  sameOpening = false;
  opening = greeting();
  await service.reconcile();
  await expect(service.submission()).resolves.toEqual({ secret_ids: [descriptor.secret_id], draft_id: draftId });
  expect(call.mock.calls.filter(([method]) => method === "secrets.create")).toHaveLength(1);
});

it("reconciles a retried task row by its original request ID before uploading", async () => {
  const call = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error("lost reply"), { uncertain: true }))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ secrets: [descriptor], next: null });
  const { service } = make({ call });
  await expect(service.stage({ ...input(), requestId })).rejects.toMatchObject({ code: "stage_unresolved" });
  const retry = { ...input(), requestId, retry: true };
  await expect(service.stage(retry)).resolves.toEqual(descriptor);
  expect(retry.value).toBe("");
  expect(call.mock.calls.filter(([method]) => method === "secrets.create")).toHaveLength(1);
  expect(await service.entries()).toEqual([descriptor]);
});
