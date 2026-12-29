// A project's tasks and agents on a bridge that lists, moves and assigns them as
// Build does. Import `voiceTaskFixture.js` first: it replaces modules the app loads.
import { taskBridge, voiceFeed } from "./voiceTaskFixture.js";
import { deviceId } from "./voiceBridgeFixture.js";
import { columns, task as wireTask } from "./trackerWireFixture.js";
import { App } from "../src/appState.js";
import { deviceKey } from "../src/core/deviceKey.js";
import { writeTasksRecord } from "../src/core/trackerCache.js";
import { movedTaskFields } from "../src/core/trackerStatusWrite.js";

export const COLUMNS = [...columns(), { id: "closed", name: "Closed" }];
export const ANA = "agent-ana";
export const BEN = "agent-ben";
export const heldBy = (agentId) => ({ kind: "agent", agent_id: agentId });

export const projectAgent = (id, name) => ({ id, name, provider: "claude", state: "idle", watched: true });
/** Gives the project these agents, as its device lists them. */
export const giveAgents = (...agents) => Object.assign(voiceFeed().projects[0], { entity_id: "relay-chat", projectRoster: { agents } });

export const TASKS = [
  { number: 1, title: "Oil the hinges", status: "backlog", assignee: heldBy(ANA) },
  { number: 2, title: "Paint the fence", status: "in_progress", assignee: heldBy(ANA) },
  { number: 3, title: "Mend the gate", status: "done", assignee: heldBy(ANA) },
  { number: 4, title: "Sweep the path", status: "backlog", assignee: heldBy(BEN) },
  { number: 5, title: "Plant the bulbs", status: "backlog" },
  { number: 6, title: "Rake the leaves", status: "in_review" },
];

/** A bridge that lists tasks in pages and moves or assigns them as Build
 * does, and what it was asked to change. */
export function board(tasks = TASKS, { pageSize = 100 } = {}) {
  const server = taskBridge(...tasks.map(({ number, ...over }) =>
    ({ task: wireTask({ id: `task-${number}`, number, project_id: "relay", ...over }), timeline: [] })));
  server.moves = [];
  server.pages = [];
  server.operations["tasks.columns"] = async () => ({ columns: COLUMNS });
  server.operations["tasks.list"] = async ({ project_id: projectId, cursor }) => {
    server.pages.push(cursor ?? "first");
    const rows = [...server.tasks.values()].map(({ task }) => task)
      .filter((task) => task.project_id === projectId && (!cursor || task.number < Number(cursor)))
      .sort((left, right) => right.number - left.number);
    const page = structuredClone(rows.slice(0, pageSize));
    return { tasks: page, next_cursor: rows.length > pageSize ? String(page.at(-1).number) : null };
  };
  server.operations["tasks.update"] = async ({ task_id: id, status }) => {
    server.moves.push([Number(id.slice(5)), status]);
    const detail = server.tasks.get(id);
    Object.assign(detail.task, movedTaskFields(status));
    return { task: structuredClone(detail.task) };
  };
  server.assigned = [];
  server.operations["tasks.assign"] = async ({ task_id: id, assignee }) => {
    server.assigned.push([Number(id.slice(5)), assignee]);
    const { task } = server.tasks.get(id);
    Object.assign(task, { assignee });
    const waits = Boolean(task.dependencies?.blocked);
    return { task: structuredClone(task), dispatch: waits ? null : { kind: assignee.kind, agent_id: assignee.agent_id ?? "agent-pinned" } };
  };
  server.lookups = [];
  server.operations["tasks.lookup"] = async ({ project_id, number }) => {
    server.lookups.push(number);
    const task = [...server.tasks.values()].map((detail) => detail.task).find((row) => row.project_id === project_id && row.number === number) ?? null;
    return { project_id, number, basis: "basis", identities: {}, task: structuredClone(task) };
  };
  return server;
}

export const holdTasks = (server, change = (tasks) => tasks) => writeTasksRecord(deviceId, "relay",
  { tasks: change([...server.tasks.values()].map(({ task }) => structuredClone(task))), columns: server.columns ?? COLUMNS });

/** Something else changes a task on the bridge, which the app hasn't heard of. */
export const changeOnBridge = (server, number, over) => Object.assign(server.tasks.get(`task-${number}`).task, over);
export const addOnBridge = (server, number, over) => server.tasks.set(`task-${number}`,
  { task: wireTask({ id: `task-${number}`, number, project_id: "relay", ...over }), timeline: [] });
export const openPage = (number) => {
  App.route = { name: "task", deviceId, projectId: "relay", taskId: `task-${number}` };
  window.dispatchEvent(new Event("hashchange"));
};
export const notices = () => [...document.querySelectorAll("#notices .notice-summary")].map(({ textContent }) => textContent);
/** A connection that failed carries no reply. A refusal is one. */
export const cutOff = () => Object.assign(new Error("The connection ended."), { uncertain: true });
export const refusedByBuild = (message) => Object.assign(new Error(message), { error_code: "conflict", bridgeRefusal: true });

/** A second project, whose tasks the app has not loaded. */
export const addOrchard = () => voiceFeed().projects.push({ ...voiceFeed().projects[0], key: `${deviceId}:orchard`,
  projectKey: deviceKey(deviceId, "orchard"), id: "orchard", projectId: "orchard", name: "Orchard" });
export const PEAR = { number: 21, title: "Prune the pear", status: "backlog", project_id: "orchard" };
export const holdOrchard = (...tasks) => writeTasksRecord(deviceId, "orchard",
  { tasks: tasks.map((over) => wireTask({ id: `task-${over.number}`, project_id: "orchard", ...over })), columns: COLUMNS });

/** The project the tasks are in, and the two agents that have some of them. */
export function nameTheProject() {
  voiceFeed().projects[0].name = "Build Relay";
  giveAgents(projectAgent(ANA, "Ana"), projectAgent(BEN, "Ben"));
}
