// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// Voice changes a task's status, or that of every task that fits what was said
// (#2040). The app finds the tasks, and changes those and no others.
import { beforeEach, expect, it, vi } from "vitest";
import { dialog, everyTransport, PERMISSIONS, press, taskBridge, voiceFeed, voiceOn, voiceSettings } from "./voiceTaskFixture.js";
import { deviceId } from "./voiceBridgeFixture.js";
import { columns, task as wireTask } from "./trackerWireFixture.js";
import { steadyCall } from "./voiceRequest.js";
import { App } from "../src/appState.js";
import { deviceKey } from "../src/core/deviceKey.js";
import * as trackerCache from "../src/core/trackerCache.js";
import { readTasksRecord, writeTasksRecord } from "../src/core/trackerCache.js";
import { movedTaskFields } from "../src/core/trackerStatusWrite.js";
import { delivered, deliveredLater, namedAnswer } from "../src/core/voiceAgent/delivery.js";
import { createRequestLimits } from "../src/core/voiceAgent/requestLimits.js";
import * as settingsStore from "../src/core/voiceAgent/settings.js";
import { stopSummary } from "../src/core/voiceAgent/stopSummary.js";
import { createToolDispatch } from "../src/core/voiceAgent/toolDispatch.js";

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

/** A bridge that lists tasks in pages and moves them as Build does, and what
 * it was asked to move. */
function board(tasks = TASKS, { pageSize = 100 } = {}) {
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
  server.lookups = [];
  server.operations["tasks.lookup"] = async ({ project_id, number }) => {
    server.lookups.push(number);
    const task = [...server.tasks.values()].map((detail) => detail.task).find((row) => row.project_id === project_id && row.number === number) ?? null;
    return { project_id, number, basis: "basis", identities: {}, task: structuredClone(task) };
  };
  return server;
}

const holdTasks = (server, change = (tasks) => tasks) => writeTasksRecord(deviceId, "relay",
  { tasks: change([...server.tasks.values()].map(({ task }) => structuredClone(task))), columns: server.columns ?? COLUMNS });

/** `held` is the part of the bridge's tasks that the app has saved. */
async function voice(server, { permission = "always", held, ...options } = {}) {
  voiceSettings().permissions.status = permission;
  const call = await voiceOn(server, options);
  await holdTasks(server, held);
  return (args, heard) => call("change_task_status", args, undefined, heard);
}

async function listed(server, held) {
  const call = await voiceOn(server);
  await holdTasks(server, held);
  return (args) => call("find_tasks", args);
}

/** Something else changes a task on the bridge, which the app hasn't heard of. */
const changeOnBridge = (server, number, over) => Object.assign(server.tasks.get(`task-${number}`).task, over);
const addOnBridge = (server, number, over) => server.tasks.set(`task-${number}`,
  { task: wireTask({ id: `task-${number}`, number, project_id: "relay", ...over }), timeline: [] });
const only = (...numbers) => (tasks) => tasks.filter(({ number }) => numbers.includes(number));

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

/** A second project, whose tasks the app has not loaded. */
const addOrchard = () => voiceFeed().projects.push({ ...voiceFeed().projects[0], key: `${deviceId}:orchard`,
  projectKey: deviceKey(deviceId, "orchard"), id: "orchard", projectId: "orchard", name: "Orchard" });
const PEAR = { number: 21, title: "Prune the pear", status: "backlog", project_id: "orchard" };
const holdOrchard = (...tasks) => writeTasksRecord(deviceId, "orchard",
  { tasks: tasks.map((over) => wireTask({ id: `task-${over.number}`, project_id: "orchard", ...over })), columns: COLUMNS });

beforeEach(() => {
  voiceFeed().projects[0].name = "Build Relay";
  giveAgents(projectAgent(ANA, "Ana"), projectAgent(BEN, "Ben"));
});

it.each(everyTransport(PERMISSIONS))("over %s with %s, changes exactly the tasks that fit", async (transport, permission) => {
  const server = board();
  const change = await voice(server, { transport, permission });
  const answer = change({ to: "Closed", status: "unfinished", agent: "Ana", project: "Build Relay" });
  if (permission === "ask") {
    const found = await dialog(".voice-action-preview");
    expect(found.querySelector("h3").textContent).toBe("Change 2 tasks to Closed");
    expect(shownTasks(found)).toEqual([["#2 Paint the fence", "In progress"], ["#1 Oil the hinges", "Backlog"]]);
    expect(server.moves).toEqual([]);
    await press("[data-voice-choice]");
  }
  expect(await answer).toEqual({ status: "status_changed", to: "Closed", project: "Build Relay",
    changed: 2, already_there: 0, failed: 0, unknown: 0,
    tasks: [{ task: "#2 Paint the fence", outcome: "changed" }, { task: "#1 Oil the hinges", outcome: "changed" }] });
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
  ["a task someone else has", { to: "Closed", task: "#4", agent: "Ana" }, "task_is_not_that", /not what was asked for/u],
  ["a task in another status", { to: "Closed", task: "#4", status: "In review" }, "task_is_not_that", /not what was asked for/u],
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
  expect(shownTasks(found).map(([title]) => title)).toEqual(["#5 Plant the bulbs", "#4 Sweep the path", "#1 Oil the hinges"]);
  changeOnBridge(server, 4, { status: "in_progress" });
  addOnBridge(server, 9, { title: "Latecomer", status: "backlog" });
  await press("[data-voice-choice]");
  expect(await answer).toMatchObject({ status: "status_changed", changed: 2, failed: 1,
    tasks: [{ task: "#4 Sweep the path", outcome: "failed", reason: expect.stringMatching(/changed after/u) }, {}, {}] });
  expect(movedTasks(server)).toEqual([1, 5]);
});

it("says that a task was deleted while the dialog was open", async () => {
  const server = board();
  const change = await voice(server, { permission: "ask" });
  const answer = change(ALL_OF_ANA);
  await dialog(".voice-action-preview");
  server.tasks.delete("task-1");
  await press("[data-voice-choice]");
  expect((await answer).tasks).toEqual([
    { task: "#1 Oil the hinges", outcome: "failed", reason: "It is no longer in that project." }, { task: "#2 Paint the fence", outcome: "changed" }]);
  expect(movedTasks(server)).toEqual([2]);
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

const ALL_OF_ANA = { to: "Closed", status: "unfinished", agent: "Ana", project: "Build Relay" };
const ANYONES = { to: "Closed", status: "Backlog", agent: "anyone", project: "Build Relay" };

it.each([
  ["on one page", 100, ["first"]],
  ["over three pages", 2, ["first", "5", "3"]],
])("changes every task that fits when the app has only some of them, %s", async (_, pageSize, pages) => {
  const server = board(TASKS, { pageSize });
  const change = await voice(server, { held: only(2, 6) });
  server.pages.length = 0;
  expect(await change(ALL_OF_ANA)).toMatchObject({ status: "status_changed", changed: 2 });
  expect(movedTasks(server)).toEqual([1, 2]);
  expect(server.pages).toEqual(pages);
});

it("reads a project whose tasks were never loaded", async () => {
  addOrchard();
  const server = board([...TASKS, { number: 21, title: "Prune the pear", status: "backlog", project_id: "orchard" }]);
  const change = await voice(server, { held: only(1, 2, 3, 4, 5, 6) });
  expect(await change({ ...ANYONES, project: "Orchard" })).toMatchObject({ status: "status_changed", project: "Orchard", changed: 1 });
  expect(movedTasks(server)).toEqual([21]);
});

it("goes by who has a task now, not by who had it before a reconnect", async () => {
  const server = board();
  const change = await voice(server);
  changeOnBridge(server, 1, { assignee: heldBy(BEN) });
  changeOnBridge(server, 5, { assignee: heldBy(ANA) });
  expect(await change({ to: "Closed", task: "#1", agent: "Ana" })).toMatchObject({ error: "task_is_not_that" });
  expect(await change({ to: "Closed", task: "#1", status: "Backlog", agent: "Ben" })).toMatchObject({ changed: 1 });
  expect(await change(ALL_OF_ANA)).toMatchObject({ changed: 2 });
  expect(server.moves.map(([number]) => number).toSorted()).toEqual([1, 2, 5]);
});

it("asks which task when the device has another of that name, or none", async () => {
  const server = board();
  const change = await voice(server);
  addOnBridge(server, 9, { title: "Sweep the path", status: "backlog" });
  expect(await change({ to: "Closed", task: "Sweep the path" })).toMatchObject({ error: "ambiguous", choices: [{}, {}] });
  server.tasks.delete("task-6");
  expect((await change({ to: "Closed", task: "#6" })).error).toBeTruthy();
  expect(server.moves).toEqual([]);
});

/** Ways a device can fail to tell all of a project's tasks. */
const UNREAD = [
  ["the read fails", (list) => async (params) => { if (params) throw cutOff(); return list(params); }],
  ["the second page fails", (list) => async (params) => { if (params.cursor) throw cutOff(); return list(params); }],
  ["the second page is the first one again", (list) => async ({ cursor, ...params }) => ({ ...await list(params), next_cursor: "5" })],
  ["the answer holds no list", () => async () => ({ next_cursor: null })],
];

it.each(UNREAD)("changes nothing when %s, though the app has a saved list", async (_, broken) => {
  const server = board(TASKS, { pageSize: 2 });
  const change = await voice(server);
  server.operations["tasks.list"] = broken(server.operations["tasks.list"]);
  for (const args of [ALL_OF_ANA, { to: "Closed", task: "#1" }]) {
    expect(await change(args)).toMatchObject({ error: "task_list_not_read", hint: expect.stringMatching(/Build Relay.*nothing was changed/u) });
  }
  expect(server.moves).toEqual([]);
});

it("changes nothing when the device takes too long to tell its tasks", async () => {
  const server = board();
  const change = await voice(server);
  server.operations["tasks.list"] = () => new Promise(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const answer = change(ALL_OF_ANA);
    await vi.waitFor(async () => { await vi.advanceTimersByTimeAsync(6_000); expect(await Promise.race([answer, "waiting"])).not.toBe("waiting"); });
    expect(await answer).toMatchObject({ error: "task_list_not_read" });
  } finally { vi.useRealTimers(); }
  expect(server.moves).toEqual([]);
});

it.each([
  ["someone else has it", { assignee: heldBy(BEN) }],
  ["it has another status", { status: "in_progress" }],
])("leaves the one task alone when %s once the dialog is approved", async (_, over) => {
  const server = board();
  const change = await voice(server, { permission: "ask" });
  const answer = change({ to: "Closed", task: "#1", agent: "Ana", status: "Backlog" });
  await dialog(".voice-action-preview");
  changeOnBridge(server, 1, over);
  await press("[data-voice-choice]");
  expect(await answer).toMatchObject({ error: "status_not_changed", hint: expect.stringMatching(/changed after/u) });
  expect(server.moves).toEqual([]);
});

it("changes nothing when the tasks can't be read again after approval", async () => {
  const server = board();
  const change = await voice(server, { permission: "ask" });
  const answer = change(ALL_OF_ANA);
  await dialog(".voice-action-preview");
  server.operations["tasks.lookup"] = async () => { throw cutOff(); };
  await press("[data-voice-choice]");
  expect(await answer).toMatchObject({ error: "status_not_changed", hint: expect.stringMatching(/could not read it/u) });
  expect(server.moves).toEqual([]);
});

it.each([
  ["one agent", { agent: "Ana" }, [1, 2]],
  ["nobody, in a project", { agent: "nobody", project: "Build Relay" }, [5, 6]],
])("finds all the tasks of %s when the app has only some", async (_, args, numbers) => {
  const call = await listed(board(TASKS, { pageSize: 2 }), only(2, 6));
  const { rows, note } = await call(args);
  expect(rows.map(({ number }) => number).sort()).toEqual(numbers);
  expect(note ?? "").not.toMatch(/missing/u);
});

it.each([
  ["the device doesn't tell them", { agent: "Ana" }, true, /could not read every task/u],
  ["no project is named", { agent: "nobody" }, false, /Only the tasks Build has loaded/u],
])("says that tasks may be missing when %s", async (_, args, fails, words) => {
  const server = board();
  const call = await listed(server, only(2, 6));
  if (fails) server.operations["tasks.list"] = async () => { throw cutOff(); };
  const { rows, note } = await call(args);
  expect(rows).toHaveLength(1);
  expect(note).toMatch(words);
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

/** Calls of one spoken request, until `begin` starts the next. */
async function inOneRequest(server, { permission = "always", ...options } = {}) {
  voiceSettings().permissions.status = permission;
  const { handler } = await voiceOn(server, options);
  await holdTasks(server);
  const stopped = vi.fn();
  const limits = createRequestLimits({ onStop: (_, end) => stopped(end) });
  let id = 0;
  const run = (args, lifetime) => {
    const call = { name: "change_task_status", id: `call_${id += 1}`, arguments: args, spokenSince: performance.now() };
    return limits.run(call, (request) => handler({ ...call, request }, steadyCall(lifetime)));
  };
  return Object.assign(run, { limits, handler, stopped });
}

/** Holds the changes of one request until it has worked out this many. */
function startsTogether(count) {
  const [ready, all] = [[], Promise.withResolvers()];
  return (request) => ({ ...request, async change(...change) {
    if (ready.push(change) === count) all.resolve();
    await all.promise;
    return request.change(...change);
  } });
}

/** Lets one task's change take as long as the test wants. */
function slowMove(server, number) {
  const move = server.operations["tasks.update"];
  const [arrived, go] = [Promise.withResolvers(), Promise.withResolvers()];
  server.operations["tasks.update"] = async (params) => {
    if (params.task_id !== `task-${number}`) return move(params);
    arrived.resolve();
    await go.promise;
    return move(params);
  };
  return { arrived: arrived.promise, go: go.resolve };
}

/** The other three of the first four, while one is held up. */
const restOfFirstGroup = (server) => vi.waitFor(() => expect(server.moves).toHaveLength(3));

/** Loses the answer to every change of these tasks, and counts what was sent. */
function loseAnswers(server, ...numbers) {
  const move = server.operations["tasks.update"];
  server.sent = [];
  server.operations["tasks.update"] = async (params) => {
    const number = Number(params.task_id.slice(5));
    server.sent.push(number);
    if (numbers.includes(number)) throw cutOff();
    return move(params);
  };
}

const SIX = Array.from({ length: 6 }, (_, index) => ({ number: index + 1, title: `Bed ${index + 1}`, status: "backlog" }));
const NOBODYS = { to: "Closed", status: "Backlog", agent: "nobody", project: "Build Relay" };

it("reads only the tasks of a later group again when what it knows is old", async () => {
  const server = board(SIX);
  const { arrived, go } = slowMove(server, 6);
  const change = await voice(server);
  const answer = change(NOBODYS);
  await arrived;
  await restOfFirstGroup(server);
  changeOnBridge(server, 1, { status: "in_progress" });
  server.pages.length = 0;
  server.lookups.length = 0;
  const now = performance.now.bind(performance);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + 2_100);
  try {
    go();
    expect(await answer).toMatchObject({ changed: 5, failed: 1, tasks: [{ task: "#1 Bed 1", outcome: "failed" }, {}, {}, {}, {}, {}] });
  } finally { clock.mockRestore(); }
  expect(movedTasks(server)).toEqual([2, 3, 4, 5, 6]);
  expect(server.lookups.toSorted()).toEqual([1, 2]);
  expect(server.pages).toEqual([]);
});

it("sends no later task that can't be read again", async () => {
  const server = board(SIX);
  const { arrived, go } = slowMove(server, 6);
  const change = await voice(server);
  const answer = change(NOBODYS);
  await arrived;
  await restOfFirstGroup(server);
  server.operations["tasks.lookup"] = async () => { throw cutOff(); };
  const now = performance.now.bind(performance);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + 2_100);
  try {
    go();
    expect(await answer).toMatchObject({ changed: 4, failed: 2, tasks: [{ reason: expect.stringMatching(/could not read it/u) }, {}, {}, {}, {}, {}] });
  } finally { clock.mockRestore(); }
  expect(movedTasks(server)).toEqual([3, 4, 5, 6]);
});

it("goes by a change the app heard of during the first group", async () => {
  const server = board(SIX);
  const { arrived, go } = slowMove(server, 6);
  const change = await voice(server);
  const answer = change(NOBODYS);
  await arrived;
  await holdTasks(server, (tasks) => tasks.map((task) => (task.number === 1 ? { ...task, assignee: heldBy(BEN) } : task)));
  go();
  expect(await answer).toMatchObject({ changed: 5, failed: 1 });
  expect(movedTasks(server)).not.toContain(1);
});

it.each([
  ["has another title", { task: "#1" }, { title: "Oil the door" }],
  ["has another status that still fits", ALL_OF_ANA, { status: "in_progress" }],
  ["has another status, which nobody named", { task: "#1" }, { status: "in_progress" }],
])("leaves a task alone that %s than the dialog showed", async (_, args, over) => {
  const server = board();
  const change = await voice(server, { permission: "ask" });
  const answer = change({ to: "Closed", ...args });
  await dialog(".voice-action-preview");
  changeOnBridge(server, 1, over);
  await press("[data-voice-choice]");
  expect((await answer).failed).toBe(1);
  expect(movedTasks(server)).not.toContain(1);
});

it.each([
  ["the agent they named lost it", { agent: "Ana" }, { assignee: heldBy(BEN) }, []],
  ["the status they named changed", { status: "Backlog" }, { status: "in_progress" }, []],
  ["only something they never named changed", {}, { status: "in_progress", title: "Oil the door", assignee: heldBy(BEN) }, [1]],
])("under Always, just before one task is sent, when %s", async (_, args, over, sent) => {
  const server = board();
  const run = await inOneRequest(server);
  // The app hears of it between working out the task and sending it.
  const change = (call, request) => run.handler({ ...call, request: { ...request, async change(...rest) {
    changeOnBridge(server, 1, over);
    await holdTasks(server);
    return request.change(...rest);
  } } }, steadyCall());
  const call = { name: "change_task_status", id: "call_x", arguments: { to: "Closed", task: "#1", ...args }, spokenSince: performance.now() };
  await run.limits.run(call, (request) => change(call, request));
  expect(movedTasks(server)).toEqual(sent);
});

it.each(["All", "Any", "Nobody", "everyone"])("asks what is meant when an agent is called %s", async (name) => {
  giveAgents(projectAgent(ANA, name), projectAgent(BEN, "Ben"));
  const server = board();
  const change = await voice(server);
  const answer = await change({ ...ALL_OF_ANA, agent: name.toLowerCase() });
  expect(answer).toMatchObject({ error: "ambiguous", hint: expect.stringMatching(/name of an agent/u), choices: [{ name }] });
  expect(server.moves).toEqual([]);
  expect(await change({ ...ALL_OF_ANA, agent: answer.choices[0].id })).toMatchObject({ changed: 2 });
});

it("takes #99 for a number only, never for a title", async () => {
  const server = board([{ number: 1, title: "99", status: "backlog" }, { number: 2, title: "#99", status: "backlog" }]);
  const change = await voice(server);
  for (const task of ["#99", "task #99", "#99 in Build Relay"]) {
    expect(await change({ to: "Closed", task })).toMatchObject({ error: "no_such_number", hint: expect.stringMatching(/number 99/u) });
  }
  expect(server.moves).toEqual([]);
  addOnBridge(server, 99, { title: "Tie the vines", status: "backlog" });
  await holdTasks(server);
  expect(await change({ to: "Closed", task: "#99" })).toMatchObject({ changed: 1 });
  expect(movedTasks(server)).toEqual([99]);
});

it("sends a task once for one request, also when nobody knows how it ended", async () => {
  const server = board();
  loseAnswers(server, 1);
  const run = await inOneRequest(server);
  expect(await run(ALL_OF_ANA)).toMatchObject({ changed: 1, unknown: 1 });
  expect(await run(ALL_OF_ANA)).toMatchObject({ status: "unknown", repeated: true });
  expect(await run({ to: "Closed", task: "#1" })).toMatchObject({ status: "unknown", repeated: true });
  expect(server.sent.toSorted()).toEqual([1, 2]);
  expect(await run(ANYONES)).toMatchObject({ changed: 2, unknown: 1 });
  expect(server.sent.toSorted()).toEqual([1, 2, 4, 5]);
  run.limits.begin();
  await run({ to: "Closed", task: "#1" });
  expect(server.sent.toSorted()).toEqual([1, 1, 2, 4, 5]);
});

it("shares a task's outcome with a call that overlaps it", async () => {
  const server = board();
  const { arrived, go } = slowMove(server, 1);
  const run = await inOneRequest(server);
  const all = run(ALL_OF_ANA);
  await arrived;
  const one = run({ to: "Closed", task: "#1" });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  go();
  expect(await all).toMatchObject({ changed: 2 });
  expect(await one).toMatchObject({ status: "already_done", first_result: { changed: 1, tasks: [{ task: "#1 Oil the hinges", outcome: "changed" }] } });
  expect(movedTasks(server)).toEqual([1, 2]);
});

it("sends a task once for two calls that both found it before either sent it", async () => {
  const server = board();
  const { limits, handler } = await inOneRequest(server);
  const together = startsTogether(2);
  const answers = await Promise.all([ALL_OF_ANA, ANYONES].map((args, index) => {
    const call = { name: "change_task_status", id: `call_${index}`, arguments: args, spokenSince: performance.now() };
    return limits.run(call, (request) => handler({ ...call, request: together(request) }, steadyCall()));
  }));
  expect(answers).toMatchObject([{ changed: 2 }, { changed: 3 }]);
  expect(movedTasks(server)).toEqual([1, 2, 4, 5]);
});

it("tries a task again that Build refused", async () => {
  const server = board();
  const move = server.operations["tasks.update"];
  server.operations["tasks.update"] = async () => { throw refusedByBuild("Not now."); };
  const run = await inOneRequest(server);
  expect(await run({ to: "Closed", task: "#1" })).toMatchObject({ error: "status_not_changed" });
  server.operations["tasks.update"] = move;
  expect(await run({ to: "Closed", task: "#1" })).toMatchObject({ changed: 1 });
});

it("counts tasks, and keeps the unknown ones, when a request is stopped", async () => {
  const server = board(SIX);
  loseAnswers(server, 6);
  const run = await inOneRequest(server);
  await run(NOBODYS);
  for (const word of ["one", "two", "three"]) void run({ to: "Closed", task: `No such ${word}` });
  await vi.waitFor(() => expect(run.stopped).toHaveBeenCalled());
  const [{ limit, done }] = run.stopped.mock.lastCall;
  expect(stopSummary({ limit, done }).text)
    .toBe("Voice stopped after making 5 status changes and trying 1 change that Build could not confirm");
});

it("answers two identical calls of one reply, however long the answer", async () => {
  const server = board(SIX.map((task) => ({ ...task, title: `${task.title} ${"x".repeat(86)}` })));
  const run = await inOneRequest(server);
  const tools = createToolDispatch({ handler: run.handler, signal: new AbortController().signal,
    isLive: () => true, isHeld: () => false, isRegistered: () => true });
  const together = startsTogether(2);
  // A repeat that waited for the first answer would outlast the test.
  const answers = await Promise.all(["one", "two"].map((id) => {
    const call = { id, responseId: "reply", name: "change_task_status", arguments: NOBODYS, spokenSince: performance.now(), remainingMs: 60_000 };
    return run.limits.run(call, (request) => tools.dispatch({ ...call, request: together(request) }));
  }));
  expect(answers.map(({ status }) => status).toSorted()).toEqual(["already_done", "status_changed"]);
  expect(answers.find(({ first_result: first }) => first).first_result).toMatchObject({ status: "status_changed", changed: 6 });
  expect(server.moves).toHaveLength(6);
});

/** An older bridge, which has to reopen a closed task before it can move it. */
function olderBoard({ onReopen = () => {} } = {}) {
  const server = board([{ number: 1, title: "Oil the hinges", status: "backlog", state: "closed" }]);
  server.columns = columns();
  server.operations["tasks.columns"] = async () => ({ columns: server.columns });
  server.operations["tasks.reopen"] = async ({ task_id: id }) => {
    onReopen();
    return { task: structuredClone(Object.assign(server.tasks.get(id).task, { state: "open" })) };
  };
  return server;
}

it.each([
  ["Build refused the rest", refusedByBuild("Not now."), { status: "status_changed", changed: 0, failed: 1, unknown: 0 }, /reopened and is now in Backlog, but was not moved to In progress\. Not now\./u],
  ["the last answer was lost", cutOff(), { status: "unknown", changed: 0, failed: 0, unknown: 1 }, /reopened.*not known/u],
])("says how far a reopened task got when %s", async (_, error, counts, reason) => {
  const server = olderBoard();
  server.operations["tasks.update"] = async () => { throw error; };
  const change = await voice(server);
  const answer = await change({ to: "In progress", task: "#1" });
  expect(answer).toMatchObject(counts);
  expect(answer.tasks[0].reason).toMatch(reason);
});

it("says that a task was reopened when voice stopped before it was moved", async () => {
  let live = true;
  const run = await inOneRequest(olderBoard({ onReopen: () => { live = false; } }));
  const answer = await run({ to: "In progress", task: "#1" }, { isCurrent: () => live });
  expect(answer).toMatchObject({ failed: 1, unknown: 0, tasks: [{ outcome: "failed", reason: expect.stringMatching(/reopened and is now in Backlog/u) }] });
});

it("knows nothing of a change that Build answered with nothing", async () => {
  const server = board();
  server.operations["tasks.update"] = async () => null;
  const change = await voice(server);
  expect(await change({ to: "Closed", task: "#1" })).toMatchObject({ status: "unknown", unknown: 1, already_there: 0 });
});

it.each([["Ben", 0], ["Ana", 1]])("finds #1 for %s only when they have it", async (agent, count) => {
  const server = board();
  const call = await listed(server);
  const { rows, note } = await call({ query: "#1", agent, project: "Build Relay" });
  expect(rows).toHaveLength(count);
  if (!count) expect(note).toMatch(/#1 is not one of the tasks of Ben/u);
});

/* ---- which project a task is looked for in ---- */

it.each(["Other", "#2"])("asks which project %s is in when none is open", async (task) => {
  addOrchard();
  const server = board([{ number: 1, title: "Oil the hinges", status: "backlog" }, { number: 2, title: "Other", status: "backlog" }]);
  const change = await voice(server);
  await holdOrchard({ number: 21, title: "Prune the pear" });
  expect(await change({ to: "Done", task })).toMatchObject({ error: "missing_target", hint: expect.stringMatching(/which project/u),
    choices: [{ name: "Build Relay" }, { name: "Orchard" }] });
  expect(server.moves).toEqual([]);
});

it.each([["#2", 1], ["Paint the fence", 1], ["#21", 0], ["Prune the pear", 0]])("looks for %s in the project on screen only", async (task, changed) => {
  addOrchard();
  const server = board([...TASKS, PEAR]);
  const change = await voice(server, { held: only(1, 2, 3, 4, 5, 6) });
  await holdOrchard(PEAR);
  openPage(6);
  const answer = await change({ to: "Done", task });
  if (changed) expect(answer).toMatchObject({ changed });
  else expect(answer).toMatchObject({ error: "task_not_in_open_project", hint: expect.stringMatching(/which project/u) });
  expect(server.moves).toHaveLength(changed);
});

it("asks which task when another project has one of that title, but not for a number", async () => {
  addOrchard();
  const server = board();
  const change = await voice(server);
  await holdOrchard({ number: 2, title: "Sweep the path" });
  openPage(6);
  const answer = await change({ to: "Done", task: "Sweep the path" });
  expect(answer).toMatchObject({ error: "ambiguous", choices: [{}, {}] });
  expect(server.moves).toEqual([]);
  expect(await change({ to: "Done", task: "Sweep the path", project: "Build Relay" })).toMatchObject({ changed: 1 });
  expect(await change({ to: "Done", task: "#2" })).toMatchObject({ changed: 1 });
  expect(movedTasks(server)).toEqual([2, 4]);
});

it("needs only the named project's tasks", async () => {
  addOrchard();
  const server = board([...TASKS, PEAR]);
  const change = await voice(server, { held: only(2) });
  expect(await change({ to: "Done", task: "#2", project: "Build Relay" })).toMatchObject({ changed: 1 });
  expect(await change({ to: "Done", task: "#21", project: "Orchard" })).toMatchObject({ changed: 1 });
  expect(movedTasks(server)).toEqual([2, 21]);
});

it("never takes its one visible project for the one on a device that voice can't see", async () => {
  voiceFeed().projects.push({ ...voiceFeed().projects[0], key: "away:orchard", projectKey: deviceKey("away", "orchard"),
    deviceId: "away", id: "orchard", projectId: "orchard", name: "Orchard" });
  const server = board();
  const change = await voice(server);
  App.route = { name: "project", deviceId: "away", projectId: "orchard" };
  window.dispatchEvent(new Event("hashchange"));
  expect(await change({ to: "Done", task: "#2" })).toMatchObject({ error: "missing_target" });
  expect(server.moves).toEqual([]);
});

/* ---- numbers and titles ---- */

it.each(["99", "99.", "9-9", "The 99", "Task 99", "#99."])("never takes #99 for the title \"%s\"", async (title) => {
  const server = board([{ number: 1, title, status: "backlog" }]);
  const change = await voice(server);
  for (const task of ["#99", "task #99", "#99 in Build Relay"]) {
    expect((await change({ to: "Done", task })).error).toBe("no_such_number");
  }
  expect(server.moves).toEqual([]);
});

it.each([["Build Relay 99", "99", "#99"], ["Build Relay", "Task99", "task #99"], ["Build Relay", "99inBuildRelay", "#99 in Build Relay"],
  ["Build Relay", "Task99", "Task99"], ["Build Relay 99", "99", "Build Relay 99"], ["Build Relay", "99", "number 99"], ["Build Relay", "99", "99"]])(
  "in the project %s, never takes the title \"%s\" for %s", async (name, title, task) => {
    voiceFeed().projects[0].name = name;
    const server = board([{ number: 1, title, status: "backlog" }, { number: 2, title: "Oil the hinges", status: "backlog" }]);
    const change = await voice(server);
    for (const project of [undefined, name]) {
      expect(await change({ to: "Done", task, ...(project && { project }) })).toMatchObject({ error: expect.stringMatching(/^no_/u) });
    }
    expect(server.moves).toEqual([]);
  });

it.each(["9 9", "1.2", "Garden 2", "Task 2 of 9"])("takes \"%s\" for the task of that whole title", async (title) => {
  const server = board([{ number: 1, title, status: "backlog" }, { number: 2, title: "Oil the hinges", status: "backlog" }]);
  const change = await voice(server);
  for (const task of [title, `the ${title}`, `${title} task`, `${title} in Build Relay`]) await change({ to: "Done", task });
  expect(movedTasks(server)).toEqual([1]);
  expect(await change({ to: "Done", task: `${title}x` })).toMatchObject({ error: "no_exact_match" });
});

it.each([["9 9", "Room 99"], ["1.2", "Room 12"]])("never takes the numbers %s for the one in \"%s\"", async (numbers, title) => {
  const server = board([{ number: 1, title, status: "backlog" }]);
  const change = await voice(server);
  expect(await change({ to: "Done", task: `Room ${numbers}` })).toMatchObject({ error: "no_exact_match" });
  expect(server.moves).toEqual([]);
});

/** Here "2 garden" is a number beside a part of the project's name. */
it.each([["2 garden", 2, "Paint the fence"], ["task 2 garden", 2, "Paint the fence"], ["2 garden", 1, "2"]])("in the project Garden 2, never takes \"%s\" for #%s %s", async (task, number, title) => {
  voiceFeed().projects[0].name = "Garden 2";
  const server = board([{ number, title, status: "backlog" }, { number: 7, title: "Oil the hinges", status: "backlog" }]);
  const change = await voice(server);
  expect(await change({ to: "Done", task })).toMatchObject({ error: "no_exact_match" });
  expect(server.moves).toEqual([]);
});

it.each(["#2", "2", "task 2", "Task #2", "number 2", "task2", "\uFF12", "# 2", "#2 in Build Relay", "task 2 in Build Relay",
  "Build Relay task 2", "the Build Relay #2", "2 Build Relay", "#2 Paint the fence", "the task Paint the fence", "Paint the fence in Build Relay"])("finds task 2 as %s", async (task) => {
  const server = board();
  const change = await voice(server);
  expect(await change({ to: "Done", task })).toMatchObject({ changed: 1, tasks: [{ task: "#2 Paint the fence" }] });
  expect(movedTasks(server)).toEqual([2]);
});

it.each(["Build Relay 2", "task Build Relay 2", "the task Build Relay 2", "#2 Oil the hinges"])("asks which task \"%s\" is, when a number and a title both fit", async (task) => {
  const server = board([...TASKS, { number: 7, title: "Build Relay 2", status: "backlog" }]);
  const change = await voice(server);
  expect(await change({ to: "Done", task })).toMatchObject({ error: "ambiguous" });
  expect(server.moves).toEqual([]);
});

/** Only part of what each says is true of task 2, or known to be. */
it.each(["#2 in Relay", "task 2 in the Build Relay project", "Build Relay's task 2", "#2 fence", "#2 Paint the fence in Build Relay", "task 2 Paint the fence",
  "task Build Relay 2", "the fence", "Don't paint the fence"])("changes nothing for %s", async (task) => {
  const server = board();
  const change = await voice(server);
  expect(await change({ to: "Done", task })).toHaveProperty("error");
  expect(server.moves).toEqual([]);
});

it("offers the task of that number in another project, but changes nothing", async () => {
  addOrchard();
  const server = board([...TASKS, PEAR]);
  const change = await voice(server, { held: only(1, 2, 3, 4, 5, 6) });
  await holdOrchard(PEAR);
  openPage(6);
  expect(await change({ to: "Done", task: "#21" })).toMatchObject({ error: "task_not_in_open_project", choices: [{ name: "Prune the pear" }] });
  expect(await change({ to: "Done", task: "#2 in Orchard" })).toMatchObject({ error: "no_such_number" });
  expect(await change({ to: "Done", task: "#2 in Orchard", project: "Build Relay" })).toMatchObject({ error: "no_such_number" });
  expect(server.moves).toEqual([]);
  expect(await change({ to: "Done", task: "#21 in Orchard" })).toMatchObject({ changed: 1, project: "Orchard" });
  expect(movedTasks(server)).toEqual([21]);
});

it.each([
  ["#2 release checklist", "ambiguous"], ["task #2 release checklist", "ambiguous"], ["the task #2 release checklist", "ambiguous"],
  ["task #99 in Build Relay", "no_such_number"], ["Rust#99", "no_such_number"],
])("never lets \"%s\" change a task of another number", async (said, error) => {
  const server = board([{ number: 1, title: "#2 release checklist", status: "backlog" }, { number: 2, title: "Oil the hinges", status: "backlog" },
    { number: 3, title: "99 in Build Relay", status: "backlog" }, { number: 4, title: "Rust#99", status: "backlog" }]);
  const change = await voice(server);
  for (const project of [undefined, "Build Relay"]) {
    expect(await change({ to: "Done", task: said, ...(project && { project }) })).toMatchObject({ error });
  }
  expect(server.moves).toEqual([]);
});

it("asks when words after a \"#\" and a number are all of that task's title only together with them", async () => {
  const server = board([{ number: 2, title: "#2 release checklist", status: "backlog" }]);
  const change = await voice(server);
  expect(await change({ to: "Done", task: "#2 release checklist" })).toMatchObject({ error: "ambiguous", choices: [{}] });
  expect(server.moves).toEqual([]);
  expect(await change({ to: "Done", task: "#2" })).toMatchObject({ changed: 1 });
});

it("asks which task when a title that seems to name a project is one there too", async () => {
  addOrchard();
  const title = "Review in Orchard";
  const server = board([...TASKS, { number: 7, title, status: "backlog" }, { ...PEAR, title }]);
  const change = await voice(server);
  openPage(1);
  expect(await change({ to: "Done", task: title })).toMatchObject({ error: "ambiguous", choices: [{}, {}] });
  expect(server.moves).toEqual([]);
  expect(await change({ to: "Done", task: title, project: "Build Relay" })).toMatchObject({ changed: 1 });
  expect(movedTasks(server)).toEqual([7]);
});

/* ---- a list that can't be read ---- */

it("changes nothing while a task that may be meant is on a list that can't be read", async () => {
  addOrchard();
  const server = board([...TASKS, { number: 7, title: "Review in Orchard", status: "backlog" }, { ...PEAR, title: "Review" }]);
  const change = await voice(server, { held: only(1, 2) });
  openPage(1);
  const list = server.operations["tasks.list"];
  const failFor = (projectId) => { server.operations["tasks.list"] = async (params) => {
    if (params.project_id === projectId) throw new Error("unavailable");
    return list(params);
  }; };
  for (const [projectId, name] of [["relay", "Build Relay"], ["orchard", "Orchard"]]) {
    failFor(projectId);
    expect(await change({ to: "Done", task: "Review in Orchard" })).toMatchObject({ error: "task_list_not_read", hint: expect.stringContaining(name) });
  }
  expect(server.moves).toEqual([]);
  failFor("relay");
  expect(await change({ to: "Done", task: "Review", project: "Orchard" })).toMatchObject({ changed: 1 });
  expect(movedTasks(server)).toEqual([21]);
});

it("changes nothing in a project the words name while the open one may hold that title, and isn't sure", async () => {
  addOrchard();
  const server = board([...TASKS, { number: 7, title: "Review in Orchard", status: "backlog" }, { ...PEAR, title: "Review" }]);
  const change = await voice(server, { held: only(1, 2) });
  openPage(1);
  const spokenSince = performance.now();
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  App.route = { name: "project", deviceId, projectId: "orchard" };
  window.dispatchEvent(new Event("hashchange"));
  expect(await change({ to: "Done", task: "Review in Orchard" }, { spokenSince })).toMatchObject({ error: "open_project_changed", choices: [{}, {}] });
  expect(server.moves).toEqual([]);
});

/* ---- words that only point ---- */

it.each(["Open", "This task", "It.", "that one", "the task", "this one in Orchard", "the current task"])(
  "with no task open, never takes \"%s\" for a title", async (title) => {
    addOrchard();
    const named = { number: 21, title, status: "backlog", project_id: "orchard" };
    const server = board([...TASKS, { number: 7, title, status: "backlog" }, named]);
    const change = await voice(server, { held: only(1, 2, 3, 4, 5, 6, 7) });
    await holdOrchard(named);
    App.route = { name: "project", deviceId, projectId: "relay" };
    window.dispatchEvent(new Event("hashchange"));
    for (const project of [undefined, "Orchard", "Build Relay"]) {
      expect(await change({ to: "Done", task: title, ...(project && { project }) })).toMatchObject({ error: "missing_target", hint: expect.stringMatching(/which task/u) });
    }
    expect(server.moves).toEqual([]);
  });

it("changes the open task only where it is said to be", async () => {
  addOrchard();
  const server = board();
  const change = await voice(server);
  openPage(5);
  expect(await change({ to: "Done", task: "this task in Orchard" })).toMatchObject({ error: "missing_target" });
  expect(await change({ to: "Done", task: "this task", project: "Orchard" })).toHaveProperty("error");
  expect(server.moves).toEqual([]);
  expect(await change({ to: "Done", task: "this task in Build Relay" })).toMatchObject({ changed: 1 });
  expect(movedTasks(server)).toEqual([5]);
});

it.each(["Open", "open task", "the open task", "Open in Build Relay"])("asks which task \"%s\" is when one has that title and another is open", async (said) => {
  const server = board([...TASKS, { number: 7, title: "Open", status: "backlog" }]);
  const change = await voice(server);
  openPage(5);
  expect(await change({ to: "Done", task: said })).toMatchObject({ error: "ambiguous", choices: [{}, {}] });
  expect(server.moves).toEqual([]);
  openPage(7);
  expect(await change({ to: "Done", task: said })).toMatchObject({ changed: 1 });
  expect(movedTasks(server)).toEqual([7]);
});

/* ---- more projects than voice looks through ---- */

/** Orchard is the 121st project, whose tasks voice doesn't look at together with the others'. */
function addManyProjects() {
  for (let count = 2; count <= 120; count += 1) voiceFeed().projects.push({ ...voiceFeed().projects[0], key: `${deviceId}:p${count}`,
    projectKey: deviceKey(deviceId, `p${count}`), id: `p${count}`, projectId: `p${count}`, name: `Project ${count}` });
  addOrchard();
}

it.each(PERMISSIONS.flatMap((permission) => ["#21", "Prune the pear"].map((task) => [permission, task])))(
  "past 120 projects and with %s, finds %s in the project that was named", async (permission, task) => {
    addManyProjects();
    const server = board([...TASKS, PEAR]);
    const change = await voice(server, { permission, held: only(1, 2, 3, 4, 5, 6) });
    await holdOrchard(PEAR);
    openPage(6);
    const answer = change({ to: "Done", task, project: "Orchard" });
    if (permission === "ask") await press("[data-voice-choice]");
    expect(await answer).toMatchObject({ changed: 1, project: "Orchard" });
    expect(movedTasks(server)).toEqual([21]);
  });

it("past 120 projects, asks which project a title is in", async () => {
  addManyProjects();
  const server = board();
  const change = await voice(server);
  await holdOrchard({ number: 2, title: "Sweep the path" });
  openPage(6);
  expect(await change({ to: "Done", task: "Sweep the path" })).toMatchObject({ error: "missing_target", hint: expect.stringMatching(/which project/u) });
  expect(server.moves).toEqual([]);
  expect(await change({ to: "Done", task: "Sweep the path", project: "Build Relay" })).toMatchObject({ changed: 1 });
  expect(movedTasks(server)).toEqual([4]);
});

it("past 120 projects, changes the open task of the last one", async () => {
  addManyProjects();
  const server = board([...TASKS, PEAR]);
  const change = await voice(server, { held: only(1, 2, 3, 4, 5, 6) });
  await holdOrchard(PEAR);
  App.route = { name: "task", deviceId, projectId: "orchard", taskId: "task-21" };
  window.dispatchEvent(new Event("hashchange"));
  expect(await change({ to: "Done", task: "this task" })).toMatchObject({ changed: 1 });
  expect(movedTasks(server)).toEqual([21]);
});

it.each([["its title", "Oil the hinges", []], ["its title and project", "Oil the hinges in Build Relay", []],
  ["its number and title", "#1 Oil the hinges", []], ["its number", "#1", [1]]])(
  "under Always, when a task named by %s is renamed just before it is sent", async (_, task, sent) => {
    const server = board();
    const run = await inOneRequest(server);
    const call = { name: "change_task_status", id: "call_x", arguments: { to: "Done", task }, spokenSince: performance.now() };
    await run.limits.run(call, (request) => run.handler({ ...call, request: { ...request, async change(...rest) {
      changeOnBridge(server, 1, { title: "Oil the door" });
      await holdTasks(server);
      return request.change(...rest);
    } } }, steadyCall()));
    expect(movedTasks(server)).toEqual(sent);
  });

/* ---- what an answer may name ---- */

const PRIVATE = [{ number: 1, title: "Private title", status: "backlog", assignee: heldBy(ANA) },
  { number: 2, title: "Private fence", status: "backlog", assignee: heldBy(ANA) },
  { number: 3, title: "Private review", status: "in_review", assignee: heldBy(ANA), review_summary: { task_id: "task-3", mode: "pull_request", status: "open" } }];
const PLACES = /Build Relay|Ana|Elsewhere|Private/u;
const OF_ANA = { status: "Backlog", agent: "Ana", project: "Build Relay" };

it.each(["ask", "never"].flatMap((lookup) => [
  ["Backlog to Backlog", { ...OF_ANA, to: "Backlog" }],
  ["a task someone else has", { task: "#1", agent: "Ben", to: "Done" }],
  ["a task that is there already", { task: "#1", to: "Backlog" }],
  ["a pull request", { task: "#3", to: "Done" }],
  ["a title that nothing has", { task: "Private titel", to: "Done" }],
  ["a description that nothing fits", { ...OF_ANA, status: "In progress", to: "Done" }],
  ["tasks that are changed", { ...OF_ANA, to: "Done" }],
  ["tasks that Build refuses", { ...OF_ANA, to: "Closed" }],
].flatMap(([what, args]) => ["ask", "always"].map((permission) => [lookup, permission, what, args]))))(
  "with lookups on %s and changes on %s, names no task for %s", async (lookup, permission, _, args) => {
    const server = board(PRIVATE);
    const move = server.operations["tasks.update"];
    server.operations["tasks.update"] = async (params) => {
      if (params.status === "closed") throw refusedByBuild("Private title has open work.");
      return move(params);
    };
    const change = await voice(server, { permission });
    voiceSettings().permissions.lookup = lookup;
    const answer = change(args);
    const approved = permission === "ask" && await Promise.race([answer.then(() => null), dialog("[data-voice-choice]")]);
    if (approved) approved.click();
    const said = await answer;
    expect(JSON.stringify(said)).not.toMatch(/private/iu);
    expect(said.error ?? said.status).toBeTruthy();
  });

/** The user stops lookups. */
function stopLookups(lookup) {
  voiceSettings().permissions.lookup = lookup;
  voiceSettings().revision += 1;
}

/** Voice runs on another device, and this one is shared with it. */
function shareFromElsewhere() {
  App.devices.push({ id: "elsewhere", name: "Elsewhere", status: "online" });
  voiceFeed().devices.elsewhere = structuredClone(voiceFeed().devices[deviceId]);
  Object.assign(voiceSettings(), { provider: { deviceId: "elsewhere" }, shareAcrossDevices: true });
}
const stopSharing = () => Object.assign(voiceSettings(), { shareAcrossDevices: false, revision: voiceSettings().revision + 1 });
const STOPS = [["lookups are set to never", () => stopLookups("never")], ["lookups are set to ask", () => stopLookups("ask")], ["the device is no longer shared", stopSharing]];

const toolsOf = (handler) => createToolDispatch({ handler, signal: new AbortController().signal,
  isLive: () => true, isHeld: () => false, isRegistered: () => true });

/** What voice hears of a change when `stop` runs while the answer waits for its room. */
async function heardAfter(stop, tasks, args) {
  shareFromElsewhere();
  const run = await inOneRequest(board(tasks));
  const [ready, sibling] = [Promise.withResolvers(), Promise.withResolvers()];
  const tools = toolsOf((call, lifetime) => call.id === "sibling" ? sibling.promise
    : run.handler(call, { ...lifetime, fit: (packed) => { ready.resolve(); return lifetime.fit(packed); } }));
  const other = tools.dispatch({ id: "sibling", responseId: "turn" });
  const call = { id: "change", responseId: "turn", name: "change_task_status", arguments: { ...args, to: "Done" }, spokenSince: performance.now() };
  const answer = run.limits.run(call, (request) => tools.dispatch({ ...call, request }));
  await ready.promise;
  stop();
  sibling.resolve({ ok: true });
  await other;
  return answer;
}

it.each(STOPS)("names no task once %s while the answer waits for its room", async (_, stop) => {
  const said = await heardAfter(stop, PRIVATE, OF_ANA);
  expect(said).toMatchObject({ status: "status_changed", changed: 2, note: expect.stringMatching(/left out/u) });
  expect(JSON.stringify(said)).not.toMatch(/private/iu);
});

it.each(STOPS)("names no choice once %s while the question waits for its room", async (_, stop) => {
  const said = await heardAfter(stop, PRIVATE, { task: "Private titel" });
  expect(said).toMatchObject({ error: "no_exact_match" });
  expect(JSON.stringify(said)).not.toMatch(/private/iu);
});

it("names the choices when nothing was stopped while the question waited", async () => {
  expect(JSON.stringify(await heardAfter(() => {}, PRIVATE, { task: "Private titel" }))).toMatch(/Private title/u);
});

it.each(STOPS)("names no task when the same is asked for again after %s", async (_, stop) => {
  shareFromElsewhere();
  const server = board(PRIVATE);
  const run = await inOneRequest(server);
  const held = slowMove(server, 1);
  const together = startsTogether(2);
  const call = { name: "change_task_status", arguments: { to: "Done", task: "#1" }, spokenSince: performance.now() };
  const [, again] = ["first", "again"].map((id) => run.limits.run({ ...call, id }, (request) =>
    run.handler({ ...call, id, request: together(request) }, steadyCall())));
  await held.arrived;
  stop();
  held.go();
  const said = await again;
  expect(said).toMatchObject({ repeated: true, first_result: { changed: 1 } });
  expect(JSON.stringify(said)).not.toMatch(stop === stopSharing ? PLACES : /private/iu);
});

/** What voice hears of a third refused call when `stop` runs while it waits for
 * another call to finish. By then its own call is over, as in the app. */
async function heardLate(stop, args) {
  shareFromElsewhere();
  const run = await inOneRequest(board([...PRIVATE, { number: 4, title: "Private fence", status: "backlog" }]));
  const [arrived, go] = [Promise.withResolvers(), Promise.withResolvers()];
  const working = run.limits.run({ id: "other", responseId: "other" }, () => go.promise);
  for (const round of [1, 2]) await run.limits.run({ id: round, responseId: round }, async () => ({ error: "unavailable" }));
  const tools = toolsOf(run.handler);
  const call = { id: "last", responseId: 3, name: "change_task_status", arguments: { to: "Done", ...args }, spokenSince: performance.now() };
  const answer = run.limits.run(call, async (request) => {
    const said = await tools.dispatch({ ...call, request });
    arrived.resolve(said);
    return said;
  });
  const first = await arrived.promise;
  expect(JSON.stringify(first)).toMatch(/Private title|Build Relay/u);
  stop();
  go.resolve({ status: "looked_up" });
  await working;
  return { first, said: await answer };
}

const REFUSED_LATE = [["a title", { task: "Private titel" }], ["a description", { ...OF_ANA, status: "In progress" }]];

it.each(STOPS.flatMap(([when, stop]) => REFUSED_LATE.map(([what, args]) => [when, what, stop, args])))(
  "names no choice once %s while other calls finish, for %s", async (_when, _what, stop, args) => {
    const { said } = await heardLate(stop, args);
    expect(JSON.stringify(said)).not.toMatch(stop === stopSharing ? PLACES : /private/iu);
  });

it.each(REFUSED_LATE)("says the same after other calls finished when the user only opened another page, for %s", async (_, args) => {
  const { first, said } = await heardLate(() => { App.route = { name: "inbox" }; }, args);
  expect(said).toEqual(first);
});

/* ---- the user stops something just before voice reads the settings ---- */

const ANSWERS = [["a refusal", { ...OF_ANA, status: "In progress" }, "no_task_fits"],
  ["a change", { task: "#1" }, "status_changed"], ["a near match", { task: "Private titel" }, "no_exact_match"]];

/** What voice hears when `stop` runs right before settings read number `at`, and
 * how often they were read, in all and since the bridge last answered. */
async function heardWith(args, stop, at) {
  shareFromElsewhere();
  const server = board(PRIVATE);
  const change = await voice(server);
  const reads = { all: 0, sinceBridge: 0 };
  for (const [name, answer] of Object.entries(server.operations)) {
    server.operations[name] = async (params) => {
      const result = await answer(params);
      reads.sinceBridge = 0;
      return result;
    };
  }
  const read = settingsStore.readVoiceSettings;
  const spied = vi.spyOn(settingsStore, "readVoiceSettings").mockImplementation(async (account) => {
    reads.all += 1;
    reads.sinceBridge += 1;
    if (reads.all === at) stop();
    return structuredClone(await read(account));
  });
  try { return { said: await change({ ...args, to: "Done" }), reads }; }
  finally { spied.mockRestore(); }
}

it.each(ANSWERS.flatMap((kind) => STOPS.map((stopped) => [...kind, ...stopped])))(
  "names nothing in %s before any of its settings reads (%#)", async (_, args, ending, _when, stop) => {
    const undisturbed = await heardWith(args, () => {}, 0);
    expect(undisturbed.said.error ?? undisturbed.said.status).toBe(ending);
    expect(JSON.stringify(undisturbed.said)).toMatch(PLACES);
    expect(undisturbed.reads.all).toBeGreaterThan(1);
    for (let at = 1; at <= undisturbed.reads.all; at += 1) {
      const { said } = await heardWith(args, stop, at);
      expect(JSON.stringify(said), `read ${at}`).not.toMatch(stop === stopSharing ? PLACES : /private/iu);
    }
  });

it.each(ANSWERS.slice(0, 2))("reads the settings once to deliver %s", async (_, args) => {
  expect((await heardWith(args, () => {}, 0)).reads.sinceBridge).toBe(1);
});

it("asks once what an answer may tell, about all its devices, and again only when it waited", async () => {
  const answer = namedAnswer({ error: "ambiguous", hint: "Ana or Ben?" }, () => ({ error: "ambiguous" }), ["studio", "elsewhere"]);
  const mayTell = vi.fn(async () => ({ places: true, names: true }));
  const told = await delivered(answer, mayTell);
  expect(told).toBe(answer);
  expect(mayTell.mock.calls).toEqual([[["studio", "elsewhere"]]]);
  mayTell.mockResolvedValue({ places: false, names: false });
  expect(await deliveredLater(told)).toEqual({ error: "ambiguous" });
  expect(mayTell).toHaveBeenCalledTimes(2);
});

/** Each kind of refusal whose reason names an agent, a project or a device. */
const NAMING = [
  ["no_task_fits", { ...OF_ANA, status: "In progress" }],
  ["no_such_number", { task: "#99", project: "Build Relay" }],
  ["status_not_changed", { task: "#3" }],
  ["unknown_status", { ...OF_ANA, status: "Shipped" }],
  ["task_list_not_read", { task: "#1", project: "Build Relay" }],
];

it.each(NAMING)("says why %s only while its device is shared", async (error, args) => {
  const stopped = async (stop) => {
    const server = board(PRIVATE);
    shareFromElsewhere();
    const change = await voice(server);
    const list = server.operations["tasks.list"];
    server.operations["tasks.list"] = async (params) => {
      stop();
      if (error === "task_list_not_read") throw new Error("unavailable");
      return list(params);
    };
    return change({ ...args, to: "Done" });
  };
  expect((await stopped(() => {})).error).toBe(error);
  const said = await stopped(stopSharing);
  expect(said).toMatchObject({ error, hint: expect.stringMatching(/reason is left out/u) });
  expect(JSON.stringify(said)).not.toMatch(PLACES);
});

it.each([["a question", { task: "Private titel" }], ["a change", OF_ANA]])(
  "names no place in %s once its device is no longer shared", async (_, args) => {
    expect(JSON.stringify(await heardAfter(stopSharing, PRIVATE, args))).not.toMatch(PLACES);
  });

/* ---- the same call again, cut short ---- */

const ONE_OF_ANA = { to: "Done", task: "#1", agent: "Ana", status: "Backlog" };

/** Calls of one request that each have their own time. */
async function timedCalls(server) {
  const run = await inOneRequest(server);
  const tools = toolsOf(run.handler);
  return (id, args, remainingMs = 12_000) => {
    const call = { id, name: "change_task_status", arguments: args, spokenSince: performance.now(), remainingMs };
    return run.limits.run(call, (request) => tools.dispatch({ ...call, request }));
  };
}

function holdLists(server) {
  const list = server.operations["tasks.list"];
  const [arrived, go] = [Promise.withResolvers(), Promise.withResolvers()];
  server.operations["tasks.list"] = async (params) => { arrived.resolve(); await go.promise; return list(params); };
  return { arrived: arrived.promise, go: go.resolve };
}

it.each([["the same words", ONE_OF_ANA, { status: "unknown" }], ["other words", { ...ONE_OF_ANA, task: "#2" }, { error: "expired" }]])(
  "of a call with %s that expires while its list is read, says whether the change may have gone through", async (_, args, ended) => {
    const server = board();
    const start = await timedCalls(server);
    const held = slowMove(server, 1);
    const first = start("first", ONE_OF_ANA);
    await held.arrived;
    const lists = holdLists(server);
    expect(await start("again", args, 600)).toMatchObject(ended);
    lists.go();
    held.go();
    expect(await first).toMatchObject({ changed: 1 });
    expect(movedTasks(server)).toEqual([1]);
  });

it("knows a call as the same before it looks at what the app has saved", async () => {
  const server = board();
  const start = await timedCalls(server);
  const held = slowMove(server, 1);
  const first = start("first", ONE_OF_ANA);
  await held.arrived;
  const saved = vi.spyOn(trackerCache, "readTasksRecord").mockImplementationOnce(() => new Promise(() => {}));
  expect(await start("again", ONE_OF_ANA, 600)).toMatchObject({ status: "unknown" });
  expect(saved).toHaveBeenCalled();
  saved.mockRestore();
  held.go();
  expect(await first).toMatchObject({ changed: 1 });
  expect(movedTasks(server)).toEqual([1]);
});

it("says that nothing was sent when neither of two such calls got that far", async () => {
  const server = board();
  const start = await timedCalls(server);
  const lists = holdLists(server);
  const answers = [start("first", ONE_OF_ANA, 600), start("again", ONE_OF_ANA, 600)];
  await lists.arrived;
  expect(await Promise.all(answers)).toEqual([{ error: "expired" }, { error: "expired" }]);
  lists.go();
  expect(server.moves).toEqual([]);
});

/* ---- one task's own read ---- */

it("leaves the one task alone whose own read takes too long after approval", async () => {
  const server = board();
  const lookup = server.operations["tasks.lookup"];
  server.operations["tasks.lookup"] = async (params) => (params.number === 2 ? new Promise(() => {}) : lookup(params));
  const change = await voice(server, { permission: "ask" });
  const answer = change(ALL_OF_ANA);
  await dialog(".voice-action-preview");
  server.pages.length = 0;
  const approvedAt = performance.now();
  await press("[data-voice-choice]");
  const said = await answer;
  // Far less than the 12 seconds that the whole request has.
  expect(performance.now() - approvedAt).toBeLessThan(6_000);
  expect(said).toMatchObject({ changed: 1, failed: 1,
    tasks: [{ task: "#2 Paint the fence", outcome: "failed", reason: expect.stringMatching(/could not read it/u) }, {}] });
  expect(movedTasks(server)).toEqual([1]);
  expect(server.pages).toEqual([]);
});

it("counts a read's age from when it began", async () => {
  const server = board();
  const lookup = server.operations["tasks.lookup"];
  const now = performance.now.bind(performance);
  let clock;
  server.operations["tasks.lookup"] = async (params) => {
    const answer = await lookup(params);
    clock ??= vi.spyOn(performance, "now").mockImplementation(() => now() + 2_100);
    return answer;
  };
  const change = await voice(server, { permission: "ask" });
  const answer = change({ to: "Closed", task: "#1" });
  await press("[data-voice-choice]");
  try { expect(await answer).toMatchObject({ error: "status_not_changed", hint: expect.stringMatching(/could not read it/u) }); }
  finally { clock.mockRestore(); }
  expect(server.moves).toEqual([]);
});

it("reads the whole task on a bridge that can't look one up", async () => {
  const server = Object.assign(board(), { without: ["tasks.lookup"] });
  const change = await voice(server, { permission: "ask" });
  const answer = change(ALL_OF_ANA);
  await dialog(".voice-action-preview");
  changeOnBridge(server, 1, { status: "in_progress" });
  await press("[data-voice-choice]");
  expect(await answer).toMatchObject({ changed: 1, failed: 1 });
  expect(movedTasks(server)).toEqual([2]);
  expect(server.lookups).toEqual([]);
});

/* ---- a task that has to be reopened first ---- */

it("claims no reopening that Build did not confirm, and stops there", async () => {
  const server = olderBoard();
  server.operations["tasks.reopen"] = async () => null;
  const update = vi.fn(async () => { throw refusedByBuild("Not now."); });
  server.operations["tasks.update"] = update;
  const answer = await (await voice(server))({ to: "In progress", task: "#1" });
  expect(answer).toMatchObject({ status: "unknown", unknown: 1 });
  expect(JSON.stringify(answer)).not.toMatch(/reopened/u);
  expect(update).not.toHaveBeenCalled();
});

it("says that Build left a task closed when reopening changed nothing", async () => {
  const server = olderBoard();
  server.operations["tasks.reopen"] = async ({ task_id: id }) => ({ task: structuredClone(server.tasks.get(id).task) });
  const answer = await (await voice(server))({ to: "In progress", task: "#1" });
  expect(answer).toMatchObject({ error: "status_not_changed", hint: expect.stringMatching(/left it in Closed/u) });
  expect(server.moves).toEqual([]);
});

it("keeps that a task was reopened when the move then changes nothing", async () => {
  const server = olderBoard();
  server.operations["tasks.update"] = async ({ task_id: id }) => ({ task: structuredClone(server.tasks.get(id).task) });
  const answer = await (await voice(server))({ to: "In progress", task: "#1" });
  expect(answer).toMatchObject({ status: "status_changed", changed: 0, failed: 1,
    tasks: [{ reason: expect.stringMatching(/reopened and is now in Backlog, but was not moved to In progress/u) }] });
});

it.each([["its state", ({ state, ...task }) => task], ["its status", ({ status, ...task }) => task],
  ["all but its identity", ({ id, number, project_id }) => ({ id, number, project_id })], ["the right task", (task) => ({ ...task, id: "task-9" })]])(
  "says that nobody knows, and stops, when the answer to a reopening lacks %s", async (_, cut) => {
    const server = olderBoard();
    const reopen = server.operations["tasks.reopen"];
    server.operations["tasks.reopen"] = async (params) => ({ task: cut((await reopen(params)).task) });
    const answer = await (await voice(server))({ to: "In progress", task: "#1" });
    expect(answer).toMatchObject({ status: "unknown", unknown: 1 });
    expect(JSON.stringify(answer)).not.toMatch(/reopened/u);
    expect(server.moves).toEqual([]);
  });
