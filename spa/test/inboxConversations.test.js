import { describe, expect, it } from "vitest";
import { CACHE_FRESHNESS } from "../src/core/cacheFreshness.js";
import { liveFeedSnapshot } from "../src/core/feedMerge.js";
import { activeConversationKey, everyAgentRow, inboxConversations } from "../src/core/inboxConversations.js";

const projectKey = "device/project-1";
const T1 = "2026-12-14T10:00:00Z";
const T2 = "2026-12-14T11:00:00Z";
const T3 = "2026-12-14T12:00:00Z";
const ms = (iso) => Date.parse(iso);
const taskKey = (id, key = projectKey) => `task:${JSON.stringify([key, id])}`;

const agent = (id, fields = {}) => ({ id, watched: true, unread_count: 0, ...fields });

function snapshot({ workspaceAgents = [agent("worker", { name: "Rail fix", last_message_at: T2 })],
  projectAgents = [agent("coordinator", { topic: "Plan the inbox", last_message_at: T1 })], projectRoster = null } = {}) {
  const view = liveFeedSnapshot({
    items: [{ kind: "branch", project_id: "project-1", run_id: "workspace-run", agents: workspaceAgents }],
    runs: [{ project_id: "project-1", run_id: "project-run", agents: projectAgents }],
  }, { projects: [{ id: "project-1", name: "Build", entity_id: "project-run" }] }, {
    workspaces: [{ id: "workspace-1", name: "Navigation", project_id: "project-1", entity_id: "workspace-run", status: "ready" }],
  }, "device");
  if (!projectRoster) return view;
  return { ...view, projects: view.projects.map((project) => ({ ...project, projectRoster })) };
}

const byKey = (rows) => new Map(rows.map((row) => [row.key, row]));
const chatKey = (agentId) => `chat:${JSON.stringify([projectKey, agentId])}`;

describe("inboxConversations chat rows", () => {
  it("lists one row per watched workspace and project agent with its exact route", () => {
    const rows = inboxConversations(snapshot());
    const worker = byKey(rows).get(chatKey("worker"));
    expect(worker).toMatchObject({
      kind: "chat", projectKey, project: "Build", name: "Rail fix", detail: "Navigation",
      unreadCount: 0, working: false, done: false, doneAtMs: null, lastMessageMs: ms(T2),
      route: { name: "workspace", deviceId: "device", projectId: "project-1", workspaceId: "workspace-1",
        tab: "changes", agent: "worker" },
    });
    const coordinator = byKey(rows).get(chatKey("coordinator"));
    expect(coordinator).toMatchObject({
      kind: "chat", name: "Project Agent", lastMessageMs: ms(T1),
      route: { name: "project", deviceId: "device", projectId: "project-1", agent: "coordinator" },
    });
    expect(coordinator.detail).toBeUndefined();
  });

  it("names where each chat is stored and which thread it reads, for exact read reports", () => {
    const rows = byKey(inboxConversations(snapshot({
      workspaceAgents: [agent("worker", { conversation_id: "conversation-9", thread_id: "thread-3", thread_generation_revision: 5 })],
    })));
    expect(rows.get(chatKey("worker"))).toMatchObject({ deviceId: "device", entityId: "workspace-run", agentId: "worker",
      conversationId: "conversation-9", threadId: "thread-3", threadGeneration: 5 });
    expect(rows.get(chatKey("coordinator"))).toMatchObject({ entityId: "project-run", conversationId: null, threadId: null,
      threadGeneration: null });
  });

  it("leaves out unwatched agents and adds no workspace or project rows", () => {
    const rows = inboxConversations(snapshot({ workspaceAgents: [agent("worker", { watched: false })] }));
    expect(rows.map((row) => row.key)).toEqual([chatKey("coordinator")]);
    expect(rows.every((row) => row.kind === "chat")).toBe(true);
  });

  it("says which agents are watched, taking one without the mark as watched", () => {
    const rows = byKey(everyAgentRow(snapshot({ workspaceAgents: [
      agent("watched"), agent("background", { watched: false }), agent("unmarked", { watched: undefined }),
    ] })));
    expect(["watched", "background", "unmarked"].map((id) => rows.get(chatKey(id)).watched)).toEqual([true, false, true]);
  });

  it("carries each agent's own unread, running and ended state", () => {
    const rows = byKey(inboxConversations(snapshot({ workspaceAgents: [
      agent("busy", { unread_count: 3, working: true }),
      agent("background", { agents_running: 1 }),
      agent("finished", { state: "ended", ended_at: T3, unread_count: 1 }),
    ] })));
    expect(rows.get(chatKey("busy"))).toMatchObject({ unreadCount: 3, working: true, done: false });
    expect(rows.get(chatKey("background"))).toMatchObject({ working: true });
    expect(["busy", "background", "finished"].map((id) => rows.get(chatKey(id)).standing.state)).toEqual(["working", "working", "waiting"]);
    expect(rows.get(chatKey("finished"))).toMatchObject({ unreadCount: 1, working: false, done: true, doneAtMs: ms(T3) });
  });

  it("reads message times from last_message_at only, without sorting", () => {
    const rows = inboxConversations(snapshot({
      workspaceAgents: [agent("older", { last_message_at: T1, working: true, unread_count: 5 }),
        agent("silent", { last_activity: T3 }), agent("newer", { last_message_at: T3 })],
      projectAgents: [agent("middle", { last_message_at: T2 })],
    }));
    expect(rows.map((row) => row.key)).toEqual([chatKey("older"), chatKey("silent"), chatKey("newer"), chatKey("middle")]);
    expect(byKey(rows).get(chatKey("silent")).lastMessageMs).toBeNull();
  });

  it("reads the complete project roster, including project workers, ahead of the legacy owner row", () => {
    const projectRoster = { entity_id: "project-run", pinned_agent_id: "coordinator", agents: [
      agent("coordinator", { project_role: "coordinator" }),
      agent("helper", { project_role: "worker", name: "Helper" }),
    ] };
    const rows = byKey(inboxConversations(snapshot({ projectAgents: [agent("stale")], projectRoster })));
    expect(rows.has(chatKey("stale"))).toBe(false);
    expect(rows.get(chatKey("helper"))).toMatchObject({ name: "Helper",
      route: { name: "project", projectId: "project-1", agent: "helper" } });
  });

  it("reads the freshest cached copy of a roster", () => {
    const view = snapshot({ workspaceAgents: [agent("worker", { unread_count: 1 })] });
    const fresher = { ...view.items[0], agents: [agent("worker", { unread_count: 4 })], [CACHE_FRESHNESS]: { at: 2, order: 0 } };
    const rows = inboxConversations({ ...view, runs: [...view.runs, fresher] });
    expect(rows.filter((row) => row.key === chatKey("worker")).map((row) => row.unreadCount)).toEqual([4]);
  });

  it("dedupes an agent listed by both its workspace and the project, keeping its workspace page", () => {
    const rows = inboxConversations(snapshot({ projectAgents: [agent("coordinator"), agent("worker")] }));
    const workers = rows.filter((row) => row.key === chatKey("worker"));
    expect(workers).toHaveLength(1);
    expect(workers[0].route).toMatchObject({ name: "workspace", workspaceId: "workspace-1" });
  });

  it("names an unnamed agent like the rail does", () => {
    const rows = inboxConversations(snapshot({ workspaceAgents: [agent("worker", { ordinal: 2 })] }));
    expect(byKey(rows).get(chatKey("worker")).name).toBe("Agent 2");
  });
});

describe("inboxConversations task rows", () => {
  const taskRow = (overrides = {}) => ({ key: "tracker_task:task-1", kind: "tracker_task", taskId: "task-1",
    deviceId: "device", projectKey, project: "Build", name: "#7 Fix it", unreadCount: 2, working: false,
    done: false, doneAtMs: null, lastMessageMs: ms(T3),
    route: { name: "trackerTask", deviceId: "device", projectId: "project-1", taskId: "task-1" }, ...overrides });

  it("scopes task keys by project and keeps their fields after the chats", () => {
    const rows = inboxConversations({ ...snapshot(), tasks: [taskRow(), taskRow({ key: "tracker_task:task-2",
      taskId: "task-2", done: true, doneAtMs: ms(T3), lastMessageMs: null })] });
    expect(rows.map((row) => row.key)).toEqual([chatKey("worker"), chatKey("coordinator"), taskKey("task-1"), taskKey("task-2")]);
    expect(rows[2]).toMatchObject({ kind: "task", taskId: "task-1", unreadCount: 2, name: "#7 Fix it" });
    expect(rows[3]).toMatchObject({ kind: "task", done: true, doneAtMs: ms(T3) });
  });

  it("keeps copies of a task ID on separate devices independently addressable", () => {
    const otherProject = "other/project-1";
    const tasks = [taskRow(), taskRow({ deviceId: "other", projectKey: otherProject })];
    expect(inboxConversations({ tasks }).map(row => row.key)).toEqual([taskKey("task-1"), taskKey("task-1", otherProject)]);
  });
});

describe("activeConversationKey", () => {
  const rows = inboxConversations({ ...snapshot(), tasks: [{ key: "tracker_task:task-1", taskId: "task-1",
    deviceId: "device", projectKey, lastMessageMs: null }] });
  const workspaceRoute = { name: "workspace", deviceId: "device", projectId: "project-1", workspaceId: "workspace-1", tab: "files" };
  const projectRoute = { name: "project", deviceId: "device", projectId: "project-1" };

  it("stands on the agent the route names, whatever tab is open", () => {
    expect(activeConversationKey(rows, { ...workspaceRoute, agent: "worker" })).toBe(chatKey("worker"));
    expect(activeConversationKey(rows, { ...projectRoute, agent: "coordinator", tab: "settings", section: "workspaces" })).toBe(chatKey("coordinator"));
  });

  it("does not match an agent on another page or device", () => {
    expect(activeConversationKey(rows, { ...projectRoute, agent: "worker" })).toBeNull();
    expect(activeConversationKey(rows, { ...workspaceRoute, deviceId: "other", agent: "worker" })).toBeNull();
  });

  it("uses the rail's selected agent when the route names none", () => {
    expect(activeConversationKey(rows, workspaceRoute, { selectedAgentId: "worker" })).toBe(chatKey("worker"));
    expect(activeConversationKey(rows, workspaceRoute)).toBeNull();
  });

  it("falls back to the pinned project agent on a project page", () => {
    const pinned = inboxConversations(snapshot({ projectRoster: { entity_id: "project-run", pinned_agent_id: "coordinator",
      agents: [agent("helper"), agent("coordinator")] } }));
    expect(activeConversationKey(pinned, projectRoute)).toBe(chatKey("coordinator"));
  });

  it("prefers an open task's own row", () => {
    expect(activeConversationKey(rows, { name: "trackerTask", deviceId: "device", projectId: "project-1", taskId: "task-1" }))
      .toBe(taskKey("task-1"));
    expect(activeConversationKey(rows, { ...workspaceRoute, tab: "tasks", taskId: "task-1", agent: "worker" }))
      .toBe(taskKey("task-1"));
  });

  it("stands on nothing for routes that name no conversation", () => {
    expect(activeConversationKey(rows, { name: "inbox" })).toBeNull();
    expect(activeConversationKey(rows, null)).toBeNull();
  });
});

it("keeps the same names as topics change across project and workspace chats", () => {
  for (const topic of ["Ship dev changes", "Review the rollout"]) {
    const projectRoster = { pinned_agent_id: "pin", agents: [
      agent("pin", { ordinal: 1, topic }),
      agent("helper", { project_role: "worker", name: " Inbox UX ", topic }),
    ] };
    const rows = inboxConversations(snapshot({ projectRoster, workspaceAgents: [
      agent("worker", { name: "Tracker", topic }), agent("unnamed", { ordinal: 2, topic }),
    ] }));
    expect(rows.map(row => row.name)).toEqual(["Tracker", "Agent 2", "Project Agent", "Inbox UX"]);
  }
});

it("respects coordinator roles, explicit names and a missing project pin", () => {
  const projectNames = projectRoster => inboxConversations(snapshot({ workspaceAgents: [], projectRoster }))
    .map(row => row.name);
  const pin = agent("pin", { project_role: "coordinator", topic: "Ship dev changes" });
  expect(projectNames({ agents: [pin] })).toEqual(["Project Agent"]);
  expect(projectNames({ agents: [{ ...pin, name: "Release lead" }] })).toEqual(["Release lead"]);
  const worker = agent("worker", { ordinal: 1, topic: "Ship dev changes" });
  expect(projectNames({ pinned_agent_id: null, agents: [worker] })).toEqual(["Agent 1"]);
  expect(projectNames({ agents: [{ ...worker, project_role: "worker" }] })).toEqual(["Agent 1"]);
});
