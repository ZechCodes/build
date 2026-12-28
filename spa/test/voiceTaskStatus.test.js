// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// Voice changes a task's status, or that of every task that fits what was said
// (#2040). The app finds the tasks, and changes those and no others.
import { beforeEach, expect, it, vi } from "vitest";
import { dialog, everyTransport, PERMISSIONS, press, taskBridge, voiceFeed, voiceOn, voiceSettings } from "./voiceTaskFixture.js";
import { deviceId } from "./voiceBridgeFixture.js";
import { columns, task as wireTask } from "./trackerWireFixture.js";
import { App } from "../src/appState.js";
import { deviceKey } from "../src/core/deviceKey.js";
import { readTasksRecord, writeTasksRecord } from "../src/core/trackerCache.js";
import { movedTaskFields } from "../src/core/trackerBoardModel.js";

const COLUMNS = [...columns(), { id: "closed", name: "Closed" }];
const ANA = "agent-ana";
const BEN = "agent-ben";
const heldBy = (agentId) => ({ kind: "agent", agent_id: agentId });

const projectAgent = (id, name) => ({ id, name, provider: "claude", state: "idle", watched: true });
/** Gives the project these agents, as its device lists them. */
const giveAgents = (...agents) => Object.assign(voiceFeed().projects[0], { entity_id: "relay-chat", projectRoster: { agents } });

const TASKS = [
  { number: 1, title: "Oil the hinges", status: "backlog", assignee: heldBy(ANA) },
  { number: 2, title: "Paint the fence", status: "in_progress", assignee: heldBy(ANA) },
  { number: 3, title: "Mend the gate", status: "done", assignee: heldBy(ANA) },
  { number: 4, title: "Sweep the path", status: "backlog", assignee: heldBy(BEN) },
  { number: 5, title: "Plant the bulbs", status: "backlog" },
  { number: 6, title: "Rake the leaves", status: "in_review" },
];

/** A bridge that moves tasks as Build does, and what it was asked to move. */
function board(tasks = TASKS) {
  const server = taskBridge(...tasks.map(({ number, ...over }) =>
    ({ task: wireTask({ id: `task-${number}`, number, project_id: "relay", ...over }), timeline: [] })));
  server.moves = [];
  server.operations["tasks.update"] = async ({ task_id: id, status }) => {
    server.moves.push([Number(id.slice(5)), status]);
    const detail = server.tasks.get(id);
    Object.assign(detail.task, movedTaskFields(status));
    return { task: structuredClone(detail.task) };
  };
  return server;
}

const holdTasks = (server, change = (tasks) => tasks) => writeTasksRecord(deviceId, "relay",
  { tasks: change([...server.tasks.values()].map(({ task }) => structuredClone(task))), columns: COLUMNS });

async function voice(server, { permission = "always", ...options } = {}) {
  voiceSettings().permissions.status = permission;
  const call = await voiceOn(server, options);
  await holdTasks(server);
  return (args, heard) => call("change_task_status", args, undefined, heard);
}

async function listed(server) {
  const call = await voiceOn(server);
  await holdTasks(server);
  return (args) => call("find_tasks", args);
}

const movedTasks = ({ moves }) => moves.map(([number]) => number).sort((left, right) => left - right);
const openPage = (number) => {
  App.route = { name: "task", deviceId, projectId: "relay", taskId: `task-${number}` };
  window.dispatchEvent(new Event("hashchange"));
};
const notices = () => [...document.querySelectorAll("#notices .notice-summary")].map(({ textContent }) => textContent);
const shownTasks = (found) => [...found.querySelectorAll(".voice-status-changes li")].map((row) => [...row.children].map(({ textContent }) => textContent));
/** A connection that failed carries no reply. A refusal is one. */
const cutOff = () => Object.assign(new Error("The connection ended."), { uncertain: true });
const refusedByBuild = (message) => Object.assign(new Error(message), { error_code: "conflict", bridgeRefusal: true });

beforeEach(() => { giveAgents(projectAgent(ANA, "Ana"), projectAgent(BEN, "Ben")); });

it.each(everyTransport(PERMISSIONS))("over %s with %s, changes exactly the tasks that fit", async (transport, permission) => {
  const server = board();
  const change = await voice(server, { transport, permission });
  const answer = change({ to: "Closed", status: "unfinished", agent: "Ana", project: "Build Relay" });
  if (permission === "ask") {
    const found = await dialog(".voice-action-preview");
    expect(found.querySelector("h3").textContent).toBe("Change 2 tasks to Closed");
    expect(shownTasks(found)).toEqual([["#1 Oil the hinges", "Backlog"], ["#2 Paint the fence", "In progress"]]);
    expect(server.moves).toEqual([]);
    await press("[data-voice-choice]");
  }
  expect(await answer).toEqual({ status: "status_changed", to: "Closed", project: "Build Relay",
    changed: 2, already_there: 0, failed: 0, unknown: 0,
    tasks: [{ task: "#1 Oil the hinges", outcome: "changed" }, { task: "#2 Paint the fence", outcome: "changed" }] });
  expect(document.querySelector(".voice-action-preview")).toBeNull();
  expect(server.moves.toSorted()).toEqual([[1, "closed"], [2, "closed"]]);
  const { tasks } = await readTasksRecord(deviceId, "relay");
  expect(tasks.filter(({ state }) => state === "closed").map(({ number }) => number).sort()).toEqual([1, 2]);
  expect(notices()).toEqual([expect.stringMatching(/^Changed 2 tasks to Closed · unfinished tasks of Ana/u)]);
});

it("changes nothing when it is refused, set to Never, or cancelled", async () => {
  const server = board();
  const refusedAlways = await voice(server, { permission: "never" });
  expect(await refusedAlways({ task: "#1", to: "Closed" })).toEqual({ error: "denied" });
  voiceSettings().permissions.status = "ask";
  const answer = refusedAlways({ task: "#1", to: "Closed" });
  await press("[data-voice-cancel]");
  expect(await answer).toEqual({ error: "declined" });
  expect(server.moves).toEqual([]);
});

it.each([
  ["one agent, with no project", { to: "Done", status: "unfinished", agent: "Ana" }, [1, 2]],
  ["nobody", { to: "In progress", status: "Backlog", agent: "nobody", project: "Build Relay" }, [5]],
  ["anyone", { to: "Closed", status: "backlog", agent: "anyone", project: "Build Relay" }, [1, 4, 5]],
  ["everything unfinished", { to: "Closed", status: "unfinished", agent: "anyone", project: "Build Relay" }, [1, 2, 4, 5, 6]],
  ["one task by number", { to: "in_review", task: "#4" }, [4]],
  ["one task by title", { to: "In review", task: "Sweep the path", agent: "Ben", status: "Backlog", project: "Build Relay" }, [4]],
  ["one finished task", { to: "Backlog", task: "#3" }, [3]],
])("finds the tasks for %s", async (_, args, numbers) => {
  const server = board();
  const change = await voice(server);
  expect(await change(args)).toMatchObject({ status: "status_changed", changed: numbers.length });
  expect(movedTasks(server)).toEqual(numbers);
});

it.each([
  ["no part of a description", { to: "Closed" }, "tasks_not_described", /status.*agent.*project/u],
  ["no status", { to: "Closed", agent: "Ana", project: "Build Relay" }, "tasks_not_described", /Missing: status/u],
  ["no agent", { to: "Closed", status: "Backlog", project: "Build Relay" }, "tasks_not_described", /Missing: agent/u],
  ["no project for anyone's", { to: "Closed", status: "Backlog", agent: "anyone" }, "tasks_not_described", /Missing: project/u],
  ["an unknown agent", { to: "Closed", status: "Backlog", agent: "Zebedee", project: "Build Relay" }, "no_exact_match", /No agent has that name/u],
  ["an unknown project", { to: "Closed", status: "Backlog", agent: "anyone", project: "Zanzibar" }, "no_exact_match", /No project has that name/u],
  ["an unknown status now", { to: "Closed", status: "Parked", agent: "Ana" }, "unknown_status", /"status"/u],
  ["an unknown new status", { to: "Parked", status: "Backlog", agent: "Ana" }, "unknown_status", /"to"/u],
  ["an unknown task", { to: "Closed", task: "Tame the lion" }, "no_exact_match", /No task has that name/u],
  ["nothing that fits", { to: "Closed", status: "In review", agent: "Ana" }, "no_task_fits", /no In review tasks of Ana in Build Relay/u],
  ["a task someone else has", { to: "Closed", task: "#4", agent: "Ana" }, "task_is_not_that", /#4 Sweep the path/u],
  ["a task in another status", { to: "Closed", task: "#4", status: "In review" }, "task_is_not_that", /#4 Sweep the path/u],
  ["\"it\", with a task open", { to: "Closed", task: "it" }, "missing_target", /which task/u],
])("refuses %s, and says which part", async (_, args, error, hint) => {
  const server = board();
  const change = await voice(server);
  openPage(6);
  expect(await change(args)).toMatchObject({ error, hint: expect.stringMatching(hint) });
  expect(server.moves).toEqual([]);
});

it("asks which agent when a name fits several", async () => {
  giveAgents(projectAgent(ANA, "Ana"), projectAgent("agent-ana-2", "Ana"));
  const server = board();
  const change = await voice(server);
  const answer = await change({ to: "Closed", status: "unfinished", agent: "Ana" });
  expect(answer).toMatchObject({ error: "ambiguous" });
  expect(answer.choices).toHaveLength(2);
  expect(server.moves).toEqual([]);
});

it("changes the open task for \"this task\", and asks once another was opened while the user spoke", async () => {
  const server = board();
  const change = await voice(server);
  openPage(5);
  expect(await change({ to: "Closed", task: "this task" })).toMatchObject({ status: "status_changed", tasks: [{ task: "#5 Plant the bulbs" }] });

  const spokenSince = performance.now();
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  openPage(6);
  const answer = await change({ to: "Closed", task: "this task" }, { spokenSince });
  expect(answer).toMatchObject({ error: "open_task_changed" });
  expect(answer.choices.map(({ name }) => name).toSorted()).toEqual(["Plant the bulbs", "Rake the leaves"]);
  expect(movedTasks(server)).toEqual([5]);
  expect(await change({ to: "Closed", task: "#6" }, { spokenSince })).toMatchObject({ status: "status_changed" });
});

it("reports every task's outcome when only part of it worked", async () => {
  const server = board();
  const move = server.operations["tasks.update"];
  server.operations["tasks.update"] = async (params) => {
    if (params.task_id === "task-1") throw refusedByBuild("This task is waiting on another.");
    if (params.task_id === "task-4") throw cutOff();
    return move(params);
  };
  const change = await voice(server);
  expect(await change({ to: "Closed", status: "Backlog", agent: "anyone", project: "Build Relay" })).toMatchObject({
    status: "status_changed", changed: 1, failed: 1, unknown: 1, tasks: [
      { task: "#1 Oil the hinges", outcome: "failed", reason: "This task is waiting on another." },
      { task: "#4 Sweep the path", outcome: "unknown" }, { task: "#5 Plant the bulbs", outcome: "changed" }] });
  expect(notices()).toEqual([expect.stringMatching(/^Changed 1 of 3 tasks to Closed/u)]);
});

it("says so when no task changed, and when nobody knows", async () => {
  const server = board();
  server.operations["tasks.update"] = async () => { throw refusedByBuild("Not now."); };
  const change = await voice(server);
  expect(await change({ to: "Closed", task: "#1" })).toMatchObject({ error: "status_not_changed", hint: "Nothing was changed. Not now." });
  server.operations["tasks.update"] = async () => { throw cutOff(); };
  expect(await change({ to: "Closed", task: "#1" })).toMatchObject({ status: "unknown", unknown: 1, hint: expect.stringMatching(/may have/u) });
});

it("does not call a task changed when Build left it elsewhere", async () => {
  const server = board();
  server.operations["tasks.update"] = async ({ task_id: id }) => ({ task: structuredClone(server.tasks.get(id).task) });
  const change = await voice(server);
  expect(await change({ to: "Closed", task: "#1" })).toMatchObject({ error: "status_not_changed", hint: expect.stringMatching(/left it in Backlog/u) });
});

it("changes nothing twice", async () => {
  const server = board();
  const change = await voice(server);
  const args = { to: "Closed", status: "unfinished", agent: "Ana" };
  await change(args);
  expect(await change(args)).toMatchObject({ error: "no_task_fits", hint: expect.stringMatching(/2 there already are Closed/u) });
  expect(await change({ to: "Closed", task: "#1" })).toMatchObject({ status: "already_there", already_there: 1, changed: 0 });
  expect(server.moves).toHaveLength(2);
});

it("changes only what was approved when the list changes while the dialog is open", async () => {
  const server = board();
  const change = await voice(server, { permission: "ask" });
  const answer = change({ to: "Closed", status: "Backlog", agent: "anyone", project: "Build Relay" });
  const found = await dialog(".voice-action-preview");
  expect(shownTasks(found).map(([title]) => title)).toEqual(["#1 Oil the hinges", "#4 Sweep the path", "#5 Plant the bulbs"]);
  await holdTasks(server, (tasks) => [...tasks.map((task) => task.number === 4 ? { ...task, status: "in_progress" } : task),
    wireTask({ id: "task-9", number: 9, title: "Latecomer", project_id: "relay", status: "backlog" })]);
  await press("[data-voice-choice]");
  expect(await answer).toMatchObject({ status: "status_changed", changed: 2, failed: 1,
    tasks: [{ task: "#4 Sweep the path", outcome: "failed", reason: expect.stringMatching(/changed after/u) }, {}, {}] });
  expect(movedTasks(server)).toEqual([1, 5]);
});

it("leaves pull requests to the review controls", async () => {
  const review = (id) => ({ task_id: id, mode: "pull_request", status: "open" });
  const server = board([{ number: 1, title: "Oil the hinges", status: "in_review", review_summary: review("task-1") },
    { number: 2, title: "Paint the fence", status: "in_review" }]);
  const change = await voice(server, { permission: "ask" });
  const answer = change({ to: "Done", status: "In review", agent: "anyone", project: "Build Relay" });
  const found = await dialog(".voice-action-preview");
  expect(shownTasks(found).map(([title]) => title)).toEqual(["#2 Paint the fence"]);
  expect(found.textContent).toContain("1 task left out. Only the review controls");
  await press("[data-voice-choice]");
  expect(await answer).toMatchObject({ changed: 1, failed: 1 });
  expect(await change({ to: "Done", task: "#1" })).toMatchObject({ error: "status_not_changed", hint: expect.stringMatching(/review controls/u) });
  expect(movedTasks(server)).toEqual([2]);
});

it("refuses while the project's tasks are not loaded", async () => {
  voiceFeed().projects.push({ ...voiceFeed().projects[0], key: `${deviceId}:orchard`, projectKey: deviceKey(deviceId, "orchard"),
    id: "orchard", projectId: "orchard", name: "Orchard" });
  const server = board();
  const change = await voice(server);
  expect(await change({ to: "Closed", status: "Backlog", agent: "anyone", project: "Orchard" }))
    .toMatchObject({ error: "task_list_not_loaded", hint: expect.stringMatching(/Orchard/u) });
  expect(server.moves).toEqual([]);
});

it("answers for a long list within its room, and sends a few at a time", async () => {
  const server = board(Array.from({ length: 40 }, (_, index) => ({ number: index + 1, title: `Water bed ${index + 1} ${"x".repeat(80)}`, status: "backlog" })));
  const move = server.operations["tasks.update"];
  let running = 0;
  let most = 0;
  server.operations["tasks.update"] = async (params) => {
    most = Math.max(most, running += 1);
    await new Promise((resolve) => { setTimeout(resolve, 1); });
    running -= 1;
    return move(params);
  };
  const change = await voice(server, { room: 700 });
  const answer = await change({ to: "Closed", status: "Backlog", agent: "nobody", project: "Build Relay" });
  expect(answer).toMatchObject({ status: "status_changed", changed: 40, note: expect.stringMatching(/more not shown/u) });
  expect(JSON.stringify(answer).length).toBeLessThanOrEqual(700);
  expect(server.moves).toHaveLength(40);
  expect(most).toBeLessThanOrEqual(4);
  await vi.waitFor(() => expect(notices()).toEqual([expect.stringMatching(/^Changed 40 tasks/u)]));
});

it.each([
  ["one agent", { agent: "Ana" }, [1, 2]],
  ["one agent and a status", { agent: "Ana", status: "Backlog" }, [1]],
  ["one agent and a finished status", { agent: "Ana", status: "Done" }, [3]],
  ["nobody", { agent: "nobody", project: "Build Relay" }, [5, 6]],
])("lists the tasks of %s", async (_, args, numbers) => {
  giveAgents(projectAgent(ANA, "Ana"), projectAgent(BEN, "Ben"));
  const call = await listed(board());
  const { rows } = await call(args);
  expect(rows.map(({ number }) => number).sort()).toEqual(numbers);
});

it("says whose tasks it looked for, and refuses an agent it doesn't know", async () => {
  giveAgents(projectAgent(ANA, "Ana"), projectAgent(BEN, "Ben"));
  const call = await listed(board());
  expect((await call({ agent: "Ben", status: "Done" })).note).toMatch(/no task of Ben has the status Done/iu);
  expect((await call({ agent: "Carla" })).error).toBe("no_exact_match");
});

it("asks which agent when two have the name", async () => {
  giveAgents(projectAgent(ANA, "Ana"), projectAgent(BEN, "Ana"));
  const answer = await (await listed(board()))({ agent: "Ana" });
  expect(answer).toMatchObject({ error: "ambiguous", choices: [{ name: "Ana" }, { name: "Ana" }] });
});
