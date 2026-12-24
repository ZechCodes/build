// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

let cache;
let overview;
let scope;

const settle = async () => {
  for (let turn = 0; turn < 6; turn += 1) await new Promise((done) => setTimeout(done, 0));
};
const message = (sequence, role, body) => ({ type: "message", data: { sequence, role, body } });
const activity = (sequence, summary) => ({ type: "event", data: { sequence, event: "tool_use", summary } });
const rosterAddress = { deviceId: "dev-overview", entityId: "run-overview", kind: "row", sub: "" };
const threadAddress = (id) => ({ deviceId: "dev-overview", entityId: "run-overview", kind: "thread", sub: id });
const workspaceListAddress = { deviceId: "dev-overview", entityId: "", kind: "workspaces" };
const rowAddress = (entityId) => ({ deviceId: "dev-overview", entityId, kind: "row", sub: "" });
const workspaceThreadAddress = (entityId, agentId) => ({ deviceId: "dev-overview", entityId,
  kind: "thread", sub: agentId });
const datedMessage = (sequence, role, body, createdAt) => ({ type: "message",
  data: { sequence, role, body, created_at: createdAt } });
const sectionNames = (rows) => [...overview.overviewHtml(rows).matchAll(
  /<section class="rail-overview-section" aria-label="([^"]+)"/g,
)].map((match) => match[1]);
const agent = (id, changes = {}) => ({ id, name: id, ordinal: 1, working: false,
  unread_count: 0, read_through_sequence: 0, ...changes });

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  overview = await import("../src/core/agentOverview.js");
  scope = (await import("../src/core/cacheScope.js")).scopeFor("dev-overview");
});

describe("expanded agent overview", () => {
  it("keeps unwatched project workers in Overview and follows roster/support invalidations", async () => {
    const rosters = await import("../src/core/projectAgentsCache.js");
    const pin = agent("project-pin");
    const worker = agent("project-worker", { watched: false, conversation_id: "worker-conversation" });
    await cache.writeCached(rosterAddress, { kind: "project", agents: [pin] });
    await rosters.rememberProjectAgentsSupport(scope.deviceId, { agents: { projectWorkers: true } });
    const address = rosters.projectAgentsAddress(scope.deviceId, rosterAddress.entityId);
    const roster = { entity_id: rosterAddress.entityId, pinned_agent_id: pin.id, agents: [pin, worker] };
    await cache.writeCached(address, roster);
    await cache.writeCached(threadAddress("worker-conversation"), { items: [message(1, "agent", "Unwatched work")] });
    const paints = [];
    const reader = overview.createAgentOverview({ scope, projectId: "project-1",
      sources: () => [{ slot: "current", kind: "project", entityId: rosterAddress.entityId,
        section: "project", sectionName: "Project agents", address: rosterAddress }],
      onRows: (rows) => paints.push(rows) });
    try {
      reader.open();
      await vi.waitFor(() => expect(paints.at(-1)?.map((row) => row.id)).toContain(worker.id));
      expect(paints.at(-1).find((row) => row.id === worker.id)).toMatchObject({ watching: false, snippet: "Unwatched work" });
      await cache.writeCached(address, { ...roster, agents: [pin, { ...worker, name: "Left worker" }] });
      await vi.waitFor(() => expect(paints.at(-1)?.find((row) => row.id === worker.id)?.name).toBe("Left worker"));
      await rosters.rememberProjectAgentsSupport(scope.deviceId, {});
      await vi.waitFor(() => expect(paints.at(-1)?.map((row) => row.id)).toEqual([pin.id]));
      await rosters.rememberProjectAgentsSupport(scope.deviceId, { agents: { projectWorkers: true } });
      await vi.waitFor(() => expect(paints.at(-1)?.map((row) => row.id)).toContain(worker.id));
    } finally { reader.close(); }
  });

  it("groups a project's cached agents with its populated workspaces by latest agent message", async () => {
    const projectAddress = rowAddress("run-overview");
    await cache.writeCached(projectAddress, { kind: "project", agents: [agent("project-agent", { name: "Project agent" })] });
    await cache.writeCached(workspaceListAddress, [
      { id: "ws-first", project_id: "project-1", entity_id: "run-first", name: "First workspace" },
      { id: "ws-second", project_id: "project-1", entity_id: "run-second", name: "Second workspace" },
      { id: "ws-empty", project_id: "project-1", entity_id: "run-empty", name: "Empty workspace" },
      { id: "ws-other", project_id: "project-2", entity_id: "run-other", name: "Other project" },
    ]);
    await cache.writeCached(rowAddress("run-first"), { agents: [
      agent("first-older", { name: "First older" }), agent("first-newer", { name: "First newer" }),
    ] });
    await cache.writeCached(rowAddress("run-second"), { agents: [agent("second-agent", { name: "Second agent" })] });
    await cache.writeCached(rowAddress("run-empty"), { agents: [] });
    await cache.writeCached(rowAddress("run-other"), { agents: [agent("other-agent")] });
    await cache.writeCached(workspaceThreadAddress("run-first", "first-older"), { items: [
      datedMessage(1, "agent", "Older first reply", "2026-09-20T10:00:00Z"),
    ] });
    await cache.writeCached(workspaceThreadAddress("run-first", "first-newer"), { items: [
      datedMessage(1, "agent", "Newer first reply", "2026-09-21T10:00:00Z"),
    ] });
    await cache.writeCached(workspaceThreadAddress("run-second", "second-agent"), { items: [
      datedMessage(1, "agent", "Second reply", "2026-09-22T10:00:00Z"),
      datedMessage(2, "user", "Later user prompt", "2026-09-23T10:00:00Z"),
    ] });

    const paints = [];
    const reader = overview.createAgentOverview({ scope, projectId: "project-1", includeProjectWorkspaces: true,
      sources: () => [{ slot: "current", kind: "project", entityId: "run-overview", section: "project",
        sectionName: "Project agents", address: projectAddress }],
      onRows: (rows) => paints.push(rows),
    });
    try {
      reader.open();
      await vi.waitFor(() => expect(paints.at(-1)).toHaveLength(4));
      const rows = paints.at(-1);
      expect(sectionNames(rows)).toEqual(["Project agents", "Second workspace", "First workspace"]);
      expect(rows.map((row) => row.name)).not.toContain("other-agent");
      const firstSection = overview.overviewHtml(rows).split('aria-label="First workspace"')[1];
      expect(firstSection.indexOf("First newer")).toBeLessThan(firstSection.indexOf("First older"));
      expect(rows.find((row) => row.id === "second-agent").lastAgentMessageAt)
        .toBe(Date.parse("2026-09-22T10:00:00Z"));
    } finally {
      reader.close();
    }
  });

  it("refreshes workspace sections when cached threads and the workspace list change", async () => {
    await cache.writeCached(workspaceListAddress, [
      { id: "ws-one", project_id: "project-1", entity_id: "run-one", name: "One" },
      { id: "ws-two", project_id: "project-1", entity_id: "run-two", name: "Two" },
    ]);
    await cache.writeCached(rowAddress("run-one"), { agents: [agent("one-agent")] });
    await cache.writeCached(rowAddress("run-two"), { agents: [agent("two-agent")] });
    await cache.writeCached(workspaceThreadAddress("run-one", "one-agent"), { items: [
      datedMessage(1, "agent", "First", "2026-09-20T10:00:00Z"),
    ] });
    await cache.writeCached(workspaceThreadAddress("run-two", "two-agent"), { items: [
      datedMessage(1, "agent", "Second", "2026-09-21T10:00:00Z"),
    ] });

    const paints = [];
    const reader = overview.createAgentOverview({ scope, projectId: "project-1", includeProjectWorkspaces: true,
      sources: () => [], onRows: (rows) => paints.push(rows),
    });
    try {
      reader.open();
      await vi.waitFor(() => expect(sectionNames(paints.at(-1) || [])).toEqual(["Two", "One"]));

      await cache.writeCached(workspaceThreadAddress("run-one", "one-agent"), { items: [
        datedMessage(2, "agent", "Updated", "2026-09-22T10:00:00Z"),
      ] });
      await vi.waitFor(() => expect(sectionNames(paints.at(-1) || [])).toEqual(["One", "Two"]));

      await cache.writeCached(rowAddress("run-three"), { agents: [agent("three-agent")] });
      await cache.writeCached(workspaceListAddress, [
        { id: "ws-two", project_id: "project-1", entity_id: "run-two", name: "Two" },
        { id: "ws-three", project_id: "project-1", entity_id: "run-three", name: "Three" },
      ]);
      await vi.waitFor(() => expect(sectionNames(paints.at(-1) || [])).toEqual(["Two", "Three"]));
      expect(paints.at(-1).map((row) => row.id)).toEqual(["two-agent", "three-agent"]);
    } finally {
      reader.close();
    }
  });

  it("answers every workspace of the project, with agents or without, and keeps one whose last agent left", async () => {
    await cache.writeCached(workspaceListAddress, [
      { id: "ws-full", project_id: "project-1", entity_id: "run-full", name: "Full" },
      { id: "ws-empty", project_id: "project-1", entity_id: "run-empty", name: "Empty" },
      { id: "ws-bare", project_id: "project-1", name: "Bare" },
      { id: "ws-other", project_id: "project-2", name: "Other project" },
    ]);
    await cache.writeCached(rowAddress("run-full"), { agents: [agent("full-agent")] });
    await cache.writeCached(rowAddress("run-empty"), { agents: [] });

    const paints = [];
    const reader = overview.createAgentOverview({ scope, projectId: "project-1", includeProjectWorkspaces: true,
      sources: () => [], onRows: (rows, shape) => paints.push({ rows, shape }),
    });
    const workspaceNames = () => (paints.at(-1)?.shape?.workspaces || []).map((workspace) => workspace.name);
    try {
      reader.open();
      await vi.waitFor(() => expect(workspaceNames()).toEqual(["Full", "Empty", "Bare"]));
      expect(paints.at(-1).shape.workspaces.map((workspace) => workspace.workspaceId)).toEqual(["ws-full", "ws-empty", "ws-bare"]);

      await cache.writeCached(rowAddress("run-full"), { agents: [] });
      await vi.waitFor(() => expect(paints.at(-1).rows).toEqual([]));
      expect(workspaceNames()).toEqual(["Full", "Empty", "Bare"]);
    } finally {
      reader.close();
    }
  });

  it("prefers current work activity, then unread agent words, then the latest message", () => {
    const thread = { items: [message(1, "agent", "Earlier answer"),
      message(2, "user", "Please check this"), activity(3, "Running tests\nwith details"),
      message(4, "agent", "New answer")], activityDigests: [] };
    expect(overview.overviewSnippet(agent("A", { working: true, unread_count: 1 }), thread)).toBe("Running tests");
    expect(overview.overviewSnippet(agent("A", { unread_count: 1, read_through_sequence: 1 }), thread)).toBe("New answer");
    expect(overview.overviewSnippet(agent("A", { read_through_sequence: 4 }), thread)).toBe("New answer");
    expect(overview.overviewSnippet(agent("A"), { items: [message(1, "user", "My last question")] })).toBe("My last question");
  });

  it("mounts from cached roster and threads without a payload, then redraws on real cache writes", async () => {
    await cache.writeCached(rosterAddress, { kind: "branch", run_id: "run-overview", agents: [
      agent("A", { name: "Test agent", working: true }),
      agent("B", { name: "Review agent", unread_count: 1, read_through_sequence: 2 }),
    ] });
    await cache.writeCached(threadAddress("A"), { items: [activity(3, "Running tests")] });
    await cache.writeCached(threadAddress("B"), { items: [message(3, "agent", "Please review the diff")] });
    const paints = [];
    const reader = overview.createAgentOverview({
      scope,
      sources: () => [{ slot: "current", kind: "branch", entityId: "run-overview", address: rosterAddress }],
      onRows: (rows) => paints.push(rows),
    });
    reader.open();
    await settle();
    expect(paints.at(-1).map(({ name, snippet }) => [name, snippet])).toEqual([
      ["Test agent", "Running tests"], ["Review agent", "Please review the diff"],
    ]);

    await cache.writeCached(threadAddress("A"), { items: [activity(4, "Finishing lint")] });
    await settle();
    expect(paints.at(-1)[0].snippet).toBe("Finishing lint");

    await cache.writeCached(rosterAddress, { kind: "branch", run_id: "run-overview", agents: [agent("C", { name: "New agent" })] });
    await settle();
    expect(paints.at(-1).map((row) => row.name)).toEqual(["New agent"]);
    reader.close();
  });

  it("shows each cached agent's watching state as its roster changes", async () => {
    await cache.writeCached(rosterAddress, { kind: "branch", run_id: "run-overview", agents: [agent("A", { watched: false })] });
    const paints = [];
    const reader = overview.createAgentOverview({ scope,
      sources: () => [{ slot: "current", kind: "branch", entityId: "run-overview", address: rosterAddress }],
      onRows: (rows) => paints.push(rows),
    });
    reader.open();
    await vi.waitFor(() => expect(paints.at(-1)?.[0]?.watching).toBe(false));
    expect(overview.overviewHtml(paints.at(-1))).toContain("Not watching");
    await cache.writeCached(rosterAddress, { kind: "branch", run_id: "run-overview", agents: [agent("A", { watched: true })] });
    await vi.waitFor(() => expect(paints.at(-1)?.[0]?.watching).toBe(true));
    expect(overview.overviewHtml(paints.at(-1))).not.toContain("Not watching");
    reader.close();
  });

  it("marks a muted agent with the level's crossed-out bell (#506)", async () => {
    await cache.writeCached(rosterAddress, { kind: "branch", run_id: "run-overview", agents: [agent("A", { watched: false, level: "muted" })] });
    const paints = [];
    const reader = overview.createAgentOverview({ scope,
      sources: () => [{ slot: "current", kind: "branch", entityId: "run-overview", address: rosterAddress }],
      onRows: (rows) => paints.push(rows),
    });
    reader.open();
    await vi.waitFor(() => expect(paints.at(-1)?.[0]?.watching).toBe(false));
    const html = overview.overviewHtml(paints.at(-1));
    expect(html).toContain('aria-label="Muted"');
    expect(html).toContain("lucide-bell-off");
    expect(html).not.toContain("lucide-eye-off");
    reader.close();
  });

  it("draws no + on a workspace that takes no new agent, and keeps its heading", () => {
    const workspaces = [{ workspaceId: "ws-held", name: "Held" }, { workspaceId: "ws-ready", name: "Ready" }];
    const html = overview.overviewHtml([], { workspaces, takesNewAgent: (workspaceId) => workspaceId !== "ws-held" });
    expect([...html.matchAll(/data-overview-add="([^"]+)"/g)].map((match) => match[1])).toEqual(["ws-ready"]);
    expect(html).toContain('aria-label="Held"');
  });

  it("reads a task agent's transcript through its cached execution context", async () => {
    const taskAddress = { deviceId: "dev-overview", entityId: "task-1", kind: "task", sub: "get" };
    const taskRow = { task_id: "task-1", agents: [agent("task-agent", { name: "Task agent", working: true,
      unread_count: 1, unread_reason: "agent_message" })],
      execution_context: { entity_id: "run-implementation", agent_id: "worker-1", conversation_id: "conversation-1",
        agent: agent("worker-1", { working: false, unread_count: 400, unread_reason: "run_failed",
          read_through_sequence: 6 }) } };
    await cache.writeCached(taskAddress, taskRow);
    await cache.writeCached({ deviceId: "dev-overview", entityId: "run-implementation", kind: "thread", sub: "conversation-1" },
      { items: [message(7, "agent", "Implementation ready")] });
    const paints = [];
    const reader = overview.createAgentOverview({ scope,
      sources: () => [{ slot: "current", kind: "task", entityId: "task-1", address: taskAddress }],
      onRows: (rows) => paints.push(rows),
    });
    reader.open();
    await settle();
    expect(paints.at(-1)).toMatchObject([{ id: "task-agent", name: "Task agent",
      snippet: "Implementation ready", working: false, unread: true, unreadCount: 1, stateWord: "Unread" }]);

    await cache.writeCached(taskAddress, { ...taskRow,
      agents: [agent("task-agent", { name: "Task agent", working: true, unread_count: 0 })],
      execution_context: { ...taskRow.execution_context,
        agent: agent("worker-1", { working: true, unread_count: 400, unread_reason: "run_failed" }) } });
    await cache.writeCached({ deviceId: "dev-overview", entityId: "run-implementation", kind: "thread", sub: "conversation-1" },
      { items: [activity(8, "Applying changes")] });
    await settle();
    expect(paints.at(-1)).toMatchObject([{ snippet: "Applying changes", working: true, unread: false,
      unreadCount: 0, stateWord: "Working" }]);
    reader.close();
  });

  it("uses the execution agent's cache key when a task has no conversation id", async () => {
    const taskAddress = { deviceId: "dev-overview", entityId: "task-2", kind: "task", sub: "get" };
    await cache.writeCached(taskAddress, { task_id: "task-2", agents: [agent("task-agent")],
      execution_context: { entity_id: "run-2", agent_id: "worker-2" } });
    await cache.writeCached({ deviceId: "dev-overview", entityId: "run-2", kind: "thread", sub: "worker-2" },
      { items: [message(1, "agent", "Cached execution reply")] });
    const paints = [];
    const reader = overview.createAgentOverview({ scope,
      sources: () => [{ slot: "current", kind: "task", entityId: "task-2", address: taskAddress }],
      onRows: (rows) => paints.push(rows),
    });
    reader.open();
    await settle();
    expect(paints.at(-1)[0].snippet).toBe("Cached execution reply");
    reader.close();
  });
});

describe("overview scopes (#117)", () => {
  const row = (id, workspaceId, at, section = "workspace") => ({ id, source: "workspace", workspaceId,
    section, sectionName: workspaceId ? `Workspace ${workspaceId}` : "Project agents", name: id,
    snippet: "", lastAgentMessageAt: at, working: false, unread: false });
  const rows = () => [
    row("project-agent", "", 1, "project"),
    ...[1, 2, 3, 4].map((at) => row(`busy-${at}`, "busy", at)),
    row("quiet-1", "quiet", 9),
  ];
  const namesIn = (html, section) => [...html.split(`aria-label="${section}"`)[1].split("</section>")[0]
    .matchAll(/data-overview-agent="([^"]+)"/g)].map((match) => match[1]);

  it("caps each workspace at three by the overview's order on the project's scope, offering the rest", () => {
    const html = overview.overviewHtml(rows(), { showProjectAgents: true, scope: { kind: "project" } });
    expect(namesIn(html, "Workspace busy")).toEqual(["busy-4", "busy-3", "busy-2"]);
    expect(namesIn(html, "Workspace quiet")).toEqual(["quiet-1"]);
    expect(namesIn(html, "Project agents")).toEqual(["project-agent"]);
    expect(html.match(/rail-overview-see-all/g)).toHaveLength(1);
    expect(html).toContain('data-overview-scope="busy" aria-label="See all 4 agents in Workspace busy">See all 4</button>');
    expect(html).toContain('<button type="button" class="rail-overview-open" data-overview-scope="quiet" title="Open Workspace quiet"><span>Workspace quiet</span>');
  });

  it("shows one workspace whole, beside the project's agents, on a workspace scope", () => {
    const html = overview.overviewHtml(rows(), { showProjectAgents: true, scope: { kind: "workspace", workspaceId: "busy" } });
    expect(html).not.toContain("Workspace quiet");
    expect(namesIn(html, "Workspace busy")).toEqual(["busy-4", "busy-3", "busy-2", "busy-1"]);
    expect(html).not.toContain("rail-overview-see-all");
    expect(html).not.toContain("rail-overview-open");
  });

  it("heads every workspace it is told of, agents or none, with its way in and its +", () => {
    const workspaces = [{ workspaceId: "busy", name: "Workspace busy" }, { workspaceId: "idle", name: "Workspace idle" }];
    const html = overview.overviewHtml(rows(), { showProjectAgents: true, scope: { kind: "project" }, workspaces });
    expect(namesIn(html, "Workspace idle")).toEqual([]);
    expect(html).toContain('<button type="button" class="rail-overview-open" data-overview-scope="idle" title="Open Workspace idle"><span>Workspace idle</span>');
    expect(html).toContain('data-overview-add="idle" aria-label="Add an agent to Workspace idle"');
    const scoped = overview.overviewHtml([], { showProjectAgents: false, scope: { kind: "workspace", workspaceId: "idle" }, workspaces });
    expect(scoped).toContain('aria-label="Workspace idle"');
    expect(scoped).not.toContain("Workspace busy");
    expect(scoped).not.toContain("No agents here yet.");
  });

  it("draws every row unscoped when the page has no scope to move between", () => {
    const html = overview.overviewHtml(rows(), { showProjectAgents: true });
    expect(namesIn(html, "Workspace busy")).toHaveLength(4);
    expect(html).not.toContain("rail-overview-see-all");
  });
});

// Agents the reader does not watch are off the strip (#105), and the overview
// is where they are still found: under their own workspace, beside the watched
// ones, wearing the not-watching mark (#186). A workspace is drawn once.
describe("the agents nobody here watches (#105)", () => {
  const row = (id, workspaceId, at, watching, section = "workspace") => ({ id, source: "workspace", workspaceId,
    section, sectionName: workspaceId ? `Workspace ${workspaceId}` : "Project agents", name: id,
    snippet: "", lastAgentMessageAt: at, working: false, unread: false, unreadCount: 0, state: "idle",
    stateWord: "Idle", stateDetail: "", model: "Codex", effort: "", watching });
  const rows = () => [
    row("project-agent", "", 1, true, "project"),
    row("busy-watched", "busy", 2, true),
    row("busy-quiet", "busy", 8, false),
    row("idle-older", "idle", 3, false),
    row("idle-newer", "idle", 9, false),
    row("legacy", "busy", 1, undefined),
  ];
  const workspaces = [{ workspaceId: "busy", name: "Workspace busy" }, { workspaceId: "idle", name: "Workspace idle" }];
  const draw = (scope = { kind: "project" }) => {
    document.body.innerHTML = `<div>${overview.overviewHtml(rows(), { showProjectAgents: true, scope, workspaces })}</div>`;
    return document.body.firstElementChild;
  };
  const ids = (root) => [...root.querySelectorAll("[data-overview-agent]")].map((node) => node.dataset.overviewAgent);
  const marked = (root) => [...root.querySelectorAll(".rail-overview-row-unwatched")].map((node) => node.dataset.overviewAgent);
  const sectionsOf = (root) => [...root.querySelectorAll(":scope > .rail-overview-section")].map((node) => node.getAttribute("aria-label"));

  it("draws each workspace once, its unwatched agents under it with the not-watching mark", () => {
    const root = draw();
    expect(sectionsOf(root)).toEqual(["Project agents", "Workspace idle", "Workspace busy"]);
    expect(root.querySelector(".rail-overview-group")).toBeNull();
    expect(marked(root).sort()).toEqual(["busy-quiet", "idle-newer", "idle-older"]);
    for (const node of root.querySelectorAll(".rail-overview-row-unwatched")) {
      expect(node.querySelector('.rail-overview-watch[aria-label="Not watching"]')).toBeTruthy();
    }
    expect(root.querySelectorAll(".rail-overview-watch")).toHaveLength(3);
    expect(root.querySelectorAll(".rail-overview-add")).toHaveLength(2);
  });

  it("sorts unwatched agents among the watched by state and last word, not apart from them", () => {
    const root = draw();
    expect(ids(root.querySelector('[aria-label="Workspace busy"]'))).toEqual(["busy-quiet", "busy-watched", "legacy"]);
    expect(ids(root.querySelector('[aria-label="Workspace idle"]'))).toEqual(["idle-newer", "idle-older"]);
  });

  it("marks nothing while every agent is watched", () => {
    document.body.innerHTML = overview.overviewHtml(rows().filter((one) => one.watching !== false),
      { showProjectAgents: true, scope: { kind: "project" }, workspaces });
    expect(document.querySelector(".rail-overview-watch")).toBeNull();
  });

  it("keeps a workspace scope to that one workspace, marks and all", () => {
    const root = draw({ kind: "workspace", workspaceId: "busy" });
    expect(sectionsOf(root)).toEqual(["Project agents", "Workspace busy"]);
    expect(marked(root)).toEqual(["busy-quiet"]);
  });
});

// A working agent's unread is from before the run in flight: its word must not
// read over the live work (#201). Failures still come first, and the unread
// count still reaches the workspace heading.
describe("an agent working past an unread message (#201)", () => {
  const stale = { working: true, unread_count: 1, unread_reason: "done" };

  it("says Working, not the Finished it said before this run", () => {
    expect(overview.overviewState(stale)).toMatchObject({ state: "working", word: "Working" });
    for (const reason of ["agent_message", "blocked", "idle_unreported", "interrupted"]) {
      expect(overview.overviewState({ ...stale, unread_reason: reason }).word).toBe("Working");
    }
  });

  it("still says Failed first", () => {
    expect(overview.overviewState({ ...stale, unread_reason: "run_failed" }).word).toBe("Failed");
    expect(overview.overviewState({ ...stale, start_error: "no binary" }).word).toBe("Failed to start");
  });

  it("keeps the unread on the row and its heading, and sorts with what needs the reader", () => {
    const [working] = overview.overviewRows([{ agent: agent("busy", stale), workspaceId: "ws",
      section: "workspace", sectionName: "Workspace ws" }], [{ items: [] }]);
    expect(working).toMatchObject({ stateWord: "Working", unread: true, unreadCount: 1 });
    const quietWaiting = { ...working, id: "quiet", working: false, unread: true, state: "waiting",
      stateWord: "Unread", lastAgentMessageAt: 9 };
    document.body.innerHTML = overview.overviewHtml([quietWaiting, { ...working, lastAgentMessageAt: 10 }],
      { showProjectAgents: false });
    expect([...document.querySelectorAll("[data-overview-agent]")].map((node) => node.dataset.overviewAgent))
      .toEqual(["busy", "quiet"]);
    expect(document.querySelector('.rail-overview-need[title="2 unread"]')).toBeTruthy();
    const section = { rows: [{ ...working, state: "working" }] };
    expect(overview.sectionRank(section)).toBe(3);
  });
});

// #216: an agent whose own loop waits while agents in its panel run is a
// working row, and its snippet says what is running for it.
describe("an agent running through the agents in its panel", () => {
  it("reads as working, and says how many agents run for it", () => {
    const boss = agent("boss", { agents_running: 2 });
    expect(overview.overviewState(boss)).toMatchObject({ state: "working", word: "Working", detail: "2 agents running" });
    expect(overview.overviewSnippet(boss, { items: [] })).toBe("2 agents running");
    expect(overview.overviewSnippet(agent("boss", { agents_running: 1 }), { items: [] })).toBe("1 agent running");
  });

  it("lays the rollup on every cached agent it reads, through the rail's decorate", async () => {
    const projectAddress = rowAddress("run-overview");
    await cache.writeCached(projectAddress, { kind: "project", agents: [agent("boss")] });
    const paints = [];
    const reader = overview.createAgentOverview({ scope, projectId: "project-1",
      decorate: (one) => (one.id === "boss" ? { ...one, agents_running: 1 } : one),
      sources: () => [{ slot: "current", kind: "project", entityId: "run-overview", section: "project",
        sectionName: "Project agents", address: projectAddress }],
      onRows: (rows) => paints.push(rows),
    });
    try {
      reader.open();
      await vi.waitFor(() => expect(paints.at(-1)).toHaveLength(1));
      expect(paints.at(-1)[0]).toMatchObject({ id: "boss", working: true, state: "working" });
    } finally {
      reader.close();
    }
  });
});
