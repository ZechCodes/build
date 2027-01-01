// An open conversation follows its own agent's tasks (#2200). Under scoped
// sync ownership nothing warms a project's whole task list, so the supplier
// behind the Tasks pill asks for the two small lists that decide its rows.
// The registry, runtime, engine and cache are real; the bridge is a journal.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { task } from "./trackerWireFixture.js";

const fake = vi.hoisted(() => ({ context: null, opening: null, capabilities: null }));
vi.mock("../src/core/deviceContexts.js", async () => ({
  ...await vi.importActual("../src/core/deviceContexts.js"),
  liveContexts: () => [fake.context], onDeviceStateChanged: () => () => {},
  captureDeviceGreeting: (context) => {
    const { opening } = fake, { session } = context;
    return session && { epoch: "e", capabilities: fake.capabilities,
      current: () => fake.opening === opening && context.session === session };
  },
}));
vi.mock("../src/core/changeEvents.js", () => ({
  bridgeCapabilities: () => fake.capabilities, bridgeApiVersion: () => "3.49.0", onBridgeGreeted: () => () => {},
}));
vi.mock("../src/core/scopedProjectColumns.js", () => ({ refreshScopedProjectColumns: async () => true }));

const deviceId = "dev-1", projectId = "proj-1", ME = "agent-me", THEM = "agent-them";
const agent = (agent_id) => ({ kind: "agent", agent_id });
let journal, requests, hold, runtime, cache, registry, entry;

const row = (number, over = {}) => task({ id: `task-${number}`, project_id: projectId, number, trackers: [],
  updated_at: `2027-01-01T01:45:${String(number % 60).padStart(2, "0")}Z`, ...over });
function commit(...tasks) {
  for (const next of tasks) journal.push({ seq: journal.length + 1, task: next });
}
const newest = (upTo = journal.length) => [...new Map(journal.slice(0, upTo).map(({ seq, task: held }) => [held.id, { seq, task: held }])).values()];
const memberOf = ({ filters }, held) => (filters.assignees || []).every((actor) => actor.agent_id === held.assignee?.agent_id)
  && (!filters.tracker_agent_id || held.trackers.includes(filters.tracker_agent_id));
const record = ({ seq, task: held }, scope) => ({ kind: "task", key: held.id, revision: String(seq), member: memberOf(scope, held), row: held });

async function answer(_deviceId, method, params, scope) {
  requests.push({ method, scope });
  const head = String(journal.length), wire = { status: "ok", incarnation: "i", bridge_epoch: "e" };
  if (method === "sync.snapshot") {
    const records = newest().map((held) => record(held, scope)).filter(({ member }) => member);
    await hold?.promise;
    return { ...wire, cursor: head, watermark: head, records };
  }
  if (method === "sync.head") return { ...wire, head, retention_floor: "0" };
  return { ...wire, cursor: head, head, changes: newest().filter(({ seq }) => seq > Number(params.cursor))
    .map((held) => ({ ...record(held, scope), seq: String(held.seq), operation: "upsert" })) };
}

const rows = (agentId = ME) => (entry.entriesFor(agentId) || []).map((one) => `${one.state}:#${one.number}`);
const shows = (expected, agentId) => vi.waitFor(() => expect(rows(agentId)).toEqual(expected));
const scopes = () => registry.trackedSyncScopes(deviceId).filter(({ scope }) => scope.kind === "project_tasks").map(({ scope }) => scope.filters);
function reconnect() {
  fake.context.session = {}; fake.opening = {};
  runtime.reconcileScopedSyncRuntime();
}
async function open(agentId = ME) {
  const { mountAgentTasks } = await import("../src/core/trackerAgentTasksEntry.js");
  entry = mountAgentTasks({ deviceId, projectId });
  entry.follow(agentId);
}

beforeEach(async () => {
  vi.resetModules(); vi.stubGlobal("navigator", { locks: { request: vi.fn() } });
  globalThis.indexedDB = new IDBFactory(); globalThis.IDBKeyRange = IDBKeyRange;
  fake.capabilities = { sync: { device: false, projectTasks: true, task: true } };
  fake.context = { deviceId, session: {}, cacheScope: {}, active: () => true }; fake.opening = {};
  journal = []; requests = []; hold = null;
  cache = await import("../src/core/trackerCache.js");
  registry = await import("../src/core/scopedSyncRegistry.js");
  runtime = await import("../src/core/scopedSyncRuntime.js");
  runtime.startScopedSyncRuntime({ ownsLock: () => true, request: answer });
  // What the last visit to the board left behind.
  const old = [row(1, { trackers: [ME], assignee: agent(THEM) }), row(2, { assignee: agent(ME), status: "done", state: "closed" })];
  commit(...old);
  await cache.writeTasksRecord(deviceId, projectId, { tasks: old });
});
afterEach(() => { entry?.dispose(); entry = null; runtime.stopScopedSyncRuntime(); vi.unstubAllGlobals(); });

const BEFORE = ["tracked:#1", "done:#2"], ASSIGNED = ["in_progress:#3", ...BEFORE];
const assigned = () => row(3, { assignee: agent(ME), trackers: [ME], status: "in_progress" });

it("shows a task assigned while no view of the project was open", async () => {
  commit(assigned());
  await open();
  await shows(ASSIGNED);
});

it("shows a task whose push was missed once the bridge answers again", async () => {
  await open();
  await shows(BEFORE);
  fake.context.session = null; fake.opening = null; runtime.reconcileScopedSyncRuntime();
  commit(assigned());
  reconnect();
  await shows(ASSIGNED);
});

it("keeps a push that lands while the first read is still travelling", async () => {
  hold = Promise.withResolvers();
  await open();
  await vi.waitFor(() => expect(requests.some(({ method }) => method === "sync.snapshot")).toBe(true));
  commit(assigned());
  const woken = runtime.wakeScopedSyncChanges(deviceId, [{ entity_id: projectId, tasks: { task_ids: ["task-3"] } }]);
  hold.resolve();
  await woken;
  await shows(ASSIGNED);
});

it("draws the cached rows at once, before the bridge has answered", async () => {
  hold = Promise.withResolvers();
  commit(assigned());
  await open();
  await shows(BEFORE);
  hold.resolve();
  await shows(ASSIGNED);
});

it("drops a task that was handed on, though the whole list still gives it to this agent", async () => {
  commit(row(1, { trackers: [], assignee: agent(THEM) }));
  await open();
  await shows(["done:#2"]);
});

it("keeps its own lists in charge after a deletion renumbers the stale whole list", async () => {
  commit(assigned());
  await open();
  await shows(ASSIGNED);
  const whole = await cache.readTasksCached(deviceId, projectId);
  await cache.writeTasksRecord(deviceId, projectId, { ...whole.value, read_order: Date.now() + 60_000 });
  await vi.waitFor(async () => expect(rows()).toEqual(ASSIGNED));
  commit(row(1, { trackers: [], assignee: agent(THEM) }));
  await runtime.wakeScopedSyncChanges(deviceId, [{ entity_id: projectId, tasks: { task_ids: ["task-1"] } }]);
  await shows(["in_progress:#3", "done:#2"]);
});

it("names a newly assigned task among the tasks a message can refer to", async () => {
  commit(assigned());
  await open();
  await vi.waitFor(() => expect(entry.tasks().map(({ number }) => number)).toEqual([3, 2, 1]));
});

it("follows only the agent in focus and asks for nothing once it is gone", async () => {
  await open();
  const mine = scopes();
  expect(mine).toEqual([{ assignees: [agent(ME)] }, { tracker_agent_id: ME }]);
  await shows(BEFORE);
  const asked = requests.length;
  entry.follow(ME);
  expect(requests).toHaveLength(asked);
  entry.follow(THEM);
  expect(scopes()).toEqual([{ assignees: [agent(THEM)] }, { tracker_agent_id: THEM }]);
  await shows(["assigned:#1"], THEM);
  entry.dispose();
  expect(scopes()).toEqual([]);
  entry.follow(ME);
  expect(scopes()).toEqual([]);
});

it("keeps the whole list on a bridge that serves no scoped lists", async () => {
  fake.capabilities = { sync: {} };
  await open();
  await shows(BEFORE);
  await cache.writeTasksRecord(deviceId, projectId, { tasks: [...journal.map(({ task: held }) => held), assigned()] });
  await shows(ASSIGNED);
  expect(requests).toEqual([]);
});
