import { afterEach, expect, it, vi } from "vitest";

vi.mock("../src/core/localCache.js", () => import("./memoryCache.js"));

import { createSecretMetadataCache, secretMetadataAddress } from "../src/core/secretMetadataCache.js";
import { secretsChangedOn } from "../src/core/secretMetadataEvents.js";
import { accountId, descriptor, deviceId, projectId } from "./taskSecretFixtures.js";

const oldScope = { projectId };
const taskScope = { projectId, accountId, taskAttachments: true };
const otherAccount = { ...taskScope, accountId: "another-account" };
const capabilities = () => ({ attachments: true, sealedUpload: true, metadataEvents: true });
const legacy = { ...descriptor, secret_id: "sec_legacy", scope: {
  owner_id: "agent-legacy", conversation_id: "conversation-legacy", generation: "generation-legacy", draft_id: null,
} };
const page = (...secrets) => ({ secrets, next: null, server_now: 1800000000 });
const caches = new Set();

function make(call = vi.fn(), taskGreeting = () => ({ current: () => true })) {
  const cache = createSecretMetadataCache({ deviceId, call, capabilities, taskAccountId: accountId, taskGreeting });
  caches.add(cache);
  return cache;
}

afterEach(() => { for (const cache of caches) cache.dispose(); caches.clear(); });

it("keeps project task metadata isolated from legacy scope and another account, and refreshes both from a project hint", async () => {
  const call = vi.fn(async (_method, { scope }) => scope.task_attachments ? page(descriptor) : page(legacy));
  const cache = make(call);
  cache.track(oldScope);
  cache.track(taskScope);
  await vi.waitFor(async () => {
    expect(await cache.read(oldScope)).toEqual([legacy]);
    expect(await cache.read(taskScope)).toEqual([descriptor]);
  });
  expect(secretMetadataAddress(deviceId, taskScope)).not.toEqual(secretMetadataAddress(deviceId, otherAccount));
  await expect(cache.read(otherAccount)).resolves.toEqual([]);
  call.mockClear();
  secretsChangedOn(deviceId, { scope: "project", project_id: projectId, revision: 2, secret_ids: [descriptor.secret_id] });
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
  expect(call.mock.calls.map(([_method, params]) => params.scope)).toContainEqual({ project_id: projectId, task_attachments: true });

  call.mockResolvedValue(page());
  await cache.refresh(oldScope);
  expect(await cache.read(taskScope)).toEqual([descriptor]);
});

it("does not publish a superseded greeting's task metadata response", async () => {
  let settle;
  let current = true;
  const call = vi.fn(() => new Promise(resolve => { settle = resolve; }));
  const cache = make(call, () => ({ current: () => current }));
  const request = cache.refresh(taskScope);
  await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
  current = false;
  settle(page({ ...descriptor, secret_id: "sec_obsolete" }));
  await request;
  expect(await cache.read(taskScope)).not.toContainEqual(expect.objectContaining({ secret_id: "sec_obsolete" }));
});

it("retains the last good task snapshot if a task selector receives legacy metadata", async () => {
  const call = vi.fn().mockResolvedValueOnce(page(descriptor)).mockResolvedValueOnce(page(legacy));
  const cache = make(call);
  await cache.refresh(taskScope);
  await expect(cache.refresh(taskScope)).rejects.toMatchObject({ code: "invalid_metadata_page" });
  expect(await cache.read(taskScope)).toEqual([descriptor]);
});

it("refreshes a missed hint on reconnect and rejects a list admitted before revoke", async () => {
  const available = { ...descriptor, attached_at: descriptor.created_at, status: "available", revision: 2 };
  const revoked = { ...available, status: "revoked", revision: 3, revoked_at: descriptor.created_at + 1 };
  const readList = vi.fn().mockResolvedValueOnce(page(available));
  const cache = make(readList);
  cache.track(taskScope);
  await vi.waitFor(async () => expect(await cache.read(taskScope)).toEqual([available]));

  let completeOldList;
  readList.mockImplementationOnce(() => new Promise(resolve => { completeOldList = resolve; }));
  const oldList = cache.refresh(taskScope);
  await vi.waitFor(() => expect(completeOldList).toBeTypeOf("function"));

  const { revokeTaskSecret } = await import("../src/core/taskSecretRevocation.js");
  await revokeTaskSecret({ address: secretMetadataAddress(deviceId, taskScope), scope: taskScope,
    secretId: available.secret_id, current: () => true, sameAccount: () => true, assertCurrent() {}, replyCurrent: () => true,
    call: async () => revoked });
  completeOldList(page(available));
  await oldList;
  expect(await cache.read(taskScope)).toEqual([revoked]);

  // A missed retirement hint for a second grant is repaired by the opening's
  // refresh even if this view never received a push.
  const second = { ...available, secret_id: "sec_second" };
  await cache.upsert(second, taskScope);
  readList.mockResolvedValueOnce(page(revoked, { ...second, status: "expired" }));
  await cache.refreshTracked();
  expect(await cache.read(taskScope)).toEqual([revoked, { ...second, status: "expired" }]);
});
