import { afterEach, expect, it, vi } from "vitest";
import { cachedEntityIds, readCached, wipeCache } from "../src/core/localCache.js";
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
async function setup(call, { deviceId = "device", accountId = "account" } = {}) {
  let accepted;
  let active = true;
  const cache = createSecretManagementCache({ accountId, deviceId, call, active: () => active, greeting: () => accepted });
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

it("restarts once after the bridge refuses a stale continuation", async () => {
  const call = vi.fn()
    .mockImplementationOnce(async (_, query) => page(query, [row("abandoned-page")], { next: "old-basis" }))
    .mockRejectedValueOnce(Object.assign(new Error("stale"), { code: "invalid_params" }))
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
      if (loseRecovery) throw new Error("lost recovery reply");
      return { status: "abandoned", revision: 2 };
    }
    if (params.secret_id === "other") throw new Error("lost other reply");
    originalId = params.operation_id;
    expect((await second.cache.read(project)).pending.held.operation_id).toBe(originalId);
    entered.resolve();
    await original.promise;
    expect(abandoned.has(originalId)).toBe(true);
    throw Object.assign(new Error("edit_abandoned"), { code: "conflict", uncertain: false });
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
  original.resolve();
  await applying;
  expect((await first.cache.read(project)).secrets).toEqual(rows);
  expect(Object.keys((await first.cache.read(project)).pending)).toEqual(["other"]);
});
