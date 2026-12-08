import { afterEach, expect, it, vi } from "vitest";
import { ApiError, normalizeError } from "../src/core/bridgeApi/index.js";
import { cachedAddresses, cachedEntityIds, readCached, subscribeCache, wipeCache } from "../src/core/localCache.js";
import { createSessionRpc } from "../src/core/sessionRpc.js";
import { secretsChangedOn } from "../src/core/secretMetadataEvents.js";
import { createSecretManagementCache, managementInventoryAddress } from "../src/core/secretManagementCache.js";

const project = { mode: "project", project_id: "same", include_task_attachments: true };
const environment = { mode: "environment", environment_id: "same" };
const recipient = { owner_id: "same", agent_id: "same", conversation_id: "same", generation: "same" };
const agent = { ...project, mode: "agent", ...recipient, include_environment: true, environmentId: "same" };
const movedAgent = { ...agent, owner_id: "new-owner" };
const capabilities = { secrets: { management: true, environmentScope: true }, tasks: { secretAttachments: true } };
const now = () => Math.floor(Date.now() / 1000);
const deferred = () => Promise.withResolvers();
const carrierRefusal = (transport, error_code, message = error_code) => Object.assign(new Error(message), {
  bridgeRefusal: true, error_code, retryable: error_code === "busy", details: {},
  ...(transport === "HTTP" ? { uncertain: false } : {}),
});
const lostReply = message => Object.assign(new Error(message), { uncertain: true });

function row(secret_id, changes = {}) {
  return {
    secret_id, name: "SYNTHETIC", grant: "project", status: "available", revision: 1,
    expires_at: null, origin: { kind: "thread", conversation_id: "same" },
    source: { kind: "project", project_id: "same" }, ...changes,
  };
}
const agentRow = (id, tuple = recipient, changes = {}) => row(id, {
  grant: "agent", recipient: tuple, source: { kind: "agent", project_id: "same" }, ...changes,
});
const envRow = id => row(id, { grant: "environment", source: { kind: "environment", environment_id: "same" } });
function page(query, secrets, extras = {}) {
  const { after: _after, limit: _limit, ...coverage } = query;
  return { secrets, coverage, basis: "basis", server_now: now(), next: null, ...extras };
}

const caches = [];
afterEach(async () => {
  caches.splice(0).forEach(cache => cache.dispose());
  await wipeCache();
});
async function setup(call, { deviceId = "device", accountId = "account", ...edit } = {}) {
  let accepted;
  let active = true;
  const adapterCall = async (...args) => {
    try { return await call(...args); }
    catch (error) { throw normalizeError(error); }
  };
  const cache = createSecretManagementCache({ accountId, deviceId, call: adapterCall, active: () => active, greeting: () => accepted, ...edit });
  caches.push(cache);
  const open = async (caps = capabilities, epoch = "epoch") => {
    const greeting = { epoch, capabilities: caps, current: () => accepted === greeting };
    accepted = greeting;
    await cache.rememberGreeting(caps, greeting.current);
  };
  await open();
  return { cache, open, disconnect: () => { accepted = null; }, endAccount: () => { active = false; } };
}

const ids = async (cache, scope) => (await cache.read(scope))?.secrets.map(item => item.secret_id);

it("stores distinct complete coverages and deep-freezes allowlisted task and recipient metadata", async () => {
  const task = row("task", {
    origin: { kind: "task_comment", task_id: "task", comment_id: "comment", payload: "synthetic-unknown" },
    source: { kind: "task", project_id: "same", path: "synthetic-unknown" },
    attaching_agent_id: "author", sealed: "synthetic-unknown",
  });
  const { cache, disconnect } = await setup(async (_method, query) => page(query, {
    project: query.include_task_attachments ? [task] : [row("base")],
    environment: [envRow("env")], agent: [agentRow("agent", { ...recipient, token: "synthetic-unknown" })],
  }[query.mode]));
  const partial = { ...project, include_task_attachments: false };
  await Promise.all([project, partial, environment, agent].map(scope => cache.refresh(scope)));
  disconnect();
  expect(await ids(cache, project)).toEqual(["task"]);
  expect(await ids(cache, partial)).toEqual(["base"]);
  expect(await ids(cache, environment)).toEqual(["env"]);
  expect(await ids(cache, agent)).toEqual(["agent"]);
  const snapshot = await cache.read(project);
  expect(snapshot.secrets[0]).toMatchObject({ attaching_agent_id: "author", origin: { task_id: "task", comment_id: "comment" } });
  expect(Object.isFrozen(snapshot.coverage)).toBe(true);
  expect(Object.isFrozen(snapshot.secrets[0].source)).toBe(true);
  expect(Object.isFrozen(snapshot.secrets[0].origin)).toBe(true);
  expect(Object.isFrozen((await cache.read(agent)).secrets[0].recipient)).toBe(true);
  const record = await readCached(managementInventoryAddress("device", "account", project));
  expect(JSON.stringify(record.value)).not.toContain("synthetic-unknown");
  expect(await cachedEntityIds("device")).toEqual([]);
  const other = await setup(vi.fn(), { accountId: "other" });
  const otherDevice = await setup(vi.fn(), { deviceId: "other" });
  expect(await other.cache.read(project)).toBeNull();
  expect(await otherDevice.cache.read(project)).toBeNull();
});

it("keeps the last complete list when the continuation has the wrong basis or repeats a cursor", async () => {
  const second = deferred();
  const call = vi.fn()
    .mockImplementationOnce(async (_, query) => page(query, [row("held")]))
    .mockImplementationOnce(async (_, query) => page(query, [row("a")], { next: "continuation" }))
    .mockImplementationOnce((_, query) => second.promise.then(() => page(query, [row("b")], { basis: "wrong" })));
  const { cache } = await setup(call);
  await cache.refresh(project);
  const pull = cache.refresh(project);
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(3));
  expect(call.mock.calls[2][1].after).toBe("continuation");
  expect(await ids(cache, project)).toEqual(["held"]);
  second.resolve();
  await expect(pull).resolves.toBe(false);
  expect(await ids(cache, project)).toEqual(["held"]);
  call.mockImplementation(async (_, query) => page(query, [row(query.after ? "b" : "a")], { next: "continuation" }));
  await expect(cache.refresh(project)).resolves.toBe(false);
  expect(await ids(cache, project)).toEqual(["held"]);
});

it("publishes complete pages together and rejects wrong coverage, foreign rows, and unordered IDs", async () => {
  const call = vi.fn()
    .mockImplementationOnce(async (_, query) => page(query, [row("a")], { next: "continuation" }))
    .mockImplementationOnce(async (_, query) => page(query, [row("b")]));
  const { cache } = await setup(call);
  await expect(cache.refresh(project)).resolves.toBe(true);
  expect(await ids(cache, project)).toEqual(["a", "b"]);
  for (const reply of [
    query => page(query, [], { coverage: { ...project, include_task_attachments: false } }),
    query => page(query, [envRow("foreign")]),
    query => page(query, [row("b"), row("a")]),
  ]) {
    call.mockImplementationOnce(async (_, query) => reply(query));
    await expect(cache.refresh(project)).resolves.toBe(false);
    expect(await ids(cache, project)).toEqual(["a", "b"]);
  }
});

it("coalesces duplicate and truncated hints into scoped full inventory refreshes", async () => {
  const call = vi.fn(async (_, query) => page(query, []));
  const { cache } = await setup(call);
  const stops = [project, environment, agent].map(scope => cache.track(scope));
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(3));
  await vi.waitFor(async () => expect(await ids(cache, agent)).toEqual([]));
  call.mockClear();
  const hint = { scope: "project", project_id: "same", revision: 2, secret_ids: ["x", "x"] };
  secretsChangedOn("other-device", hint);
  secretsChangedOn("device", hint);
  secretsChangedOn("device", { ...hint, secret_ids: [], truncated: true });
  secretsChangedOn("device", hint);
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
  expect(call.mock.calls.map(([, query]) => query.mode).sort()).toEqual(["agent", "project"]);
  expect(call.mock.calls.every(([, query]) => query.after === null && !Object.hasOwn(query, "secret_ids"))).toBe(true);
  stops.forEach(stop => stop());
});

it("commits rescope acknowledgments immediately and fences duplicate, reversed and stale reads", async () => {
  const wait = deferred();
  const old = agentRow("old");
  const successor = agentRow("new", { ...recipient, owner_id: "new-owner" });
  const call = vi.fn(async (_, query) => page(query, query.owner_id === recipient.owner_id ? [old] : []));
  const { cache } = await setup(call);
  await Promise.all([agent, movedAgent, project].map(scope => cache.refresh(scope)));
  call.mockImplementationOnce((_, query) => wait.promise.then(() => page(query, [old])));
  const stale = cache.refresh(agent);
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(4));
  const retired = { ...old, revision: 2, status: "revoked" };
  await cache.acknowledge([retired, successor]);
  expect(await ids(cache, agent)).toEqual([]);
  expect(await ids(cache, movedAgent)).toEqual(["new"]);
  expect(await ids(cache, project)).toEqual(["new", "old"]);
  await cache.acknowledge([old]);
  await cache.acknowledge([retired, successor]);
  wait.resolve();
  await expect(stale).resolves.toBe(false);
  expect(await ids(cache, agent)).toEqual([]);
  expect(await ids(cache, movedAgent)).toEqual(["new"]);
});

it("expires effective entries and fetches the newly visible environment row without guessing it", async () => {
  const expires_at = now() + 1;
  const call = vi.fn()
    .mockImplementationOnce(async (_, query) => page(query, [row("override", { expires_at })]))
    .mockImplementation(async (_, query) => page(query, [envRow("visible")], { server_now: expires_at }));
  const { cache } = await setup(call);
  const stop = cache.track(agent);
  await vi.waitFor(async () => expect(await ids(cache, agent)).toEqual(["override"]));
  await vi.waitFor(async () => expect(await ids(cache, agent)).toEqual(["visible"]), { timeout: 2500 });
  expect(call).toHaveBeenCalledTimes(2);
  stop();
});

it("fences aborted navigation, retired owners, account switches and superseded greetings", async () => {
  const wait = deferred();
  const call = vi.fn(async (_, query) => page(query, [row("held")]));
  const { cache, open, endAccount } = await setup(call);
  await cache.refresh(project);
  call.mockImplementation((_, query) => wait.promise.then(() => page(query, [row("late")])));
  const abort = new AbortController();
  const navigating = cache.refresh(project, { signal: abort.signal });
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
  abort.abort();
  const owner = cache.refresh(agent);
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(3));
  await cache.invalidate(agent);
  const oldGreeting = cache.refresh(project);
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(4));
  await open({ secrets: {} }, "new-epoch");
  expect(await cache.read(project)).toBeNull();
  await expect(cache.refresh(project)).resolves.toBe(false);
  await open();
  expect(await ids(cache, project)).toEqual(["held"]);
  const oldAccount = cache.refresh(project);
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(5));
  endAccount();
  wait.resolve();
  await expect(Promise.all([navigating, owner, oldGreeting, oldAccount])).resolves.toEqual([false, false, false, false]);
  expect(await cache.read(project)).toBeNull();
  expect((await readCached(managementInventoryAddress("device", "account", project))).value.secrets[0].secret_id).toBe("held");
});

it.each(["WebRTC", "HTTP"])("restarts once after a stale continuation refusal on %s", async transport => {
  const call = vi.fn()
    .mockImplementationOnce(async (_, query) => page(query, [row("abandoned-page")], { next: "old-basis" }))
    .mockRejectedValueOnce(carrierRefusal(transport, "invalid_params", "stale cursor"))
    .mockImplementationOnce(async (_, query) => page(query, [row("current-page")]));
  const { cache } = await setup(call);
  await expect(cache.refresh(project)).resolves.toBe(true);
  expect(call.mock.calls.map(([, query]) => query.after)).toEqual([null, "old-basis", null]);
  expect(await ids(cache, project)).toEqual(["current-page"]);
});

it("keeps unrelated reads in flight and fences an older scope read across tabs", async () => {
  const old = agentRow("old");
  const retired = { ...old, revision: 2, status: "revoked" };
  const pending = deferred();
  const unrelated = deferred();
  const { cache } = await setup(async (_, query) => page(query, [old]));
  const readOtherTab = vi.fn(async (_, query) => query.mode === "environment"
    ? unrelated.promise.then(() => page(query, [envRow("environment")]))
    : pending.promise.then(() => page(query, [old])));
  const otherTab = await setup(readOtherTab);
  await cache.refresh(agent);
  const oldRead = otherTab.cache.refresh(agent);
  const environmentRead = otherTab.cache.refresh(environment);
  await vi.waitFor(() => expect(readOtherTab).toHaveBeenCalledTimes(2));
  await cache.acknowledge([retired]);
  pending.resolve();
  unrelated.resolve();
  await expect(oldRead).resolves.toBe(false);
  await expect(environmentRead).resolves.toBe(true);
  expect(await ids(otherTab.cache, agent)).toEqual([]);
  expect(await ids(otherTab.cache, environment)).toEqual(["environment"]);
});

it("coalesces a burst during a pull and keeps its invalidated answer out of cache", async () => {
  const pending = deferred();
  const call = vi.fn()
    .mockImplementationOnce((_, query) => pending.promise.then(() => page(query, [row("superseded")])))
    .mockImplementation(async (_, query) => page(query, [row("current")]));
  const { cache } = await setup(call);
  const stop = cache.track(project);
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
  const hint = { scope: "project", project_id: "same", revision: 4, secret_ids: [], truncated: true };
  secretsChangedOn("device", hint);
  secretsChangedOn("device", hint);
  expect(call).toHaveBeenCalledTimes(1);
  pending.resolve();
  await vi.waitFor(async () => expect(await ids(cache, project)).toEqual(["current"]));
  expect(call).toHaveBeenCalledTimes(2);
  stop();
});

const editIntents = { valueMode: "keep", expiry: { mode: "none" }, destination: { mode: "keep" } };

it("claims the same pending operation across tabs before adapter entry and abandons through the writer after reload", async () => {
  const original = deferred();
  const entered = deferred();
  const left = row("held", { expires_at: now() + 300 });
  const other = row("other", { expires_at: now() + 300 });
  let rows = [left, other];
  const abandoned = new Set();
  let originalId;
  let loseRecovery = true;
  const wire = async (method, params) => {
    if (method === "secrets.inventory") return page(params, rows);
    if (params.mode === "edit_receipt") {
      expect(params).toEqual({ mode: "edit_receipt", source: { scope: "project", project_id: "same" },
        secret_id: "held", expected_revision: 1, operation_id: originalId });
      if (!abandoned.has(originalId)) {
        abandoned.add(originalId);
        rows = [{ ...left, revision: 2 }, other];
      }
      if (loseRecovery) throw lostReply("lost recovery reply");
      return { status: "abandoned", revision: 2 };
    }
    if (params.secret_id === "other") throw lostReply("lost other reply");
    if (params.expected_revision === 2) {
      expect(params.operation_id).not.toBe(originalId);
      throw lostReply("lost next edit reply");
    }
    originalId = params.operation_id;
    expect((await second.cache.read(project)).pending.held.operation_id).toBe(originalId);
    entered.resolve();
    await original.promise;
    expect(abandoned.has(originalId)).toBe(true);
    throw carrierRefusal("WebRTC", "conflict", "edit_abandoned");
  };
  const first = await setup(wire);
  const second = await setup(wire);
  await first.cache.refresh(project);
  expect(typeof first.cache.applyEdit).toBe("function");
  const applying = first.cache.applyEdit(project, left, editIntents);
  await entered.promise;
  await expect(second.cache.applyEdit(project, left, editIntents)).resolves.toBe("pending");
  await second.cache.applyEdit(project, other, editIntents);
  const reloaded = await setup(wire);
  await expect(reloaded.cache.recoverEdit(project, left)).resolves.toBe("pending");
  expect((await second.cache.read(project)).pending.held.operation_id).toBe(originalId);
  loseRecovery = false;
  await expect(reloaded.cache.recoverEdit(project, left)).resolves.toBe("abandoned");
  const read = await second.cache.read(project);
  expect(Object.keys(read.pending)).toEqual(["other"]);
  expect(read.secrets[0]).toEqual({ ...left, revision: 2 });
  expect(await reloaded.cache.applyEdit(project, read.secrets[0], editIntents)).toBe("pending");
  const next = (await reloaded.cache.read(project)).pending.held.operation_id;
  expect(next).not.toBe(originalId);
  original.resolve();
  await applying;
  expect((await first.cache.read(project)).secrets).toEqual(rows);
  expect(Object.keys((await first.cache.read(project)).pending).sort()).toEqual(["held", "other"]);
  expect((await second.cache.read(project)).pending.held.operation_id).toBe(next);
});

it("recovers one accepted edit after commit and reply loss while a newer claim survives stale replies", async () => {
  const original = deferred();
  const lateReceipt = deferred();
  let didCommit = false;
  let holdReceipt = true;
  let current = row("held", { expires_at: now() + 300 });
  const originalRow = current;
  const receipt = { status: "accepted", revision: 2, expires_at: null };
  let operation;
  const recoveryEntered = deferred();
  const call = vi.fn(async (method, params) => {
    if (method === "secrets.inventory") return page(params, [current]);
    if (params.mode === "edit_receipt") {
      expect(params.operation_id).toBe(operation);
      if (holdReceipt) {
        recoveryEntered.resolve();
        await lateReceipt.promise;
      }
      return receipt;
    }
    if (didCommit) throw lostReply("second apply in flight");
    operation = params.operation_id;
    didCommit = true;
    current = { ...current, revision: 2, expires_at: null };
    await original.promise;
    throw lostReply("apply reply lost after commit");
  });
  const { cache } = await setup(call);
  await cache.refresh(project);
  const apply = cache.applyEdit(project, originalRow, editIntents);
  await vi.waitFor(() => expect(didCommit).toBe(true));
  original.resolve();
  expect(await apply).toBe("pending");
  const second = (await setup(call)).cache;
  const slow = second.recoverEdit(project, originalRow);
  await recoveryEntered.promise;
  holdReceipt = false;
  expect(await cache.recoverEdit(project, originalRow)).toBe("accepted");
  expect((await second.read(project)).secrets).toEqual([current]);
  const next = { ...editIntents, expiry: { mode: "set", expires_at: now() + 3600 } };
  expect(await second.applyEdit(project, current, next)).toBe("pending");
  const pending = (await second.read(project)).pending.held.operation_id;
  expect(pending).not.toBe(operation);
  lateReceipt.resolve();
  await slow;
  expect((await cache.read(project)).pending.held.operation_id).toBe(pending);
  expect((await second.read(project)).secrets).toEqual([current]);
});

it.each(["removed", "retired"])("retains scope-safe unavailable until its source is %s and leaves unrelated claims alone", async outcome => {
  const held = row("held", { expires_at: now() + 300 });
  const other = row("other", { expires_at: now() + 300 });
  let rows = [held, other];
  const call = async (method, params) => {
    if (method === "secrets.inventory") return page(params, rows);
    throw carrierRefusal("WebRTC", "unavailable", "secret_unavailable");
  };
  const first = (await setup(call)).cache;
  const second = (await setup(call)).cache;
  await first.refresh(project);
  expect(await first.applyEdit(project, held, editIntents)).toBe("pending");
  expect(await second.applyEdit(project, other, editIntents)).toBe("pending");
  const claim = (await first.read(project)).pending.held;
  expect(await second.recoverEdit(project, held)).toBe("pending");
  expect((await second.read(project)).pending.held).toEqual(claim);
  rows = outcome === "removed" ? [other] : [{ ...held, revision: 2, status: "revoked" }, other];
  await second.refresh(project);
  for (const cache of [first, second]) expect(Object.keys((await cache.read(project)).pending)).toEqual(["other"]);
});

const movedId = "sec_00000000-0000-4000-8000-000000000092";
const taskMove = { ...editIntents, expiry: { mode: "keep" },
  destination: { mode: "set", grant: { scope: "environment", environment_id: "same" } } };

it.each([true, false])("settles a task move with successor authorized = %s without restoring the retired source", async authorized => {
  const task = row("task", { origin: { kind: "task_comment", task_id: "comment-task", comment_id: "comment" },
    source: { kind: "task", project_id: "same" }, expires_at: now() + 300 });
  const old = { ...task, status: "revoked", revision: 2 };
  const newGrant = { ...envRow(movedId), origin: { kind: "scope_move" }, expires_at: task.expires_at };
  let moved = false;
  const refresh = deferred();
  const stale = deferred();
  const adapter = vi.fn(async (method, params) => {
    if (method === "secrets.inventory") {
      if (params.mode === "environment") return page(params, moved && authorized ? [newGrant] : []);
      if (moved) { await refresh.promise; return page(params, [old]); }
      return page(params, [task]);
    }
    expect(params.source).toEqual({ scope: "task_attachments", project_id: "same" });
    if (params.mode === "apply") {
      expect(params.destination).toEqual(taskMove.destination);
      expect(params).not.toHaveProperty("sealed_payload");
      moved = true;
      await stale.promise;
      throw lostReply("lost move reply");
    }
    return { status: "accepted", revision: 2, expires_at: null,
      ...(authorized ? { successor: { secret_id: movedId, revision: 1, expires_at: task.expires_at } } : {}) };
  });
  const { cache } = await setup(adapter);
  await cache.refresh(project);
  await cache.refresh(environment);
  const apply = cache.applyEdit(project, task, taskMove);
  await vi.waitFor(() => expect(moved).toBe(true));
  stale.resolve();
  expect(await apply).toBe("pending");
  expect(await cache.recoverEdit(project, task)).toBe("accepted");
  expect((await cache.read(project)).pending).toEqual({});
  expect((await cache.read(project)).secrets).toEqual(authorized ? [old] : []);
  expect((await cache.read(environment)).secrets).toEqual(authorized ? [newGrant] : []);
  refresh.resolve();
  await vi.waitFor(async () => expect((await cache.read(project)).secrets).toEqual([old]));
});

it("dispatches a sealed replacement with exact Agent A and B tuples, and persists neither plaintext nor envelope", async () => {
  const held = agentRow("held");
  const probe = { plaintext: "synthetic-edit-private-sentinel", envelope: "synthetic-envelope-private-sentinel" };
  const seal = vi.fn(async () => probe.envelope);
  const key = "synthetic-paired-key";
  const reply = deferred();
  const opened = deferred();
  const announcements = [];
  const stop = subscribeCache({ deviceId: "device" }, (...args) => { announcements.push(args); });
  const next = { ...recipient, agent_id: "agent-b", conversation_id: "thread-b", generation: "generation-b" };
  const expiry = { mode: "set", expires_at: now() + 3600 };
  const move = { valueMode: "replace", expiry, destination: { mode: "set", grant: { scope: "agent", project_id: "same", ...next } } };
  const call = async (method, params) => {
    if (method === "secrets.inventory") return page(params, [held]);
    expect(params).toEqual({ mode: "apply", device_id: "device", actor: "device_user", secret_id: "held",
      expected_revision: 1, operation_id: expect.any(String), source: { scope: "agent", project_id: "same", ...recipient },
      destination: move.destination, expiry, value_mode: "replace", sealed_payload: probe.envelope });
    const { mode: _mode, sealed_payload: _envelope, ...context } = params;
    expect(seal).toHaveBeenCalledWith({ deviceTransportPublicKeyB64: key, context, value: probe.plaintext });
    opened.resolve();
    return reply.promise;
  };
  try {
    const { cache } = await setup(call, { sealEdit: seal, deviceTransportPublicKey: () => key });
    await cache.refresh(project);
    const pending = cache.applyEdit(project, held, move, { takeValue: () => probe.plaintext });
    await opened.promise;
    const records = await Promise.all((await cachedAddresses({ deviceId: "device" })).map(readCached));
    for (const marker of Object.values(probe)) expect(JSON.stringify({ records, announcements })).not.toContain(marker);
    reply.reject(carrierRefusal("HTTP", "invalid_params", "secret_invalid"));
    expect(await pending).toBe("refused");
    expect((await cache.read(project)).pending).toEqual({});
    expect((await cache.read(project)).secrets).toEqual([held]);
  } finally {
    stop();
  }
});

it("discards a sealed replacement if the greeting or key changes while sealing", async () => {
  const held = row("held");
  const wire = vi.fn(async (method, params) => {
    expect(method).toBe("secrets.inventory");
    return page(params, [held]);
  });
  let key = "initial";
  let resolve;
  const sealEdit = vi.fn(() => new Promise(settle => { resolve = settle; }));
  const { cache, open } = await setup(wire, { deviceTransportPublicKey: () => key, sealEdit });
  await cache.refresh(project);
  const replace = { ...editIntents, valueMode: "replace", expiry: { mode: "keep" } };
  const options = { takeValue: () => "synthetic-test-value" };
  const keyChange = cache.applyEdit(project, held, replace, options);
  await vi.waitFor(() => expect(sealEdit).toHaveBeenCalledTimes(1));
  key = "changed";
  resolve("discarded-test-envelope");
  expect(await keyChange).toBe("changed");

  const downgrade = cache.applyEdit(project, held, replace, options);
  await vi.waitFor(() => expect(sealEdit).toHaveBeenCalledTimes(2));
  await open({ secrets: { management: false } }, "downgrade");
  resolve("discarded-test-envelope");
  expect(await downgrade).toBe("changed");
  expect(wire).toHaveBeenCalledTimes(1);
});

it("replaces a value in place while keeping the exact deadline and rejects a no-op", async () => {
  const held = row("held", { expires_at: now() + 300 });
  const call = vi.fn(async (method, params) => {
    if (method === "secrets.inventory") return page(params, [held]);
    expect(params).toMatchObject({ value_mode: "replace", expiry: { mode: "keep" },
      destination: { mode: "keep" }, sealed_payload: "synthetic-replacement-envelope" });
    return { status: "accepted", revision: 2, expires_at: held.expires_at };
  });
  const { cache } = await setup(call, {
    deviceTransportPublicKey: () => "synthetic-paired-key", sealEdit: async () => "synthetic-replacement-envelope",
  });
  await cache.refresh(project);
  const unchanged = { ...editIntents, expiry: { mode: "keep" } };
  expect(await cache.applyEdit(project, held, unchanged)).toBe("invalid");
  expect(call).toHaveBeenCalledTimes(1);
  expect(await cache.applyEdit(project, held, { ...unchanged, valueMode: "replace" },
    { takeValue: () => "synthetic-replacement-input" })).toBe("accepted");
  const snapshot = await cache.read(project);
  expect(snapshot.secrets).toEqual([{ ...held, revision: 2 }]);
  expect(snapshot.pending).toEqual({});
});

it("seals a replacement with the default transport codec before dispatch", async () => {
  const held = row("sec_00000000-0000-4000-8000-000000000091");
  const plaintext = "synthetic-default-sealer-input";
  const call = vi.fn(async (method, params) => method === "secrets.inventory" ? page(params, [held])
    : { status: "accepted", revision: 2, expires_at: held.expires_at });
  const { cache } = await setup(call, {
    deviceTransportPublicKey: () => "CQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  });
  await cache.refresh(project);

  const intents = { ...editIntents, valueMode: "replace", expiry: { mode: "keep" } };
  expect(await cache.applyEdit(project, held, intents, { takeValue: () => plaintext })).toBe("accepted");
  const request = call.mock.calls.find(([method]) => method === "secrets.edit")?.[1];
  const { mode, secret_id, value_mode, sealed_payload } = request ?? {};
  expect({ mode, secret_id, value_mode }).toEqual({
    mode: "apply", secret_id: held.secret_id, value_mode: "replace",
  });
  expect(typeof sealed_payload).toBe("string");
  expect(sealed_payload.length).toBeGreaterThan(0);
  expect(sealed_payload.includes(plaintext)).toBe(false);
  expect(JSON.stringify(request).includes(plaintext)).toBe(false);
});

it.each([
  ["WebRTC conflict", "refused", () => carrierRefusal("WebRTC", "conflict")],
  ["HTTP conflict", "refused", () => carrierRefusal("HTTP", "conflict")],
  ["bridge busy", "refused", () => carrierRefusal("WebRTC", "busy")],
  ["away before sending", "unavailable", () => new ApiError("unavailable")],
  ["scope ended before sending", "unavailable", () => new ApiError("scope_ended")],
  ["HTTP unsupported before sending", "unavailable", () => Object.assign(new Error("unsupported"), { error_code: "unsupported", uncertain: false })],
  ["timeout during local admission", "unavailable", () => Object.assign(new Error("admission"), {
    timedOut: true, deadline: "admission", uncertain: false, retryable: true,
  })],
])("settles a definitively unsent or refused apply after %s", async (_case, outcome, failure) => {
  const held = row("held", { expires_at: now() + 300 });
  const { cache } = await setup(async (method, params) => {
    if (method === "secrets.inventory") return page(params, [held]);
    throw await failure();
  });
  await cache.refresh(project);
  expect(await cache.applyEdit(project, held, editIntents)).toBe(outcome);
  expect((await cache.read(project)).pending).toEqual({});
});

it.each([
  { scenario: "carrier closed before handoff", handedOff: false, sessionLost: false },
  { scenario: "carrier closed after handoff", handedOff: true, sessionLost: false },
  { scenario: "session reported loss before handoff", handedOff: false, sessionLost: true },
])("settles WebRTC delivery when the $scenario", async ({ handedOff, sessionLost }) => {
  const held = row("held", { expires_at: now() + 300 });
  const session = createSessionRpc({ deviceId: "device" });
  session.rideOn({
    onFrame() {},
    onClose() {},
    async sendFrame(_payload, { onHandoff }) {
      if (handedOff) onHandoff();
      if (sessionLost) session.fail(new Error("your device went offline"));
      throw new Error("the channel closed");
    },
  });
  try {
    const { cache } = await setup(async (method, params, options) => {
      if (method === "secrets.inventory") return page(params, [held]);
      return session.call(method, params, options);
    });
    await cache.refresh(project);
    expect(await cache.applyEdit(project, held, editIntents)).toBe(handedOff ? "pending" : "unavailable");
    expect(Object.keys((await cache.read(project)).pending)).toEqual(handedOff ? ["held"] : []);
  } finally {
    session.close();
  }
});

it("clears an unavailable outcome, fences an older pull, and refreshes the source before enabling edits again", async () => {
  const original = row("held", { expires_at: now() + 300 });
  const advanced = { ...original, revision: 3 };
  const stale = deferred();
  const refresh = deferred();
  let state = "initial";
  const wire = vi.fn(async (method, params) => {
    if (method === "secrets.inventory") {
      if (state === "stale") { await stale.promise; return page(params, [original]); }
      if (state === "refresh") { await refresh.promise; return page(params, [advanced]); }
      return page(params, [original]);
    }
    if (params.mode === "apply") throw lostReply("synthetic lost edit reply");
    state = "refresh";
    return { status: "outcome_unavailable", revision: 3 };
  });
  const { cache } = await setup(wire);
  const other = (await setup(wire)).cache;
  await cache.refresh(project);
  expect(await cache.applyEdit(project, original, editIntents)).toBe("pending");
  state = "stale";
  const oldPull = other.refresh(project);
  await vi.waitFor(() => expect(wire).toHaveBeenCalledTimes(3));
  expect(await cache.recoverEdit(project, original)).toBe("outcome_unavailable");
  expect(await other.read(project)).toMatchObject({ secrets: [], pending: {} });
  stale.resolve();
  expect(await oldPull).toBe(false);
  expect(await ids(other, project)).toEqual([]);
  refresh.resolve();
  await vi.waitFor(async () => expect((await other.read(project)).secrets).toEqual([advanced]));
});

it("keeps the dispatch guard when a pending editor is closed before the carrier can send", async () => {
  const held = row("held", { expires_at: now() + 300 });
  const claimed = deferred();
  const send = deferred();
  let active = true;
  const handedOff = vi.fn();
  const { cache } = await setup(async (method, params, options) => {
    if (method === "secrets.inventory") return page(params, [held]);
    claimed.resolve();
    await send.promise;
    options.assertCurrent();
    handedOff();
  });
  await cache.refresh(project);
  const reply = cache.applyEdit(project, held, editIntents, { active: () => active });
  await claimed.promise;
  active = false;
  send.resolve();
  await reply;
  expect(handedOff).not.toHaveBeenCalled();
  expect((await cache.read(project)).pending).toEqual({});
});

it.each(["greeting", "account"])("does not settle an accepted reply from a superseded %s", async change => {
  const held = row("held", { expires_at: now() + 300 });
  const dispatched = deferred();
  const reply = deferred();
  const wire = async (method, params) => {
    if (method === "secrets.inventory") return page(params, [held]);
    dispatched.resolve();
    return reply.promise;
  };
  const first = await setup(wire);
  const second = await setup(wire);
  await first.cache.refresh(project);
  const application = first.cache.applyEdit(project, held, editIntents);
  await dispatched.promise;
  const pending = (await second.cache.read(project)).pending;
  if (change === "greeting") await first.open(capabilities, "next");
  else first.endAccount();
  reply.resolve({ status: "accepted", revision: 2, expires_at: null });
  expect(await application).toBe("pending");
  expect(await second.cache.read(project)).toMatchObject({ secrets: [held], pending });
});
