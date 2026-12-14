/** @vitest-environment jsdom */
// The lineage reader (#216): who made whom, read off the device's cached rows
// and nothing else. A pull or a push rewrites a row record; the reader hears
// the record and supplies again, with no read of the wire of its own.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

let localCache, mountAgentLineage, rememberAgentLineageSupport, reader, changes;

const putRow = (entityId, row) =>
  localCache.writeCached({ deviceId: "dev-1", entityId, kind: "row" }, { run_id: entityId, project_id: "proj-1", ...row });

const mount = async (over = {}) => {
  reader = mountAgentLineage({ deviceId: "dev-1", projectId: "proj-1", onChanged: () => changes++, ...over });
  reader.start();
  await vi.waitFor(() => expect(changes).toBeGreaterThan(0));
  return reader;
};

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  changes = 0;
  localCache = await import("../src/core/localCache.js");
  ({ mountAgentLineage } = await import("../src/core/agentLineage.js"));
  ({ rememberAgentLineageSupport } = await import("../src/core/agentLineageSupport.js"));
  // A bridge that announces `agents.createdBy` greeted this device once.
  await rememberAgentLineageSupport("dev-1", { agents: { createdBy: true } });
});

afterEach(() => {
  reader?.dispose();
  reader = null;
});

describe("the Build agents it supplies", () => {
  it("rolls up complete project worker descendants and refreshes roster/support changes", async () => {
    const rosterCache = await import("../src/core/projectAgentsCache.js");
    const pin = { id: "project-pin" };
    const worker = { id: "project-worker", created_by: pin.id };
    const child = { id: "project-child", created_by: worker.id, working: true };
    await localCache.writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" },
      [{ id: "proj-1", entity_id: "run-project" }]);
    await putRow("run-project", { kind: "project", agents: [pin] });
    await rosterCache.rememberProjectAgentsSupport("dev-1", { agents: { projectWorkers: true } });
    const address = rosterCache.projectAgentsAddress("dev-1", "run-project");
    const roster = { entity_id: "run-project", pinned_agent_id: pin.id, agents: [pin, worker, child] };
    await localCache.writeCached(address, roster);
    await mount();
    expect(reader.buildAgentsFor(pin.id)).toEqual([expect.objectContaining({ id: worker.id, state: "running" })]);
    expect(reader.buildAgentsFor(worker.id)).toEqual([expect.objectContaining({ id: child.id, state: "running" })]);
    expect(reader.decorate(pin).agents_running).toBe(1);
    await localCache.writeCached(address, { ...roster, agents: [pin, worker, { ...child, working: false }] });
    await vi.waitFor(() => expect(reader.decorate(pin).agents_running).toBeUndefined());
    expect(reader.buildAgentsFor(worker.id)[0].state).not.toBe("running");
    await rosterCache.rememberProjectAgentsSupport("dev-1", {});
    await vi.waitFor(() => expect(reader.buildAgentsFor(pin.id)).toBeNull());
    await rosterCache.rememberProjectAgentsSupport("dev-1", { agents: { projectWorkers: true } });
    await vi.waitFor(() => expect(reader.buildAgentsFor(pin.id)).toHaveLength(1));
  });

  it("reads nothing until it is started", async () => {
    await putRow("run-a", { kind: "workspace", workspace_id: "ws-a", agents: [{ id: "worker", created_by: "boss" }] });
    reader = mountAgentLineage({ deviceId: "dev-1", projectId: "proj-1", onChanged: () => changes++ });
    await new Promise((settled) => setTimeout(settled, 50));
    expect(changes).toBe(0);
    expect(reader.buildAgentsFor("boss")).toBeNull();
    reader.start();
    await vi.waitFor(() => expect(reader.buildAgentsFor("boss")).toHaveLength(1));
  });

  it("reads the agents a cached row names as made by this one", async () => {
    await putRow("run-boss", { kind: "project", agents: [{ id: "boss" }] });
    await putRow("run-a", { kind: "workspace", workspace_id: "ws-a", title: "Fix login", agents: [{ id: "worker", name: "Login fixer", created_by: "boss" }] });
    await mount();
    expect(reader.buildAgentsFor("boss")).toEqual([expect.objectContaining({
      id: "worker", name: "Login fixer", entity_id: "run-a", workspace_id: "ws-a", workspace_name: "Fix login",
    })]);
    expect(reader.buildAgentsFor("worker")).toBeNull();
  });

  it("supplies again when a row it holds is rewritten, and counts the creator running", async () => {
    await putRow("run-boss", { kind: "project", agents: [{ id: "boss" }] });
    await putRow("run-a", { kind: "workspace", workspace_id: "ws-a", agents: [{ id: "worker", created_by: "boss" }] });
    await mount();
    expect(reader.decorate({ id: "boss" }).agents_running).toBeUndefined();

    const before = changes;
    await putRow("run-a", { kind: "workspace", workspace_id: "ws-a", agents: [{ id: "worker", created_by: "boss", working: true }] });
    await vi.waitFor(() => expect(changes).toBeGreaterThan(before));
    expect(reader.buildAgentsFor("boss")[0].state).toBe("running");
    expect(reader.decorate({ id: "boss" }).agents_running).toBe(1);
  });

  it("drops a Build agent whose row no longer carries it", async () => {
    await putRow("run-a", { kind: "workspace", workspace_id: "ws-a", agents: [{ id: "worker", created_by: "boss" }] });
    await mount();
    const before = changes;
    await putRow("run-a", { kind: "workspace", workspace_id: "ws-a", agents: [] });
    await vi.waitFor(() => expect(changes).toBeGreaterThan(before));
    expect(reader.buildAgentsFor("boss")).toBeNull();
  });

  // A row is rewritten on every pull and push, mostly for things that are no
  // business of the lineage (a message, a read cursor). The rail repaints on
  // `onChanged`, so it hears only of what moved who made whom or what runs.
  it("says nothing when a rewritten row moved nothing it answers", async () => {
    await putRow("run-a", { kind: "workspace", workspace_id: "ws-a", agents: [{ id: "worker", created_by: "boss" }] });
    await mount();
    const before = changes;
    await putRow("run-a", { kind: "workspace", workspace_id: "ws-a", agents: [{ id: "worker", created_by: "boss", unread_count: 3 }] });
    // Long enough for the read that write set off to land.
    await new Promise((settled) => setTimeout(settled, 100));
    expect(changes).toBe(before);
    await putRow("run-b", { kind: "workspace", workspace_id: "ws-b", agents: [{ id: "worker-b", created_by: "boss", working: true }] });
    await vi.waitFor(() => expect(reader.buildAgentsFor("boss")).toHaveLength(2));
    expect(changes).toBe(before + 1);
  });

  it("reads another project's rows for nothing", async () => {
    await putRow("run-x", { kind: "workspace", project_id: "proj-2", agents: [{ id: "stranger", created_by: "boss" }] });
    await mount();
    expect(reader.buildAgentsFor("boss")).toBeNull();
  });

  it("lays its own agents' sub-agents into the rollup too", async () => {
    await putRow("run-a", { kind: "workspace", workspace_id: "ws-a", agents: [
      { id: "solo", surfaces: { subagents: [{ id: "s1", state: "running", started_at: 1000 }] } },
    ] });
    await mount();
    expect(reader.decorate({ id: "solo" }).agents_running).toBe(1);
  });

  it("supplies nothing, and reads nothing, without a device and a project", () => {
    const unnamed = mountAgentLineage({ deviceId: "", projectId: "proj-1", onChanged: () => changes++ });
    unnamed.start();
    expect(unnamed.buildAgentsFor("boss")).toBeNull();
    const agent = { id: "boss" };
    expect(unnamed.decorate(agent)).toBe(agent);
    unnamed.dispose();
  });
});

// #221: whether a machine's agents name their makers is the bridge's
// `agents.createdBy` capability, read from the cache the greeting wrote —
// not guessed from whether some row happens to carry `created_by`.
describe("gated on agents.createdBy", () => {
  it("lists no Build agents for a machine whose bridge never announced it", async () => {
    await rememberAgentLineageSupport("dev-1", { agents: { createdBy: false } });
    await putRow("run-a", { kind: "workspace", workspace_id: "ws-a", agents: [
      { id: "worker", created_by: "boss", working: true },
      { id: "solo", surfaces: { subagents: [{ id: "s1", state: "running", started_at: 1000 }] } },
    ] });
    await mount();
    expect(reader.buildAgentsFor("boss")).toBeNull();
    expect(reader.decorate({ id: "boss" }).agents_running).toBeUndefined();
    // The harness's own sub-agents are no Build agents: they still roll up.
    expect(reader.decorate({ id: "solo" }).agents_running).toBe(1);
  });

  it("lists them once a greeting says the bridge names makers", async () => {
    await rememberAgentLineageSupport("dev-1", { agents: { createdBy: false } });
    await putRow("run-a", { kind: "workspace", workspace_id: "ws-a", agents: [{ id: "worker", created_by: "boss" }] });
    await mount();
    expect(reader.buildAgentsFor("boss")).toBeNull();
    await rememberAgentLineageSupport("dev-1", { agents: { createdBy: true } });
    await vi.waitFor(() => expect(reader.buildAgentsFor("boss")).toHaveLength(1));
  });
});

// #226: the rows the bridge writes are branch rows, a workspace's included.
// Which workspace or project owns a row's run is in the cached lists, so the
// reader joins those too — and hears them move.
describe("where its Build agents live", () => {
  const putList = (kind, value) => localCache.writeCached({ deviceId: "dev-1", entityId: "", kind }, value);
  const onBranchRow = (runId, agents) => putRow(runId, { kind: "branch", branch: `build/${runId}`, title: `goal ${runId}`, agents });

  it("names a workspace's agent by the workspace whose run its row is", async () => {
    await putList("projects", [{ project_id: "proj-1", name: "Build", entity_id: "run-boss" }]);
    await putList("workspaces", [{ id: "ws-a", project_id: "proj-1", name: "Skrift validation", entity_id: "run-a" }]);
    await onBranchRow("run-boss", [{ id: "boss" }, { id: "deputy", created_by: "boss" }]);
    await onBranchRow("run-a", [{ id: "worker", created_by: "boss" }]);
    await mount();
    const byId = Object.fromEntries(reader.buildAgentsFor("boss").map((entry) => [entry.id, entry]));
    expect(byId.deputy).toMatchObject({ kind: "project", workspace_id: null });
    expect(byId.worker).toMatchObject({ kind: "workspace", workspace_id: "ws-a", workspace_name: "Skrift validation" });
  });

  it("supplies again when the workspace list lands after the rows", async () => {
    await onBranchRow("run-a", [{ id: "worker", created_by: "boss" }]);
    await mount();
    expect(reader.buildAgentsFor("boss")[0].kind).toBe("branch");
    await putList("workspaces", [{ id: "ws-a", project_id: "proj-1", name: "Skrift validation", entity_id: "run-a" }]);
    await vi.waitFor(() => expect(reader.buildAgentsFor("boss")[0]).toMatchObject({ kind: "workspace", workspace_id: "ws-a" }));
  });
});

describe("the running clock from cached agent rows", () => {
  it("stops an unwatched child's clock from a board recovery without opening its conversation", async () => {
    const { enrichDeviceRuntimeBoard, enrichDeviceRuntimeState } = await import("../src/core/scopedDeviceRuntime.js");
    const { pushFence } = await import("../src/core/pushFence.js");
    const { railWorkStatus } = await import("../src/core/agentRailModel.js");
    const now = Date.parse("2026-12-06T22:00:00Z");
    const parent = { id: "parent", state: "live", working: false };
    const child = (id, seconds) => ({ id, created_by: parent.id, watched: false,
      state: "live", working: true, turn_open: true,
      working_time: { since: new Date(now - seconds * 1000).toISOString() } });
    const stopped = child("finished", 90);
    const sibling = child("sibling", 30);
    const workspace = (agent) => ({ run_id: agent.id, project_id: "proj-1", agents: [agent] });
    const idle = (agent) => ({ ...agent, working: false, working_time: null, turn_open: false });
    const recover = (agents, fence) =>
      enrichDeviceRuntimeBoard("dev-1", { items: [], runs: agents.map(workspace) }, () => true, { fence });
    const clocks = () => Object.fromEntries(reader.buildAgentsFor(parent.id).map(({ id, started_at }) => [id, started_at]));
    const parentClock = () => railWorkStatus(null, now, [], "Agent", reader.decorate(parent)).working;
    await putRow("project", { kind: "project", agents: [parent] });
    for (const agent of [stopped, sibling]) await putRow(agent.id, { kind: "workspace", agents: [agent] });
    await mount();
    expect(clocks()).toEqual({ finished: now - 90000, sibling: now - 30000 });
    expect(parentClock()).toBe("1:30");

    // Unwatched runs carry their digests in runs, with no matching inbox item.
    await recover([idle(stopped), sibling]);
    await vi.waitFor(() => expect(clocks()).toEqual({ finished: null, sibling: now - 30000 }));
    expect(reader.decorate(parent).agents_running).toBe(1);
    expect(parentClock()).toBe("1:30");

    await recover([idle(stopped), idle(sibling)]);
    await vi.waitFor(() => expect(parentClock()).toBe(""));
    expect(clocks()).toEqual({ finished: null, sibling: null });

    const oldRead = pushFence();
    await enrichDeviceRuntimeState("dev-1", stopped.id, workspace(child(stopped.id, 2)), () => true, { pushed: true });
    await vi.waitFor(() => expect(parentClock()).toBe("0:02"));
    await recover([idle(stopped), idle(sibling)], oldRead);
    expect(clocks()).toEqual({ finished: now - 2000, sibling: null });
    expect((await localCache.readCached({ deviceId: "dev-1", entityId: stopped.id, kind: "row" })).value.agents[0])
      .toMatchObject({ working: true, working_time: child(stopped.id, 2).working_time });
  });

  it("keeps unwatched descendants in lineage on devices with only a cached board run", async () => {
    const live = { id: "worker", created_by: "parent", working: true, watched: false };
    const feed = { deviceId: "dev-1", entityId: "", kind: "feed" };
    const run = { run_id: "worker-owner", project_id: "proj-1", agents: [live] };
    await localCache.writeCached(feed, { items: [], runs: [run] });
    await mount();
    expect(reader.buildAgentsFor("parent")?.[0]?.state).toBe("running");

    await localCache.writeCached(feed, { items: [], runs: [{ ...run, agents: [{ ...live, working: false }] }] });
    await vi.waitFor(() => expect(reader.buildAgentsFor("parent")?.[0]?.state).toBe("idle"));
  });

  it("replaces old surface activity with a compact idle observation for an unopened child", async () => {
    const { enrichDeviceRuntimeState } = await import("../src/core/scopedDeviceRuntime.js");
    const { railWorkStatus } = await import("../src/core/agentRailModel.js");
    const now = Date.parse("2026-12-06T22:00:00Z");
    const parent = { id: "parent", state: "live", working: false };
    const child = { id: "worker", state: "live", working: false, turn_open: false, created_by: parent.id,
      surfaces: { shells: [{ state: "running", started_at: now - 62000 }] } };
    await putRow("parent-owner", { agents: [parent] });
    await putRow("worker-owner", { agents: [child] });
    await mount();
    const parentClock = () => railWorkStatus(null, now, [], "Agent", reader.decorate(parent)).working;
    expect(parentClock()).toBe("1:02");
    const { surfaces: _surfaces, ...compact } = child;
    const observe = (surface_activity) => enrichDeviceRuntimeState("dev-1", "worker-owner", { agents: [{
      ...compact, surface_activity,
    }] }, () => true);
    await observe({ agents_running: 0, background_running: true, since: now - 62000 });
    expect(parentClock()).toBe("1:02");
    await observe({ agents_running: 0, background_running: false, since: null });
    await vi.waitFor(() => expect(parentClock()).toBe(""));
    expect(reader.buildAgentsFor(parent.id)[0].state).toBe("idle");

    await observe({ agents_running: 1, background_running: false, since: now - 3000 });
    await vi.waitFor(() => expect(parentClock()).toBe("0:03"));
    expect(reader.buildAgentsFor(parent.id)[0].state).toBe("running");
  });

  it("keeps old-device surface facts only while their process identity matches", async () => {
    const { enrichDeviceRuntimeState } = await import("../src/core/scopedDeviceRuntime.js");
    const old = { id: "worker", state: "live", working: false, created_by: "parent",
      surface_session_generation: "first", surfaces: { shells: [{ state: "running", started_at: 1000 }] } };
    const other = { deviceId: "dev-2", entityId: "worker-owner", kind: "row" };
    const { surfaces, ...compact } = old;
    await localCache.writeCached(other, { agents: [old] });
    await putRow("worker-owner", { agents: [old] });
    await mount();
    await enrichDeviceRuntimeState("dev-1", "worker-owner", { agents: [compact] }, () => true);
    expect(reader.buildAgentsFor("parent")[0].state).toBe("running");
    await enrichDeviceRuntimeState("dev-1", "worker-owner", { agents: [{
      ...compact, surface_session_generation: "second",
    }] }, () => true);
    await vi.waitFor(() => expect(reader.buildAgentsFor("parent")[0].state).toBe("idle"));
    expect((await localCache.readCached(other)).value.agents[0].surfaces).toEqual(surfaces);
  });

  it("keeps worker activity when the project owner's branch push carries only its pin", async () => {
    const { enrichDeviceRuntimeState } = await import("../src/core/scopedDeviceRuntime.js");
    const { projectAgentsAddress, rememberProjectAgentsSupport } = await import("../src/core/projectAgentsCache.js");
    const pin = { id: "pin", working: true, state: "live" };
    const worker = { id: "worker", created_by: "pin", working: true, state: "live" };
    const address = projectAgentsAddress("dev-1", "project-owner");
    await localCache.writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" },
      [{ id: "proj-1", entity_id: "project-owner" }]);
    await rememberProjectAgentsSupport("dev-1", { agents: { projectWorkers: true } });
    await putRow("project-owner", { kind: "project", agents: [pin] });
    await localCache.writeCached(address, { entity_id: "project-owner", pinned_agent_id: pin.id, agents: [pin, worker] });
    await mount();

    await enrichDeviceRuntimeState("dev-1", "project-owner", {
      kind: "branch", run_id: "project-owner", agents: [{ ...pin, working: false }],
    }, () => true, { pushed: true, complete: true });
    const roster = (await localCache.readCached(address)).value;
    expect(roster.agents.map((agent) => agent.working)).toEqual([false, true]);
    expect(reader.buildAgentsFor(pin.id)[0].state).toBe("running");
  });

  it("clears the parent's clock when a complete project roster omits its surface-only worker", async () => {
    const { enrichDeviceRuntimeState } = await import("../src/core/scopedDeviceRuntime.js");
    const { projectAgentsAddress, rememberProjectAgentsSupport } = await import("../src/core/projectAgentsCache.js");
    const { railWorkStatus } = await import("../src/core/agentRailModel.js");
    const now = Date.parse("2026-12-06T22:00:00Z");
    const pin = { id: "pin", state: "live", working: false };
    const worker = { id: "worker", created_by: pin.id, working: false, state: "live",
      surface_activity: { agents_running: 1, background_running: false, since: now - 20000 } };
    const owner = "project-owner";
    const address = projectAgentsAddress("dev-1", owner);
    const roster = (...agents) => ({ entity_id: owner, pinned_agent_id: pin.id, agents });
    const clock = () => railWorkStatus(null, now, [], "Agent", reader.decorate(pin)).working;
    await localCache.writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" }, [{ id: "proj-1", entity_id: owner }]);
    await rememberProjectAgentsSupport("dev-1", { agents: { projectWorkers: true } });
    await localCache.writeCached(address, roster(pin, worker));
    await mount();
    expect(clock()).toBe("0:20");

    await enrichDeviceRuntimeState("dev-1", owner, roster(pin), () => true, { complete: true });
    await vi.waitFor(() => expect(clock()).toBe(""));
    const cached = (await localCache.readCached(address)).value.agents[1];
    expect(cached.state).toBe("idle");
    expect(cached).not.toHaveProperty("surface_activity");
  });

  it("ignores compact activity already held by an idle child", async () => {
    const parent = { id: "parent", state: "live" };
    const child = { id: "worker", created_by: parent.id, state: "idle", working: false,
      surface_activity: { agents_running: 1, background_running: true, since: 1000 } };
    await putRow("parent-owner", { agents: [parent] });
    await putRow("worker-owner", { agents: [child] });
    await mount();
    expect(reader.buildAgentsFor(parent.id)[0]).toMatchObject({ started_at: null, state: "idle" });
    expect(reader.decorate(parent).running_time).toBeUndefined();
  });

  it("uses the new working interval when the cache missed the idle row", async () => {
    const { railWorkStatus } = await import("../src/core/agentRailModel.js");
    const now = Date.parse("2026-12-06T22:00:00Z");
    const clock = (agent) => railWorkStatus(null, now, [], "Agent", reader.decorate(agent)).working;
    const withSince = (seconds) => ({
      id: "worker", state: "live", working: true, turn_open: true,
      working_time: { since: new Date(now - seconds * 1000).toISOString() },
    });
    const old = withSince(7200);
    const next = withSince(5);
    await putRow("run-a", { kind: "workspace", agents: [old] });
    await mount();
    expect(clock(old)).toBe("2:00");

    const before = changes;
    await putRow("run-a", { kind: "workspace", agents: [next] });
    await vi.waitFor(() => expect(changes).toBeGreaterThan(before));
    expect(clock(next)).toBe("0:05");
  });

  it("keeps the clock when a parent wakes while its Build child runs", async () => {
    const { railWorkStatus } = await import("../src/core/agentRailModel.js");
    const now = Date.parse("2026-12-06T22:00:00Z");
    const workingTime = (seconds) => ({ since: new Date(now - seconds * 1000).toISOString() });
    const parent = { id: "parent", state: "live", working: true, turn_open: true, working_time: workingTime(158) };
    const child = { id: "child", created_by: parent.id, working: true, working_time: workingTime(50) };
    const putParent = (agent) => putRow("run-parent", { kind: "workspace", agents: [agent] });
    await putParent(parent);
    await putRow("run-child", { kind: "workspace", agents: [child] });
    await mount();
    const status = (agent) => railWorkStatus(null, now, [], "Agent", reader.decorate(agent));
    const observe = async (agent) => {
      const before = changes;
      await putParent(agent);
      await vi.waitFor(() => expect(changes).toBeGreaterThan(before));
      return status(agent);
    };
    expect(status(parent)).toMatchObject({ working: "2:38", workMode: "own" });
    const background = { ...parent, working: false, turn_open: false, working_time: null };
    expect(await observe(background)).toMatchObject({ working: "2:38", workMode: "background" });

    const awake = { ...parent, working_time: workingTime(5) };
    expect(await observe(awake)).toMatchObject({ working: "2:38", workMode: "own" });
    await putParent({ ...awake, unread_count: 1 });
    expect(status({ ...awake, unread_count: 1 })).toMatchObject({ working: "2:38", workMode: "own" });
    expect(await observe({ ...awake, working_time: workingTime(2) })).toMatchObject({ working: "0:02", workMode: "own" });
  });

  it("ignores retained shell and workflow activity when the agent ends", async () => {
    const { railBubbles, railWorkStatus } = await import("../src/core/agentRailModel.js");
    const now = Date.parse("2026-12-06T22:00:00Z");
    const agent = {
      id: "worker", created_by: "boss", state: "live", working: false, turn_open: false,
      surfaces: {
        shells: [{ state: "running", started_at: now - 5000 }],
        workflows: [{ state: "running" }],
      },
    };
    const bubbleOf = (row) => railBubbles({ agents: [reader.decorate(row)] })[0];
    await putRow("run-a", { kind: "workspace", agents: [agent] });
    await mount();
    expect(bubbleOf(agent)).toMatchObject({ working: true, tooltip: { workMode: "background" } });
    expect(reader.buildAgentsFor("boss")[0].state).toBe("running");

    const ended = { ...agent, state: "ended" };
    const before = changes;
    await putRow("run-a", { kind: "workspace", agents: [ended] });
    expect(bubbleOf(ended)).toMatchObject({ working: false, tooltip: { status: "idle", workMode: "" } });
    expect(railWorkStatus(null, now, [], "Agent", reader.decorate(ended)).working).toBe("");
    await vi.waitFor(() => expect(changes).toBeGreaterThan(before));
    expect(reader.buildAgentsFor("boss")[0].state).toBe("idle");
  });
});
