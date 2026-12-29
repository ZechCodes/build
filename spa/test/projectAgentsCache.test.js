import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { readCached, wipeCache, writeCached } from "../src/core/localCache.js";
import { capabilitiesOf } from "../src/core/bridgeApi/v1/index.js";
import { projectAgentsAddress, projectRosterProjection, readProjectAgents, rememberProjectAgentsSupport, syncProjectAgents, validProjectRoster } from "../src/core/projectAgentsCache.js";
import { detailedWorkerRosterGreeting, strictWorkerRosterGreeting } from "./projectWorkerSurfaceGreetings.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
const pin = { id: "pin", project_role: "coordinator" };
const worker = { id: "worker", project_role: "worker", conversation_id: "worker-chat" };
const roster = { entity_id: "owner", pinned_agent_id: "pin", agents: [worker, pin] };
const capabilities = { agents: { projectWorkers: true, projectWorkerSurfaces: true }, tasks: { assignProjectAgent: true } };
beforeEach(async () => { await wipeCache(); });

describe("complete cached project agents", () => {
  it("keeps an unprovisioned project summary when no owner or complete roster exists", () => {
    const project = { project_id: "project", name: "Project" };
    expect(validProjectRoster(undefined, undefined)).toBe(false);
    expect(validProjectRoster({ pinned_agent_id: "pin", agents: [pin] }, undefined)).toBe(false);
    expect(projectRosterProjection([project], { projectWorkers: true }, () => undefined))
      .toEqual([{ ...project, projectRoster: null, assignProjectAgent: false }]);
  });
  it("paints a complete roster only with cached support and never picks a pin by position", async () => {
    await writeCached(projectAgentsAddress("device", "owner"), roster);
    expect(await readProjectAgents("device", "owner")).toBeNull();
    await rememberProjectAgentsSupport("device", capabilities);
    expect(await readProjectAgents("device", "owner")).toEqual(roster);
    await rememberProjectAgentsSupport("device", {});
    expect(await readProjectAgents("device", "owner")).toBeNull();
  });
  it("does not send worker params to older bridges", async () => {
    const call = vi.fn(async () => roster);
    await syncProjectAgents({ deviceId: "device", entityId: "owner", capabilities: {}, call });
    expect(call).not.toHaveBeenCalled();
  });
  it("writes exact owners only, and keeps colliding device owners separate", async () => {
    await rememberProjectAgentsSupport("device", capabilities);
    const call = vi.fn(async () => roster);
    await syncProjectAgents({ deviceId: "device", entityId: "owner", capabilities, call });
    expect(call).toHaveBeenCalledWith("agent.list", { entity_id: "owner", include_project_workers: true, include_surfaces: true });
    expect(await readProjectAgents("device", "owner")).toEqual(roster);
    expect(await readProjectAgents("other", "owner")).toBeNull();
    await syncProjectAgents({ deviceId: "device", entityId: "owner", capabilities, call: async () => ({ ...roster, entity_id: "foreign" }) });
    expect((await readCached(projectAgentsAddress("device", "owner"))).value).toEqual(roster);
  });
  it("keeps requested worker surfaces when the coordinator has no surfaces", async () => {
    const child = { id: "native-child", label: "explore", state: "running", model: "fixture/gpt-6-luna" };
    const call = vi.fn(async (_, params) => ({ ...roster, agents: [
      { ...worker, ...(params.include_surfaces ? { surfaces: { subagents: [child] } } : {}) }, pin,
    ] }));
    await rememberProjectAgentsSupport("device", capabilities);
    await syncProjectAgents({ deviceId: "device", entityId: "owner", capabilities, call });
    expect((await readProjectAgents("device", "owner")).agents).toEqual([
      { ...worker, surfaces: { subagents: [child] } }, pin,
    ]);
  });
  it("refreshes a strict project roster before, during, and after detail support", async () => {
    const since = 2000;
    const child = { id: "native-child", label: "explore", state: "running", started_at: since };
    const idle = { ...worker, state: "live", working: false,
      surface_activity: { agents_running: 0, background_running: false, since: null } };
    const running = { ...idle, working: true, turn_open: false,
      surface_activity: { agents_running: 1, background_running: false, since }, surfaces: { subagents: [child] } };
    const compactRoster = { ...roster, agents: [idle, pin] };
    const detailedRoster = { ...roster, agents: [running, pin] };
    let acceptedCapabilities;
    const read = () => acceptedCapabilities;
    const refresh = async (greeting, detail, reply) => {
      expect(greeting.capabilities).toEqual(expect.arrayContaining(["agents.projectWorkers", "params.strict"]));
      acceptedCapabilities = capabilitiesOf(greeting);
      await rememberProjectAgentsSupport("device", read());
      const call = vi.fn(async (_, params) => {
        if (!detail && Object.hasOwn(params, "include_surfaces")) throw new Error("strict bridge: unknown parameter include_surfaces");
        return reply;
      });
      await syncProjectAgents({ deviceId: "device", entityId: "owner", capabilities: read, call });
      expect(call).toHaveBeenCalledExactlyOnceWith("agent.list", {
        entity_id: "owner", include_project_workers: true, ...(detail ? { include_surfaces: true } : {}),
      });
      expect(read().agents).toMatchObject({ projectWorkers: true, projectWorkerSurfaces: detail });
      const held = await readProjectAgents("device", "owner");
      expect(held).toMatchObject(reply);
      if (!detail) expect(held.agents[0].surfaces?.subagents || []).toEqual([]);
    };
    await refresh(strictWorkerRosterGreeting, false, compactRoster);
    await refresh(detailedWorkerRosterGreeting, true, detailedRoster);
    await refresh(strictWorkerRosterGreeting, false, compactRoster);
  });
  it("an older list cannot revive a removed worker or a retired reader", async () => {
    let finish;
    const pending = syncProjectAgents({ deviceId: "device", entityId: "owner", capabilities,
      call: () => new Promise((resolve) => { finish = resolve; }) });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await writeCached(projectAgentsAddress("device", "owner"), { ...roster, agents: [pin] });
    finish(roster);
    await pending;
    expect((await readCached(projectAgentsAddress("device", "owner"))).value.agents).toEqual([pin]);
    await syncProjectAgents({ deviceId: "device", entityId: "owner", capabilities, call: async () => roster, active: () => false });
    expect((await readCached(projectAgentsAddress("device", "owner"))).value.agents).toEqual([pin]);
  });
  it("refuses a roster digest from a retired transcript generation", async () => {
    await writeCached({ deviceId: "device", entityId: "owner", kind: "thread", sub: "worker-chat" },
      { thread_id: "fresh-thread", thread_generation_revision: 2, retired_thread_ids: ["old-thread"] });
    await syncProjectAgents({ deviceId: "device", entityId: "owner", capabilities, call: async () => ({ ...roster,
      agents: [{ ...worker, thread_id: "old-thread", thread_generation_revision: 1 }, pin] }) });
    expect((await readCached(projectAgentsAddress("device", "owner")))?.value).toBeFalsy();
  });
  it.each([false, true])("a reset between generation read and first roster admission cannot revive its old digest (cached thread: %s)", async (hasThread) => {
    const cache = await import("../src/core/localCache.js");
    const { applyConversationReset } = await import("../src/core/conversationReset.js");
    const threadAddress = { deviceId: "device", entityId: "owner", kind: "thread", sub: "worker-chat" };
    const oldAgent = { ...worker, thread_id: "old-thread", thread_generation_revision: 1 };
    const freshAgent = { ...oldAgent, thread_id: "fresh-thread", thread_generation_revision: 2 };
    if (hasThread) await writeCached(threadAddress, { thread_id: oldAgent.thread_id, thread_generation_revision: 1, items: [] });
    const readMany = cache.readCachedMany;
    let release;
    const spy = vi.spyOn(cache, "readCachedMany").mockImplementation(async (addresses) => {
      const records = await readMany(addresses);
      if (!release && addresses.some((address) => address.kind === "thread" && address.sub === "worker-chat")) {
        await new Promise((resolve) => { release = resolve; });
      }
      return records;
    });
    try {
      const pending = syncProjectAgents({ deviceId: "device", entityId: "owner", capabilities,
        call: async () => ({ ...roster, agents: [oldAgent, pin] }) });
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      await applyConversationReset({ deviceId: "device", active: () => true }, { entity_id: "owner", agent_id: worker.id,
        conversation_id: worker.conversation_id, previous_thread_id: oldAgent.thread_id,
        agent: freshAgent });
      release();
      await pending;
      expect((await readCached(projectAgentsAddress("device", "owner")))?.value).toBeFalsy();
      expect((await readCached(threadAddress)).value.thread_id).toBe("fresh-thread");
      const freshRoster = { ...roster, agents: [freshAgent, pin] };
      await syncProjectAgents({ deviceId: "device", entityId: "owner", capabilities, call: async () => freshRoster });
      expect((await readCached(projectAgentsAddress("device", "owner"))).value).toEqual(freshRoster);
    } finally { release?.(); spy.mockRestore(); }
  });
});

it("feed projections retain exact cached worker models and never duplicate the legacy pin", async () => {
  const { agentModelsFromFeed } = await import("../src/core/agentModelBadge.js");
  const workerWithModel = { ...worker, model: "gpt-6.1-sol" };
  const feed = { projects: [{ projectKey: "device/project", projectRoster: { ...roster, agents: [workerWithModel, pin] } }],
    items: [{ projectKey: "device/project", entity_id: "owner", agents: [pin] }] };
  expect(agentModelsFromFeed(feed, "device/project")[worker.id]).toEqual(workerWithModel);
});


it("rechecks dispatch capabilities after the cache fence is captured", async () => {
  let reads = 0;
  const call = vi.fn(async () => roster);
  await syncProjectAgents({ deviceId: "device", entityId: "owner", capabilities: () => ++reads === 1 ? capabilities : {}, call });
  expect(call).not.toHaveBeenCalled();
});


it.each([null, "missing-pin"])("keeps a complete cached roster with recorded pin %j without promoting a worker", async (pinnedAgentId) => {
  const { cachedFeedView } = await import("../src/core/cachedRows.js");
  const { stampProject, stampRow } = await import("../src/core/feedMerge.js");
  const { projectAgentEntries } = await import("../src/core/inboxProjectAgent.js");
  const member = { ...worker, topic: "Worker topic", project_role: null, ordinal: 1 };
  const recorded = { entity_id: "owner", pinned_agent_id: pinnedAgentId, agents: [member] };
  expect(validProjectRoster(recorded, "owner")).toBe(true);
  await rememberProjectAgentsSupport("device", capabilities);
  await writeCached({ deviceId: "device", entityId: "", kind: "projects" },
    [stampProject({ id: "project", project_id: "project", name: "Project label", entity_id: "owner" }, "device")]);
  await writeCached({ deviceId: "device", entityId: "owner", kind: "row" }, stampRow({
    kind: "project", entity_id: "owner", project_id: "project", agents: [member],
  }, "device"));
  await writeCached(projectAgentsAddress("device", "owner"), recorded);
  expect(await readProjectAgents("device", "owner")).toEqual(recorded);
  const view = await cachedFeedView("device");
  expect(view.projects[0].projectRoster).toEqual(recorded);
  expect(view.projects[0].projectRoster.agents[0].project_role).toBeNull();
  expect(projectAgentEntries(view.projects, view.items, view.runs)[0].name).toBe("Project label");
});
